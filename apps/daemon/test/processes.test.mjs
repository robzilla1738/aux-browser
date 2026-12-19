import assert from 'node:assert/strict';
import {lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import {after, test} from 'node:test';
import {loadBundle, tempHome} from './helpers.mjs';

const tools = await (await loadBundle()).loadTools();
const {home, remove} = tempHome('aux-daemon-processes-');
after(remove);
const cwd = path.join(home, 'work'), taskDir = path.join(home, 'task/u/0/sessions/chat-1');
for (const folder of [cwd, taskDir]) mkdirSync(folder, {recursive: true});
// Where every chat of the account has its background logs: beside `sessions`, by its real path.
const logs = path.join(realpathSync(path.join(home, 'task/u/0')), 'background');
const textOf = result => result.content[0].text;
// Whatever a failed test left running is stopped, so the run ends and shows the failure.
const made = [];
const track = value => (made.push(value), value);
after(() => Promise.allSettled(made.map(value => value.stopAll?.() ?? value.terminateAll?.())));
const waitFor = async check => {
  for (let tries = 0; !check(); tries++) {
    if (tries > 1200) throw new Error('timed out waiting');
    await new Promise(resolve => setTimeout(resolve, 25));
  }
};

test('a session keeps its first 8,000 and last 12,000 characters, and each read returns only what is new', () => {
  const output = tools.sessionOutput(5, 5);
  output.push('abc');
  assert.equal(output.unread(), 'abc');
  output.push('defghijklmnop');
  assert.equal(output.unread(), 'de\n[... 6 characters of output dropped ...]\nlmnop');
  assert.equal(output.unread(), '');
});

test('long terminal and foreground output remains readable, and starting a new session preserves older running work', async () => {
  const sessions = track(tools.createExecSessions({logs: {taskDir}}));
  const bash = tools.createBashTool({shell: {cwd}, execSessions: sessions, logs: {taskDir}});
  const command = `/usr/bin/awk 'BEGIN {for(i=0;i<40000;i++) printf "x"; printf "MIDDLE_SENTINEL"; for(i=0;i<40000;i++) printf "x";}'`;
  for (const flags of [{}, {yield_ms: 1000}]) {
    const result = await bash.execute('fixture', {title: 'Print test output', command, ...flags});
    const log = textOf(result).match(/Full (?:terminal )?log: ([^\]\n]+)/)?.[1];
    assert.ok(log);
    assert.equal(readFileSync(log, 'utf8').indexOf('MIDDLE_SENTINEL'), 40_000);
    assert.equal(result.details.exitCode, 0);
  }
  const ids = [], killed = [];
  for (let index = 0; index < 17; index++) {
    const started = await sessions.start(async () => {
      const end = Promise.withResolvers();
      return {done: end.promise, kill: signal => { killed.push(index); end.resolve({exitCode: null, signal}); }};
    });
    ids.push(started.id);
  }
  assert.equal(sessions.get(ids[0]).status, 'running');
  assert.deepEqual(killed, []);
  await sessions.terminateAll();
});

