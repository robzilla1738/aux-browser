import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { launchOwnedProcess } from './owned-process.mjs';

test('owned guardian cleans normal descendants and reports forced shutdown', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'aux-owned-group-'));
  try {
    const grandchild = join(directory, 'grandchild.mjs');
    const child = join(directory, 'child.mjs');
    await writeFile(grandchild, `import {writeFileSync} from 'node:fs';\nprocess.on('SIGTERM',()=>{if(process.env.STUBBORN!=='1'){writeFileSync(process.env.MARKER,'stopped');process.exit(0)}});\nprocess.send('ready');\nsetInterval(()=>{},1000);\n`);
    await writeFile(child, `import {spawn} from 'node:child_process';\nconst child=spawn(process.execPath,[process.env.GRANDCHILD],{env:process.env,stdio:['ignore','ignore','ignore','ipc']});\nchild.once('message',()=>process.exit(0));\n`);
    for (const stubborn of [false, true]) {
      const marker = join(directory, stubborn ? 'forced' : 'normal');
      const owned = await launchOwnedProcess(process.execPath, [child], { cwd: directory,
        env: { PATH: '/usr/bin:/bin', HOME: directory, TMPDIR: directory, GRANDCHILD: grandchild, MARKER: marker, STUBBORN: stubborn ? '1' : '0' } });
      assert(Number.isInteger(owned.pid));
      const result = await owned.done;
      assert.equal(result.childExitCode, 0);
      assert.equal(result.forced, stubborn);
      assert.equal(result.groupStopped, !stubborn);
      if (!stubborn) assert.equal(await readFile(marker, 'utf8'), 'stopped');
      assert.equal(await owned.stop(), result); // settled stop never signals again.
    }
    const missing = await launchOwnedProcess(join(directory, 'missing-executable'), [], { cwd: directory, env: { HOME: directory, PATH: '/usr/bin:/bin' } });
    assert.equal(missing.pid, null);
    const failure = await missing.done;
    assert.equal(failure.childExitCode, 1);
    assert.equal(failure.groupStopped, true);
    assert(failure.error);
    assert.equal(await missing.stop(), failure);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('guardian refuses launch queued after stop', { timeout: 10000 }, async () => {
  const { spawn } = await import('node:child_process');
  const { fileURLToPath } = await import('node:url');
  const directory = await mkdtemp(join(tmpdir(), 'aux-stop-before-launch-'));
  const marker = join(directory, 'launched');
  const guardian = spawn(process.execPath, [fileURLToPath(new URL('./owned-process-guardian.mjs', import.meta.url))],
    { cwd: directory, env: { PATH: '/usr/bin:/bin', HOME: directory }, detached: true, stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
  const closed = new Promise(resolve => guardian.once('close', resolve));
  try {
    await new Promise(resolve => guardian.once('spawn', resolve));
    guardian.send({ event: 'stop' });
    guardian.send({ event: 'launch', command: process.execPath,
      args: ['-e', `require('node:fs').writeFileSync(${JSON.stringify(marker)},'started')`], cwd: directory, env: { HOME: directory } });
    await closed;
    await assert.rejects(readFile(marker), { code: 'ENOENT' });
  } finally {
    if (guardian.exitCode === null && guardian.signalCode === null) guardian.kill('SIGKILL');
    await closed;
    await rm(directory, { recursive: true, force: true });
  }
});

test('launcher stops the browser it is still starting on SIGTERM', { timeout: 120000 }, async () => {
  const { spawn } = await import('node:child_process');
  const { createHash } = await import('node:crypto');
  const { mkdir, copyFile, access, readdir, realpath } = await import('node:fs/promises');
  const { setTimeout: delay } = await import('node:timers/promises');
  // The launcher compares canonical paths; tmpdir() is /var, which resolves to /private/var.
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'aux-launch-start-race-')));
  const scripts = join(directory, 'scripts');
  const library = join(scripts, 'lib');
  const build = join(directory, 'build');
  const app = join(build, 'Aux.app');
  const executable = join(app, 'Contents/MacOS/Aux');
  const policyFile = join(app, 'Contents/Resources/aux/apps/daemon/Aux Daemon.app/Contents/Resources/AuxFreshBootstrapPolicy.json');
  const acknowledged = join(directory, 'acknowledged');
  const release = join(directory, 'release');
  const stopped = join(directory, 'stopped');
  const started = join(directory, 'started');
  const fixture = join(directory, 'app.mjs');
  let launcher;
  let closed;
  try {
    await mkdir(library, { recursive: true });
    await mkdir(join(policyFile, '..'), { recursive: true });
    await mkdir(join(app, 'Contents/MacOS'), { recursive: true });
    const policy = JSON.stringify({ format: 'aux.fresh.bootstrap.policy.v9', role: 'daemon', accessGroup: 'ABCDE12345.dev.aux.local',
      authoritySelection: 'aux.fresh.authority.host-availability.v1', nativeHostLayout: 'embedded-daemon',
      taskLayout: 'aux.native.task-control-split.v1', storageLocation: { format: 'aux.current-os-user-location.v1' } });
    await writeFile(policyFile, policy, { mode: 0o600 });
    await writeFile(join(app, 'Contents/Resources/aux/bundle.json'), JSON.stringify({ version: 1, implementation: 'aux',
      identityProfile: 'aux-v1', stateIdentityVersion: 2, nativeStartupMode: 'ordinary-user-v1' }), { mode: 0o600 });
    await writeFile(join(build, 'receipt.json'), JSON.stringify({ stage: 'unsigned-development', build: 833, commit: 'f'.repeat(40),
      bootstrap: createHash('sha256').update(policy).digest('hex') }), { mode: 0o600 });
    await copyFile(new URL('../aux.mjs', import.meta.url), join(scripts, 'aux.mjs'));
    await copyFile(new URL('./owned-process.mjs', import.meta.url), join(library, 'real-owned-process.mjs'));
    await copyFile(new URL('./owned-process-guardian.mjs', import.meta.url), join(library, 'owned-process-guardian.mjs'));
    for (const name of ['aux-launch-identity.mjs', 'aux-user-launch.mjs', 'aux-ports.mjs', 'aux-ports.json'])
      await copyFile(new URL(`./${name}`, import.meta.url), join(library, name));
    await copyFile(new URL('./aux-development-home.mjs', import.meta.url), join(library, 'real-development-home.mjs'));
    // The fixture runs the assembly as it is and binds nothing; its temporary home is made under TMPDIR, the fixture's.
    await writeFile(join(library, 'aux-development-home.mjs'), `
      export * from './real-development-home.mjs';
      export const adhocSigned = async folder => folder + '/Aux.app';
      export async function assertAuxPortsFree() {}
    `);
    await writeFile(join(library, 'owned-process.mjs'), `
      import {launchOwnedProcess as actual} from './real-owned-process.mjs';
      import {writeFile,access} from 'node:fs/promises';
      import {setTimeout as delay} from 'node:timers/promises';
      export {ownGroupMembers} from './real-owned-process.mjs';
      export async function launchOwnedProcess(...args){
        const child=await actual(...args);
        await writeFile(process.env.ACKNOWLEDGED,'ready');
        while(true){try{await access(process.env.RELEASE);break}catch{await delay(10)}}
        return child;
      }
    `);
    // Native startup gets only a login session's variables, so the fixture's paths are written into the executable.
    await writeFile(executable, `#!/bin/sh\nSTARTED=${started} STOPPED=${stopped} exec ${process.execPath} ${fixture}\n`, { mode: 0o700 });
    await writeFile(fixture, `import {renameSync,writeFileSync} from 'node:fs';\nconst {HOME,CFFIXED_USER_HOME,AUX_DEVELOPMENT_HOME}=process.env;writeFileSync(process.env.STARTED+'.part',JSON.stringify({HOME,CFFIXED_USER_HOME,AUX_DEVELOPMENT_HOME}));renameSync(process.env.STARTED+'.part',process.env.STARTED);\nprocess.on('SIGTERM',()=>{writeFileSync(process.env.STOPPED,'stopped');process.exit(0)});\nsetInterval(()=>{},1000);\n`);
    launcher = spawn(process.execPath, [join(scripts, 'aux.mjs'), '--build', build], {
      cwd: directory, env: { PATH: '/usr/bin:/bin', TMPDIR: directory, ACKNOWLEDGED: acknowledged, RELEASE: release },
      stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    launcher.stderr.on('data', chunk => { stderr += chunk; });
    closed = new Promise(resolve => launcher.once('close', (code, signal) => resolve({ code, signal })));
    const waitFor = async path => {
      // Waits on the fixture itself: a launcher that exits early fails here at once, and a slow
      // machine just takes longer.
      let exited = false;
      closed.then(() => { exited = true; });
      for (;;) {
        try { await access(path); return; } catch { if (exited) break; await delay(20); }
      }
      assert.fail(`Development launch fixture did not become ready: ${stderr}`);
    };
    await waitFor(acknowledged);
    await waitFor(started);
    const homes = JSON.parse(await readFile(started, 'utf8'));
    assert.match(homes.HOME, new RegExp(`^${directory}/aux-development-home-`));
    assert.deepEqual(homes, { HOME: homes.HOME, CFFIXED_USER_HOME: homes.HOME, AUX_DEVELOPMENT_HOME: homes.HOME });
    launcher.kill('SIGTERM');
    // Let the signal reach the launcher while it still awaits the actual controller.
    // Releasing it must still stop the browser it started.
    await delay(100);
    await writeFile(release, 'release');
    assert.deepEqual(await closed, { code: 143, signal: null });
    assert.equal(await readFile(stopped, 'utf8'), 'stopped');
    assert.deepEqual((await readdir(directory)).filter(name => name.startsWith('aux-development-home-')), [], 'the temporary home is removed');
  } finally {
    await writeFile(release, 'release');
    if (launcher && launcher.exitCode === null && launcher.signalCode === null) launcher.kill('SIGTERM');
    if (closed) await closed;
    await rm(directory, { recursive: true, force: true });
  }
});
