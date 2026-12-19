// SSH Projects: the Code card of a chat in an SSH Project, answered on the host through its
// workspace. The host is this Mac's `/bin/sh` in a scratch repository (no sshd); a chat on this Mac keeps its own
// procedures, and a host that can't be reached or refuses the sign-in shows ssh's own words.
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {after, test} from 'node:test';
import {initTRPC, TRPCError} from '@trpc/server';

const remote = await import(new URL('../src/ssh/remote-workspace.ts', import.meta.url).href);
const identity = await import(new URL('../src/ssh/identity.ts', import.meta.url).href);
/** A chat's or Project's folder on a host, as Aux keys it (ssh/identity.ts). */
const on = (hostId, folder) => identity.hostIdentity(hostId, folder);
const {createSshCard} = await import(new URL('../../../vendor/aux-daemon/namespaces/code-ssh-card.mjs', import.meta.url).href);
const {createSshHosting, routeAgent} = await import(new URL('../../../vendor/aux-daemon/namespaces/code-ssh-hosting.mjs', import.meta.url).href);
const {z} = await import(new URL('../../../vendor/aux-daemon/own-layer/packages/zod.mjs', import.meta.url).href);

const scratch = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'aux-ssh-card-')));
after(() => rmSync(scratch, {recursive: true, force: true}));
// git on the "host" reads this HOME, never the person's own.
process.env.HOME = path.join(scratch, 'home');
process.env.GIT_CONFIG_NOSYSTEM = '1';
process.env.SHELL = '/bin/sh';
mkdirSync(process.env.HOME);

const repo = path.join(scratch, 'project');
mkdirSync(repo);
const sh = (...args) => execFileSync('git', args, {cwd: repo, encoding: 'utf8'});
sh('init', '-q', '-b', 'main');
sh('config', 'user.email', 'test@example.com');
sh('config', 'user.name', 'Test');
writeFileSync(path.join(repo, 'readme.md'), 'one\ntwo\n');
writeFileSync(path.join(repo, 'gone.txt'), 'bye\n');
sh('add', '-A');
sh('commit', '-q', '-m', 'first');
writeFileSync(path.join(repo, 'readme.md'), 'one\ntwo\nthree\n');
rmSync(path.join(repo, 'gone.txt'));
writeFileSync(path.join(repo, 'new file.ts'), 'export const x = 1;\n');

// Two more repositories on the "host", each on a branch one commit past main: one whose origin is on GitHub (pushing to a
// bare repository here, by its pushurl) and one on GitLab, in a nested group.
const branched = (name, origin) => {
  const folder = path.join(scratch, name), bare = path.join(scratch, `${name}.git`), run = (...args) => execFileSync('git', args, {cwd: folder, encoding: 'utf8'});
  mkdirSync(folder);
  execFileSync('git', ['init', '-q', '--bare', bare]);
  run('init', '-q', '-b', 'main');
  run('config', 'user.email', 'test@example.com');
  run('config', 'user.name', 'Test');
  run('remote', 'add', 'origin', origin);
  run('config', 'remote.origin.pushurl', bare);
  writeFileSync(path.join(folder, 'a.txt'), 'a\n');
  run('add', '-A');
  run('commit', '-q', '-m', 'Start');
  run('push', '-q', 'origin', 'main');
  run('update-ref', 'refs/remotes/origin/main', 'main');
  run('checkout', '-q', '-b', 'feature');
  writeFileSync(path.join(folder, 'b.txt'), 'b\n');
  run('add', '-A');
  run('commit', '-q', '-m', 'Add the trainer');
  return {folder, bare, run};
};
const hub = branched('hub', 'https://github.com/octo/trainer.git'), lab = branched('lab', 'git@gitlab.com:group/sub/app.git');
const bucket = branched('bucket', 'git@bitbucket.org:team/app.git');

