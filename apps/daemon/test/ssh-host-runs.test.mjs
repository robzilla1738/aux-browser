// SSH Projects, round 2: a host chat's dev server runs on the host (code-ssh-runs.mjs,
// ssh/remote-servers.ts) with its port forwarded here over the ControlMaster, and New branch makes, lists and removes
// worktrees there with git (code-ssh-worktrees.mjs). The host is this Mac's `/bin/sh` (localShell, no sshd), the dev
// server a small node server on a loopback port, and ssh itself a fake runner whose calls are kept.
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {execFileSync} from 'node:child_process';
import {existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {after, test} from 'node:test';

const scratch = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'aux-ssh-runs-')));
after(() => rmSync(scratch, {recursive: true, force: true}));
process.env.HOME = path.join(scratch, 'home');
process.env.GIT_CONFIG_NOSYSTEM = '1';
process.env.SHELL = '/bin/sh';
mkdirSync(process.env.HOME);
// The host's own temporary folder, where a run's group file is kept.
const hostTmp = path.join(scratch, 'tmp');
mkdirSync(hostTmp);
process.env.TMPDIR = hostTmp;

const remote = await import(new URL('../src/ssh/remote-workspace.ts', import.meta.url).href);
const identity = await import(new URL('../src/ssh/identity.ts', import.meta.url).href);
const sshIndex = await import(new URL('../src/ssh/index.ts', import.meta.url).href);
const {devServerText} = await import(new URL('../src/tools/dev-server.ts', import.meta.url).href);
const {createScriptRuns} = await import(new URL('../../../vendor/aux-daemon/namespaces/code-scripts.mjs', import.meta.url).href);
const {createSshRuns} = await import(new URL('../../../vendor/aux-daemon/namespaces/code-ssh-runs.mjs', import.meta.url).href);
const {createSshCard} = await import(new URL('../../../vendor/aux-daemon/namespaces/code-ssh-card.mjs', import.meta.url).href);
const {createSshWorktrees, hostHasGit, prepareGitHubTaskOnHost} = await import(new URL('../../../vendor/aux-daemon/namespaces/code-ssh-worktrees.mjs', import.meta.url).href);
const {createProjectPlaces} = await import(new URL('../../../vendor/aux-daemon/namespaces/code-project-place.mjs', import.meta.url).href);
const {parseGitHubTask} = await import(new URL('../../../vendor/aux-daemon/namespaces/code-github.mjs', import.meta.url).href);
const {git: gitHere} = await import(new URL('../../../vendor/aux-daemon/namespaces/code-git.mjs', import.meta.url).href);
const {create: createSessions} = await import(new URL('../../../vendor/aux-daemon/namespaces/sessions.mjs', import.meta.url).href);
const {initTRPC} = await import('@trpc/server');
const {z} = await import(new URL('../../../vendor/aux-daemon/own-layer/packages/zod.mjs', import.meta.url).href);

const repo = path.join(scratch, 'project');
mkdirSync(repo);
const sh = (...args) => execFileSync('git', args, {cwd: repo, encoding: 'utf8'});
sh('init', '-q', '-b', 'main');
sh('config', 'user.email', 'test@example.com');
sh('config', 'user.name', 'Test');
writeFileSync(path.join(repo, 'readme.md'), 'one\n');
writeFileSync(path.join(repo, '.env'), 'SECRET=1\n');
writeFileSync(path.join(repo, '.gitignore'), '.env\n');
writeFileSync(path.join(repo, 'aux.json'), JSON.stringify({worktreeLayout: {copy: ['.env'], setup: 'echo set up > setup.txt'}}));
writeFileSync(path.join(repo, 'server.cjs'), `require('node:http').createServer((_q, s) => s.end('hi')).listen(0, '127.0.0.1', function () { console.log('listening on', this.address().port); });\n`);
sh('add', '-A');
sh('commit', '-q', '-m', 'first');