test('bash with yield_ms leaves an exec session; bash_interact reads it to its end, signals it, and fails as a result', async () => {
  const sessions = track(tools.createExecSessions()), bash = tools.createBashTool({shell: {cwd}, execSessions: sessions}), interact = tools.bashInteract(sessions);
  const started = await bash.execute('c', {title: 'wait', command: 'echo one; until [ -f go ]; do sleep 0.05; done; echo two', yield_ms: 250});
  const id = started.details.execSessionId;
  assert.ok(id >= 1000);
  assert.deepEqual([textOf(started), started.details], [`one\n\n[still running — exec_session_id: ${id}. Continue with bash_interact.]`, {runtime: 'local-bash', tty: false, execSessionId: id, status: 'running', exitCode: undefined}]);
  writeFileSync(path.join(cwd, 'go'), '');
  const done = await interact('c', {exec_session_id: id, wait_ms: 30_000});
  assert.deepEqual([textOf(done), done.details, done.isError], [`two\n\n[session ${id} exited with exit code 0]`, {runtime: 'local-terminal', tty: false, execSessionId: id, status: 'exited', exitCode: 0}, false]);
  // Ended sooner than its yield: its exit code, and on failure the hint its output matches.
  const quick = await bash.execute('c', {title: 'quick', command: 'echo "sudo: Operation not permitted"; exit 2', yield_ms: 30_000});
  assert.deepEqual([textOf(quick), quick.isError, quick.details.execSessionId], ['sudo: Operation not permitted\n\n[exit code 2]\n[hint] This command needs a terminal outside Aux. Ask the user to run it there with sudo.', true, undefined]);
  // Ordinary non-zero exit in yielded mode reports its exit code and output without marking a tool crash.
  const yieldedProbe = await bash.execute('c', {title: 'probe', command: 'echo missing; exit 1', yield_ms: 30_000});
  assert.deepEqual([textOf(yieldedProbe), yieldedProbe.details.exitCode, yieldedProbe.isError], ['missing\n\n[exit code 1]', 1, undefined]);
  // A yielded process killed by a signal IS an execution error (`isError: true`, with `details.signal`).
  const yieldedKilled = await bash.execute('c', {title: 'killed', command: 'kill -9 $$', yield_ms: 30_000});
  assert.deepEqual([yieldedKilled.isError, yieldedKilled.details.signal], [true, 'SIGKILL']);
  // A signal to the group; input to a session with no terminal; a session that is not there.
  const long = await bash.execute('c', {title: 'long', command: 'sleep 600', yield_ms: 250}), longId = Number(textOf(long).match(/exec_session_id: (\d+)/)[1]);
  const typed = await interact('c', {exec_session_id: longId, input: 'y\r'});
  assert.deepEqual([typed.isError, /^NOT_A_TTY: /.test(textOf(typed))], [true, true]);
  const killed = await interact('c', {exec_session_id: longId, signal: 'kill', wait_ms: 30_000});
  assert.equal(textOf(killed), `[session ${longId} killed]`);
  assert.match(textOf(await interact('c', {exec_session_id: longId, signal: 'interrupt'})), /^SESSION_NOT_RUNNING: /);
  assert.match(textOf(await interact('c', {exec_session_id: 1})), /^SESSION_NOT_FOUND: /);
  // A read-only sub-agent reads, but does not type.
  assert.match(textOf(await tools.bashInteract(sessions, {readOnly: true})('c', {exec_session_id: id, input: 'x'})), /Read-only subagents cannot send input/);
  // The chat's Stop ends every session.
  const left = await bash.execute('c', {title: 'left', command: 'sleep 600', yield_ms: 250});
  await sessions.terminateAll();
  assert.equal(sessions.size, 0);
  assert.match(textOf(await interact('c', {exec_session_id: left.details.execSessionId})), /^SESSION_NOT_FOUND: /);
});