const t = initTRPC.create();
const accountProcedure = t.procedure.input(z.object({accountId: z.number()})).use(({input, next}) => next({ctx: {accountId: input.accountId}}));
const session = z.object({sessionId: z.string()});
const chats = {
  here: {id: 'here', cwd: repo},
  host: {id: 'host', projectId: 'up', cwd: on('devbox', repo)},
  down: {id: 'down', projectId: 'down', cwd: on('far', '/srv/app')},
  locked: {id: 'locked', projectId: 'locked', cwd: on('locked', '/srv/app')},
  hub: {id: 'hub', projectId: 'hub', cwd: on('devbox', hub.folder)},
  lab: {id: 'lab', projectId: 'lab', cwd: on('devbox', lab.folder)},
  bucket: {id: 'bucket', projectId: 'bucket', cwd: on('devbox', bucket.folder)},
};
/** A shell whose ssh client answers as ssh does when it can't get in. */
const refusing = stderr => ({...remote.localShell(), argv: () => ({file: '/bin/sh', args: ['-c', `printf '%s\\n' "${stderr}" >&2; exit 255`]})});
const workspaces = {
  up: remote.createRemoteWorkspace({shell: remote.localShell(), folder: repo, label: 'devbox', hostId: 'devbox'}),
  down: remote.createRemoteWorkspace({shell: refusing('ssh: connect to host devbox port 22: Connection refused'), folder: '/srv/app', label: 'far', hostId: 'far'}),
  locked: remote.createRemoteWorkspace({shell: refusing('git@devbox: Permission denied (publickey).'), folder: '/srv/app', label: 'locked', hostId: 'locked'}),
  hub: remote.createRemoteWorkspace({shell: remote.localShell(), folder: hub.folder, label: 'devbox', hostId: 'devbox'}),
  lab: remote.createRemoteWorkspace({shell: remote.localShell(), folder: lab.folder, label: 'devbox', hostId: 'devbox'}),
  bucket: remote.createRemoteWorkspace({shell: remote.localShell(), folder: bucket.folder, label: 'devbox', hostId: 'devbox'}),
};
// GitHub (gh), GitLab (glab) and git's Bitbucket login as this Mac asks them, and Bitbucket's API: canned answers, every
// call kept. Nothing reaches a real service.
const asked = [], SHA = 'a'.repeat(40), BASE_SHA = 'b'.repeat(40);
const PR = number => ({number, title: 'Add the trainer', state: 'OPEN', isDraft: false, url: `https://github.com/octo/trainer/pull/${number}`, baseRefName: 'main',
  headRefName: 'feature', headRepository: {nameWithOwner: 'octo/trainer'}, reviewThreads: {nodes: []}, commits: {nodes: []}});
const ISSUE = {id: 'I_3', number: 3, title: 'Trainer leaks memory', url: 'https://github.com/octo/trainer/issues/3', state: 'OPEN', body: 'It grows.',
  updatedAt: '2026-12-09T10:00:00Z', labels: [], assignees: [], author: {login: 'octo'}, comments: []};
const PULL = {number: 7, node_id: 'PR_7', html_url: 'https://github.com/octo/trainer/pull/7', state: 'open', title: 'Add the trainer', user: {login: 'octo'},
  head: {sha: SHA}, base: {sha: BASE_SHA, repo: {full_name: 'octo/trainer'}}};
const answers = {
  gh: args => args[0] === 'auth' && args[1] === 'token' ? 'token'
    : args[0] === 'api' && args[1] === 'graphql' ? (args.join(' ').includes('pullRequest(number:$number)')
      ? {data: {repository: {pullRequest: {reviewThreads: {nodes: [], pageInfo: {hasNextPage: false, endCursor: null}}}}}}
      : {data: {repository: {h0: {nodes: [PR(7)], pageInfo: {hasNextPage: false, endCursor: null}}}}})
    : args[0] === 'api' && args.includes('--jq') ? 'octo'
    : args[0] === 'api' && args.at(-1) === 'user' ? {login: 'octo', node_id: 'U_1'}
    : args[0] === 'api' && args.at(-1) === 'repos/octo/trainer' ? {html_url: 'https://github.com/octo/trainer', node_id: 'R_1', full_name: 'octo/trainer'}
    : args[0] === 'api' && args[3] === 'repos/octo/trainer/pulls/7' ? PULL
    : args[0] === 'api' && args[3]?.startsWith('repos/octo/trainer/pulls/7/files') ? [[{filename: 'b.txt', status: 'added', patch: '@@ -0,0 +1 @@\n+b'}]]
    : args[0] === 'pr' && args[1] === 'view' ? {...PR(7), author: {login: 'octo'}, body: 'Why', headRefOid: SHA, statusCheckRollup: [], comments: [], reviews: []}
    : args[0] === 'pr' && args[1] === 'create' ? 'https://github.com/octo/trainer/pull/8'
    : args[0] === 'issue' && args[1] === 'list' ? [{number: 3, title: 'Trainer leaks memory', url: 'https://github.com/octo/trainer/issues/3', state: 'OPEN'}]
    : args[0] === 'issue' && args[1] === 'view' ? ISSUE : null,
  git: args => args.includes('credential') ? 'protocol=https\nhost=bitbucket.org\nusername=me\npassword=app-password' : null,
  glab: args => args[0] === '--version' ? 'glab 1.50.0'
    : args.includes('--method') ? {iid: 4, web_url: 'https://gitlab.com/group/sub/app/-/merge_requests/4'}
    : /merge_requests\?/.test(args.at(-1)) ? [{iid: 3, state: 'opened'}]
    : /merge_requests\/3$/.test(args.at(-1)) ? {iid: 3, title: 'Lab change', state: 'opened', web_url: 'https://gitlab.com/group/sub/app/-/merge_requests/3', head_pipeline: {id: 9, status: 'success'}}
    : /discussions/.test(args.at(-1)) ? [] : null,
};
const onThisMac = async (command, args, options = {}) => {
  asked.push({command, args, cwd: options.cwd});
  const answer = answers[command]?.(args);
  return answer === null || answer === undefined ? {code: 1, stdout: '', stderr: `${command} ${args.join(' ')}: no canned answer`}
    : {code: 0, stdout: typeof answer === 'string' ? `${answer}\n` : JSON.stringify(answer), stderr: ''};
};
const fetched = [];
const bitbucket = async (url, {method = 'GET', body} = {}) => {
  fetched.push({url, method, body: body && JSON.parse(body)});
  const reply = method === 'POST' ? {id: 6, links: {html: {href: 'https://bitbucket.org/team/app/pull-requests/6'}}}
    : /pullrequests\?/.test(url) ? {values: [{id: 5, state: 'OPEN'}]}
    : /pullrequests\/5\/statuses/.test(url) ? {values: [{key: 'ci', name: 'ci', state: 'SUCCESSFUL', url: 'https://ci.example/5'}]}
    : /pullrequests\/5$/.test(url) ? {id: 5, title: 'Bucket change', state: 'OPEN', links: {html: {href: 'https://bitbucket.org/team/app/pull-requests/5'}},
      source: {branch: {name: 'feature'}, commit: {hash: SHA}}, destination: {branch: {name: 'main'}}}
    : /issues\?/.test(url) ? {values: [{id: 2, title: 'Bucket bug', state: 'open', links: {html: {href: 'https://bitbucket.org/team/app/issues/2'}}}]} : null;
  return {ok: !!reply, status: reply ? 200 : 404, text: async () => reply ? JSON.stringify(reply) : ''};
};
const watching = [], started = [];
const services = {
  SessionStore: {get: (_account, id) => chats[id], update: (_account, id, patch) => Object.assign(chats[id], patch)},
  // Each Project's folder is its host folder's key (as code-ssh.mjs makes it).
  ProjectStore: {get: (_account, id) => workspaces[id] && {id, workspacePath: on(workspaces[id].hostId, workspaces[id].folder)}},
  settings: () => ({get: () => undefined}),
};
const refuseWith = (code, message) => new TRPCError({code, message});
const notified = [];
const hosting = createSshHosting({services, refuse: refuseWith, notify: (_account, sessionId) => notified.push(sessionId), key: (accountId, sessionId) => `${accountId}:${sessionId}`,
  run: onThisMac, hasGh: async () => true, prLinks: {}, watches: new Map(), startWatch: async (id, watch) => (watching.push({id, ...watch}), true), unwatch: () => {},
  locate: (accountId, sessionId) => card.locate(accountId, sessionId), fetch: bitbucket});
