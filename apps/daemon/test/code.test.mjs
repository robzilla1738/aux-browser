import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {after, test} from 'node:test';
import {supervisedProcesses} from '../src/code/processes.ts';
import {directLauncher} from '../src/tools/shell.ts';
import {startTestDaemon} from './helpers.mjs';

const IDENTITY = {GIT_AUTHOR_NAME: 'T', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 'T', GIT_COMMITTER_EMAIL: 't@t'};
const repository = () => {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'aux-code-ns-')));
  const git = (...args) => execFileSync('git', args, {cwd: root, env: {...process.env, ...IDENTITY}}).toString();
  git('init', '-q', '-b', 'main');
  writeFileSync(path.join(root, 'a.txt'), 'one\n');
  git('add', '-A');
  git('commit', '-q', '-m', 'first');
  return root;
};
const until = async (check, what, tries = 150) => {
  for (let at = 0; at < tries; at++) {
    const value = await check();
    if (value) return value;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  assert.fail(`timed out: ${what}`);
};

const roots = [];
const server = await startTestDaemon();
after(async () => {
  await server.close();
  for (const root of roots) rmSync(root, {recursive: true, force: true});
});
const api = await server.running.api(), caller = api.core.createCallerFactory(api.router)({honoCtx: undefined, clientKind: undefined});
const coder = async () => {
  const root = repository();
  roots.push(root);
  const chat = await caller.sessions.create({accountId: 0, harnessId: 'coder', runtimeConfig: {workingDirs: [root]}});
  return {root, sessionId: chat.id};
};

test('the Code procedures are Aux\'s own, with no placeholders', async () => {
  const described = (await api.describe()).filter(procedure => procedure.namespace === 'code');
  assert.ok(described.some(procedure => procedure.path === 'code.status'));
  assert.deepEqual(described.filter(procedure => !procedure.built), []);
});

test('a coding chat\'s repository: its status, branches and files, and what changed since the last commit', async () => {
  const {root, sessionId} = await coder();
  const status = await caller.code.status({accountId: 0, sessionId});
  assert.deepEqual([status.repo, status.root, status.branch, status.dirty], [true, root, 'main', 0]);
  assert.equal(status.canWrite, true, "the chat's model writes the commit message (quickCompletion)");
  assert.equal((await caller.code.branches({accountId: 0, sessionId})).current, 'main');
  assert.deepEqual((await caller.code.files({accountId: 0, sessionId})).files, ['a.txt']);
  assert.equal((await caller.code.file({accountId: 0, sessionId, path: 'a.txt'})).text, 'one\n');
  await assert.rejects(caller.code.file({accountId: 0, sessionId, path: '../outside.txt'}), {code: 'BAD_REQUEST'});
  writeFileSync(path.join(root, 'b.txt'), 'new\n');
  const changes = await caller.code.changes({accountId: 0, sessionId});
  assert.ok(changes.files.some(file => file.path === 'b.txt' && file.status === 'added'), JSON.stringify(changes.files));
  assert.deepEqual((await caller.code.checkpoints({accountId: 0, sessionId})).checkpoints, []);
  const targets = await caller.code.openTargets({accountId: 0, sessionId});
  assert.ok(Array.isArray(targets.targets));
});

test('a chat whose folder is not a repository, and one that does not exist, are told so', async () => {
  const plain = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'aux-code-plain-')));
  roots.push(plain);
  const chat = await caller.sessions.create({accountId: 0, harnessId: 'coder', runtimeConfig: {workingDirs: [plain]}});
  assert.equal((await caller.code.status({accountId: 0, sessionId: chat.id})).repo, false);
  await assert.rejects(caller.code.branches({accountId: 0, sessionId: chat.id}), {code: 'PRECONDITION_FAILED'});
  await assert.rejects(caller.code.status({accountId: 0, sessionId: 'no-such-chat'}), {code: 'NOT_FOUND'});
});

test('the chat\'s terminal: the login shell in its folder, what it prints, and closing it', async () => {
  const {sessionId} = await coder();
  const opened = await caller.code.terminalOpen({accountId: 0, sessionId, cols: 80, rows: 24});
  try {
    assert.equal(opened.started, true);
    // Whatever the user's login shell is (fish, zsh, bash): the printed line differs from the typed one.
    await caller.code.terminalWrite({accountId: 0, sessionId, data: "printf 'aux-%s\\n' ok\r"});
    const read = await until(async () => {
      const answer = await caller.code.terminalRead({accountId: 0, sessionId, since: 0, terminal: opened.terminal, wait: 500});
      return answer.data.includes('aux-ok') && answer;
    }, 'the shell printed the line');
    assert.equal(read.open, true);
  } finally {
    assert.deepEqual(await caller.code.terminalClose({accountId: 0, sessionId}), {closed: true});
  }
  assert.equal((await caller.code.terminalRead({accountId: 0, sessionId, since: 0})).open, false);
});

