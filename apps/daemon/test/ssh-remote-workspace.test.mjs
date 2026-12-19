// SSH Projects: the remote workspace's quoting, files and commands, run against this Mac's
// `/bin/sh` in place of a host (no sshd needed), and the file tools reaching a host through it.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, chmodSync, symlinkSync, writeFileSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {after, test} from 'node:test';

const remote = await import(new URL('../src/ssh/remote-workspace.ts', import.meta.url).href);
const files = await import(new URL('../src/tools/files.ts', import.meta.url).href);
const patch = await import(new URL('../src/tools/patch.ts', import.meta.url).href);
const identity = await import(new URL('../src/ssh/identity.ts', import.meta.url).href);

const scratch = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'aux-remote-')));
after(() => rmSync(scratch, {recursive: true, force: true}));

// A folder name with a space, both quotes, a `$`, a backslash and non-ASCII letters.
const awkward = path.join(scratch, `it's a "bad" $HOME \\ földer ✓`);
mkdirSync(awkward, {recursive: true});

const workspace = () => remote.createRemoteWorkspace({shell: remote.localShell(), folder: awkward, label: 'test host'});

/** Runs a prepared command the way the toolset launches one: the ssh client's argv, its input kept open. */
function launch({file, args}, {input} = {}) {
  const child = spawn(file, args, {stdio: ['pipe', 'pipe', 'pipe']});
  let stdout = '', stderr = '';
  child.stdout.on('data', chunk => stdout += chunk);
  child.stderr.on('data', chunk => stderr += chunk);
  if (input !== undefined) child.stdin.end(input);
  const done = new Promise(resolve => child.on('close', code => resolve({code, stdout, stderr})));
  return {child, done};
}

test('connecting learns the folder\'s real path and a login PATH; a missing folder is its own failure', async () => {
  const facts = await workspace().ready();
  assert.equal(facts.root, awkward);
  assert.ok(facts.path.includes('/'));
  const missing = remote.createRemoteWorkspace({shell: remote.localShell(), folder: path.join(scratch, 'nope'), label: 'test host'});
  await assert.rejects(missing.ready(), error => error.failure?.kind === 'folder');
});

test('a command keeps its arguments exact through the host shell, in a folder with any name, and its exit code', async () => {
  const space = workspace();
  await space.ready();
  const args = ['a b', "it's", '"quoted"', '$HOME', 'back\\slash', 'ünïcödé ✓', '', '*'];
  const {done} = launch(space.command({file: '/usr/bin/printf', args: ['[%s]\\n', ...args], cwd: awkward}));
  const {code, stdout} = await done;
  assert.equal(code, 0);
  assert.equal(stdout, args.map(arg => `[${arg}]\n`).join(''));
  const pwd = await launch(space.command({file: '/bin/bash', args: ['-c', 'pwd; exit 7'], cwd: awkward})).done;
  assert.equal(pwd.code, 7);
  assert.equal(pwd.stdout.trim(), awkward);
});

test('only the command needs a new process group, not its input watcher', async () => {
  // Record the group from inside the watcher before it reads from the connection. A separate sh
  // reports its own $$ even when the outer shell keeps the parent's $$ in a background function.
  const probe = `ps -o pgid= -p "$$"
cat() { /bin/sh -c 'ps -o pgid= -p "$$"' > watcher-pgid; command cat; }`;
  const script = remote.commandScript(['sh', '-c', `until [ -s watcher-pgid ]; do sleep 0.05; done
cat watcher-pgid
ps -o pgid= -p "$$"
echo "diagnostic from the command" >&2
exit 7`], {cwd: awkward});
  const result = await remote.runOnHost(remote.localShell(), remote.onHost(probe + '\n' + script), {timeoutMs: 5000});
  assert.equal(result.exitCode, 7);
  assert.equal(result.stderr.toString(), 'diagnostic from the command\n');
  const groups = result.stdout.toString().trim().split(/\s+/).map(Number);
  assert.equal(groups.length, 3);
  assert.equal(groups[1], groups[0], 'the watcher stays in the supervising shell’s group');
  assert.notEqual(groups[2], groups[0], 'Stop can signal the job’s group independently');
});

