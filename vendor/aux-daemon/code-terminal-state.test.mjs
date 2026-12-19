import assert from 'node:assert/strict';
import {execFile, execFileSync} from 'node:child_process';
import {existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {cleanTerminalOutput, neutralizeInheritedHistory} from './namespaces/code.mjs';
import {SHELL_FILES, readMarks, shellFilesRoot, shellLaunch} from './namespaces/code-shell-marks.mjs';

test('simultaneous terminals share one complete set of shell integration files', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'aux-terminal-marks-'));
  const terminals = await Promise.all(Array.from({length: 4}, () => shellFilesRoot(root)));
  assert.deepEqual(terminals, Array(4).fill(root));
  for (const [name, content] of Object.entries(SHELL_FILES)) assert.equal(readFileSync(path.join(root, name), 'utf8'), content);
});

test('a saved screen is drawn safely ahead of a new shell', () => {
  assert.equal(neutralizeInheritedHistory(''), '');
  assert.equal(neutralizeInheritedHistory('plain\n'), 'plain\n');
  assert.equal(neutralizeInheritedHistory('prompt $ '), 'prompt $ \r\n', 'the new prompt starts on its own line');
  const editor = neutralizeInheritedHistory('ls\n\x1b[?1049hvim screen');
  assert.ok(editor.includes('\x1b7\x1b[?1049l'), 'an editor left open is left');
  assert.ok(editor.includes(';2004l'), 'paste and mouse modes go back');
  assert.ok(!neutralizeInheritedHistory('a\x1b[?1049hb\x1b[?1049lc').includes('\x1b7'), 'a closed one stays closed');
  assert.equal(neutralizeInheritedHistory(`${'x'.repeat(50)}\n${'y'.repeat(10)}\n`, 20), `${'y'.repeat(10)}\n`, 'the newest lines are kept');
});

test('the shell’s command marks: where a command starts, with its line, and where it ends', () => {
  const read = (...chunks) => chunks.reduce(({marks, carry}, chunk) => { const next = readMarks(carry, chunk); return {marks: [...marks, ...next.marks], carry: next.carry}; }, {marks: [], carry: ''});
  assert.deepEqual(read('\x1b]133;A\x07$ \x1b]133;C;cmdline_url=npm%20run%20dev%3B%20echo%20100%25%0Adone\x07out\r\n\x1b]133;D;1\x1b\\').marks,
    [{type: 'prompt'}, {type: 'start', line: 'npm run dev; echo 100%\ndone'}, {type: 'end', code: 1}], 'kitty’s cmdline_url, as Aux’s zsh, bash and fish integration and fish 4 send it');
  assert.deepEqual(read('\x1b]633;E;ls \\x3b pwd \\\\ x;nonce\x07\x1b]633;C\x07\x1b]633;D\x07').marks,
    [{type: 'line', line: 'ls ; pwd \\ x'}, {type: 'start', line: null}, {type: 'end', code: null}], 'VS Code’s 633;E, and an end that gives no status');
  assert.deepEqual(read('\x1b]133;C;cmdline=git status\x07').marks, [{type: 'start', line: 'git status'}]);
  assert.deepEqual(read('\x1b]133;C;cmdline_url=bad%zz\x07').marks, [{type: 'start', line: 'bad%zz'}], 'a line that isn’t URL-encoded is kept as sent');
  // A mark split across reads, at every place it can be cut, is read once whole.
  const whole = 'a\x1b]6973;fish-ready=plain\x07\x1b]133;A;click_events=1\x1b\\\x1b]133;C;cmdline_url=make%20test\x1b\\b\x1b]133;D;2\x07c';
  for (let cut = 1; cut < whole.length; cut += 1)
    assert.deepEqual(read(whole.slice(0, cut), whole.slice(cut)).marks, [{type: 'ready', marked: false}, {type: 'prompt'}, {type: 'start', line: 'make test'}, {type: 'end', code: 2}], `cut at ${cut}`);
  assert.equal(readMarks('', 'title \x1b]0;x\x07 done').carry, '', 'other sequences are not kept for the next read');
  assert.equal(readMarks('', 'x\x1b]2;title\x07\x1b').carry, '\x1b', 'an escape at the end may start a mark');
  assert.equal(readMarks('', '\x1b]133;C;cmdline_url=x', 10).carry, '', 'nothing longer than the terminal keeps');
});

