import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import path from 'node:path';
import {after, afterEach, test} from 'node:test';
import {Window} from 'happy-dom';
import type {ViteDevServer} from 'vite';
import {browserBindingOf, type BrowserBinding} from '../platform/binding.ts';
import type {Daemon} from '../platform/daemon.ts';
import {createToaster} from '../settings/toasts.ts';
import {createEditor, READY_EVENT, type EditorDeps} from './editor.ts';
import {createOmnibox, type OmniboxApi} from './omnibox/controller.ts';
import type {Match} from './omnibox/match.ts';
import type {NewTabProps} from './view/NewTab.tsx';
import {dragEvent, droppedTransfer} from '../chat/testing.ts';

const HTML = readFileSync(new URL('../../aux-newtab.html', import.meta.url), 'utf8');
const BODY = /<body>([\s\S]*)<\/body>/.exec(HTML)![1]!;
const browser = new Window({url: 'http://localhost/aux-newtab.html'});
for (const name of ['window', 'document', 'navigator', 'history', 'HTMLElement', 'Element', 'Node', 'MutationObserver', 'getComputedStyle', 'requestAnimationFrame', 'cancelAnimationFrame', 'localStorage'] as const)
  Object.defineProperty(globalThis, name, {value: name === 'window' ? browser : browser[name as 'document'], configurable: true, writable: true});
Object.assign(globalThis, {IS_REACT_ACT_ENVIRONMENT: true});
const document = browser.document as unknown as Document;

let vite: ViteDevServer;
let act: typeof import('react').act;
let mountNewTab: (props: NewTabProps) => Promise<void>;
let unmountAll: () => Promise<void>;

// Set up as the file loads: node:test counts a top-level before() against the first test's timeout.
{
  const {createServer} = await import('vite');
  vite = await createServer({configFile: false, root: path.join(import.meta.dirname, '../..'), appType: 'custom', logLevel: 'error', server: {middlewareMode: true, hmr: false, ws: false}, optimizeDeps: {noDiscovery: true, include: []}});
  const {NewTab} = (await vite.ssrLoadModule('/src/newtab/view/NewTab.tsx')) as typeof import('./view/NewTab.tsx');
  await (await vite.ssrLoadModule('/src/chat/composer/view/Menus.tsx')).preloadMenuBodies();
  const react = await import('react');
  const {createRoot} = await import('react-dom/client');
  act = react.act;
  const roots: ReturnType<typeof createRoot>[] = [];
  unmountAll = () => act(async () => void roots.splice(0).forEach(root => root.unmount()));
  mountNewTab = async props => {
    const root = createRoot(document.getElementById('root')!);
    roots.push(root);
    await act(async () => root.render(react.createElement(NewTab, props)));
    await act(async () => void (await new Promise(resolve => setTimeout(resolve, 5))));
  };
}
after(() => vite.close());
afterEach(() => unmountAll());

/** The page as its HTML alone leaves it, in a mode, with anything already typed. */
function page(given: {mode?: 'search' | 'ask'; typed?: string; storage?: Record<string, string>; tabStorage?: Record<string, string>; startingText?: string; draftPageId?: string; omnibox?: EditorDeps['omnibox']} = {}) {
  document.body.innerHTML = BODY;
  document.documentElement.dataset.newTabMode = given.mode ?? 'search';
  const field = document.getElementById('nt-field')!;
  if (given.typed) field.textContent = given.typed;
  const stored: Record<string, string> = {...given.storage};
  const tabStored: Record<string, string> = {...given.tabStorage};
  const held: (() => void)[] = [];
  const went: string[] = [];
  const frames: (() => void)[] = [];
  const deps: EditorDeps = {
    document,
    storage: {getItem: key => stored[key] ?? null, setItem: (key, value) => void (stored[key] = value), removeItem: key => void delete stored[key]},
    sessionStorage: {getItem: key => tabStored[key] ?? null, setItem: (key, value) => void (tabStored[key] = value), removeItem: key => void delete tabStored[key]},
    startingText: given.startingText,
    draftPageId: async () => given.draftPageId,
    omnibox: given.omnibox,
    navigate: url => void went.push(url),
    later: run => void held.push(run),
    nextFrame: run => void frames.push(run),
    isIncognito: false,
  };
  const editor = createEditor(deps);
  const key = (name: string, more: object = {}) => {
    const event = new browser.KeyboardEvent('keydown', {key: name, bubbles: true, cancelable: true, ...more});
    field.dispatchEvent(event as unknown as Event);
    return event.defaultPrevented;
  };
  const type = (text: string) => {
    field.textContent = text;
    field.dispatchEvent(new browser.Event('input', {bubbles: true}) as unknown as Event);
  };
  const runFrames = () => frames.splice(0).forEach(run => run());
  /** Lets the held draft write happen. */
  const elapse = () => held.splice(0).forEach(run => run());
  return {editor, field, stored, tabStored, elapse, went, key, type, runFrames, hint: () => document.getElementById('nt-hint')!.textContent, mode: () => document.documentElement.dataset.newTabMode};
}

// ---- The page's own HTML, and the editor before the page script

test('the page’s HTML carries the first frame: the field, both placeholders, the hint, the switch and the empty slots, with no inline script', () => {
  const prevChrome = (globalThis as {chrome?: unknown}).chrome;
  try {
    (globalThis as {chrome?: unknown}).chrome = {i18n: {getMessage: (name: string) => (name === 'own@b2f8fd6392' ? 'Neuer Tab' : '')}};
    page();
    assert.equal(document.title, 'Neuer Tab');
  } finally {
    if (prevChrome === undefined) delete (globalThis as {chrome?: unknown}).chrome;
    else (globalThis as {chrome?: unknown}).chrome = prevChrome;
  }
  page();
  assert.equal(document.title, 'New Tab');
  const field = document.getElementById('nt-field')!;
  assert.deepEqual([field.getAttribute('contenteditable'), field.hasAttribute('autofocus'), field.getAttribute('spellcheck'), field.dataset.placeholderSearch], ['plaintext-only', true, 'false', 'Search or type a URL']);
  assert.deepEqual([...document.querySelectorAll('#nt-switch button')].map(button => button.textContent), ['Search', 'Aux']);
  assert.deepEqual(['nt-scope', 'nt-overlay', 'nt-results', 'nt-panel', 'nt-chips', 'nt-nudges', 'root'].map(id => document.getElementById(id)?.childNodes.length), Array(7).fill(0));
  assert.deepEqual([...HTML.matchAll(/<script\b[^>]*>/g)].map(([tag]) => /\ssrc=/.test(tag)), [true, true], 'every script is a file');
  assert.match(HTML, /<style>[\s\S]*first-frame\.css[\s\S]*<\/style>/, 'the first frame’s rules are written into the page');
  assert.ok(HTML.indexOf('newtab-theme.js') < HTML.indexOf('type="module"'), 'the theme script comes before any module');
});

test('letters typed before the editor script are still in the field afterwards; the card’s held shadow is let go two frames later', () => {
  const {editor, runFrames} = page({typed: 'exam'});
  assert.equal(editor.text(), 'exam');
  let isReady = false;
  browser.addEventListener(READY_EVENT, () => (isReady = true));
  runFrames();
  assert.deepEqual([document.getElementById('nt-card')!.hasAttribute('data-initializing'), isReady], [true, false]);
  runFrames();
  assert.deepEqual([document.getElementById('nt-card')!.hasAttribute('data-initializing'), isReady], [false, true]);
});