const on = folder => identity.hostIdentity('devbox', folder);
const workspace = remote.createRemoteWorkspace({shell: remote.localShell(), folder: repo, label: 'devbox', hostId: 'devbox'});
const chats = {};
const services = {
  SessionStore: {get: (_account, id) => chats[id], update: (_account, id, patch) => Object.assign(chats[id], patch)},
  ProjectStore: {get: (_account, id) => id === 'up' ? {id, workspacePath: on(repo)} : undefined},
};

// ssh as the forwards run it: a ControlMaster that answers, every call kept.
const calls = [];
const runner = {
  async capture(command, args) {
    calls.push([command, ...args]);
    return {exitCode: 0, stdout: '', stderr: '', timedOut: false};
  },
  launch() { const child = new EventEmitter(); child.pid = 1; return child; },
  async terminate() {},
};
const transport = sshIndex.createSshTransport({runner, socketDir: path.join(scratch, 'sockets'), sshBinary: '/usr/bin/ssh'});
mkdirSync(path.join(scratch, 'sockets'));
const forwards = sshIndex.createPortForwardManager(transport, {waitForPort: async () => true});
const profile = sshIndex.normalizeSshHostInput({name: 'devbox', host: 'devbox'});
const ssh = {
  workspaceFor: (_account, project) => project?.id === 'up' ? workspace : undefined,
  parseHostIdentity: identity.parseHostIdentity, hostIdentity: identity.hostIdentity,
  storeFor: () => ({get: () => profile}), forwards,
};

const key = (accountId, sessionId) => `${accountId}:${sessionId}`;
const refuse = (code, message) => Object.assign(new Error(message), {code});
const scriptRuns = createScriptRuns({key, notify() {}, refuse, ownProcess() {}});
const runs = createSshRuns({ssh, services, scriptRuns, waitMs: 20_000});
const forwardCalls = () => calls.filter(call => call.includes('forward') || call.includes('cancel')).map(call => call.slice(1).join(' '));
const until = async (check, what) => {
  for (let i = 0; i < 400; i++) { if (await check()) return; await new Promise(resolve => setTimeout(resolve, 25)); }
  assert.fail(`timed out waiting for ${what}`);
};

test('a host chat\'s dev server runs on the host, its port is forwarded here over the ControlMaster, and Stop ends both', async () => {
  chats.dev = {id: 'dev', projectId: 'up', cwd: on(repo)};
  const place = runs.placeOf(1, chats.dev);
  assert.equal(place.folder, repo);
  assert.equal(runs.placeOf(1, {id: 'here', cwd: repo}), undefined, 'a chat on this Mac runs here');
  const answer = await runs.devServer(1, 'dev', chats.dev, place, {command: `"${process.execPath}" server.cjs`});
  assert.equal(answer.running, true);
  assert.equal(answer.cwd, repo);
  assert.equal(answer.host, 'devbox');
  const [port] = answer.ports;
  assert.ok(port > 0, 'its port on the host is found by its group');
  assert.match(answer.output, new RegExp(`listening on ${port}`));
  // The same port here while it is free; this "host" is this Mac, where the server holds it, so another free one.
  const [here] = answer.localPorts;
  assert.ok(here > 0 && here !== port);
  assert.ok(forwardCalls().includes(`-O forward -S ${transport.socketFor(profile)} -L 127.0.0.1:${here}:127.0.0.1:${port} -- devbox`), forwardCalls().join('\n'));
  assert.match(devServerText('node server.cjs', answer), new RegExp(`listens on http://localhost:${port} there\\. The user opens it on their Mac at http://localhost:${here}\\.`));

  // The same command again is that run; its line in the chat shows the port here.
  const again = await runs.devServer(1, 'dev', chats.dev, place, {command: `"${process.execPath}" server.cjs`});
  assert.equal(again.existing, true);
  const [server] = scriptRuns.serversFor(key(1, 'dev'));
  assert.deepEqual(await runs.portsOf(server.id), {host: [port], here: [here]});

  const [token] = tokens();
  const group = Number(readFileSync(path.join(hostTmp, `aux-run-${token}.pid`), 'utf8'));
  scriptRuns.stopScript(key(1, 'dev'), server.id);
  await until(() => !scriptRuns.serversFor(key(1, 'dev')).length, 'the run to end');
  await until(() => forwardCalls().some(call => call.startsWith('-O cancel ')), 'the forward to go');
  assert.ok(forwardCalls().includes(`-O cancel -S ${transport.socketFor(profile)} -L 127.0.0.1:${here}:127.0.0.1:${port} -- devbox`));
  assert.equal(forwards.list().length, 0);
  await until(() => { try { process.kill(-group, 0); return false; } catch { return true; } }, 'the host\'s group to end');
  await until(() => !tokens().length, 'its group file to go with it');
});