const card = createSshCard({
  accountProcedure,
  services,
  hosting,
  ssh: {
    // As ssh/index.ts decides: the Project's key names its bound folder.
    workspaceFor: (_account, project) => {
      const workspace = project && workspaces[project.id], key = identity.parseHostIdentity(project?.workspacePath);
      return workspace && key?.hostId === workspace.hostId && key.folder === workspace.folder ? workspace : undefined;
    },
    parseHostIdentity: identity.parseHostIdentity,
    storeFor: () => ({get: hostId => ({id: hostId})}),
    transport: {interactiveTerminalCommand: (profile, cwd) => ({file: '/usr/bin/ssh', args: ['-tt', profile.id, `cd ${cwd} && exec "\${SHELL:-/bin/sh}" -l`]})},
  },
  refuse: refuseWith,
  notify: (_account, sessionId) => notified.push(sessionId),
  receipt: (_ctx, _input, work) => work(),
  agentBusy: () => false,
  ownOf: async () => ({runs: [], preview: null, setup: null}),
  // The chat's runs on the host (code-ssh-runs.mjs), kept: started where and with what.
  runs: {start: async (_account, sessionId, root, place, script) => (started.push({sessionId, root, folder: place.folder, script}), {entry: {id: `run-${started.length}`}})},
});
const here = name => accountProcedure.input(session).query(() => `${name} on this Mac`);
// The namespace's own procedures, as code.mjs has them: each answers here unless the chat is on a host.
const names = ['status', 'changes', 'checkpoints', 'fileDiff', 'files', 'searchFiles', 'file', 'compare', 'openTargets', 'commitPreview', 'terminalSlots',
  'codeHost', 'hostIssues', 'issues', 'issueDetails', 'pullRequestLinks'];
const mutations = ['saveFile', 'commit', 'suggestCommit', 'gitAction', 'pullRequest', 'watchPullRequest', 'linkIssue'];
const router = t.router(card.dispatch({
  ...Object.fromEntries(names.map(name => [name, here(name)])),
  ...Object.fromEntries(mutations.map(name => [name, accountProcedure.input(session.passthrough()).mutation(() => `${name} on this Mac`)])),
  runScript: accountProcedure.input(session.extend({name: z.string()})).mutation(() => 'ran here'),
  accountWide: accountProcedure.query(() => 'no chat'),
}));
const call = t.createCallerFactory(router)({});
const input = (sessionId, more = {}) => ({accountId: 1, sessionId, ...more});
const settled = async sessionId => {
  for (let i = 0; i < 200 && !notified.includes(sessionId); i++) await new Promise(resolve => setTimeout(resolve, 10));
  notified.length = 0;
};