test('the starting text is what was typed, else the address’s, else in Aux mode the draft; the prompt invites a question', async () => {
  const draft = {'aux.chat-draft.v3:new-tab': JSON.stringify({version: 2, plainText: 'half a thought'})};
  assert.equal(page({typed: 'typed', startingText: 'from the address', tabStorage: draft, mode: 'ask'}).editor.text(), 'typed');
  assert.equal(page({startingText: 'from the address', tabStorage: draft, mode: 'ask'}).editor.text(), 'from the address');
  const restored = page({tabStorage: draft, mode: 'ask'});
  assert.deepEqual([restored.editor.text(), restored.field.dataset.placeholderAsk], ['half a thought', 'Ask anything…']);
  // In Search mode the draft waits, and comes back on the first switch to Aux while the field is empty.
  const waiting = page({tabStorage: draft});
  assert.equal(waiting.editor.text(), '');
  waiting.key('Tab');
  assert.deepEqual([waiting.mode(), waiting.editor.text()], ['ask', 'half a thought']);
  // A draft under the shared scope moves to the page's own scope, once: there it is kept in both storages.
  const moved = page({tabStorage: draft, draftPageId: 'p_1'});
  await new Promise(resolve => setImmediate(resolve));
  const record = JSON.stringify({version: 2, plainText: 'half a thought'});
  assert.deepEqual([moved.tabStored['aux.chat-draft.v3:new-tab'], moved.tabStored['aux.chat-draft.v3:newtab-page:p_1'], moved.stored['aux.chat-draft.v3:newtab-page:p_1']], [undefined, record, record]);
  const kept = page({storage: {'aux.chat-draft.v3:newtab-page:p_1': JSON.stringify({version: 2, plainText: 'wq'})}, draftPageId: 'p_1', mode: 'ask'});
  const told: string[] = [];
  kept.editor.subscribe(what => void told.push(what));
  assert.equal(kept.editor.text(), '');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(kept.editor.text(), 'wq');
  // A draft brought back is not an edit; text a chip puts in is.
  kept.editor.write('a chip’s prompt');
  assert.deepEqual([told, kept.editor.text()], [['text'], 'a chip’s prompt']);
  // The older text-only draft is read when the new one is absent, and removed by the next write.
  const older = page({tabStorage: {'aux.chat-draft-text.v1:new-tab': 'from before'}, mode: 'ask'});
  assert.equal(older.editor.text(), 'from before');
  older.type('from before, and more');
  older.elapse();
  assert.deepEqual(older.tabStored, {'aux.chat-draft.v3:new-tab': JSON.stringify({version: 2, plainText: 'from before, and more'})});
});

test('before the page script: Tab follows its table and never leaves the field; the switch changes mode and saves it', () => {
  const {key, type, mode, hint, stored, editor} = page();
  assert.equal(key('Tab'), true, 'Tab is kept in the field');
  assert.deepEqual([mode(), stored['aux.new-tab.omnibox-mode.v2']], ['ask', 'ask']);
  type('book a table');
  key('Tab');
  assert.deepEqual([mode(), hint()], ['ask', 'Tabagain to switch']);
  key('a');
  assert.equal(hint(), 'Tabto switch', 'another key cancels the second Tab');
  key('Tab');
  key('Tab');
  assert.deepEqual([mode(), editor.text()], ['search', 'book a table'], 'the text is carried');
  key('Tab', {repeat: true});
  assert.equal(mode(), 'search', 'a held Tab counts once');
  (document.querySelector('#nt-switch [data-mode="ask"]') as unknown as HTMLElement).click();
  assert.equal(mode(), 'ask');
  assert.equal(key('Tab', {metaKey: true}), false);
});

test('a mode saved elsewhere (another New Tab, Settings, the agent) applies at once, as a switch does, without taking the focus or saving again', () => {
  // A window of its own: every editor made on the shared one is still listening there.
  const own = new Window({url: 'http://localhost/aux-newtab.html'});
  const ownDocument = own.document as unknown as Document;
  ownDocument.body.innerHTML = BODY;
  const root = ownDocument.documentElement;
  root.dataset.newTabMode = 'search';
  const saved: string[] = [];
  const editor = createEditor({
    document: ownDocument,
    storage: {getItem: () => null, setItem: (key, value) => void saved.push(`${key}=${value}`), removeItem: () => {}},
    sessionStorage: {getItem: () => null, setItem: () => {}, removeItem: () => {}},
    startingText: undefined, draftPageId: async () => undefined, omnibox: undefined, navigate: () => {}, later: () => {}, nextFrame: () => {}, isIncognito: false,
  });
  const told: string[] = [];
  editor.subscribe(what => void told.push(what));
  const saveElsewhere = (key: string | undefined, newValue: string | undefined) => own.dispatchEvent(new own.StorageEvent('storage', {key, newValue}));
  const field = ownDocument.getElementById('nt-field')!;
  field.blur();
  saveElsewhere('aux.new-tab.omnibox-mode.v2', 'ask');
  assert.deepEqual([root.dataset.newTabMode, told, saved, ownDocument.activeElement === field], ['ask', ['mode'], [], false], 'the focus stays where it was');
  field.focus();
  saveElsewhere('aux.new-tab.omnibox-mode.v2', 'search');
  assert.deepEqual([root.dataset.newTabMode, ownDocument.activeElement === field], ['search', true], 'a focused field keeps it');
  saveElsewhere('aux.new-tab.omnibox-mode.v2', 'chat');
  saveElsewhere('theme', 'ask');
  saveElsewhere(undefined, undefined);
  assert.deepEqual([root.dataset.newTabMode, told, saved], ['search', ['mode', 'mode'], []], 'another key, or a value that is no mode, changes nothing');
  own.close();
});

test('a startup search keeps a saved HTTP address and cancels an edited submission', async () => {
  type Answer = (id: string, answer: {input: string; matches: Match[]}) => void;
  const answers = new Set<Answer>();
  const omnibox = {
    createSession: async () => 'startup', queryAutocomplete: async () => {}, openPopupSelection: async () => {},
    onAutocompleteResultChanged: {addListener: (listener: Answer) => answers.add(listener), removeListener: (listener: Answer) => answers.delete(listener)},
  };
  const made = page({omnibox});
  const address = 'intranet.example:8080/guide';
  const result = {input: address, matches: [{type: 'history-url', destinationUrl: 'http://' + address}]};
  made.type(address);
  made.key('Enter');
  await Promise.resolve();
  for (const answer of answers) answer('startup', result);
  assert.deepEqual(made.went, ['http://' + address]);
  made.key('Enter');
  await Promise.resolve();
  made.type('another search');
  assert.equal(answers.size, 0);
  made.elapse();
  assert.deepEqual(made.went, ['http://' + address]);
});

test('before the page script: Enter navigates a direct address; in Aux mode the message is kept for the composer; nothing during a composition', () => {
  const search = page({typed: 'localhost:3000'});
  search.key('Enter');
  assert.deepEqual(search.went, ['http://localhost:3000']);
  const ask = page({mode: 'ask', typed: '  plan the trip '});
  ask.key('Enter');
  assert.deepEqual([ask.editor.pending.ask, ask.went], ['plan the trip', []]);
  assert.equal(ask.key('Enter', {shiftKey: true}), false, 'Shift+Enter is a new line');
  const composing = page({typed: 'example.com'});
  composing.field.dispatchEvent(new browser.Event('compositionstart') as unknown as Event);
  composing.key('Enter');
  composing.key('Tab');
  assert.deepEqual([composing.went, composing.mode()], [[], 'search']);
});

test("the composer's editor takes Aux mode's field with its text and caret once no composition is going, and the text goes back to the plain field in Search mode", () => {
  const {editor, field, type} = page({mode: 'search'});
  const log: string[] = [];
  let caret = 0;
  const adapter = {setText: (next: string) => void log.push(`text:${next}`), setCaret: (offset: number) => ((caret = offset), log.push(`caret:${offset}`)), caret: () => caret, focus: () => void log.push('focus')};
  type('hello');
  field.dispatchEvent(new browser.Event('compositionstart') as unknown as Event);
  editor.attachRich(adapter);
  assert.deepEqual([document.documentElement.dataset.newTabRich, log], [undefined, []], 'waits for the composition to end');
  field.dispatchEvent(new browser.Event('compositionend') as unknown as Event);
  return Promise.resolve().then(() => {
    assert.equal(document.documentElement.dataset.newTabRich, '');
    assert.deepEqual(log, [], 'Search mode: the plain field stays the field');
    editor.setMode('ask');
    assert.deepEqual(log, ['text:hello', 'caret:5', 'focus']);
    caret = 11;
    editor.fromRich('hello there');
    assert.equal(field.textContent, 'hello there', 'the plain field holds what the editor has');
    editor.setMode('search');
    assert.deepEqual([field.textContent, editor.mode()], ['hello there', 'search']);
  });
});

