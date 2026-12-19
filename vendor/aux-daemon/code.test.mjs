// Hermetic: the code namespace's git work, on scratch repositories in the temp folder.
import assert from 'node:assert/strict';
import {execFile, execFileSync, spawn, spawnSync} from 'node:child_process';
import {once} from 'node:events';
import fs, {chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync} from 'node:fs';
import {syncBuiltinESMExports} from 'node:module';
import {tmpdir, userInfo} from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {TERMINAL_MOVES, TERMINAL_PHASES, actionsJob, baseOf, changedFiles, checkOf, checkpoint, checksState, commandReceipts, compareUrl, compareWithBase,
  chatGroups, editorArgs, evaluatePullRequestWatch, launcher, run, setLoginPath, failingPart, invertChanges, issueReferences, jsonReply, latestCheckpoint, onRunFinished, projectFile, pullRequestWatchMessage, repoRoot, restore, sanitizeCommitSubject, scripts,
  serversIn, setMacUtilities, setProcesses, sharedRefresh, snapshotTree, stripTerminalQueries, terminalBuffer, terminalEnv, terminalNext, withReferences} from './namespaces/code.mjs';
import {createGitHub, findGitHubPullRequest, findGitHubPullRequests, resolveGitHubBranch, tokenRefused} from './namespaces/code-github.mjs';