test('tty: true runs on the terminal (input, a size, the terminal\'s environment); without one it fails PTY_UNAVAILABLE', async () => {
  const spawned = [];
  const fakePty = {spawn(file, args, options) {
    let onData, onExit;
    const terminal = {pid: 0, onData: listener => { onData = listener; }, onExit: listener => { onExit = listener; }, resize: (cols, rows) => spawned.at(-1).sizes.push([cols, rows]),
      write(data) { onData(`echo:${data}`); if (data === '\u0004') onExit({exitCode: 0}); }, kill() {}};
    spawned.push({file, args, options, sizes: []});
    setImmediate(() => onData('Password: '));
    return terminal;
  }};
  const sessions = track(tools.createExecSessions()), bash = tools.createBashTool({shell: {cwd}, execSessions: sessions, pty: () => fakePty}), interact = tools.bashInteract(sessions);
  const asked = await bash.execute('c', {title: 'login', command: 'login', tty: true});
  const id = asked.details.execSessionId;
  assert.deepEqual([textOf(asked), asked.details.tty], [`Password: \n[still running — exec_session_id: ${id}. Continue with bash_interact.]`, true]);
  assert.deepEqual([spawned[0].file, spawned[0].args, spawned[0].options.name, spawned[0].options.cols, spawned[0].options.rows], ['/bin/bash', ['-c', 'login'], 'xterm-256color', 80, 24]);
  assert.deepEqual(['TERM', 'NO_COLOR', 'PAGER', 'GIT_PAGER', 'GH_PAGER', 'PWD'].map(name => spawned[0].options.env[name]), ['xterm-256color', '1', 'cat', 'cat', 'cat', cwd]);
  await interact('c', {exec_session_id: id, resize: {cols: 2000, rows: 40}});
  assert.deepEqual(spawned[0].sizes, [[1000, 40]]);
  assert.equal(textOf(await interact('c', {exec_session_id: id, input: '\u0004'})), `echo:\u0004\n[session ${id} exited with exit code 0]`);
  const daemonApp = '/Applications/Aux.app/Contents/Resources/aux/apps/daemon/Aux Daemon.app';
  assert.equal(tools.nodePtyManifest(`${daemonApp}/Contents/MacOS/Aux Daemon`), `${daemonApp}/Contents/Resources/native/node-pty/package.json`);
  await assert.rejects(tools.createBashTool({shell: {cwd}, execSessions: sessions, pty: () => tools.loadPty({platform: 'linux'})}).execute('c', {title: 't', command: 'true', tty: true}),
    /^Error: PTY_UNAVAILABLE: unsupported native embedded target\.$/);
  await assert.rejects(tools.createBashTool({shell: {cwd}, execSessions: sessions, pty: () => tools.loadPty({execPath: path.join(home, 'nowhere/bin/aux'), platform: 'darwin', arch: 'arm64'})}).execute('c', {title: 't', command: 'true', tty: true}),
    /^Error: PTY_UNAVAILABLE: node-pty could not be loaded \(/);
  // ptyAvailable reflects whether node-pty is bundled beside the daemon binary; failureHint only suggests tty:true when a PTY is available.
  const bundleRoot = path.join(home, 'fake-daemon.app');
  mkdirSync(path.join(bundleRoot, 'Contents/Resources/native/node-pty'), {recursive: true});
  writeFileSync(path.join(bundleRoot, 'Contents/Resources/native/node-pty/package.json'), '{}');
  assert.equal(tools.ptyAvailable({execPath: path.join(bundleRoot, 'Contents/MacOS/Aux Daemon'), platform: 'darwin', arch: 'arm64'}), true);
  assert.equal(tools.ptyAvailable({execPath: path.join(bundleRoot, 'Contents/MacOS/Aux Daemon'), platform: 'linux', arch: 'arm64'}), false);
  assert.equal(tools.ptyAvailable({execPath: path.join(home, 'nowhere/bin/aux'), platform: 'darwin', arch: 'arm64'}), false);
  assert.match(tools.failureHint('Error: not a tty', {canTty: true}) ?? '', /tty:true/);
  assert.equal(tools.failureHint('Error: not a tty', {canTty: false}), undefined);
});

test('background terminals: started, their ending told once, peeked at, listed, killed, and limited in number', async () => {
  const told = [], start = (command, folder) => (onStdout, onStderr) => tools.launchCommand({}, command, folder, onStdout, onStderr);
  const registry = track(tools.createBackgroundProcesses({taskDir, deliver: async text => void told.push(text), limits: {...tools.BACKGROUND_LIMITS, running: 2}}));
  const bg = tools.backgroundTools(registry, {start, folder: given => given ? path.resolve(cwd, given) : cwd});
  const first = await bg.bg_start('c', {title: 'build', command: 'echo built; echo warned >&2'});
  assert.match(textOf(first), /^Started background terminal bt-1 "build" \(pid \d+, .*work\)\.\nThe command runs without stdin\./);
  await waitFor(() => told.length === 1);
  assert.match(told[0], /^Background terminal bt-1 "build" exited \(exit 0\) after \d+s\.\n\nstdout:\nbuilt\n\nstderr:\nwarned$/);
  assert.equal(readFileSync(path.join(logs, 'chat-1.bt-1.stdout.log'), 'utf8'), 'built\n', 'the full log is kept');
  // An ending bg_status has shown is not told again: here its first delivery failed, so it was still waiting.
  const later = [];
  let failOnce = true;
  const second = track(tools.createBackgroundProcesses({taskDir: path.join(taskDir, '../chat-3'), deliver: async text => {
    if (failOnce) { failOnce = false; throw new Error('not now'); }
    later.push(text);
  }}));
  const bg2 = tools.backgroundTools(second, {start, folder: () => cwd});
  await bg2.bg_start('c', {title: 'quiet', command: 'true'});
  await waitFor(() => !failOnce && second.find('bt-1').unreported);
  assert.match(textOf(await bg2.bg_status('c', {id: 'bt-1'})), /^bt-1 \[exited\] "quiet" \(pid \d+, \d+s, exit 0, .*work, stdout 0B, stderr 0B\)\n\nstdout: \(empty\)\n\nstderr: \(empty\)$/);
  await bg2.bg_start('c', {title: 'next', command: 'true'});
  await waitFor(() => later.length === 1);
  assert.match(later[0], /^Background terminal bt-2 "next" exited \(exit 0\) after \d+s\.\n\nstdout: \(empty\)$/, 'only the ending nobody saw');
  const server = await bg.bg_start('c', {title: 'serve', command: 'echo listening; sleep 600'});
  await waitFor(() => registry.find('bt-2').stdout.total > 0);
  assert.match(textOf(await bg.bg_status('c', {id: 'bt-2'})), /^bt-2 \[running\] "serve" \(pid \d+, \d+s, exit -, .*, stdout 10B, stderr 0B\)\n\nstdout:\nlistening\n\nstderr: \(empty\)$/);
  await bg.bg_start('c', {title: 'other', command: 'sleep 600'});
  await assert.rejects(bg.bg_start('c', {title: 'third', command: 'true'}), /2 background terminals are active\. Use bg_kill to free a slot/);
  assert.match(textOf(await bg.bg_list()), /^bt-1 \[exited\] "build" .*\nbt-2 \[running\] "serve" .*\nbt-3 \[running\] "other" /);
  // Killed whatever code it ends with once signalled (a shell may answer SIGTERM with exit 143).
  assert.match(textOf(await bg.bg_kill('c', {ids: ['bt-2', 'bt-1']})), /^Killed bt-2 "serve" \((?:SIGTERM|exit 143)\)\.\nbt-1 "build" was already exited \(exit 0\)\.$/);
  assert.equal(told.length, 1, 'a kill the model asked for is not told');
  await assert.rejects(bg.bg_status('c', {id: 'bt-9'}), /^Error: Unknown terminal id "bt-9"\. Known: bt-1, bt-2, bt-3\.$/);
  assert.ok(server.details.pid > 0);
  // Archive, delete and shutdown stop the rest and remove the chat's logs, and none start after.
  await registry.stopAll();
  assert.equal(registry.find('bt-3').state.status, 'killed');
  assert.deepEqual(readdirSync(logs).filter(name => name.startsWith('chat-1.')), []);
  await assert.rejects(bg.bg_start('c', {title: 'late', command: 'true'}), /closed/);
  // A read-only sub-agent starts nothing.
  await assert.rejects(tools.backgroundTools(registry, {start, folder: () => cwd, readOnly: true}).bg_start('c', {title: 'x', command: 'true'}), /Read-only subagents cannot use bg_start/);
});

test('a background log is never written through a path the chat\'s own commands can prepare', async () => {
  const chatDir = path.join(taskDir, '../chat-4'), old = path.join(chatDir, 'tmp/background'), mine = path.join(home, 'mine'), told = [];
  const start = (command, folder) => (onStdout, onStderr) => tools.launchCommand({}, command, folder, onStdout, onStderr);
  // What a sandboxed command can do before the daemon logs: links where the logs used to go (inside the chat's own
  // folder), and, where a mode lets it write there, in the logs' folder itself.
  mkdirSync(old, {recursive: true});
  mkdirSync(logs, {recursive: true});
  writeFileSync(mine, 'mine\n');
  for (const link of [path.join(old, 'bt-1.stdout.log'), path.join(old, 'bt-1.stderr.log'), path.join(logs, 'chat-4.bt-1.stdout.log')]) symlinkSync(mine, link);
  const registry = track(tools.createBackgroundProcesses({taskDir: chatDir, deliver: async text => void told.push(text)}));
  const bg = tools.backgroundTools(registry, {start, folder: () => cwd});
  await bg.bg_start('c', {title: 'first', command: 'echo out; echo err >&2'});
  await waitFor(() => told.length === 1);
  const first = path.join(logs, 'chat-4.bt-1.stdout.log');
  assert.deepEqual([readFileSync(mine, 'utf8'), readFileSync(first, 'utf8'), lstatSync(first).isFile()], ['mine\n', 'out\n', true], 'an earlier run\'s name is cleared, link or not, and made new');
  // A name taken between the clearing and the start is not opened: that process has its tail alone.
  symlinkSync(mine, path.join(logs, 'chat-4.bt-2.stdout.log'));
  await bg.bg_start('c', {title: 'second', command: 'echo again'});
  await waitFor(() => told.length === 2);
  assert.match(told[1], /\nstdout:\nagain$/);
  assert.equal(readFileSync(mine, 'utf8'), 'mine\n');
  // Nor is a folder that became a link followed (macOS refuses a link anywhere in the path).
  if (process.platform === 'darwin') {
    const aside = path.join(home, 'aside');
    mkdirSync(aside);
    renameSync(logs, `${logs}.real`);
    symlinkSync(aside, logs);
    await bg.bg_start('c', {title: 'third', command: 'echo elsewhere'});
    await waitFor(() => told.length === 3);
    assert.deepEqual(readdirSync(aside), []);
    rmSync(logs);
    renameSync(`${logs}.real`, logs);
  }
  await registry.stopAll();
  assert.deepEqual([readdirSync(logs).filter(name => name.startsWith('chat-4.')), readFileSync(mine, 'utf8')], [[], 'mine\n'], 'the logs go with the registry, a link by being unlinked');
});

test('a monitor\'s lines and its ending go as one message; a coding chat\'s command moves to the background at its limit or when a message arrives', async () => {
  const told = [], start = (command, folder) => (onStdout, onStderr) => tools.launchCommand({}, command, folder, onStdout, onStderr);
  let refuse = true;
  const registry = track(tools.createBackgroundProcesses({taskDir: path.join(taskDir, '../chat-2'), deliver: async text => {
    if (refuse) { refuse = false; throw new Error('the chat could not take it'); }
    told.push(text);
  }}));
  const bg = tools.backgroundTools(registry, {start, folder: () => cwd});
  const watching = await bg.bg_monitor('c', {description: 'log', command: 'printf "a\\nb\\n"; until [ -f go2 ]; do sleep 0.05; done; echo c'});
  assert.match(textOf(watching), /^Monitor mon-1 is watching "log" \(pid \d+, .*\) for 5m\./);
  await new Promise(resolve => setTimeout(resolve, 400));
  writeFileSync(path.join(cwd, 'go2'), '');
  await waitFor(() => told.some(text => text.includes('exited')));
  // The refused first delivery was kept, and went with what followed.
  assert.match(told.join('\n\n'), /^Monitor mon-1 "log": 2 new event\(s\)\.\na\nb\n\nMonitor mon-1 "log": 1 new event\(s\)\.\nc\n\nMonitor mon-1 "log" exited \(exit 0\) after \d+s with 3 event\(s\)\.$/);
  // At its limit, without a clock: the test fires it once the command has printed.
  let printed;
  const sawOutput = new Promise(resolve => { printed = resolve; }), pending = [], foreground = new Set();
  const bash = tools.createBashTool({shell: {cwd}, background: registry, foreground, timers: {set: callback => (pending.push(callback), callback), clear() {}},
    launch: (file, args, options) => tools.directLauncher(file, args, {...options, onStdout: chunk => { options.onStdout(chunk); printed(); }})}, {background: true});
  const running = bash.execute('c', {title: 'dev server', command: 'echo ready; sleep 600'});
  await sawOutput;
  pending.shift()();
  const moved = await running;
  assert.match(textOf(moved), /^Command did not complete within its 120s timeout\. It is still running in the background as bt-1 \(pid \d+\)\./);
  assert.ok(textOf(moved).includes(`Logs are at ${logs}/chat-2.bt-1.stdout.log and ${logs}/chat-2.bt-1.stderr.log.`));
  assert.match(textOf(moved), /completion message\. It runs until it ends, the chat is stopped or you stop it: use bg_status\(id: "bt-1"\).*bg_kill/);
  assert.deepEqual(moved.details, {runtime: 'local-bash', backgrounded: true});
  assert.match(textOf(await bg.bg_status('c', {id: 'bt-1'})), /\nstdout:\nready\n\nstderr: \(empty\)$/);
  // A message for the agent moves the foreground command.
  const second = bash.execute('c', {title: 'watch', command: 'echo started; sleep 600'});
  await waitFor(() => foreground.size === 1);
  for (const move of foreground) move('was still running when a message for you arrived');
  assert.match(textOf(await second), /^Command was still running when a message for you arrived\. It is still running in the background as bt-2 /);
  assert.equal(foreground.size, 0);
  await registry.stopAll();
});

test('with the background full, a command runs on in the foreground to 709\'s 10 minutes before it stops', async () => {
  const pending = [], full = {adopt: () => undefined};
  const bash = tools.createBashTool({shell: {cwd}, background: full, foreground: new Set(), timers: {set: (callback, ms) => (pending.push([callback, ms]), callback), clear() {}}}, {background: true});
  const running = bash.execute('c', {title: 'build', command: 'sleep 600'});
  await waitFor(() => pending.length === 1);
  assert.equal(pending[0][1], 120_000, 'it is offered to the background at 2 minutes');
  pending.shift()[0]();
  assert.deepEqual(pending.map(([, ms]) => ms), [480_000], 'refused there, it keeps running to 10 minutes');
  pending.shift()[0]();
  const ended = await running;
  assert.equal(ended.details.timedOut, true);
  assert.match(textOf(ended), /600/);
});

test('a moved command keeps the same full log and appends the rest of its output', async () => {
  const task = path.join(taskDir, '../moved-spool'), logs = {taskDir: task};
  const registry = track(tools.createBackgroundProcesses({...logs, deliver: async () => {}}));
  const foreground = new Set(), bash = tools.createBashTool({shell: {cwd}, background: registry, foreground, logs}, {background: true});
  const command = `/usr/bin/awk 'BEGIN { for(i=0;i<70000;i++) printf "x"; }'; while [ ! -f resume-spool ]; do sleep 0.05; done; echo resumed`;
  const run = bash.execute('move-spool', {title: 'Move output fixture', command});
  const artifact = path.join(task, 'tmp', 'bash-move-spool.stdout.log');
  await waitFor(() => {try {return statSync(artifact).size >= 70_000;} catch {return false;}});
  assert.equal([...foreground][0]('moved by fixture'), true);
  assert.match(textOf(await run), /still running in the background as bt-1/);
  assert.equal(registry.find('bt-1').logs.stdout, artifact);
  writeFileSync(path.join(cwd, 'resume-spool'), '');
  await waitFor(() => registry.find('bt-1').state.status === 'exited');
  assert.ok(readFileSync(artifact, 'utf8').startsWith('x'.repeat(70_000) + 'resumed\n'));
  await registry.stopAll();
});

test('a monitor keeps only the shown part of a line not yet ended, however long the process writes without a newline', async () => {
  const told = [], registry = track(tools.createBackgroundProcesses({taskDir: path.join(taskDir, '../chat-5'), deliver: async text => void told.push(text)}));
  let write, end;
  const done = new Promise(resolve => { end = resolve; });
  await registry.monitor({title: 'stream', cwd, timeoutMs: 60_000}, async onStdout => {
    write = text => onStdout(Buffer.from(text));
    // No pid: a fake process is never one a signal could reach.
    return {done, kill() {}};
  });
  for (let chunk = 0; chunk < 50; chunk++) write('x'.repeat(1000));
  write('y\nnext\nlast');
  end({exitCode: 0, signal: null});
  await waitFor(() => told.some(text => text.includes('exited')));
  const lines = told.join('\n').split('\n');
  assert.ok(lines.includes('x'.repeat(2000)), 'the long line, cut at 2,000 characters');
  assert.ok(lines.includes('next') && lines.includes('last'), 'the lines after it, and the last one at the end');
  await registry.stopAll();
});

const rg = tools.findRipgrep(path.join(home, 'task'));
test('rg and fd search the chat\'s folder with ripgrep', {skip: !rg && 'no ripgrep on this Mac'}, async () => {
  const project = path.join(home, 'search');
  mkdirSync(path.join(project, 'src/deep'), {recursive: true});
  writeFileSync(path.join(project, 'src/a.ts'), 'const needle = 1;\n');
  writeFileSync(path.join(project, 'src/deep/b.md'), 'Needle here\n');
  writeFileSync(path.join(project, 'notes.txt'), 'nothing\n');
  const context = {shell: {cwd: project}, taskDir, memoryDir: path.join(home, 'memory'), rg: () => rg};
  const search = tools.rgTool(context), find = tools.fdTool(context);
  // Grouped by file (DM-5): each path once, above its numbered lines.
  assert.deepEqual(textOf(await search('c', {pattern: 'needle'})).split('\n\n').sort(), ['src/a.ts\n1:const needle = 1;', 'src/deep/b.md\n1:Needle here']);
  assert.equal((await search('c', {pattern: 'needle'})).details.lines, 2, 'lines counts matches, not paths or gaps');
  assert.equal(textOf(await search('c', {pattern: 'needle', case_sensitive: true, path: 'src'})), 'src/a.ts\n1:const needle = 1;');
  assert.equal(textOf(await search('c', {pattern: 'absent'})), 'No matches found');
  assert.equal(textOf(await find('c', {})), 'notes.txt\nsrc/\nsrc/a.ts\nsrc/deep/\nsrc/deep/b.md');
  assert.equal(textOf(await find('c', {type: 'directory'})), 'src/\nsrc/deep/');
  assert.equal(textOf(await find('c', {extension: 'md'})), 'src/deep/b.md');
  assert.equal(textOf(await find('c', {pattern: '*.{ts,txt}', glob: true})), 'notes.txt\nsrc/a.ts');
  assert.equal(textOf(await find('c', {pattern: '^b\\.', max_depth: 2})), 'No files found');
  await assert.rejects(find('c', {pattern: '{a', glob: true}), /an unclosed \{/);
  await assert.rejects(tools.rgTool({...context, rg: () => undefined})('c', {pattern: 'x'}), /ripgrep is not available here: search with bash/);
});

test('a parent repository\'s info/exclude rules are seen from the folder searched', () => {
  assert.deepEqual(tools.excludesFrom('# note\n*.log\n/app/build/\n/other/x\n!app/keep.txt\n**/tmp\n', '/repo', '/repo/app'), ['*.log', '/build/', '!/keep.txt', '**/tmp']);
  assert.deepEqual(['a.ts', 'b/a.ts', 'x.md'].filter(name => tools.globPattern('**/*.ts').test(name)), ['a.ts', 'b/a.ts']);
});

test('a deleted chat\'s background logs go with it, whether or not its registry was made in this run; its neighbours\' stay', async () => {
  const {removeBackgroundLogs} = await import('../src/tools/processes.ts');
  const {mkdtempSync: makeTemp, mkdirSync: makeDir, readdirSync: list, rmSync: remove, writeFileSync: write} = await import('node:fs'), {tmpdir} = await import('node:os'), {join} = await import('node:path');
  const folder = join(makeTemp(join(tmpdir(), 'aux-bg-logs-')), 'background');
  makeDir(folder);
  for (const name of ['c1.bt-1.stdout.log', 'c1.bt-1.stderr.log', 'c1.mon-2.stdout.log', 'c10.bt-1.stdout.log', 'c1.notes.txt', 'c2.bt-1.stdout.log']) write(join(folder, name), 'x');
  removeBackgroundLogs(folder, 'c1');
  assert.deepEqual(list(folder).sort(), ['c1.notes.txt', 'c10.bt-1.stdout.log', 'c2.bt-1.stdout.log']);
  removeBackgroundLogs(join(folder, 'missing'), 'c1');
  remove(join(folder, '..'), {recursive: true, force: true});
});
