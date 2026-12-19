// SSH Projects, round 2: Verify-on-Stop, file previews, the GitHub inbox, GitHub routines and the
// match of a GitHub task, for a Project on a host. The host is this Mac's `/bin/sh` (`localShell`); the folder the
// Project names on it is a temp folder, and a same-named folder here is never what is read.
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {after, test} from 'node:test';

const remote = await import(new URL('../src/ssh/remote-workspace.ts', import.meta.url).href);
const identity = await import(new URL('../src/ssh/identity.ts', import.meta.url).href);
const place = await import(new URL('../src/ssh/host-place.ts', import.meta.url).href);
const verify = await import(new URL('../src/engine/verify-on-stop.ts', import.meta.url).href);
const {createProjectPlaces} = await import(new URL('../../../vendor/aux-daemon/namespaces/code-project-place.mjs', import.meta.url).href);
const {createGitHubInbox} = await import(new URL('../../../vendor/aux-daemon/namespaces/code-github-inbox.mjs', import.meta.url).href);
const {createGitHubRoutineTriggers} = await import(new URL('../../../vendor/aux-daemon/namespaces/code-github-routines.mjs', import.meta.url).href);
const {githubFetchRemote} = await import(new URL('../../../vendor/aux-daemon/namespaces/code-github.mjs', import.meta.url).href);
const {git} = await import(new URL('../../../vendor/aux-daemon/namespaces/code-git.mjs', import.meta.url).href);

const scratch = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'aux-host-features-')));
after(() => rmSync(scratch, {recursive: true, force: true}));
const onHost = folder => remote.createRemoteWorkspace({shell: remote.localShell(), folder, label: 'devbox', hostId: 'devbox'});
/** A host that refuses the connection, as ssh says it. */
const unreachable = folder => remote.createRemoteWorkspace({folder, label: 'far', hostId: 'far',
  shell: {...remote.localShell(), argv: () => ({file: '/bin/sh', args: ['-c', `printf '%s\\n' 'ssh: connect to host far port 22: Connection refused' >&2; exit 255`]})}});

test('Verify-on-Stop on a host reads the folder\'s manifests there and runs its checks there, with their outcome', async () => {
  const folder = path.join(scratch, 'verify');
  mkdirSync(folder, {recursive: true});
  writeFileSync(path.join(folder, 'package.json'), JSON.stringify({scripts: {typecheck: 'tsc', test: 'node --test'}}));
  writeFileSync(path.join(folder, 'pnpm-lock.yaml'), '');
  const workspace = onHost(folder), there = place.hostVerifyPlace(workspace, folder);
  const markers = await there.markers();
  assert.deepEqual(verify.commandsFromMarkers(markers), ['pnpm run typecheck', 'pnpm test']);
  assert.deepEqual(verify.commandsFromMarkers(markers), verify.detectVerificationCommands(folder), 'the same checks as for the folder here');
  assert.deepEqual(await place.hostVerifyPlace(workspace, path.join(scratch, 'missing')).markers(), {isDirectory: false, files: new Set()});

  // Each check runs in the folder, in the login shell, with CI set.
  const passed = await there.run('test "$(pwd -P)" = "$PWD" && test "$CI" = true && printf "in %s\\n" "$PWD"', {timeoutMs: 20_000});
  assert.deepEqual([passed.passed, passed.exitCode, passed.summary], [true, 0, `in ${folder}`]);
  const failed = await there.run('echo broke >&2; exit 3', {timeoutMs: 20_000});
  assert.deepEqual([failed.passed, failed.exitCode, failed.summary], [false, 3, 'broke']);
  const slow = await there.run('sleep 30', {timeoutMs: 600});
  assert.deepEqual([slow.passed, slow.timedOut], [false, true]);

  const evidence = await verify.runVerifyOnStop({turnId: 't1', cwd: folder, place: there,
    config: verify.normalizeVerifyConfig({enabled: true, commands: ['true', 'false']})});
  assert.deepEqual([evidence.passed, evidence.checks.map(check => check.passed)], [false, [true, false]]);
  // A host that can't be reached fails its checks with ssh's own words.
  const down = await place.hostVerifyPlace(unreachable(folder), folder).run('true', {timeoutMs: 10_000}).catch(error => ({error: error.message}));
  assert.match(JSON.stringify(down), /Connection refused/);
});

