import assert from 'node:assert/strict';
import {existsSync, lstatSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {after, test} from 'node:test';

const {createChatFolders, folderSlug, freeFolder, isEmptyFolder, withFolder, NAME_TRIES} = await import(new URL('../src/data/chat-folders.ts', import.meta.url).href);
const home = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'aux-chat-folders-')));
after(() => rmSync(home, {recursive: true, force: true}));

/** A store of chats in memory, and Projects by folder, with the host's other parts as plain functions. */
function folders({chats = [], projects = [], words = ''} = {}) {
  const root = path.join(home, `${Math.random().toString(36).slice(2)}`, 'Aux', 'Chats'), taskRoot = path.join(home, 'task/u/0');
  const store = new Map(chats.map(chat => [chat.id, {cwd: taskRoot, permission: {files: {readableRoots: [taskRoot], writableRoots: [taskRoot], outsideWrite: 'deny'}}, toolState: {bash: {cwd: taskRoot}}, ...chat}]));
  const updates = [], trashed = [];
  const made = createChatFolders(root, {
    taskRoot: () => taskRoot,
    chat: (_, id) => store.get(id),
    update: (_, id, fields) => (updates.push([id, fields]), Object.assign(store.get(id), fields)),
    usedByAnother: (id, folder) => [...store.values()].some(chat => chat.id !== id && (chat.cwd === folder || chat.cwd?.startsWith(`${folder}/`))),
    usedByProject: folder => projects.some(project => project === folder || project.startsWith(`${folder}/`)),
    firstWords: async () => words,
    defaultTitles: new Set(['New chat']),
    trash: async folder => void trashed.push(folder),
  });
  return {made, root, taskRoot, store, updates, trashed, projects};
}

test('a folder name is the title as a short lowercase slug, cut at a word', () => {
  assert.equal(folderSlug('Make a simple Next.js website and run dev locally on localhost'), 'make-a-simple-next-js-website-and-run-dev');
  assert.equal(folderSlug('Café crème: résumé'), 'cafe-creme-resume');
  assert.equal(folderSlug('日本語のタイトル'), '', 'nothing Latin is left');
  assert.equal(folderSlug('a'.repeat(60)), 'a'.repeat(48), 'one word longer than the limit is cut');
});

test('a taken name gets -2, -3 …: on disk (a dangling link too) or named by another chat; the search ends', () => {
  const root = path.join(home, 'free');
  mkdirSync(path.join(root, 'site'), {recursive: true});
  symlinkSync(path.join(home, 'nowhere'), path.join(root, 'site-2'));
  assert.equal(freeFolder(root, 'site', () => false), path.join(root, 'site-3'), 'a dangling link is something there');
  assert.equal(freeFolder(root, 'site', folder => folder.endsWith('site-3')), path.join(root, 'site-4'));
  assert.throws(() => freeFolder(root, 'site', () => true), /No free folder name for site/, `it gives up after ${NAME_TRIES} names`);
});

test('a CLI chat with no Project gets its folder before its first turn, named from its title, and keeps it from then on', async () => {
  const {made, root, store, updates} = folders({chats: [{id: 'chatA1234567', title: 'Make a simple Next.js website'}]});
  assert.equal(existsSync(root), false, 'nothing is made before a turn needs it');
  const folder = await made.prepare(0, 'chatA1234567');
  assert.equal(folder, path.join(root, 'make-a-simple-next-js-website'));
  const chat = store.get('chatA1234567');
  assert.deepEqual([chat.cwd, chat.toolState.bash.cwd, lstatSync(folder).isDirectory()], [folder, folder, true]);
  assert.equal(await made.prepare(0, 'chatA1234567'), undefined, 'the next turn keeps it, empty or not: its working folder never changes');
  assert.equal(existsSync(folder), true);
  chat.title = 'Portfolio site';
  assert.equal(await made.prepare(0, 'chatA1234567'), undefined, 'a later title is never a rename');
  assert.equal(updates.length, 1);
});

test('the permission gains exactly the folder, read and write, and the chat’s own values win; no access mode is written in', async () => {
  const {made, store, taskRoot} = folders({chats: [{id: 'chatP1234567', title: 'Site', permissionMode: 'read-only', toolState: {plan: true},
    permission: {rules: {deny: [{type: 'tool', tool: 'webfetch'}]}, files: {readableRoots: [], writableRoots: [], outsideRead: 'deny', outsideWrite: 'deny'}}}]});
  const folder = await made.prepare(0, 'chatP1234567');
  assert.deepEqual(store.get('chatP1234567').permission, {rules: {allow: [], approved: [], deny: [{type: 'tool', tool: 'webfetch'}], ask: []},
    files: {readableRoots: [folder], writableRoots: [folder], outsideRead: 'deny', outsideWrite: 'deny'}});
  assert.deepEqual(withFolder({files: {readableRoots: [taskRoot], outsideRead: 'ask'}}, '/x').files, {readableRoots: ['/x', taskRoot], writableRoots: ['/x'], outsideRead: 'ask'});
});

test('a chat with no title of its own is named from its first words', async () => {
  const {made, root} = folders({chats: [{id: 'chatB1234567', title: 'New chat'}], words: 'What is 2 + 2?'});
  assert.equal(await made.prepare(0, 'chatB1234567'), path.join(root, 'what-is-2-2'));
});