test('a shell gets Aux’s command marks without its own files changing', () => {
  const root = '/marks';
  assert.deepEqual(shellLaunch('/bin/zsh', {HOME: '/h'}, root), {args: ['-l'], env: {ZDOTDIR: '/marks/zsh'}, marks: true});
  assert.deepEqual(shellLaunch('/bin/zsh', {ZDOTDIR: '/h/.config/zsh'}, root).env, {AUX_SHELL_ZDOTDIR: '/h/.config/zsh', ZDOTDIR: '/marks/zsh'}, 'the person’s ZDOTDIR is put back');
  assert.deepEqual(shellLaunch('/opt/homebrew/bin/bash', {}, root), {args: ['--rcfile', '/marks/bash/aux.bash', '-i'], env: {}, marks: true});
  assert.deepEqual(shellLaunch('/opt/homebrew/bin/fish', {}, root).env, {XDG_DATA_DIRS: '/marks:/usr/local/share:/usr/share'});
  assert.deepEqual(shellLaunch('/opt/homebrew/bin/fish', {XDG_DATA_DIRS: '/x'}, root).env, {AUX_SHELL_XDG_DATA_DIRS: '/x', XDG_DATA_DIRS: '/marks:/x'});
  assert.deepEqual(shellLaunch('/usr/local/bin/nu', {}, root), {args: ['-l'], env: {}, marks: false}, 'a shell Aux has no integration for starts as before');
  assert.ok(SHELL_FILES['fish/vendor_conf.d/aux-shell-integration.fish'].includes('not status test-feature mark-prompt'), 'fish 4 marks its own commands');
});

test('a command’s output as plain text', () => {
  const raw = 'npm test\r\n\x1b[32mok\x1b[0m 1\r\nprogress 10%\rprogress 100%\r\nab\bc\r\n\x1b]133;D;0\x07~/repo $ ';
  assert.equal(cleanTerminalOutput(raw, 'npm test'), 'ok 1\nprogress 100%\nac');
  const long = cleanTerminalOutput(`cmd\n${'z'.repeat(500)}\nprompt`, 'cmd', 100);
  assert.ok(long.length < 200 && long.includes('characters left out'));
});

const repo = () => {
  const root = mkdtempSync(path.join(tmpdir(), 'aux-code-state-'));
  const git = (...args) => execFileSync('git', args, {cwd: root, env: {...process.env, GIT_AUTHOR_NAME: 'T', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 'T', GIT_COMMITTER_EMAIL: 't@t'}}).toString();
  git('init', '-q', '-b', 'main');
  writeFileSync(path.join(root, 'a.txt'), 'one\n');
  mkdirSync(path.join(root, 'src'));
  writeFileSync(path.join(root, 'src', 'main.js'), 'console.log(1)\n');
  writeFileSync(path.join(root, '.gitignore'), 'ignored.txt\n');
  writeFileSync(path.join(root, 'ignored.txt'), 'no\n');
  git('add', '-A');
  git('commit', '-q', '-m', 'init');
  return {root, git};
};
/** The code namespace with stand-ins, each chat's task folder under `home` (Aux's task home in the daemon). */
const namespace = async (chats, home) => {
  const {create} = await import(`./namespaces/code.mjs?${Math.random()}`);
  const chain = () => new Proxy(() => {}, {get: () => chain, apply: () => chain()});
  const store = new Map(chats.map(chat => [chat.id, chat]));
  const code = {SessionStore: {get: (_, id) => store.get(id), update: (_, id, changes) => Object.assign(store.get(id), changes), listFull: () => [],
    listByParentId: (_, parent) => [...store.values()].filter(chat => chat.parentId === parent), listAllMessages: async (_, id) => store.get(id)?.messages ?? []},
  EventBus: {on: () => {}, emit: () => {}}, GlobalAgentSessionServer: {isRunning: () => false, getLoadedAgent: () => null},
  getSessionTaskDir: chat => path.join(home, 'u', '0', 'sessions', chat.id), getAccountRoot: () => '/account', settings: () => ({get: () => ({})}),
  permissionForMode: () => ({}), mergePermissionConfig: (a, b) => ({...a, ...b})};
  const procedures = create({accountProcedure: {input: () => ({query: handler => handler, mutation: handler => handler})}, z: new Proxy({}, {get: () => chain}),
    TRPCError: class extends Error { constructor({message}) { super(message); } }, code});
  return (sessionId, name, input = {}) => procedures[name]({ctx: {accountId: 1}, input: {sessionId, ...input}});
};
const chat = (id, cwd, extra = {}) => ({id, cwd, title: 'T', permissionMode: 'default', runtimeConfig: {workingDirs: []}, ...extra});
const until = async (check, ms = 10_000) => { for (const end = Date.now() + ms; Date.now() < end; await new Promise(resolve => setTimeout(resolve, 100))) { const value = await check(); if (value) return value; } return check(); };