test('a host file is stamped only inside the Project\'s folder, and copied here streamed', async () => {
  const folder = path.join(scratch, 'preview'), outside = path.join(scratch, 'outside.txt');
  mkdirSync(path.join(folder, 'docs'), {recursive: true});
  writeFileSync(path.join(folder, 'notes.md'), '# Notes\n');
  writeFileSync(outside, 'secret');
  symlinkSync(outside, path.join(folder, 'escape.txt'));
  const workspace = onHost(folder);
  const stamp = await place.hostFileStamp(workspace, folder, path.join(folder, 'notes.md'));
  assert.deepEqual([stamp.path, stamp.size, stamp.directory, stamp.mtime > 0], [path.join(folder, 'notes.md'), 8, false, true]);
  assert.equal((await place.hostFileStamp(workspace, folder, path.join(folder, 'docs'))).directory, true);
  assert.equal(await place.hostFileStamp(workspace, folder, path.join(folder, 'escape.txt')), null, 'a link out of the folder');
  assert.equal(await place.hostFileStamp(workspace, folder, path.join(folder, 'gone.md')), null);
  const big = Buffer.alloc(3 * 1024 * 1024 + 7, 'a');
  writeFileSync(path.join(folder, 'big.bin'), big);
  const to = path.join(scratch, 'copy.bin');
  await place.copyFromHost(workspace, path.join(folder, 'big.bin'), to);
  assert.ok(readFileSync(to).equals(big));
  await assert.rejects(place.copyFromHost(unreachable(folder), path.join(folder, 'notes.md'), path.join(scratch, 'never')), /Connection refused/);
});

/** A repository on the "host" whose remotes name GitHub. */
const repository = (name, remotes) => {
  const folder = path.join(scratch, name);
  execFileSync('git', ['init', '--quiet', folder]);
  for (const [remote, url] of Object.entries(remotes)) execFileSync('git', ['-C', folder, 'remote', 'add', remote, url]);
  return folder;
};

/** The SSH runtime as code.mjs reaches it: a Project is on its host when its key names the bound folder. */
const sshOf = workspaces => ({
  parseHostIdentity: identity.parseHostIdentity,
  workspaceFor: (_account, project) => {
    const key = identity.parseHostIdentity(project?.workspacePath), workspace = key && workspaces[key.hostId];
    return workspace && workspace.folder === key.folder ? workspace : undefined;
  },
});

test('the GitHub inbox reads a host Project\'s remotes on its host and asks GitHub from here, never in a folder here', async () => {
  const trainer = repository('trainer', {origin: 'https://github.com/octo/trainer'});
  const workspaces = {devbox: onHost(trainer), far: unreachable('/srv/app')};
  const projects = [
    {id: 'trainer', name: 'Trainer', workspacePath: identity.hostIdentity('devbox', trainer)},
    {id: 'down', name: 'Down', workspacePath: identity.hostIdentity('far', '/srv/app')},
    {id: 'gone', name: 'Gone', workspacePath: identity.hostIdentity('removed', '/srv/app')},
  ];
  const saved = {githubInbox: {projectIds: ['trainer', 'down', 'gone'], view: 'reviews'}};
  const services = {settings: () => ({get: key => saved[key]}), ProjectStore: {list: () => projects, get: (_account, id) => projects.find(project => project.id === id)}};
  const calls = [];
  const run = async (command, args, {cwd}) => {
    calls.push({command, args, cwd});
    if (args[1] === '--hostname') return {code: 0, stdout: JSON.stringify({html_url: 'https://github.com/octo/trainer', full_name: 'octo/trainer', node_id: 'R1'}), stderr: ''};
    const repo = {id: 'R1', nameWithOwner: 'octo/trainer'};
    return {code: 0, stderr: '', stdout: JSON.stringify({data: {viewer: {id: 'V', login: 'octo'}, repository: repo, search: {pageInfo: {hasNextPage: false}, nodes: [
      {__typename: 'PullRequest', id: 'PR7', number: 7, title: 'Add the trainer', url: 'https://github.com/octo/trainer/pull/7', state: 'OPEN', isDraft: false, repository: repo}]}}})};
  };
  const placeOf = createProjectPlaces({git, ssh: sshOf(workspaces)});
  const inbox = createGitHubInbox({services, git, run, placeOf, refuse: (code, message) => Object.assign(Error(message), {code}),
    github: {accountOf: () => null, environment: async () => ({})}, prLinks: {snapshot: () => () => []}});
  const [found, down, gone] = await inbox.items(1, 'reviews');
  assert.deepEqual([found.repository, found.rows.map(row => row.number)], ['octo/trainer', [7]]);
  assert.deepEqual([down.error, gone.error], ['host', 'host']);
  assert.ok(calls.length && calls.every(call => call.command === 'gh' && call.cwd === '/'), 'gh runs here, in no repository');
});

