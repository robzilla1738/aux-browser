// A folder dropped on the chat: on a new chat it is where the chat works, its Project found or made
// through `projects.forFolder` and shown on the composer's + as a picked folder is; on an open chat it goes with the
// message as context, as in 780. Every drop is the browser's own sequence of drag events over the chat.
import assert from 'node:assert/strict';
import path from 'node:path';
import {after, test} from 'node:test';
import {Window} from 'happy-dom';
import type {ViteDevServer} from 'vite';
import {standInChat, type StandInOptions} from '../session/stand-in.ts';
import {assistant, dragEvent, droppedTransfer, text, user} from '../testing.ts';
import type {ChatFrameProps} from './ChatFrame.tsx';

const browser = new Window({url: 'http://localhost/'});
for (const name of ['window', 'document', 'navigator', 'HTMLElement', 'Element', 'Node', 'MutationObserver', 'getComputedStyle', 'requestAnimationFrame', 'cancelAnimationFrame', 'localStorage'] as const)
  Object.defineProperty(globalThis, name, {value: name === 'window' ? browser : browser[name as 'document'], configurable: true, writable: true});
Object.assign(globalThis, {IS_REACT_ACT_ENVIRONMENT: true, ResizeObserver: class {observe() {} disconnect() {}}});

let vite: ViteDevServer;
let act: typeof import('react').act;
let unmountLast = () => {};
let mount: (props: Omit<ChatFrameProps, 'onRowDrawn' | 'onListDrawn'>) => Promise<void>;

// Set up as the file loads: node:test counts a top-level before() against the first test's timeout.
{
  const {createServer} = await import('vite');
  vite = await createServer({configFile: false, root: path.join(import.meta.dirname, '../../..'), appType: 'custom', logLevel: 'error', server: {middlewareMode: true, hmr: false, ws: false}, optimizeDeps: {noDiscovery: true, include: []}});
  const {ChatFrame} = (await vite.ssrLoadModule('/src/chat/frame/ChatFrame.tsx')) as typeof import('./ChatFrame.tsx');
  await vite.ssrLoadModule('/src/chat/view/MarkdownRenderer.tsx');
  await vite.ssrLoadModule('/src/chat/composer/rich/RichField.tsx');
  const react = await import('react');
  const {createRoot} = await import('react-dom/client');
  act = react.act;
  let root: ReturnType<typeof createRoot> | undefined;
  mount = async props => {
    if (root) act(() => root!.unmount());
    browser.document.body.innerHTML = '';
    root = createRoot(browser.document.body.appendChild(browser.document.createElement('div')) as unknown as HTMLElement);
    await act(async () => root!.render(react.createElement(ChatFrame, {...props, onRowDrawn() {}, onListDrawn() {}})));
  };
  unmountLast = () => (root ? act(() => root!.unmount()) : undefined);
}
after(() => (unmountLast(), vite.close()));

const REPOSITORY = {id: 'p-aux', name: 'aux', workspacePath: '/Users/someone/Code/aux'};
const NOTES = {id: 'p-notes', name: 'Trip notes', workspacePath: '/Users/someone/Documents/trips'};
const WEB = `${REPOSITORY.workspacePath}/packages/web`;

/** A chat over the stand-in daemon that answers `projects.forFolder` for `project` (in git or not), recording the calls. */
async function open(given: StandInOptions & {project?: typeof REPOSITORY; git?: boolean; forFolder?: unknown} = {}) {
  const asked: unknown[] = [];
  const project = given.project ?? REPOSITORY, git = given.git ?? true;
  const standIn = await standInChat({...given, replies: {
    'projects.forFolder': given.forFolder ?? ((input: {folder: string}) => (asked.push(input), {project, created: false, folder: input.folder, git})),
    'projects.get': () => ({...project, newChat: {git, workspace: 'local'}}),
    'projects.warmWorktree': {warming: git},
    ...given.replies,
  }});
  await mount({chat: standIn.chat, frame: 'panel', host: {newChat() {}}});
  const zone = () => (browser.document.querySelector('[data-chat-drop-zone]') ?? browser.document.querySelector('.composer-card'))! as unknown as Element;
  const drag = (type: string, transfer: object, to: Element | null = null) => act(() => void dragEvent(browser as unknown as {Event: typeof Event}, type, zone(), transfer, to));
  /** The whole drop: in, over, and let go, then what it started has finished. */
  const drop = async (transfer: object) => {
    drag('dragenter', transfer);
    drag('dragover', transfer);
    await act(async () => void dragEvent(browser as unknown as {Event: typeof Event}, 'drop', zone(), transfer));
    await act(() => new Promise(resolve => setTimeout(resolve, 5)));
  };
  return {...standIn, asked, drag, drop};
}
const shown = (selector: string) => browser.document.querySelector(selector)?.textContent ?? undefined;
const where = () => [shown('.composer-trigger--plus .composer-trigger__label'), shown('.composer-trigger--plus .composer-trigger__detail')];
const File = browser.File as unknown as typeof globalThis.File;