test('a chat opens its shell in its own folder', async () => {
  const home = mkdtempSync(path.join(tmpdir(), 'aux-shell-folders-')), account = path.join(home, 'u', '0');
  const project = path.join(home, 'my-folder');
  for (const folder of [account, project]) mkdirSync(folder, {recursive: true});
  const call = await namespace([chat('ordinary', account), chat('project', project)], home);
  assert.equal((await call('ordinary', 'terminalSlots')).terminals[0].cwd, account);
  assert.equal((await call('project', 'terminalSlots')).terminals[0].cwd, project);
});

test('quick open lists the repository’s files and reads one; side chats keep no checkpoints', async () => {
  const {root} = repo(), home = mkdtempSync(path.join(tmpdir(), 'aux-home-'));
  const call = await namespace([chat('c1', root), chat('s1', root, {parentId: 'c1', trigger: {type: 'sidechat'}, messages: []})], home);
  writeFileSync(path.join(root, 'new.txt'), 'untracked\n');
  assert.deepEqual((await call('c1', 'files')).files, ['.gitignore', 'a.txt', 'new.txt', 'src/main.js'], 'untracked files too, ignored ones not');
  assert.equal((await call('c1', 'file', {path: 'src/main.js'})).text, 'console.log(1)\n');
  await assert.rejects(call('c1', 'file', {path: '../outside'}), /isn’t in this chat’s repository/);
  assert.equal((await call('s1', 'status')).repo, false, 'a side chat’s card is its chat’s');
  const {checkpoints} = await call('c1', 'checkpoints');
  assert.deepEqual(checkpoints, []);
});

test('the terminal’s screen survives a restart; shell mode runs a line there and reports it', {timeout: 60_000}, async () => {
  const {root} = repo(), home = mkdtempSync(path.join(tmpdir(), 'aux-home-')), saved = path.join(home, 'u', '0', 'cache', 'terminals', 'c2.log');
  let call = await namespace([chat('c2', root)], home), screen;
  try {
    await call('c2', 'terminalOpen', {cols: 100, rows: 30});
    const {id} = await call('c2', 'terminalRun', {command: "printf 'aux-%s\\n' 42", cols: 100, rows: 30});
    const result = await until(async () => { const read = await call('c2', 'terminalRunResult', {id, wait: 1000}); return read?.done && read; }, 20_000);
    assert.equal(result.done, true);
    assert.match(result.output, /^aux-42$/m, `the output: ${JSON.stringify(result.output)}`);
    const read = await call('c2', 'terminalRead', {since: 0});
    assert.ok('command' in read && 'last' in read, 'the read carries the chips');
    assert.ok(await until(() => existsSync(saved) && readFileSync(saved, 'utf8').includes('aux-42')), 'the screen is saved in the task home');
    screen = readFileSync(saved, 'utf8');
  } finally {
    await call('c2', 'terminalClose').catch(() => {});
  }
  assert.equal(existsSync(saved), false, 'ending the shell takes its screen away');
  // A new daemon: the shell is gone, the screen it saved comes back ahead of a new one.
  writeFileSync(saved, screen);
  call = await namespace([chat('c2', root)], home);
  try {
    const opened = await call('c2', 'terminalOpen', {cols: 100, rows: 30});
    assert.equal(opened.restored, true);
    assert.match((await call('c2', 'terminalRead', {since: 0})).data, /aux-42/);
  } finally {
    await call('c2', 'terminalClose').catch(() => {});
  }
});