test('a GitHub routine arms on a host Project\'s repository, and a GitHub task matches a host Project by its host\'s remotes', async () => {
  const lab = repository('lab', {upstream: 'https://github.com/octo/lab'});
  const project = {id: 'lab', workspacePath: identity.hostIdentity('devbox', lab)};
  const placeOf = createProjectPlaces({git, ssh: sshOf({devbox: onHost(lab)})});
  let rule;
  const services = {
    ProjectStore: {get: () => project},
    githubRoutines: {get: () => ({id: 'r', projectId: 'lab', status: 'active', metadata: {githubTrigger: rule}}), save: (_a, _r, saved) => { rule = saved; }, rules: () => ({r: rule})},
  };
  const cwds = [];
  const run = async (_command, _args, {cwd}) => (cwds.push(cwd), {code: 0, stderr: '', stdout: JSON.stringify({html_url: 'https://github.com/octo/lab', full_name: 'octo/lab', node_id: 'R2', id: 2})});
  const github = {accountOf: () => null, environment: async () => ({}), pinEnvironment: async (_root, env) => env, viewer: async () => 'octo'};
  const routines = createGitHubRoutineTriggers({services, github, git, run, placeOf, refuse: (code, message) => Object.assign(Error(message), {code})});
  assert.deepEqual((await routines.save(1, 'r', {kind: 'check', outcome: 'failure'})).trigger.repository, 'octo/lab');
  assert.deepEqual([rule.root, rule.configuredRepository, cwds], [project.workspacePath, 'octo/lab', ['/']]);
  assert.equal(await routines.current(1, rule), true);

  const lost = {id: 'lost', workspacePath: identity.hostIdentity('far', '/srv/app')};
  const unreachablePlaces = createProjectPlaces({git, ssh: sshOf({far: unreachable('/srv/app')})});
  const refused = createGitHubRoutineTriggers({services: {...services, ProjectStore: {get: () => lost}}, github, git, run, placeOf: unreachablePlaces,
    refuse: (code, message) => Object.assign(Error(message), {code})});
  await assert.rejects(refused.save(1, 'r', {kind: 'check'}), {code: 'PRECONDITION_FAILED', message: /Couldn’t reach far/});

  const {root, git: hostGit} = placeOf(1, project);
  assert.equal(await githubFetchRemote(root, {host: 'github.com', owner: 'octo', name: 'lab'}, hostGit), 'upstream');
});

