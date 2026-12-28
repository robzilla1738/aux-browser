import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {lstatSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {after, test} from 'node:test';
import {startTestDaemon} from './helpers.mjs';

const server = await startTestDaemon();
const project = mkdtempSync(path.join(os.tmpdir(), 'aux-coder-'));
after(async () => {
  await server.close();
  rmSync(project, {recursive: true, force: true});
});
/** Until a chat's warming has ended: its prompt stored (this home has no model, so loading stops there). */
const settled = async sessionId => {
  for (let tries = 0; tries < 200 && !(await caller.sessions.get({accountId: 0, sessionId})).systemPrompt; tries++) await new Promise(resolve => setTimeout(resolve, 10));
  await new Promise(resolve => setTimeout(resolve, 20));
};
const api = await server.running.api(), caller = api.core.createCallerFactory(api.router)({honoCtx: undefined, clientKind: undefined});

test('a chat is a row with the account\'s defaults and its task folder; a client\'s own id and fields are kept; session:created is published', async () => {
  const created = [];
  server.running.daemon.bus.on('session:created', ({data}) => created.push(data.sessionId));
  const chat = await caller.sessions.create({accountId: 0});
  assert.deepEqual([chat.harnessId, chat.title, chat.cwd, chat.permissionMode], ['v1', 'New Session', path.join(server.home, 'task', 'u', '0', 'sessions', chat.id), 'guard']);
  const named = await caller.sessions.create({accountId: 0, id: 'garden-plan', title: 'Garden plan', ephemeral: true, runtimeConfig: {workingDirs: [project]}});
  // The runtime config is read through its schema, so its switches have their defaults (Aux's chat store, as today's).
  assert.deepEqual([named.id, named.title, named.ephemeral, named.runtimeConfig.workingDirs, named.runtimeConfig.finalConfirm, named.cwd], ['garden-plan', 'Garden plan', true, [project], false, path.join(server.home, 'task', 'u', '0', 'sessions', 'garden-plan')]);
  await new Promise(setImmediate);
  assert.deepEqual(created, [chat.id, 'garden-plan']);
});

test('session output metadata distinguishes source previews from binary files', async () => {
  const chat = await caller.sessions.create({accountId: 0});
  const root = path.join(server.home, 'task', 'u', '0', 'sessions', chat.id, 'artifacts');
  mkdirSync(root, {recursive: true});
  for (const [name, kind] of [['schedule.PY', 'text'], ['Makefile', 'text'], ['archive.zip', 'binary'], ['sample.constructor', 'binary']]) {
    writeFileSync(path.join(root, name), 'sample');
    const file = await caller.sessions.files.metadata({accountId: 0, sessionId: chat.id, path: `artifacts/${name}`});
    assert.equal(file.kind, kind);
  }
});

test('a coding chat works in the first of its working folders, which must exist; the other harnesses are as recorded', async () => {
  const coder = await caller.sessions.create({accountId: 0, harnessId: 'coder', runtimeConfig: {workingDirs: [project, os.tmpdir()]}});
  assert.deepEqual([coder.harnessId, coder.cwd, coder.runtimeConfig.workingDirs], ['coder', project, [project, os.tmpdir()]]);
  for (const runtimeConfig of [undefined, {workingDirs: []}, {workingDirs: ['relative/folder']}, {workingDirs: [path.join(project, 'not-made')]}])
    await assert.rejects(caller.sessions.create({accountId: 0, harnessId: 'coder', ...runtimeConfig ? {runtimeConfig} : {}}), {code: 'BAD_REQUEST', message: /needs its working folder/});
  await assert.rejects(caller.sessions.create({accountId: 0, harnessId: 'reviewer'}), {code: 'BAD_REQUEST'});
  for (const harnessId of ['orchestrator', 'worker']) assert.equal((await caller.sessions.create({accountId: 0, harnessId})).harnessId, harnessId);
});

test('a folder-backed project keeps selected directories and grants each to a new chat under its access mode', async () => {
  const root = realpathSync(project), assets = path.join(root, 'assets');
  mkdirSync(assets);
  writeFileSync(path.join(assets, 'cover.txt'), 'Cover');
  const input = {accountId: 0, id: 'selected', name: 'Selected', workspacePath: root};
  const missing = path.join(root, 'missing');
  await assert.rejects(caller.projects.create({...input, sourceFolders: [root, missing]}), /no longer available/);
  const saved = await caller.projects.create({...input, sourceFolders: [root, assets, assets]});
  assert.deepEqual([saved.id, saved.workspacePath, saved.additionalFolders], ['selected', root, [assets]]);
  const query = {accountId: 0, projectId: saved.id};
  assert.deepEqual((await caller.projects.get(query)).additionalFolders, [assets]);
  assert.deepEqual(await caller.projects.listFiles({...query, sourcePath: assets}), ['cover.txt']);
  await assert.rejects(caller.projects.listFiles({...query, sourcePath: missing}), /no longer belongs/);
  const chat = await caller.sessions.create({...query, permissionMode: 'read-only'});
  assert.deepEqual([chat.cwd, chat.runtimeConfig.workingDirs, chat.permission.files.writableRoots], [root, [assets], []]);
  assert.ok(chat.permission.files.readableRoots.includes(assets));
  const moved = await caller.sessions.moveToProject({accountId: 0, sessionId: chat.id, projectId: null});
  assert.deepEqual(moved.runtimeConfig.workingDirs, []);
  assert.ok(!moved.permission.files.readableRoots.includes(assets));
});

test('workspace mentions resolve only current Project and chat paths, honour Git ignore, and refuse redirected entries', async () => {
  const root = path.join(realpathSync(project), 'mentions'), src = path.join(root, 'src');
  const outside = path.join(realpathSync(project), 'outside.md');
  mkdirSync(src, {recursive: true});
  writeFileSync(outside, 'Outside');
  writeFileSync(path.join(src, 'Reference guide.md'), 'Reference');
  writeFileSync(path.join(root, '.gitignore'), 'Ignored-Reference.txt\n');
  writeFileSync(path.join(root, 'Ignored-Reference.txt'), 'Ignored');
  execFileSync('git', ['init', '--quiet', root]);
  await caller.projects.create({accountId: 0, id: 'mentions', name: 'Mentions', workspacePath: root, sourceFolders: [root]});
  const chat = await caller.sessions.create({accountId: 0, projectId: 'mentions'});
  const desktop = api.core.createCallerFactory(api.router)({honoCtx: undefined, clientKind: 'agent-manager-extension'});
  const search = (scope, query) => desktop.projects.workspacePaths({accountId: 0, scope, request: {kind: 'search', query}});
  const resolve = (scope, root, relative) => desktop.projects.workspacePaths({accountId: 0, scope, request: {kind: 'resolve', root, relative}});
  const selected = {kind: 'project', id: 'mentions'}, open = {kind: 'session', id: chat.id};
  await assert.rejects(caller.projects.workspacePaths({accountId: 0, scope: selected, request: {kind: 'search', query: 'ref'}}), {code: 'FORBIDDEN'});
  assert.deepEqual((await search(selected, 'REF')).items, [{root, relative: 'src/Reference guide.md', type: 'file'}]);
  assert.ok((await search(open, 'src')).items.some(item => item.relative === 'src' && item.type === 'directory'));
  assert.deepEqual(await resolve(open, root, 'src/Reference guide.md'), {entry: {type: 'file', path: path.join(src, 'Reference guide.md')}});
  await assert.rejects(resolve(open, root, '../outside.md'), {code: 'NOT_FOUND'});
  await assert.rejects(resolve(open, path.dirname(root), 'outside.md'), {code: 'NOT_FOUND'});
  const reference = path.join(src, 'Reference guide.md');
  rmSync(reference);
  symlinkSync(outside, reference);
  await assert.rejects(resolve(open, root, 'src/Reference guide.md'), {code: 'NOT_FOUND'});
  assert.deepEqual(await search(open, 'Reference'), {items: []});
  const privateChat = await caller.sessions.create({accountId: 0, projectId: 'mentions', incognito: true});
  assert.deepEqual(await search({kind: 'session', id: privateChat.id}, 'src'), {items: []});
  await settled(chat.id);
  await settled(privateChat.id);
});

test('a chat moves between Projects with its sub-chats: its folder follows when it was the old Project\'s; a sub-chat or an unknown Project is refused', async t => {
  const folder = name => {
    const made = path.join(project, name);
    mkdirSync(made, {recursive: true});
    return made;
  };
  await caller.projects.create({accountId: 0, id: 'beds', name: 'Beds', workspacePath: folder('beds')});
  await caller.projects.create({accountId: 0, id: 'orchard', name: 'Orchard', workspacePath: folder('orchard')});
  const chat = await caller.sessions.create({accountId: 0, title: 'Raised beds', projectId: 'beds'});
  const child = await caller.sessions.create({accountId: 0, title: 'Soil mix', parentId: chat.id});
  assert.deepEqual([chat.cwd, child.cwd, child.projectId], [path.join(project, 'beds'), path.join(project, 'beds'), 'beds']);
  // Both chats are freshly created. A warmup alone should not require a retry.
  const moved = await caller.sessions.moveToProject({accountId: 0, sessionId: chat.id, projectId: 'orchard'});
  assert.deepEqual([moved.projectId, moved.cwd, moved.toolState.bash.cwd, moved.systemPrompt], ['orchard', path.join(project, 'orchard'), path.join(project, 'orchard'), '']);
  const after = await caller.sessions.get({accountId: 0, sessionId: child.id});
  assert.deepEqual([after.projectId, after.cwd], ['orchard', path.join(project, 'orchard')]);
  await assert.rejects(caller.sessions.moveToProject({accountId: 0, sessionId: child.id, projectId: 'beds'}), {code: 'BAD_REQUEST', message: /move with their parent task/});
  await assert.rejects(caller.sessions.moveToProject({accountId: 0, sessionId: chat.id, projectId: 'no-such'}), {code: 'NOT_FOUND'});
  const engine = await (await server.bundle.loadSync()).settledAgentServer(server.running.daemon);
  const running = t.mock.method(engine, 'isRunning', (_account, id) => id === child.id);
  await assert.rejects(caller.sessions.moveToProject({accountId: 0, sessionId: chat.id, projectId: null}), {code: 'BAD_REQUEST', message: /running or paused/});
  running.mock.restore();
  // Out of every Project: its folder was the old Project's, so it takes its own standalone session folder.
  const out = await caller.sessions.moveToProject({accountId: 0, sessionId: chat.id, projectId: null});
  assert.deepEqual([out.projectId, out.cwd, out.toolState.bash.cwd], [null, path.join(server.home, 'task', 'u', '0', 'sessions', chat.id), path.join(server.home, 'task', 'u', '0', 'sessions', chat.id)]);
  // Moving back into a Project from its standalone session folder adopts the Project's folder cleanly.
  const back = await caller.sessions.moveToProject({accountId: 0, sessionId: chat.id, projectId: 'beds'});
  assert.deepEqual([back.projectId, back.cwd, back.toolState.bash.cwd], ['beds', path.join(project, 'beds'), path.join(project, 'beds')]);
});

test('Stop on a chat with no live run changes its stored state as the chat\'s Stop would: its pending approval is answered', async () => {
  const chat = await caller.sessions.create({accountId: 0});
  const {DatabaseSync} = await import('node:sqlite'), database = new DatabaseSync(path.join(server.home, 'control/u/0/state.db'));
  const waiting = JSON.stringify({kind: 'approval', toolCallId: 'call-1', request: {scope: {type: 'tool', tool: 'bash'}}});
  database.prepare("update sessions set status = 'suspended', suspension = ? where id = ?").run(waiting, chat.id);
  database.close();
  const stopped = await caller.sessions.interrupt({accountId: 0, sessionId: chat.id});
  assert.deepEqual([stopped.status, stopped.suspension?.error], ['interrupted', 'Session interrupted by user.']);
  // An idle chat has nothing to abort; a stopped one keeps its status.
  const idle = await caller.sessions.create({accountId: 0});
  assert.equal((await caller.sessions.abort({accountId: 0, sessionId: idle.id})).status, 'idle');
});

test('a chat in the folder Aux made for it: moved into a Project it works in the Project’s folder; a folder a Project holds is never taken', async () => {
  const chats = path.join(server.home, 'user', 'Aux', 'Chats'), own = path.join(chats, 'site'), {DatabaseSync} = await import('node:sqlite');
  mkdirSync(own, {recursive: true});
  writeFileSync(path.join(own, 'index.html'), '');
  const place = (sessionId, cwd) => {
    const database = new DatabaseSync(path.join(server.home, 'control/u/0/state.db'));
    database.prepare('update sessions set cwd = ? where id = ?').run(cwd, sessionId);
    database.close();
  };
  const chat = await caller.sessions.create({accountId: 0});
  await settled(chat.id);
  place(chat.id, own);
  assert.deepEqual(await caller.sessions.chatFolder({accountId: 0, sessionId: chat.id}), {path: own, shown: '~/Aux/Chats/site', exists: true, shared: false});
  // An existing Project elsewhere: the chat moves into its folder, as a chat in the task folder does, and its folder stays.
  mkdirSync(path.join(project, 'kitchen'), {recursive: true});
  await caller.projects.create({accountId: 0, id: 'kitchen', name: 'Kitchen', workspacePath: path.join(project, 'kitchen')});
  const moved = await caller.sessions.moveToProject({accountId: 0, sessionId: chat.id, projectId: 'kitchen'});
  assert.deepEqual([moved.cwd, moved.toolState.bash.cwd], [path.join(project, 'kitchen'), path.join(project, 'kitchen')]);
  assert.ok(!moved.permission.files.readableRoots.includes(own) && !moved.permission.files.writableRoots.includes(own), 'its old folder is no longer the chat’s');
  assert.equal(await caller.sessions.chatFolder({accountId: 0, sessionId: chat.id}), null);
  // A second chat in a folder a Project was made on: it is the Project's, so a delete that asks for it keeps it and the chat.
  const second = await caller.sessions.create({accountId: 0});
  await settled(second.id);
  const held = path.join(chats, 'shop');
  mkdirSync(held, {recursive: true});
  place(second.id, held);
  await caller.projects.create({accountId: 0, id: 'shop', name: 'Shop', workspacePath: held});
  assert.equal((await caller.sessions.chatFolder({accountId: 0, sessionId: second.id})).shared, true);
  await assert.rejects(caller.sessions.delete({accountId: 0, sessionId: second.id, deleteFolder: true}), /Another chat or a Project works in this folder/);
  assert.ok(await caller.sessions.get({accountId: 0, sessionId: second.id}), 'the chat is kept');
  await caller.sessions.delete({accountId: 0, sessionId: second.id});
  assert.equal(lstatSync(held).isDirectory(), true, 'an empty folder a Project holds is never removed with the chat');
});

test('deleting a chat deletes its sub-agents\' chats, which never hold its folder: the delete offers the folder and an empty one goes (CLI-301)', async () => {
  const own = path.join(server.home, 'user', 'Aux', 'Chats', 'helped'), {DatabaseSync} = await import('node:sqlite');
  mkdirSync(own, {recursive: true});
  const chat = await caller.sessions.create({accountId: 0});
  const child = await caller.sessions.create({accountId: 0, parentId: chat.id}), grandchild = await caller.sessions.create({accountId: 0, parentId: child.id});
  for (const id of [chat.id, child.id, grandchild.id]) await settled(id);
  const database = new DatabaseSync(path.join(server.home, 'control/u/0/state.db'));
  database.prepare('update sessions set cwd = ? where id in (?, ?, ?)').run(own, chat.id, child.id, grandchild.id);
  assert.equal((await caller.sessions.chatFolder({accountId: 0, sessionId: chat.id})).shared, false, 'its sub-agents work in it with it');
  const deleted = [];
  const unsubscribe = server.running.daemon.bus.on('session:deleted', ({data}) => deleted.push([data.accountId, data.sessionId]));
  await caller.sessions.archive({accountId: 0, sessionId: chat.id});
  await caller.sessions.unarchive({accountId: 0, sessionId: chat.id});
  await caller.sessions.delete({accountId: 0, sessionId: chat.id});
  await new Promise(setImmediate);
  unsubscribe();
  assert.deepEqual(deleted, [[0, grandchild.id], [0, child.id], [0, chat.id]]);
  for (const sessionId of [grandchild.id, child.id, chat.id]) {
    const scope = {accountId: 0, sessionId};
    await assert.rejects(caller.sessions.get(scope), {code: 'NOT_FOUND'});
    await assert.rejects(caller.sessions.messages(scope), {code: 'NOT_FOUND'});
  }
  assert.deepEqual(database.prepare('select id from sessions where id in (?, ?, ?)').all(chat.id, child.id, grandchild.id), []);
  database.close();
  assert.throws(() => lstatSync(own), {code: 'ENOENT'}, 'the empty folder went with them');
});

test('deleting a chat stops every chat below it first, deepest first: a running sub-agent and a routine run are aborted, then deleted (CLI-301)', async () => {
  const {DatabaseSync} = await import('node:sqlite');
  const chat = await caller.sessions.create({accountId: 0});
  const child = await caller.sessions.create({accountId: 0, parentId: chat.id}), run = await caller.sessions.create({accountId: 0, parentId: chat.id});
  for (const id of [chat.id, child.id, run.id]) await settled(id);
  const database = new DatabaseSync(path.join(server.home, 'control/u/0/state.db'));
  database.prepare("update sessions set status = 'running' where id in (?, ?)").run(child.id, run.id);
  database.prepare("update sessions set routine_id = 'routine-1' where id = ?").run(run.id);
  database.close();
  const stopped = [];
  const off = server.running.daemon.bus.on('session:updated', ({data}) => { if (data?.session?.status === 'aborted') stopped.push(data.sessionId); });
  await caller.sessions.delete({accountId: 0, sessionId: chat.id});
  off();
  assert.deepEqual([...new Set(stopped)].sort(), [child.id, run.id].sort(), 'each was stopped while its row was still there');
  for (const id of [chat.id, child.id, run.id]) await assert.rejects(caller.sessions.get({accountId: 0, sessionId: id}), {code: 'NOT_FOUND'});
});

test('deleting a chat marks it and the chats below it, so their notices of their end can\'t wake it again while the delete stops them (CLI-301)', async () => {
  const {DatabaseSync} = await import('node:sqlite'), {daemon} = server.running;
  const chat = await caller.sessions.create({accountId: 0});
  const children = [await caller.sessions.create({accountId: 0, parentId: chat.id}), await caller.sessions.create({accountId: 0, parentId: chat.id})];
  for (const id of [chat.id, ...children.map(child => child.id)]) await settled(id);
  const database = new DatabaseSync(path.join(server.home, 'control/u/0/state.db'));
  database.prepare("update sessions set status = 'running' where id in (?, ?)").run(...children.map(child => child.id));
  database.close();
  // As a sub-agent's end does (engine/subagents.ts childEnded, through the server's steer): each child, as it stops, tells its
  // parent, which would start a turn on an idle chat.
  const woken = [];
  const off = daemon.bus.on('session:updated', ({data}) => {
    if (data?.session?.status === 'aborted' && children.some(child => child.id === data.sessionId))
      woken.push(caller.sessions.steer({accountId: 0, sessionId: chat.id, prompt: 'Sub-agent done.'}).then(() => 'woke', error => error.message));
  });
  await caller.sessions.delete({accountId: 0, sessionId: chat.id});
  off();
  assert.ok(woken.length >= 2, 'each child told its parent');
  assert.deepEqual([...new Set(await Promise.all(woken))], ['This chat is being deleted.']);
  await assert.rejects(caller.sessions.get({accountId: 0, sessionId: chat.id}), {code: 'NOT_FOUND'});
});

test('a purged ephemeral chat leaves as a deleted one does: no record, transcript folder, task folder or background logs', async () => {
  const {DatabaseSync} = await import('node:sqlite'), {existsSync, readdirSync: list} = await import('node:fs'), {daemon} = server.running;
  const chat = await caller.sessions.create({accountId: 0});
  await settled(chat.id);
  const database = new DatabaseSync(path.join(server.home, 'control/u/0/state.db'));
  database.prepare("update sessions set ephemeral = 1, status = 'idle', updated_at = 0 where id = ?").run(chat.id);
  database.close();
  const task = path.join(server.home, 'task/u/0'), control = path.join(server.home, 'control/u/0/sessions');
  const transcript = path.join(control, `${new Date().toISOString().slice(0, 10)}_${chat.id}`), log = path.join(task, 'background', `${chat.id}.bt-1.stdout.log`);
  for (const folder of [transcript, path.join(task, 'sessions', chat.id), path.join(task, 'background')]) mkdirSync(folder, {recursive: true});
  writeFileSync(path.join(transcript, 'messages.jsonl'), '');
  writeFileSync(path.join(task, 'sessions', chat.id, 'summary.md'), 'what it did');
  writeFileSync(log, 'output');
  await daemon.lifecycle.purgeEphemeral();
  await assert.rejects(caller.sessions.get({accountId: 0, sessionId: chat.id}), {code: 'NOT_FOUND'});
  assert.deepEqual([list(control).some(name => name.endsWith(`_${chat.id}`)), existsSync(path.join(task, 'sessions', chat.id)), existsSync(log)], [false, false, false]);
});