test('a chat on this Mac keeps its own procedures; a host chat\'s terminal and account-wide calls pass through', async () => {
  assert.equal(await call.status(input('here')), 'status on this Mac');
  assert.equal(await call.changes(input('here')), 'changes on this Mac');
  assert.equal(await call.terminalSlots(input('host')), 'terminalSlots on this Mac');
  assert.equal(await call.accountWide({accountId: 1}), 'no chat');
  assert.equal(card.terminalLaunch(1, chats.here), undefined);
  assert.deepEqual(card.terminalLaunch(1, chats.host), {file: '/usr/bin/ssh', args: ['-tt', 'devbox', `cd ${repo} && exec "\${SHELL:-/bin/sh}" -l`], folder: os.homedir(), cwd: repo});
});

test('the card connects first, then reads the repository on the host', async () => {
  const first = await call.status(input('host'));
  assert.equal(first.repo, false);
  assert.deepEqual(first.host, {state: 'connecting', name: 'devbox', path: repo});
  await settled('host');
  const status = await call.status(input('host'));
  assert.equal(status.repo, true);
  assert.equal(status.root, repo);
  assert.equal(status.branch, 'main');
  assert.equal(status.dirty, 3);
  assert.equal(status.host.state, 'connected');
  assert.equal(status.github, false);
  assert.equal(status.remote, null);
});

test('changes, diffs, files and file text come from the host', async () => {
  const changes = await call.changes(input('host'));
  assert.equal(changes.since, 'commit');
  assert.deepEqual(changes.files.toSorted((a, b) => a.path.localeCompare(b.path)), [
    {path: 'gone.txt', status: 'deleted', added: 0, removed: 1},
    {path: 'new file.ts', status: 'added', added: 1, removed: 0},
    {path: 'readme.md', status: 'modified', added: 1, removed: 0},
  ]);
  const diff = await call.fileDiff(input('host', {path: 'readme.md'}));
  assert.equal(diff.before, 'one\ntwo\n');
  assert.equal(diff.after, 'one\ntwo\nthree\n');
  assert.match(diff.diff, /\+three/);
  assert.deepEqual((await call.files(input('host'))).files, ['gone.txt', 'new file.ts', 'readme.md']);
  assert.equal((await call.searchFiles(input('host', {query: 'nft'}))).files[0].path, 'new file.ts');
  const file = await call.file(input('host', {path: 'readme.md'}));
  assert.equal(file.text, 'one\ntwo\nthree\n');
  assert.equal(file.writable, true);
  await assert.rejects(call.file(input('host', {path: '../outside'})), /isn’t in this chat’s repository/);
});

test('saving keeps a file changed since it was read, and writes on the host otherwise', async () => {
  const read = await call.file(input('host', {path: 'readme.md'}));
  writeFileSync(path.join(repo, 'readme.md'), 'one\ntwo\nthree\nfour\n');
  const conflict = await call.saveFile(input('host', {path: 'readme.md', text: 'mine\n', baseSha: read.sha}));
  assert.equal(conflict.conflict, true);
  assert.equal(conflict.text, 'one\ntwo\nthree\nfour\n');
  const saved = await call.saveFile(input('host', {path: 'readme.md', text: 'one\ntwo\nthree\n', baseSha: conflict.sha}));
  assert.equal(saved.conflict, undefined);
  assert.equal(readFileSync(path.join(repo, 'readme.md'), 'utf8'), 'one\ntwo\nthree\n');
});

test('a commit lands on the host with only the chosen files, and refuses a checkout that changed', async () => {
  const review = await call.commitPreview(input('host'));
  assert.equal(review.files.length, 3);
  writeFileSync(path.join(scratch, 'project', 'late.txt'), 'late\n');
  await assert.rejects(call.commit(input('host', {message: 'stale', scope: {all: true}, revision: review.revision})), /checkout changed/);
  rmSync(path.join(repo, 'late.txt'));
  const fresh = await call.commitPreview(input('host'));
  const {commit} = await call.commit(input('host', {message: 'Add the new file', scope: {paths: ['new file.ts', 'gone.txt']}, revision: fresh.revision}));
  assert.match(commit, /^[\da-f]{40}$/);
  assert.equal(sh('log', '-1', '--format=%s').trim(), 'Add the new file');
  assert.equal(sh('status', '--porcelain').trim(), 'M readme.md');
  assert.equal((await call.status(input('host'))).dirty, 1);
});

test('a commit message the model answers unreadably is the model\'s failure (Bad Gateway), not a server error', async () => {
  services.quickCompletion = async () => 'Sure! Here is a commit message.';
  try {
    const review = await call.commitPreview(input('host'));
    await assert.rejects(call.suggestCommit(input('host', {scope: {all: true}, revision: review.revision})),
      error => error.code === 'BAD_GATEWAY' && /couldn’t be read/.test(error.message));
  } finally { delete services.quickCompletion; }
});

test('what has no meaning on a host answers as a folder that is not a repository would, and never runs here', async () => {
  await assert.rejects(call.checkpoints(input('host')), error => error.code === 'PRECONDITION_FAILED' && /devbox/.test(error.message));
  await assert.rejects(call.runScript(input('host', {name: 'dev'})), error => error.code === 'NOT_FOUND', 'a script the host doesn’t have, never one here');
  assert.deepEqual(await call.compare(input('host')), {base: null, files: [], commits: []});
  assert.deepEqual(await call.openTargets(input('host')), {targets: []});
});