test('a folder dropped on a new chat is where it works: its Project found through projects.forFolder, and shown on the + as a picked folder is', async () => {
  for (const via of ['uri-list', 'file-path'] as const) {
    const {chat, asked, drop} = await open({session: null});
    await drop(droppedTransfer({folders: [WEB], via, File}));
    assert.deepEqual(asked, [{accountId: 1, folder: WEB}], via);
    assert.deepEqual(where(), ['aux', 'packages/web'], via);
    assert.ok(browser.document.querySelector('.composer-trigger--workspace'), `${via}: a repository offers Local or New worktree`);
    assert.deepEqual([chat.choices.get().projectId, chat.choices.get().folder?.path, chat.composer.get().attachments], ['p-aux', WEB, []], via);
  }
});

test('a folder dropped on an open chat still goes with the message as context, as in 780', async () => {
  const {chat, asked, drop} = await open({messages: [user(1_000, 'Plan the release'), assistant(2_000, [text('Sure.')])]});
  await drop(droppedTransfer({folders: [WEB], File}));
  assert.deepEqual([asked, chat.composer.get().attachments.map(({type, name, path}) => ({type, name, path}))], [[], [{type: 'directory', name: 'web', path: WEB}]]);
  assert.equal(browser.document.querySelector('.composer-trigger--workspace'), null);
});

test('over an open chat the drop line is led by the attach glyph, as only attaching is possible there', async () => {
  const {drag} = await open({messages: [user(1_000, 'Plan the release'), assistant(2_000, [text('Sure.')])]});
  drag('dragenter', droppedTransfer({folders: [WEB], File}));
  assert.deepEqual([shown('.composer-drop'), Boolean(browser.document.querySelector('.composer-drop > svg.lucide-paperclip'))], ['Drop files or folders anywhere in this chat to attach', true]);
});

test('a file dropped on a new chat is attached as before, and sets nothing about where the chat works', async () => {
  const {chat, asked, drop} = await open({session: null});
  await drop(droppedTransfer({files: [new File(['hello'], 'notes.txt', {type: 'text/plain'})], File}));
  assert.deepEqual([asked, chat.choices.get().folder ?? null, chat.composer.get().attachments.map(each => each.name)], [[], null, ['notes.txt']]);
  assert.deepEqual(where(), [undefined, undefined]);
});

test('a folder outside git: the chat works there in its own Project, with no Local or New worktree choice', async () => {
  const {asked, drop} = await open({session: null, project: NOTES, git: false});
  await drop(droppedTransfer({folders: [`${NOTES.workspacePath}/porto`], File}));
  assert.deepEqual([asked, where()], [[{accountId: 1, folder: `${NOTES.workspacePath}/porto`}], ['Trip notes', 'porto']]);
  assert.equal(browser.document.querySelector('.composer-trigger--workspace'), null);
});

test('the drop highlight shows while a folder is dragged over the chat, and clears when it leaves or is dropped', async () => {
  const {drag, drop} = await open({session: null});
  const transfer = droppedTransfer({folders: [WEB], File});
  const card = browser.document.querySelector('.composer-card')! as unknown as Element;
  drag('dragenter', transfer);
  assert.equal(shown('.composer-drop'), 'Drop files to attach, or a folder to work in it');
  assert.ok(browser.document.querySelector('.composer-drop > svg.lucide-folder-input'), 'led by the folder glyph');
  drag('dragleave', transfer, card);
  assert.ok(shown('.composer-drop'), 'moving onto another part of the chat keeps it');
  drag('dragleave', transfer);
  assert.equal(shown('.composer-drop'), undefined, 'leaving the chat clears it');
  await drop(transfer);
  assert.equal(shown('.composer-drop'), undefined, 'the drop clears it');
});

test('a folder that can’t be used says so plainly, and the chat stays where it was', async () => {
  const {chat, drop} = await open({session: null, forFolder: new Error(`There is no folder at ${WEB}.`)});
  await drop(droppedTransfer({folders: [WEB], File}));
  assert.equal(shown('.composer-notice[role="alert"]'), `There is no folder at ${WEB}.`);
  assert.deepEqual([chat.choices.get().folder ?? null, where()], [null, [undefined, undefined]]);
});
