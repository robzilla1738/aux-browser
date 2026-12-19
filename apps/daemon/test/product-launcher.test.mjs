import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {mkdtempSync, readFileSync, realpathSync, writeFileSync, chmodSync, mkdirSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {PassThrough} from 'node:stream';
import {test} from 'node:test';

const {supervisedLauncher, childEnvironment, resolveProgram, isProductLauncher, loadProductLauncher} = await import('../src/launcher.ts');
const {directLauncher} = await import('../src/tools/shell.ts');

/** A stand-in for process.mjs: records each launch; a child exits when told to. */
function standIn({refuse} = {}) {
  const launched = [], terminated = [], state = {admitted: true, cleanup: 0, all: 0};
  const module = {
    launch(file, args, options) {
      if (!state.admitted) throw new Error('Aux is shutting down.');
      if (refuse) throw Object.assign(new Error('spawn EPERM'), {code: 'EPERM'});
      const child = Object.assign(new EventEmitter(), {pid: 4000 + launched.length, stdout: new PassThrough(), stderr: new PassThrough(), stdin: options.stdin === 'pipe' ? new PassThrough() : null});
      child.finish = result => child.emit('settled', result);
      launched.push({file, args, options, child});
      return child;
    },
    settled: child => new Promise(resolve => child.once('settled', resolve)),
    terminate: async (child, grace) => { terminated.push([child.pid, grace]); },
    installExitCleanup: () => { state.cleanup++; },
    admitChildren: open => { state.admitted = open; },
    terminateAll: async () => { state.all++; },
  };
  return {module, launched, terminated, state};
}
const io = {onStdout() {}, onStderr() {}};

test('a launch carries an absolute path, the account\'s identity only where missing, no AUX_* or nested-agent markers', () => {
  const folder = realpathSync(mkdtempSync(path.join(tmpdir(), 'aux-launcher-'))), bin = path.join(folder, 'bin');
  mkdirSync(bin);
  writeFileSync(path.join(bin, 'git'), '#!/bin/sh\n');
  chmodSync(path.join(bin, 'git'), 0o755);
  writeFileSync(path.join(bin, 'notexec'), '');
  assert.equal(resolveProgram('git', '/', `:${bin}:/nowhere`), path.join(bin, 'git'));
  assert.equal(resolveProgram('./tool', folder, ''), path.join(folder, 'tool'));
  assert.throws(() => resolveProgram('notexec', '/', bin), {code: 'ENOENT', message: 'notexec: command not found'});
  const env = childEnvironment({PATH: '/p', TERM: 'xterm-256color', HOME: '/memory-home', AUX_DAEMON_PORT: '1', CLAUDECODE: '1', CLAUDE_CODE_ENTRYPOINT: 'x', CODEX_SANDBOX_NETWORK_DISABLED: '1',
    CODEX_THREAD_ID: 't', CURSOR_AGENT: '1', GROK_SESSION_ID: 'g', KEEP: 'yes'}, {homedir: '/Users/a', username: 'a', shell: '/bin/zsh'});
  assert.deepEqual(env, {PATH: '/p', TERM: 'xterm-256color', HOME: '/memory-home', KEEP: 'yes', USER: 'a', LOGNAME: 'a', SHELL: '/bin/zsh'});
});

test('results: done gives the exit, the group is emptied after it, kill reaches the group, stdin is piped on request', async () => {
  const {module, launched, terminated} = standIn(), launch = supervisedLauncher(module), out = [];
  const one = launch('/bin/echo', ['hi'], {cwd: '/', env: {PATH: '/bin'}, onStdout: chunk => out.push(String(chunk)), onStderr() {}, stdin: 'pipe'});
  assert.equal(isProductLauncher(launch), true);
  assert.ok(one.stdin, 'piped');
  launched[0].child.stdout.write('hi\n');
  launched[0].child.finish({exitCode: 0, signal: null});
  assert.deepEqual(await one.done, {exitCode: 0, signal: null});
  assert.deepEqual([out, terminated], [['hi\n'], []], 'a launch that ended keeps what it left running');
  const two = launch('/bin/sleep', ['9'], {cwd: '/', env: {}, ...io});
  assert.equal(two.stdin, undefined);
  launched[1].child.finish({exitCode: -1, signal: null, error: Object.assign(new Error('spawn EACCES'), {code: 'EACCES'})});
  await assert.rejects(two.done, {code: 'EACCES'});
  // A kill on a group that is gone does nothing.
  assert.doesNotThrow(() => two.kill('SIGINT'));
});

test('refusals: closed admission and the native\'s EPERM throw synchronously; a bare name not on PATH is command not found', async () => {
  const stand = standIn(), launch = supervisedLauncher(stand.module);
  stand.module.admitChildren(false);
  assert.throws(() => launch('/bin/echo', [], {cwd: '/', env: {}, ...io}), {message: 'Aux is shutting down.'});
  assert.throws(() => supervisedLauncher(standIn({refuse: true}).module)('/bin/echo', [], {cwd: '/', env: {}, ...io}), {code: 'EPERM'});
  assert.throws(() => launch('no-such-aux-program', [], {cwd: '/', env: {PATH: '/nowhere'}, ...io}), {message: 'no-such-aux-program: command not found'});
  // Loading installs the exit cleanup once; the daemon's own stop closes admission and ends every child.
  const loaded = standIn(), product = await loadProductLauncher(async () => loaded.module);
  await product.stop();
  assert.deepEqual([loaded.state.cleanup, loaded.state.admitted, loaded.state.all], [1, false, 1]);
});

test('every call site launches through the launcher it is given, never directLauncher', async () => {
  const {module, launched} = standIn(), launcher = supervisedLauncher(module);
  const finishAll = () => { for (const {child} of launched) child.finish({exitCode: 0, signal: null}); };
  // Mac apps.
  const {macApps} = await import('../src/computer/tools.ts'), {createMacApps} = await import('../src/aux-modules.ts');
  const opened = macApps({launcher}, createMacApps).activate('com.apple.TextEdit');
  await new Promise(resolve => setImmediate(resolve));
  finishAll();
  await opened;
  // A code terminal (stdin piped) and a git capture by bare name.
  const {supervisedProcesses} = await import('../src/code/processes.ts'), code = supervisedProcesses(launcher);
  code.launch('/bin/zsh', ['-l'], {cwd: '/', env: {PATH: '/usr/bin:/bin'}, stdin: 'pipe'});
  const captured = code.capture('git', ['status'], {cwd: '/', env: {PATH: '/usr/bin:/bin'}});
  await new Promise(resolve => setImmediate(resolve));
  finishAll();
  await captured;
  // The memory helper from files, its HOME kept; a launch.ts capture; the live bridge's capture.
  const {launchFromFiles} = await import('../src/memory/helper-process.ts');
  launchFromFiles(launcher, {executable: '/Apps/aux-memory', modelDir: '/m'}, '/memory-home')(io);
  const {capture, captureWith} = await import('../src/launch.ts');
  const one = capture({launcher}, '/bin/sh', ['-c', 'true']), two = captureWith(launcher)('/usr/bin/osascript', ['-e', 'x']);
  await new Promise(resolve => setImmediate(resolve));
  finishAll();
  await Promise.all([one, two]);
  const seen = launched.map(({file, options}) => [file, options.stdin, options.env.HOME === '/memory-home' ? 'kept' : '']);
  assert.deepEqual(seen.map(([file]) => file), ['/usr/bin/open', '/bin/zsh', '/usr/bin/git', '/Apps/aux-memory', '/bin/sh', '/usr/bin/osascript']);
  assert.equal(seen[1][1], 'pipe', 'the terminal\'s input is piped');
  assert.equal(seen[3][2], 'kept', 'the memory helper keeps its HOME');
});

test('inside Aux, directLauncher refuses by name: a site the product launcher missed is a clear failure, not spawn EPERM', () => {
  const had = Object.getOwnPropertyDescriptor(process, '_linkedBinding');
  Object.defineProperty(process, '_linkedBinding', {value: () => ({}), configurable: true, writable: true});
  try {
    assert.throws(() => directLauncher('/bin/echo', [], {cwd: '/', env: {}, ...io}), {name: 'AuxDirectLaunchRefused', code: 'AUX_DIRECT_LAUNCH_REFUSED'});
  } finally {
    if (had) Object.defineProperty(process, '_linkedBinding', had);
    else delete process._linkedBinding;
  }
});

test('the built entry passes the product launcher to startDaemon, and the process module is one file of the build', () => {
  const dist = new URL('../dist/', import.meta.url), record = JSON.parse(readFileSync(new URL('bundle.json', dist), 'utf8'));
  const entry = readFileSync(new URL(record.entry, dist), 'utf8');
  assert.match(entry, /Symbol\.for\("aux\.productLauncher"\)/, 'main.ts\'s launcher is in the entry');
  assert.equal(record.processModule.length, 1, `process.mjs in ${record.processModule.join(', ')}`);
  assert.ok(record.beforeReady.bytes < 224_000, `${record.beforeReady.bytes} bytes before ready`);
});

test('a launch keeps a descendant that outlives it; a capture empties its group once it has the result', async () => {
  const {captureWith} = await import('../src/launch.ts'), {supervisedProcesses} = await import('../src/code/processes.ts');
  const kills = [];
  const fake = () => ({done: Promise.resolve({exitCode: 0, signal: null}), kill: signal => kills.push(signal)});
  const launched = fake();
  await launched.done;
  assert.deepEqual(kills, [], 'nothing signals a finished launch by itself');
  await captureWith(fake)('/bin/sh', ['-c', 'sleep 30 &']);
  assert.deepEqual(kills, ['SIGKILL'], 'the folder picker\'s and launch.ts\'s capture');
  await supervisedProcesses(fake).capture('/usr/bin/git', ['status'], {cwd: '/', env: {}});
  assert.deepEqual(kills, ['SIGKILL', 'SIGKILL'], 'the code modules\' capture');
});

test('a capture whose program exits before reading its input reports the program, not the broken pipe (CI 48716125424)', async () => {
  const {supervisedProcesses} = await import('../src/code/processes.ts');
  const {Writable} = await import('node:stream');
  const epipe = () => new Writable({write: (chunk, encoding, next) => next(Object.assign(new Error('write EPIPE'), {code: 'EPIPE'}))});
  const exiting = exitCode => (file, args, options) => {
    queueMicrotask(() => options.onStderr(Buffer.from('error: expected item, found `fn`\n')));
    return {stdin: epipe(), done: new Promise(resolve => setTimeout(() => resolve({exitCode, signal: null}), 10)), kill() {}};
  };
  const options = {cwd: '/', env: {}, input: 'fn ('};
  const failed = await supervisedProcesses(exiting(1)).capture('rustfmt', [], options);
  assert.deepEqual({exitCode: failed.exitCode, error: failed.error}, {exitCode: 1, error: undefined});
  assert.match(failed.stderr, /expected item/);
  const quiet = await supervisedProcesses(exiting(0)).capture('rustfmt', [], options);
  assert.equal(quiet.exitCode, -1, 'exiting 0 without reading the input is still a failure');
  assert.match(quiet.error.message, /EPIPE/);
});

test('a code module\'s launch carries `unconfined` to the launcher: a dev server runs with no profile (statekey guest, 2026-11-28)', async () => {
  const {supervisedProcesses} = await import('../src/code/processes.ts');
  const seen = [];
  const fake = (file, args, options) => (seen.push(options.unconfined), {done: new Promise(() => {}), kill() {}, pid: 1});
  supervisedProcesses(fake).launch('/bin/sh', ['-c', 'true'], {cwd: '/', env: {}, unconfined: true});
  supervisedProcesses(fake).launch('/bin/sh', ['-c', 'true'], {cwd: '/', env: {}});
  assert.deepEqual(seen, [true, undefined]);
});