test('an unreachable host and a refused sign-in show ssh\'s own message, and Reconnect tries again', async () => {
  assert.equal((await call.status(input('down'))).host.state, 'connecting');
  await settled('down');
  assert.deepEqual((await call.status(input('down'))).host,
    {state: 'unreachable', name: 'far', path: '/srv/app', message: 'ssh: connect to host devbox port 22: Connection refused'});
  await call.status(input('locked'));
  await settled('locked');
  const locked = (await call.status(input('locked'))).host;
  assert.equal(locked.state, 'auth');
  assert.equal(locked.message, 'git@devbox: Permission denied (publickey).');
  const again = await call.sshChatReconnect(input('down'));
  assert.equal(again.host.state, 'unreachable');
});

test('a branch on GitHub: its pull request shows, pushes from the host, and opens through gh here with the repository named', async () => {
  await call.status(input('hub'));
  await settled('hub');
  const first = await call.status(input('hub'));
  assert.deepEqual([first.github, first.gh, first.base, first.aheadOfBase, first.remote], [true, true, 'main', 1, 'https://github.com/octo/trainer.git']);
  await settled('hub');
  const shown = await call.status(input('hub'));
  assert.equal(shown.pr.number, 7);
  assert.equal(shown.pr.state, 'open');
  assert.equal(await call.pullRequestLinks(input('hub')), 'pullRequestLinks on this Mac');

  const {pushed, prDraft} = await call.gitAction(input('hub', {action: 'create_pr'}));
  assert.equal(pushed, true);
  assert.equal(hub.run('--git-dir', hub.bare, 'rev-parse', 'feature').trim(), hub.run('rev-parse', 'HEAD').trim());
  assert.deepEqual([prDraft.title, prDraft.branch, prDraft.base, prDraft.repository, prDraft.login], ['Add the trainer', 'feature', 'main', 'github.com/octo/trainer', 'octo']);

  const made = await call.pullRequest(input('hub', {title: prDraft.title, body: 'Why', head: prDraft.head, reviewedBranch: 'feature', reviewedBase: 'main',
    reviewedRepository: prDraft.repository, reviewedHeadRepository: prDraft.headRepository, reviewedLogin: prDraft.login}));
  assert.deepEqual(made, {url: 'https://github.com/octo/trainer/pull/8', created: true});
  const create = asked.find(({command, args}) => command === 'gh' && args[1] === 'create');
  assert.deepEqual(create.args, ['pr', 'create', '--base', 'main', '--head', 'feature', '--title', 'Add the trainer', '--body', 'Why', '--repo', 'github.com/octo/trainer']);
  assert.deepEqual(chats.hub.toolState.code.pullRequest, {host: 'github.com', owner: 'octo', repository: 'trainer', number: 8});

  assert.deepEqual(await call.watchPullRequest(input('hub', {watch: true})), {watching: true});
  assert.deepEqual([watching[0].root, watching[0].number, watching[0].target.base.name], ['/', 7, 'trainer']);
  // The card's issue picker and links go through code.mjs's agent, which answers a host chat with its host's.
  assert.equal(await call.issues(input('hub')), 'issues on this Mac');
  const agent = routeAgent({linksOf: () => [], issueWrites: {}, forget: () => {}}, () => hosting);
  const {issues} = await agent.issues(1, 'hub');
  assert.deepEqual(issues, [{number: 3, title: 'Trainer leaks memory', url: 'https://github.com/octo/trainer/issues/3', state: 'OPEN', linked: false}]);
  assert.equal((await agent.setLink(1, 'hub', 3, true, 'user'))[0].repo, 'octo/trainer');
  // gh never runs in a folder of this Mac's (the host's path may not exist here, or be someone else's).
  assert.ok(asked.every(({cwd}) => cwd === '/'));
});

test('a branch on GitLab: the card reads its merge request and opens one through glab here', async () => {
  await call.status(input('lab'));
  await settled('lab');
  const status = await call.status(input('lab'));
  assert.deepEqual([status.github, status.base, status.aheadOfBase], [false, 'main', 1]);
  const reply = await call.codeHost(input('lab'));
  assert.deepEqual(reply.host, {kind: 'gitlab', host: 'gitlab.com', path: 'group/sub/app', url: 'https://gitlab.com/group/sub/app'});
  assert.deepEqual([reply.ready, reply.pr.number, reply.pr.state, reply.pr.checks], [true, 3, 'open', 'passing']);
  const made = await call.pullRequest(input('lab', {title: 'Lab change', body: 'Body'}));
  assert.deepEqual(made, {url: 'https://gitlab.com/group/sub/app/-/merge_requests/4', created: true});
  const post = asked.find(({command, args}) => command === 'glab' && args.includes('--method'));
  assert.ok(post.args.includes('source_branch=feature') && post.args.includes('target_branch=main'));
  assert.ok(asked.every(({cwd}) => cwd === '/'));
});