const IDENTITY = {GIT_AUTHOR_NAME: 'T', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 'T', GIT_COMMITTER_EMAIL: 't@t'};
const repo = () => {
  const root = mkdtempSync(path.join(tmpdir(), 'aux-code-'));
  const git = (...args) => execFileSync('git', args, {cwd: root, env: {...process.env, ...IDENTITY}}).toString();
  git('init', '-q', '-b', 'main');
  writeFileSync(path.join(root, 'a.txt'), 'one\n');
  writeFileSync(path.join(root, '.gitignore'), 'node_modules\n');
  git('add', '-A');
  git('commit', '-q', '-m', 'first');
  return {root: execFileSync('git', ['rev-parse', '--show-toplevel'], {cwd: root}).toString().trim(), git};
};
const until = async (check, what, tries = 100) => {
  for (let at = 0; at < tries; at++) {
    if (await check()) return;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  assert.fail(`timed out: ${what}`);
};

test('a turn’s changes are measured from its checkpoint, and Restore puts the files back', async () => {
  const {root, git} = repo();
  assert.equal(await repoRoot(path.join(root)), root);
  writeFileSync(path.join(root, 'a.txt'), 'one\nbefore the turn\n');
  git('add', 'a.txt');
  const indexBefore = git('diff', '--cached', '--name-only');
  await checkpoint(root, 'chat-1', 'turn');
  // The turn: one edit, one new file, one deletion, and an ignored file.
  writeFileSync(path.join(root, 'a.txt'), 'one\nbefore the turn\nby the agent\n');
  writeFileSync(path.join(root, 'b.txt'), 'new\n');
  execFileSync('mkdir', ['-p', path.join(root, 'node_modules')]);
  writeFileSync(path.join(root, 'node_modules', 'x.js'), 'ignored');
  const since = await latestCheckpoint(root, 'chat-1');
  const files = await changedFiles(root, since.commit, await snapshotTree(root));
  assert.deepEqual(files.map(({path: file, status, added, removed}) => [file, status, added, removed]).sort(),
    [['a.txt', 'modified', 1, 0], ['b.txt', 'added', 1, 0]]);
  assert.equal(git('diff', '--cached', '--name-only'), indexBefore, 'the user’s index is untouched');
  assert.equal(git('stash', 'list'), '');
  const result = await restore(root, 'chat-1', since.commit);
  assert.deepEqual(result, {restored: true, removed: 1});
  assert.equal(readFileSync(path.join(root, 'a.txt'), 'utf8'), 'one\nbefore the turn\n');
  assert.ok(!existsSync(path.join(root, 'b.txt')));
  assert.ok(existsSync(path.join(root, 'node_modules', 'x.js')), 'ignored files stay');
  assert.match(git('for-each-ref', 'refs/aux/restored'), /refs\/aux\/restored\/chat-1\//, 'what Restore replaced is kept');
  assert.equal((await latestCheckpoint(root, 'chat-1')).commit, since.commit, 'Restore leaves the turn’s checkpoint as it was');
});

test('scripts sort the useful ones first and know the package manager; PRs fall back to the compare page', () => {
  const {root} = repo();
  writeFileSync(path.join(root, 'package.json'), JSON.stringify({scripts: {lint: 'x', build: 'y', dev: 'vite', zeta: 'z'}}));
  writeFileSync(path.join(root, 'pnpm-lock.yaml'), '');
  assert.deepEqual(scripts(root).map(({name, runner}) => `${runner} ${name}`), ['pnpm dev', 'pnpm lint', 'pnpm build', 'pnpm zeta']);
  assert.equal(compareUrl('git@github.com:octocat/aux.git', 'aux/fix'), 'https://github.com/octocat/aux/compare/aux%2Ffix?expand=1');
  assert.equal(compareUrl('https://github.com/o/r', 'b'), 'https://github.com/o/r/compare/b?expand=1');
  assert.equal(compareUrl('https://gitlab.com/o/r.git', 'b'), null);
  assert.equal(compareUrl('https://github.com/o/r.git', 'aux/x', 'release/2'), 'https://github.com/o/r/compare/release%2F2...aux%2Fx?expand=1');
});

/** The code namespace with stand-ins for tRPC, zod and the daemon's services; procedures are their handlers.
 * `chats` are more chats the store knows; `emit` sends an event to what the namespace subscribed. `capture`, `launch` and
 * `terminate` stand in for the daemon's launcher and `loginPath` for its login shell, which the daemon gives code-git as it
 * starts (launch.ts `usePrograms`). */
const namespace = async (session, {chats = [], messages = [], capture, launch, terminate, loginPath = null, ...extra} = {}) => {
  if (capture) setProcesses({capture, launch, terminate});
  setLoginPath(loginPath);
  const {create} = await import('./namespaces/code.mjs');
  const chain = () => new Proxy(() => {}, {get: () => chain, apply: () => chain()});
  const accountProcedure = {input: () => ({query: handler => handler, mutation: handler => handler})};
  const updates = [], handlers = {}, emitted = [], store = new Map([session, ...chats].map(chat => [chat.id, chat]));
  const code = {SessionStore: {get: (_, id) => store.get(id), update: (_, id, changes) => (updates.push(changes), Object.assign(store.get(id), changes)),
    listAllMessages: async () => messages,
    listFull: (_, {statuses}) => [...store.values()].filter(chat => statuses.includes(chat.status))},
  EventBus: {on: (name, handler) => { handlers[name] = handler; }, emit: (name, data) => { emitted.push([name, data]); }},
  GlobalAgentSessionServer: {isRunning: () => false, getLoadedAgent: () => null}, getSessionTaskDir: chat => `/tasks/u/0/sessions/${chat.id}`, getAccountRoot: () => '/account',
  settings: () => ({get: () => ({})}), permissionForMode: (_, cwd) => ({files: {writableRoots: [cwd]}}), mergePermissionConfig: (a, b) => ({...a, ...b}), ...extra};
  const procedures = create({accountProcedure, z: new Proxy({}, {get: () => chain}), TRPCError: class extends Error { constructor({message}) { super(message); } }, code});
  const call = (name, input = {}) => procedures[name]({ctx: {accountId: 1}, input: {sessionId: session.id, ...input}});
  const emit = (name, data) => handlers[name]?.({data: {accountId: 1, ...data}});
  return {call, updates, emit, emitted};
};
/** Plain child processes that record every command the namespace runs. */
const recorded = calls => ({
  capture: (file, args, {cwd, env, timeoutMs}) => (calls.push({file: path.basename(file), args, env}), new Promise(resolve => execFile(file, args,
    {cwd, env, timeout: timeoutMs, maxBuffer: 1 << 25}, (error, stdout, stderr) => resolve({exitCode: error ? (typeof error.code === 'number' ? error.code : -1) : 0,
      stdout: String(stdout), stderr: String(stderr), error})))),
  launch: (file, args, {cwd, env, stdin = 'ignore'}) => spawn(file, args, {cwd, env, detached: true, stdio: [stdin, 'pipe', 'pipe']}),
  terminate: async child => { if (Number.isSafeInteger(child.pid) && child.pid > 0) try { process.kill(-child.pid, 'SIGKILL'); } catch {} },
});
const chat = (id, cwd, extra = {}) => ({id, cwd, title: 'T', permissionMode: 'default', runtimeConfig: {workingDirs: []}, ...extra});

test('a child without a real pid is never signalled as a process group (0 and -1 are Aux’s own group and every process)', async t => {
  const before = launcher(), kill = process.kill, killed = [];
  setProcesses(null);
  process.kill = (...args) => (killed.push(args), true);
  t.after(() => { process.kill = kill; setProcesses(before); });
  for (const pid of [undefined, 0, -1, NaN]) await launcher().terminate({pid, exitCode: 0, signalCode: null});
  assert.deepEqual(killed, []);
});

test('a branch is compared with the branch it came from: its commits and every file that differs', async () => {
  const {root, git} = repo();
  git('checkout', '-q', '-b', 'feature');
  writeFileSync(path.join(root, 'c.txt'), 'committed\n');
  git('add', 'c.txt');
  git('commit', '-q', '-m', 'Add c');
  writeFileSync(path.join(root, 'a.txt'), 'one\nuncommitted\n');
  assert.equal(await baseOf(root, 'feature'), 'main', 'the default branch, with no remote');
  assert.equal(await baseOf(root, 'main'), null, 'the default branch has none');
  const {commits, files} = await compareWithBase(root, 'main');
  assert.deepEqual(commits.map(({subject, author}) => [subject, author]), [['Add c', 'T']]);
  assert.deepEqual(files.map(({path: file, status}) => [file, status]).sort(), [['a.txt', 'modified'], ['c.txt', 'added']]);
  git('config', 'branch.feature.auxBase', 'release');
  assert.equal(await baseOf(root, 'feature'), 'release', 'the base New branch recorded wins');
});

test('New branch can start from another branch, and records it as the base', async () => {
  const {root, git} = repo();
  git('checkout', '-q', '-b', 'release');
  writeFileSync(path.join(root, 'r.txt'), 'release\n');
  git('add', 'r.txt');
  git('commit', '-q', '-m', 'Release');
  const release = git('rev-parse', 'HEAD').trim();
  git('checkout', '-q', 'main');
  const {call} = await namespace(chat('chat-3', root, {title: 'Hotfix'}));
  await assert.rejects(call('branch', {base: '--upload-pack=x'}), /There is no branch named/);
  const result = await call('branch', {name: 'hotfix', base: 'release'});
  assert.equal(execFileSync('git', ['rev-parse', 'HEAD'], {cwd: result.cwd}).toString().trim(), release);
  assert.equal(git('config', '--get', 'branch.hotfix.auxBase').trim(), 'release');
  const since = await latestCheckpoint(result.cwd, 'chat-3');
  assert.deepEqual(await changedFiles(result.cwd, since.commit, await snapshotTree(result.cwd)), [], 'the new worktree starts its own turn');
  const branches = await call('branches');
  assert.equal(branches.base, 'main');
  assert.ok(['hotfix', 'release', 'main'].every(name => branches.branches.includes(name)));
});

test('New branch happens whole or not at all', async () => {
  const {root, git} = repo();
  const {call} = await namespace(chat('chat-8', root), {SessionStore: {get: (_, id) => id === 'chat-8' ? chat('chat-8', root) : undefined,
    update: () => { throw new Error('the store is read-only'); }}});
  await assert.rejects(call('branch', {name: 'doomed'}), /read-only/);
  assert.equal(git('branch', '--list', 'doomed'), '', 'the branch is gone');
  assert.equal(git('worktree', 'list', '--porcelain').match(/^worktree /gm).length, 1, 'and so is its worktree');
});

test('a chat in Aux’s own task folders is no repository, and git is not run there', async () => {
  const ran = [];
  const {call} = await namespace(chat('chat-5', '/tasks/u/0/projects/test'),
    {capture: async (...args) => (ran.push(args), {exitCode: 0, stdout: '', stderr: ''}), launch: () => assert.fail('nothing to launch'), terminate: async () => {}});
  try {
    const status = await call('status');
    assert.equal(status.repo, false);
    assert.deepEqual(ran, []);
  } finally {
    setProcesses(null);
  }
});

test('a pull request is never looked for in Aux’s own task folders, even where the agent ran git init', async () => {
  const tasks = realpathSync(mkdtempSync(path.join(tmpdir(), 'aux-tasks-'))), folder = path.join(tasks, 'sessions', 'chat-t');
  mkdirSync(folder, {recursive: true});
  execFileSync('git', ['init', '-q', '-b', 'feature', folder]);
  const ran = [], own = chat('chat-t', folder);
  await namespace(own, {getSessionTaskDir: ({id}) => path.join(tasks, 'sessions', id),
    capture: async (...args) => (ran.push(args), {exitCode: 0, stdout: '', stderr: ''}), launch: () => assert.fail('nothing to launch'), terminate: async () => {}});
  try {
    assert.equal(globalThis.__auxCode.prForSession(1, own), null);
    assert.equal(globalThis.__auxCode.prFor(folder, 'feature', 1, own), null);
    await new Promise(resolve => setTimeout(resolve, 50));
    assert.deepEqual(ran, [], 'no git ran there');
  } finally {
    setProcesses(null);
    rmSync(tasks, {recursive: true, force: true});
  }
});

test('one status per repository root, shared by every chat on it, read without optional locks', async t => {
  const {root} = repo();
  t.mock.timers.enable({apis: ['Date'], now: Date.now()});
  const calls = [], statuses = () => calls.filter(({file, args}) => file === 'git' && args[0] === 'status');
  const {call, emit} = await namespace(chat('chat-a', root), {chats: [chat('chat-b', root)], ...recorded(calls)});
  try {
    const [first] = await Promise.all([call('status'), call('status'), call('status', {sessionId: 'chat-b'})]);
    assert.equal(first.branch, 'main');
    assert.equal(statuses().length, 1, 'three polls from two chats ran git status once');
    assert.ok(statuses().every(({env}) => env.GIT_OPTIONAL_LOCKS === '0'), 'status never takes .git/index.lock');
    await call('status');
    assert.equal(statuses().length, 1, 'a poll a moment later is answered by the shared status');
    writeFileSync(path.join(root, 'b.txt'), 'new\n');
    emit('session:status-changed', {sessionId: 'chat-a', from: 'running', to: 'idle'});
    assert.equal((await call('status')).dirty, 1, 'a run’s end makes the next read fresh');
    assert.equal(statuses().length, 2);
  } finally {
    setProcesses(null);
  }
  // Callers join the refresh that's running; one that started before a change Aux made doesn't answer.
  let loads = 0;
  const shared = sharedRefresh(async () => (await new Promise(resolve => setTimeout(resolve, 20)), ++loads), 1000);
  const early = shared.get('r');
  shared.forget('r');
  assert.deepEqual(await Promise.all([early, shared.get('r'), shared.get('r')]), [1, 2, 2]);
  assert.equal(await shared.get('r'), 2);
});

test('a chat’s servers are the ones listening in the process groups it started, or below them', () => {
  // pid → [ppid, pgid]: the daemon (100) and its children, each the leader of a group of its own (the launcher's).
  const processes = new Map(Object.entries({
    100: [1, 100], // Aux's daemon, listening on its own port
    200: [100, 200], 201: [200, 200], // the chat's CLI: the watchdog and the CLI
    300: [201, 300], 301: [300, 300], // a dev server the CLI started in a session of its own: below the CLI by its parents
    400: [1, 250], // a server a shell command left behind: its command (250) has ended, the server keeps its group
    600: [100, 600], 601: [600, 601], 602: [601, 602], // another chat's terminal and the server in it
    700: [1, 700], // another app's dev server, in the same folder
  }).map(([pid, [ppid, pgid]]) => [Number(pid), {ppid, pgid}]));
  const listening = {100: 21520, 301: 5173, 400: 3000, 602: 4000, 700: 8080};
  const byPid = new Map(Object.entries(listening).map(([pid, port]) => [Number(pid), {command: `p${pid}`, ports: new Set([port])}]));
  const scan = {byPid, processes};
  assert.deepEqual(serversIn(scan, [200, 250]), [
    {url: 'http://localhost:3000', port: 3000, command: 'p400', pid: 400},
    {url: 'http://localhost:5173', port: 5173, command: 'p301', pid: 301},
  ]);
  assert.deepEqual(serversIn(scan, [600]).map(server => server.port), [4000], 'a terminal’s are its chat’s');
  assert.deepEqual(serversIn(scan, [700]).map(server => server.port), [8080], 'a group’s leader itself counts');
  assert.deepEqual(serversIn(scan, []), [], 'a chat that started nothing has none; Aux’s own port is never one');
});

test('a chat’s process groups: what runs below one becomes its own, and an emptied group goes at once', async () => {
  const live = new Set([200, 500]), groups = chatGroups({inUse: pgid => live.has(pgid), watchMs: 10});
  const table = rows => new Map(Object.entries(rows).map(([pid, [ppid, pgid]]) => [Number(pid), {ppid, pgid, command: 'p'}]));
  groups.add('chat', 200);
  groups.add('chat', 500);
  // 500 empties: the watch drops it before its id could be another program's, and a later look doesn't bring it back.
  live.delete(500);
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.deepEqual(groups.of('chat'), [200]);
  live.add(500);
  // The CLI (200) ran a shell (300) that started a server (301) in a group of its own.
  live.add(300);
  groups.adopt(table({200: [100, 200], 300: [200, 300], 301: [300, 300], 500: [1, 500], 900: [1, 900]}));
  assert.deepEqual(groups.of('chat').sort(), [200, 300], 'the server’s group is the chat’s; the group that went does not come back with its id');
  // The CLI and the shell are gone: the server, now under launchd, keeps its group, even when a look misses it.
  live.delete(200);
  groups.adopt(table({900: [1, 900]}));
  assert.deepEqual(groups.of('chat'), [300]);
  live.delete(300);
  groups.adopt(table({900: [1, 900]}));
  assert.equal(groups.has('chat'), false, 'a chat whose groups have all emptied has none, and is not scanned for');
});

test('the machine’s process table comes from lsof, which runs where ps cannot: under a sandbox, as every packaged child does', async () => {
  const {processTable} = await import('./namespaces/code-status.mjs');
  const child = spawn('/bin/sleep', ['30'], {detached: true, stdio: 'ignore'});
  try {
    const row = (await processTable()).get(child.pid);
    assert.deepEqual(row, {ppid: process.pid, pgid: child.pid, command: 'sleep'});
    // macOS refuses a set-user-ID program under a sandbox: why the table is not ps's (712's dev_server "no port yet").
    const sandboxed = program => spawnSync('/usr/bin/sandbox-exec', ['-p', '(version 1)\n(allow default)', program, '-p', String(process.pid)], {encoding: 'utf8'});
    assert.match(sandboxed('/bin/ps').stderr, /Operation not permitted/);
    assert.equal(sandboxed('/usr/sbin/lsof').status, 0);
  } finally {
    child.kill('SIGKILL');
  }
});

test('a server stays the chat’s after the process that started it in a group of its own ends, and shows on the parent chat', {timeout: 30_000}, async t => {
  const {root} = repo();
  // As below: the scan's 8 s pass with each look.
  t.mock.timers.enable({apis: ['Date'], now: Date.now()});
  const serve = "require('http').createServer().listen(0, '127.0.0.1')";
  const {call} = await namespace(chat('chat-parent', root), {chats: [chat('chat-sub', root, {parentId: 'chat-parent'})]});
  // A sub-agent's CLI starts a server in a group of its own (as a shell tool may), is looked at as its turn ends, then ends.
  const cli = spawn(process.execPath, ['-e', `const server = require('child_process').spawn(process.execPath, ['-e', ${JSON.stringify(serve)}], {detached: true, stdio: 'ignore'});
    server.unref(); console.log(server.pid); process.stdin.on('end', () => process.exit()).resume();`], {detached: true, stdio: ['pipe', 'pipe', 'ignore']});
  const [line] = await once(cli.stdout, 'data'), server = Number(String(line).trim());
  try {
    globalThis.__auxCode.ownProcess(1, 'chat-sub', cli.pid);
    await globalThis.__auxCode.lookAtProcesses();
    cli.stdin.end();
    await once(cli, 'exit');
    let servers = [];
    await until(async () => (t.mock.timers.tick(9000), servers = (await call('status')).servers).some(found => found.pid === server), 'the server is listed on the parent');
    assert.deepEqual(servers.map(found => found.pid), [server]);
    assert.deepEqual((await call('status', {sessionId: 'chat-sub'})).servers.map(found => found.pid), [server], 'and on the sub-agent');
  } finally {
    process.kill(server, 'SIGKILL');
  }
});

// A server here may take longer than the tool's 15 s to listen on a loaded Mac: the tool waits for it (`devServerWaitMs`), so
// the port it answers with is checked whatever the load, and the suite's limit catches a hang.
test('a dev server the agent starts runs in a group of its own, shows on the chat, and stops with Stop, the folder’s delete and the chat’s', async () => {
  const folder = mkdtempSync(path.join(tmpdir(), 'aux-dev-server-'));
  const {call, emit} = await namespace(chat('chat-dev', folder), {chats: [chat('chat-archived', folder, {archivedAt: new Date()}), chat('chat-no-folder', path.join(tmpdir(), 'aux-dev-gone'))],
    devServerWaitMs: Infinity});
  const serve = port => `"${process.execPath}" -e "require('http').createServer().listen(${port}, '127.0.0.1')"`;
  const listener = port => { try { return Number(execFileSync('lsof', ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-t']).toString().trim().split('\n')[0]) || null; } catch { return null; } };
  const groupOf = pid => Number(execFileSync('ps', ['-o', 'pgid=', '-p', String(pid)]).toString().trim());
  const started = [];
  try {
    const first = await globalThis.__auxCode.devServer(1, 'chat-dev', {command: serve(0)});
    assert.equal(first.running, true);
    assert.equal(first.ports.length, 1, 'it answers once the server listens, with its port');
    const [port] = first.ports, pid = listener(port);
    started.push(pid);
    assert.equal(first.cwd, folder);
    assert.notEqual(groupOf(pid), groupOf(process.pid), 'its own process group: a CLI’s group ending never takes it');
    const [shown] = (await call('status')).devServers;
    assert.deepEqual([shown.command, shown.ports], [serve(0), [port]], 'the chat shows it');
    assert.deepEqual(await call('status', {serversOnly: true}), {devServers: [shown]}, 'the panel asks for its servers alone');
    assert.equal((await globalThis.__auxCode.devServer(1, 'chat-dev', {command: serve(0)})).existing, true, 'the same command running is that server');
    assert.deepEqual(await call('clearScript', {id: shown.id}), {cleared: true});
    await until(() => listener(port) === null, 'Stop ends it', Infinity);
    assert.equal((await call('status')).devServers, undefined, 'and the chat shows none');
    assert.equal((await globalThis.__auxCode.devServer(1, 'chat-dev', {command: 'echo crashed; exit 3'})).running, false);
    assert.deepEqual((await call('status')).runs, [], 'a server that ended by itself is not kept, nor its output sent again');
    const second = await globalThis.__auxCode.devServer(1, 'chat-dev', {command: serve(0)});
    started.push(listener(second.ports[0]));
    await globalThis.__auxCode.stopDevServers(1, 'chat-dev');
    assert.equal(listener(second.ports[0]), null, 'a delete that takes the folder waits until its servers have ended');
    const third = await globalThis.__auxCode.devServer(1, 'chat-dev', {command: serve(0)});
    started.push(listener(third.ports[0]));
    emit('session:deleted', {sessionId: 'chat-dev'});
    await until(() => listener(third.ports[0]) === null, 'deleting the chat ends its servers', Infinity);
    await assert.rejects(globalThis.__auxCode.devServer(1, 'chat-archived', {command: serve(0)}), /Restore this chat/);
    await assert.rejects(globalThis.__auxCode.devServer(1, 'chat-no-folder', {command: serve(0)}), /no folder to run a server in/);
  } finally {
    for (const pid of started.filter(Boolean)) try { process.kill(pid, 'SIGKILL'); } catch {}
    rmSync(folder, {recursive: true, force: true});
  }
});

test('an ordinary chat starts one in the account’s task folder it works in, its command line the chat’s policy made (un-nerf fixf)', async () => {
  const tasks = realpathSync(mkdtempSync(path.join(tmpdir(), 'aux-dev-tasks-'))), wrapped = [];
  const {call, emit} = await namespace(chat('chat-own', tasks), {getSessionTaskDir: ({id}) => path.join(tasks, 'sessions', id), devServerWaitMs: Infinity});
  const sandboxed = (file, args) => (wrapped.push([file, ...args]), {file: '/usr/bin/sandbox-exec', args: ['-p', '(version 1)\n(allow default)\n', file, ...args]});
  const command = `"${process.execPath}" -e "require('http').createServer().listen(0, '127.0.0.1')"`;
  try {
    const answer = await globalThis.__auxCode.devServer(1, 'chat-own', {command, sandboxed});
    assert.deepEqual([answer.running, answer.cwd, answer.ports.length], [true, tasks, 1], 'it runs there and listens');
    assert.deepEqual(wrapped, [['/bin/sh', '-c', command]], 'through the chat’s policy');
    assert.equal((await call('status', {serversOnly: true})).devServers?.[0]?.command, command, 'the chat shows it');
    const listening = () => { try { return !!execFileSync('lsof', ['-nP', `-iTCP:${answer.ports[0]}`, '-sTCP:LISTEN', '-t']).toString().trim(); } catch { return false; } };
    emit('session:updated', {sessionId: 'chat-own', session: chat('chat-own', tasks, {archivedAt: new Date()})});
    await until(() => !listening(), 'archiving the chat ends it', Infinity);
  } finally {
    await globalThis.__auxCode.stopDevServers(1, 'chat-own');
    rmSync(tasks, {recursive: true, force: true});
  }
});

test('in the packaged app, where every child runs under sandbox-exec, the tool answers with the port its server listens on (712)', async () => {
  // As the native launcher does (AuxExecSpawnEnvelope.h): every program under sandbox-exec, a chat command's own profile
  // taking that place. ps, set-user-ID, cannot run there; before, every scan was empty and the tool said "no port yet".
  const contained = (file, args) => file === '/usr/bin/sandbox-exec' ? [file, args] : ['/usr/bin/sandbox-exec', ['-p', '(version 1)\n(allow default)\n', file, ...args]];
  const folder = mkdtempSync(path.join(tmpdir(), 'aux-dev-contained-'));
  const {call} = await namespace(chat('chat-contained', folder), {devServerWaitMs: Infinity,
    capture: (file, args, {cwd, env, timeoutMs}) => new Promise(resolve => execFile(...contained(file, args), {cwd, env, timeout: timeoutMs, maxBuffer: 1 << 25},
      (error, stdout, stderr) => resolve({exitCode: error ? (typeof error.code === 'number' ? error.code : -1) : 0, stdout: String(stdout), stderr: String(stderr), error}))),
    launch: (file, args, {cwd, env, stdin = 'ignore'}) => spawn(...contained(file, args), {cwd, env, detached: true, stdio: [stdin, 'pipe', 'pipe']}),
    terminate: async child => { try { process.kill(-child.pid, 'SIGKILL'); } catch {} }});
  const command = `"${process.execPath}" -e "require('http').createServer().listen(0, '127.0.0.1')"`;
  try {
    const answer = await globalThis.__auxCode.devServer(1, 'chat-contained', {command});
    assert.deepEqual([answer.running, answer.ports.length], [true, 1], 'it answers once the server listens, with its port');
    assert.deepEqual((await call('status', {serversOnly: true})).devServers?.[0]?.ports, answer.ports, 'and the chat shows the port');
  } finally {
    await globalThis.__auxCode.stopDevServers(1, 'chat-contained');
    setProcesses(null);
    rmSync(folder, {recursive: true, force: true});
  }
});

test('a server slower to listen than the tool waits is said to run with no port yet, and the chat shows its port once it listens', async () => {
  const folder = mkdtempSync(path.join(tmpdir(), 'aux-dev-slow-'));
  const {call} = await namespace(chat('chat-slow', folder), {devServerWaitMs: 0});
  try {
    const answer = await globalThis.__auxCode.devServer(1, 'chat-slow', {command: `"${process.execPath}" -e "setTimeout(() => require('http').createServer().listen(0, '127.0.0.1'), 300)"`});
    assert.deepEqual([answer.running, answer.ports], [true, []]);
    await until(async () => (await call('status', {serversOnly: true})).devServers?.[0]?.ports.length === 1, 'the chat shows its port', Infinity);
  } finally {
    await globalThis.__auxCode.stopDevServers(1, 'chat-slow');
    rmSync(folder, {recursive: true, force: true});
  }
});

test('a server whose command backgrounds itself stays running, shown and stoppable while its group lives', {timeout: 60_000}, async () => {
  const folder = mkdtempSync(path.join(tmpdir(), 'aux-dev-detached-'));
  // Nothing here listens, so the tool answers at once rather than after its wait for a port.
  const {call, emit} = await namespace(chat('chat-bg', folder), {devServerWaitMs: 0});
  // Lengths no other run of this suite uses at the same time (the vendor and daemon runs go side by side).
  const [first, second] = Array.from({length: 2}, (_, index) => 100_000 + (process.pid % 10_000) * 10 + index);
  // The whole process table, which on a busy Mac (simulators, other lanes' suites) runs past execFileSync's 1 MB default.
  const processes = () => execFileSync('ps', ['-axo', 'pid=,pgid=,command='], {maxBuffer: 64 * 1024 * 1024}).toString().split('\n').map(line => line.trim().split(/\s+/));
  const sleepers = (seconds, table = processes()) => table.filter(row => row.join(' ').endsWith(`sleep ${seconds}`));
  const sleeping = seconds => sleepers(seconds).map(([pid]) => Number(pid));
  /** The command's shell has ended, and the one sleep it started runs on in the group the shell led. */
  const leftRunning = seconds => {
    const table = processes(), found = sleepers(seconds, table);
    return found.length === 1 && !table.some(([pid]) => pid === found[0][1]);
  };
  try {
    const command = `sleep ${first} & echo started`;
    await globalThis.__auxCode.devServer(1, 'chat-bg', {command});
    await until(() => leftRunning(first), 'its shell ends');
    // Asked again once its shell has ended, the same command is that run.
    const answer = await globalThis.__auxCode.devServer(1, 'chat-bg', {command});
    assert.equal(answer.running, true, 'its shell ended at once, and what it left in its group runs on');
    assert.equal(sleeping(first).length, 1);
    const [shown] = (await call('status')).devServers;
    assert.equal(shown.command, `sleep ${first} & echo started`, 'the chat shows it');
    await globalThis.__auxCode.stopDevServers(1, 'chat-bg');
    assert.deepEqual(sleeping(first), [], 'stopping it ends its group');
    assert.equal((await call('status')).devServers, undefined);
    await globalThis.__auxCode.devServer(1, 'chat-bg', {command: `nohup sleep ${second} >/dev/null 2>&1 &`});
    await until(() => leftRunning(second), 'its shell ends');
    assert.equal(sleeping(second).length, 1);
    emit('session:deleted', {sessionId: 'chat-bg'});
    await until(() => sleeping(second).length === 0, 'deleting the chat ends it');
  } finally {
    for (const pid of [...sleeping(first), ...sleeping(second)]) try { process.kill(pid, 'SIGKILL'); } catch {}
    rmSync(folder, {recursive: true, force: true});
  }
});

test('what a daemon that ended without its stop left running: only processes it recorded, by pid, group and command, in this boot', async () => {
  const {leftoverProcesses, bootSession} = await import('./namespaces/code-scripts.mjs');
  const table = rows => new Map(rows.map(([pid, pgid, command]) => [pid, {ppid: 1, pgid, command}]));
  const kept = {boot: 1795445011, servers: [{group: 500, members: [{pid: 501, command: 'node'}, {pid: 502, command: 'esbuild'}]}]};
  assert.deepEqual(leftoverProcesses(kept, 1795445011, table([[501, 500, 'node'], [502, 500, 'esbuild']])), [501, 502], 'recorded members still in their group, the same programs');
  assert.deepEqual(leftoverProcesses(kept, 1795445011, table([[501, 501, 'node']])), [], 'the pid since another program’s, in a group of its own: nothing');
  assert.deepEqual(leftoverProcesses(kept, 1795445011, table([[501, 500, 'zsh']])), [], 'another program in it: nothing');
  assert.deepEqual(leftoverProcesses(kept, 1795445011, table([[500, 500, 'Safari'], [501, 500, 'node']])), [], 'a program the list doesn’t name leads the group: its id is that program’s now, never the group');
  assert.deepEqual(leftoverProcesses({...kept, servers: [{group: 500, members: [{pid: 501, started: 1}]}]}, 1795445011, table([[501, 500, 'node']])), [], 'an earlier daemon’s record, by start time: nothing');
  assert.deepEqual(leftoverProcesses(kept, 1795000000, table([[501, 500, 'node']])), [], 'after a restart of the Mac the list names nothing');
  assert.deepEqual(leftoverProcesses({servers: kept.servers}, null, table([[501, 500, 'node']])), [], 'nor without a boot');
  assert.equal(await bootSession(async () => ({code: 0, stdout: '{ sec = 1795445011, usec = 929107 } Mon Nov 23 08:43:31 2026\n'})), 1795445011);
  assert.equal(await bootSession(async () => ({code: 1, stdout: ''})), null);
});

test('the list of running servers: ended at start before any server, kept current, empty once its servers stop', {timeout: 60_000}, async t => {
  const {createScriptRuns, bootSession} = await import('./namespaces/code-scripts.mjs');
  const {processTable} = await import('./namespaces/code-status.mjs');
  const folder = mkdtempSync(path.join(tmpdir(), 'aux-dev-records-')), boot = await bootSession();
  // A server an earlier daemon left: its shell (the group's leader, as the watchdog was) has ended, and what it started in
  // the background lives on in its group, recorded as it was seen then. A process in a group of its own is recorded there
  // too, as a pid since reused would be.
  // The orphan reports its own pid after exec, then waits on our pipe. Cleanup never signals a reused pid or group.
  const orphan = spawn('/bin/sh', ['-c', "/bin/sh -c 'echo $$; read hold' <&3 &"], {detached: true, stdio: ['ignore', 'pipe', 'ignore', 'pipe']});
  const bystander = spawn('/bin/sleep', ['60'], {detached: true, stdio: 'ignore'});
  t.after(() => {
    orphan.stdio[3].destroy();
    bystander.kill();
    rmSync(folder, {recursive: true, force: true});
  });
  const [[line]] = await Promise.all([once(orphan.stdout, 'data'), once(orphan, 'exit')]);
  const member = Number(String(line).trim()), table = await processTable();
  assert.equal(table.get(member).pgid, orphan.pid);
  const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };
  const writes = [];
  const records = {read: () => ({boot, servers: [{group: orphan.pid, members: [{pid: orphan.pid, command: 'sh'}, {pid: member, command: table.get(member).command},
      {pid: bystander.pid, command: table.get(bystander.pid).command}]}]}),
    write: kept => void writes.push(structuredClone(kept))};
  const runs = createScriptRuns({key: (account, chat) => `${account}:${chat}`, notify() {}, refuse: (code, message) => new Error(message), ownProcess() {}, records});
  try {
    const {entry} = await runs.startRun(1, 'chat-list', folder, {name: 'serve', command: 'sleep 61 & echo started', runner: 'shell'}, {
      server: true,
      sandboxed(file, args) {
        assert.equal(alive(member), false, 'the recorded member was ended before the server started');
        return {file, args};
      },
    });
    assert.equal(await runs.ready(), 1);
    assert.equal(alive(bystander.pid), true, 'a recorded pid now in another group is never signalled');
    assert.deepEqual(writes[0], {boot, servers: []}, 'the list starts empty in this daemon');
    for (let tries = 0; tries < 100 && !writes.some(kept => kept.servers.length); tries++) await new Promise(resolve => setTimeout(resolve, 100));
    const listed = writes.findLast(kept => kept.servers.length).servers[0];
    assert.equal(listed.group, entry.child.pid);
    assert.ok(listed.members.length >= 1 && listed.members.every(member => Number.isSafeInteger(member.pid) && typeof member.command === 'string' && member.command), 'its members, each a pid and command');
    await runs.stopChat('1:chat-list');
    assert.deepEqual(writes.at(-1), {boot, servers: []}, 'its record goes as soon as its group is empty');
  } finally {
    await runs.stopAll();
  }
  assert.deepEqual(writes.at(-1), {boot, servers: []});
});

test('a detached development server can be opened from its launcher-owned run directory', {timeout: 30_000}, async t => {
  const {root} = repo(), privateRun = path.join(root, 'run'), adjacent = path.join(root, 'run-other');
  mkdirSync(privateRun);
  mkdirSync(adjacent);
  const {call} = await namespace(chat('chat-preview', root), {chats: [chat('chat-other', root)]});
  const script = "require('node:http').createServer().listen(0, '127.0.0.1', () => console.log('ready'))";
  const servers = [privateRun, adjacent].map(cwd => spawn(process.execPath, ['-e', script], {cwd, detached: true, stdio: ['ignore', 'pipe', 'ignore']}));
  t.after(() => servers.forEach(server => server.kill()));
  await Promise.all(servers.map(server => once(server.stdout, 'data')));
  globalThis.__auxCode.ownProcess(1, 'chat-preview', 2_000_000_000, [privateRun]);
  const status = await call('status', {previewOnly: true});
  assert.equal(status.repo, false);
  assert.equal(status.pairedPreviews.length, 1);
  const [preview] = status.pairedPreviews;
  assert.equal(await globalThis.__auxCode.resolvePairedPreview(1, 'chat-preview', preview.id), Number(new URL(preview.localURL).port));
  assert.equal(await globalThis.__auxCode.resolvePairedPreview(1, 'chat-other', preview.id), undefined);
});

test('a server a CLI left running in the chat’s own folder opens on the phone, bound as Node binds by default', {timeout: 30_000}, async t => {
  const {root} = repo(), chatFolder = path.join(root, 'chat'), app = path.join(chatFolder, 'my-app');
  mkdirSync(app, {recursive: true});
  const {call} = await namespace(chat('chat-folder', root));
  // `next dev` listens on `::` (dual-stack), which lsof lists as IPv6 at `*`; `&` leaves it in no group of the chat's.
  const server = spawn(process.execPath, ['-e', "require('node:http').createServer().listen(0, () => console.log('ready'))"],
    {cwd: app, detached: true, stdio: ['ignore', 'pipe', 'ignore']});
  t.after(() => server.kill());
  await once(server.stdout, 'data');
  globalThis.__auxCode.ownProcess(1, 'chat-folder', 2_000_000_000, [path.join(root, 'run'), chatFolder]);
  const status = await call('status', {previewOnly: true});
  assert.equal(status.pairedPreviews.length, 1, 'the dual-stack server is the chat’s');
  const [preview] = status.pairedPreviews;
  assert.equal(await globalThis.__auxCode.resolvePairedPreview(1, 'chat-folder', preview.id), Number(new URL(preview.localURL).port));
});

test('status lists the server a chat’s script runs, not one listening in its folder from outside it', {timeout: 30_000}, async t => {
  const {root} = repo();
  // The machine's scan is kept 8 s: each look below is that much later.
  t.mock.timers.enable({apis: ['Date'], now: Date.now()});
  const serve = "require('http').createServer().listen(0, '127.0.0.1')";
  writeFileSync(path.join(root, 'package.json'), JSON.stringify({scripts: {serve: `node -e "${serve}"`}}));
  const outside = spawn(process.execPath, ['-e', serve], {cwd: root, stdio: 'ignore'});
  const {call} = await namespace(chat('chat-servers', root));
  try {
    assert.deepEqual((await call('status')).servers, [], 'nothing of the chat’s runs');
    await call('runScript', {name: 'serve'});
    let servers;
    await until(async () => (t.mock.timers.tick(9000), servers = (await call('status')).servers).length, 'the script’s server is listed');
    assert.equal(servers.length, 1);
    assert.notEqual(servers[0].pid, outside.pid, 'the server started outside the chat is not its');
  } finally {
    outside.kill('SIGKILL');
    await call('clearScript', {id: (await call('status')).runs[0]?.id ?? ''});
  }
});

test('once a turn has a checkpoint, what isn’t committed is still there to read: its files, diffs and search (QA 792)', async () => {
  const {root} = repo();
  writeFileSync(path.join(root, 'a.txt'), 'one\nbefore the chat\n');
  const {call} = await namespace(chat('chat-head', root));
  await checkpoint(root, 'chat-head', 'turn');
  writeFileSync(path.join(root, 'b.txt'), 'by the agent\n');
  assert.deepEqual(await call('changes').then(({since, files}) => [since, files.map(file => file.path)]), ['turn', ['b.txt']]);
  assert.deepEqual(await call('changes', {against: 'head'}).then(({since, files}) => [since, files.map(file => file.path).sort()]), ['commit', ['a.txt', 'b.txt']]);
  assert.match((await call('fileDiff', {path: 'a.txt', against: 'head'})).diff, /\+before the chat/);
  assert.equal((await call('fileDiff', {path: 'a.txt'})).diff, '', 'the turn didn’t change it');
  assert.deepEqual((await call('searchDiff', {query: 'before the chat', against: 'head'})).matches.map(match => match.path), ['a.txt']);
});

test('This turn stops where the turn ended: a file made by hand afterwards is uncommitted, not the turn’s', async () => {
  const {root, git} = repo();
  const {call, emit} = await namespace(chat('chat-ended', root));
  await checkpoint(root, 'chat-ended', 'turn');
  writeFileSync(path.join(root, 'b.txt'), 'by the agent\n');
  emit('session:status-changed', {sessionId: 'chat-ended', from: 'running', to: 'suspended'});
  emit('session:status-changed', {sessionId: 'chat-ended', from: 'suspended', to: 'running'});
  emit('session:status-changed', {sessionId: 'chat-ended', from: 'running', to: 'idle'});
  assert.deepEqual((await call('changes')).files.map(file => file.path), ['b.txt'], 'a read waits for the end being recorded');
  writeFileSync(path.join(root, 'NOTES.md'), 'mine\n');
  writeFileSync(path.join(root, 'b.txt'), 'by the agent\nand by hand\n');
  assert.deepEqual((await call('changes')).files.map(file => file.path), ['b.txt']);
  const turn = await call('fileDiff', {path: 'b.txt'});
  assert.equal(turn.after, 'by the agent\n', 'the turn’s own version of the file');
  assert.equal((await call('fileDiff', {path: 'NOTES.md'})).diff, '');
  assert.deepEqual((await call('changes', {against: 'head'})).files.map(file => file.path).sort(), ['NOTES.md', 'b.txt'], 'Uncommitted shows it all');
  assert.equal(git('for-each-ref', '--format=%(refname)', 'refs/aux/ended/').split('\n').filter(Boolean).length, 1);
  await call('restore');
  assert.ok(!existsSync(path.join(root, 'b.txt')), 'Restore takes the turn’s file');
  assert.equal(readFileSync(path.join(root, 'NOTES.md'), 'utf8'), 'mine\n', 'and leaves what was made after the turn');
  assert.deepEqual((await call('changes')).files, [], 'nothing of the turn is left to show');
  emit('session:status-changed', {sessionId: 'chat-ended', from: 'running', to: 'idle'});
  assert.equal(git('for-each-ref', '--format=%(refname)', 'refs/aux/ended/').split('\n').filter(Boolean).length, 1, 'one end per chat');
  // A new turn counts from its own start, live while it runs.
  emit('message:added', {sessionId: 'chat-ended', messageId: 'next', messageRole: 'user'});
  await call('changes');
  writeFileSync(path.join(root, 'c.txt'), 'next\n');
  assert.deepEqual((await call('changes')).files.map(file => file.path), ['c.txt']);
});

test('Restore takes the folders the turn made for its files, and leaves folders that were there or still hold something', async () => {
  const {root} = repo();
  mkdirSync(path.join(root, 'kept'));
  mkdirSync(path.join(root, 'old-empty'));
  await new Promise(resolve => setTimeout(resolve, 1100));
  await checkpoint(root, 'chat-dirs', 'turn');
  const since = await latestCheckpoint(root, 'chat-dirs');
  mkdirSync(path.join(root, 'test', 'unit'), {recursive: true});
  writeFileSync(path.join(root, 'test', 'unit', 'a.test.mjs'), 'x\n');
  writeFileSync(path.join(root, 'kept', 'new.txt'), 'x\n');
  mkdirSync(path.join(root, 'old-empty', 'deep'));
  writeFileSync(path.join(root, 'old-empty', 'deep', 'n.txt'), 'x\n');
  mkdirSync(path.join(root, 'mixed', 'node_modules'), {recursive: true});
  writeFileSync(path.join(root, 'mixed', 'turn.txt'), 'x\n');
  writeFileSync(path.join(root, 'mixed', 'node_modules', 'i.js'), 'ignored');
  assert.deepEqual(await restore(root, 'chat-dirs', since.commit), {restored: true, removed: 4});
  for (const gone of ['test', 'old-empty/deep', 'mixed/turn.txt']) assert.ok(!existsSync(path.join(root, gone)), `${gone} goes with its files`);
  for (const stays of ['kept', 'old-empty', 'mixed/node_modules/i.js']) assert.ok(existsSync(path.join(root, stays)), `${stays} stays`);
});

test('a turn’s changes leave out what a pull brought in, and Restore leaves that alone', async () => {
  const {root, git} = repo();
  // Upstream work from before the turn started, pulled in while it runs.
  git('checkout', '-q', '-b', 'upstream');
  writeFileSync(path.join(root, 'u.txt'), 'pulled\n');
  git('add', 'u.txt');
  const hourAgo = `${Math.floor(Date.now() / 1000) - 3600} +0000`;
  execFileSync('git', ['commit', '-q', '-m', 'Upstream'], {cwd: root, env: {...process.env, ...IDENTITY, GIT_AUTHOR_DATE: hourAgo, GIT_COMMITTER_DATE: hourAgo}});
  git('checkout', '-q', 'main');
  const {call} = await namespace(chat('chat-6', root));
  await checkpoint(root, 'chat-6', 'turn');
  writeFileSync(path.join(root, 'a.txt'), 'one\nby the agent\n');
  git('merge', '-q', '--ff-only', 'upstream');
  assert.deepEqual((await call('changes')).files.map(file => file.path), ['a.txt'], 'only the turn’s own edit');
  await call('restore');
  assert.equal(readFileSync(path.join(root, 'a.txt'), 'utf8'), 'one\n');
  assert.equal(readFileSync(path.join(root, 'u.txt'), 'utf8'), 'pulled\n');
  assert.equal(git('status', '--porcelain'), '', 'the pull stays as it came');
});

test('Restore refuses while another chat works in the folder, or took a turn after this one', async () => {
  const {root} = repo();
  const other = chat('chat-o', path.join(root, 'sub'), {status: 'running'});
  mkdirSync(other.cwd);
  const {call} = await namespace(chat('chat-r', root), {chats: [other]});
  await checkpoint(root, 'chat-r', 'turn');
  writeFileSync(path.join(root, 'a.txt'), 'edited\n');
  await assert.rejects(call('restore'), /Another chat is working in this folder/, 'a chat running in a folder inside this one');
  other.status = 'idle';
  await checkpoint(root, 'chat-o', 'turn');
  await assert.rejects(call('restore'), /Another chat changed files in this folder after this turn started/);
  other.cwd = mkdtempSync(path.join(tmpdir(), 'aux-elsewhere-'));
  assert.deepEqual(await call('restore'), {restored: true, removed: 0}, 'one in another folder is no conflict');
});

test('Restore undoes a turn that used a subagent in the same folder; another chat’s subagent still refuses it', async () => {
  const {root} = repo();
  const subagent = (id, parentId) => chat(id, root, {parentId, status: 'idle', trigger: {type: 'subagent', toolCallId: 't', profile: 'default'}});
  const child = subagent('chat-child', 'chat-p'), grandchild = subagent('chat-grand', 'chat-child');
  const {call, emit} = await namespace(chat('chat-p', root), {chats: [child, grandchild, chat('chat-x', root, {status: 'idle'}), subagent('chat-x-child', 'chat-x')]});
  await checkpoint(root, 'chat-p', 'turn');
  // The subagents' own turns start after the parent's, each with its checkpoint, as the daemon takes them (message:added).
  await emit('message:added', {sessionId: 'chat-child', messageId: 1, messageRole: 'user'});
  await emit('message:added', {sessionId: 'chat-grand', messageId: 1, messageRole: 'user'});
  await checkpoint(root, 'chat-child', 'turn');
  await checkpoint(root, 'chat-grand', 'turn');
  writeFileSync(path.join(root, 'a.txt'), 'one\nby the subagent\n');
  writeFileSync(path.join(root, 'made.txt'), 'by the subagent’s subagent\n');
  child.status = 'running';
  await assert.rejects(call('restore'), /Another chat is working in this folder/, 'a subagent still running is waited for');
  child.status = 'idle';
  assert.deepEqual(await call('restore'), {restored: true, removed: 1}, 'its subagents’ changes are the turn’s own');
  assert.equal(readFileSync(path.join(root, 'a.txt'), 'utf8'), 'one\n');
  await checkpoint(root, 'chat-p', 'turn');
  await checkpoint(root, 'chat-x-child', 'turn');
  await assert.rejects(call('restore'), /Another chat changed files in this folder after this turn started/, 'another chat’s subagent is another chat');
});

test('a turn is the person’s message and all that answers it: a subagent’s work, its finished notice and the follow-up it wakes', async () => {
  const {root, git} = repo();
  const child = chat('chat-kid', root, {parentId: 'chat-t', status: 'idle', trigger: {type: 'subagent', toolCallId: 't', profile: 'default'}});
  const {call, emit} = await namespace(chat('chat-t', root), {chats: [child]});
  const refs = () => git('for-each-ref', '--format=%(refname)', 'refs/aux/checkpoints/chat-t').split('\n').filter(Boolean);
  // The person's message, asked for twice as the daemon does (the chat store as it appends the row, and message:added):
  // one checkpoint, the same answer.
  const asked = {accountId: 1, sessionId: 'chat-t', messageId: '118', messageRole: 'user'};
  const [first, again] = [globalThis.__auxCode.turnCaptured(asked), globalThis.__auxCode.turnCaptured(asked)];
  emit('message:added', asked);
  assert.equal(await first, await again);
  assert.deepEqual(refs().map(ref => ref.split('-').at(-1)), ['118']);
  writeFileSync(path.join(root, 'a.txt'), 'one\nby the agent\n');
  // Its subagent takes its own turn in the folder and writes there.
  await globalThis.__auxCode.turnCaptured({accountId: 1, sessionId: 'chat-kid', messageId: '0', messageRole: 'user'});
  writeFileSync(path.join(root, 'made.txt'), 'by the subagent\n');
  // The reply ends the run; the subagent's notice then wakes a follow-up run. None of these rows starts a turn.
  for (const [messageId, messageRole] of [['900', 'assistant'], ['1000', 'turn-lifecycle'], ['1100', 'turn-lifecycle'], ['1200', 'system-message'], ['1300', 'steering'], ['1400', 'assistant'], ['1500', 'turn-lifecycle']])
    assert.equal(await globalThis.__auxCode.turnCaptured({accountId: 1, sessionId: 'chat-t', messageId, messageRole}), null, `${messageRole} takes no checkpoint`);
  writeFileSync(path.join(root, 'later.txt'), 'by the follow-up\n');
  assert.equal(refs().length, 1);
  assert.equal((await call('status')).checkpoint.messageId, '118');
  const changes = await call('changes');
  assert.deepEqual([changes.since, changes.files.map(file => file.path).sort()], ['turn', ['a.txt', 'later.txt', 'made.txt']]);
  assert.deepEqual(await call('restore'), {restored: true, removed: 2}, 'Restore undoes the whole turn');
  assert.deepEqual([readFileSync(path.join(root, 'a.txt'), 'utf8'), existsSync(path.join(root, 'made.txt')), existsSync(path.join(root, 'later.txt'))], ['one\n', false, false]);
  // The person's next message is the next turn.
  await globalThis.__auxCode.turnCaptured({accountId: 1, sessionId: 'chat-t', messageId: '2000', messageRole: 'user'});
  assert.equal((await call('status')).checkpoint.messageId, '2000');
});

test('git run outside Aux in the folder (status, which rewrites the index) is no other chat’s change', async () => {
  const {root, git} = repo();
  const {call} = await namespace(chat('chat-g', root));
  await checkpoint(root, 'chat-g', 'turn');
  writeFileSync(path.join(root, 'a.txt'), 'one\nby the agent\n');
  // A later index than the checkpoint, its stat cache refreshed, and an entry staged by hand. The edit is dated two seconds
  // back, so git trusts the stat cache it writes rather than rereading a file as new as the index (racy git).
  const edited = new Date(Date.now() - 2000);
  fs.utimesSync(path.join(root, 'a.txt'), edited, edited);
  git('status');
  git('add', 'a.txt');
  git('status');
  assert.deepEqual((await call('changes')).files.map(file => file.path), ['a.txt']);
  assert.deepEqual(await call('restore'), {restored: true, removed: 0});
  assert.equal(readFileSync(path.join(root, 'a.txt'), 'utf8'), 'one\n');
});

test('the terminal session machine: its moves, and the sequences that broke', () => {
  const events = [...new Set(Object.values(TERMINAL_MOVES).flatMap(Object.keys)), 'launched', 'failed'];
  for (const phase of TERMINAL_PHASES) for (const type of new Set(events)) {
    const to = TERMINAL_MOVES[phase][type];
    if (to) assert.equal(terminalNext({phase}, {type}, {strict: true}).state.phase, to, `${phase} + ${type}`);
    else assert.throws(() => terminalNext({phase}, {type}, {strict: true}), /no move/, `${phase} refuses ${type}`);
  }
  assert.deepEqual(TERMINAL_PHASES.filter(phase => Object.values(TERMINAL_MOVES[phase]).every(to => to === phase)), ['exited'], 'one terminal phase');
  assert.deepEqual(terminalNext({phase: 'running'}, {type: 'close'}).effects, ['stop']);
  assert.deepEqual(terminalNext({phase: 'starting'}, {type: 'close'}).effects, [], 'a shell closed while it starts is never launched');
  assert.deepEqual(terminalNext({phase: 'exited'}, {type: 'launched'}), {state: {phase: 'exited'}, effects: []}, 'outside tests an illegal move holds the state');
});

test('a terminal keeps its newest output, trimmed at a line; a reader that fell behind starts again', () => {
  const buffer = terminalBuffer(20);
  buffer.append('first line\nsecond line\n');
  assert.equal(buffer.base, 11);
  assert.deepEqual(buffer.since(0), {data: 'second line\n', offset: 23, reset: true});
  assert.deepEqual(buffer.since(23), {data: '', offset: 23, reset: false});
  buffer.append('x');
  assert.deepEqual(buffer.since(23), {data: 'x', offset: 24, reset: false});
});

test('large terminal reads keep exact character offsets across history and trim boundaries', () => {
  const keep = 24_576;
  for (const distance of [4095, 4096]) {
    const buffer = terminalBuffer(keep);
    const first = 'a'.repeat(8191) + '🛟';
    const stream = first + 'b'.repeat(16_384 + distance - first.length) + '\n';
    const output = stream + 'c'.repeat(40_960 - stream.length);
    buffer.append(first);
    assert.equal(buffer.text, first);
    buffer.append(output.slice(first.length));
    const start = distance === 4095 ? 16_384 + distance + 1 : 16_384;
    assert.equal(buffer.base, start);
    assert.equal(buffer.text, output.slice(start));
    assert.deepEqual(buffer.since(8191), {data: output.slice(start), offset: output.length, reset: true});
    assert.deepEqual(buffer.since(24_575), {data: output.slice(24_575), offset: output.length, reset: false});
  }
});

test('output read again loses its terminal queries, so they aren’t answered into the shell; fish skips its own', () => {
  const queries = 'a\x1b[c\x1b[>c\x1b[6n\x1b]11;?\x07\x1bP$qm\x1b\\\x1b[?2026$p\x1b[?u', drawing = '\x1b[31mred\x1b[0m \x1b]0;title\x07\x1b[?25h';
  assert.deepEqual(stripTerminalQueries('', queries + drawing), {visibleText: `a${drawing}`, pendingControlSequence: ''});
  assert.deepEqual(stripTerminalQueries('', 'b\x1b[6'), {visibleText: 'b', pendingControlSequence: '\x1b[6'}, 'a query split across reads waits');
  assert.deepEqual(stripTerminalQueries('\x1b[6', 'nc'), {visibleText: 'c', pendingControlSequence: ''});
  const buffer = terminalBuffer();
  buffer.append(`ok\x1b[6n${drawing}\x1b[`);
  assert.deepEqual(buffer.since(0, true), {data: `ok${drawing}`, offset: buffer.end - 2, reset: false}, 'a replay');
  assert.deepEqual(buffer.since(0), {data: `ok\x1b[6n${drawing}\x1b[`, offset: buffer.end, reset: false}, 'a live read answers what it reads');
  assert.equal(terminalEnv({}).fish_features, 'no-query-term');
  assert.equal(terminalEnv({fish_features: 'qmark-noglob'}).fish_features, 'qmark-noglob,no-query-term');
  assert.equal(terminalEnv({fish_features: 'query-term'}).fish_features, 'query-term', 'the user’s own choice stays');
});

/** Reads a terminal until `pattern` shows, from `offset` of terminal `terminal`. */
const readUntil = async (call, pattern, state) => {
  for (let tries = 0; tries < 40 && !pattern.test(state.seen); tries++) {
    const read = await call('terminalRead', {since: state.offset, wait: 500, ...(state.terminal ? {terminal: state.terminal} : {})});
    Object.assign(state, {seen: state.seen + read.data, offset: read.offset, terminal: read.terminal ?? state.terminal});
  }
  return state.seen;
};

test('standalone tabs have independent real home shells, reconnect and clean up their splits', {timeout: 30_000}, async t => {
  const account = mkdtempSync(path.join(tmpdir(), 'aux-terminal-tab-'));
  const shell = process.env.SHELL;
  process.env.SHELL = '/bin/sh';
  const first = '~' + crypto.randomUUID(), second = '~' + crypto.randomUUID(), slot = crypto.randomUUID();
  const {call} = await namespace(chat('unrelated', account), {getAccountRoot: () => account});
  const tab = (name, input = {}) => call(name, {sessionId: first, ...input});
  t.after(async () => {
    if (shell === undefined) delete process.env.SHELL;
    else process.env.SHELL = shell;
    await Promise.all([tab('terminalClose'), tab('terminalClose', {slot}), tab('terminalClose', {sessionId: second})]);
  });
  const size = {cols: 91, rows: 26};
  await assert.rejects(tab('terminalOpen', {...size, sessionId: '~not-a-tab'}), /Chat not found/);
  assert.equal((await tab('terminalSlots')).terminals[0].cwd, userInfo().homedir);
  const opened = await tab('terminalOpen', size);
  assert.equal(opened.started, true);
  await tab('terminalWrite', {data: 'stty size; tty; echo tab-$((40+3))\r'});
  const seen = await readUntil(tab, /tab-43/, {seen: '', offset: 0});
  assert.match(seen, /26 91/);
  assert.match(seen, /tab-43/);
  assert.match(seen, /\/dev\/ttys\d+/);
  const joined = await tab('terminalOpen', size);
  assert.equal(joined.started, false);
  assert.equal(joined.terminal, opened.terminal);
  assert.equal((await tab('terminalOpen', {...size, sessionId: second})).started, true);
  await tab('terminalOpen', {...size, slot, create: true});
  assert.deepEqual((await tab('terminalSlots')).terminals.map(t => t.slot), [null, slot]);
  assert.deepEqual((await tab('terminalSlots', {sessionId: second})).terminals.map(t => t.slot), [null]);
  await tab('terminalResize', {slot, cols: 60, rows: 15});
  await tab('terminalClose', {slot});
  assert.deepEqual(fs.readdirSync(path.join(account, 'cache', 'terminal-tabs')), []);
  await tab('terminalClose');
  assert.equal((await tab('terminalSlots')).terminals[0].running, false);
  assert.equal((await tab('terminalSlots', {sessionId: second})).terminals[0].running, true);
});

test('a chat outside Git runs a login shell on a real terminal, takes input, and ends', {timeout: 30_000}, async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'aux-terminal-'));
  const shell = process.env.SHELL;
  process.env.SHELL = '/bin/sh';
  const {call} = await namespace(chat('chat-4', root));
  try {
    const opened = await Promise.all([call('terminalOpen', {cols: 100, rows: 30}), call('terminalOpen', {cols: 100, rows: 30})]);
    assert.deepEqual(opened.map(({started}) => started).sort(), [false, true], 'two opens at once share one shell');
    assert.equal(opened[0].terminal, opened[1].terminal);
    await call('terminalWrite', {data: 'stty size; tty; echo aux-$((40+2))\r'});
    const state = {seen: '', offset: 0};
    await readUntil(call, /aux-42/, state);
    assert.match(state.seen, /30 100/, 'the shell sees the drawer’s size');
    assert.match(state.seen, /\/dev\/ttys\d+/, 'on a real terminal');
    assert.doesNotMatch(state.seen, /\x1b\]6973;/, 'the terminal’s name is taken out of the output');
    assert.deepEqual(await call('terminalResize', {cols: 80, rows: 20}), {resized: true});
    assert.deepEqual(await call('terminalResize', {cols: 80, rows: 20}), {resized: true}, 'the same size again runs nothing');
    await call('terminalWrite', {data: 'stty size\r'});
    await readUntil(call, /20 80/, state);
    assert.match(state.seen, /20 80/, 'a resize reaches the shell');
    await call('terminalWrite', {data: 'exit\r'});
    let running = true;
    let tail = '';
    for (let tries = 0; tries < 60 && running; tries++) {
      const read = await call('terminalRead', {since: state.offset, wait: 500});
      ({running} = read);
      state.offset = read.offset;
      tail = (tail + read.data).slice(-400);
    }
    assert.equal(running, false, `exit ends it; the terminal last showed: ${JSON.stringify(tail)}`);
  } finally {
    await call('terminalClose');
    process.env.SHELL = shell;
  }
  assert.equal((await call('terminalRead', {since: 0})).open, false);
});

test('under a supervised launcher the terminal starts through it, never a raw openpty spawn (refused there)', {timeout: 30_000}, async t => {
  const root = mkdtempSync(path.join(tmpdir(), 'aux-terminal-'));
  const shell = process.env.SHELL, before = launcher(), launched = [];
  let opened = 0;
  process.env.SHELL = '/bin/sh';
  // A plain-node daemon has no native binding; the Mac utilities' openpty stands in for the raw spawn the launcher refuses.
  setMacUtilities({openpty: () => { opened++; throw Object.assign(new Error('spawn EPERM'), {code: 'EPERM'}); }});
  const processes = recorded([]);
  const {call} = await namespace(chat('chat-supervised-terminal', root), {...processes, launch: (file, ...rest) => (launched.push(path.basename(file)), processes.launch(file, ...rest))});
  t.after(() => { process.env.SHELL = shell; setMacUtilities(undefined); setProcesses(before); });
  try {
    await call('terminalOpen', {cols: 100, rows: 30});
    await call('terminalWrite', {data: 'echo aux-$((40+2))\r'});
    assert.match(await readUntil(call, /aux-42/, {seen: '', offset: 0}), /aux-42/);
    assert.equal(opened, 0, 'no raw openpty under the launcher');
    assert.ok(launched.length > 0, 'the shell started through the launcher');
  } finally {
    await call('terminalClose');
  }
});

test('commit review reads the immutable first-parent comparison and finds folded lines', async () => {
  const {root, git} = repo();
  git('remote', 'add', 'origin', 'git@github.com:example/project.git');
  const start = git('rev-parse', 'HEAD').trim();
  git('checkout', '-q', '-b', 'feature');
  const body = Array.from({length: 80}, (_, index) => index === 39 ? 'Needle in folded context' : `line ${index}`);
  writeFileSync(path.join(root, 'feature.txt'), body.join('\n') + '\n');
  git('add', 'feature.txt');
  git('commit', '-q', '-m', 'Add feature');
  const feature = git('rev-parse', 'HEAD').trim();
  git('checkout', '-q', 'main');
  writeFileSync(path.join(root, 'a.txt'), 'main branch change\n');
  git('commit', '-q', '-am', 'Update main');
  const parent = git('rev-parse', 'HEAD').trim();
  git('merge', '--no-ff', '-m', 'Merge feature', 'feature');
  const merge = git('rev-parse', 'HEAD').trim();
  const {call} = await namespace(chat('chat-commit-diff', root));
  const permalink = `https://github.com/example/project/commit/${merge}#diff-2`;
  const chosen = await call('commitDiff', {revision: permalink});
  assert.deepEqual([chosen.commit.hash, chosen.commit.parent, chosen.files.map(file => file.path)], [merge, parent, ['feature.txt']]);
  assert.equal((await call('commitDiff', {revision: start.slice(0, 8)})).commit.parent, null);
  await assert.rejects(call('commitDiff', {revision: permalink.replace('/example/', '/another/')}), /different repository/);
  await assert.rejects(call('commitDiff', {revision: '--help'}), /commit hash/);

  body[0] = 'The next commit changed only this line';
  writeFileSync(path.join(root, 'feature.txt'), body.join('\n') + '\n');
  git('commit', '-q', '-am', 'Change only first line');
  const latest = git('rev-parse', 'HEAD').trim();
  writeFileSync(path.join(root, 'feature.txt'), 'uncommitted and unrelated\n');

  const exact = await call('fileDiff', {commit: latest, path: 'feature.txt', includeRevisions: true});
  assert.ok(exact.after.includes(body[0]));
  assert.equal(exact.afterRevision, latest);
  assert.equal(exact.beforeRevision, merge);
  const {matches} = await call('searchDiff', {commit: latest, query: 'nEeDlE'});
  assert.deepEqual(matches.map(({path: file, line, side, snippet}) => [file, line, side, snippet]), [
    ['feature.txt', 40, 'additions', 'Needle in folded context'],
  ]);
  assert.ok((await call('fileDiff', {commit: feature, path: 'feature.txt'})).after.includes('Needle'));
  const working = await call('searchDiff', {query: 'uncommitted'});
  assert.deepEqual(working.matches.map(({path: file, line, side}) => [file, line, side]), [['feature.txt', 1, 'additions']]);
});

test('a non-UI caller cannot list or capture this Mac’s simulators', async () => {
  const {root} = repo();
  const {call} = await namespace(chat('simulator-chat', root));
  assert.throws(() => call('simulatorDevices'), /Open the Simulator pane in Aux/);
  assert.throws(() => call('simulatorStream', {deviceId: '68247836-1DE4-4695-BC5B-125C00CE148B', viewerId: '68247836-1DE4-4695-BC5B-125C00CE148C'}), /Open the Simulator pane in Aux/);
  assert.throws(() => call('simulatorCapture', {deviceId: '68247836-1DE4-4695-BC5B-125C00CE148B'}), /Open the Simulator pane in Aux/);
});

test('additional terminals keep their own PTYs, directory, command in front and saved slot', {timeout: 30_000}, async t => {
  const {root} = repo();
  mkdirSync(path.join(root, 'docs'));
  const taskRoot = mkdtempSync(path.join(tmpdir(), 'aux-terminal-slots-'));
  t.after(() => rmSync(taskRoot, {recursive: true, force: true}));
  const taskPaths = {getSessionTaskDir: ({id}) => path.join(taskRoot, 'sessions', id), getAccountRoot: () => taskRoot};
  const session = chat('chat-slots', root);
  const {call} = await namespace(session, taskPaths);
  // bash, which marks its commands through Aux's integration, in a home of its own so no one's startup files run.
  const {SHELL: shell, HOME: home} = process.env;
  process.env.SHELL = '/bin/bash';
  process.env.HOME = mkdtempSync(path.join(tmpdir(), 'aux-terminal-home-'));
  const slot = 'a8ae1d73-813f-448b-bf77-0023e49e2cba';
  const second = (route, input) => call(route, {...input, slot});
  try {
    const primary = await call('terminalOpen', {cols: 90, rows: 25});
    const added = await second('terminalOpen', {cols: 68, rows: 18, create: true});
    assert.notEqual(primary.terminal, added.terminal);
    assert.deepEqual(await second('terminalOpen', {cols: 68, rows: 18}), {terminal: added.terminal, started: false});

    await call('terminalWrite', {data: "printf '%s\\n' aux-primary-$((4+5))\r"});
    await second('terminalWrite', {data: "cd docs; printf '%s\\n' aux-second-$((4+5)); sleep 8\r"});
    const primaryOutput = await readUntil(call, /aux-primary-9/, {seen: '', offset: 0});
    const secondOutput = await readUntil(second, /aux-second-9/, {seen: '', offset: 0});
    assert.match(primaryOutput, /aux-primary-9/);
    assert.doesNotMatch(primaryOutput, /aux-second/);
    assert.match(secondOutput, /aux-second-9/);
    assert.doesNotMatch(secondOutput, /aux-primary/);
    await until(async () => {
      const {terminals} = await call('terminalSlots');
      return terminals[0].cwd === root && terminals[1].cwd === path.join(root, 'docs') && terminals[1].command?.label === "cd docs; printf '%s\\n' aux-second-$((4+5)); sleep 8";
    }, 'the second shell reports its new directory and the command in front');

    const restored = await namespace(session, taskPaths);
    assert.deepEqual((await restored.call('terminalSlots')).terminals.map(({slot, number}) => [slot, number]), [[null, 1], [slot, 2]]);
    await second('terminalClose');
    assert.equal((await second('terminalRead', {since: 0})).open, false);
    await assert.rejects(second('terminalOpen', {cols: 68, rows: 18}), /terminal has closed/);
    assert.equal((await call('terminalRead', {since: 0})).open, true);
    assert.deepEqual((await call('terminalSlots')).terminals.map(each => each.slot), [null]);
  } finally {
    await second('terminalClose');
    await call('terminalClose');
    for (const [name, value] of [['SHELL', shell], ['HOME', home]]) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
});

test('New branch makes a worktree in the repository’s git folder, moves the chat there, and its terminal follows', {timeout: 30_000}, async () => {
  const {root} = repo();
  const shell = process.env.SHELL;
  process.env.SHELL = '/bin/sh';
  const {call, updates} = await namespace(chat('chat-2', root, {title: 'Fix the login page'}));
  try {
    const {terminal} = await call('terminalOpen', {cols: 80, rows: 24});
    const result = await call('branch');
    assert.equal(result.branch, 'aux/fix-the-login-page-chat-2');
    assert.equal(result.cwd, path.join(root, '.git', 'aux-worktrees', 'chat-2'));
    assert.deepEqual(updates, [{cwd: result.cwd, permission: {files: {writableRoots: [result.cwd]}}, toolState: {bash: {cwd: result.cwd}, skills: {}}, systemPrompt: ''}]);
    assert.equal(execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], {cwd: result.cwd}).toString().trim(), result.branch);
    assert.equal(execFileSync('git', ['status', '--porcelain'], {cwd: root}).toString(), '', 'the checkout’s status stays clean');
    const read = await call('terminalRead', {since: 0, terminal, wait: 1000});
    assert.ok(read.terminal !== terminal && read.reset, 'the drawer is told its shell started again');
    await call('terminalWrite', {data: 'pwd\r'});
    assert.match(await readUntil(call, /aux-worktrees\/chat-2/, {seen: read.data, offset: read.offset, terminal: read.terminal}), /aux-worktrees\/chat-2/,
      'in the worktree');
  } finally {
    await call('terminalClose');
    process.env.SHELL = shell;
  }
});