test('a host that drops ends the run, and its forward goes', async () => {
  chats.drop = {id: 'drop', projectId: 'up', cwd: on(repo)};
  calls.length = 0;
  const answer = await runs.devServer(1, 'drop', chats.drop, runs.placeOf(1, chats.drop), {command: `"${process.execPath}" server.cjs`});
  const [port] = answer.ports, [here] = answer.localPorts, [server] = scriptRuns.serversFor(key(1, 'drop'));
  // The connection dies: here, the ssh client (this Mac's `sh`) is killed outright.
  const {entry} = await scriptRuns.startRun(1, 'drop', chats.drop.cwd, {name: `"${process.execPath}" server.cjs`, command: `"${process.execPath}" server.cjs`, runner: 'shell'}, {server: true});
  assert.equal(entry.id, server.id);
  process.kill(entry.child.pid, 'SIGKILL');
  await until(() => forwardCalls().some(call => call.startsWith('-O cancel ')), 'the forward to go');
  assert.ok(forwardCalls().includes(`-O cancel -S ${transport.socketFor(profile)} -L 127.0.0.1:${here}:127.0.0.1:${port} -- devbox`));
  await until(() => !tokens().length, 'the host\'s group to end');
});

/** The tokens of the runs whose group files are on the host. */
const tokens = () => readdirSync(hostTmp).flatMap(name => /^aux-run-([a-f\d]+)\.pid$/.exec(name)?.[1] ?? []);

