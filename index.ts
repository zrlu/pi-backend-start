import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import { spawn, execFile } from 'node:child_process';
import { get } from 'node:http';
import { mkdirSync, appendFileSync, existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { withBackendLane } from './lane-lock';
import { gatewayStart, launchGateway } from './gateway';
import { registerMagpieCommand } from './magpie';
import { Hub, hubProviderName, isHubProvider, hubModelId } from './hub';
import { coloredFooter } from './footer';
export type Spec = {
 key: string; alias: string; port: number; served: string; cwd: string; script: string;
 start: string[]; stop: string[]; readySec: number; manual: boolean;
 alwaysReady?: boolean; containers?: string[]; lane?: number;
 executable?: string; defaultModel?: string;
 readyPath?: string; readyField?: string; companions?: string[]; env?: Record<string,string>;
 ownershipFile?: string; serviceOnly?: boolean;
};
// Machine-specific backends live outside the repo; see backends.example.json.
function configPaths(): string[] {
 const paths: string[] = [];
 if (process.env.PI_BACKEND_CONFIG) paths.push(process.env.PI_BACKEND_CONFIG);
 try { paths.push(join(dirname(fileURLToPath(import.meta.url)), 'backends.json')); } catch { /* not an ES module */ }
 paths.push(join(homedir(), '.pi', 'agent', 'backends.json'));
 return paths;
}
function loadSpecs(): Spec[] {
 for (const file of configPaths()) {
  if (!existsSync(file)) continue;
  try {
   const parsed = JSON.parse(readFileSync(file, 'utf8'));
   return Array.isArray(parsed) ? parsed : (parsed.backends ?? []);
  } catch { /* unreadable or malformed config: try the next candidate */ }
 }
 return [];
}
export const SPECS: Spec[] = loadSpecs();
const isXpu = (spec:Spec) => spec.key.startsWith('local-xpu');
const laneLock = (spec:Spec) => isXpu(spec) ? (spec.lane ?? 18001) : spec.port;
const logDir = join(homedir(), '.pi', 'agent', 'backend-logs');
export function isReady(spec: Spec): Promise<boolean> {
 if ((spec as any).alwaysReady) return Promise.resolve(true);
 return new Promise(resolve => {
  const req = get({host:'127.0.0.1',port:spec.port,path:spec.readyPath ?? '/v1/models',timeout:3000},res => {
   let body = ''; res.on('data',chunk => {body += chunk;});
   res.on('error',()=>resolve(false));
   res.on('end',()=>{try {const payload=JSON.parse(body);const models=payload.data;resolve(res.statusCode === 200 && (spec.readyField ? payload[spec.readyField]===true : Array.isArray(models) && (spec.executable ? models.length>0 : models.some((m:{id:string})=>m.id === spec.served))));} catch {resolve(false);}});
  });
  req.on('timeout',()=>{req.destroy();resolve(false);}); req.on('error',()=>resolve(false));
 });
}
function tell(ctx: ExtensionContext, message:string, kind:'info'|'warning'|'error'='info') {
 if (ctx.hasUI) ctx.ui.notify(message,kind); else console.log(message);
}
function launch(spec:Spec,stop=false) {
 if(spec.executable) return launchGateway({...spec,executable:spec.executable},stop);
 mkdirSync(logDir,{recursive:true}); const log=join(logDir,`${spec.alias}.log`);
 const child=spawn('pwsh',['-NoProfile','-File',join(spec.cwd,stop && spec.alias !== 'strata' ? 'stop.ps1' : spec.script),...(stop ? spec.stop : spec.start)],{cwd:spec.cwd,windowsHide:true,detached:false,stdio:['ignore','pipe','pipe']});
 child.stdout?.on('data',data=>appendFileSync(log,data));
 child.stderr?.on('data',data=>appendFileSync(log,data));
 const done=new Promise<number>((resolve,reject)=>{child.once('error',reject);child.once('exit',code=>{child.stdout?.destroy();child.stderr?.destroy();resolve(code ?? -1);});});
 return {done,log};
}
// Docker state is authoritative even while vLLM is loading and /v1/models is unavailable.
export async function runningXpu(): Promise<Spec[]> {
 const output = await new Promise<string>((resolve,reject)=>{
  execFile('docker',['ps','--format','{{.Names}}'],{windowsHide:true,timeout:5000},(error,stdout)=>error ? reject(error) : resolve(stdout));
 });
  const names = output.trim().split(/\r?\n/).filter(Boolean);
  return SPECS.filter(spec=>isXpu(spec) && spec.containers?.some(name=>names.includes(name)));
}
export async function runningStrata(): Promise<Spec[]> {
 const spec=SPECS.find(s=>s.alias==='strata')!;
 if(!spec) return [];
 const server=join(spec.cwd,'serve','server.py').replace(/'/g,"''");
 const engine=join(spec.cwd,'engine','strata.exe').replace(/'/g,"''");
 const command=`Get-CimInstance Win32_Process -Filter "Name='python.exe' OR Name='strata.exe'" | Where-Object { $_.ExecutablePath -eq '${engine}' -or ($_.CommandLine -and $_.CommandLine.Contains('${server}')) } | Select-Object -ExpandProperty ProcessId`;
 const output=await new Promise<string>((resolve,reject)=>{
  execFile('pwsh',['-NoProfile','-Command',command],{windowsHide:true,timeout:10000},(error,stdout)=>error ? reject(error) : resolve(stdout));
 });
 return output.trim() ? [spec] : [];
}
export async function runningBackends(): Promise<Spec[]> {
 const [xpu,strata]=await Promise.all([runningXpu(),runningStrata()]);
 return [...xpu,...strata];
}

type Hooks = { ready:typeof isReady; running:typeof runningXpu; launch:typeof launch; started:typeof getBackendStart; pollMs:number; readyPollMs:number };
export function backendLight(ready:boolean,running:boolean,starting:boolean):string {
 return ready ? '\u{1F7E2}' : (starting || running) ? '\u{1F7E1}' : '\u26AB';
}
function fmtUptime(ms:number):string {
 const s=Math.floor(ms/1000);
 if(s<60) return `${s}s`;
 const m=Math.floor(s/60);
 if(m<60) return `${m}m`;
 const h=Math.floor(m/60);
 if(h<24) return `${h}h`;
 return `${Math.floor(h/24)}d`;
}
function displayWidth(text:string):number {
 let width=0;for(const ch of text) width+=ch.codePointAt(0)!>0xffff ? 2 : 1;
 return width;
}
// Render the readiness light plus as much uptime as the footer slot width allows:
// full "uptime: 2m", short "up:2m", compact "2m", or the light alone. Unknown width
// shows the full form so the footer can measure and reserve room for it.
export function backendStatus(dot:string, uptime?:string, width?:number, waiting?:boolean):string {
	if(!uptime) {
		if(waiting) {
			const full=`${dot} waiting`;
			if(width===undefined) return full;
			if(width>=displayWidth(full)) return full;
			return dot;
		}
		return dot;
	}
	const full=`${dot} uptime: ${uptime}`;
	const short=`${dot} up:${uptime}`;
	const compact=`${dot} ${uptime}`;
	if(width===undefined) return full;
	if(width>=displayWidth(full)) return full;
	if(width>=displayWidth(short)) return short;
	return width>=displayWidth(compact) ? compact : dot;
}
// Query the actual start timestamp of a backend (survives pi restart).
async function getBackendStart(spec:Spec):Promise<number|undefined> {
 if(spec.executable) return gatewayStart(`http://127.0.0.1:${spec.port}`);
 if ((spec as any).alwaysReady) return Date.now();
 try {
  if(isXpu(spec)) {
   // Find the container name for this spec
   const candidates=spec.containers;
   if(!candidates) return undefined;
   for(const name of candidates) {
    try {
     const out=await new Promise<string>((resolve,reject)=>{
      execFile('docker',['inspect','--format','{{.State.StartedAt}}',name],{windowsHide:true,timeout:3000},(e,stdout)=>e?reject(e):resolve(stdout));
     });
     const t=Date.parse(out.trim());
     if(!isNaN(t)) return t;
    } catch { /* container not found, try next */ }
   }
   return undefined;
  } else {
   // Strata: get process creation time
   const server=join(spec.cwd,'serve','server.py').replace(/'/g,"''");
   const engine=join(spec.cwd,'engine','strata.exe').replace(/'/g,"''");
   const cmd=`Get-CimInstance Win32_Process -Filter "Name='python.exe' OR Name='strata.exe'" | Where-Object { $_.ExecutablePath -eq '${engine}' -or ($_.CommandLine -and $_.CommandLine.Contains('${server}')) } | Select-Object -First 1 -ExpandProperty CreationDate`;
   const out=await new Promise<string>((resolve,reject)=>{
    execFile('pwsh',['-NoProfile','-Command',cmd],{windowsHide:true,timeout:5000},(e,stdout)=>e?reject(e):resolve(stdout));
   });
   const t=Date.parse(out.trim());
   return isNaN(t)?undefined:t;
  }
 } catch { return undefined; }
}
export function createBackendExtension(pi:ExtensionAPI, hub=new Hub(), overrides:Partial<Hooks>={}) {
 const hooks:Hooks={ready:isReady,running:runningBackends,launch,started:getBackendStart,pollMs:5000,readyPollMs:2000,...overrides};
 // Our own local GPU backends, eligible for automatic release when a hub
 // backend needs the GPU. Anything the user did not launch from here (manual
 // apps, services) is never touched.
 const LOCAL_GPU_KEY=/^(local-xpu(?:-[^/]+)?|local-cuda|local-qwen4|local-opencode-free|local-basalt)\//;
 const pending=new Map<number,Promise<boolean>>();
 const starting=new Set<string>();
 const startTs=new Map<string,number>();
 const slotWidths=new Map<string,number>();
 let lastCtx:ExtensionContext|undefined;
 let stopped=false;
 let sessionRevision=0;
 // The footer reports how much room each slot has; use it to trim the backend status.
 pi.events.on('pi.footer.slotWidth',data=>{
  const report=data as {key?:unknown;width?:unknown}|undefined;
  if(typeof report?.key!=='string'||typeof report.width!=='number') return;
  if(slotWidths.get(report.key)===report.width) return;
  slotWidths.set(report.key,report.width);
  // A resize changes the slot width mid-render; re-render the light now instead of waiting for the poll.
  if(report.key==='backend'&&lastCtx) void updateLights(lastCtx);
 });
 let lightsRevision=0;
 let selecting=false;
 let watch:ReturnType<typeof setInterval>|undefined;
 const current=(ctx:ExtensionContext)=>SPECS.find(s=>s.key === `${ctx.model?.provider}/${ctx.model?.id}`
  || s.key === `${ctx.model?.provider}/*`
  || (s.alwaysReady && s.key.split('/')[0] === ctx.model?.provider));
 async function select(spec:Spec,ctx:ExtensionContext) {
  if(spec.serviceOnly) return true;
  if(current(ctx)?.key===spec.key) return true;
  const [provider,configuredId]=spec.key.split('/');
  const id=configuredId==='*' ? spec.defaultModel : configuredId;
  const model=id ? ctx.modelRegistry.find(provider,id) : undefined;
  if(!model) {tell(ctx,`Running ${spec.alias} has no Pi model registration; backend left running.`,'warning');return false;}
  selecting=true;
  try {
   if(!await pi.setModel(model)) {tell(ctx,`Cannot select ${spec.key}; backend left running.`,'warning');return false;}
   tell(ctx,`Selected backend: ${spec.alias} :${spec.port}`);
   return true;
  } finally {selecting=false;}
 }
 async function operate(spec:Spec,ctx:ExtensionContext,work:()=>Promise<boolean>):Promise<boolean> {
  const lock=laneLock(spec);
  while(pending.has(lock)) await pending.get(lock);
  starting.add(spec.key);
  void updateLights(ctx);
  const operation=withBackendLane(lock,work,()=>tell(ctx,`Waiting for another Pi window to finish operating ${spec.alias}...`),Math.max(1800000,spec.readySec*1000+60000))
   .catch(error=>{tell(ctx,`${spec.alias}: ${error instanceof Error ? error.message : error}`,'error');return false;});
  pending.set(lock,operation);
  try {return await operation;} finally {pending.delete(lock);starting.delete(spec.key);await updateLights(ctx);}
 }
 async function startLocked(spec:Spec,ctx:ExtensionContext,explicit=false):Promise<boolean> {
   const t0=Date.now();
   if(await hooks.ready(spec)) return true;
   const active=spec.executable ? [] : await hooks.running();
   const other=active.find(s=>s.key!==spec.key && laneLock(s)===laneLock(spec));
   if(other && !explicit) {
    tell(ctx,`${other.alias} is already running or loading on this GPU; automatic startup of ${spec.alias} was skipped. Use /backend start ${spec.alias} to switch explicitly.`,'warning');
    return false;
   }
   // A running but warming container must be reused, not recreated.
   const warming=active.some(s=>s.key===spec.key);
   tell(ctx,`${warming ? 'Waiting for' : 'Starting'} ${spec.alias} :${spec.port}...`);
   if(ctx.hasUI) ctx.ui.setStatus('backend',`starting ${spec.alias} :${spec.port}`);
   let launcherDone:Promise<number>|undefined;
   try {
    let result:number|undefined;let failure:Error|undefined;let log='Docker container logs';
    if(!warming) {
     const child=hooks.launch(spec);log=child.log;launcherDone=child.done;
     child.done.then(code=>{result=code;},error=>{failure=error;});
     if('exited' in child && child.exited) child.exited.then(code=>{failure=new Error(`Gateway exited ${code}; see ${log}`);});
    }
    const deadline=Date.now()+spec.readySec*1000;
    while(Date.now()<deadline) {
     if(failure) throw failure;
     if(result!==undefined && result!==0) throw new Error(`Launcher exited ${result}; see ${log}`);
     if(await hooks.ready(spec)) {const el=Date.now()-t0;const s=Math.floor(el/1000);const tag=s<60?`${s}s`:`${Math.floor(s/60)}m${s%60}s`;tell(ctx,`Ready: ${spec.alias} :${spec.port} (${tag})`);return true;}
     await new Promise(resolve=>setTimeout(resolve,hooks.readyPollMs));
    }
    throw new Error(`Startup timed out; see ${log}`);
   } catch(error) {tell(ctx,`${spec.alias}: ${error instanceof Error ? error.message : error}`,'error');return false;}
   finally {
    // The launcher may still be retrying after HTTP readiness/timeout. Keep the
    // lane locked until it exits so another window cannot interrupt it.
    if(launcherDone) await launcherDone.catch(()=>{});
    if(ctx.hasUI) ctx.ui.setStatus('backend',undefined);
   }
 }
 async function start(spec:Spec,ctx:ExtensionContext,explicit=false):Promise<boolean> {
  for(const alias of spec.companions ?? []) {
   const companion=SPECS.find(s=>s.alias===alias && s.executable);
   if(!companion) continue;
   const alive=async()=>{
    try {const response=await fetch(`http://127.0.0.1:${companion.port}/health`,{signal:AbortSignal.timeout(1000)});return response.ok && (await response.json() as any).service==='FreeDeepseekAPI';}catch{return false;}
   };
   // A last-resort sidecar may be logged out; liveness starts it without claiming readiness.
   try {
    if(!await alive()) await withBackendLane(laneLock(companion),async()=>{
     if(await alive()) return true;
     const {done}=hooks.launch(companion);if(await done!==0) return false;
     const deadline=Date.now()+10000;
     while(Date.now()<deadline){if(await alive())return true;await new Promise(resolve=>setTimeout(resolve,200));}
     return false;
    });
   }catch(error){tell(ctx,`${alias} optional fallback could not start: ${String(error)}`,'warning');}
  }
  if(explicit && !await select(spec,ctx)) return false;
  return operate(spec,ctx,()=>startLocked(spec,ctx,explicit));
 }
 // Stop a local GPU backend of ours (used when a hub backend needs the GPU).
 async function releaseLocal(ctx:ExtensionContext):Promise<void> {
  for(const spec of SPECS) {
   if(!LOCAL_GPU_KEY.test(spec.key) || (spec as any).alwaysReady || (spec as any).serviceOnly) continue;
   if(!(await hooks.ready(spec))) continue;
   tell(ctx,`Releasing local backend ${spec.alias} :${spec.port} for the remote engine...`);
   await operate(spec,ctx,async()=>{
    try {
     const {done,log}=hooks.launch(spec,true);
     const code=await done;
     if(code!==0) throw new Error(`Stop failed (${code}); see ${log}`);
     return true;
    } catch(error) {tell(ctx,`${spec.alias}: ${error instanceof Error ? error.message : error}`,'warning');return false;}
   });
  }
 }
 // Release our local GPU backends, then start the hub backend remotely.
 async function startHub(b:HubBackend,ctx:ExtensionContext):Promise<HubBackend|undefined> {
  const ready=await hub.ensureReady(pi,b,ctx,()=>releaseLocal(ctx));
  if(ready){
   const model=ctx.modelRegistry.find(hubProviderName(ready),hubModelId(ready));
   if(model){selecting=true;try{await pi.setModel(model);}finally{selecting=false;}}
   tell(ctx,`Selected backend: hub/${ready.alias} :${ready.port}`);
  }
  void updateLights(ctx);
  return ready;
 }
 async function updateLights(ctx:ExtensionContext) {
  if(stopped) return;
  const session=sessionRevision;
  try {
  if(!ctx.hasUI) return;
  lastCtx=ctx;
  const revision=++lightsRevision;
  const spec=current(ctx);
  // Hub models have no local launcher; their lifecycle is the hub's.
  if(isHubProvider(ctx.model?.provider)){
   const h=await hub.lightFor(pi,ctx);
   const uptime=h?.startedAt?fmtUptime(Date.now()-h.startedAt):undefined;
   ctx.ui.setStatus('backend',backendStatus(h?.light??'\u26AB',uptime,slotWidths.get('backend')));
   return;
  }
  if(!spec){ctx.ui.setStatus('backend',undefined);return;}
  const ready=await hooks.ready(spec);
  if(stopped || session!==sessionRevision || revision!==lightsRevision) return;
  let running=false;
  if(!ready) try{running=spec.executable ? !!await hooks.started(spec) : (await hooks.running()).some(s=>s.key===spec.key);}catch{}
  if(stopped || session!==sessionRevision || revision!==lightsRevision || current(ctx)?.key!==spec.key) return;
  // A green light always requires a successful model readiness check.
  const dot=backendLight(ready,running,starting.has(spec.key));
  let uptime:string|undefined;
  if(ready){
   if(!startTs.has(spec.key) || spec.executable) {
    const ts=await hooks.started(spec);
    if(stopped || session!==sessionRevision || revision!==lightsRevision || current(ctx)?.key!==spec.key) return;
    startTs.set(spec.key,ts??Date.now());
   }
   uptime=fmtUptime(Date.now()-startTs.get(spec.key)!);
  } else { startTs.delete(spec.key); }
  const isWaiting=!ready&&(running||starting.has(spec.key));
  ctx.ui.setStatus('backend',backendStatus(dot,uptime,slotWidths.get('backend'),isWaiting));
  } catch(error) {
   // A session can become stale before its shutdown notification is delivered.
   if(error instanceof Error && error.message.includes('extension ctx is stale')) {
    if(lastCtx===ctx) lastCtx=undefined;
    return;
   }
   // Polls and footer events are fire-and-forget; never reject into the TUI.
   console.error('Backend status refresh failed:',error);
  }
 }
 const auto=async(ctx:ExtensionContext)=>{
  // Hub backend: remote lifecycle. Refresh, then start it through the hub
  // (releasing our local GPU backends first so the remote engine gets VRAM).
  if(isHubProvider(ctx.model?.provider)){
   await hub.refresh(ctx.signal);
   const hb=hub.backendFor(ctx.model);
   if(hb && !hb.live?.up) await startHub(hb,ctx);
   return;
  }
  const spec=current(ctx);
  // Only registered local backends participate; remote providers have no launcher.
  if(!spec || !LOCAL_GPU_KEY.test(spec.key)) return;
  if ((spec as any).alwaysReady) return;
  await start(spec,ctx);
 };
 pi.on('session_start',async(_event,ctx)=>{
  const session=++sessionRevision;
  stopped=false;
  ++lightsRevision;
  lastCtx=undefined;
  // Hub handshake: remote models/context only become visible once /backends answers.
  if(hub.enabled){
   await hub.refresh(ctx.signal);
   hub.registerAll(pi);
   const live=hub.backends.filter(b=>b.live?.up);
   const cur=ctx.model;
   const hubOk=cur&&live.some(b=>hubProviderName(b)===cur.provider&&hubModelId(b)===cur.id);
   if(!hubOk&&live.length>0){
    const model=ctx.modelRegistry.find(hubProviderName(live[0]),hubModelId(live[0]));
    if(model){selecting=true;try{await pi.setModel(model);}finally{selecting=false;}if(ctx.hasUI)tell(ctx,`Hub: selected ${live[0].alias} (${hubModelId(live[0])})`);}
   }
  }
  if(watch) clearInterval(watch);
  watch=undefined;
  if(ctx.hasUI) ctx.ui.setStatus('magpie',undefined);
  // Session entry only observes status; it never selects a model or starts a backend.
  await updateLights(ctx);
  if(stopped || session!==sessionRevision) return;
  if(ctx.hasUI && hooks.pollMs>0) {
   watch=setInterval(()=>{
    // Readiness lights must keep updating during startup and agent activity.
    void updateLights(ctx);
   },hooks.pollMs);watch.unref();
  }
 });
 pi.on('session_shutdown',async()=>{
  stopped=true;++sessionRevision;++lightsRevision;lastCtx=undefined;
  if(watch) clearInterval(watch);watch=undefined;
 });
 pi.on('model_select',async(event,ctx)=>{
  if(selecting) return; // Explicit backend commands emit model_select through pi.setModel.
  void updateLights(ctx);
  const hb=hub.backendFor(event.model);
  if(hb){
   // Selecting a hub backend: release our local GPU backend, then start it remotely.
   await startHub(hb,ctx);
   return;
  }
  const spec=SPECS.find(s=>s.key===`${event.model.provider}/${event.model.id}`);if(!spec)return;
  // Respect the user's selection; selecting a profile does not inspect/adopt another backend.
  // Non-XPU or no running container: defer start to before_agent_start.
 });
 pi.on('before_agent_start',async(_event,ctx)=>{
  // Lazy start: only launch the backend when the user actually sends a command.
  await auto(ctx);
 });
 const backendCommand={
  description:'Backend [start|stop|restart|status|list] [local alias|hub alias]. Restart stops then starts the backend. Hub aliases start/stop remotely via the engine-hub service.',
  handler:async(args,ctx)=>{
   const parts=args.trim().split(/\s+/).filter(Boolean);const verbs=['start','stop','status','list','restart'];
   const action=verbs.includes(parts[0]) ? parts[0] : 'start';const target=verbs.includes(parts[0]) ? parts[1] : parts[0];
   if(action==='list') {
    let active:Spec[]=[];try {active=await hooks.running();} catch(error) {tell(ctx,`Backend detection failed: ${String(error)}`,'warning');}
    for(const spec of SPECS) tell(ctx,`${await hooks.ready(spec) ? 'UP' : (starting.has(spec.key) || active.some(s=>s.key===spec.key)) ? 'LOADING' : 'DOWN'} :${spec.port} ${spec.key}`);
    if(hub.enabled){
     await hub.refresh(ctx.signal);
     for(const b of hub.backends) tell(ctx,`${b.live?.up ? 'UP' : 'DOWN'} :${b.port} hub/${b.alias} (${b.model.id}${b.live?.occupied_by ? `, port taken by ${b.live.occupied_by}` : ''})`);
    }
    return;
   }
   // Hub targets: remote start/stop/status through the engine-hub service.
   // With no explicit target, the current model decides: a hub model means its backend.
   const curModel=ctx.model;
   const hubTarget=hub.enabled ? (target ? hub.findByAlias(target) : (isHubProvider(curModel?.provider) ? hub.backendFor(curModel) : undefined)) : undefined;
   if(hubTarget){
    if(action==='status'){tell(ctx,`${hubTarget.live?.up ? 'UP' : 'NOT READY'} :${hubTarget.port} hub/${hubTarget.alias} (${hubModelId(hubTarget)}, ctx ${hubTarget.model.contextWindow})`);return;}
    if(action==='stop'){await hub.stop(hubTarget,ctx);void updateLights(ctx);return;}
    await startHub(hubTarget,ctx);
    return;
   }
   const spec=target ? SPECS.find(s=>[s.alias,s.key,s.key.split('/')[1]].includes(target)) : current(ctx);
   if(!spec){tell(ctx,'Unknown backend. Use /backend list','warning');return;}
   if(action==='status'){tell(ctx,`${await hooks.ready(spec) ? 'UP' : 'NOT READY'} :${spec.port} ${spec.key}`);return;}
   if(action==='stop') {
    if ((spec as any).alwaysReady) {tell(ctx,`${spec.alias} is always available; nothing to stop.`,'info');return;}
    await operate(spec,ctx,async()=>{const {done,log}=hooks.launch(spec,true);const code=await done;tell(ctx,code===0 ? `Stopped: ${spec.alias}` : `Stop failed (${code}); see ${log}`,code===0 ? 'info' : 'error');return code===0;});
    void updateLights(ctx);return;
   }
   if(action==='restart') {
    if ((spec as any).alwaysReady) {tell(ctx,`${spec.alias} is always available; nothing to restart.`,'info');return;}
    if(!await select(spec,ctx)) return;
    await operate(spec,ctx,async()=>{
     const {done,log}=hooks.launch(spec,true);const code=await done;
     if(code!==0) {tell(ctx,`Stop failed (${code}); see ${log}`,'error');return false;}
     return startLocked(spec,ctx,true);
    });
    void updateLights(ctx);
    return;
   }
    if(await start(spec,ctx,true)) await select(spec,ctx);
   void updateLights(ctx);
  }
 };
 pi.registerCommand('backend',backendCommand);
 registerMagpieCommand(pi,backendCommand.handler);
}
export default async function(pi:ExtensionAPI) {
 // Handshake with the engine hub at load time so `pi --list-models` and the
 // model picker see the remote catalog too (models + context come from /backends).
 const hub=new Hub();
 await hub.refresh();
 hub.registerAll(pi);
 coloredFooter(pi);
 createBackendExtension(pi,hub);
}