test('a script runs once however often it’s pressed, holds its input open, and ends with the daemon', {timeout: 30_000}, async t => {
  const root = mkdtempSync(path.join(tmpdir(), 'aux-script-lease-'));
  t.after(() => rmSync(root, {recursive: true, force: true}));
  // Small real shell scripts in the chat's own folder exercise the lease without a package manager or Git status scans.
  writeFileSync(path.join(root, 'aux.json'), JSON.stringify({scripts: [
    {name: 'hold', command: "printf 'held\\n'; exec /bin/cat"},
    {name: 'idle', command: "printf 'idle\\n'; /bin/sleep 60 & wait"},
  ]}));
  const supervisor = await import('../../apps/daemon/src/provider-cli/process.mjs');
  const children = [];
  const {call} = await namespace(chat('chat-9', root), {
    getSessionTaskDir: ({id}) => path.join(root, 'sessions', id),
    capture: supervisor.capture, terminate: supervisor.terminate,
    launch: (...args) => (children.push(supervisor.launch(...args)), children.at(-1)),
  });
  const runOf = async id => (await call('status')).runs.find(run => run.id === id);
  const read = id => call('runOutput', {id, from: 0});
  const printed = (id, child, text) => until(async () => {
    const output = (await read(id))?.text;
    assert.ok(child.exitCode === null && child.signalCode === null, `Script exited before ${JSON.stringify(text)}: ${JSON.stringify(output)}`);
    return output === text;
  }, `script prints ${JSON.stringify(text)}`);
  try {
    const [first, second] = await Promise.all([call('runScript', {name: 'hold'}), call('runScript', {name: 'hold'})]);
    assert.equal(first.id, second.id, 'a double press starts one run');
    assert.equal(children.length, 1);
    const [holder] = children;
    await printed(first.id, holder, 'held\n');
    await new Promise((resolve, reject) => holder.stdin.write('lease input\n', error => error ? reject(error) : resolve()));
    await printed(first.id, holder, 'held\nlease input\n');
    assert.equal((await runOf(first.id)).running, true, 'a tool that reads its input keeps running: the input is open');

    const idle = await call('runScript', {name: 'idle'});
    assert.equal(children.length, 2);
    await printed(idle.id, children[1], 'idle\n');
    const whole = await read(idle.id), shown = await runOf(idle.id);
    assert.equal(shown.running, true, 'a script that does not read stdin is running when the lease closes');
    // The status carries how much each run wrote, not its output. The next read starts where this one stopped.
    assert.deepEqual([whole.from, whole.text.length, shown.outputLength, 'tail' in shown], [0, whole.to, whole.to, false]);
    assert.deepEqual(await call('runOutput', {id: idle.id, from: whole.to}), {from: whole.to, to: whole.to, text: ''});
    // Closing only fd 3 simulates daemon exit. Both runs end and neither process group survives.
    for (const child of children) child.stdio[3].destroy();
    await until(() => children.every(child => (child.exitCode !== null || child.signalCode !== null) && !supervisor.groupAlive(child)),
      'both runs end with the daemon and leave no processes');
    for (const id of [first.id, idle.id]) assert.equal((await runOf(id)).running, false);
  } finally {
    await Promise.all(children.map(child => supervisor.terminate(child, 200)));
    setProcesses(null);
  }
});