test('New branch on a host makes the worktree there by the local rules, lists it, and removes it', async t => {
  chats['wt-123456'] = {id: 'wt-123456', title: 'Fix the login', projectId: 'up', cwd: on(repo)};
  const moved = [];
  const worktrees = createSshWorktrees({services, ssh, refuse, notify() {}, key, agentBusy: () => false, runs, logger: null,
    moveChat: async (_account, chat, target, shell) => (moved.push({target, shell}), services.SessionStore.update(1, chat.id, {cwd: target}))});
  const ctx = {accountId: 1}, found = {chat: chats['wt-123456'], workspace, folder: repo, root: repo};
  const capture = (cwd, file, args) => workspace.capture(file, args, {cwd});
  const tools = {git: (cwd, args) => capture(cwd, 'git', ['-c', 'core.quotePath=false', ...args]), sh: (cwd, script, args) => capture(cwd, '/bin/sh', ['-c', script, 'aux-sh', ...args])};

  const input = {commandId: 'worktree-setup:fixture'};
  const made = await worktrees.branch(ctx, found, input, tools);
  const target = path.join(repo, '.git', 'aux-worktrees', 'wt-123456');
  assert.equal(made.branch, 'aux/fix-the-login-wt-123');
  assert.equal(made.cwd, on(target), 'the chat is keyed as its folder on the host');
  assert.deepEqual(moved, [{target: on(target), shell: target}]);
  assert.equal(execFileSync('git', ['-C', target, 'rev-parse', '--abbrev-ref', 'HEAD'], {encoding: 'utf8'}).trim(), 'aux/fix-the-login-wt-123');
  assert.equal(sh('config', 'branch.aux/fix-the-login-wt-123.auxBase').trim(), 'main');
  assert.equal(readFileSync(path.join(target, '.env'), 'utf8'), 'SECRET=1\n', 'the layout copies what git leaves out');
  await until(() => existsSync(path.join(target, 'setup.txt')), 'the setup script to run there');
  const setup = worktrees.setupOf(1, 'wt-123456');
  assert.equal(setup.phase, 'done');
  assert.deepEqual(setup.stages.map(({id, status}) => [id, status]), [['fetch', 'skipped'], ['checkout', 'done'], ['submodules', 'skipped'], ['setup-script', 'done'], ['agent', 'skipped']]);

  const inWorktree = {...found, folder: target, root: target};
  assert.deepEqual(await worktrees.status(inWorktree, tools), {worktree: true, worktrees: 1});
  assert.equal(made.worktreePath, target);
  const restarted = createSshWorktrees({services, ssh, refuse, notify() {}, key, agentBusy: () => false, runs,
    moveChat: async () => assert.fail('a retried setup must not move the chat again')});
  const reconcile = () => restarted.completedSetup(ctx, inWorktree, tools, input.commandId);
  const proof = {branch: made.branch, base: 'main', worktreeCommandId: input.commandId, worktreePath: target};
  assert.deepEqual(await reconcile(), proof);

  // A restarted daemon reconnects before proving setup. The first prompt reads only the repository root and marker.
  const cold = remote.createRemoteWorkspace({shell: remote.localShell(), folder: repo, label: 'devbox', hostId: 'devbox'});
  const reads = t.mock.method(cold, 'capture'), connecting = Promise.withResolvers(), resume = Promise.withResolvers();
  const ready = cold.ready;
  const attempts = t.mock.method(cold, 'ready', async () => {
    connecting.resolve();
    await resume.promise;
    return ready();
  });
  const rpc = initTRPC.create();
  const accountProcedure = rpc.procedure.input(z.object({accountId: z.number()})).use(({input, next}) => next({ctx: {accountId: input.accountId}}));
  const ownOf = t.mock.fn(async () => ({runs: [], preview: null}));
  const card = createSshCard({accountProcedure, services, ssh: {...ssh, workspaceFor: () => cold}, refuse, notify() {},
    worktreesOnHost: restarted, ownOf});
  const {status} = rpc.createCallerFactory(rpc.router(card.dispatch({status: accountProcedure.query(() => assert.fail('local status'))})))({});
  const request = {...ctx, sessionId: found.chat.id, worktreeCommandId: input.commandId};
  const verify = overrides => status({...request, setupOnly: true, ...overrides});
  const first = verify();
  await connecting.promise;
  const polling = await status({...ctx, sessionId: found.chat.id});
  assert.equal(polling.host.state, 'connecting', 'ordinary polling must not wait for SSH');
  assert.equal(ownOf.mock.callCount(), 1);
  ownOf.mock.resetCalls();
  resume.resolve();
  assert.deepEqual(await first, proof);
  assert.deepEqual(reads.mock.calls.map(({arguments: [file]}) => file), ['git', '/bin/sh']);
  assert.equal(attempts.mock.callCount(), 1, 'verification and polling share one connection');
  assert.deepEqual(await verify({worktreeCommandId: 'worktree-setup:another'}), {});
  assert.deepEqual(await verify({accountId: 2}), {});
  assert.equal(reads.mock.callCount(), 4, 'each warm verification reads only the marker');
  assert.equal(ownOf.mock.callCount(), 0);
  const full = await status(request);
  assert.equal(full.worktreeCommandId, input.commandId);
  assert.equal(full.repo, true);
  assert.equal(ownOf.mock.callCount(), 1);

  assert.deepEqual(await restarted.branch(ctx, inWorktree, input, tools), made);
  await assert.rejects(restarted.branch(ctx, inWorktree, {...input, setup: false}, tools), /doesn’t match/);
  await assert.rejects(restarted.branch(ctx, inWorktree, {...input, commandId: 'worktree-setup:another'}, tools), /doesn’t match/);
  execFileSync('git', ['-C', target, 'switch', '-q', '-c', 'owner-change']);
  assert.equal(await reconcile(), undefined);
  assert.deepEqual(await verify(), {});
  reads.mock.mockImplementationOnce(async () => { throw Object.assign(new Error('offline'), {failure: {kind: 'unreachable', message: 'offline'}}); });
  const offline = {host: {state: 'disconnected', name: 'devbox', path: target, message: 'offline'}};
  assert.deepEqual(await verify(), offline);
  const disconnected = reads.mock.callCount();
  assert.equal((await status(request)).host.state, 'disconnected');
  assert.deepEqual(await verify(), offline);
  assert.equal(reads.mock.callCount(), disconnected, 'the retry delay also applies to setup verification');
  await assert.rejects(restarted.branch(ctx, inWorktree, input, tools), /doesn’t match/);
  execFileSync('git', ['-C', target, 'switch', '-q', made.branch]);
  assert.deepEqual(await worktrees.status(found, tools), {worktree: false, worktrees: 1});
  const listed = await worktrees.list(ctx, found, tools);
  assert.equal(listed.main, repo);
  assert.equal(listed.worktrees.length, 1);
  assert.deepEqual({...listed.worktrees[0], idleDays: null}, {path: target, branch: 'aux/fix-the-login-wt-123', base: 'main', sessionId: 'wt-123456', title: 'Fix the login',
    archived: false, deleted: false, merged: true, dirty: true, running: false, locked: false, current: true, missing: false, idleDays: null, removable: false, reason: 'current'});
  await assert.rejects(worktrees.remove(ctx, found, target, tools), /This chat works in that worktree/);

  // From another chat in the repository: a worktree with changes stays; once clean it goes, its chat back on the checkout.
  const other = {...found, chat: {id: 'other', cwd: on(repo)}};
  await assert.rejects(worktrees.remove(ctx, other, target, tools), /changes that aren’t committed/);
  rmSync(path.join(target, 'setup.txt'));
  assert.deepEqual(await worktrees.remove(ctx, other, target, tools), {removed: true});
  assert.equal(existsSync(target), false);
  assert.deepEqual(moved.at(-1), {target: on(repo), shell: repo});
  assert.equal(chats['wt-123456'].cwd, on(repo));
  assert.match(sh('branch', '--list', 'aux/*'), /aux\/fix-the-login-wt-123/, 'the branch stays');
});

