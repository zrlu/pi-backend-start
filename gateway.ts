import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { readFileSync, writeFileSync, mkdirSync, rmSync, openSync, closeSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { homedir } from 'node:os';

const registry = Symbol.for('pi.backend.gateway.children');
const owned: Map<number, ChildProcess> = (globalThis as any)[registry] ??= new Map();

export function launchGateway(spec: { port: number; executable: string; start: string[]; ownershipFile?: string; env?: Record<string,string> }, stop = false) {
  const log = join(homedir(), '.pi', 'agent', 'backend-logs', `gateway-${spec.port}.log`);
  if (stop) {
    const child = owned.get(spec.port);
    if (!child || child.exitCode !== null) {
      if (!spec.ownershipFile) throw new Error('Gateway was started outside backend-start; stop it from its original app/process.');
      const record=JSON.parse(readFileSync(spec.ownershipFile,'utf8'));
      if(!Number.isInteger(record.pid)||record.pid<=0||!Number.isFinite(record.started)||record.executable!==spec.executable||JSON.stringify(record.args)!==JSON.stringify(spec.start)) throw new Error('Invalid gateway ownership record.');
      const quote=(value:string)=>"'"+value.replaceAll("'","''")+"'";
      const checks=spec.start.map(arg=>`$process.CommandLine.Contains(${quote(arg)})`).join(' -and ');
      const command=`$ErrorActionPreference='Stop'; $process=Get-CimInstance Win32_Process -Filter 'ProcessId=${record.pid}'; if(!$process){exit 0}; if($process.ExecutablePath -ne ${quote(spec.executable)} -or !(${checks||'$true'}) -or [Math]::Abs(($process.CreationDate.ToUniversalTime()-[DateTimeOffset]::FromUnixTimeMilliseconds(${record.started}).UtcDateTime).TotalMilliseconds) -gt 5000){throw 'Gateway process identity changed'}; Stop-Process -Id ${record.pid} -Force`;
      const done=new Promise<number>((resolve,reject)=>execFile('pwsh',['-NoProfile','-NonInteractive','-Command',command],{windowsHide:true,timeout:10000},error=>{
        if(error)reject(new Error('Could not verify and stop the recorded gateway process.'));
        else{rmSync(spec.ownershipFile!,{force:true});resolve(0);}
      }));
      return {done,log};
    }
    const done = new Promise<number>((resolve, reject) => {
      child.once('exit', () => { owned.delete(spec.port); if(spec.ownershipFile)rmSync(spec.ownershipFile,{force:true});resolve(0); });
      child.once('error', reject);
      if (!child.kill()) reject(new Error('Could not stop the owned gateway process.'));
    });
    return { done, log };
  }
  mkdirSync(dirname(log), {recursive:true});
  const fd = openSync(log, 'w', 0o600);
  let child: ChildProcess;
  try { child = spawn(spec.executable, spec.start, { windowsHide: true, detached: true, env: {...process.env,...spec.env}, stdio: ['ignore','ignore',fd] }); }
  finally { closeSync(fd); }
  const exited = new Promise<number>(resolve => child.once('exit', code => resolve(code ?? 1)));
  const started=Date.now();
  owned.set(spec.port, child);
  const done = new Promise<number>((resolve, reject) => {
    child.once('error', reject);
    child.once('spawn', () => {
      if(spec.ownershipFile){
        try{mkdirSync(dirname(spec.ownershipFile),{recursive:true});writeFileSync(spec.ownershipFile,JSON.stringify({pid:child.pid,started,executable:spec.executable,args:spec.start}),{mode:0o600});}
        catch{child.kill();reject(new Error('Cannot save gateway process ownership.'));return;}
      }
      child.unref(); resolve(0);
    });
  });
  child.once('exit', () => { if (owned.get(spec.port) === child) owned.delete(spec.port); });
  return { done, log, exited };
}

// Read the listening process start time, so reloading Pi does not reset uptime.
export async function gatewayStart(base: string): Promise<number | undefined> {
  const url = new URL(base);
  if (process.platform !== 'win32' || !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) return undefined;
  const port = Number(url.port || (url.protocol === 'https:' ? 443 : 80));
  const command = `$listener = Get-NetTCPConnection -LocalPort ${port} -State Listen -ErrorAction Stop | Select-Object -First 1; (Get-Process -Id $listener.OwningProcess -ErrorAction Stop).StartTime.ToUniversalTime().ToString('o')`;
  try {
    const output = await new Promise<string>((resolve, reject) => {
      execFile('pwsh', ['-NoProfile', '-NonInteractive', '-Command', command], { windowsHide: true, timeout: 5000 },
        (error, stdout) => error ? reject(error) : resolve(stdout));
    });
    const timestamp = Date.parse(output.trim());
    return Number.isFinite(timestamp) && timestamp <= Date.now() ? timestamp : undefined;
  } catch { return undefined; }
}