test('a deleted chat stops its terminal and loses its checkpoints; preview and pull requests', {timeout: 30_000}, async () => {
  const {root, git} = repo();
  git('remote', 'add', 'origin', 'git@github.com:o/r.git');
  git('checkout', '-q', '-b', 'feature');
  // A gh that makes pull request 42 but, as GitHub does for a while after, can't find it yet: the branch's list is empty.
  const bin = mkdtempSync(path.join(tmpdir(), 'aux-gh-')), empty = JSON.stringify({data: {repository: {h0: {nodes: []}}}});
  writeFileSync(path.join(bin, 'gh'), '#!/bin/sh\ncase "$1 $2" in\n  "--version "*) echo gh; exit 0;;\n  "pr create") echo https://github.com/o/r/pull/42; exit 0;;\n'
    + `  "api graphql") echo '${empty}'; exit 0;;\nesac\nexit 1\n`);
  chmodSync(path.join(bin, 'gh'), 0o755);
  // Each list gh answered; what it said is applied before the next timer runs.
  let listed = 0;
  const stopListening = onRunFinished((command, _env, {stdout}) => { if (command === 'gh' && stdout.includes('"repository"')) listed++; });
  const shell = process.env.SHELL;
  process.env.SHELL = '/bin/sh';
  const {call, emit} = await namespace(chat('chat-d', root), {loginPath: async () => `${bin}:${process.env.PATH}`});
  try {
    assert.equal((await call('status')).pr, null);
    assert.deepEqual(await call('pullRequest'), {url: 'https://github.com/o/r/pull/42', created: true});
    await until(async () => (await call('status'), listed > 0), 'the branch’s pull requests are read once it is made');
    assert.deepEqual((await call('status')).pr, {number: 42, state: 'open', url: 'https://github.com/o/r/pull/42', checks: null},
      'a list gh read before it had the new pull request doesn’t hide it');
    const {id} = globalThis.__auxCode.requestPreview(1, 'chat-d', 'http://localhost:5173');
    assert.deepEqual(await call('previewClaim', {id}), {claimed: true, url: 'http://localhost:5173/'});
    assert.deepEqual(await call('previewClaim', {id}), {claimed: false}, 'a second page doesn’t open it again');
    await checkpoint(root, 'chat-d', 'turn');
    await call('terminalOpen', {cols: 80, rows: 24});
    emit('session:deleted', {sessionId: 'chat-d'});
    await until(() => git('for-each-ref', 'refs/aux/') === '', 'its refs are pruned');
    assert.equal((await call('terminalRead', {since: 0})).open, false, 'its terminal is gone');
  } finally {
    stopListening();
    await call('terminalClose');
    process.env.SHELL = shell;
  }
});