/** git and the shell on the "host" in a folder of the caller's, as the card gives New branch them (code-ssh-card.mjs `toolsOf`). */
const hostTools = {git: (cwd, args) => workspace.capture('git', ['-c', 'core.quotePath=false', ...args], {cwd}),
  sh: (cwd, script, args) => workspace.capture('/bin/sh', ['-c', script, 'aux-sh', ...args], {cwd})};
const places = createProjectPlaces({git: gitHere, ssh});

test('SSH setup distinguishes a tagged branch from a branch literally named heads/feature', async () => {
  const root = path.join(scratch, 'tagged');
  execFileSync('git', ['clone', '-q', repo, root]);
  const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], {stdio: 'pipe'});
  git(root, 'tag', 'main');
  git(root, 'tag', 'feature');
  const ctx = {accountId: 1};
  const worktrees = createSshWorktrees({services, ssh, refuse, notify() {}, key, agentBusy: () => false, runs,
    moveChat: async (_account, chat, cwd) => { chat.cwd = cwd; }});
  for (const [id, name] of [['tagged', 'feature'], ['prefixed', 'heads/feature']]) {
    const chat = {id, cwd: on(root)}, input = {name, commandId: 'worktree-setup:' + id, setup: false};
    const made = await worktrees.branch(ctx, {chat, workspace, root, folder: root}, input, hostTools);
    assert.equal(made.base, 'main');
    const found = {chat, workspace, root: made.worktreePath, folder: made.worktreePath};
    const proof = () => worktrees.completedSetup(ctx, found, hostTools, input.commandId);
    assert.equal((await proof())?.branch, name);
    assert.deepEqual(await worktrees.branch(ctx, found, input, hostTools), made);
    if (name === 'feature') git(found.root, 'switch', '--detach', '-q');
    else git(found.root, 'switch', '-q', 'feature');
    assert.equal(await proof(), undefined);
    await assert.rejects(worktrees.branch(ctx, found, input, hostTools), /doesn’t match/);
  }
});