// The shell-mode race (it failed under a loaded full suite with an empty output): a stand-in shell that, like a busy
// machine, takes its time to echo what was typed and to answer it.
import {EventEmitter} from 'node:events';
import {PassThrough} from 'node:stream';
import {SHELL_RUN_PACE, createTerminalSessions} from './namespaces/code-terminal.mjs';

/** Shell mode's pace for the stand-in shells: a tenth of Aux's own, and a grace their slow steps (150 ms) come after, so
 * they are slow against the deadlines the terminal is read by without taking seconds. */
const PACE = {startQuietMs: 25, quietMs: 30, unmarkedMs: 70, marksGraceMs: 100};

/** A shell on a stand-in terminal: a prompt at start; each typed line echoed after `echoMs`, answered after `answerMs`
 * more, then a new prompt. `marks`: it reports where each command ends (OSC 133;D), as fish does. */
function slowShell({echoMs, answerMs, marks = false, answer = line => line.startsWith('printf') ? 'aux-42\r\n' : '', exitMs = 0, controlsBeforeAnswer = ''}) {
  const launched = [];
  const launch = () => {
    const child = new EventEmitter(), stdout = new PassThrough(), stderr = new PassThrough(), stdin = new PassThrough();
    Object.assign(child, {stdout, stderr, stdin});
    const timers = new Set(), later = (ms, work) => { const timer = setTimeout(() => { timers.delete(timer); work(); }, ms); timers.add(timer); };
    later(10, () => stdout.write('\x1b]6973;not a tty\x07% '));
    stdin.on('data', chunk => {
      const line = String(chunk).replace(/\r$/, '');
      later(echoMs, () => {
        stdout.write(`${line}\r\n${controlsBeforeAnswer}`);
        later(answerMs, () => stdout.write(`${answer(line)}${marks ? '\x1b]133;D;0\x07' : ''}% `));
      });
    });
    // `exitMs`: the shell says goodbye and goes a moment after it is told to (a shell's logout line, under load).
    child.kill = () => { for (const timer of timers) clearTimeout(timer); if (!exitMs) return child.emit('exit', null, 'SIGTERM'); setTimeout(() => stdout.write('logout\r\n'), exitMs / 2); setTimeout(() => child.emit('exit', null, 'SIGTERM'), exitMs); };
    launched.push(child);
    return child;
  };
  return {launched, processes: () => ({launch, terminate: async child => child.kill()})};
}
const sessions = (shell, historyOf = () => null) => {
  const terminals = new Map();
  const terminal = createTerminalSessions({terminals, processes: shell.processes, run: async () => ({code: 1, stdout: ''}), toolEnv: async () => ({SHELL: shell.executable ?? '/bin/zsh', PATH: ''}),
    which: file => file, historyOf, logger: {warn() {}}, pace: PACE});
  return {terminals, terminal};
};
test('the script fallback waits for post-stty readiness, including split marks and close before ready', async () => {
  for (const closeEarly of [false, true]) {
    const child = Object.assign(new EventEmitter(), {stdout: new PassThrough(), stderr: new PassThrough(), stdin: new PassThrough()});
    const shell = {processes: () => ({launch: () => child, terminate: async () => child.emit('exit', null, 'SIGTERM')})};
    const {terminal} = sessions(shell), term = terminal.startTerminal('early', '/', {cols: 80, rows: 24});
    await term.ready;
    let input = '';
    child.stdin.on('data', chunk => { input += chunk; });
    const send = seq => terminal.writeTerminal(term, String(seq), {writerId: 'phone', seq});
    const responses = Promise.allSettled([send(1), send(1), send(2)]);
    child.stdout.write('x'.repeat(5000) + '\x1b]69');
    child.stderr.write('startup diagnostic\n');
    child.stdout.write('73;/dev/ttys002;513');
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(input, '');
    assert.equal(term.input.ack('phone'), 0);
    if (closeEarly) {
      await terminal.closeTerminal(term);
      const [first, duplicate, next] = await responses;
      assert.match(first.reason.message, /terminal has closed/);
      assert.match(duplicate.reason.message, /terminal has closed/);
      assert.match(next.reason.message, /sequence is out of order/);
      assert.equal(input, '');
      assert.equal(term.input.ack('phone'), 0);
    } else {
      child.stdout.write('\x07$ ');
      const results = await responses;
      assert.deepEqual(results.map(r => r.value.ackSeq), [1, 1, 2]);
      assert.equal(results[1].value.duplicate, true);
      assert.equal(input, '12');
      assert.equal(term.shellPid, 513);
      await terminal.closeTerminal(term);
    }
  }
});

