import assert from 'node:assert/strict';
import {readdirSync, readFileSync} from 'node:fs';
import path from 'node:path';
import {after, test} from 'node:test';
import {Window} from 'happy-dom';
import {standInChat} from '../session/stand-in.ts';
import {assistant, text, user} from '../testing.ts';
import type {FileActions} from '../view/changed-files.ts';
import {HOST_NEEDS} from './hosts.ts';

const SOURCE = path.join(import.meta.dirname, '../..');
/** Each place that mounts a chat's frame, and the kind of host it is at each mount, in the file's order. */
const PLACES = {
  'app/ChatAside.tsx': ['side', 'side'],
  'app/ChatPage.tsx': ['page', 'new chat'],
  'chat/page/main.tsx': ['panel'],
};

test('every place that mounts a chat frame is listed, and writes its host with chatHost and its kind', () => {
  const found: Record<string, string[]> = {};
  for (const file of readdirSync(SOURCE, {recursive: true, encoding: 'utf8'}).filter(name => /\.tsx$/.test(name) && !/(^|\/)preview\//.test(name)).sort()) {
    const mounts = readFileSync(path.join(SOURCE, file), 'utf8').split(/<ChatFrame(?=\s)/).slice(1);
    // A mount runs to the next one or the file's end, which is past its own `host=`.
    if (mounts.length) found[file] = mounts.map(mount => /\bhost=\{chatHost\('([^']+)'/.exec(mount)?.[1] ?? 'not written with chatHost');
  }
  assert.deepEqual(found, PLACES);
  assert.deepEqual([...new Set(Object.values(PLACES).flat())].sort(), Object.keys(HOST_NEEDS).sort());
});

test('a host that shows an existing chat gives the files its turns made, and a way to the chat menu', () => {
  const needs: Record<string, readonly string[]> = HOST_NEEDS;
  for (const kind of ['page', 'panel', 'side']) assert.ok(needs[kind]!.includes('files'), `${kind} gives no files`);
  assert.ok(needs.page!.includes('headerMiddle') && needs.panel!.includes('openFullView'));
});

const browser = new Window({url: 'http://localhost/'});
for (const name of ['window', 'document', 'navigator', 'HTMLElement', 'Element', 'Node', 'MutationObserver', 'getComputedStyle', 'requestAnimationFrame', 'cancelAnimationFrame', 'localStorage'] as const)
  Object.defineProperty(globalThis, name, {value: name === 'window' ? browser : browser[name as 'document'], configurable: true, writable: true});
Object.assign(globalThis, {IS_REACT_ACT_ENVIRONMENT: true, ResizeObserver: class {observe() {} disconnect() {}}});
const {createServer} = await import('vite');
const vite = await createServer({configFile: false, root: path.join(SOURCE, '..'), appType: 'custom', logLevel: 'error', server: {middlewareMode: true, hmr: false, ws: false}, optimizeDeps: {noDiscovery: true, include: []}});
let unmount = () => {};
after(() => (unmount(), vite.close()));

const {ChatFrame} = (await vite.ssrLoadModule('/src/chat/frame/ChatFrame.tsx')) as typeof import('./ChatFrame.tsx');
await vite.ssrLoadModule('/src/chat/view/MarkdownRenderer.tsx');
await vite.ssrLoadModule('/src/chat/view/ChangedFiles.tsx');
const {chatHost} = (await vite.ssrLoadModule('/src/chat/frame/hosts.ts')) as typeof import('./hosts.ts');
const react = await import('react');
const {createRoot} = await import('react-dom/client');

test('with the files, a picture the turn made is its card in the panel and the side frame too; without them only its path is read', async () => {
  const read: string[] = [];
  const nothing = async () => {};
  const files: FileActions = {open() {}, apps: async () => [], openWith: nothing, openOnMac: nothing, reveal: nothing, copyFile: nothing, copyPath: nothing, rename: nothing, remove: nothing, read: async file => (read.push(file), new Blob([])), toast() {}};
  const standIn = await standInChat({
    messages: [user(1_000, 'Draw a red circle.'), assistant(2_000, [text('Done: artifacts/red-circle.png')])],
    replies: {
      'sessions.messageRows': [{id: '0', messageKey: 'user:1000', role: 'user'}, {id: '1', messageKey: 'assistant:2000', role: 'assistant'}],
      'sessions.listRuns': [{id: 1, jsonlReadOffset: 0, jsonlReadSize: 2, finishedAt: new Date(3_000).toISOString(), filesChanged: [{type: 'created', path: 'artifacts/red-circle.png'}]}],
    },
  });
  const cards = async (frame: 'panel' | 'side', host: import('./ChatFrame.tsx').FrameHost) => {
    unmount();
    browser.document.body.innerHTML = '';
    const root = createRoot(browser.document.body.appendChild(browser.document.createElement('div')) as unknown as HTMLElement);
    unmount = () => react.act(() => root.unmount());
    await react.act(async () => root.render(react.createElement(ChatFrame, {chat: standIn.chat, frame, host})));
    return [...browser.document.querySelectorAll('.chat-file__name')].map(name => name.textContent);
  };
  const panel = chatHost('panel', {newChat() {}, files, openFullView() {}, close() {}, recentChats: async () => [], openChat() {}, openSettings() {}, subagents: {previews: async () => [], liveToolCalls: async () => [], open() {}}});
  assert.deepEqual(await cards('panel', panel), ['red-circle.png']);
  assert.deepEqual(await cards('side', chatHost('side', {newChat() {}, files})), ['red-circle.png']);
  assert.ok(read.includes('artifacts/red-circle.png'));
  assert.deepEqual(await cards('panel', {newChat() {}}), []);
});

test('the live views (the agent tab card and the Mac view) float over the full page only, never the panel or a side chat (owner, 2026-12-01)', async () => {
  const standIn = await standInChat({messages: [user(1_000, 'Find it.')]});
  const views = async (frame: 'page' | 'panel' | 'side') => {
    unmount();
    browser.document.body.innerHTML = '';
    const root = createRoot(browser.document.body.appendChild(browser.document.createElement('div')) as unknown as HTMLElement);
    unmount = () => react.act(() => root.unmount());
    await react.act(async () => root.render(react.createElement(ChatFrame, {chat: standIn.chat, frame, host: {newChat() {}, tabView: react.createElement('i', {className: 'card'})}})));
    return browser.document.querySelectorAll('.live-views .card').length;
  };
  assert.deepEqual([await views('page'), await views('panel'), await views('side')], [1, 0, 0]);
});