test('short concurrent host commands keep stderr and exit status independent of job control', async () => {
  const shell = remote.localShell();
  const calls = Array.from({length: 12}, (_, n) => {
    const line = remote.commandScript(['sh', '-c', 'echo "$1" >&2; exit "$2"', 'sh', `job ${n}`, String(n)], {cwd: awkward});
    return remote.runOnHost(shell, remote.onHost(line), {timeoutMs: 5000});
  });
  for (const [n, result] of (await Promise.all(calls)).entries()) {
    assert.equal(result.exitCode, n);
    assert.equal(result.stderr.toString(), `job ${n}\n`);
  }
});

test('a command reading its input gets the bytes it was sent', async () => {
  const space = workspace();
  await space.ready();
  const {done} = launch(space.command({file: 'cat', args: [], cwd: awkward}, {input: true}), {input: 'line one\nline two\n'});
  assert.equal((await done).stdout, 'line one\nline two\n');
});

test('ending the connection ends the job on the host', async () => {
  const space = workspace();
  await space.ready();
  const marker = path.join(scratch, 'pid');
  const {child, done} = launch(space.command({file: '/bin/sh', args: ['-c', `echo $$ > '${marker}'; exec sleep 30`], cwd: awkward}));
  for (let tries = 0; !existsSync(marker) || !readFileSync(marker, 'utf8').trim(); tries++) {
    assert.ok(tries < 100, 'the job never started');
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  const pid = Number(readFileSync(marker, 'utf8'));
  child.kill('SIGKILL');
  await done;
  const alive = () => { try { process.kill(pid, 0); return true; } catch { return false; } };
  for (let tries = 0; alive(); tries++) {
    assert.ok(tries < 100, 'the job outlived its connection');
    await new Promise(resolve => setTimeout(resolve, 20));
  }
});

test('files: exact bytes in and out, atomic writes that keep a file\'s mode, stat, remove and folders', async () => {
  const {files: host, folders} = workspace();
  const file = path.join(awkward, 'sub dir', "o'k.bin"), bytes = Buffer.from([0, 1, 2, 13, 10, 255, 0xef, 0xbb, 0xbf, 10]);
  await host.write(file, bytes);
  assert.deepEqual(readFileSync(file), bytes);
  assert.deepEqual(await host.read(file), bytes);
  assert.deepEqual(await host.stat(file), {type: 'file', size: bytes.length});
  assert.equal((await host.stat(path.dirname(file))).type, 'directory');
  assert.equal(await host.stat(path.join(awkward, 'absent')), undefined);
  chmodSync(file, 0o751);
  await host.write(file, 'text ✓\n');
  assert.equal(readFileSync(file, 'utf8'), 'text ✓\n');
  assert.equal(statSync(file).mode & 0o777, 0o751);
  await host.remove(file);
  assert.equal(existsSync(file), false);
  mkdirSync(path.join(awkward, 'repo', '.git'), {recursive: true});
  const listed = await folders(awkward);
  assert.equal(listed.path, awkward);
  assert.deepEqual(listed.folders.find(entry => entry.name === 'repo'), {name: 'repo', git: true});
  assert.deepEqual(listed.folders.find(entry => entry.name === 'sub dir'), {name: 'sub dir', git: false});
});

test('a write cut off part way leaves the file there as it was, says so, and leaves no temp file', async () => {
  const file = path.join(awkward, 'big.txt'), original = 'A'.repeat(100_000);
  writeFileSync(file, original);
  // The connection carries the first 1000 bytes, then closes: the host's `cat` sees the end of its input.
  const base = remote.localShell(), shell = {...base, processes: {...base.processes, launch(program, args, options) {
    const child = base.processes.launch(program, args, options), real = child.stdin;
    child.stdin = {on: (...a) => real.on(...a), destroy: () => real.destroy(), end: bytes => real.end(Buffer.from(bytes).subarray(0, 1000))};
    return child;
  }}};
  const host = remote.createRemoteWorkspace({shell, folder: awkward, label: 'test host'}).files;
  await assert.rejects(host.write(file, 'B'.repeat(100_000)), /Only part of the data arrived, so the file there was left as it was/);
  assert.equal(readFileSync(file, 'utf8'), original);
  assert.deepEqual(readdirSync(awkward).filter(name => name.startsWith('.aux-write.')), []);
});

test('a write checks the file is still the version read, and that its real path stays in the folder, before replacing it', async () => {
  const {files: host} = workspace(), file = path.join(awkward, 'kept.txt');
  writeFileSync(file, 'theirs\n');
  await assert.rejects(host.write(file, 'mine\n', {expect: createHash('sha256').update('older\n').digest('hex')}), error => error.reason === 'conflict');
  await assert.rejects(host.write(file, 'mine\n', {expect: null}), error => error.reason === 'conflict', 'a file there when none was expected');
  assert.equal(readFileSync(file, 'utf8'), 'theirs\n');
  await host.write(file, 'mine\n', {expect: createHash('sha256').update('theirs\n').digest('hex'), within: awkward});
  assert.equal(readFileSync(file, 'utf8'), 'mine\n');
  const outside = path.join(scratch, 'outside.txt');
  writeFileSync(outside, 'outside\n');
  symlinkSync(outside, path.join(awkward, 'out-link'));
  await assert.rejects(host.write(path.join(awkward, 'out-link'), 'x', {within: awkward}), error => error.reason === 'outside');
  assert.equal(readFileSync(outside, 'utf8'), 'outside\n');
  // A read-only file isn't replaced by the rename its folder allows.
  chmodSync(file, 0o444);
  await assert.rejects(host.write(file, 'again\n'), /read only/);
  assert.equal(readFileSync(file, 'utf8'), 'mine\n');
});

// sshd hands the command line to the person's login shell (`$SHELL -c line`): each one here stands for a host's.
const loginShells = ['/bin/sh', '/bin/bash', '/bin/zsh', '/opt/homebrew/bin/fish', '/usr/local/bin/fish', '/bin/csh'].filter(shell => existsSync(shell));
for (const login of loginShells) test(`a host whose login shell is ${path.basename(login)} connects, and names that are hostile there run nothing`, async () => {
  const folder = path.join(scratch, `login-${path.basename(login)} it's $(x)`);
  mkdirSync(folder, {recursive: true});
  const marker = path.join(scratch, `ran-${path.basename(login)}`);
  const shell = {...remote.localShell(), argv: line => ({file: login, args: ['-c', line]})};
  const host = remote.createRemoteWorkspace({shell, folder, label: 'login host'});
  assert.equal((await host.ready()).root, realpathSync(folder));
  for (const name of [`'(touch ${marker})\\`, `it's "$(touch ${marker})"`, `\`touch ${marker}\``, `a\nb; touch ${marker}`, `$HOME \\' \\\\ % ; | & # ~ *`]) {
    const file = path.join(folder, name);
    await host.files.write(file, `${name}\n`);
    assert.equal(readFileSync(file, 'utf8'), `${name}\n`);
    assert.equal((await host.files.read(file)).toString('utf8'), `${name}\n`);
    assert.equal((await host.capture('cat', ['--', name], {cwd: folder})).stdout, `${name}\n`);
  }
  assert.equal(existsSync(marker), false, 'a name ran a command on the host');
});

test('the file tools read, edit, write and patch a host\'s files through the workspace, never this Mac\'s', async () => {
  const space = workspace(), root = path.join(awkward, 'project');
  mkdirSync(root, {recursive: true});
  const taskDir = path.join(scratch, 'task');
  const context = {cwd: root, taskDir, memoryDir: path.join(scratch, 'memory'), remote: space.files};
  // A stand-in host whose every read goes through the workspace: a file here only, at the same path, isn't seen.
  const seen = [];
  context.remote = {...space.files, read: file => (seen.push(file), space.files.read(file))};
  await files.createWriteFileTool(context).execute('w', {file_path: 'notes.txt', content: 'alpha\r\nbeta\r\n'});
  assert.equal(readFileSync(path.join(root, 'notes.txt'), 'utf8'), 'alpha\r\nbeta\r\n');
  const read = await files.createReadFileTool(context).execute('r', {path: 'notes.txt'});
  assert.match(read.content[0].text, /alpha/);
  assert.deepEqual(seen, [path.join(root, 'notes.txt')]);
  await files.createEditFileTool(context).execute('e', {path: 'notes.txt', edits: [{oldText: 'beta', newText: 'gamma'}]});
  assert.equal(readFileSync(path.join(root, 'notes.txt'), 'utf8'), 'alpha\r\ngamma\r\n');
  await patch.createApplyPatchTool(context, {overwrite: true}).execute('p', {input: '*** Begin Patch\n*** Add File: added.txt\n+one\n*** Delete File: notes.txt\n*** End Patch'});
  assert.equal(readFileSync(path.join(root, 'added.txt'), 'utf8'), 'one\n');
  assert.equal(existsSync(path.join(root, 'notes.txt')), false);
  // The chat's own folders stay on this Mac.
  mkdirSync(path.join(taskDir, 'artifacts'), {recursive: true});
  await files.createWriteFileTool(context).execute('w2', {file_path: 'artifacts/here.txt', content: 'local'});
  assert.equal(readFileSync(path.join(taskDir, 'artifacts', 'here.txt'), 'utf8'), 'local');
});

test('ssh\'s own failures are told apart from a command\'s', () => {
  assert.equal(remote.sshFailure(1, 'Permission denied (publickey).'), undefined);
  assert.equal(remote.sshFailure(255, 'rob@box: Permission denied (publickey).').kind, 'auth');
  assert.equal(remote.sshFailure(255, 'Host key verification failed.').kind, 'hostKey');
  assert.equal(remote.sshFailure(255, 'ssh: connect to host box port 22: Operation timed out').kind, 'unreachable');
  assert.equal(remote.sshFailure(255, 'ssh: Could not resolve hostname box: nodename nor servname provided').message, 'ssh: Could not resolve hostname box: nodename nor servname provided');
});

test('a host folder in a command: `~` is the host\'s home, anything else quoted as it is', () => {
  assert.equal(remote.hostFolder('~'), '"$HOME"');
  assert.equal(remote.hostFolder("~/my 'app'"), `"$HOME"/'my '\\''app'\\'''`);
  assert.equal(remote.hostFolder('/srv/$x'), "'/srv/$x'");
  assert.equal(remote.hostProgram('/Users/me/Library/Aux/bin/rg'), 'rg');
});

/** Aux's Project and chat stores as code-ssh.mjs reaches them, kept in memory. */
const storesFor = (accountRoot, projects, chats) => {
  const updates = [], projectUpdates = [];
  return {updates, projectUpdates, services: {
    getAccountRoot: () => accountRoot,
    getSessionTaskDir: chat => path.join(accountRoot, 'sessions', chat.id),
    permissionForMode: (mode, cwd) => ({files: {writableRoots: [cwd]}}),
    mergePermissionConfig: (_account, chat) => chat,
    settings: () => ({get: () => undefined}),
    ProjectStore: {
      get: (_account, id) => projects[id],
      update: (_account, id, changes, options) => { projectUpdates.push([id, changes, options]); Object.assign(projects[id], changes); },
    },
    SessionStore: {
      listFull: (_account, {projectId}) => chats.filter(chat => chat.projectId === projectId),
      update: (_account, id, changes) => { updates.push([id, changes]); Object.assign(chats.find(chat => chat.id === id), changes); },
    },
  }};
};

test('a folder on a host is keyed so it is never a folder here, and resolves to its path there', () => {
  const key = identity.hostIdentity('gpu box/1', '/srv/my trainer/ünï "q"/');
  assert.equal(key, 'ssh://gpu%20box%2F1/srv/my trainer/ünï "q"');
  assert.ok(!path.isAbsolute(key), 'no path on this Mac');
  assert.deepEqual(identity.parseHostIdentity(key), {hostId: 'gpu box/1', folder: '/srv/my trainer/ünï "q"'});
  assert.equal(identity.hostIdentity('h', '/'), 'ssh://h/');
  assert.throws(() => identity.hostIdentity('h', '~/code'), /absolute/);
  for (const here of ['/srv/trainer', 'relative/ssh://x/y', 'ssh://', 'ssh:///srv', '', undefined]) assert.equal(identity.parseHostIdentity(here), undefined, String(here));
  assert.equal(identity.hostPathOf(key), '/srv/my trainer/ünï "q"');
  assert.equal(identity.hostPathOf('/Users/me/app'), '/Users/me/app');
  // A chat's own folder on its Project's host; a chat keyed on another host (or here) works in the Project's.
  const workspace = {hostId: 'gpu', folder: '/srv/app'};
  assert.equal(identity.hostFolderOf(workspace, 'ssh://gpu/srv/app/web'), '/srv/app/web');
  assert.equal(identity.hostFolderOf(workspace, 'ssh://other/srv/app/web'), '/srv/app');
  assert.equal(identity.hostFolderOf(workspace, '/srv/app/web'), '/srv/app');
});

test('a chat on a host decides on the host\'s paths, and a command here gets none of the host\'s folders', async () => {
  const {createPermissions, hasPermission} = await import(new URL('../src/engine/permissions.ts', import.meta.url).href);
  const permissions = createPermissions({controlHome: path.join(scratch, 'control'), taskHome: path.join(scratch, 'tasks'), userHome: path.join(scratch, 'home')});
  // The same name as a folder on this Mac, which the chat must never be given.
  const here = path.join(scratch, 'srv-app'), key = identity.hostIdentity('gpu', here);
  mkdirSync(here, {recursive: true});
  const config = permissions.permissionForMode('guard', key, path.join(scratch, 'tasks', 'u', '1', 'sessions', 'c1'), 1);
  assert.ok(config.files.writableRoots.includes(key), 'kept as its key');
  assert.ok(!config.files.writableRoots.includes(here));
  const resolved = permissions.resolvePermission({accountRoot: path.join(scratch, 'tasks', 'u', '1'), permissionMode: 'guard', sessionPermission: config});
  assert.ok(resolved.files.writableRoots.includes(key));
  assert.notEqual(hasPermission(resolved, {type: 'file', path: path.join(here, 'x.txt'), mode: 'write'}), 'allow', 'the folder here is not the chat\'s');
});

test('an older SSH Project moves to its host folder\'s key, with its chats, and its old folder stays', async () => {
  const {createSshHostStore} = await import(new URL('../src/ssh/config.ts', import.meta.url).href);
  const {migrateSshProjects} = await import(new URL('../../../vendor/aux-daemon/namespaces/code-ssh.mjs', import.meta.url).href);
  const accountRoot = path.join(scratch, 'account'), placeholder = path.join(accountRoot, 'ssh-workspaces', 'trainer');
  mkdirSync(path.join(placeholder, 'src'), {recursive: true});
  const store = createSshHostStore(path.join(accountRoot, 'ssh-hosts.json'));
  const host = store.save({name: 'GPU box', host: 'gpu'});
  // One bound to an absolute path, one to a path under the host's home (resolved by asking the host: here, this Mac), and
  // one an earlier build moved to the host's bare path.
  const home = path.join(scratch, 'host home'), homeProject = path.join(home, 'home project'), realHome = process.env.HOME;
  mkdirSync(homeProject, {recursive: true});
  process.env.HOME = home;
  after(() => { process.env.HOME = realHome; });
  store.bindProject('trainer', host.id, '/srv/trainer');
  store.bindProject('notes', host.id, '~/home project');
  store.bindProject('bare', host.id, '/srv/bare');
  const projects = {
    trainer: {id: 'trainer', workspacePath: placeholder},
    notes: {id: 'notes', workspacePath: path.join(accountRoot, 'ssh-workspaces', 'notes')},
    bare: {id: 'bare', workspacePath: '/srv/bare'},
    local: {id: 'local', workspacePath: path.join(scratch, 'local')},
  };
  const chats = [
    {id: 'c1', projectId: 'trainer', cwd: placeholder, permissionMode: 'guard', toolState: {bash: {cwd: path.join(placeholder, 'src')}, other: 1}},
    {id: 'c2', projectId: 'trainer', cwd: path.join(scratch, 'elsewhere'), permissionMode: 'guard', toolState: {}},
    {id: 'c3', projectId: 'bare', cwd: '/srv/bare/web', permissionMode: 'read-only', toolState: {bash: {cwd: '/srv/bare/web'}}},
  ];
  const {services, updates, projectUpdates} = storesFor(accountRoot, projects, chats);
  const ssh = {...identity, storeFor: () => store, workspaceAt: (_account, _host, folder) => remote.createRemoteWorkspace({shell: remote.localShell(), folder, label: 'GPU box'})};
  const migrated = await migrateSshProjects({ssh, services}, 1);
  assert.deepEqual(migrated.sort(), ['bare', 'notes', 'trainer']);
  const key = folder => identity.hostIdentity(host.id, folder);
  assert.deepEqual(projectUpdates.find(([id]) => id === 'trainer'), ['trainer', {workspacePath: key('/srv/trainer')}, {remote: true}]);
  assert.equal(projects.notes.workspacePath, key(realpathSync(homeProject)));
  assert.equal(store.getBinding('notes').remotePath, realpathSync(homeProject));
  assert.equal(projects.bare.workspacePath, key('/srv/bare'));
  assert.equal(projects.local.workspacePath, path.join(scratch, 'local'));
  assert.deepEqual(updates, [
    ['c1', {cwd: key('/srv/trainer'), permission: {files: {writableRoots: [key('/srv/trainer')]}}, toolState: {bash: {cwd: '/srv/trainer/src'}, other: 1}, systemPrompt: ''}],
    ['c3', {cwd: key('/srv/bare/web'), permission: {files: {writableRoots: [key('/srv/bare/web')]}}, toolState: {bash: {cwd: '/srv/bare/web'}}, systemPrompt: ''}],
  ]);
  assert.ok(existsSync(placeholder), 'the old folder is kept');
  // Done once: a second pass finds nothing left to move.
  assert.deepEqual(await migrateSshProjects({ssh, services}, 1), []);
});

test('a Project on a host changes to another folder there, or on another host, and its chats go with it', async () => {
  const {createSshRuntime} = await import(new URL('../src/ssh/index.ts', import.meta.url).href);
  const {moveProjectToHost} = await import(new URL('../../../vendor/aux-daemon/namespaces/code-ssh.mjs', import.meta.url).href);
  const accountRoot = path.join(scratch, 'moving');
  const runtime = createSshRuntime({accountRoot: () => accountRoot, socketDir: path.join(scratch, 'sockets')});
  const store = runtime.storeFor(1), gpu = store.save({name: 'GPU box', host: 'gpu'}), studio = store.save({name: 'Studio', host: 'studio'});
  const key = (host, folder) => identity.hostIdentity(host.id, folder);
  store.bindProject('app', gpu.id, '/srv/app');
  const projects = {app: {id: 'app', workspacePath: key(gpu, '/srv/app')}};
  const chats = [
    {id: 'c1', projectId: 'app', cwd: key(gpu, '/srv/app'), permissionMode: 'guard', toolState: {bash: {cwd: '/srv/app/web'}}},
    {id: 'c2', projectId: 'app', cwd: key(gpu, '/srv/app/api'), permissionMode: 'guard', toolState: {}},
    {id: 'c3', projectId: 'app', cwd: key(gpu, '/srv/other'), permissionMode: 'guard', toolState: {}},
  ];
  const {services} = storesFor(accountRoot, projects, chats);
  // Only a Project keyed on its bound folder is on the host (ssh/index.ts `workspaceFor`).
  assert.equal(runtime.workspaceFor(1, projects.app)?.folder, '/srv/app');
  assert.equal(runtime.workspaceFor(1, {id: 'app', workspacePath: '/srv/app'}), undefined, 'a bare path is a folder here');
  assert.equal(runtime.workspaceFor(1, {id: 'app', workspacePath: key(studio, '/srv/app')}), undefined, 'another host\'s key');

  assert.deepEqual(moveProjectToHost({ssh: runtime, services}, 1, projects.app, studio.id, '/Users/alex/app'), ['c1', 'c2']);
  assert.equal(projects.app.workspacePath, key(studio, '/Users/alex/app'));
  assert.deepEqual(store.getBinding('app'), {...store.getBinding('app'), hostId: studio.id, remotePath: '/Users/alex/app'});
  assert.equal(runtime.workspaceFor(1, projects.app)?.hostId, studio.id);
  assert.deepEqual(chats.map(chat => chat.cwd), [key(studio, '/Users/alex/app'), key(studio, '/Users/alex/app/api'), key(gpu, '/srv/other')]);
  assert.equal(chats[0].toolState.bash.cwd, '/Users/alex/app/web');
  await runtime.closeAll();
});