const runToEnd = async (terminal, id, command) => {
  const {id: run} = await terminal.shellRun(id, command);
  for (const end = Date.now() + 20_000; Date.now() < end;) { const read = await terminal.shellRunOf(id, run, 1000); if (read.done) return read; }
  throw Error('the command never finished');
};

test('shell mode waits for the shell to answer, however slowly it echoes (a loaded machine)', {timeout: 60_000}, async () => {
  for (const [echoMs, answerMs] of [[150, 10], [10, 150], [150, 150]]) {
    const {terminal} = sessions(slowShell({echoMs, answerMs}));
    const term = terminal.startTerminal('c1', '/', {cols: 80, rows: 24});
    const result = await runToEnd(terminal, 'c1', "printf 'aux-%s\\n' 42");
    assert.match(result.output, /^aux-42$/m, `echo after ${echoMs} ms, answer ${answerMs} ms later: ${JSON.stringify(result.output)}`);
    await terminal.closeTerminal(term);
  }
  // A command with no output ends at its next prompt; a shell that marks command ends is believed at once.
  const silent = sessions(slowShell({echoMs: 120, answerMs: 80}));
  silent.terminal.startTerminal('c2', '/', {cols: 80, rows: 24});
  const quiet = await runToEnd(silent.terminal, 'c2', 'true');
  assert.ok(quiet.done && !/\btrue\b/.test(quiet.output), `it ends, without its own echo: ${JSON.stringify(quiet.output)}`);
  const marked = sessions(slowShell({echoMs: 90, answerMs: 90, marks: true}));
  marked.terminal.startTerminal('c3', '/', {cols: 80, rows: 24});
  const read = await runToEnd(marked.terminal, 'c3', "printf 'aux-%s\\n' 42");
  assert.equal(read.exitCode, 0);
  assert.match(read.output, /^aux-42$/m);
});

test('the tty marker alone is not a ready prompt for queued shell input', {timeout: 15_000}, async () => {
  const timers = new Set(), later = (ms, work) => { const timer = setTimeout(() => {timers.delete(timer); work();}, ms); timers.add(timer); };
  const child = new EventEmitter(), stdout = new PassThrough(), stderr = new PassThrough(), stdin = new PassThrough();
  let promptReady = false, inputBeforePrompt = false;
  Object.assign(child, {stdout, stderr, stdin});
  const shell = {processes: () => ({launch() {
    later(10, () => stdout.write('\x1b]6973;not a tty\x07'));
    // Its first prompt well after the quiet that has a shell just started taken to have drawn one.
    later(150, () => {promptReady = true; stdout.write('\x1b]133;A\x07\x1b]133;B\x07');});
    stdin.on('data', chunk => {
      // The tty echoes typeahead while the shell is still starting; its first prompt is not this command's answer.
      inputBeforePrompt ||= !promptReady;
      stdout.write(`${String(chunk).replace(/\r$/, '')}\r\n`);
      later(150, () => stdout.write('\x1b]133;C\x07aux-42\r\n\x1b]133;D;0\x07% '));
    });
    return child;
  }, terminate: async () => {for (const timer of timers) clearTimeout(timer); child.emit('exit', null, 'SIGTERM');}})};
  const {terminal} = sessions(shell), term = terminal.startTerminal('startup-race', '/', {cols: 80, rows: 24});
  try {
    const result = await runToEnd(terminal, 'startup-race', "printf 'aux-%s\\n' 42");
    assert.equal(result.output, 'aux-42');
    assert.equal(inputBeforePrompt, false, 'the startup marker does not admit input before the first prompt');
  } finally {
    await terminal.closeTerminal(term);
  }
});