test('a GitHub pull request task in a host Project fetches its head with the host\'s git and moves the chat onto its worktree there', async () => {
  // The pull request's repository, which the host's checkout reaches as github.com (insteadOf), with its head at refs/pull/7/head.
  const bare = path.join(scratch, 'trainer.git'), head = path.join(scratch, 'head');
  execFileSync('git', ['clone', '-q', '--bare', repo, bare]);
  execFileSync('git', ['clone', '-q', bare, head]);
  writeFileSync(path.join(head, 'fix.txt'), 'fixed\n');
  execFileSync('git', ['-C', head, 'add', 'fix.txt']);
  execFileSync('git', ['-C', head, '-c', 'user.email=t@t', '-c', 'user.name=T', 'commit', '-q', '-m', 'Fix it']);
  execFileSync('git', ['-C', head, 'push', '-q', 'origin', 'HEAD:refs/pull/7/head']);
  const sha = execFileSync('git', ['-C', head, 'rev-parse', 'HEAD'], {encoding: 'utf8'}).trim();
  sh('remote', 'add', 'origin', 'https://github.com/octo/trainer.git');
  sh('config', `url.${bare}.insteadOf`, 'https://github.com/octo/trainer.git');

  const url = 'https://github.com/octo/trainer/pull/7', sessionId = 'task-abcdef123456';
  chats[sessionId] = {id: sessionId, title: 'Review #7', projectId: 'up', cwd: on(repo)};
  const asked = [], remembered = [];
  const pr = {number: 7, html_url: url, title: 'Fix it', node_id: 'PR_7', head: {ref: 'feature', sha, repo: {html_url: 'https://github.com/octo/trainer'}},
    base: {ref: 'main', repo: {full_name: 'octo/trainer', node_id: 'R_1'}}};
  const run = async (file, args, options) => (asked.push({file, args, cwd: options.cwd}), {code: 0, stdout: JSON.stringify(pr), stderr: ''});
  const github = {accountOf: () => 'octo', environment: async () => ({}), viewer: async () => 'octo'};
  const prLinks = {read: () => remembered, remember: (_account, _id, link) => remembered.push(link), resolve: async () => assert.fail('already linked')};
  const worktrees = createSshWorktrees({services, ssh, refuse, notify() {}, key, agentBusy: () => false, runs, logger: null,
    moveChat: async (_account, chat, target) => services.SessionStore.update(1, chat.id, {cwd: target})});
  const place = places(1, services.ProjectStore.get(1, 'up'));
  assert.equal(place.here, '/', 'gh runs in no folder of this Mac\'s');
  const prepare = located => prepareGitHubTaskOnHost({accountId: 1, sessionId, url, task: parseGitHubTask(url), located, place, github, prLinks, run, refuse,
    newBranch: input => worktrees.branch({accountId: 1}, located, input, hostTools)});

  await prepare({chat: chats[sessionId], workspace, root: repo, folder: repo});
  const name = 'aux/pr-7-abcdef123456', target = path.join(repo, '.git', 'aux-worktrees', sessionId);
  assert.deepEqual(asked.map(({file, args, cwd}) => [file, args.at(-1), cwd]), [['gh', 'repos/octo/trainer/pulls/7', '/']]);
  assert.equal(chats[sessionId].cwd, on(target));
  assert.equal(execFileSync('git', ['-C', target, 'rev-parse', 'HEAD'], {encoding: 'utf8'}).trim(), sha, 'the worktree is at the pull request\'s head');
  assert.equal(execFileSync('git', ['-C', target, 'rev-parse', '--abbrev-ref', 'HEAD'], {encoding: 'utf8'}).trim(), name);
  assert.equal(sh('config', `branch.${name}.auxBase`).trim(), 'main', 'its base is the pull request\'s');
  assert.equal(sh('for-each-ref', 'refs/aux').trim(), '', 'the scratch ref is gone');
  assert.equal(worktrees.setupOf(1, sessionId).stages.find(stage => stage.id === 'setup-script').status, 'skipped', 'a review runs none of the project\'s setup');
  assert.equal(existsSync(path.join(target, '.env')), false, 'nor its layout');
  assert.deepEqual(remembered.map(link => [link.number, link.login]), [[7, 'octo']]);

  // Sent again, the chat is on it already, even if a tag now shares its name.
  sh('tag', name);
  await prepare({chat: chats[sessionId], workspace, root: target, folder: target});
  assert.equal(asked.length, 1);
  execFileSync('git', ['-C', repo, 'worktree', 'remove', '--force', target]);
  sh('remote', 'remove', 'origin');
});