test('an emptied field keeps no stray line break; a draft is saved only in Aux mode, a quarter second after typing, and at once when the page is hidden', () => {
  const {type, field, stored, tabStored, key, elapse} = page();
  const kept = () => tabStored['aux.chat-draft.v3:new-tab'];
  type('searching');
  elapse();
  assert.equal(kept(), undefined);
  field.innerHTML = '<br>';
  field.dispatchEvent(new browser.Event('input', {bubbles: true}) as unknown as Event);
  assert.equal(field.childNodes.length, 0);
  key('Tab');
  type('a dr');
  type('a draft');
  assert.equal(kept(), undefined, 'the write is held');
  elapse();
  assert.deepEqual([kept(), stored['aux.chat-draft.v3:new-tab']], [JSON.stringify({version: 2, plainText: 'a draft'}), undefined], 'the shared scope is kept for the tab only');
  type('a draft, longer');
  window.dispatchEvent(new browser.Event('pagehide') as unknown as Event);
  assert.equal(JSON.parse(kept()!).plainText, 'a draft, longer');
  type('');
  elapse();
  assert.equal(kept(), undefined);
});

test('the preview is the page’s own HTML with a bar added, so what is looked at is what ships', () => {
  const preview = readFileSync(new URL('../../aux-newtab-preview.html', import.meta.url), 'utf8');
  const withoutBar = preview.replace(/\s*<form class="preview-bar"[\s\S]*?<p class="preview-said" id="preview-said"><\/p>/, '');
  assert.equal(/<body>([\s\S]*)<\/body>/.exec(withoutBar)![1], BODY);
});

test('a sent composer stays drawn for capture while the next New Tab draft keeps only unsent edits', () => {
  const {editor, type, tabStored, elapse} = page({mode: 'ask'});
  const attachment = {id: 'follow-up-tab'};
  type('plan a trip and check the weather');
  editor.saveAfterSend('and check the weather', [attachment]);
  window.dispatchEvent(new browser.Event('pagehide') as unknown as Event);
  elapse();
  assert.equal(editor.text(), 'plan a trip and check the weather');
  assert.deepEqual(JSON.parse(tabStored['aux.chat-draft.v3:new-tab']!), {version: 2, plainText: 'and check the weather', attachments: [attachment]});
});

// ---- With the page script