test('prompt controls after the echoed line are not a command response', {timeout: 15_000}, async () => {
  const {terminal} = sessions(slowShell({echoMs: 10, answerMs: 150, controlsBeforeAnswer: '\x1b]133;B\x07\x1b[?2004h'}));
  const term = terminal.startTerminal('control-only', '/', {cols: 80, rows: 24});
  try {
    assert.equal((await runToEnd(terminal, 'control-only', "printf 'aux-%s\\n' 42")).output, 'aux-42');
  } finally {
    await terminal.closeTerminal(term);
  }
});

test('a fish login greeting cannot admit shell input before the first prompt', async t => {
  const child = new EventEmitter(), stdout = new PassThrough(), stderr = new PassThrough(), stdin = new PassThrough();
  let typed = '';
  Object.assign(child, {stdout, stderr, stdin});
  stdin.on('data', input => {
    typed = String(input);
    stdout.write('\x1b]133;C;cmdline=echo ready\x07ready\r\n\x1b]133;D;0\x07');
  });
  const shell = {executable: '/usr/local/bin/fish', processes: () => ({
    launch: () => child,
    terminate: async () => child.emit('exit', null, 'SIGTERM'),
  })};
  const {terminal} = sessions(shell), term = terminal.startTerminal('fish-login', '/', {cols: 80, rows: 24});
  try {
    await term.ready;
    t.mock.timers.enable({apis: ['Date'], now: Date.now()});
    const pending = terminal.shellRun('fish-login', 'echo ready');
    await Promise.resolve();
    t.mock.timers.tick(6000);
    stdout.write('\x1b]6973;not a tty\x07Welcome to fish\r\n');
    await new Promise(resolve => setTimeout(resolve, 70));
    assert.equal(typed, '', 'the greeting is earlier than the first prompt');
    stdout.write('\x1b]133;A\x07fish> ');
    await Promise.resolve();
    t.mock.timers.tick(300);
    const run = await pending;
    assert.equal(typed, 'echo ready\r');
    assert.equal((await terminal.shellRunOf('fish-login', run.id, 1000)).exitCode, 0);
  } finally {
    await terminal.closeTerminal(term);
  }
});

test('a fish prompt and a repaint cannot finish a pending command or replace its exit status', async t => {
  const child = new EventEmitter(), stdout = new PassThrough(), stderr = new PassThrough(), stdin = new PassThrough();
  const prompt = Promise.withResolvers();
  Object.assign(child, {stdout, stderr, stdin});
  stdin.on('data', () => stdout.write('sh -c "exit 3"\r\nprompt repaint\r\n'));
  const shell = {executable: '/usr/local/bin/fish', processes: () => ({
    launch: () => {
      queueMicrotask(() => {
        stdout.write('\x1b]6973;not a tty\x07\x1b]133;A;click_events=1\x1b\\fish> ');
        prompt.resolve();
      });
      return child;
    },
    terminate: async () => child.emit('exit', null, 'SIGTERM'),
  })};
  const {terminal} = sessions(shell), term = terminal.startTerminal('fish-prompt', '/', {cols: 80, rows: 24});
  try {
    await prompt.promise;
    const run = await terminal.shellRun('fish-prompt', 'sh -c "exit 3"');
    t.mock.timers.enable({apis: ['Date'], now: Date.now()});
    t.mock.timers.tick(6000);
    assert.equal((await terminal.shellRunOf('fish-prompt', run.id, 500)).done, false);
    stdout.write('\x1b]133;C;cmdline_url=sh%20-c%20%22exit%203%22\x07\x1b]133;D;3\x07\x1b]133;D\x07');
    const ended = await terminal.shellRunOf('fish-prompt', run.id, 1000);
    assert.deepEqual([ended.done, ended.exitCode, term.last?.exitCode], [true, 3, 3]);
  } finally {
    await terminal.closeTerminal(term);
  }
});