test('compare in a host Project branches each chat when the host\'s git has a repository there, and plans when it has none', async () => {
  const plain = path.join(scratch, 'plain');
  mkdirSync(plain);
  const projects = {up: {id: 'up', workspacePath: on(repo)}, plain: {id: 'plain', workspacePath: on(plain)}};
  const hostSsh = {...ssh, workspaceFor: (_account, project) => project?.id === 'up' ? workspace
    : project?.id === 'plain' ? remote.createRemoteWorkspace({shell: remote.localShell(), folder: plain, label: 'devbox', hostId: 'devbox'}) : undefined};
  const placeOf = createProjectPlaces({git: gitHere, ssh: hostSsh});
  assert.equal(await hostHasGit(placeOf(1, projects.up)), true);
  assert.equal(await hostHasGit(placeOf(1, projects.plain)), false);

  const inserted = [], branched = [], planned = [];
  const t = initTRPC.create();
  const accountProcedure = t.procedure.input(z.object({accountId: z.number()})).use(({input, next}) => next({ctx: {accountId: input.accountId}}));
  // The namespace builds all its procedures; what compare doesn't use is any schema, and a chat's procedures the account's.
  const unused = (target, name) => name in target ? target[name] : /Schema$/.test(name) ? z.object({}).passthrough() : /Procedure$/.test(name) ? accountProcedure : undefined;
  const record = createSessions({accountProcedure, sessions: new Proxy({
    createSessionInputSchema: z.object({projectId: z.string().optional(), permissionMode: z.string().optional(), model: z.unknown(), id: z.string().optional(),
      triggerIdempotencyKey: z.string().optional()}).passthrough(),
    modelSelectionSchema: z.object({modelId: z.string()}).passthrough(),
    ProjectStore: {require: (_account, id) => projects[id], list: () => Object.values(projects)},
    settings: () => ({get: () => undefined}),
    SessionStore: {get: () => undefined, insert: (_account, options) => {
      const chat = {id: `c${inserted.length}`, cwd: projects[options.projectId].workspacePath, permissionMode: options.permissionMode, ...options};
      inserted.push(chat);
      return chat;
    }},
    captureInitialPrompt: () => [],
    // As the code namespace answers it (code.mjs `projectHasGit`): the host's git, for a Project on a host.
    projectHasGit: async (accountId, project) => ssh.parseHostIdentity(project.workspacePath) ? hostHasGit(placeOf(accountId, project)) : undefined,
    newBranch: async (_account, id) => branched.push(id),
    GlobalAgentSessionServer: {setPlan: async (_account, id, on) => on && planned.push(id), startRun: async () => {}, isRunning: () => false},
    logger: {warn() {}, alert() {}},
  }, {get: unused})});
  const call = t.createCallerFactory(t.router({compare: record.compare}))({});
  const send = projectId => call.compare({accountId: 1, projectId, permissionMode: 'guard', message: {role: 'user', content: []}, models: [{modelId: 'a'}, {modelId: 'b'}]});

  const inRepo = await send('up');
  assert.deepEqual(inRepo.chats.map(chat => chat.error), [undefined, undefined]);
  assert.deepEqual([branched, planned], [['c0', 'c1'], []], 'each on a branch of its own, none planning');
  assert.equal(inserted[0].trigger.compare.plans, undefined);
  await send('plain');
  assert.deepEqual([branched.length, planned], [2, ['c2', 'c3']], 'no git there: each plans');
  assert.equal(inserted[2].trigger.compare.plans, true);
});