test('the account\'s own terminal (setup\'s): no chat, the home folder, a command run in a slot of its own and how it ended', async () => {
  const sessionId = '~', slot = '0b6d3f4e-8a2c-4d1e-9f7a-1c2b3d4e5f60';
  const {id} = await caller.code.terminalRun({accountId: 0, sessionId, slot, command: "printf 'aux-%s\\n' \"$PWD\"; false", cols: 80, rows: 24});
  try {
    const result = await until(async () => {
      const answer = await caller.code.terminalRunResult({accountId: 0, sessionId, slot, id, wait: 500});
      return answer?.done && answer;
    }, 'the command ended');
    assert.ok(result.output.includes(`aux-${os.userInfo().homedir}`), result.output);
    assert.equal(result.exitCode, 1, 'its exit status, as the shell marked it');
    assert.equal((await caller.code.terminalRead({accountId: 0, sessionId, since: 0})).open, false, 'a slot is a terminal of its own');
  } finally {
    assert.deepEqual(await caller.code.terminalClose({accountId: 0, sessionId, slot}), {closed: true});
  }
});

test('on Aux\'s launcher a command runs to its end through it, and a long-running one gets its input and is ended with its group', async () => {
  const processes = supervisedProcesses(directLauncher);
  const captured = await processes.capture('/bin/sh', ['-c', 'echo out; echo err >&2; exit 3'], {cwd: os.tmpdir(), env: {PATH: '/bin:/usr/bin'}});
  assert.deepEqual([captured.exitCode, captured.stdout, captured.stderr], [3, 'out\n', 'err\n']);
  const slow = await processes.capture('/bin/sleep', ['5'], {cwd: os.tmpdir(), env: {}, timeoutMs: 200});
  assert.equal(slow.exitCode, -1);
  assert.match(slow.error.message, /timed out after 200 ms/);
  const missing = await processes.capture('/no/such/program', [], {cwd: os.tmpdir(), env: {}});
  assert.equal(missing.exitCode, -1);
  const echo = processes.launch('/bin/cat', [], {cwd: os.tmpdir(), env: {}, stdin: 'pipe'});
  let heard = '';
  echo.stdout.on('data', chunk => { heard += chunk; });
  echo.stdin.write('hello\n');
  await until(() => heard === 'hello\n', 'cat echoed its input');
  const exited = new Promise(resolve => echo.once('exit', (code, signal) => resolve({code, signal})));
  await processes.terminate(echo);
  assert.deepEqual(await exited, {code: null, signal: 'SIGTERM'});
  await processes.terminate(echo);
});

test('a daemon given Aux\'s launcher runs the chat\'s terminal through it', async () => {
  const launched = [];
  const viaLauncher = await startTestDaemon({start: {launcher: (file, args, options) => (launched.push(file), directLauncher(file, args, options))}});
  try {
    const own = await viaLauncher.running.api(), call = own.core.createCallerFactory(own.router)({honoCtx: undefined, clientKind: undefined});
    const root = repository();
    roots.push(root);
    const {id: sessionId} = await call.sessions.create({accountId: 0, harnessId: 'coder', runtimeConfig: {workingDirs: [root]}});
    assert.equal((await call.code.status({accountId: 0, sessionId})).branch, 'main', 'git ran through the launcher');
    const opened = await call.code.terminalOpen({accountId: 0, sessionId, cols: 80, rows: 24});
    try {
      await call.code.terminalWrite({accountId: 0, sessionId, data: "printf 'aux-%s\\n' launcher\r"});
      await until(async () => (await call.code.terminalRead({accountId: 0, sessionId, since: 0, terminal: opened.terminal, wait: 500})).data.includes('aux-launcher'), 'the shell printed the line');
    } finally {
      await call.code.terminalClose({accountId: 0, sessionId});
    }
    assert.ok(launched.includes('/bin/sh'), 'the terminal\'s shell started through the launcher');
    assert.ok(launched.some(file => file.endsWith('/git')), 'git started through the launcher');
  } finally {
    await viaLauncher.close();
  }
});

test('at shutdown every shell ends and its screen is kept for the next one', async () => {
  const shells = [];
  const daemon = await startTestDaemon({start: {launcher: (file, args, options) => {
    const program = directLauncher(file, args, options);
    if (file === '/bin/sh') shells.push(program);
    return program;
  }}});
  try {
    const own = await daemon.running.api(), call = own.core.createCallerFactory(own.router)({honoCtx: undefined, clientKind: undefined});
    const root = repository();
    roots.push(root);
    const {id: sessionId} = await call.sessions.create({accountId: 0, harnessId: 'coder', runtimeConfig: {workingDirs: [root]}});
    const opened = await call.code.terminalOpen({accountId: 0, sessionId, cols: 80, rows: 24});
    await call.code.terminalWrite({accountId: 0, sessionId, data: "printf 'aux-%s\\n' kept\r"});
    await until(async () => (await call.code.terminalRead({accountId: 0, sessionId, since: 0, terminal: opened.terminal, wait: 500})).data.includes('aux-kept'), 'the shell printed the line');
    assert.equal(shells.length, 1);
    const saved = path.join(daemon.home, 'task', 'u', '0', 'cache', 'terminals', `${sessionId}.log`);
    await daemon.running.daemon.shutdown('test over');
    // The shell has ended (shutdown waited for it), and its screen is where the next terminal draws it from.
    assert.ok(await Promise.race([shells[0].done.then(() => true), new Promise(resolve => setTimeout(() => resolve(false), 100))]), 'the shell ended with the daemon');
    assert.ok(existsSync(saved), 'the screen was saved');
    assert.match(readFileSync(saved, 'utf8'), /aux-kept/);
  } finally {
    // A second shutdown joins the first; this also removes the test's home.
    await daemon.close();
  }
});