test('a closed terminal\'s screen is not saved again after it is removed', {timeout: 30_000}, async t => {
  const home = mkdtempSync(path.join(tmpdir(), 'aux-home-')), saved = path.join(home, 'c4.log');
  const shell = slowShell({echoMs: 10, answerMs: 10, exitMs: 200}), {terminals, terminal} = sessions(shell, () => saved);
  const term = terminal.startTerminal('c4', '/', {cols: 80, rows: 24});
  await term.ready;
  await until(() => term.outputs > 0);
  // As terminalClose does: the screen is removed as soon as the shell is told to end; the shell still prints its
  // logout line and exits after that, which would schedule a save of the screen just removed.
  terminals.delete('c4');
  terminal.stopSaving(term);
  // From here on node:test's clock: the shell's goodbye after the close, and every save it could schedule, run without being
  // waited for. Each step lets what the shell printed be read before the next, as on a real clock.
  t.mock.timers.enable({apis: ['setTimeout']});
  const elapse = async ms => { t.mock.timers.tick(ms); await new Promise(resolve => setImmediate(resolve)); };
  await terminal.closeTerminal(term);
  await term.saving;
  await terminal.dropHistory('c4');
  await elapse(100);
  await elapse(100);
  t.mock.timers.runAll();
  await term.saving;
  assert.equal(existsSync(saved), false, 'neither the pending save nor the one the exit makes put the screen back');
});

test('the chips follow the shell’s marks: the command in front, then how it ended', {timeout: 15_000}, async () => {
  const child = new EventEmitter(), stdout = new PassThrough(), stderr = new PassThrough(), stdin = new PassThrough();
  Object.assign(child, {stdout, stderr, stdin});
  const shell = {processes: () => ({launch: () => (setTimeout(() => stdout.write('\x1b]6973;/dev/ttys009;4242\x07% '), 10), child),
    terminate: async () => child.emit('exit', null, 'SIGTERM')})};
  const {terminal} = sessions(shell), term = terminal.startTerminal('chips', '/', {cols: 80, rows: 24});
  try {
    await until(() => term.outputs > 0);
    assert.deepEqual([term.tty, term.shellPid], ['/dev/ttys009', 4242], 'the shell names its terminal and its pid');
    assert.deepEqual(terminal.chips(term), {command: null, last: null});
    stdout.write('npm run dev\r\n\x1b]133;C;cmdline_url=npm%20run');
    await until(() => term.outputs > 1);
    assert.equal(terminal.chips(term).command, null, 'half a mark is not a command yet');
    stdout.write('%20dev\x07listening\r\n');
    assert.deepEqual(await until(() => terminal.chips(term).command), {label: 'npm run dev'});
    stdout.write('^C\r\n\x1b]133;D;130\x07% ');
    const {command, last} = await until(() => terminal.chips(term).last && terminal.chips(term));
    assert.equal(command, null);
    assert.deepEqual([last.label, last.exitCode], ['npm run dev', 130]);
    stdout.write('\x1b]133;D\x07% ');
    await until(() => term.outputs > 4);
    assert.equal(terminal.chips(term).last.exitCode, 130, 'an end with no status and nothing in front changes nothing');
  } finally {
    await terminal.closeTerminal(term);
  }
});

// Real shells, in a home of their own, each with Aux's integration (fish also as fish 4 marks by itself).
import {launcher, which} from './namespaces/code-git.mjs';
const fish = ['/opt/homebrew/bin/fish', '/usr/local/bin/fish'].find(existsSync);
const shells = [['/bin/zsh'], ['/bin/bash'], ...(fish ? [[fish], [fish, 'no-mark-prompt']] : [])];
for (const [shell, feature] of shells.filter(([file]) => existsSync(file))) {
  test(`${path.basename(shell)}${feature ? ` (${feature})` : ''} marks its commands for the chips`, {timeout: 60_000}, async () => {
    const home = mkdtempSync(path.join(tmpdir(), 'aux-marks-home-')), terminals = new Map();
    const env = {PATH: '/usr/bin:/bin:/usr/sbin:/sbin', HOME: home, SHELL: shell, LANG: 'en_US.UTF-8', BASH_SILENCE_DEPRECATION_WARNING: '1', ...(feature ? {fish_features: feature} : {})};
    const terminal = createTerminalSessions({terminals, processes: launcher, run: async () => ({code: 1, stdout: ''}), toolEnv: async () => env,
      which: file => (file.startsWith('/') ? file : which(file, env.PATH)), logger: {warn() {}}});
    const term = terminal.startTerminal('real', home, {cols: 100, rows: 30});
    try {
      await term.ready;
      const failed = await runToEnd(terminal, 'real', 'sh -c "exit 3"');
      assert.equal(failed.exitCode, 3, 'the end mark’s status');
      assert.deepEqual([term.last?.label, term.last?.exitCode], ['sh -c "exit 3"', 3], 'the last command, as the shell reported its line');
      // Keep the command in front until the observer has seen its start mark. A short sleep
      // can finish before the test process gets scheduled, delivering both marks in one read.
      const label = `sh -c 'read release'; echo "a;b%c"`;
      term.child.stdin.write(label + '\r');
      assert.deepEqual(await until(() => terminal.chips(term).command, 10_000), {label}, 'the command in front');
      term.child.stdin.write('continue\r');
      const last = await until(() => terminal.chips(term).command === null && term.last?.label === label && term.last, 10_000);
      assert.equal(last.exitCode, 0);
      const zdotdir = path.basename(shell) === 'zsh' ? await runToEnd(terminal, 'real', 'print -r -- "${ZDOTDIR-unset}"') : null;
      if (zdotdir) assert.equal(zdotdir.output, 'unset', 'zsh’s ZDOTDIR is the person’s own again');
    } finally {
      await terminal.closeTerminal(term);
    }
  });
}