// ── SSH Projects, a host file in the Files editor: begin ──
test('a host Project\'s file opens in the Files editor read and saved on its host, with a change made there kept', async () => {
  const {initTRPC} = await import('@trpc/server');
  const {z} = await import(new URL('../../../vendor/aux-daemon/own-layer/packages/zod.mjs', import.meta.url).href);
  const {create} = await import(new URL('../../../vendor/aux-daemon/namespaces/projects.mjs', import.meta.url).href);
  const {textSha} = await import(new URL('../../../vendor/aux-daemon/namespaces/code-files.mjs', import.meta.url).href);
  const folder = path.join(scratch, 'editor'), here = path.join(scratch, 'editor-here');
  mkdirSync(folder, {recursive: true});
  mkdirSync(here, {recursive: true});
  writeFileSync(path.join(folder, 'train.py'), 'print("one")\n');
  writeFileSync(path.join(folder, 'model.bin'), Buffer.from([1, 0, 2]));
  writeFileSync(path.join(folder, 'huge.log'), 'x'.repeat(600 * 1024));
  writeFileSync(path.join(here, 'train.py'), 'a copy here\n');
  const workspaces = {devbox: onHost(folder), far: unreachable(folder)}, notified = [];
  let duringFormat;
  const projects = {
    trainer: {id: 'trainer', workspacePath: identity.hostIdentity('devbox', folder)},
    down: {id: 'down', workspacePath: identity.hostIdentity('far', folder)},
    local: {id: 'local', workspacePath: here},
  };
  const t = initTRPC.create(), accountProcedure = t.procedure.input(z.object({accountId: z.number()})).use(({input, next}) => next({ctx: {accountId: input.accountId}}));
  const services = {
    projectSchema: z.object({icon: z.string(), color: z.string()}), ProjectStore: {get: (_, id) => projects[id]}, notifyAgentFileChange: accountId => notified.push(accountId),
    isHostFolder: identity.isHostIdentity,
    hostFolder: (_, project) => {
      const key = identity.parseHostIdentity(project.workspacePath), workspace = key && workspaces[key.hostId];
      // Format on save, held open by a test to stand for a slow formatter while the agent writes.
      return workspace && {...workspace, editor: {...workspace.editor, formatOnSave: async (root, file, text) => (await duringFormat?.(file), workspace.editor.formatOnSave(root, file, text))}};
    },
  };
  // The namespace's skills, made beside its Projects, are not asked here: their schemas are any object.
  const skills = new Proxy({}, {get: (_, key) => String(key).endsWith('Schema') ? z.object({}) : undefined});
  const caller = t.createCallerFactory(t.router(create({accountProcedure, stateDb: () => undefined, projects: services, skills})))({});
  const read = (projectId, file) => caller.hostFile({accountId: 1, projectId, path: file});

  const file = await read('trainer', 'train.py');
  assert.deepEqual(file, {path: 'train.py', size: 13, binary: false, text: 'print("one")\n', sha: textSha('print("one")\n'), writable: true}, 'the host\'s file, never the copy here');
  assert.deepEqual(await read('trainer', 'model.bin'), {path: 'model.bin', size: 3, binary: true, text: null});
  assert.deepEqual(await read('trainer', 'huge.log'), {path: 'huge.log', size: 600 * 1024, tooLarge: true, text: null});
  assert.deepEqual(await read('trainer', 'gone.txt'), {path: 'gone.txt', missing: true, text: null});
  await assert.rejects(read('trainer', '../outside.txt'), /isn’t in this Project’s folder/);

  // Saved there, over the file it was read as; a change made on the host meanwhile is a conflict, not overwritten.
  assert.deepEqual(await caller.saveHostFile({accountId: 1, projectId: 'trainer', path: 'train.py', text: 'print("two")\n', baseSha: file.sha}),
    {path: 'train.py', sha: textSha('print("two")\n')});
  assert.equal(readFileSync(path.join(folder, 'train.py'), 'utf8'), 'print("two")\n');
  assert.equal(readFileSync(path.join(here, 'train.py'), 'utf8'), 'a copy here\n');
  writeFileSync(path.join(folder, 'train.py'), 'print("theirs")\n');
  assert.deepEqual(await caller.saveHostFile({accountId: 1, projectId: 'trainer', path: 'train.py', text: 'print("mine")\n', baseSha: textSha('print("two")\n')}),
    {path: 'train.py', conflict: true, sha: textSha('print("theirs")\n'), text: 'print("theirs")\n'});
  assert.equal(readFileSync(path.join(folder, 'train.py'), 'utf8'), 'print("theirs")\n');
  // The Project's own instructions, saved here, are read again by its chats.
  await caller.saveHostFile({accountId: 1, projectId: 'trainer', path: 'MEMORY.md', text: '# Notes\n'});
  assert.deepEqual(notified, [1]);

  // A change made on the host while the save formats (the agent's edit) is a conflict too: the host checks right before
  // its rename, after formatting.
  duringFormat = file => writeFileSync(file, 'print("agent")\n');
  const racing = await read('trainer', 'train.py');
  assert.deepEqual(await caller.saveHostFile({accountId: 1, projectId: 'trainer', path: 'train.py', text: 'print("mine")\n', baseSha: racing.sha}),
    {path: 'train.py', conflict: true, sha: textSha('print("agent")\n'), text: 'print("agent")\n'});
  assert.equal(readFileSync(path.join(folder, 'train.py'), 'utf8'), 'print("agent")\n', 'the agent\'s edit kept');
  duringFormat = undefined;

  // A file that isn't UTF-8 opens read only, shown, and a save never rewrites its bytes.
  const latin1 = Buffer.from('caf\xe9 na\xefve\n', 'latin1');
  writeFileSync(path.join(folder, 'notes.txt'), latin1);
  const opened = await read('trainer', 'notes.txt');
  assert.equal(opened.notUtf8, true);
  assert.equal(opened.writable, false);
  assert.equal(opened.text, 'caf\ufffd na\ufffdve\n');
  await assert.rejects(caller.saveHostFile({accountId: 1, projectId: 'trainer', path: 'notes.txt', text: `${opened.text}more\n`, baseSha: opened.sha}), /not valid UTF-8/);
  assert.deepEqual(readFileSync(path.join(folder, 'notes.txt')), latin1);
  // A byte-order mark is kept: the text the editor saves round-trips to the same bytes.
  writeFileSync(path.join(folder, 'bom.txt'), '\ufeffhello\n');
  const bom = await read('trainer', 'bom.txt');
  await caller.saveHostFile({accountId: 1, projectId: 'trainer', path: 'bom.txt', text: `${bom.text}more\n`, baseSha: bom.sha});
  assert.equal(readFileSync(path.join(folder, 'bom.txt'), 'utf8'), '\ufeffhello\nmore\n');

  // A link in the folder that leads out of it is neither opened nor written through.
  writeFileSync(path.join(scratch, 'dotfile'), 'outside\n');
  symlinkSync(path.join(scratch, 'dotfile'), path.join(folder, 'linked.md'));
  symlinkSync(scratch, path.join(folder, 'up'));
  await assert.rejects(read('trainer', 'linked.md'), /isn’t in this Project’s folder/);
  await assert.rejects(caller.saveHostFile({accountId: 1, projectId: 'trainer', path: 'linked.md', text: 'rewritten\n'}), /isn’t in this Project’s folder/);
  await assert.rejects(caller.saveHostFile({accountId: 1, projectId: 'trainer', path: 'up/new/made.md', text: 'rewritten\n'}), /isn’t in this Project’s folder/);
  assert.equal(readFileSync(path.join(scratch, 'dotfile'), 'utf8'), 'outside\n');
  assert.equal(existsSync(path.join(scratch, 'new')), false, 'no folder made outside');

  // A host that can't be reached says so in ssh's words; a Project on this Mac opens its files in their own apps.
  await assert.rejects(read('down', 'train.py'), error => error.code === 'PRECONDITION_FAILED' && /Connection refused/.test(error.message));
  await assert.rejects(read('local', 'train.py'), error => error.code === 'PRECONDITION_FAILED' && /on this Mac/.test(error.message));
});
// ── SSH Projects, a host file in the Files editor: end ──