test('git actions wait while the agent works or waits on the user', async () => {
  const {root} = repo();
  writeFileSync(path.join(root, 'a.txt'), 'edited\n');
  const waiting = await namespace(chat('chat-w', root, {status: 'suspended'}));
  await assert.rejects(waiting.call('commit', {message: 'x'}), /Stop the agent before committing/);
  const running = await namespace(chat('chat-x', root), {GlobalAgentSessionServer: {isRunning: () => true, getLoadedAgent: () => null}});
  await assert.rejects(running.call('branch'), /Stop the agent before moving this chat to a branch/);
  await assert.rejects(running.call('restore'), /Stop the agent before restoring/);
});

test('a turn’s checkpoint is taken when its run starts and named by its message; diff reads between two turns', async () => {
  const {root} = repo();
  const {call, emit} = await namespace(chat('chat-c', root));
  const turn = async (clientId, messageId) => {
    await globalThis.__auxCode.turnReady({accountId: 1, sessionId: 'chat-c', messageId: clientId, trigger: 'user'});
    emit('message:added', {sessionId: 'chat-c', messageId, messageRole: 'user'});
    await until(async () => (await call('checkpoints')).checkpoints.some(point => point.messageId === messageId), `the checkpoint named ${messageId}`);
  };
  await turn('client-1', '0');
  writeFileSync(path.join(root, 'a.txt'), 'turn one\n');
  await turn('client-2', '120');
  writeFileSync(path.join(root, 'b.txt'), 'turn two\n');
  assert.deepEqual((await call('checkpoints')).checkpoints.map(point => point.messageId), ['120', '0']);
  const first = await call('diff', {from: '0', paths: ['a.txt']});
  assert.deepEqual([first.to.messageId, first.files.map(file => [file.path, file.status])], ['120', [['a.txt', 'modified']]], 'a finished turn ends at the next one');
  assert.deepEqual([first.files[0].before, first.files[0].after, /\+turn one/.test(first.files[0].patch)], ['one\n', 'turn one\n', true]);
  const latest = await call('diff', {from: '120'});
  assert.deepEqual([latest.to, latest.files.map(file => file.path)], [{messageId: null, at: null}, ['b.txt']], 'the latest turn ends now');
  await assert.rejects(call('diff', {from: 'nope'}), /no checkpoint/);
});

test('Rewind puts the files back to before a turn, stays staged, and Undo takes it back', async () => {
  const {root} = repo();
  const {call, emit} = await namespace(chat('chat-w', root));
  await globalThis.__auxCode.turnReady({accountId: 1, sessionId: 'chat-w', messageId: 'c1', trigger: 'user'});
  emit('message:added', {sessionId: 'chat-w', messageId: '0', messageRole: 'user'});
  await until(async () => (await call('checkpoints')).checkpoints.length === 1, 'the checkpoint');
  writeFileSync(path.join(root, 'a.txt'), 'edited\n');
  writeFileSync(path.join(root, 'new.txt'), 'new\n');
  const plan = await call('rewindPlan', {messageId: '0'});
  assert.deepEqual([plan.available, plan.files.map(file => file.path).sort()], [true, ['a.txt', 'new.txt']]);
  assert.deepEqual(await call('rewind', {messageId: '0'}), {rewound: true, messageId: '0', files: 2, removed: 1});
  assert.deepEqual([readFileSync(path.join(root, 'a.txt'), 'utf8'), existsSync(path.join(root, 'new.txt'))], ['one\n', false]);
  assert.deepEqual((await call('status')).staged, {messageId: '0', steps: 1});
  assert.deepEqual((await call('changes')).files, [], 'after a rewind this turn has no changes');
  assert.deepEqual(await call('undoRewind'), {undone: true, staged: null});
  assert.deepEqual([readFileSync(path.join(root, 'a.txt'), 'utf8'), readFileSync(path.join(root, 'new.txt'), 'utf8')], ['edited\n', 'new\n']);
  await assert.rejects(call('undoRewind'), /no rewind to undo/);
  assert.match((await call('rewindPlan', {messageId: '9'})).reason, /no checkpoint/);
});

test('Undo steps back a turn at a time and Redo walks forward, files and all', async () => {
  const {root} = repo();
  const {call, emit} = await namespace(chat('chat-u', root));
  const turn = async (clientId, messageId, text) => {
    await globalThis.__auxCode.turnReady({accountId: 1, sessionId: 'chat-u', messageId: clientId, trigger: 'user'});
    emit('message:added', {sessionId: 'chat-u', messageId, messageRole: 'user'});
    await until(async () => (await call('checkpoints')).checkpoints.some(point => point.messageId === messageId), `the checkpoint named ${messageId}`);
    writeFileSync(path.join(root, 'a.txt'), text);
  };
  await turn('c1', '0', 'turn one\n');
  await turn('c2', '100', 'turn two\n');
  const read = () => readFileSync(path.join(root, 'a.txt'), 'utf8');
  await call('rewind', {messageId: '100'});
  assert.equal(read(), 'turn one\n', 'the first Undo takes back the latest turn');
  await call('rewind', {messageId: '0'});
  assert.deepEqual([read(), (await call('status')).staged], ['one\n', {messageId: '0', steps: 2}], 'a second Undo steps back one more');
  assert.deepEqual(await call('undoRewind'), {undone: true, staged: {messageId: '100', steps: 1}});
  assert.equal(read(), 'turn one\n', 'Redo walks forward a turn');
  assert.deepEqual(await call('undoRewind'), {undone: true, staged: null});
  assert.equal(read(), 'turn two\n', 'and again, to where it began');
});

test('every checkpoint is kept while its message is: no count prunes them', async () => {
  const {root, git} = repo();
  // Past where the old cap (50, pruned every tenth) would have dropped ten; one tree for all of them keeps it quick.
  const preset = {tree: git('rev-parse', 'HEAD^{tree}').trim(), head: git('rev-parse', 'HEAD').trim()};
  for (let index = 0; index < 60; index++) await checkpoint(root, 'chat-k', `turn ${index}`, 'checkpoints', null, preset);
  assert.equal(git('for-each-ref', '--format=%(refname)', 'refs/aux/checkpoints/').split('\n').filter(Boolean).length, 60);
  const {emit} = await namespace(chat('chat-k', root));
  emit('session:updated', {sessionId: 'chat-k', session: chat('chat-k', root, {archivedAt: new Date()})});
  await new Promise(resolve => setTimeout(resolve, 200));
  assert.equal(git('for-each-ref', '--format=%(refname)', 'refs/aux/checkpoints/').split('\n').filter(Boolean).length, 60, 'archiving keeps them');
  emit('session:deleted', {sessionId: 'chat-k', cwd: root});
  await until(() => git('for-each-ref', 'refs/aux/') === '', 'deleting the chat takes them');
});

test('New branch runs its setup stages, the project’s setup script among them', {timeout: 30_000}, async () => {
  const {root, git} = repo();
  writeFileSync(path.join(root, 't3.json'), JSON.stringify({scripts: [{name: 'Setup', command: 'printf ready > .setup-done', runOnWorktreeCreate: true, async: false}]}));
  git('add', 't3.json');
  git('commit', '-q', '-m', 'Project file');
  const {call} = await namespace(chat('chat-s', root));
  assert.equal((await call('status')).setupScript, 'Setup');
  const result = await call('branch', {name: 'feature', base: 'main'});
  assert.equal(readFileSync(path.join(result.cwd, '.setup-done'), 'utf8'), 'ready');
  const {setup} = await call('status');
  assert.deepEqual([setup.phase, setup.stages.map(stage => `${stage.id}:${stage.status}`)],
    ['done', ['fetch:skipped', 'checkout:done', 'submodules:skipped', 'setup-script:done', 'agent:skipped']]);
  assert.deepEqual(await call('dismissSetup'), {dismissed: true});
  assert.deepEqual(projectFile(result.cwd).scripts.map(script => script.name), ['Setup']);
  writeFileSync(path.join(result.cwd, 'aux.json'), JSON.stringify({scripts: [{name: 'Mine', command: 'true'}], worktreeSubmodules: 'none'}));
  assert.deepEqual([projectFile(result.cwd).file, projectFile(result.cwd).submodules], ['aux.json', 'none'], 'Aux’s own file comes first');
});

test('worktrees go only on the user’s click, never with changes, and their chat moves back; a gone folder is recovered', async () => {
  const {root} = repo();
  const other = chat('chat-b', root), owner = chat('chat-a', root);
  const {call, updates} = await namespace(other, {chats: [owner]});
  const {cwd} = await call('branch', {sessionId: 'chat-a', name: 'tidy'});
  const listed = async () => (await call('worktrees')).worktrees;
  assert.deepEqual((await listed()).map(item => [item.branch, item.removable, item.current]), [['tidy', true, false]]);
  writeFileSync(path.join(cwd, 'wip.txt'), 'not committed');
  assert.equal((await listed())[0].reason, 'dirty');
  await assert.rejects(call('removeWorktree', {path: cwd}), /changes that aren’t committed/);
  execFileSync('rm', [path.join(cwd, 'wip.txt')]);
  assert.deepEqual(await call('removeWorktree', {path: cwd}), {removed: true});
  assert.equal(existsSync(cwd), false);
  assert.equal(updates.at(-1).cwd, root, 'its chat goes back to the checkout');
  // A chat whose worktree is gone is offered its checkout.
  const gone = chat('chat-g', path.join(root, '.git', 'aux-worktrees', 'chat-g'));
  const recovering = await namespace(gone);
  assert.deepEqual((await recovering.call('status')).missing, {cwd: gone.cwd, checkout: root});
  assert.deepEqual(await recovering.call('relocate', {cwd: root}), {cwd: root});
  assert.equal(recovering.updates.at(-1).cwd, root);
});

test('the primary git action commits with a message the chat’s model writes', async () => {
  const {root} = repo();
  const identity = Object.fromEntries(Object.keys(IDENTITY).map(name => [name, process.env[name]]));
  Object.assign(process.env, IDENTITY);
  const prompts = [];
  try {
    const {call} = await namespace(chat('chat-m', root), {quickCompletion: async ({prompt}) => (prompts.push(prompt), 'Sure: {"subject": "Add the b file.", "body": "- b.txt"}')});
    writeFileSync(path.join(root, 'b.txt'), 'b\n');
    assert.equal((await call('status')).canWrite, true);
    writeFileSync(path.join(root, 'elsewhere.txt'), 'unrelated\n');
    const {revision} = await call('commitPreview');
    const review = {revision, scope: {paths: ['b.txt']}};
    assert.deepEqual(await call('suggestCommit', review), {message: 'Add the b file\n\n- b.txt'});
    assert.match(prompts[0], /b\.txt/);
    assert.match(prompts[0], /Recent commit subjects \(examples of style\):\n- first/);
    assert.doesNotMatch(prompts[0], /elsewhere/);
    const result = await call('gitAction', {action: 'commit', commandId: 'one', ...review});
    assert.equal(execFileSync('git', ['log', '-1', '--format=%s'], {cwd: root}).toString().trim(), 'Add the b file');
    assert.deepEqual(await call('gitAction', {action: 'commit', commandId: 'one', ...review}), result, 'a retried command gets its first answer');
  } finally {
    for (const [name, value] of Object.entries(identity)) value === undefined ? delete process.env[name] : (process.env[name] = value);
  }
});