// Keep the greeting open across the first shell probe. A bounded read on the PTY
// retains an early release and fails if the command itself arrives before the prompt.
const slowGreeting = `printf 'STARTUP GREETING\\n'
/bin/bash -c 'read -r -t 15 reply && test "$reply" = continue'; or exit 1
functions -e __aux_preexec __aux_postexec
function fish_title; end
function fish_prompt; printf 'plain> '; end
`;
if (fish) for (const [scenario, config] of [
  ['stays unmarked after a slow greeting', slowGreeting],
  ['hands off to an unmarked shell', "set -gx PS1 'handoff> '\nexec /bin/sh -i\n"],
]) {
  test('fish config ' + scenario, {timeout: 60_000}, async t => {
    const home = mkdtempSync(path.join(tmpdir(), 'aux-marks-home-')), configDir = path.join(home, 'config', 'fish');
    mkdirSync(configDir, {recursive: true});
    writeFileSync(path.join(configDir, 'config.fish'), config);
    const env = {PATH: '/usr/bin:/bin:/usr/sbin:/sbin', HOME: home, SHELL: fish, LANG: 'en_US.UTF-8',
      XDG_CONFIG_HOME: path.join(home, 'config'), XDG_DATA_HOME: path.join(home, 'data'), fish_features: 'no-mark-prompt'};
    const probes = [];
    const run = (file, args, {timeout}) => new Promise(resolve => {
      assert.equal(file, 'lsof');
      probes.push(args);
      execFile('/usr/sbin/lsof', args, {timeout, env}, (error, stdout) => resolve({code: error ? 1 : 0, stdout}));
    });
    const terminal = createTerminalSessions({terminals: new Map(), processes: launcher, run, toolEnv: async () => env, which: file => file, logger: {warn() {}},
      pace: {...SHELL_RUN_PACE, marksGraceMs: 500}});
    const term = terminal.startTerminal('configured', home, {cols: 100, rows: 30});
    t.after(() => terminal.closeTerminal(term));
    const releaseGreeting = async () => {
      if (config !== slowGreeting) return;
      assert.ok(await until(() => probes.length && term.buffer.text.includes('STARTUP GREETING')), 'fish was looked at while it greeted');
      await terminal.writeTerminal(term, 'continue\r');
    };
    const [first] = await Promise.all([runToEnd(terminal, 'configured', "printf 'fixture-%s\\n' 42"), releaseGreeting()]);
    assert.equal(first.output, 'fixture-42');
    assert.equal(first.exitCode, null);
    const marks = readMarks('', term.buffer.text).marks;
    assert.deepEqual(marks, scenario.startsWith('stays') ? [{type: 'ready', marked: false}] : []);
    if (scenario.startsWith('hands')) assert.ok(probes.length);
    for (const args of probes) assert.deepEqual(args, ['-a', '-p', String(term.shellPid), '-d', 'cwd', '-F0pc']);
    const before = probes.length;
    assert.equal((await runToEnd(terminal, 'configured', "printf 'fixture-%s\\n' 43")).output, 'fixture-43');
    assert.equal(probes.length, before, 'prompt fallback is settled before later input');
  });
}