const site = (url: string): Match => ({type: 'history-url', contents: url.replace(/^https?:\/\//, ''), description: `Page at ${url}`, destinationUrl: url, fillIntoEdit: url.replace(/^https?:\/\//, ''), supportsDeletion: true});
const searchFor = (text: string): Match => ({type: 'search-what-you-typed', contents: text, description: 'Search', destinationUrl: `https://search.example/?q=${text}`, fillIntoEdit: text, isSearchType: true});

/** A connected account's one model: with none, nothing is sent. */
const MODEL = {provider: 'anthropic', id: 'm1', name: 'Model One'};

async function loaded(given: Parameters<typeof page>[0] & {mutate?: Daemon['mutate']; query?: Daemon['query']; subscribe?: NewTabProps['around']['subscribe']; hasNoAccount?: {until: boolean}; pendingAsk?: string; pendingFiles?: File[]; browserBinding?: () => Promise<BrowserBinding | undefined>; prefs?: NewTabProps['around']['prefs']; welcome?: NewTabProps['welcome']; badgeSeen?: NewTabProps['badgeSeen']; loadNewChat?: NewTabProps['loadNewChat']} = {}) {
  const made = page(given);
  made.editor.pending.ask = given.pendingAsk;
  made.editor.pending.files.push(...(given.pendingFiles ?? []));
  const drawn: string[] = [];
  const calls: unknown[][] = [];
  const shown: unknown[][] = [];
  const api = {createSession: async () => ({sessionId: 's1'}), ...Object.fromEntries(['notifySessionStarted', 'stopAutocomplete', 'notifySessionAbandoned', 'destroySession', 'onFocusChanged', 'queryAutocomplete', 'setPopupSelection', 'openPopupSelection', 'openAutocompleteMatch', 'deleteAutocompleteMatch', 'executeAction', 'activateKeyword'].map(name => [name, async (...parameters: unknown[]) => void calls.push([name, ...parameters])]))} as unknown as OmniboxApi;
  const box = createOmnibox({api, editor: made.editor, later: () => () => {}, nextFrame: run => run(), navigate: url => void made.went.push(url), topSites: async () => [], deleteVisit: undefined, toast: () => {}, setMode: made.editor.setMode, ownOrigin: 'chrome-extension://aux'});
  made.editor.handlers.key = event => box.key(event);
  made.editor.subscribe(what => (what === 'mode' ? (made.editor.mode() === 'search' ? box.start() : box.stop()) : made.editor.mode() === 'search' ? box.textChanged() : undefined));
  if (made.editor.mode() === 'search') box.start();
  const daemon = {binding: async () => (given.hasNoAccount && !given.hasNoAccount.until ? Promise.reject(new Error('No account for this profile.')) : {accountId: 4, browserProfile: null}), query: given.query ?? (async procedure => (procedure === 'models.listAvailable' ? [MODEL] : {})), get: async () => [], mutate: given.mutate ?? (async () => ({id: 'chat9'}))} as unknown as Daemon;
  await mountNewTab({
    editor: made.editor,
    box,
    isIncognito: false,
    slot: id => document.getElementById(id),
    showChat: (...chat) => void shown.push(chat),
    ...(given.welcome ? {welcome: given.welcome} : {}),
    ...(given.badgeSeen ? {badgeSeen: given.badgeSeen} : {}),
    ...(given.loadNewChat ? {loadNewChat: given.loadNewChat} : {}),
    around: {loadDaemon: async () => daemon, fetchService: async () => [], storage: made.editor ? {getItem: key => made.stored[key] ?? null, setItem: (key, value) => void (made.stored[key] = value)} : (undefined as never), toaster: createToaster(), manifestVersion: '2.0.0', now: () => 1_000, prefs: given.prefs ?? {}, open: () => {}, ask: () => {}, onDrawn: part => void drawn.push(part), ...(given.browserBinding ? {browserBinding: given.browserBinding} : {}), ...(given.subscribe ? {subscribe: given.subscribe} : {})},
  });
  const during = async (work: () => unknown) => {
    drawn.length = 0;
    await act(async () => void (await work()));
    return [...drawn];
  };
  made.field.focus();
  await act(async () => void made.field.dispatchEvent(new browser.Event('focus') as unknown as Event));
  return {...made, box, during, calls, shown, rows: () => [...document.querySelectorAll('.nt-row')].map(row => row.textContent)};
}

test('removing the last New Tab mention detaches its context and undo restores it without touching other attachments', async () => {
  const {editor, during, type} = await loaded({mode: 'ask', typed: '@Trip notes @Trip notes $search '});
  const chat = {id: 'chat:trip', type: 'chat', name: 'Trip notes'};
  const tab = {id: 'tab:17', type: 'tab', name: 'Map', targetId: '17'};
  await during(() => editor.handlers.restoreAttachments!([chat, tab]));
  await during(() => editor.fromRich('@Trip notes '));
  assert.deepEqual(editor.handlers.attachments?.(), [chat, tab]);
  await during(() => editor.fromRich(''));
  assert.deepEqual(editor.handlers.attachments?.(), [tab]);
  assert.equal(document.querySelectorAll('.nt-ask__attachments li').length, 1);
  await during(() => editor.fromRich('@Trip notes '));
  assert.deepEqual(editor.handlers.attachments?.(), [tab, chat]);
  await during(() => type(''));
  assert.deepEqual(editor.handlers.attachments?.(), [tab]);
});

test('a keystroke draws the list’s rows and the overlay, and nothing else on the page', async () => {
  const {during, type, box, rows} = await loaded();
  assert.ok(document.querySelector('.nt-chip'), 'the chips are on the page');
  const first = await during(() => type('exa'));
  assert.deepEqual([[...new Set(first)].sort(), rows()], [['overlay', 'row:0'], ['exa Search']]);
  const answer = await during(() => box.answered('s1', {input: 'exa', matches: [searchFor('exa'), site('https://example.com'), site('https://exact.org')]}));
  assert.deepEqual([...new Set(answer)].filter(part => !part.startsWith('row:') && part !== 'overlay'), []);
  assert.equal(rows().length, 3);
  // The same answer again, and one with more rows behind the same first row at four or more: nothing is drawn.
  assert.deepEqual(await during(() => box.answered('s1', {input: 'exa', matches: [searchFor('exa'), site('https://example.com'), site('https://exact.org')]})), []);
});

test('moving the pointer to another row draws those two rows only; the field never loses its text to the list', async () => {
  const {during, type, box, field} = await loaded();
  await during(() => type('exa'));
  await during(() => box.answered('s1', {input: 'exa', matches: [searchFor('exa'), site('https://example.com'), site('https://exact.org'), site('https://exam.net')]}));
  assert.deepEqual((await during(() => box.hover(1))).sort(), ['row:1']);
  assert.deepEqual((await during(() => box.hover(3))).sort(), ['row:1', 'row:3']);
  assert.deepEqual([field.textContent, document.querySelector('.nt-row[aria-selected="true"]')?.id, field.getAttribute('aria-controls')], ['exa', 'nt-row-3', 'nt-list']);
});

test('the letters that match what was typed are emphasized, and a completion is drawn after the typed text', async () => {
  const {during, type, box} = await loaded();
  await during(() => type('exa'));
  await during(() => box.answered('s1', {input: 'exa', matches: [site('https://example.com'), searchFor('exa')]}));
  assert.deepEqual([...document.querySelectorAll('.nt-row')[0]!.querySelectorAll('.nt-row__first b')].map(bold => bold.textContent), ['exa']);
  assert.deepEqual([document.querySelector('.nt-overlay__typed')?.textContent, document.querySelector('.nt-overlay__rest')?.textContent], ['exa', 'mple.com']);
});

test('the Chats hint brings up Chats under Home: recent chats by day, a filter the daemon applies, a chat opened here', async () => {
  const asked: Record<string, unknown>[] = [];
  const at = (daysBack: number) => new Date(1_000 - daysBack * 86_400_000).toISOString();
  const chats = [{id: 'a', title: 'Plan the trip', updatedAt: at(0), status: 'running'}, {id: 'b', title: 'Read the paper', previewText: 'Done.', updatedAt: at(3), status: 'idle'}];
  const {during, shown} = await loaded({query: async (procedure, input) => (procedure === 'sessions.listPreviewItems' ? (asked.push(input as Record<string, unknown>), chats) :
    procedure === 'projects.list' ? [{id: 'atlas', name: 'Atlas'}] : procedure === 'models.listAvailable' ? [MODEL] : {})});
  const section = () => document.querySelector('.nt-chats')!;
  assert.deepEqual([section().hasAttribute('inert'), asked.length], [true, 0], 'Chats is out of reach, and not read, until it is brought up');
  await during(() => (document.querySelector('.nt-foot .nt-sections-hint') as unknown as HTMLButtonElement).click());
  await during(() => new Promise(resolve => setTimeout(resolve, 5)));
  assert.deepEqual([section().hasAttribute('inert'), document.querySelector('.nt-content')!.hasAttribute('inert'), [...section().querySelectorAll('h2')].map(heading => heading.textContent), [...section().querySelectorAll('.nt-chats__title')].map(title => title.textContent), section().querySelector('.nt-chats__row')?.querySelector('.nt-chats__when')?.textContent],
    [false, true, ['Today', 'Previous 7 days'], ['Plan the trip', 'Read the paper'], 'Running']);
  const folder = section().querySelector('.nt-chats__projects a')!;
  assert.equal(folder.textContent, 'Atlas');
  assert.match(folder.getAttribute('href')!, /u\/4\/projects\/atlas$/);
  const heading = section().querySelector('h2 button') as unknown as HTMLButtonElement;
  await during(() => heading.click());
  assert.equal(heading.getAttribute('aria-expanded'), 'false');
  assert.deepEqual([...section().querySelectorAll('.nt-chats__items')].map(node => node.hasAttribute('inert')), [true, false]);
  await during(() => ([...section().querySelectorAll('.nt-chip')].find(chip => chip.textContent === 'Needs you') as unknown as HTMLButtonElement).click());
  await during(() => new Promise(resolve => setTimeout(resolve, 5)));
  assert.equal(heading.getAttribute('aria-expanded'), 'true');
  assert.deepEqual([asked.at(-1)?.statuses, asked.at(-1)?.limit], [['suspended'], 60]);
  await during(() => (section().querySelector('.nt-chats__row') as unknown as HTMLButtonElement).click());
  assert.deepEqual(shown, [[4, 'a']]);
});

test('New chat is a live section over Home: fetched on intent, Home\'s words go into it, it has its own history entry, and Back takes Home up again with New chat still there', async t => {
  const react = await import('react');
  const typed: string[] = [];
  const shown: boolean[] = [];
  let fetched = 0;
  // The new chat as new-chat.tsx gives it: here a stand-in that hands over its store and says whether it is all in view.
  const content = ({isShown, onChat}: {isShown: boolean; onChat(chat: unknown): void}) => {
    react.useEffect(() => onChat({typed: (text: string) => void typed.push(text)}), []);
    shown.push(isShown);
    return react.createElement('p', {className: 'stand-in'}, 'new chat');
  };
  const {during, type, editor} = await loaded({loadNewChat: async () => (fetched++, content as never)});
  const hint = document.querySelector('.nt-head .nt-sections-hint') as unknown as HTMLButtonElement;
  const section = () => document.querySelector('.nt-new')!;
  const title = (document.title = 'New Tab');
  assert.deepEqual([fetched, section().textContent], [0, ''], 'nothing is fetched for the first frame');
  await during(() => type('plan the trip'));
  await during(() => hint.dispatchEvent(new browser.PointerEvent('pointerover', {bubbles: true}) as unknown as Event));
  assert.deepEqual([fetched, section().textContent, document.documentElement.hasAttribute('data-nt-new')], [1, 'new chat', false], 'pointing at the hint fetches it; Home still shows');
  await during(() => hint.click());
  assert.deepEqual([fetched, document.querySelector('.nt-content')!.hasAttribute('inert'), section().hasAttribute('inert'), document.documentElement.hasAttribute('data-nt-new'), (history.state as {auxNewTab?: string})?.auxNewTab, document.title],
    [1, true, false, true, 'new-chat', 'New chat'], 'on its way: its own entry, its title');
  // Wait for the spring to settle in each direction, including on a busy CI runner.
  await during(() => t.waitFor(() => assert.equal(document.documentElement.style.getPropertyValue('--aux-nt-reveal'), '-1')));
  assert.deepEqual([typed, editor.text(), shown.at(-1)], [['plan the trip'], '', true]);
  // Back: Home's entry again.
  history.replaceState(null, '');
  await during(() => window.dispatchEvent(new browser.PopStateEvent('popstate', {state: null}) as unknown as Event));
  await during(() => t.waitFor(() => assert.equal(document.documentElement.hasAttribute('data-nt-new'), false)));
  assert.deepEqual([document.querySelector('.nt-content')!.hasAttribute('inert'), section().hasAttribute('inert'), document.documentElement.hasAttribute('data-nt-new'), document.title, section().textContent, fetched],
    [false, true, false, title, 'new chat', 1], 'Home, and New chat still live above it');
});

test('with New Tab hints off none of the three hints is drawn, a swipe still reaches Chats and New chat, and turning them on elsewhere brings them back at once', async () => {
  localStorage.setItem('aux.new-tab.hints.v1', '0');
  try {
    let fetched = 0;
    const {during} = await loaded({loadNewChat: async () => (fetched++, (() => null) as never)});
    const hints = () => document.querySelectorAll('.nt-sections-hint').length;
    const swipe = (deltaY: number) => during(async () => (window.dispatchEvent(new browser.WheelEvent('wheel', {deltaY, cancelable: true}) as unknown as Event), await new Promise(resolve => setTimeout(resolve, 200))));
    assert.equal(hints(), 0, 'no hint at Home\'s head or foot, nor at Chats\' head');
    await swipe(600);
    assert.deepEqual([document.querySelector('.nt-chats')!.hasAttribute('inert'), document.querySelector('.nt-content')!.hasAttribute('inert'), hints()], [false, true, 0], 'a swipe up brings Chats');
    await swipe(-600);
    await swipe(-600);
    assert.deepEqual([fetched, document.querySelector('.nt-new')!.hasAttribute('inert'), (history.state as {auxNewTab?: string})?.auxNewTab], [1, false, 'new-chat'], 'two swipes down are Home, then New chat');
    // Settings, or the agent, turns them on in another page: the open New Tab draws them at once.
    localStorage.setItem('aux.new-tab.hints.v1', '1');
    await during(() => window.dispatchEvent(new browser.StorageEvent('storage', {key: 'aux.new-tab.hints.v1', newValue: '1'}) as unknown as Event));
    assert.deepEqual([!!document.querySelector('.nt-head .nt-sections-hint'), !!document.querySelector('.nt-foot .nt-sections-hint'), !!document.querySelector('.nt-chats .nt-sections-hint--back')], [true, true, true]);
  } finally {
    localStorage.removeItem('aux.new-tab.hints.v1');
    history.replaceState(null, '');
  }
});

test('/swarm before the rich editor loads waits for a task, then opens its coordinator and board together', async () => {
  const sent: unknown[] = [];
  const {editor, key, during, shown} = await loaded({mode: 'ask', typed: '/swarm', pendingAsk: '/swarm',
    mutate: async (procedure, input) => (sent.push([procedure, input]), {id: 'team-chat'})});
  assert.deepEqual([editor.text(), sent], ['/swarm ', []]);
  await during(() => editor.write('/swarm Test the app'));
  await during(() => key('Enter'));
  assert.equal((sent[0] as unknown[])[0], 'sessions.create');
  assert.deepEqual(sent.slice(1), [['swarm.start', {accountId: 4, sessionId: 'team-chat', prompt: 'Test the app'}]]);
  assert.deepEqual(shown, [[4, 'team-chat', 'handed']]);
  assert.equal(localStorage.getItem('aux.swarm-panel.team-chat'), '1');
  localStorage.removeItem('aux.swarm-panel.team-chat');
});

test('/goal from New Tab carries the box’s attachments as the goal’s first message; with none, the goal alone', async () => {
  const {goalRequest} = (await vite.ssrLoadModule('/src/newtab/view/NewTab.tsx')) as typeof import('./view/NewTab.tsx');
  const notes = {id: 'a1', type: 'file', name: 'notes.txt', mimeType: 'text/plain', data: 'aGVsbG8='} as unknown as Parameters<typeof goalRequest>[3][number];
  const goal = {action: 'set', objective: 'ship the report'} as const;
  assert.deepEqual(goalRequest(4, 'chat9', goal, [notes], 1_000), {accountId: 4, sessionId: 'chat9', action: 'set', objective: 'ship the report',
    message: [{role: 'user-message-metadata', attachments: [notes], timestamp: 999}, {role: 'user', content: 'ship the report', timestamp: 1_000}]});
  assert.deepEqual(goalRequest(4, 'chat9', goal, [], 1_000), {accountId: 4, sessionId: 'chat9', action: 'set', objective: 'ship the report'});
});

test('Aux 101 shows once onboarding left its flag: four steps with Back and Next, and Start browsing puts it away for good', async () => {
  let isDue = true;
  const {during} = await loaded({welcome: {isDue: async () => isDue, clear: () => void (isDue = false)}});
  await during(() => new Promise(resolve => setTimeout(resolve, 5)));
  const card = () => document.querySelector('.nt-welcome');
  const press = (label: string) => during(() => ([...card()!.querySelectorAll('button')].find(button => button.textContent === label) as unknown as HTMLButtonElement).click());
  const titles = [card()?.querySelector('h2')?.textContent];
  for (let step = 1; step < 4; step++) (await press('Next'), titles.push(card()?.querySelector('h2')?.textContent));
  await press('Back');
  assert.deepEqual([titles, card()?.querySelector('h2')?.textContent, card()?.querySelector('[role="img"]')?.getAttribute('aria-label')],
    [['Ask Aux anything', 'Aux works in your tabs', 'Your agent, your models', 'Tell us what breaks'], 'Your agent, your models', 'Step 3 of 4']);
  await press('Next');
  await press('Start browsing');
  assert.deepEqual([card(), isDue], [null, false]);
});

test('a message sent before the composer loaded is sent once it is ready, exactly once, and the tab goes to the chat', async () => {
  const sent: unknown[] = [];
  const {shown, editor, during} = await loaded({mode: 'ask', typed: 'plan the trip', pendingAsk: 'plan the trip', mutate: async (path, input) => (sent.push([path, (input as {message: {content: string}[]}).message[0]!.content]), {id: 'chat9'})});
  await during(() => new Promise(resolve => setTimeout(resolve, 5)));
  assert.deepEqual([sent, shown, editor.pending.ask], [[['sessions.createAndPrompt', 'plan the trip']], [[4, 'chat9', 'handed']], undefined]);
});

test('Enter in Aux mode creates the chat and shows it; a failure keeps the text and says why', async t => {
  const sent: unknown[] = [];
  const ok = await loaded({mode: 'ask', typed: 'plan the trip', storage: {'aux.last-final-confirm.v2': 'false'},
    query: async procedure => procedure === 'settings.getAll' ? {defaultPermissionMode: 'full-access'} : procedure === 'models.listAvailable' ? [MODEL] : [],
    mutate: async (procedure, input) => {
      const {message, permissionMode, runtimeConfig} = input as {message: {content: string}[]; permissionMode: string; runtimeConfig: {finalConfirm: boolean}};
      sent.push([procedure, message[0]!.content, permissionMode, runtimeConfig.finalConfirm]);
      return {id: 'chat9'};
    }});
  await ok.during(() => ok.key('Enter'));
  await ok.during(() => new Promise(resolve => setTimeout(resolve, 5)));
  assert.deepEqual(sent, [['sessions.createAndPrompt', 'plan the trip', 'full-access', false]]);
  assert.deepEqual([ok.shown, ok.editor.text(), document.querySelector('.nt-ask')?.getAttribute('data-open')], [[[4, 'chat9', 'handed']], 'plan the trip', 'true']);
  const failed = await loaded({mode: 'ask', typed: 'plan the trip', mutate: async () => Promise.reject(new Error('The daemon is starting.'))});
  await failed.during(() => failed.key('Enter'));
  await failed.during(() => new Promise(resolve => setTimeout(resolve, 5)));
  assert.deepEqual([failed.editor.text(), document.querySelector('.nt-notice .composer-notice')?.textContent, failed.shown], ['plan the trip', 'The daemon is starting.', []]);
  const notice = document.querySelector('.nt-notice')!;
  assert.equal(notice.nextElementSibling?.id, 'nt-card');
  const exit = Promise.withResolvers<void>();
  t.mock.method(notice.querySelector('[role="alert"]')!, 'animate', () => ({finished: exit.promise}));
  await failed.during(() => (notice.querySelector('[aria-label="Dismiss"]') as HTMLButtonElement).click());
  assert.ok(notice.querySelector('[role="alert"]'), 'the notice stays until its exit animation finishes');
  await failed.during(() => exit.resolve());
  assert.ok(!notice.querySelector('[role="alert"]'));
  assert.equal(failed.editor.text(), 'plan the trip');
});

test('the capsule makes room for submit only with input, and the Search arrow opens the browser result', async () => {
  const {during, type, box, went} = await loaded();
  const submit = () => document.querySelector<HTMLButtonElement>('#nt-end .nt-send button')!;
  const isShown = () => submit().parentElement!.dataset.shown;
  assert.equal(isShown(), 'false');
  await during(() => type('parks'));
  assert.deepEqual([isShown(), submit().getAttribute('aria-label'), submit().disabled], ['true', 'Search', false]);
  await during(() => box.answered('s1', {input: 'parks', matches: [searchFor('parks')]}));
  await during(() => submit().click());
  assert.deepEqual(went, ['https://search.example/?q=parks']);
});

test('switching typed Search text to Aux exposes Send and the selected Project constrains its model', async () => {
  const sent: Record<string, unknown>[] = [];
  const made = await loaded({
    mode: 'search',
    typed: 'Check this project',
    query: async procedure => {
      if (procedure === 'models.listAvailable') return [MODEL, {provider: 'openai', id: 'gpt', name: 'Project model', availableThinkingLevels: ['medium']}];
      if (procedure === 'projects.list') return [{id: 'p1', name: 'Studio', modelPolicy: {allowedProviders: ['openai'], preferred: {provider: 'openai', modelId: 'gpt'}}}];
      return {};
    },
    mutate: async (_procedure, input) => (sent.push(input as Record<string, unknown>), {id: 'project-chat'}),
  });
  await made.during(() => made.editor.setMode('ask'));
  assert.ok(document.querySelector('#nt-card[data-composing] .nt-send[data-shown="true"]'));
  assert.equal(document.querySelector<HTMLButtonElement>('[aria-label="Send"]')?.disabled, false);
  await made.during(() => {
    // The Project is chosen in the + menu's Projects pane (Menus.tsx PlusRows).
    const trigger = document.querySelector<HTMLButtonElement>('button[aria-label="Add tabs or files"]')!;
    trigger.click();
    trigger.nextElementSibling!.dispatchEvent(Object.assign(new browser.Event('beforetoggle'), {newState: 'open'}) as unknown as Event);
  });
  await made.during(() => [...document.querySelectorAll<HTMLButtonElement>('.kit-menu__item')].find(row => row.textContent?.startsWith('Project'))!.click());
  await made.during(() => [...document.querySelectorAll<HTMLButtonElement>('button[role="radio"]')].find(button => button.textContent?.includes('Studio'))!.click());
  await made.during(() => made.key('Enter'));
  assert.deepEqual([sent[0]?.projectId, sent[0]?.model], ['p1', {provider: 'openai', modelId: 'gpt', thinkingLevel: 'medium', fastMode: false}]);
});

test('the New Tab attachment menu attaches the files from its only chooser', async () => {
  const {during, mode} = await loaded({mode: 'search'});
  const trigger = document.querySelector<HTMLButtonElement>('button[aria-label="Add tabs or files"]')!;
  await during(() => {
    trigger.focus();
    trigger.click();
    trigger.nextElementSibling!.dispatchEvent(Object.assign(new browser.Event('beforetoggle'), {newState: 'open'}) as unknown as Event);
  });
  assert.equal(mode(), 'ask');
  assert.ok(document.activeElement === trigger || trigger.nextElementSibling!.contains(document.activeElement),
    'switching to Aux must leave Escape and arrow keys with the attachment menu');
  assert.ok(document.querySelector('.nt-send[data-shown="false"]'));
  const inputs = document.querySelectorAll<HTMLInputElement>('input[type="file"]');
  const picked = new File(['hello'], 'chosen-notes.txt', {type: 'text/plain'});
  const upload = [...document.querySelectorAll<HTMLButtonElement>('button')].find(each => each.textContent?.includes('Upload photos'))!;
  let pickerCalls = 0;
  for (const input of inputs) input.addEventListener('click', () => {pickerCalls += 1;});
  await during(() => upload.click());
  await during(() => {
    Object.defineProperty(inputs[0], 'files', {value: [picked]});
    inputs[0]!.dispatchEvent(new browser.Event('change', {bubbles: true}) as unknown as Event);
  });
  assert.equal(pickerCalls, 1);
  assert.ok(document.querySelector('.nt-ask')?.textContent?.includes(picked.name));
  assert.ok(document.querySelector('#nt-card[data-composing] .nt-send[data-shown="true"]'));
});

test('a send carries this tab’s browser binding when the browser gives one, and files pasted before the composer loaded are attached', async () => {
  const sent: Record<string, unknown>[] = [];
  const binding = {profileId: 'P1', browserMode: 'default', windowId: 3, anchorTargetId: 'T7'} as const;
  const {key, during} = await loaded({mode: 'ask', typed: 'plan the trip', browserBinding: async () => binding, pendingFiles: [new File(['hello'], 'notes.txt', {type: 'text/plain'})], mutate: async (_path, input) => (sent.push(input as Record<string, unknown>), {id: 'chat9'})});
  await during(() => new Promise(resolve => setTimeout(resolve, 20)));
  assert.ok(document.querySelector('.nt-ask')?.textContent?.includes('notes.txt'), 'the pasted file is in the strip');
  await during(() => key('Enter'));
  await during(() => new Promise(resolve => setTimeout(resolve, 5)));
  assert.ok(sent[0]);
  assert.deepEqual([sent[0].browserBinding, (sent[0].message as unknown[]).length, 'research' in sent[0]], [binding, 2, false]);
  assert.deepEqual(browserBindingOf({accountId: 4, browserProfile: {profileId: 'P1'}}, false, {id: 5, windowId: 3}, [{id: 'T5', type: 'page', tabId: 5}, {id: 'W', type: 'worker'}]), {profileId: 'P1', browserMode: 'default', windowId: 3, anchorTargetId: 'T5'});
  assert.equal(browserBindingOf({accountId: 4, browserProfile: null}, false, {id: 5, windowId: 3}, [{id: 'T5', type: 'page', tabId: 5}]), undefined);
});

test('with no connected account the Ask controls keep their places, in the card and under it, every one disabled, say so, and there is no Send', async () => {
  // The page asks every 2 s until the profile connects; it connects once this is checked, so the asking stops.
  const noAccount = {until: false};
  const {during} = await loaded({mode: 'ask', hasNoAccount: noAccount});
  await during(() => new Promise(resolve => setTimeout(resolve, 20)));
  // On the card's one line, + where the magnifier was and the microphone before the switch; the rest under the card.
  const line = [...document.querySelectorAll('#nt-plus > .nt-line-part, #nt-end > .nt-line-part')];
  const buttons = (within: Element) => [...within.querySelectorAll('button')] as unknown as HTMLButtonElement[];
  const below = document.querySelector('.nt-below .composer-below')!;
  assert.deepEqual(
    [document.querySelector('.nt-ask__status')?.textContent, line.map(part => [part.hasAttribute('data-aux-account-unavailable'), part.getAttribute('title')]), [...line, below].map(part => buttons(part).map(button => button.getAttribute('aria-label') ?? button.textContent)), [...line, below].flatMap(buttons).every(button => button.disabled)],
    ['Profile disconnected — AI options unavailable', [[true, 'AI options are unavailable until this browser profile connects.'], [true, 'AI options are unavailable until this browser profile connects.']], [['Composer options'], ['Dictate'], ['No project', 'Act without asking', 'Model unavailable', 'Reasoning unavailable']], true],
  );
  noAccount.until = true;
  await during(() => new Promise(resolve => setTimeout(resolve, 2_200)));
  assert.deepEqual([document.querySelector('.nt-ask__status'), document.querySelector('[aria-label="Send"]') !== null], [null, true], 'once it connects, the toolbar is the usual one');
});

test('with no provider connected, never or no longer, Send is off, Return sends nothing and the panel says where one is added', async () => {
  // A home that never connected has no default; one that just disconnected may still be told its old default until the daemon moves it.
  for (const settings of [{}, {defaultModel: {provider: 'vercel-ai-gateway', modelId: 'meta/muse-ember', thinkingLevel: 'medium', fastMode: false}}]) {
    const sent: unknown[] = [];
    const {key, during, editor} = await loaded({mode: 'ask', typed: 'hello', query: async procedure => (procedure === 'settings.getAll' ? settings : []), mutate: async (procedure, input) => (sent.push([procedure, input]), {id: 'chat9'})});
    await during(() => new Promise(resolve => setTimeout(resolve, 5)));
    await during(() => editor.write('hello there'));
    await during(() => key('Enter'));
    await during(() => new Promise(resolve => setTimeout(resolve, 5)));
    const send = document.querySelector('[aria-label="Send"]') as unknown as HTMLButtonElement;
    assert.deepEqual([sent, send.disabled, document.querySelector('.nt-ask__status')?.textContent, document.querySelector('.nt-notice .composer-notice'), editor.text()], [[], true, 'Connect your provider in Settings > Models.', null, 'hello there']);
  }
});


test('a model read refused while the daemon starts is retried instead of becoming No model', async () => {
  let asked = 0;
  await loaded({mode: 'ask', typed: 'hello', query: async procedure => {
    if (procedure !== 'models.listAvailable') return {};
    asked++;
    if (asked === 1) throw new TypeError('fetch failed');
    return [MODEL];
  }});
  assert.equal(asked, 1);
  await act(async () => void (await new Promise(resolve => setTimeout(resolve, 1_100))));
  assert.equal(asked, 2);
  assert.equal(document.querySelector('.nt-ask__status')?.textContent ?? '', '');
});

test('Return pressed before the models arrived waits for them: none connected sends nothing', async () => {
  const sent: unknown[] = [];
  let answer!: (list: unknown[]) => void;
  const first = new Promise<unknown[]>(resolve => (answer = resolve));
  let asked = 0;
  const {during} = await loaded({mode: 'ask', typed: 'hello', pendingAsk: 'hello', query: async procedure => (procedure === 'models.listAvailable' ? (asked++ === 0 ? first : []) : {}), mutate: async (procedure, input) => (sent.push([procedure, input]), {id: 'chat9'})});
  await during(() => new Promise(resolve => setTimeout(resolve, 5)));
  answer([]);
  await during(() => new Promise(resolve => setTimeout(resolve, 5)));
  assert.deepEqual([sent, document.querySelector('.nt-ask__status')?.textContent], [[], 'Connect your provider in Settings > Models.']);
});

test('New Tab updates its default model when models:inventory-changed fires after CLI detection completes', async () => {
  const SECOND = {provider: 'claude-code', id: 'claude-opus', name: 'Claude Opus'};
  let available: unknown[] = [];
  let settings: Record<string, unknown> = {};
  let emit: (event: {name: string; data: Record<string, unknown>}) => void = () => {};
  const {during} = await loaded({
    mode: 'ask',
    query: async procedure => (procedure === 'models.listAvailable' ? available : procedure === 'settings.getAll' ? settings : []),
    subscribe: (_patterns, listener) => ((emit = listener), () => {}),
  });
  await during(() => new Promise(resolve => setTimeout(resolve, 5)));
  assert.equal(document.querySelector('.composer-trigger--model .composer-trigger__label')?.textContent, 'No model');

  available = [MODEL, SECOND];
  settings = {defaultModel: {provider: SECOND.provider, modelId: SECOND.id, thinkingLevel: 'high', fastMode: false}};
  await during(async () => {
    emit({name: 'models:inventory-changed', data: {}});
    await new Promise(resolve => setTimeout(resolve, 10));
  });
  assert.equal(document.querySelector('.composer-trigger--model .composer-trigger__label')?.textContent, 'Claude Opus');
});

test('New Tab retries a transient settings.getAll failure and loads the saved default model', async () => {
  const SECOND = {provider: 'openai', id: 'gpt-5', name: 'GPT-5'};
  let settingsCalls = 0;
  await loaded({
    mode: 'ask',
    query: async procedure => {
      if (procedure === 'models.listAvailable') return [MODEL, SECOND];
      if (procedure === 'settings.getAll') {
        settingsCalls++;
        if (settingsCalls === 1) throw new TypeError('fetch failed');
        return {defaultModel: {provider: SECOND.provider, modelId: SECOND.id, thinkingLevel: 'high', fastMode: false}};
      }
      return [];
    },
  });
  await act(async () => void (await new Promise(resolve => setTimeout(resolve, 1_100))));
  assert.ok(settingsCalls >= 2);
  assert.equal(document.querySelector('.composer-trigger--model .composer-trigger__label')?.textContent, 'GPT-5');
});

test('New Tab re-reads settings when parallel settings.getAll resolved empty before models.listAvailable adopted the default', async () => {
  const SECOND = {provider: 'openai', id: 'gpt-5', name: 'GPT-5'};
  let adopted = false;
  let resolveModels!: (list: unknown[]) => void;
  const modelsPromise = new Promise<unknown[]>(resolve => (resolveModels = resolve));
  const {during} = await loaded({
    mode: 'ask',
    query: async procedure => {
      if (procedure === 'models.listAvailable') return modelsPromise;
      if (procedure === 'settings.getAll') {
        return adopted ? {defaultModel: {provider: SECOND.provider, modelId: SECOND.id, thinkingLevel: 'high', fastMode: false}} : {defaultModel: {provider: 'aux-best-available', modelId: 'best'}};
      }
      return [];
    },
  });
  await during(() => new Promise(resolve => setTimeout(resolve, 5)));
  adopted = true;
  await during(async () => {
    resolveModels([MODEL, SECOND]);
    await new Promise(resolve => setTimeout(resolve, 15));
  });
  assert.equal(document.querySelector('.composer-trigger--model .composer-trigger__label')?.textContent, 'GPT-5');
});

// ---- The default-browser nudge (11): macOS asks in a dialog of its own, so the answer is read when the window is back

/** New Tab with the default-browser nudge showing (a provider with no agent to suggest), over a browser that answers `isDefault`. */
async function nudged(isDefault: {now: boolean}) {
  const calls: string[] = [];
  const made = await loaded({
    query: async procedure => (procedure === 'settings.getAll' ? {defaultModel: {provider: 'other'}} : [MODEL]),
    prefs: {getDefaultBrowserState: async () => (calls.push('get'), {isDefault: isDefault.now, canSet: true, policyDisabled: false}), setAsDefaultBrowser: async () => void calls.push('set')},
  });
  await made.during(() => new Promise(resolve => setTimeout(resolve, 5)));
  const button = () => [...document.querySelectorAll<HTMLButtonElement>('.nt-nudge button')].find(each => each.textContent === 'Set as default');
  const back = () => made.during(async () => (browser.dispatchEvent(new browser.Event('focus')), await new Promise(resolve => setTimeout(resolve, 5))));
  return {...made, calls, button, back};
}

test('Set as default stays pressed while macOS asks, and the nudge goes once the window is back with Aux the default (note 08)', async () => {
  const isDefault = {now: false};
  const {during, button, back, calls, stored} = await nudged(isDefault);
  await during(async () => (button()!.click(), await new Promise(resolve => setTimeout(resolve, 5))));
  assert.deepEqual([calls.includes('set'), button()?.disabled], [true, true], 'asked once, and held while the dialog is up');
  isDefault.now = true;
  await back();
  assert.deepEqual([document.querySelector('.nt-nudge'), stored['nudge.defaultBrowser.dismissedUntil']], [null, undefined]);
});

test('"Keep" the other browser puts the nudge away for good instead of leaving it asking', async () => {
  const {during, button, back, stored} = await nudged({now: false});
  await during(async () => (button()!.click(), await new Promise(resolve => setTimeout(resolve, 5))));
  await back();
  assert.deepEqual([document.querySelector('.nt-nudge'), stored['nudge.defaultBrowser.dismissedUntil']], [null, String(Number.MAX_SAFE_INTEGER)]);
});

test('Aux made the default elsewhere (System Settings) hides the nudge when the window is back, with nothing pressed', async () => {
  const isDefault = {now: false};
  const {back, button, stored} = await nudged(isDefault);
  assert.ok(button(), 'the nudge shows');
  isDefault.now = true;
  await back();
  assert.deepEqual([document.querySelector('.nt-nudge'), stored['nudge.defaultBrowser.dismissedUntil']], [null, undefined]);
});

// ---- A folder dropped on the card in Aux mode

const ATLAS = {id: 'p-atlas', name: 'atlas', workspacePath: '/Users/someone/Aux/projects/atlas'};
const WEB = `${ATLAS.workspacePath}/packages/web`;
/** New Tab in Aux mode over a daemon whose `projects.forFolder` finds `project` (in git or not), recording what is asked. */
async function dropPage({project = ATLAS, git = true, forFolder}: {project?: typeof ATLAS; git?: boolean; forFolder?: Daemon['mutate']} = {}) {
  const asked: unknown[][] = [];
  const made = await loaded({mode: 'ask', typed: 'Fix the build',
    query: async procedure => procedure === 'models.listAvailable' ? [MODEL] : procedure === 'projects.list' ? [] : procedure === 'projects.get' ? {...project, newChat: {git, workspace: 'local'}} : {},
    mutate: async (procedure, input) => {
      asked.push([procedure, input]);
      if (procedure === 'projects.forFolder') return forFolder ? forFolder(procedure, input) : {project, created: false, folder: (input as {folder: string}).folder, git};
      return procedure === 'projects.warmWorktree' ? {warming: git} : {id: 'chat9'};
    }});
  const card = document.getElementById('nt-omnibox')!;
  const drag = (type: string, transfer: object, to: EventTarget | null = null, at: EventTarget = card) => made.during(() => void dragEvent(browser as unknown as {Event: typeof Event}, type, at, transfer, to));
  const drop = async (transfer: object) => {
    await drag('dragenter', transfer);
    await drag('dragover', transfer);
    await drag('drop', transfer);
    await made.during(() => new Promise(resolve => setTimeout(resolve, 5)));
  };
  return {...made, asked, card, drag, drop};
}
const plusShows = () => [document.querySelector('#nt-plus .composer-trigger__label')?.textContent, document.querySelector('#nt-plus .composer-trigger__detail')?.textContent];
const DropFile = browser.File as unknown as typeof File;

test('a folder dropped on New Tab is where the new chat works: projects.forFolder, the Project and folder on the +, Local or New worktree, and the chat starts there', async () => {
  const {asked, drop, during, key} = await dropPage();
  await drop(droppedTransfer({folders: [WEB], File: DropFile}));
  assert.deepEqual(asked.filter(([procedure]) => procedure === 'projects.forFolder'), [['projects.forFolder', {accountId: 4, folder: WEB}]]);
  assert.deepEqual(plusShows(), ['atlas', 'packages/web']);
  assert.ok(document.querySelector('.nt-below .composer-trigger--workspace'), 'a repository offers Local or New worktree');
  assert.equal(document.querySelector('.nt-ask .composer-attachments'), null, 'the folder is not attached as context');
  await during(() => key('Enter'));
  const sent = asked.find(([procedure]) => procedure === 'sessions.createAndPrompt')?.[1] as {projectId?: string; cwd?: string} | undefined;
  assert.deepEqual([sent?.projectId, sent?.cwd], ['p-atlas', WEB]);
});

test('a file dropped on New Tab is attached as before, and sets nothing about where the chat works', async () => {
  const {asked, drop} = await dropPage();
  await drop(droppedTransfer({files: [new DropFile(['hello'], 'notes.txt', {type: 'text/plain'})], File: DropFile}));
  assert.deepEqual([asked.filter(([procedure]) => procedure === 'projects.forFolder'), plusShows()], [[], [undefined, undefined]]);
  assert.ok(document.querySelector('.nt-ask')?.textContent?.includes('notes.txt'));
});

test('a folder outside git dropped on New Tab: its own Project and folder on the +, with no Local or New worktree choice', async () => {
  const notes = {id: 'p-notes', name: 'Trip notes', workspacePath: '/Users/someone/Documents/trips'};
  const {drop} = await dropPage({project: notes, git: false});
  await drop(droppedTransfer({folders: [`${notes.workspacePath}/porto`], File: DropFile}));
  assert.deepEqual(plusShows(), ['Trip notes', 'porto']);
  assert.equal(document.querySelector('.nt-below .composer-trigger--workspace'), null);
});

test('New Tab shows where a drop goes while it is dragged over the card, and clears it when it leaves or is dropped', async () => {
  const {drag, drop, card} = await dropPage();
  const transfer = droppedTransfer({folders: [WEB], File: DropFile});
  const highlight = () => card.querySelector('.nt-drop')?.textContent;
  await drag('dragenter', transfer);
  assert.equal(highlight(), 'Drop files to attach, or a folder to work in it');
  assert.ok(card.querySelector('.nt-drop > svg.lucide-folder-input'), 'led by the folder glyph');
  await drag('dragleave', transfer, document.getElementById('nt-field'));
  assert.ok(highlight(), 'moving onto another part of the card keeps it');
  await drag('dragleave', transfer, document.body);
  assert.equal(highlight(), undefined, 'leaving the card clears it');
  await drop(transfer);
  assert.equal(highlight(), undefined, 'the drop clears it');
});

test('a folder New Tab can’t use says so plainly, and the chat keeps no folder', async () => {
  const {drop} = await dropPage({forFolder: async () => Promise.reject(new Error(`There is no folder at ${WEB}.`))});
  await drop(droppedTransfer({folders: [WEB], File: DropFile}));
  assert.deepEqual([document.querySelector('.nt-notice .composer-notice')?.textContent, plusShows()], [`There is no folder at ${WEB}.`, [undefined, undefined]]);
});

test('a paused Mac gets one account action and clears it on sign-in in another window', async () => {
  let status = 'paused', resumed: (() => void) | undefined;
  const {during} = await loaded({
    badgeSeen: {get:async () => undefined, set() {}},
    query: async path => path === 'accounts.get' ? {mode:'cloud',authStatus:status} : path === 'models.listAvailable' ? [MODEL] : {},
    subscribe(patterns, notify) {
      if (patterns.includes('account:updated')) resumed = () => notify({name:'account:updated',data:{accountId:4}});
      return () => {};
    },
  });
  assert.match(document.querySelector('.nt-nudge')?.textContent ?? '', /Your Aux account is paused/);
  status = 'active';
  await during(() => resumed!());
  assert.doesNotMatch(document.querySelector('.nt-nudge')?.textContent ?? '', /account is paused/);
});

test('sidebar Widgets use this Space’s New Tab pins and write their order back to Home', async () => {
  const {widgetFixture} = await import('../widgets/fixture.ts');
  const {WidgetSidebar} = (await vite.ssrLoadModule('/src/widgets/WidgetSidebar.tsx')) as typeof import('../widgets/WidgetSidebar.tsx');
  const react = await import('react');
  const {createRoot} = await import('react-dom/client');
  const library = widgetFixture();
  library.widgets[0]!.spaceId = 'here';
  library.widgets[1]!.spaceId = 'away';
  const writes: unknown[][] = [];
  const firstRead = Promise.withResolvers<typeof library>();
  const daemon = {
    binding: async () => ({accountId: 4}),
    query: () => firstRead.promise,
    mutate: async (...args: unknown[]) => writes.push(args),
  } as unknown as Daemon;
  const host = {loadDaemon: async () => daemon, space: async () => 'here', open() {}};
  document.body.innerHTML = '<div id="root"></div>';
  const root = createRoot(document.getElementById('root')!);
  const click = (label: string) => act(async () => document.querySelector<HTMLButtonElement>(`[aria-label="${label}"]`)!.click());
  try {
    await act(async () => root.render(react.createElement(WidgetSidebar, {host, close() {}})));
    assert.equal(document.querySelectorAll('main [role=status] .widget-placeholder').length, 3);
    await act(async () => { firstRead.resolve(library); });
    assert.equal(document.querySelector('.widget-placeholder'), null);
    assert.deepEqual([...document.querySelectorAll<HTMLButtonElement>('.widget-open')].map(button => button.title), ['Weather', 'Visitors']);
    await click('Arrange');
    await click('Move Weather later');
    assert.deepEqual(writes, [['widgets.reorder', {surface: 'home', ids: ['traffic', 'weather'], accountId: 4}]]);
    await click('Done');
    await click('Open Weather');
    assert.equal(document.querySelector('header h1')?.textContent, 'Weather');
    await click('Back');
    assert.equal(document.querySelector('header h1')?.textContent, 'Widgets');
  } finally {
    await act(async () => root.unmount());
  }
});