test('a host chat\'s agent reads, reviews and pushes its pull request and reads and drafts its issues, with gh here naming the repository', async () => {
  // A chat on this Mac keeps the agent on this Mac.
  const local = {pullRequest: async () => 'the agent on this Mac', linksOf: () => [], issueWrites: {}, forget: () => {}};
  const agent = routeAgent(local, () => hosting), asks = [], ask = async reason => { asks.push(reason); };
  assert.equal(await agent.pullRequest(1, 'here', {action: 'read'}, ask), 'the agent on this Mac');
  asked.length = 0;

  const read = await agent.pullRequest(1, 'hub', {action: 'read', number: 7}, ask);
  assert.match(read.text, /^Pull request #7 \(open\): Add the trainer/);
  assert.deepEqual(asked.find(({args}) => args[0] === 'pr' && args[1] === 'view').args.slice(-2), ['--repo', 'github.com/octo/trainer']);

  // Its fix: committed and pushed on the host, after the person's yes.
  writeFileSync(path.join(hub.folder, 'c.txt'), 'c\n');
  const pushed = await agent.pullRequest(1, 'hub', {action: 'push', message: 'Fix the leak', all: true}, ask);
  assert.match(asks.at(-1), /^Commit 1 changed file and push feature:\nFix the leak/);
  assert.equal(hub.run('log', '-1', '--format=%s').trim(), 'Fix the leak');
  assert.equal(hub.run('--git-dir', hub.bare, 'rev-parse', 'feature').trim(), hub.run('rev-parse', 'HEAD').trim());
  assert.equal(pushed.details.commit, hub.run('rev-parse', 'HEAD').trim());

  // The review dialog: the pull request's revision and files, through GitHub's API.
  const review = await agent.reviewInApp(1, 'hub', {number: 7});
  assert.deepEqual([review.revision.head, review.revision.base, review.files], [SHA, BASE_SHA, [{path: 'b.txt', status: 'added'}]]);

  // Issues: the agent's read and list, and the card's draft of an edit.
  assert.match((await agent.issue(1, 'hub', {action: 'read', number: 3}, ask)).text, /^Issue #3 \(open\): Trainer leaks memory/);
  assert.match((await agent.issue(1, 'hub', {action: 'list'}, ask)).text, /^#3 Trainer leaks memory/);
  const detail = await agent.issueWrites.detail(1, 'hub', 3);
  assert.deepEqual([detail.id, detail.body], ['I_3', 'It grows.']);
  assert.equal(await call.issueDetails(input('hub', {number: 3})), 'issueDetails on this Mac', 'code.mjs answers it, with the routed agent');
  assert.ok(asked.every(({cwd}) => cwd === '/'));
});

test('a branch on Bitbucket: its pull request, issues and a new one through Bitbucket\'s API with git\'s login here', async () => {
  await call.status(input('bucket'));
  await settled('bucket');
  const reply = await call.codeHost(input('bucket'));
  assert.deepEqual(reply.host, {kind: 'bitbucket', host: 'bitbucket.org', path: 'team/app', url: 'https://bitbucket.org/team/app'});
  assert.deepEqual([reply.ready, reply.pr.number, reply.pr.state, reply.pr.title], [true, 5, 'open', 'Bucket change']);
  const {issues} = await call.hostIssues(input('bucket'));
  assert.deepEqual(issues.map(({number, title, linked}) => [number, title, linked]), [[2, 'Bucket bug', false]]);
  const made = await call.pullRequest(input('bucket', {title: 'Bucket change', body: 'Body'}));
  assert.deepEqual(made, {url: 'https://bitbucket.org/team/app/pull-requests/6', created: true});
  const post = fetched.find(({method}) => method === 'POST');
  assert.deepEqual([post.url, post.body.source.branch.name, post.body.destination.branch.name], ['https://api.bitbucket.org/2.0/repositories/team/app/pullrequests', 'feature', 'main']);
  assert.ok(asked.filter(({command}) => command === 'git').every(({cwd, args}) => cwd === '/' && args.includes('credential')));
});

test('a host chat\'s scripts are its repository\'s there, and a script\'s button runs it on the host', async () => {
  writeFileSync(path.join(repo, 'package.json'), JSON.stringify({scripts: {build: 'tsc', dev: 'vite', lint: 'eslint .'}}));
  writeFileSync(path.join(repo, 'pnpm-lock.yaml'), '');
  writeFileSync(path.join(repo, 'aux.json'), JSON.stringify({scripts: [{name: 'lint', command: 'ruff check .', runOnWorktreeCreate: true}]}));
  try {
    const status = await call.status(input('host'));
    assert.deepEqual(status.scripts.map(({name, command, runner}) => [name, command, runner]),
      [['lint', 'ruff check .', 'shell'], ['dev', 'vite', 'pnpm'], ['build', 'tsc', 'pnpm']], 'aux.json first, then package.json through the lockfile’s manager');
    assert.equal(status.setupScript, 'lint');
    assert.deepEqual(await call.runScript(input('host', {name: 'dev'})), {id: 'run-1'});
    assert.deepEqual(started, [{sessionId: 'host', root: on('devbox', repo), folder: repo, script: {name: 'dev', command: 'vite', runner: 'pnpm'}}]);
    await assert.rejects(call.runScript(input('host', {name: 'missing'})), /No script named missing/);
    assert.equal(await call.runScript(input('here', {name: 'dev'})), 'ran here', 'a chat on this Mac runs its own');
  } finally {
    for (const file of ['package.json', 'pnpm-lock.yaml', 'aux.json']) rmSync(path.join(repo, file));
  }
});

test('a host chat whose CLI is missing or signed out on the host says so on its card, with the one thing to do', async () => {
  const stands = {state: 'signed-out', action: {kind: 'sign-in', command: 'claude auth login'}}, asked = [];
  Object.assign(services, {
    cliIdOf: async provider => (provider === 'claude-code' ? 'claude' : undefined),
    hostAgents: {on: (_account, project, ids) => (asked.push([project.id, ids]), {host: {id: 'devbox', name: 'devbox'}, agents: Promise.resolve(ids.map(id => ({id, product: 'Claude Code', ...stands})))})},
  });
  chats.host.model = {provider: 'claude-code', modelId: 'claude-sonnet'};
  try {
    await settled('host');
    const status = await call.status(input('host'));
    assert.equal(status.repo, true, 'the repository still reads');
    assert.deepEqual(status.agent, {id: 'claude', product: 'Claude Code', state: 'signed-out', action: {kind: 'sign-in', command: 'claude auth login'}, projectId: 'up', host: 'devbox'});
    assert.deepEqual(asked.at(-1), ['up', ['claude']], 'only the chat\'s own CLI is asked about');
    Object.assign(stands, {state: 'ready', action: undefined});
    assert.equal((await call.status(input('host'))).agent, undefined, 'ready: nothing to say');
    // A chat on Aux's own models has no CLI to check.
    chats.host.model = {provider: 'anthropic', modelId: 'claude-sonnet'};
    asked.length = 0;
    assert.equal((await call.status(input('host'))).agent, undefined);
    assert.deepEqual(asked, []);
  } finally {
    delete services.cliIdOf;
    delete services.hostAgents;
    delete chats.host.model;
  }
});

test('transactional SSH commit: rejected pre-commit leaves staging untouched, hook edits land, renames/untracked work, concurrent branch move rejected (D5)', async () => {
  const txDir = path.join(scratch, 'tx-repo');
  mkdirSync(txDir);
  const txGit = (...args) => execFileSync('git', args, {cwd: txDir, encoding: 'utf8'});
  txGit('init', '-q', '-b', 'main');
  txGit('config', 'user.email', 'test@example.com');
  txGit('config', 'user.name', 'Test');
  writeFileSync(path.join(txDir, 'staged.txt'), 'v1\n');
  writeFileSync(path.join(txDir, 'target.txt'), 'old\n');
  writeFileSync(path.join(txDir, 'rename-me.txt'), 'move-content\n');
  txGit('add', '-A');
  txGit('commit', '-q', '-m', 'init');

  // Register isolated workspace and chat for txDir.
  workspaces.tx = remote.createRemoteWorkspace({shell: remote.localShell(), folder: txDir, label: 'devbox', hostId: 'tx'});
  chats.tx = {id: 'tx', projectId: 'tx', cwd: on('tx', txDir)};
  await call.status(input('tx'));
  await settled('tx');

  // Also verify SSH saveFile with tri-state baseSha: null conflicts on existing file without overwriting.
  const nullConflict = await call.saveFile(input('tx', {path: 'target.txt', text: 'overwrite\n', baseSha: null}));
  assert.equal(nullConflict.conflict, true);
  assert.equal(readFileSync(path.join(txDir, 'target.txt'), 'utf8'), 'old\n');

  // Create partial staging in staged.txt (staged v2, working tree v3), plus modified target.txt and untracked extra.txt.
  writeFileSync(path.join(txDir, 'staged.txt'), 'v2-staged\n');
  txGit('add', 'staged.txt');
  writeFileSync(path.join(txDir, 'staged.txt'), 'v3-working\n');
  writeFileSync(path.join(txDir, 'target.txt'), 'new\n');
  writeFileSync(path.join(txDir, 'extra.txt'), 'brand-new\n');

  const hooksDir = path.join(txDir, '.git', 'hooks');
  const preCommit = path.join(hooksDir, 'pre-commit');
  const headBefore = txGit('rev-parse', 'HEAD').trim();
  const indexTreeBefore = txGit('write-tree').trim();
  const statusBefore = txGit('status', '--porcelain');

  // A failed copy of the real index must never turn an existing checkout into an empty index.
  const capture = workspaces.tx.capture;
  const beforeCopy = await call.commitPreview(input('tx'));
  for (const target of ['snap', 'index']) {
    workspaces.tx.capture = (file, args, options) => {
      if (args[2] !== 'aux-commit') return capture(file, args, options);
      const failCopy = `cp() { if [ "$3" = "$d/${target}" ]; then echo 'copy failed' >&2; return 1; fi; command cp "$@"; }`;
      return capture(file, ['-c', failCopy + '\n' + args[1], ...args.slice(2)], options);
    };
    try {
      await assert.rejects(call.commit(input('tx', {message: 'failed index copy', scope: {paths: ['target.txt']},
        revision: beforeCopy.revision})), /copy failed/);
    } finally {
      workspaces.tx.capture = capture;
    }
    assert.equal(txGit('rev-parse', 'HEAD').trim(), headBefore);
    assert.equal(txGit('write-tree').trim(), indexTreeBefore);
    assert.equal(txGit('status', '--porcelain'), statusBefore);
  }

  // 1. Rejected pre-commit hook must leave HEAD, index tree, partial staging, and working bytes intact.
  writeFileSync(preCommit, '#!/bin/sh\necho "lint rejected" >&2\nexit 1\n', {mode: 0o755});
  const review1 = await call.commitPreview(input('tx'));
  await assert.rejects(
    call.commit(input('tx', {message: 'should fail', scope: {paths: ['target.txt', 'extra.txt']}, revision: review1.revision})),
    /lint rejected/,
  );
  assert.equal(txGit('rev-parse', 'HEAD').trim(), headBefore);
  assert.equal(txGit('write-tree').trim(), indexTreeBefore, 'real index tree must be unchanged after rejected hook');
  assert.equal(txGit('status', '--porcelain'), statusBefore, 'partial staging and untracked state must be preserved');
  assert.equal(readFileSync(path.join(txDir, 'staged.txt'), 'utf8'), 'v3-working\n');
  assert.equal(txGit('show', ':staged.txt'), 'v2-staged\n');

  // 2. Successful pre-commit hook that formats and stages target.txt lands in the commit while preserving staged.txt's partial staging.
  writeFileSync(preCommit, '#!/bin/sh\nprintf "formatted\\n" > target.txt\ngit add target.txt\n', {mode: 0o755});
  const review2 = await call.commitPreview(input('tx'));
  const {commit: c1} = await call.commit(input('tx', {message: 'target + untracked', scope: {paths: ['target.txt', 'extra.txt']}, revision: review2.revision}));
  assert.match(c1, /^[\da-f]{40}$/);
  assert.equal(txGit('show', `${c1}:target.txt`), 'formatted\n', 'hook-formatted content must be included in commit');
  assert.equal(txGit('show', ':target.txt'), 'formatted\n', 'selected file matches the hook-edited commit in the index');
  assert.equal(txGit('show', `${c1}:extra.txt`), 'brand-new\n', 'untracked selected file must be committed');
  assert.equal(txGit('show', `${c1}:staged.txt`), 'v1\n', 'unselected partially-staged file must NOT be committed');
  assert.equal(txGit('show', ':staged.txt'), 'v2-staged\n', 'partial staging in real index must survive');
  assert.equal(readFileSync(path.join(txDir, 'staged.txt'), 'utf8'), 'v3-working\n');

  // 3. Rename commits cleanly without disturbing staged.txt.
  rmSync(preCommit);
  rmSync(path.join(txDir, 'rename-me.txt'));
  writeFileSync(path.join(txDir, 'renamed.txt'), 'move-content\n');
  // Git permits a commit at a rebase edit stop. The presence of the rebase
  // metadata alone must not remove that ability on a remote checkout.
  mkdirSync(path.join(txDir, '.git', 'rebase-merge'));
  const review3 = await call.commitPreview(input('tx'));
  const {commit: c2} = await call.commit(input('tx', {message: 'rename file', scope: {paths: ['renamed.txt']}, revision: review3.revision}));
  assert.equal(txGit('show', `${c2}:renamed.txt`), 'move-content\n');
  assert.equal(txGit('show', ':staged.txt'), 'v2-staged\n');

  // 4. Concurrent branch advance during pre-commit is rejected by reference-transaction without corrupting index.
  writeFileSync(path.join(txDir, 'concurrent.txt'), 'hello\n');
  const review4 = await call.commitPreview(input('tx'));
  const headBeforeRace = txGit('rev-parse', 'HEAD').trim();
  const treeBeforeRace = txGit('write-tree').trim();
  // Hook advances main to a side commit while Aux's commit is in flight.
  writeFileSync(preCommit, `#!/bin/sh
side=$(git commit-tree HEAD^{tree} -p HEAD -m "concurrent move")
git update-ref refs/heads/main "$side"
`, {mode: 0o755});
  await assert.rejects(
    call.commit(input('tx', {message: 'raced commit', scope: {paths: ['concurrent.txt']}, revision: review4.revision})),
    /branch changed|cannot lock ref/,
  );
  assert.notEqual(txGit('rev-parse', 'HEAD').trim(), headBeforeRace);
  assert.equal(txGit('log', '-1', '--format=%s').trim(), 'concurrent move');
  assert.equal(txGit('write-tree').trim(), treeBeforeRace, 'real index must stay untouched when reference-transaction rejects');
  rmSync(preCommit);
});