test('a PR draft uses the template and recorded verification without publishing invented checks', async () => {
  const {root, git} = repo();
  const bare = mkdtempSync(path.join(tmpdir(), 'aux-pr-origin-'));
  execFileSync('git', ['init', '-q', '--bare', bare]);
  git('remote', 'add', 'origin', bare);
  git('checkout', '-q', '-b', 'feature');
  writeFileSync(path.join(root, 'PULL_REQUEST_TEMPLATE.md'), '## Summary\n\n## Verification\n\n- [ ] Review UI\n\n## Release notes');
  git('add', 'PULL_REQUEST_TEMPLATE.md');
  git('commit', '-m', 'Add a pull request template');
  const callMessage = (id, command) => ({role: 'assistant', content: [{type: 'toolCall', id, name: 'bash', arguments: {command}}]});
  const toolMessage = (id, exitCode, cwd = root) => ({role: 'toolResult', toolName: 'bash', toolCallId: id, details: {exitCode, cwd}});
  // The persisted tool calls prove the ran/passed distinction. A request or an unrelated checkout is not a test record.
  const messages = [
    {role: 'user', content: 'Run cargo test and make check.'},
    callMessage('passed', '/bin/zsh -lc "pnpm test"'), toolMessage('passed', 0),
    callMessage('failed', 'pnpm lint'), toolMessage('failed', 2),
    callMessage('different', 'swift test'), toolMessage('different', 0, path.dirname(root)),
    callMessage('ambiguous', 'make check || true'), toolMessage('ambiguous', 0),
  ];
  const prompts = [];
  const {call} = await namespace(chat('chat-pr-draft', root), {messages, quickCompletion: async ({prompt}) => {
    prompts.push(prompt);
    return JSON.stringify({title: 'Add a PR template', body: '## Summary\n\nUse a template.\n\n## Verification\n\nAll tests passed.\n\n## Release notes\n\nNone.'});
  }});
  const {prDraft, pr} = await call('gitAction', {action: 'create_pr'});
  assert.equal(pr, undefined);
  assert.match(prompts[0], /PULL REQUEST TEMPLATE[^]*Review UI[^]*## Release notes/);
  assert.match(prompts[0], /RECORDED VERIFICATION:\n- `pnpm test` — passed \(exit 0\)\n- `pnpm lint` — failed \(exit 2\)/);
  assert.deepEqual(prDraft, {title: 'Add a PR template', body: '## Summary\n\nUse a template.\n\n## Verification\n\n- `pnpm test` — passed (exit 0)\n- `pnpm lint` — failed (exit 2)\n\n- [ ] Review UI\n\n## Release notes\n\nNone.',
    head: git('rev-parse', 'HEAD').trim(), branch: 'feature', base: 'main'});
  await assert.rejects(call('pullRequest', {title: prDraft.title, body: prDraft.body, head: 'a'.repeat(40), reviewedBranch: 'feature', reviewedBase: 'main'}), /The checkout changed/);
});

test('selected commits preserve the staged and working versions of unrelated files, including after a rejected hook', async () => {
  const {root} = repo();
  const git = (...args) => execFileSync('git', args, {cwd: root, env: {...process.env, ...IDENTITY}, encoding: 'utf8'}).trim();
  git('config', 'user.name', IDENTITY.GIT_AUTHOR_NAME);
  git('config', 'user.email', IDENTITY.GIT_AUTHOR_EMAIL);
  const write = (file, contents) => writeFileSync(path.join(root, file), contents);
  const file = 'new [literal]\tfile.txt';
  write('a.txt', 'staged\n');
  git('add', 'a.txt');
  write('a.txt', 'working\n');
  write(file, 'selected\n');
  write('similar file.txt', 'unselected\n');
  const {call} = await namespace(chat('chat-select', root));
  const {revision} = await call('commitPreview');
  const input = {message: 'Commit the selected file', scope: {paths: [file]}, revision};
  const hook = path.join(root, '.git', 'hooks', 'pre-commit');
  writeFileSync(hook, '#!/bin/sh\ngit add -- a.txt\necho "hook rejected selection" >&2\nexit 1\n', {mode: 0o700});
  const before = readFileSync(path.join(root, '.git', 'index'));
  const head = git('rev-parse', 'HEAD');
  await assert.rejects(call('commit', input), /hook rejected selection/);
  assert.equal(git('rev-parse', 'HEAD'), head);
  assert.deepEqual(readFileSync(path.join(root, '.git', 'index')), before);
  chmodSync(hook, 0o600);
  write(file, 'changed since preview\n');
  await assert.rejects(call('commit', input), /The checkout changed/);
  await call('commit', {...input, revision: (await call('commitPreview')).revision});
  assert.deepEqual(git('diff-tree', '--no-commit-id', '--name-only', '-r', '-z', 'HEAD').split('\0').filter(Boolean), [file]);
  assert.equal(git('show', ':a.txt'), 'staged');
  assert.equal(readFileSync(path.join(root, 'a.txt'), 'utf8'), 'working\n');
  assert.equal(git('status', '--porcelain', '--', file), '');
  assert.equal(git('status', '--porcelain', '--', 'similar file.txt'), '?? "similar file.txt"');
});

test('what the repository\'s own hook stages (a formatter, generated code) goes into the commit, as it would from a terminal', async () => {
  const {root} = repo();
  const git = (...args) => execFileSync('git', args, {cwd: root, env: {...process.env, ...IDENTITY}, encoding: 'utf8'}).trim();
  git('config', 'user.name', IDENTITY.GIT_AUTHOR_NAME);
  git('config', 'user.email', IDENTITY.GIT_AUTHOR_EMAIL);
  writeFileSync(path.join(root, 'app.ts'), 'export const a = 1;\n');
  const hook = path.join(root, '.git', 'hooks', 'pre-commit');
  writeFileSync(hook, '#!/bin/sh\necho "// generated" > generated.ts\ngit add -- generated.ts\n', {mode: 0o700});
  const {call} = await namespace(chat('chat-hook', root));
  await call('commit', {message: 'Add app', scope: {paths: ['app.ts']}, revision: (await call('commitPreview')).revision});
  assert.deepEqual(git('diff-tree', '--no-commit-id', '--name-only', '-r', '-z', 'HEAD').split('\0').filter(Boolean).sort(), ['app.ts', 'generated.ts']);
  assert.equal(git('status', '--porcelain'), '', 'generated file and selected file are clean');
});

test('in the app, where the runtime is the native daemon that refuses arguments, a commit from the Code card lands (QA 792)', async t => {
  const {root} = repo();
  const git = (...args) => execFileSync('git', args, {cwd: root, env: {...process.env, ...IDENTITY}, encoding: 'utf8'}).trim();
  git('config', 'user.name', IDENTITY.GIT_AUTHOR_NAME);
  git('config', 'user.email', IDENTITY.GIT_AUTHOR_EMAIL);
  // AuxNativeDaemonMain refuses any argument; /usr/bin/false stands in for it.
  const execPath = process.execPath;
  Object.defineProperty(process, 'execPath', {value: '/usr/bin/false', configurable: true, writable: true});
  t.after(() => { process.execPath = execPath; });
  const {call} = await namespace(chat('chat-native', root));
  writeFileSync(path.join(root, 'app.ts'), 'export const a = 1;\n');
  await call('commit', {message: 'Add app', scope: {paths: ['app.ts']}, revision: (await call('commitPreview')).revision});
  assert.equal(git('log', '-1', '--format=%s'), 'Add app');
});

test('the ref check refuses a commit whose branch moved from the reviewed revision, in plain sh', async () => {
  const {checkCommitBase} = await import('./namespaces/code-git-actions.mjs');
  const [from, other, next, zero] = ['a'.repeat(40), 'b'.repeat(40), 'c'.repeat(40), '0'.repeat(40)];
  const script = checkCommitBase(from, 'refs/heads/main');
  const check = lines => spawnSync('/bin/sh', ['-c', script], {input: lines.join('\n') + '\n', encoding: 'utf8'});
  assert.equal(check([`${from} ${next} HEAD`, `${from} ${next} refs/heads/main`]).status, 0, 'the reviewed revision moves on');
  assert.equal(check([`${zero} ${next} refs/heads/main`]).status, 0, 'a branch with no commit yet starts at the reviewed revision');
  assert.equal(check([`${other} ${next} refs/heads/feature`, `${other} ${zero} refs/heads/main`]).status, 0, 'other refs and deletions are not this commit');
  const moved = check([`${other} ${next} refs/heads/main`]);
  assert.deepEqual([moved.status, moved.stderr], [1, 'The branch changed. Review the files and try again.\n']);
  assert.equal(check([`${other} ${next} HEAD`]).status, 1, 'a detached HEAD is checked too');
});

test('an answer the model wrote that is not the JSON asked for is its failure, said plainly, not a 500', async () => {
  const {root} = repo();
  const {call} = await namespace(chat('chat-unreadable', root), {quickCompletion: async () => 'I wrote response.json for you.'});
  writeFileSync(path.join(root, 'b.txt'), 'b\n');
  const {revision} = await call('commitPreview');
  await assert.rejects(call('suggestCommit', {revision, scope: {all: true}}), {code: 'BAD_GATEWAY', message: 'The model’s answer couldn’t be read.'});
});

test('Open in… opens the folder, or a file at a line, through the editor’s own tool; edits notify both chats sharing its recursive watch', {timeout: 30_000}, async t => {
  const {root} = repo();
  const bin = mkdtempSync(path.join(tmpdir(), 'aux-editor-')), record = path.join(bin, 'args');
  writeFileSync(path.join(bin, 'code'), `#!/bin/sh\nprintf '%s\\n' "$@" > '${record}'\n`);
  chmodSync(path.join(bin, 'code'), 0o755);
  const {call, emitted} = await namespace(chat('chat-o', root), {chats: [chat('chat-p', root)], loginPath: async () => `${bin}:${process.env.PATH}`});
  assert.ok((await call('openTargets')).targets.some(target => target.id === 'vscode'));
  assert.deepEqual(await call('openIn', {target: 'vscode', path: 'a.txt', line: 3}), {opened: true});
  assert.deepEqual(readFileSync(record, 'utf8').trim().split('\n'), [root, '--goto', `${path.join(root, 'a.txt')}:3`]);
  await assert.rejects(call('openIn', {target: 'vscode', path: '../elsewhere'}), /isn’t in this chat’s folder/);
  // FSEvents batches recursive directory streams across the volume, including events from fixture creation.
  // Observe real edits of this one file with kqueue on macOS. Other hosts use the actual recursive subscription.
  const watch = fs.watch, file = path.join(root, 'a.txt');
  let watcher;
  const subscription = t.mock.method(fs, 'watch', (folder, options) => {
    assert.equal(folder, root);
    assert.deepEqual(options, {recursive: true, persistent: false});
    watcher = process.platform === 'darwin' ? watch(file) : watch(folder, options).ref();
    return watcher;
  });
  syncBuiltinESMExports();
  t.after(() => { watcher?.close(); subscription.mock.restore(); syncBuiltinESMExports(); });
  for (const sessionId of ['chat-o', 'chat-p']) assert.equal((await call('status', {sessionId})).watching, true);
  assert.equal(subscription.mock.callCount(), 1, 'both chats share the recursive watch');
  const save = async contents => {
    const delivered = new Promise(resolve => {
      const changed = (_, name) => {
        if (name !== 'a.txt') return;
        watcher.off('change', changed);
        resolve();
      };
      watcher.on('change', changed);
    });
    await fs.promises.writeFile(file, contents);
    await delivered;
  };
  const notifications = () => emitted.filter(([name]) => name === 'code:changed').map(([, data]) => data);
  t.mock.timers.enable({apis: ['setTimeout']});
  await save('first edit\n');
  await save('second edit\n');
  assert.deepEqual(notifications(), []);
  t.mock.timers.tick(400);
  assert.deepEqual(notifications(), [{accountId: 1, sessionId: 'chat-o'}, {accountId: 1, sessionId: 'chat-p'}]);
});

test('editor arguments, pull request checks, receipts and undo inversions', async () => {
  const target = style => ({style});
  assert.deepEqual(editorArgs(target('goto'), '/r', '/r/a.js', 4, 2), ['/r', '--goto', '/r/a.js:4:2']);
  assert.deepEqual(editorArgs(target('direct-path'), '/r', '/r/a.js', 4), ['/r', '/r/a.js:4']);
  assert.deepEqual(editorArgs(target('line-column'), '/r', '/r/a.js', 4, 2), ['--line', '4', '--column', '1', '/r/a.js'], 'JetBrains columns count from 0');
  assert.deepEqual(editorArgs(target('xed'), '/r', '/r/a.js', 4), ['-l', '4', '/r/a.js']);
  assert.deepEqual(editorArgs(target('goto'), '/r'), ['/r']);
  const checks = [{__typename: 'CheckRun', name: 'ci', status: 'COMPLETED', conclusion: 'SUCCESS'}, {__typename: 'StatusContext', context: 'deploy', state: 'PENDING'}].map(checkOf);
  assert.deepEqual(checks.map(check => check.status), ['success', 'pending']);
  assert.deepEqual([checksState(checks), checksState([checkOf({status: 'COMPLETED', conclusion: 'TIMED_OUT'})]), checksState([])], ['pending', 'failing', null]);
  const once = commandReceipts();
  let runs = 0;
  const [first, again] = await Promise.all([once('x', async () => ++runs), once('x', async () => ++runs)]);
  assert.deepEqual([first, again, runs], [1, 1, 1], 'the same command id runs once');
  await once(undefined, async () => ++runs);
  await once(undefined, async () => ++runs);
  assert.equal(runs, 3, 'without one, every call runs');
  assert.deepEqual(invertChanges([{path: 'a', status: 'added'}, {path: 'b', status: 'deleted'}, {path: 'n', from: 'o', status: 'renamed'}]),
    [{path: 'a', status: 'deleted'}, {path: 'b', status: 'added'}, {path: 'o', from: 'n', status: 'renamed'}]);
  assert.deepEqual([sanitizeCommitSubject('Fix it.\nmore'), jsonReply('x {"a": 1} y')], ['Fix it', {a: 1}]);
});

test('a watched pull request wakes the chat for news, and comments alone never stop the watch', () => {
  const at = Date.parse('2026-11-08T12:00:00Z'), iso = time => new Date(time).toISOString();
  let watch = {startedAt: iso(at), headSha: 'a', failedChecks: [], passed: false, passedChecks: [], owedChecks: [], remarksThrough: iso(at), remarkIds: [], conflicting: false,
    checksAwaitedSince: null};
  const detail = (checks, extra = {}) => ({capabilities: {checksAlwaysReport: false}, headSha: 'a', checks, mergeability: 'mergeable', viewer: 'me', ...extra});
  const failing = evaluatePullRequestWatch(watch, detail([{name: 'ci', status: 'failure', url: 'https://ci'}]), [], at);
  assert.deepEqual(failing.changes.map(change => change.kind), ['checks-failed']);
  assert.match(pullRequestWatchMessage({number: 7, url: 'https://pr/7', baseBranch: 'main', headSha: 'abcdef1234', report: failing}), /Checks failed on abcdef1:\n {2}- ci https:\/\/ci/);
  watch = failing.next;
  assert.deepEqual(evaluatePullRequestWatch(watch, detail([{name: 'ci', status: 'failure'}]), [], at).changes, [], 'a failure is told once');
  assert.deepEqual(evaluatePullRequestWatch(watch, detail([{name: 'ci', status: 'failure'}], {mergeability: 'conflicting'}), [], at).changes.map(change => change.kind), ['conflicting']);
  const own = [{id: 'm', author: {login: 'Me'}, body: 'note to self', createdAt: iso(at + 1000)}];
  assert.deepEqual(evaluatePullRequestWatch(watch, detail([]), own, at).changes, [], 'the user’s own comments don’t wake it');
  let report;
  for (let wake = 1; wake <= 20; wake++) {
    report = evaluatePullRequestWatch(watch, detail([]), [{id: `c${wake}`, author: {login: 'bot'}, body: 'ping', createdAt: iso(at + wake * 1000)}], at);
    watch = report.next;
  }
  assert.deepEqual(report.changes.map(change => change.kind), ['remarks'], 'the twentieth comment-only update in a row still wakes the chat');
  assert.match(pullRequestWatchMessage({number: 7, url: 'https://pr/7', baseBranch: 'main', headSha: 'a', report}), /Aux keeps watching this pull request/);
});

test('a failed job’s log is cut to its failing part; issue links name the pull request’s issues', () => {
  assert.deepEqual(actionsJob('https://github.com/o/r/actions/runs/11/job/22'), {run: '11', job: '22'});
  assert.deepEqual(actionsJob('https://github.com/o/r/actions/runs/11'), {run: '11', job: null});
  assert.equal(actionsJob('https://ci.example/build/1'), null);
  const lines = ['build\tSet up job\t2026-11-19T10:00:00.0000000Z Runner 2.3', ...Array.from({length: 300}, (_, at) => `build\tRun tests\t2026-11-19T10:00:01.0000000Z \x1b[31mline ${at}\x1b[0m`),
    'build\tRun tests\t2026-11-19T10:00:02.0000000Z ##[error]Process completed with exit code 1.', 'build\tPost checkout\t2026-11-19T10:00:03.0000000Z Cleaning up'];
  const part = failingPart(lines.join('\n'), {lines: 10});
  assert.equal(part.truncated, true);
  assert.deepEqual(part.log.split('\n'), ['line 293', 'line 294', 'line 295', 'line 296', 'line 297', 'line 298', 'line 299', '##[error]Process completed with exit code 1.', '== Post checkout ==', 'Cleaning up']);
  assert.equal(failingPart(lines.slice(0, 3).join('\n')).log, '== Set up job ==\nRunner 2.3\n== Run tests ==\nline 0\nline 1', 'a short log is kept whole, with its steps');
  const issues = [{repo: 'o/r', number: 3}, {repo: 'o/r', number: 12}, {repo: 'x/lib', number: 4}];
  assert.deepEqual(issueReferences('Fixes #12 already', issues, {repo: 'O/R', closes: true}), ['Fixes #3', 'Fixes x/lib#4']);
  assert.deepEqual(issueReferences('see #123', issues.slice(0, 1), {repo: 'o/r', closes: false}), ['Refs #3'], 'into a branch that isn’t the default, nothing closes');
  assert.equal(withReferences('## Summary', ['Fixes #3']), '## Summary\n\nFixes #3');
});

test('a branch\'s base and GitHub target come from one read of its settings and remotes, as git config --get reads them', async () => {
  const {githubBranch, githubBranchFrom, repositoryFacts} = await import('./namespaces/code-github.mjs');
  const {git: gitRun} = await import('./namespaces/code-git.mjs');
  const {root, git} = repo();
  git('checkout', '-q', '-b', 'Fix/Case');
  git('remote', 'add', 'origin', 'git@github.com:me/fork.git');
  git('remote', 'add', 'upstream', 'https://github.com/team/project.git');
  const target = async () => {
    const facts = await repositoryFacts(root, gitRun), base = await baseOf(root, facts.branch, facts.settings);
    const shared = githubBranchFrom(facts, facts.branch, base);
    assert.deepEqual(shared, await githubBranch(root, facts.branch, await baseOf(root, facts.branch), gitRun), 'the same as each read on its own');
    return shared && {headName: shared.headName, head: shared.head.owner, base: shared.base.owner, baseRef: shared.baseRef};
  };
  assert.deepEqual(await target(), {headName: 'origin', head: 'me', base: 'team', baseRef: 'main'}, 'upstream is the base; origin the head');
  // remote.pushDefault "." means none: the branch's upstream remote is next. A key set twice counts its last value.
  git('config', 'remote.pushDefault', '.');
  git('config', 'branch.Fix/Case.remote', 'origin');
  git('config', '--add', 'branch.Fix/Case.remote', 'upstream');
  assert.equal((await target()).headName, 'upstream');
  // The section and key without case, the branch exactly.
  git('config', 'BRANCH.Fix/Case.PUSHREMOTE', 'origin');
  git('config', 'branch.fix/case.pushRemote', 'upstream');
  git('config', 'branch.Fix/Case.auxBase', 'release');
  assert.deepEqual(await target(), {headName: 'origin', head: 'me', base: 'team', baseRef: 'release'});
  // gh's own mark of which remote is the base.
  git('config', 'remote.origin.gh-resolved', 'base');
  assert.equal((await target()).base, 'me');
});

test('PR lookup queries every matching page and verifies the full fork repository', async () => {
  const remotes = 'origin git@github.com:alex/project.git (fetch)\norigin git@github.com-work:alex/project.git (push)\nupstream https://github.com/team/upstream.git (fetch)\n';
  const target = resolveGitHubBranch({remotes, configured: '', branch: 'fix/foo', base: 'main'});
  assert.deepEqual(target, {head: {host: 'github.com', owner: 'alex', name: 'project'}, base: {host: 'github.com', owner: 'team', name: 'upstream'},
    headName: 'origin', headRef: 'fix/foo', baseRef: 'main'});
  const pr = (number, fullName, state = 'open') => ({
    number, state, head: {ref: 'fix/foo', repo: {full_name: fullName}}, base: {ref: 'main', repo: {full_name: 'team/upstream'}},
  });
  const run = async (tool, args) => {
    assert.equal(tool, 'gh');
    assert.ok(args.includes('repos/team/upstream/pulls'));
    assert.ok(args.includes('head=alex:fix/foo'));
    assert.ok(args.includes('--paginate'));
    return {code: 0, stdout: JSON.stringify([[pr(101, 'another/project'), pr(100, 'alex/project', 'closed')], [pr(7, 'alex/project')]])};
  };
  assert.equal((await findGitHubPullRequest('/project', target, run)).number, 7);
});

test('CORE-2: one GraphQL query answers every branch of a repository, each with its own fork and base', async () => {
  const base = {host: 'github.com', owner: 'team', name: 'upstream'}, mine = {host: 'github.com', owner: 'alex', name: 'project'};
  const node = (number, state, head, baseRef = 'main', extra = {}) => ({number, state, isDraft: false, url: `https://github.com/team/upstream/pull/${number}`,
    baseRefName: baseRef, headRefName: extra.headRefName ?? 'fix/foo', headRepository: {nameWithOwner: head}, commits: {nodes: [{commit: {statusCheckRollup: {contexts: {nodes: [
      {__typename: 'CheckRun', name: 'ci', status: 'COMPLETED', conclusion: 'SUCCESS', detailsUrl: 'https://ci'}]}}}}]}});
  const calls = [];
  const run = async (tool, args) => {
    calls.push(args);
    const variables = Object.fromEntries(args.flatMap((arg, at) => args[at - 1] === '-f' ? [arg.split(/=(.*)/s).slice(0, 2)] : []));
    assert.deepEqual([tool, args[0], args[1], variables.owner, variables.name, variables.h0, variables.h1], ['gh', 'api', 'graphql', 'team', 'upstream', 'fix/foo', 'docs']);
    return {code: 0, stdout: JSON.stringify({data: {repository: {
      h0: {nodes: [node(101, 'OPEN', 'another/project'), node(100, 'CLOSED', 'Alex/Project'), node(99, 'MERGED', 'alex/project', 'release')]},
      h1: {nodes: []}}}})};
  };
  const target = (headRef, baseRef) => ({head: mine, base, headName: 'origin', headRef, baseRef});
  const [foo, onRelease, docs] = await findGitHubPullRequests('/project', base, [target('fix/foo', 'main'), target('fix/foo', 'release'), target('docs', 'main')], run, {});
  assert.equal(calls.length, 1, 'one query for the repository');
  assert.deepEqual([foo.number, foo.state, onRelease.number, docs], [100, 'CLOSED', 99, null], 'a fork’s branch of the same name is not ours; the base branch is preferred');
  assert.deepEqual(foo.statusCheckRollup.map(checkOf), [{name: 'ci', url: 'https://ci', status: 'success'}]);
  await assert.rejects(findGitHubPullRequests('/project', base, [target('fix/foo')], async () => ({code: 1, stdout: '', stderr: 'HTTP 502'}), {}), /HTTP 502/);
  // A reply with errors: what came back is used, and only the name it failed for is an Error.
  const partial = await findGitHubPullRequests('/project', base, [target('fix/foo', 'main'), target('docs', 'main')], async () => ({code: 1, stderr: 'GraphQL: timeout (h1)',
    stdout: JSON.stringify({data: {repository: {h0: {nodes: [node(100, 'OPEN', 'alex/project')]}, h1: null}}, errors: [{message: 'timeout'}]})}), {});
  assert.equal(partial[0].number, 100);
  assert.ok(partial[1] instanceof Error && /timeout/.test(partial[1].message));
  assert.deepEqual([tokenRefused(new Error('HTTP 401: Bad credentials (https://api.github.com/graphql)')), tokenRefused(new Error('HTTP 502'))], [true, false]);
});

test('CORE-2: a branch name 25 other forks share is read on to the next page, so its own pull request is found', async () => {
  const base = {host: 'github.com', owner: 'team', name: 'upstream'}, mine = {host: 'github.com', owner: 'alex', name: 'project'};
  const pr = (number, head) => ({number, state: 'OPEN', isDraft: false, url: `u${number}`, baseRefName: 'main', headRefName: 'patch-1', headRepository: {nameWithOwner: head}, commits: {nodes: []}});
  const others = Array.from({length: 25}, (_, at) => pr(200 - at, `fork${at}/project`)), asked = [];
  const run = async (_tool, args) => {
    const after = args.find(arg => arg.startsWith('a0='))?.slice(3);
    asked.push(after ?? null);
    const nodes = after ? [...others.slice(20), pr(9, 'alex/project')] : others.slice(0, 20);
    return {code: 0, stdout: JSON.stringify({data: {repository: {h0: {nodes, pageInfo: {hasNextPage: !after, endCursor: after ? null : 'page-2'}}}}})};
  };
  const [found] = await findGitHubPullRequests('/project', base, [{head: mine, base, headName: 'origin', headRef: 'patch-1', baseRef: 'main'}], run, {});
  assert.deepEqual([found?.number, asked], [9, [null, 'page-2']]);
});

test('CORE-2: the Library leaves a merged branch alone; a Code card showing it reads it again', {timeout: 30_000}, async t => {
  const {root, git} = repo();
  git('remote', 'add', 'origin', 'git@github.com:o/r.git');
  git('checkout', '-q', '-b', 'feature');
  const bin = mkdtempSync(path.join(tmpdir(), 'aux-gh-library-')), log = path.join(bin, 'log');
  const merged = {data: {repository: {h0: {nodes: [{number: 7, state: 'MERGED', isDraft: false, url: 'https://github.com/o/r/pull/7', baseRefName: 'main', headRefName: 'feature',
    headRepository: {nameWithOwner: 'o/r'}, commits: {nodes: []}}]}}}};
  writeFileSync(path.join(bin, 'gh'), `#!/bin/sh
echo "$1 $2" >> ${log}
case "$1 $2" in
  "--version "*) echo gh;;
  "api graphql") echo '${JSON.stringify(merged)}';;
  *) exit 1;;
esac
`);
  chmodSync(path.join(bin, 'gh'), 0o755);
  const session = chat('chat-library', root), {call} = await namespace(session, {loginPath: async () => `${bin}:${process.env.PATH}`});
  const reads = () => (existsSync(log) ? readFileSync(log, 'utf8') : '').split('\n').filter(line => line === 'api graphql').length;
  const libraryRow = () => globalThis.__auxCode.prFor(root, 'feature', 1, session);
  await until(() => libraryRow()?.state === 'merged', 'the Library reads the pull request');
  assert.equal(reads(), 1);
  const realNow = Date.now;
  t.after(() => { Date.now = realNow; });
  Date.now = () => realNow() + 5 * 3600_000;
  for (let poll = 0; poll < 5; poll++) libraryRow();
  await new Promise(resolve => setTimeout(resolve, 200));
  assert.equal(reads(), 1, 'a merged branch is not read again for the Library within six hours');
  assert.equal((await call('status')).pr.state, 'merged');
  await until(() => reads() === 2, 'the Code card reads it again');
  // That read settles on its own time and is stamped with whatever the clock says then, so each look comes
  // more than six hours after the one before: whichever clock stamped it, the next look finds it due.
  let later = 5 * 3600_000;
  await until(() => {
    later += 7 * 3600_000;
    Date.now = () => realNow() + later;
    libraryRow();
    return reads() >= 3;
  }, 'after six hours the Library reads it again: a new pull request may have been opened from it');
});

test('a Project uses its named GitHub CLI identity without switching the global account', async () => {
  const scopes = new Map(), seen = [];
  const service = createGitHub({
    services: {settings: account => ({get: () => scopes.get(account), set: (_key, update) => scopes.set(account, update(scopes.get(account))), setAsync: async (_key, update) => scopes.set(account, update(scopes.get(account)))})},
    run: async (tool, args, {env}) => {
      seen.push([tool, ...args]);
      if (args[1] === 'token') {
        assert.equal(env.GH_TOKEN, '', 'the shell token must not override the saved login');
        return {code: 0, stdout: 'synthetic-fixture'};
      }
      assert.equal(env.GH_TOKEN, 'synthetic-fixture');
      return {code: 0, stdout: 'work-account'};
    },
    refuse: (_code, message) => new Error(message),
  });
  const work = {projectId: 'work'}, personal = {projectId: 'personal'};
  await service.setAccount(1, work, '/work', 'work-account');
  assert.equal(service.accountOf(1, work), 'work-account');
  assert.equal(service.accountOf(1, personal), null);
  assert.equal(service.accountOf(2, work), null);
  assert.deepEqual(seen[0], ['gh', 'auth', 'token', '--hostname', 'github.com', '--user', 'work-account']);
  assert.equal(seen.some(args => args.includes('switch')), false);
  // CORE-2: the verified token is kept for the login; choosing the account verifies it again.
  const verified = seen.length;
  assert.equal((await service.environment('/work', 'work-account')).GH_TOKEN, 'synthetic-fixture');
  await service.environment('/elsewhere', 'work-account');
  assert.equal(seen.length, verified, 'a poll asks gh for nothing');
  await service.setAccount(1, work, '/work', 'work-account');
  assert.equal(seen.length, verified + 2);
});

test('a token GitHub refuses on any gh command is read and verified again on the next call', async t => {
  const bin = mkdtempSync(path.join(tmpdir(), 'aux-gh-401-')), log = path.join(bin, 'log');
  writeFileSync(path.join(bin, 'gh'), `#!/bin/sh\necho "$1 $2" >> ${log}\ncase "$1 $2" in\n  "auth token") echo synthetic-fixture;;\n  "api --hostname") echo me;;\n`
    + `  "pr list") echo 'HTTP 401: Bad credentials (https://api.github.com/graphql)' >&2; exit 1;;\n  "pr view") echo 'no pull requests found' >&2; exit 1;;\n  *) exit 1;;\nesac\n`);
  chmodSync(path.join(bin, 'gh'), 0o755);
  setLoginPath(async () => `${bin}:${process.env.PATH}`);
  t.after(() => setLoginPath(null));
  const github = createGitHub({services: {}, run, refuse: (_code, message) => new Error(message)});
  const asked = () => readFileSync(log, 'utf8').trim().split('\n').length;
  const env = await github.environment(bin, 'me');
  await github.environment(bin, 'me');
  assert.equal(asked(), 2, 'kept: one token read and one check');
  await run('gh', ['pr', 'view'], {cwd: bin, env});
  await github.environment(bin, 'me');
  assert.equal(asked(), 3, 'another failure keeps it');
  await run('gh', ['pr', 'list'], {cwd: bin, env});
  await github.environment(bin, 'me');
  assert.equal(asked(), 6, 'refused: read and verified again');
});

test('a GitHub task checks out the verified fork head without changing the Project checkout or running its setup', {timeout: 30_000}, async () => {
  const {root, git} = repo(), start = git('rev-parse', 'HEAD').trim();
  const bare = path.join(root, '.git', 'fixture-remote');
  git('init', '-q', '--bare', bare);
  git('checkout', '-qb', 'contributor/review');
  writeFileSync(path.join(root, 'a.txt'), 'fork change');
  writeFileSync(path.join(root, 'aux.json'), JSON.stringify({
    scripts: [{name: 'Setup', command: 'touch .setup-ran', runOnWorktreeCreate: true}],
  }));
  git('add', '-A');
  git('commit', '-qm', 'Fork-only commit');
  const revision = git('rev-parse', 'HEAD').trim();
  git('push', '-q', bare, 'HEAD:refs/pull/11/head', 'HEAD:refs/heads/contributor/review');
  git('checkout', '-q', 'main');
  git('remote', 'add', 'origin', 'https://github.com/team/project.git');
  git('config', `url.file://${bare}.insteadOf`, 'https://github.com/team/project.git');
  const hook = path.join(root, '.git', 'hooks', 'post-checkout');
  writeFileSync(hook, '#!/bin/sh\ntouch .checkout-ran\n');
  chmodSync(hook, 0o755);
  const bin = mkdtempSync(path.join(tmpdir(), 'aux-gh-task-')), gh = path.join(bin, 'gh'), reply = path.join(bin, 'pr');
  const pr = {number: 11, head: {ref: 'contributor/review', sha: revision, repo: {html_url: 'https://github.com/fork/project'}},
    base: {ref: 'main', repo: {full_name: 'team/project'}}};
  writeFileSync(reply, JSON.stringify(pr));
  writeFileSync(gh, `#!/bin/sh\n[ "$4" = repos/team/project/pulls/11 ] || exit 1\ncat "${reply}"\n`);
  chmodSync(gh, 0o755);
  const session = chat('github-task', root, {projectId: 'test', toolState: {bash: {cwd: root}}});
  const forkOnly = chat('github-task-fork', root, {projectId: 'fork'});
  const {call} = await namespace(session, {chats: [forkOnly], loginPath: async () => `${bin}:${process.env.PATH}`});
  const source = 'https://github.com/team/project/pull/11/files#diff-abcdR20';
  assert.deepEqual(await globalThis.__auxCode.projectsForGitHubTask(source, [{id: 'test', workspacePath: root}]), ['test']);
  const originalFetch = path.join(root, '.git', 'FETCH_HEAD');
  writeFileSync(originalFetch, 'unrelated fetch data');
  writeFileSync(reply, JSON.stringify({...pr, head: {...pr.head, sha: start}}));
  await assert.rejects(globalThis.__auxCode.prepareGitHubTask(1, session.id, source), /changed while Aux fetched/);
  assert.equal(session.cwd, root);
  assert.equal(readFileSync(originalFetch, 'utf8'), 'unrelated fetch data');
  assert.equal(git('for-each-ref', 'refs/aux/github-task/'), '');
  writeFileSync(reply, JSON.stringify(pr));
  await globalThis.__auxCode.prepareGitHubTask(1, session.id, source);
  assert.notEqual(session.cwd, root);
  assert.equal(session.toolState.bash.cwd, session.cwd);
  assert.equal(execFileSync('git', ['rev-parse', 'HEAD'], {cwd: session.cwd}).toString().trim(), revision);
  assert.equal(readFileSync(path.join(session.cwd, 'a.txt'), 'utf8'), 'fork change');
  assert.equal(git('rev-parse', 'HEAD').trim(), start);
  assert.equal(readFileSync(path.join(root, 'a.txt'), 'utf8'), 'one\n');
  assert.equal(readFileSync(originalFetch, 'utf8'), 'unrelated fetch data');
  assert.equal(existsSync(path.join(session.cwd, '.checkout-ran')), false);
  assert.equal(existsSync(path.join(session.cwd, '.setup-ran')), false);
  assert.equal((await call('status')).setup.stages.find(stage => stage.id === 'setup-script').status, 'skipped');
  const checkout = session.cwd;
  await globalThis.__auxCode.prepareGitHubTask(1, session.id, source);
  assert.equal(session.cwd, checkout, 'a repeated send uses the same checkout');

  git('remote', 'set-url', 'origin', 'https://github.com/fork/project.git');
  git('config', `url.file://${bare}.insteadOf`, 'https://github.com/fork/project.git');
  await globalThis.__auxCode.prepareGitHubTask(1, forkOnly.id, source);
  assert.equal(execFileSync('git', ['rev-parse', 'HEAD'], {cwd: forkOnly.cwd}).toString().trim(), revision);
  assert.equal(git('for-each-ref', 'refs/remotes/origin/contributor/review'), '', 'the read does not advance tracking refs');
});

test('the agent merges only the head it last read, asking every time; a linked issue is named by the pull request', async () => {
  const {root, git} = repo();
  git('remote', 'add', 'origin', 'git@github.com:o/r.git');
  git('checkout', '-q', '-b', 'feature');
  const bin = mkdtempSync(path.join(tmpdir(), 'aux-gh-')), head = path.join(bin, 'head'), log = path.join(bin, 'log');
  writeFileSync(head, 'a'.repeat(40));
  writeFileSync(path.join(bin, 'gh'), `#!/bin/sh\necho "$@" >> ${log}\ncase "$1 $2" in\n  "--version "*) echo gh;;\n`
    + `  "api --method") echo '[[{"number":7,"state":"open","head":{"ref":"feature","repo":{"full_name":"o/r"}},"base":{"ref":"main","repo":{"full_name":"o/r"}}}]]';;\n`
    + `  "pr view") printf '{"number":7,"title":"Fix","url":"https://github.com/o/r/pull/7","state":"OPEN","headRefName":"feature","baseRefName":"main","headRefOid":"%s","statusCheckRollup":[{"name":"ci","status":"COMPLETED","conclusion":"FAILURE","detailsUrl":"https://github.com/o/r/actions/runs/5/job/6"}],"comments":[],"reviews":[]}' "$(cat ${head})";;\n`
    // Review threads come a page at a time, and a thread's comments too: every page is read.
    + `  "api graphql") case "$*" in\n`
    + `    *id=T2*) echo '{"data":{"node":{"comments":{"pageInfo":{"hasNextPage":false},"nodes":[{"author":{"login":"dev"},"body":"Fixed it"}]}}}}';;\n`
    + `    *after=c1*) echo '{"data":{"repository":{"pullRequest":{"reviewThreads":{"pageInfo":{"hasNextPage":false},"nodes":[{"id":"T2","isResolved":false,"path":"a.txt","line":3,"comments":{"totalCount":2,"pageInfo":{"hasNextPage":true,"endCursor":"k1"},"nodes":[{"author":{"login":"rev"},"body":"Late note"}]}}]}}}}}';;\n`
    + `    *) echo '{"data":{"repository":{"pullRequest":{"reviewThreads":{"pageInfo":{"hasNextPage":true,"endCursor":"c1"},"nodes":[{"isResolved":true,"comments":{"nodes":[]}}]}}}}}';;\n  esac;;\n`
    + `  "repo view") echo '{"squashMergeAllowed":true,"mergeCommitAllowed":false,"rebaseMergeAllowed":false}';;\n`
    + `  "issue view") echo '{"number":3,"title":"Bug","url":"https://github.com/o/r/issues/3"}';;\n  "pr list") echo '[]';;\n`
    + `  "pr create") echo https://github.com/o/r/pull/8;;\n  "pr merge"|"run rerun") ;;\n  *) exit 1;;\nesac\n`);
  chmodSync(path.join(bin, 'gh'), 0o755);
  const session = chat('chat-m', root), {call} = await namespace(session, {loginPath: async () => `${bin}:${process.env.PATH}`});
  await call('status');
  const {pullRequest, issue} = globalThis.__auxCode.agent, asked = [];
  const ask = async reason => void asked.push(reason);
  await assert.rejects(pullRequest(1, 'chat-m', {action: 'merge'}, ask), /Read pull request #7 first/);
  assert.match((await pullRequest(1, 'chat-m', {action: 'read'}, ask)).text,
    /Head a{40}\.[^]*- ci: failed[^]*Open review threads: 1 \(1 resolved left out\)\.\n- a\.txt:3, rev: "Late note"\n {2}- dev: "Fixed it"$/);
  writeFileSync(head, 'b'.repeat(40));
  await assert.rejects(pullRequest(1, 'chat-m', {action: 'merge'}, ask), /now bbbbbbb, not aaaaaaa, the one you last read/);
  await pullRequest(1, 'chat-m', {action: 'read'}, ask);
  await assert.rejects(pullRequest(1, 'chat-m', {action: 'merge'}, async () => { throw new Error('Permission denied: the user did not allow pull_request.'); }), /did not allow/);
  assert.doesNotMatch(readFileSync(log, 'utf8'), /pr merge/, 'nothing merges without the user’s yes');
  await pullRequest(1, 'chat-m', {action: 'merge'}, ask);
  assert.match(readFileSync(log, 'utf8'), new RegExp(`pr merge 7 --squash --match-head-commit ${'b'.repeat(40)}`));
  await pullRequest(1, 'chat-m', {action: 'rerun'}, ask);
  assert.match(readFileSync(log, 'utf8'), /run rerun 5 --failed/);
  // A fix on its way: committed and pushed (to a local stand-in for origin), with the agent's own message.
  const bare = mkdtempSync(path.join(tmpdir(), 'aux-origin-'));
  execFileSync('git', ['init', '-q', '--bare', bare]);
  git('remote', 'set-url', '--push', 'origin', bare);
  git('config', 'user.name', IDENTITY.GIT_AUTHOR_NAME);
  git('config', 'user.email', IDENTITY.GIT_AUTHOR_EMAIL);
  writeFileSync(path.join(root, 'a.txt'), 'fixed\n');
  writeFileSync(path.join(root, 'unrelated.txt'), 'staged\n');
  git('add', 'unrelated.txt');
  await assert.rejects(pullRequest(1, 'chat-m', {action: 'push', paths: ['a.txt']}, ask), /give their commit `message`/);
  await assert.rejects(pullRequest(1, 'chat-m', {action: 'push', message: 'Fix the value'}, ask), /Choose files to commit/);
  assert.match((await pullRequest(1, 'chat-m', {action: 'push', message: 'Fix the value', paths: ['a.txt']}, ask)).text, /^Committed [0-9a-f]{7} and pushed feature\.$/);
  assert.equal(execFileSync('git', ['log', '-1', '--format=%s', 'feature'], {cwd: bare}).toString().trim(), 'Fix the value');
  assert.equal(git('diff', '--cached', '--name-only').trim(), 'unrelated.txt');
  assert.equal(git('show', '--format=', '--name-only', 'HEAD').trim(), 'a.txt');
  assert.equal(asked.length, 3, 'each outward step asks');
  assert.equal(asked[2], 'Commit 1 changed file and push feature:\nFix the value\n\n- "a.txt"');
  assert.match(asked[0], /^Merge pull request #7 into main \(squash\): Fix\nHead: bbbbbbb\nChecks: 1 failed \(ci\)/);
  session.permissionMode = 'read-only';
  await assert.rejects(pullRequest(1, 'chat-m', {action: 'rerun'}, ask), /Read only/);
  await issue(1, 'chat-m', {action: 'link', number: 3}, ask);
  assert.deepEqual((await call('status')).issues, [{number: 3, title: 'Bug', url: 'https://github.com/o/r/issues/3'}]);
  await call('pullRequest', {title: 'Fix', body: '## Summary'});
  assert.match(readFileSync(log, 'utf8'), /pr create --base main --title Fix --body ## Summary\n\nFixes #3|pr create --base main --head feature --title Fix --body ## Summary\n\nFixes #3/);
  assert.deepEqual((await call('linkIssue', {number: 3, link: false})).issues, []);
});

test('terminal input keeps one ordered acknowledgement across RPC, socket retries, and PTY replacement', async () => {
  const sent = [];
  let fail = true;
  let generation = 100;
  const ptySidecar = {
    openPty: async () => ({started: true, terminal: ++generation, inputAck: true}),
    attach: async ({terminal}) => ({terminal, inputAck: true}),
    closePty: async () => {},
    onEvent: () => () => {},
    async writePty(key, data, packet, terminal) {
      assert.equal(terminal, generation);
      if (packet) assert.equal(packet.terminal, generation);
      if (fail) { fail = false; throw new Error('not written'); }
      await Promise.resolve();
      sent.push([key, data]);
      return {ok: true, terminal, ackSeq: packet?.seq};
    },
  };
  const {call} = await namespace(chat('chat-input', tmpdir()), {ptySidecar});
  const socket = globalThis.__auxCode.terminal;
  const {terminal} = await call('terminalOpen', {cols: 80, rows: 24});
  const first = {writerId: 'phone', seq: 1, terminal};
  const read = () => call('terminalRead', {since: 0, writerId: 'phone'});
  const write = (input = first) => call('terminalWrite', {...input, data: 'a'});
  assert.equal((await read()).ackSeq, 0);
  await assert.rejects(write(), /not written/);
  assert.equal((await read()).ackSeq, 0);
  const [rpc, retry] = await Promise.all([write(), socket.write(1, 'chat-input', undefined, 'a', first)]);
  assert.deepEqual(rpc, {ok: true, ackSeq: 1, terminal});
  assert.deepEqual(retry, {...rpc, duplicate: true});
  assert.equal((await socket.snapshot(1, 'chat-input', undefined, 0, true, 'phone')).ackSeq, 1);
  await assert.rejects(write({...first, seq: 3}), /sequence/);
  await socket.write(1, 'chat-input', undefined, 'b', {...first, seq: 2});
  assert.equal((await write()).ackSeq, 2);
  assert.equal((await write({...first, writerId: 'tablet'})).ackSeq, 1);
  assert.deepEqual(await call('terminalWrite', {data: 'legacy'}), {ok: true});
  await call('terminalClose');
  const next = await call('terminalOpen', {cols: 80, rows: 24});
  assert.notEqual(next.terminal, terminal);
  await assert.rejects(write(), /replaced/);
  assert.equal((await read()).ackSeq, 0);
  assert.equal((await write({...first, terminal: next.terminal})).ackSeq, 1);
  assert.deepEqual(sent.map(([, data]) => data), ['a', 'b', 'a', 'legacy', 'a']);
  await call('terminalClose');
});

test('ambiguous sidecar reply only advances the daemon on a confirmed retry', async () => {
  const applied = [];
  const worker = {terminal: 401, inputAck: true};
  const ptySidecar = {
    openPty: async () => ({...worker, started: true}),
    attach: async () => worker,
    closePty: async () => {},
    onEvent: () => () => {},
    async writePty(_key, data, packet) {
      if (applied.length === 0) {
        applied.push({data, packet});
        throw new Error('PTY sidecar closed');
      }
      assert.deepEqual(applied, [{data, packet}]);
      return {ok: true, terminal: worker.terminal, ackSeq: packet.seq, duplicate: true};
    },
  };
  const {call} = await namespace(chat('chat-lost', tmpdir()), {ptySidecar});
  const {terminal} = await call('terminalOpen', {cols: 80, rows: 24});
  const write = () => call('terminalWrite', {data: 'a', writerId: 'phone', seq: 1, terminal});
  await assert.rejects(write(), /sidecar closed/);
  assert.equal((await call('terminalRead', {since: 0, writerId: 'phone'})).ackSeq, 0);
  assert.deepEqual(await write(), {ok: true, terminal, ackSeq: 1, duplicate: true});
  assert.equal((await call('terminalRead', {since: 0, writerId: 'phone'})).ackSeq, 1);
  await call('terminalClose');
});

test('sidecar generation changing during attach cannot redirect input to a different shell', async () => {
  const ptySidecar = {
    openPty: async () => ({terminal: 1, started: false}),
    attach: async () => ({terminal: 2}),
    onEvent: () => () => {},
  };
  const {call} = await namespace(chat('chat-race', tmpdir()), {ptySidecar});
  const {terminal} = await call('terminalOpen', {cols: 80, rows: 24});
  const state = await call('terminalRead', {since: 0, writerId: 'phone'});
  assert.equal(state.running, false);
  assert.equal(state.ackSeq, undefined);
  assert.match(state.data, /replaced/);
  await assert.rejects(call('terminalWrite', {data: 'a', terminal}), /isn’t running/);
  await call('terminalClose');
});

test('legacy sidecar retains plain input and filters events without promising replay', async () => {
  for (const [openAck, attachAck] of [[undefined, undefined], [true, undefined], [undefined, true]]) {
    let listener;
    const writes = [];
    const ptySidecar = {
      openPty: async () => ({started: false, terminal: 6, inputAck: openAck}),
      attach: async () => ({terminal: 6, inputAck: attachAck}),
      closePty: async () => {},
      onEvent(fn) { listener = fn; return () => {}; },
      async writePty(key, data, packet, terminal) {
        writes.push({key, data, packet, terminal});
        return {ok: true};
      },
    };
    const {call} = await namespace(chat('chat-old', tmpdir()), {ptySidecar});
    const socket = globalThis.__auxCode.terminal;
    await call('terminalOpen', {cols: 80, rows: 24});
    const read = () => call('terminalRead', {since: 0, writerId: 'phone'});
    assert.equal((await read()).ackSeq, undefined);
    assert.equal((await socket.snapshot(1, 'chat-old', undefined, 0, true, 'phone')).ackSeq, undefined);
    assert.deepEqual(await call('terminalWrite', {writerId: 'phone', seq: 1, data: 'input'}), {ok: true});
    const [{key}] = writes;
    assert.deepEqual(writes, [{key, data: 'input', packet: undefined, terminal: 6}]);
    listener({event: 'exit', key, terminal: 5, exitCode: 27});
    listener({event: 'output', key, terminal: 5, data: 'obsolete'});
    listener({event: 'output', key, terminal: 6, data: 'fresh'});
    const state = await read();
    assert.equal(state.data, 'fresh');
    assert.equal(state.running, true);
    await call('terminalClose');
  }
});

test('worktree setup reconciles a lost reply after restart against this chat, command, live branch and base', async () => {
  const {root, git} = repo();
  mkdirSync(path.join(root, 'nested'));
  writeFileSync(path.join(root, 'nested', 'item'), 'content');
  git('add', '-A');
  git('commit', '-qm', 'nested');
  const session = chat('chat-retry', path.join(root, 'nested'));
  const input = {name: 'mobile', base: 'main', commandId: 'worktree-setup:00000000-0000-4000-8000-000000000001'};
  const first = await namespace(session);
  const pending = first.call('branch', input);
  await assert.rejects(first.call('branch', {...input, name: 'different'}), /another branch/);
  const [result, concurrent] = await Promise.all([pending, first.call('branch', input)]);
  assert.deepEqual(result, concurrent);
  await assert.rejects(first.call('branch', {...input, setup: false}), /match this setup/);
  assert.equal(result.base, 'main');
  assert.equal(result.worktreePath, path.join(root, '.git', 'aux-worktrees', session.id));
  assert.equal(result.cwd, path.join(result.worktreePath, 'nested'));
  const restarted = await namespace(session);
  const status = () => restarted.call('status', {worktreeCommandId: input.commandId});
  const proof = (server = restarted, worktreeCommandId = input.commandId) => server.call('status', {worktreeCommandId, setupOnly: true});
  assert.deepEqual(await proof(), {worktreeCommandId: input.commandId, worktreePath: result.worktreePath, branch: input.name, base: input.base});
  assert.deepEqual(await proof(restarted, 'worktree-setup:unrelated'), {});
  git('-C', result.cwd, 'switch', '-q', '--detach');
  assert.deepEqual(await proof(), {});
  git('-C', result.cwd, 'switch', '-q', 'mobile');
  const current = await status();
  assert.equal(current.worktreeCommandId, input.commandId);
  assert.equal(current.worktreePath, result.worktreePath);
  assert.deepEqual(await restarted.call('branch', input), result);
  assert.equal(git('worktree', 'list', '--porcelain').match(/^worktree /gm).length, 2);
  const other = await namespace(chat('another-chat', result.cwd));
  assert.equal((await other.call('status', {worktreeCommandId: input.commandId})).worktreePath, undefined);
  assert.deepEqual(await proof(other), {});
  await assert.rejects(other.call('branch', input));
  git('config', 'branch.mobile.auxBase', 'other');
  assert.deepEqual(await proof(), {});
  assert.equal((await status()).worktreeCommandId, undefined);
  await assert.rejects(restarted.call('branch', input), /match this setup/);
  const changed = await namespace(session);
  await assert.rejects(changed.call('branch', input));
});

for (const detached of [true, false]) {
  test(`worktree setup preserves the actual base after a lost reply from ${detached ? 'a detached start' : 'a branch sharing a tag name'}`, async () => {
    const {root, git} = repo();
    if (detached) git('switch', '-q', '--detach');
    else git('tag', 'main');
    const session = chat('base-retry', root);
    const input = {name: 'mobile', commandId: 'worktree-setup:base', setup: false};
    const result = await (await namespace(session)).call('branch', input);
    assert.equal(result.base, detached ? null : 'main');
    git('tag', 'mobile');
    const restarted = await namespace(session);
    for (const setupOnly of [true, undefined]) {
      const status = await restarted.call('status', {worktreeCommandId: input.commandId, setupOnly});
      assert.equal(status.worktreeCommandId, input.commandId);
      assert.equal(status.branch, input.name);
      assert.equal(status.base, result.base);
    }
    assert.deepEqual(await restarted.call('branch', input), result);
    // Removing a recorded main must not pass just because the display fallback is also main.
    if (detached) git('config', 'branch.mobile.auxBase', 'main');
    else git('config', '--unset', 'branch.mobile.auxBase');
    for (const setupOnly of [true, undefined]) {
      const status = await restarted.call('status', {worktreeCommandId: input.commandId, setupOnly});
      assert.equal(status.worktreeCommandId, undefined);
    }
    await assert.rejects(restarted.call('branch', input), /match this setup/);
  });
}
