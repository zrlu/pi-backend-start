const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

// Login and Pi use the same backend configuration and process owner record.
(async () => {
  const home = path.join(os.homedir(), '.pi', 'agent');
  const version = fs.readFileSync(path.join(home, 'install/current-version'), 'utf8').trim();
  const { createJiti } = require(path.join(home, 'install/releases', version, 'node_modules/jiti/lib/jiti.cjs'));
  const jiti = createJiti(__filename);
  const { SPECS, isReady } = await jiti.import(path.join(__dirname, 'index.ts'));
  const { launchGateway } = await jiti.import(path.join(__dirname, 'gateway.ts'));
  const { withBackendLane } = await jiti.import(path.join(__dirname, 'lane-lock.ts'));
  const spec = SPECS.find(s => s.alias === 'magpie');
  if (!spec || spec.port !== 23425 || spec.env?.MAGPIE_ADDR !== '127.0.0.1:23425') throw Error('Magpie startup configuration must use port 23425');
  await withBackendLane(spec.port, async () => {
    if (await isReady(spec)) { console.log('Magpie ready :23425 (reused)'); return true; }
    const child = launchGateway(spec);
    await child.done;
    let exited;
    child.exited.then(code => { exited = code; });
    const deadline = Date.now() + spec.readySec * 1000;
    while (Date.now() < deadline) {
      if (exited !== undefined) throw Error(`Magpie exited ${exited}; see ${child.log}`);
      if (await isReady(spec)) { console.log('Magpie ready :23425'); return true; }
      await new Promise(resolve => setTimeout(resolve, 500));
    }
    throw Error(`Magpie startup timed out; see ${child.log}`);
  });
})().catch(error => { console.error(error.message); process.exitCode = 1; });