test('chats in a Project, sub-agents, incognito chats and chats in a folder of the person’s own get no folder', async () => {
  const mine = path.join(home, 'mine');
  mkdirSync(mine, {recursive: true});
  const {made, root} = folders({chats: [{id: 'project', projectId: 'p1'}, {id: 'child', parentId: 'project'}, {id: 'incognito', incognito: true},
    {id: 'temporary', ephemeral: true}, {id: 'own', cwd: mine}]});
  for (const id of ['project', 'child', 'incognito', 'temporary', 'own']) assert.equal(await made.prepare(0, id), undefined, id);
  assert.equal(existsSync(root), false);
});

test('a link is never taken for a folder: a dangling one at the name is skipped, one put in place of a chat’s folder gets it a new one', async () => {
  const {made, root, store} = folders({chats: [{id: 'first', title: 'Site'}, {id: 'second', title: 'Site'}]});
  mkdirSync(root, {recursive: true});
  symlinkSync(path.join(home, 'gone'), path.join(root, 'site'));
  const first = await made.prepare(0, 'first');
  assert.equal(first, path.join(root, 'site-2'), 'no spin on a name whose mkdir fails');
  rmSync(first, {recursive: true});
  symlinkSync(home, first);
  assert.equal(made.owns(first), false, 'a link out of the root is not Aux’s');
  assert.equal(made.of(store.get('first')), null);
  assert.equal(await made.prepare(0, 'first'), path.join(root, 'site-3'), 'the chat gets a real folder again, and the link is left alone');
  assert.equal(lstatSync(first).isSymbolicLink(), true);
  const second = await made.prepare(0, 'second');
  assert.equal(second, path.join(root, 'site-4'));
  rmSync(second, {recursive: true});
  assert.equal(await made.prepare(0, 'second'), second, 'its own folder gone missing is made again where it was');
});

test('an empty folder goes with its chat or at start; one holding anything, another chat’s or a Project’s stays', async () => {
  const {made, store, projects} = folders({chats: [{id: 'a', title: 'Alpha'}, {id: 'b', title: 'Beta'}, {id: 'c', title: 'Gamma'}, {id: 'd', title: 'Delta'}]});
  const alpha = await made.prepare(0, 'a'), beta = await made.prepare(0, 'b'), gamma = await made.prepare(0, 'c'), delta = await made.prepare(0, 'd');
  writeFileSync(path.join(alpha, '.DS_Store'), '');
  writeFileSync(path.join(beta, 'index.html'), '');
  projects.push(gamma);
  assert.equal(made.removeIfEmpty(store.get('a')), true);
  assert.equal(existsSync(alpha), false);
  assert.equal(made.removeIfEmpty(store.get('b')), false, 'it holds something');
  assert.equal(made.removeIfEmpty(store.get('c')), false, 'a Project works there');
  store.delete('d');
  assert.deepEqual(made.sweep(new Set([gamma, beta])), ['delta'], 'at start, an empty folder no chat works in goes');
  assert.equal(existsSync(delta), false);
  assert.equal(existsSync(gamma), true);
  assert.equal(isEmptyFolder(path.join(home, 'nowhere')), false, 'a missing folder is never taken for an empty one');
});

test('deleting a chat moves its folder to the Trash only when asked, never while another chat or a Project holds it', async () => {
  const {made, store, trashed, projects} = folders({chats: [{id: 'kept', title: 'Kept site'}, {id: 'shared', title: 'Shared'}, {id: 'project', title: 'Project'}]});
  const kept = await made.prepare(0, 'kept');
  writeFileSync(path.join(kept, 'index.html'), '');
  assert.deepEqual(made.of(store.get('kept')), {path: kept, exists: true, shared: false});
  await made.trash(store.get('kept'));
  assert.deepEqual(trashed, [kept], 'to the Trash, not removed');
  const shared = await made.prepare(0, 'shared');
  store.set('fork', {id: 'fork', cwd: shared});
  await assert.rejects(made.trash(store.get('shared')), /Another chat or a Project works in this folder/);
  const project = await made.prepare(0, 'project');
  projects.push(path.join(project, 'web'));
  assert.equal(made.of(store.get('project')).shared, true, 'a Project inside it holds it');
  await assert.rejects(made.trash(store.get('project')), /Another chat or a Project works in this folder/);
  assert.equal(made.of({id: 'p', projectId: 'p1', cwd: shared}), null, 'a chat in a Project has no folder of Aux’s');
  assert.deepEqual(trashed, [kept]);
});

test('a CLI works in the chat\'s own folder only while no Project holds it: a fork made a Project there makes it the person\'s (CLI-302)', async () => {
  const {made, store, projects} = folders({chats: [{id: 'site', title: 'Site'}]});
  const own = await made.prepare(0, 'site');
  assert.equal(made.workFolder(store.get('site')), own);
  projects.push(own);
  assert.equal(made.workFolder(store.get('site')), undefined);
  assert.equal(made.workFolder({id: 'p', projectId: 'p1', cwd: own}), undefined, 'nor for a chat in a Project');
});
