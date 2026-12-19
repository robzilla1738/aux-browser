import assert from 'node:assert/strict';
import path from 'node:path';
import {after, test} from 'node:test';
import {Window} from 'happy-dom';
import type {ViteDevServer} from 'vite';
import {standInChat, type StandInOptions} from '../chat/session/stand-in.ts';
import {assistant, framesOf, messageEvents, text, user} from '../chat/testing.ts';
import type {PopupProps} from './Popup.tsx';
import {launcherQuestion} from './question.ts';
import type {Daemon} from '../platform/daemon.ts';
import {launcherResults, openingResults, type LauncherData, type LauncherResult} from './launcher.ts';
import {translator} from '../tab-search/strings.ts';

const browser = new Window({url: 'http://localhost/'});
for (const name of ['window', 'document', 'navigator', 'HTMLElement', 'Element', 'Node', 'MutationObserver', 'DOMMatrixReadOnly', 'getComputedStyle', 'requestAnimationFrame', 'cancelAnimationFrame', 'localStorage'] as const)
  Object.defineProperty(globalThis, name, {value: name === 'window' ? browser : browser[name as 'document'], configurable: true, writable: true});
Object.assign(globalThis, {IS_REACT_ACT_ENVIRONMENT: true, ResizeObserver: class {observe() {} unobserve() {} disconnect() {}}});

let vite: ViteDevServer;
let act: typeof import('react').act;
let mount: (props: PopupProps) => void;
let render: (props: PopupProps) => void;
let unmount = () => {};

// Set up as the file loads: node:test counts a top-level before() against the first test's timeout.
{
  const {createServer} = await import('vite');
  vite = await createServer({configFile: false, root: path.join(import.meta.dirname, '../..'), appType: 'custom', logLevel: 'error', server: {middlewareMode: true, hmr: false, ws: false}, optimizeDeps: {noDiscovery: true, include: []}});
  // Markdown.tsx loads the renderer lazily: loaded here, a test's first answer does not wait on its transform.
  await vite.ssrLoadModule('/src/chat/view/MarkdownRenderer.tsx');
  await vite.ssrLoadModule('/src/minipopup/PopupTranscript.tsx');
  // Composer and Markdown load on demand. Warm Vite’s transforms before mounting their interaction tests.
  await Promise.all([
    vite.ssrLoadModule('/src/chat/view/MarkdownRenderer.tsx'),
    vite.ssrLoadModule('/src/minipopup/PopupComposer.tsx'),
    vite.ssrLoadModule('/src/chat/composer/view/Menus.tsx').then(m => m.preloadMenuBodies()),
  ]);
  const {MiniPopup} = (await vite.ssrLoadModule('/src/minipopup/Popup.tsx')) as typeof import('./Popup.tsx');
  const react = await import('react');
  const {createRoot} = await import('react-dom/client');
  act = react.act;
  let root: ReturnType<typeof createRoot> | undefined;
  mount = props => {
    if (root) act(() => root!.unmount());
    browser.document.body.innerHTML = '';
    root = createRoot(browser.document.body.appendChild(browser.document.createElement('div')) as unknown as HTMLElement);
    render = next => root!.render(react.createElement(MiniPopup, next));
    act(() => render(props));
    unmount = () => act(() => root!.unmount());
  };
}
after(() => (unmount(), vite.close()));

async function open(given: StandInOptions, more: Partial<PopupProps['host']> = {}, props: Partial<PopupProps> = {}) {
  const standIn = await standInChat(given);
  const calls: unknown[][] = [];
  const host = {setSize: (...args: Parameters<PopupProps['host']['setSize']>) => void calls.push(['setSize', ...args]), hide: () => void calls.push(['hide']), newSession: () => void calls.push(['newSession']), openInBrowser: (chatId: string) => void calls.push(['openInBrowser', chatId]), ...more};
  await act(async () => mount({chat: standIn.chat, host, placeholder: 'Ask Juno', ...props}));
  return {calls, standIn};
}
const key = (name: string, more: object = {}) => act(async () => void (globalThis.window as unknown as EventTarget).dispatchEvent(new browser.KeyboardEvent('keydown', {key: name, bubbles: true, cancelable: true, ...more}) as unknown as Event));
/** Past the time a word's sources have to answer: the list has settled on the text in the field (Launcher.tsx). */
const settled = () => act(async () => void await new Promise(resolve => setTimeout(resolve, 160)));
const button = (label: string) => browser.document.querySelector(`button[aria-label="${label}"]`) as unknown as HTMLButtonElement | null;

test('a new chat is the composer alone with its input focused, asks for 440 by 92, names the agent, and Escape hides it', async () => {
  const {calls} = await open({session: null});
  const card = browser.document.querySelector('.mini-popup')!;
  assert.deepEqual([card.getAttribute('data-state'), browser.document.querySelector('.mini-popup__header'), (browser.document.querySelector('.composer-field') as unknown as HTMLTextAreaElement).placeholder, calls], ['new', null, 'Ask Juno', [['setSize', 440, 92]]]);
  assert.equal(browser.document.activeElement, browser.document.querySelector('.composer-field'), 'typing goes to the input from the first key');
  await key('n', {metaKey: true});
  assert.equal(calls.length, 1, '⌘N does nothing on a new chat');
  await key('Escape');
  assert.deepEqual(calls.at(-1), ['hide']);
});

test('the mini popup stays open during the native file picker and resumes normal blur behavior after cancellation', async () => {
  const {calls} = await open({session: null});
  const hasFocus = browser.document.hasFocus;
  browser.document.hasFocus = () => false;
  const blur = () => act(async () => {
    browser.dispatchEvent(new browser.Event('blur'));
    await new Promise(resolve => setTimeout(resolve, 175));
  });
  try {
    await act(async () => button('Add attachment')!.click());
    await act(async () => {
      browser.document.querySelector('.kit-menu[popover]')!.dispatchEvent(Object.assign(new browser.Event('beforetoggle'), {newState: 'open'}));
    });
    const upload = [...document.querySelectorAll<HTMLButtonElement>('button.kit-menu__item')].find(item => item.textContent?.includes('Upload photos'));
    await act(async () => upload!.click());
    await blur();
    assert.equal(calls.some(([name]) => name === 'hide'), false);
    await act(async () => {
      browser.document.querySelector('input[type="file"]')!.dispatchEvent(new browser.Event('cancel', {bubbles: true}));
    });
    await blur();
    assert.equal(calls.some(([name]) => name === 'hide'), true);
  } finally {
    browser.document.hasFocus = hasFocus;
  }
});

test('with the @ list open, the first Escape closes the list and the second hides the popup', async () => {
  const {calls} = await open({session: null}, {}, {mentionable: [{id: 'tab:T1', name: 'Trains', group: 'Open Tabs'}]});
  const field = browser.document.querySelector('.composer-field') as unknown as HTMLTextAreaElement;
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(browser.HTMLTextAreaElement.prototype, 'value')!.set!;
    setter.call(field, '@');
    field.setSelectionRange(1, 1);
    field.dispatchEvent(new browser.Event('input', {bubbles: true}) as unknown as Event);
  });
  assert.ok(browser.document.querySelector('.composer-suggestions'), 'the list is open');
  const escape = () => act(async () => void field.dispatchEvent(new browser.KeyboardEvent('keydown', {key: 'Escape', bubbles: true, cancelable: true}) as unknown as Event));
  await escape();
  assert.deepEqual([browser.document.querySelector('.composer-suggestions'), calls.filter(([name]) => name === 'hide')], [null, []]);
  await escape();
  assert.deepEqual(calls.at(-1), ['hide']);
});

test('choosing a Space attaches each of its captured tabs, with its capability, as its own mention', async () => {
  const space = {attach: async () => ({tabs: [{targetId: 'T1', url: 'https://trains.example/', name: 'Trains', documentCapability: 'cap-1'}, {targetId: 'T2', url: 'https://maps.example/', name: 'Maps', documentCapability: 'cap-2'}]})};
  const {standIn} = await open({session: null}, {}, {mentionable: [{id: 'space:s1', name: 'Main', group: 'Spaces', detail: 'Attach 2 open tabs', space}]});
  const field = browser.document.querySelector('.composer-field') as unknown as HTMLTextAreaElement;
  await act(async () => {
    Object.getOwnPropertyDescriptor(browser.HTMLTextAreaElement.prototype, 'value')!.set!.call(field, '@');
    field.setSelectionRange(1, 1);
    field.dispatchEvent(new browser.Event('input', {bubbles: true}) as unknown as Event);
  });
  await act(async () => void (browser.document.querySelector('.composer-suggestions [role="option"]') as unknown as HTMLButtonElement).click());
  await act(async () => void (await new Promise(resolve => setTimeout(resolve, 0))));
  const composer = standIn.chat.composer.get();
  assert.deepEqual(composer.attachments.map(each => [each.targetId, each.documentCapability]), [['T1', 'cap-1'], ['T2', 'cap-2']]);
  assert.equal(composer.input.text, '@Trains @Maps ');
});

test('an open chat is 534 high with its header; ⌘N is a new session; Open in browser opens the chat, then hides', async () => {
  const {calls} = await open({session: {title: 'Trip plan'}, messages: [user(1, 'Plan a trip'), assistant(2, [text('Here is a plan.')])]});
  assert.deepEqual([browser.document.querySelector('.mini-popup')!.getAttribute('data-state'), browser.document.querySelector('.mini-popup__header h1')?.textContent, calls, (browser.document.querySelector('.composer-field') as unknown as HTMLTextAreaElement).placeholder], ['chat', 'Trip plan', [['setSize', 440, 534]], 'Reply, @ for context']);
  await key('n', {metaKey: true});
  await key('N', {ctrlKey: true, shiftKey: true});
  assert.deepEqual(calls.slice(1), [['newSession']]);
  await act(async () => button('Open in browser')!.click());
  await act(async () => button('Close')!.click());
  assert.deepEqual(calls.slice(2), [['openInBrowser', 'chat1'], ['hide'], ['hide']]);
});

test('a file-only follow-up offers the running CLI’s action and leaves IME confirmation to the input', async () => {
  const model = {provider: 'cursor', modelId: 'auto', thinkingLevel: 'off', fastMode: false};
  const {standIn} = await open({session: {status: 'running', model}, replies: {
    'models.listAvailable': [{id: model.modelId, provider: model.provider, name: 'Auto', steering: 'restart'}],
    'settings.getAll': {followUpBehavior: 'queue'},
  }});
  assert.ok(button('Stop'));
  await act(async () => standIn.chat.attach({type: 'file', id: 'file', name: 'notes.txt'}));
  const send = button('Send');
  assert.equal(send?.disabled, false);
  // Its tooltip is the kit's: what Return and ⌘Return each do, a line each, the keys as keycaps read by name.
  const tip = send.nextElementSibling!;
  assert.deepEqual([send.title, tip.getAttribute('role'), [...tip.querySelectorAll('.kit-keys')].map(keys => [...keys.querySelectorAll('kbd')].map(key => key.textContent).join(' ')), tip.textContent],
    ['', 'tooltip', ['↩', '⌘ ↩'], 'QueueReturn↩Restart with thisCommand Return⌘↩']);
  const enter = new browser.KeyboardEvent('keydown', {key: 'Enter', isComposing: true, bubbles: true, cancelable: true});
  const field = browser.document.querySelector('.composer-field')!;
  await act(async () => void field.dispatchEvent(enter));
  assert.equal(enter.defaultPrevented, false);
  assert.equal(standIn.sent.length, 0);
  await act(async () => send.click());
  assert.deepEqual(standIn.sent.map(command => command.type), ['queue']);
});

test('popup replies follow the reading preferences and announce completed text', async () => {
  const hasFocus = browser.document.hasFocus;
  browser.document.hasFocus = () => true;
  browser.localStorage.setItem('aux.chat.lineHeight.v1', 'relaxed');
  browser.localStorage.setItem('aux.chat-screen-reader.v1', 'messages');
  try {
    const {standIn} = await open({messages: [user(1, 'What is two plus two?')]});
    const list = document.querySelector<HTMLElement>('.chat-conversation')!;
    assert.equal(list.style.getPropertyValue('--aux-chat-line-height'), '1.8');
    const reply = assistant(2, [text('Four.')]);
    const frames = framesOf('popup-reply', [{type: 'agent_start'}, ...messageEvents(reply), {type: 'agent_end'}]);
    await act(async () => standIn.frames(frames.slice(0, -2)));
    const announcements = () => browser.document.querySelector('.chat-screen-reader')?.textContent;
    assert.equal(announcements(), 'Agent working.');
    await act(async () => standIn.frames(frames.slice(-2)));
    assert.match(announcements() ?? '', /Agent finished\.Four\./);
  } finally {
    browser.document.hasFocus = hasFocus;
    browser.localStorage.removeItem('aux.chat.lineHeight.v1');
    browser.localStorage.removeItem('aux.chat-screen-reader.v1');
  }
});

test('with menu windows, a menu opens the options page by the trigger at its measured height, draws there and asks for its size from there; sign-ins show with two profiles', async () => {
  const standIn = await standInChat({session: null});
  const opened: Record<string, string>[] = [];
  const sizes: number[][] = [];
  const child = new Window({url: 'http://localhost/aux-minipopup-options.html'});
  child.document.body.innerHTML = '<div id="mini-popup-options-root"></div>';
  // The window's observer reports on demand: once when observing (nothing drawn yet), then as a browser does once the
  // menu is laid out.
  const reports: (() => void)[] = [];
  Object.assign(child, {ResizeObserver: class {
    report: () => void;
    constructor(report: () => void) {
      this.report = report;
    }
    observe() {
      reports.push(this.report);
      this.report();
    }
    disconnect() {}
  }, close() {}});
  const switched: number[] = [];
  const host = {
    setSize() {}, hide() {}, newSession() {}, openInBrowser() {},
    menuWindows: {open: (query: Record<string, string>) => (opened.push(query), child as unknown as globalThis.Window), setSize: (menu: unknown, width: number, height: number) => void sizes.push([menu === child ? 1 : 0, width, height])},
    profiles: {list: async () => [{profileIndex: 0, name: 'Personal', isCurrent: true, isLocked: false}, {profileIndex: 1, name: 'Work', isCurrent: false, isLocked: false}], switchTo: async (index: number) => void switched.push(index)},
  };
  await act(async () => mount({chat: standIn.chat, host, placeholder: 'Ask Aux'}));
  await act(async () => void (await new Promise(resolve => setTimeout(resolve, 0))));
  // The menu's copy, drawn off screen in the popup first, measures 160 (happy-dom lays nothing out).
  const measured = Object.getOwnPropertyDescriptor(browser.HTMLElement.prototype, 'offsetHeight')!;
  Object.defineProperty(browser.HTMLElement.prototype, 'offsetHeight', {configurable: true, get(this: HTMLElement) {
    return this.classList.contains('mini-popup-menu--measure') ? 160 : 0;
  }});
  await act(async () => button('Sign-ins')!.click());
  Object.defineProperty(browser.HTMLElement.prototype, 'offsetHeight', measured);
  // Opened at the menu's own height, not the most it may take, so the host puts it above the popup (cutgates-2).
  assert.deepEqual([opened.map(query => [query.width, query.height, query.focus]), button('Sign-ins')!.getAttribute('aria-expanded')], [[['224', '160', 'true']], 'true']);
  assert.equal(sizes.length, 0, 'an empty window is not sized to its padding (c12 on dev-ui-161)');
  await act(async () => reports.forEach(report => report()));
  assert.deepEqual(sizes.map(([fromMenu, width]) => [fromMenu, width]), [[1, 224]], "the size is asked by the menu window's own page, the only caller the host takes (c12)");
  const items = [...child.document.querySelectorAll('[role="radio"]')] as unknown as HTMLButtonElement[];
  assert.deepEqual(items.map(item => [item.textContent, item.getAttribute('aria-checked')]), [['Personal', 'true'], ['Work', 'false']]);
  // The arrow keys move through a menu in its window as they do through one on the page; ↑ from the first wraps.
  const arrow = (from: HTMLElement, name: string) => act(async () => void from.dispatchEvent(new child.KeyboardEvent('keydown', {key: name, bubbles: true, cancelable: true}) as unknown as Event));
  items[0]!.focus();
  await arrow(items[0]!, 'ArrowDown');
  assert.equal(child.document.activeElement, items[1]);
  await arrow(items[1]!, 'ArrowDown');
  assert.equal(child.document.activeElement, items[0]);
  await act(async () => items[1]!.click());
  assert.deepEqual(switched, [1]);

  await act(async () => button('Add attachment')!.click());
  const fileInput = child.document.querySelector('input[type="file"]')!;
  const upload = [...child.document.querySelectorAll('button')].find(item => item.textContent?.includes('Upload photos'))!;
  assert.equal(fileInput.ownerDocument, upload.ownerDocument);
  assert.equal(browser.document.querySelector('input[type="file"]'), null);
  let clicks = 0;
  fileInput.addEventListener('click', () => { clicks++; });
  await act(async () => upload.click());
  assert.deepEqual([clicks, button('Add attachment')!.getAttribute('aria-expanded')], [1, 'true']);
  await act(async () => fileInput.dispatchEvent(new child.Event('cancel')));
  assert.equal(button('Add attachment')!.getAttribute('aria-expanded'), 'false');
});

test('a menu window survives its first blank document: the pagehide as the options page replaces it does not close the menu (c12)', async () => {
  const standIn = await standInChat({session: null});
  const child = new Window({url: 'about:blank'});
  let closed = false;
  Object.assign(child, {ResizeObserver: class {observe() {} disconnect() {}}, close: () => void (closed = true)});
  const host = {
    setSize() {}, hide() {}, newSession() {}, openInBrowser() {},
    menuWindows: {open: () => child as unknown as globalThis.Window, setSize() {}},
    profiles: {list: async () => [{profileIndex: 0, name: 'Personal', isCurrent: true, isLocked: false}, {profileIndex: 1, name: 'Work', isCurrent: false, isLocked: false}], switchTo: async () => {}},
  };
  await act(async () => mount({chat: standIn.chat, host, placeholder: 'Ask Aux'}));
  await act(async () => void (await new Promise(resolve => setTimeout(resolve, 0))));
  await act(async () => button('Sign-ins')!.click());
  // As a browser does: the blank document goes (pagehide), then the options page loads.
  await act(async () => {
    child.dispatchEvent(new child.Event('pagehide'));
    child.document.body.innerHTML = '<div id="mini-popup-options-root"></div>';
    child.dispatchEvent(new child.Event('load'));
  });
  assert.deepEqual([closed, [...child.document.querySelectorAll('[role="radio"]')].map(item => item.textContent)], [false, ['Personal', 'Work']]);
});

test("a new chat's + menu lists the Projects; choosing one goes with the first message, and incognito hides them", async () => {
  const standIn = await standInChat({session: null});
  const host = {setSize() {}, hide() {}, newSession() {}, openInBrowser() {}, listProjects: async () => [{id: 'p_trip', name: 'Trip'}]};
  await act(async () => mount({chat: standIn.chat, host, placeholder: 'Ask'}));
  // A menu mounts its contents as it opens (Menus.tsx): open them, as the browser would.
  await act(async () => browser.document.querySelectorAll('.kit-menu[popover]').forEach(menu => menu.dispatchEvent(Object.assign(new browser.Event('beforetoggle'), {newState: 'open'}))));
  // The Projects are a pane of the + menu (Menus.tsx PlusRows): its Project row opens it.
  const projectRow = () => [...browser.document.querySelectorAll('.kit-menu__item')].find(row => row.textContent?.startsWith('Project')) as unknown as HTMLButtonElement | undefined;
  await act(async () => projectRow()!.click());
  const radio = () => browser.document.querySelector('[role="radiogroup"][aria-label="Projects"] [role="radio"]') as unknown as HTMLButtonElement | null;
  assert.equal(radio()?.textContent, 'Trip');
  await act(async () => radio()!.click());
  assert.equal(standIn.chat.choices.get().projectId, 'p_trip');
  await act(async () => standIn.chat.setIncognito(true));
  assert.equal(radio(), null);
});

test("an auth error offers Reconnect, which opens Settings › Models through the host; without the account there is only Try again (conformance Mini popup 1)", async () => {
  const failed = {session: {title: 'Trip plan'}, messages: [user(1, 'Plan a trip'), assistant(2, [text('Half')], {stopReason: 'error', errorMessage: '401 Unauthorized', provider: 'openai'})]};
  const opened: string[] = [];
  await open(failed, {models: {href: 'chrome-extension://aux/main.html#/u/4/settings/model', open: () => void opened.push('models')}});
  await act(async () => { await vite.ssrLoadModule('/src/minipopup/PopupTranscript.tsx'); });
  const words = () => [...browser.document.querySelectorAll('.chat-error__buttons > *')].map(each => each.textContent);
  const reconnect = browser.document.querySelector('.chat-error__buttons a') as unknown as HTMLAnchorElement;
  assert.deepEqual([words(), reconnect.getAttribute('href')], [['Reconnect', 'Try again'], 'chrome-extension://aux/main.html#/u/4/settings/model']);
  await act(async () => void reconnect.dispatchEvent(new browser.MouseEvent('click', {bubbles: true, cancelable: true, button: 0}) as unknown as Event));
  assert.deepEqual(opened, ['models']);
  await open(failed);
  assert.deepEqual(words(), ['Try again']);
});

test('Mini keeps the toolbar visible as a wrapping notice appears and clears under a draft', async () => {
  const {calls} = await open({session: null});
  const height = () => Number(calls.filter(([name]) => name === 'setSize').at(-1)?.[2]);
  const before = height();
  const notice = browser.document.createElement('p');
  notice.className = 'composer-notice';
  notice.style.marginTop = '6px';
  Object.defineProperty(notice, 'offsetHeight', {value: 40});
  await act(async () => {
    browser.document.querySelector('.composer-card')!.after(notice);
    await new Promise(resolve => setTimeout(resolve, 0));
  });
  assert.equal(height(), before + 46);
  await act(async () => {
    notice.remove();
    await new Promise(resolve => setTimeout(resolve, 0));
  });
  assert.equal(height(), before);
});

test('a new chat re-measures its height when the plain field is replaced by the rich editor and grows across lines', async () => {
  const {calls} = await open({session: null});
  const plain = browser.document.querySelector('.composer-field')!;
  const parent = plain.parentElement!;
  const rich = browser.document.createElement('div');
  rich.className = 'composer-field composer-field--rich';
  Object.defineProperty(rich, 'scrollHeight', {configurable: true, value: 118});
  rich.style.lineHeight = '20px';
  rich.style.paddingTop = '9px';
  rich.style.paddingBottom = '9px';
  await act(async () => {
    parent.replaceChild(rich, plain);
    await new Promise(resolve => setTimeout(resolve, 0));
  });
  const lastSize = calls.filter(([name]) => name === 'setSize').at(-1);
  assert.ok(lastSize && Number(lastSize[2]) > 92, `expected height > 92, got ${JSON.stringify(lastSize)}`);
});


const launcher: NonNullable<PopupProps['host']['launcher']> = {
  question: () => async () => {},
  rows: (query, data) => launcherResults(query, data, 'aux', translator(() => '')),
  opening: data => openingResults(data, 'aux', translator(() => '')),
  apps: async () => [{kind:'app',title:'Finder',path:'/System/Library/CoreServices/Finder.app',key:'finder',icon:'data:image/png;base64,AAAA'}],
  files: async () => [], routines: async () => [], file: async () => { throw new Error('Unused'); },
  focus: async () => {}, run: async () => {}, load: async () => {}, search: async () => {},
};

const toggleSlipstream = (value: string) => act(() => {
  const key = 'aux.slipstream.enabled.v1';
  browser.localStorage.setItem(key, value);
  browser.dispatchEvent(new browser.StorageEvent('storage', {key, newValue: value}));
});

test('Slipstream by Aux opens once from the launcher, restores focus only after admission and keeps errors visible', async () => {
  let starts = 0;
  const hidden: boolean[] = [];
  const ready = Promise.withResolvers<void>();
  await open({session: null}, {
    launcher: {...launcher, async startLive() {
      if (++starts === 1) throw new Error('Helper unavailable');
      await ready.promise;
    }},
    finishLauncher: async restoreFocus => { hidden.push(restoreFocus); },
  });
  const field = browser.document.querySelector('input[role="combobox"]')!;
  const shortcut = () => field.dispatchEvent(new browser.KeyboardEvent('keydown', {key: 'L', metaKey: true, shiftKey: true, bubbles: true}));
  assert.equal(button('Start Slipstream by Aux'), null);
  await act(async () => void shortcut());
  assert.equal(starts, 0);
  await toggleSlipstream('1');
  await act(async () => {button('Start Slipstream by Aux')!.click();});
  assert.match(browser.document.body.textContent!, /Helper unavailable/);
  await act(async () => {
    shortcut();
    button('Start Slipstream by Aux')!.click();
  });
  assert.equal(starts, 2);
  assert.deepEqual(hidden, []);
  await act(async () => {ready.resolve();});
  assert.deepEqual(hidden, [true]);
  await toggleSlipstream('0');
  assert.equal(button('Start Slipstream by Aux'), null);
});

test('the native Slipstream preference wins over a stale Space and changes live while Mini is warm', async () => {
  let enabled = false;
  const changes = new Set<() => void>();
  await toggleSlipstream('1');
  await open({session: null}, {launcher: {...launcher, startLive: async () => {}, slipstreamPreferences: {
    getSlipstreamEnabled: async () => enabled,
    setSlipstreamEnabled: async () => {},
    getSlipstreamShortcut: async () => '',
    setSlipstreamShortcut: async () => {},
    onSlipstreamChanged: {addListener: fn => changes.add(fn), removeListener: fn => changes.delete(fn)},
  }}});
  assert.equal(button('Start Slipstream by Aux'), null);
  await toggleSlipstream('0');
  enabled = true;
  await act(async () => changes.forEach(fn => fn()));
  assert.ok(button('Start Slipstream by Aux'));
  enabled = false;
  await act(async () => changes.forEach(fn => fn()));
  assert.equal(button('Start Slipstream by Aux'), null);
});

test('typing Slipstream and pressing Return launches locally before Mini search settles', async () => {
  const events: string[] = [];
  await open({session: null}, {
    launcher: {...launcher, startLive: async () => {events.push('start');}},
    finishLauncher: async restore => {events.push('hide:' + restore);},
  });
  const field = browser.document.querySelector('input[role="combobox"]')!;
  const result = () => browser.document.querySelector('#mini-choice-slipstream');
  const enter = (repeat = false) => field.dispatchEvent(new browser.KeyboardEvent('keydown', {key: 'Enter', repeat, bubbles: true}));
  await act(async () => {
    Object.getOwnPropertyDescriptor(browser.HTMLInputElement.prototype, 'value')!.set!.call(field, 'Slipstream');
    field.dispatchEvent(new browser.Event('input', {bubbles: true}));
  });
  assert.equal(result(), null);
  await toggleSlipstream('1');
  assert.equal(result()?.getAttribute('aria-selected'), 'true');
  assert.equal(result()?.querySelector('strong')?.textContent, 'Slipstream by Aux');
  assert.equal(result()?.querySelectorAll('.mini-launcher__icon svg path').length, 2);
  await act(async () => {enter(true);});
  assert.deepEqual(events, []);
  await act(async () => {enter();});
  assert.deepEqual(events, ['start', 'hide:true']);
  assert.equal(field.getAttribute('value'), '');
  await toggleSlipstream('0');
});

test('Escape returns from actions to the same query, then dismisses Mini and keeps the typed query for the next opening', async () => {
  const hidden: boolean[] = [];
  const {calls} = await open({session: null}, {
    launcher,
    finishLauncher: async restoreFocus => { hidden.push(restoreFocus); },
  });
  // Before anything is typed: the field and its opening list, here Ask Aux alone (no window, no tabs).
  assert.deepEqual(calls.at(-1), ['setSize', 504, 58 + 8 + 44, 'launcher']);
  assert.deepEqual([...browser.document.querySelectorAll('[role="option"] strong')].map(title => title.textContent), ['Ask Aux']);
  const field = browser.document.querySelector('input[role="combobox"]')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(browser.HTMLInputElement.prototype, 'value')!.set!.call(field, 'Finder');
    field.dispatchEvent(new browser.Event('input', {bubbles: true}));
  });
  await settled();
  assert.deepEqual(calls.at(-1), ['setSize', 504, 154, 'launcher']);
  await act(async () => {button('Actions')!.click();});
  assert.ok(browser.document.querySelector('[role="listbox"][aria-label="Actions"]'));
  await act(async () => {field.dispatchEvent(new browser.KeyboardEvent('keydown', {key:'Escape', bubbles:true}));});
  assert.deepEqual(hidden, []);
  assert.equal(field.getAttribute('value'), 'Finder');
  await key('Escape');
  assert.deepEqual(hidden, [true]);
  await act(async () => {browser.dispatchEvent(new browser.Event('focus'));});
  assert.equal((field as unknown as HTMLInputElement).value, 'Finder');
  assert.equal(browser.document.querySelector('[role="listbox"][aria-label="Actions"]'), null);
});


test('Command+Enter asks the query once even when an app is selected', async () => {
  const sent: string[] = [];
  await open({session: null}, {
    launcher: {...launcher, question: text => async () => {sent.push(text);}},
  });
  const field = browser.document.querySelector('input[role="combobox"]')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(browser.HTMLInputElement.prototype, 'value')!.set!.call(field, 'Finder');
    field.dispatchEvent(new browser.Event('input', {bubbles: true}));
  });
  await settled();
  await act(async () => {
    field.dispatchEvent(new browser.KeyboardEvent('keydown', {key: 'Enter', metaKey: true, repeat: true, bubbles: true}));
  });
  assert.deepEqual(sent, []);
  await act(async () => {
    field.dispatchEvent(new browser.KeyboardEvent('keydown', {key: 'Enter', metaKey: true, bubbles: true}));
  });
  assert.deepEqual(sent, ['Finder']);
});

test('Mini launches numbered results and exposes Finder and copy shortcuts without waiting on providers', async () => {
  const calls: string[] = [];
  await open({session: null}, {
    launcher: {...launcher, run: async (row, action) => { calls.push(row.title + ' ' + action); }},
    finishLauncher: async () => {},
  });
  const field = browser.document.querySelector('input[role="combobox"]')!;
  for (const key of ['1', 'r', 'C']) {
    await act(async () => {
      Object.getOwnPropertyDescriptor(browser.HTMLInputElement.prototype, 'value')!.set!.call(field, 'Fin');
      field.dispatchEvent(new browser.Event('input', {bubbles: true}));
    });
    await act(async () => {
      for (const repeat of [true, false])
        field.dispatchEvent(new browser.KeyboardEvent('keydown', {key, metaKey: true, shiftKey: key === 'C', repeat, bubbles: true}));
    });
  }
  assert.deepEqual(calls, ['Finder primary', 'Finder reveal', 'Finder copy-path']);
});

test('Mini renders real app icons and Tab moves Ask while recording the override', async () => {
  const overrides: string[] = [];
  const miniContext = {incognito: false, commands: [], mode: 'commands', organization: {activeSpaceId: 'alpha'}, contextActions: {pageAvailable: false, selectedCount: 0}} as never;
  await open({session: null}, {
    launcher: {...launcher, apps: async () => [...await launcher.apps(), {kind: 'app' as const, title: 'Edit Photos', path: '/Applications/Edit Photos.app', key: 'photos'}], load: async publish => { publish({context: miniContext}); await launcher.load(publish, new AbortController().signal); }, recordTabOverride: async override => { overrides.push(override); }},
  });
  const field = browser.document.querySelector('input[role="combobox"]')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(browser.HTMLInputElement.prototype, 'value')!.set!.call(field, 'Finder');
    field.dispatchEvent(new browser.Event('input', {bubbles: true}));
  });
  await settled();
  const image = browser.document.querySelector('.mini-launcher__row img');
  assert.equal(image?.getAttribute('src'), 'data:image/png;base64,AAAA');

  await act(async () => {
    Object.getOwnPropertyDescriptor(browser.HTMLInputElement.prototype, 'value')!.set!.call(field, 'how edit photos now');
    field.dispatchEvent(new browser.Event('input', {bubbles: true}));
  });
  await settled();
  const firstId = () => browser.document.querySelector('.mini-launcher__row')?.id;
  assert.equal(firstId(), 'mini-choice-ask');
  await act(async () => field.dispatchEvent(new browser.KeyboardEvent('keydown', {key:'Tab', bubbles:true, cancelable:true})));
  assert.notEqual(firstId(), 'mini-choice-ask');
  await act(async () => field.dispatchEvent(new browser.KeyboardEvent('keydown', {key:'Tab', bubbles:true, cancelable:true})));
  assert.equal(firstId(), 'mini-choice-ask');
  assert.deepEqual(overrides, ['to-search', 'to-ask']);
});

test('Ask submits from Return or a click directly into Mini, keeps the other draft and retries a lost reply with the same request', async () => {
  const {chat} = await standInChat({session: null, replies: {'settings.getAll': {defaultPermissionMode: 'read-only', defaultModel: {provider: 'other', modelId: 'second'}}}});
  chat.typed('Separate draft');
  await chat.attach({id: 'other', type: 'file', name: 'notes.txt', data: 'YQ==', mimeType: 'text/plain'});
  const model = {provider: 'muse', modelId: 'ember', thinkingLevel: 'high', fastMode: false} as const;
  await chat.setModel(model);
  const origin = {profileId: 'profile-8', browserMode: 'default', windowId: 32, anchorTargetId: 'tab-in-active-space'} as const;
  const questionText = 'How do I read this chart?';
  const binding = {accountId: 8, browserProfile: {profileId: origin.profileId}};
  const replies = Promise.withResolvers<void>();
  let available = false, tries = 0;
  const requests: Record<string, unknown>[] = [];
  const daemon = {
    binding: async () => binding,
    query: async (path: string) => path === 'settings.getAll'
      ? {defaultPermissionMode: 'read-only', defaultModel: {provider: 'other', modelId: 'second'}}
      : available ? [{provider: 'other', id: 'second'}, {provider: 'muse', id: 'ember'}] : [],
    mutate: async (path: string, request: Record<string, unknown>) => {
      assert.equal(path, 'sessions.createAndPrompt');
      requests.push(request);
      if (++tries === 1) { await replies.promise; throw new Error('Lost connection'); }
      return {id: 'chat-8', status: 'running', model};
    },
  } as unknown as Daemon;
  const sizes: number[][] = [];
  const {transcriptResource} = await vite.ssrLoadModule('/src/minipopup/Popup.tsx') as typeof import('./Popup.tsx');
  const delayed = Promise.withResolvers<typeof import('./PopupTranscript.tsx')>();
  let loads = 0;
  const transcript = transcriptResource(() => ++loads === 1 ? delayed.promise
    : vite.ssrLoadModule('/src/minipopup/PopupTranscript.tsx') as Promise<typeof import('./PopupTranscript.tsx')>);
  const props: PopupProps = {chat, transcript, placeholder: 'Ask Aux', host: {
    setSize: (w,h) => {sizes.push([w,h]);}, hide() {}, newSession() {}, openInBrowser() {},
    launcher: {...launcher, question(value) {
      const send = launcherQuestion(value, chat, daemon, async got => {assert.deepEqual(got, binding); return origin;});
      return async () => {
        const seed = await send();
        const next = await standInChat({session: seed.session, messages: [...seed.messages, assistant(Date.now(), [text('A response')])]});
        render({...props, chat: next.chat});
      };
    }}
  }};
  const showAsk = async () => {
    await act(async () => {button('Search or ask Aux')!.click();});
    const field = browser.document.querySelector('input[role="combobox"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(browser.HTMLInputElement.prototype, 'value')!.set!.call(field, questionText);
      field.dispatchEvent(new browser.Event('input', {bubbles:true}));
    });
    await settled();
    return field;
  };
  await act(async () => mount(props));
  let field = await showAsk();
  const option = browser.document.querySelector('#mini-choice-ask')!;
  await act(async () => option.dispatchEvent(new browser.MouseEvent('click', {bubbles:true})));
  assert.match(browser.document.querySelector('[role="alert"]')!.textContent, /Connect your provider/);
  assert.equal(requests.length, 0);
  assert.equal(browser.document.querySelector('.chat-user__bubble')!.textContent, questionText);
  await key('Escape');
  available = true;
  field = browser.document.querySelector('input[role="combobox"]')!;
  sizes.length = 0;
  await act(async () => {
    for (const repeat of [false, true]) field.dispatchEvent(new browser.KeyboardEvent('keydown', {key:'Enter', bubbles:true, repeat}));
  });
  assert.equal(requests.length, 1);
  assert.deepEqual(sizes, [[504, 534]]);
  assert.equal(browser.document.querySelector('.composer-field'), null);
  assert.equal(browser.document.querySelector('.chat-user__bubble')!.textContent, questionText);
  // While the chat is made, the header reads as the chat's will, its buttons in place but not yet usable.
  assert.equal(browser.document.querySelector('.mini-popup__header h1')!.textContent, questionText);
  assert.deepEqual([button('New session')?.disabled, button('Open in browser')?.disabled], [true, true]);
  assert.deepEqual(requests[0], {accountId: 8, requestId: requests[0]!.requestId, trigger: {type:'user', source:'mini-popup'},
    message: [{role:'user', content:questionText, timestamp:(requests[0]!.message as {timestamp:number}[])[0]!.timestamp}],
    permissionMode:'read-only', runtimeConfig:{finalConfirm:false}, model, browserBinding:origin});
  assert.match(String(requests[0]!.requestId), /^[a-f0-9-]{36}$/);
  await act(async () => replies.resolve());
  assert.match(browser.document.querySelector('[role="alert"]')!.textContent, /Lost connection/);
  await act(async () => {
    const retry = [...browser.document.querySelectorAll('button')].find(e=>e.textContent === 'Try again')!;
    retry.click(); retry.click();
  });
  assert.deepEqual(requests, [requests[0], requests[0]]);
  assert.equal(chat.composer.get().input.text, 'Separate draft');
  assert.deepEqual(chat.composer.get().attachments.map(a => a.id), ['other']);
  assert.equal(transcript.get(), 'loading');
  assert.equal(browser.document.querySelector('.chat-user__bubble')!.textContent, questionText);
  await act(async () => delayed.reject(new Error('chunk unavailable')));
  assert.match(browser.document.querySelector('[role="alert"]')!.textContent, /Something went wrong/);
  await act(async () => [...browser.document.querySelectorAll('button')].find(button => button.textContent === 'Retry')!.click());
  assert.equal(loads, 2);
  assert.equal(requests.length, 2, 'retrying the bundle never resends the question');
  assert.equal(browser.document.querySelectorAll('.chat-user__bubble').length, 1);
  assert.match(browser.document.body.textContent, /A response/);
  assert.deepEqual(sizes, [[504, 534]], 'the mounted shell holds the conversational size across acknowledgement');
  assert.equal(browser.document.activeElement, browser.document.querySelector('.composer-field'));
  await act(async () => button('Search or ask Aux')!.click());
  assert.equal(browser.document.querySelector('input[role="combobox"]')?.getAttribute('value'), '');
});


test('Enter commits the current Mini row even if on-device ranking arrives afterward', async () => {
  const questions: string[] = [];
  const actions: string[] = [];
  let resolveSignals!: (value: {available: true; intentProbs: [number, number, number, number, number, number]; vectorSq8: string; scale: number}) => void;
  const signals = new Promise<Parameters<typeof resolveSignals>[0]>(resolve => (resolveSignals = resolve));
  const signalCalls: unknown[][] = [];
  const miniContext = {incognito: false, commands: [], mode: 'commands', generation: 'g', organization: {activeSpaceId: 'alpha'}, contextActions: {pageAvailable: false, selectedCount: 0}} as never;
  const host = {
    ...launcher,
    apps: async () => [{kind: 'app' as const, title: 'Photos', path: '/Applications/Photos.app', key: 'photos'}],
    load: async (publish: (data: LauncherData) => void, signal: AbortSignal) => {
      publish({context: miniContext} as never);
      await launcher.load(publish, signal);
    },
    querySignals: async (text: string, context: object, signal?: AbortSignal) => {
      signalCalls.push([text, context, signal instanceof AbortSignal]);
      return signals;
    },
    run: async (row: LauncherResult) => { actions.push(row.title); },
    question(text: string) {
      return async () => {
        questions.push(text);
      };
    },
  };
  await open({session: null}, {launcher: host, finishLauncher: async () => {}});
  const field = browser.document.querySelector('input[role="combobox"]')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(browser.HTMLInputElement.prototype, 'value')!.set!.call(field, 'edit photos');
    field.dispatchEvent(new browser.Event('input', {bubbles: true}));
    await new Promise(resolve => setTimeout(resolve, 55));
  });
  assert.deepEqual(signalCalls.map(call => [call[0], call[2]]), [['edit photos', true]]);
  await act(async () => {
    field.dispatchEvent(new browser.KeyboardEvent('keydown', {key: 'Enter', bubbles: true, cancelable: true}));
    await new Promise(resolve => setTimeout(resolve, 5));
    resolveSignals({available: true, intentProbs: [0.02, 0.02, 0.82, 0.08, 0.03, 0.03], vectorSq8: '', scale: 0});
    await new Promise(resolve => setTimeout(resolve, 80));
  });
  assert.deepEqual(actions, ['Photos']);
  assert.deepEqual(questions, []);
});

test('native icons arrive independently of the selected Mini result', async () => {
  const fixture = {kind: 'app' as const, key: 'notes-icon', path: '/Applications/Notes.app', title: 'Notes'};
  const pending = Promise.withResolvers<Record<string, string>>();
  const lookups: string[][] = [];
  await open({session: null}, {launcher: {
    ...launcher,
    apps: async () => [fixture],
    icons: items => {
      lookups.push(items.map(item => item.key));
      return pending.promise;
    },
  }, finishLauncher: async () => {}});
  const field = browser.document.querySelector('input[role="combobox"]')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(browser.HTMLInputElement.prototype, 'value')!.set!.call(field, 'Notes');
    field.dispatchEvent(new browser.Event('input', {bubbles: true}));
    await new Promise(resolve => setTimeout(resolve, 240));
  });
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 70)); });
  assert.deepEqual(lookups, [['notes-icon']]);
  const selected = () => browser.document.querySelector('[role="option"][aria-selected="true"]')!;
  const row = selected();
  assert.match(row.textContent, /Notes/);
  assert.ok(row.querySelector('.mini-launcher__icon svg'));

  const source = 'data:image/png;base64,aWNvbg==';
  await act(async () => pending.resolve({'notes-icon': source}));
  assert.equal(selected(), row);
  assert.equal(row.querySelector('img')?.getAttribute('src'), source);
});

test('Mini playbook Run again preserves submitted params (text, optional, false, 0) across success/failure and clears on dismissal or playbook change (U5)', async () => {
  const miniContext = {incognito: false, commands: [], mode: 'commands', generation: 'g', organization: {activeSpaceId: 'alpha'}, contextActions: {pageAvailable: false, selectedCount: 0}} as never;
  const withParams = {
    id: 'pb-params',
    slug: 'deploy-check',
    name: 'Deploy Check',
    kind: 'workflow' as const,
    space: 'alpha',
    target: 'shell',
    params: [
      {name: 'env', label: 'Environment', type: 'string' as const, required: true},
      {name: 'retries', label: 'Retries', type: 'number' as const, required: false},
      {name: 'dryRun', label: 'Dry run', type: 'boolean' as const, required: false},
      {name: 'tag', label: 'Tag', type: 'string' as const, required: false},
    ],
    steps: [{domain: 'shell' as const, command: 'echo ok', intent: 'Check deploy'}],
  };
  const noParams = {
    id: 'pb-plain',
    slug: 'ping-status',
    name: 'Ping Status',
    kind: 'workflow' as const,
    space: 'alpha',
    target: 'shell',
    params: [],
    steps: [{domain: 'shell' as const, command: 'echo pong', intent: 'Ping'}],
  };
  const calls: {id: string; params: Record<string, string | number | boolean> | undefined}[] = [];
  let shouldFail = false;
  const host = {
    ...launcher,
    load: async (publish: (data: LauncherData) => void) => { publish({context: miniContext} as never); },
    playbooks: async () => [withParams, noParams],
    runPlaybook: async (id: string, params?: Record<string, string | number | boolean>) => {
      calls.push({id, params: params ? {...params} : undefined});
      if (shouldFail) throw new Error('Transient failure');
      return {ok: true, runId: `run-${calls.length}`, playbookId: id, playbookName: id, status: 'ok' as const, durationMs: 42, llmCalls: 0, repaired: false, steps: [], output: {summary: 'Done', text: 'OK'}};
    },
  };
  await open({session: null}, {launcher: host, finishLauncher: async () => {}});
  const field = () => browser.document.querySelector('input[role="combobox"]')!;
  const typeIn = async (value: string) => {
    const el = field();
    await act(async () => {
      Object.getOwnPropertyDescriptor(browser.HTMLInputElement.prototype, 'value')!.set!.call(el, value);
      el.dispatchEvent(new browser.Event('input', {bubbles: true}));
    });
  };
  const clickRunAgain = async () => {
    const btn = [...browser.document.querySelectorAll('button')].find(b => b.textContent?.includes('Run again')) as unknown as HTMLButtonElement | undefined;
    assert.ok(btn, 'Run again button should be rendered');
    await act(async () => btn.click());
  };

  // Select Deploy Check and enter required text + optional text + 0 + false.
  await typeIn('Deploy Check');
  await settled();
  const pbRow = [...browser.document.querySelectorAll('[role="option"]')].find(el => el.textContent?.includes('Deploy Check'))!;
  assert.ok(pbRow, 'Deploy Check row rendered');
  await act(async () => pbRow.dispatchEvent(new browser.MouseEvent('click', {bubbles: true})));
  await typeIn('env=staging retries=0 dryRun=false tag="v1.2"');
  await act(async () => void field().dispatchEvent(new browser.KeyboardEvent('keydown', {key: 'Enter', bubbles: true, cancelable: true})));
  assert.deepEqual(calls, [{id: 'pb-params', params: {env: 'staging', retries: 0, dryRun: false, tag: 'v1.2'}}]);

  // Run again after success preserves all submitted params including 0 and false.
  await clickRunAgain();
  assert.deepEqual(calls.at(-1), {id: 'pb-params', params: {env: 'staging', retries: 0, dryRun: false, tag: 'v1.2'}});

  // Run again after failure still preserves the submitted params.
  shouldFail = true;
  await clickRunAgain();
  assert.deepEqual(calls.at(-1), {id: 'pb-params', params: {env: 'staging', retries: 0, dryRun: false, tag: 'v1.2'}});
  shouldFail = false;
  await clickRunAgain();
  assert.deepEqual(calls.at(-1), {id: 'pb-params', params: {env: 'staging', retries: 0, dryRun: false, tag: 'v1.2'}});

  // Dismiss outcome via Escape and run a different playbook with no params: old params must NOT leak.
  await act(async () => void field().dispatchEvent(new browser.KeyboardEvent('keydown', {key: 'Escape', bubbles: true, cancelable: true})));
  await typeIn('Ping Status');
  await settled();
  const plainRow = [...browser.document.querySelectorAll('[role="option"]')].find(el => el.textContent?.includes('Ping Status'))!;
  assert.ok(plainRow, 'Ping Status row rendered');
  await act(async () => plainRow.dispatchEvent(new browser.MouseEvent('click', {bubbles: true})));
  assert.deepEqual(calls.at(-1), {id: 'pb-plain', params: undefined});
  await clickRunAgain();
  assert.deepEqual(calls.at(-1), {id: 'pb-plain', params: undefined});
});

test('screen question accepts typing while pixels arrive, keeps the question on resize and appends to a draft without sending', async () => {
  const globals = globalThis as {chrome?: unknown};
  const previous = globals.chrome;
  let notify = () => {};
  let finished = 0;
  let delay = false;
  const stale = Promise.withResolvers<void>();
  let selection: import('../platform/screen-selection.ts').ScreenSelection | undefined;
  globals.chrome = {auxMiniPopup: {
    onScreenSelectionChanged: {addListener(callback: () => void) {notify = callback;}, removeListener() {notify = () => {};}},
    async takeScreenSelection() {const result = selection; selection = undefined; if (delay) await stale.promise; return result;},
    async finishScreenSelection() {finished++;},
  }};
  try {
    const {calls, standIn} = await open({session: null});
    await act(async () => {standIn.chat.addDraft('Already here');});
    const choose = async (png?: string) => act(async () => {
      selection = {id: 'rect', regions: png ? [{x: 2, y: 4, width: 20, height: 30, png}] : []};
      notify();
    });
    await choose();
    const input = browser.document.querySelector('.mini-screen input')!;
    assert.ok(input);
    assert.deepEqual(calls.at(-1), ['setSize', 360, 54, 'selection']);
    await act(async () => {
      Object.getOwnPropertyDescriptor(browser.HTMLInputElement.prototype, 'value')!.set!.call(input, 'What changed?');
      input.dispatchEvent(new browser.Event('input', {bubbles: true}));
    });
    assert.equal(button('Send')?.disabled, true);
    delay = true;
    await choose('AAAA');
    delay = false;
    await choose();
    await choose('BBBB');
    await act(async () => stale.resolve());
    assert.equal(browser.document.querySelector('.mini-screen input'), input);
    await act(async () => button('Send')!.click());
    const draft = standIn.chat.composer.get();
    assert.equal(draft.input.text, 'Already here\n\nWhat changed?');
    assert.equal(draft.attachments[0]?.data, 'BBBB');
    assert.equal(draft.attachments[1]?.name, 'screen-selection.json');
    assert.equal(finished, 1);
    await choose('CCCC');
    await key('Escape');
    assert.equal(finished, 2);
    assert.deepEqual(calls.slice(-2), [['hide'], ['setSize', 440, 148]], 'preload the normal draft layout for next time');
    assert.equal(standIn.chat.composer.get().attachments.length, 2);
  } finally {
    globals.chrome = previous;
  }
});

test('late errors and passive unavailable reads cannot discard a newer screen question', async () => {
  const globals = globalThis as {chrome?: unknown};
  const previous = globals.chrome;
  const first = Promise.withResolvers<undefined>();
  let notify = () => {};
  let reads = 0;
  globals.chrome = {auxMiniPopup: {
    onScreenSelectionChanged: {addListener(callback: () => void) {notify = callback;}, removeListener() {notify = () => {};}},
    async takeScreenSelection() {
      if (++reads === 1) return first.promise;
      if (reads === 2) return {id: 'rect', regions: []};
      throw new Error('Screen selection is unavailable here');
    },
  }};
  try {
    await open({session: null});
    await act(async () => {notify();});
    const input = browser.document.querySelector('.mini-screen input');
    assert.ok(input);
    await act(async () => {first.reject(new Error('Old capture error'));});
    await act(async () => {notify();});
    assert.equal(browser.document.querySelector('.mini-screen input'), input);
    assert.doesNotMatch(browser.document.body.textContent ?? '', /Old capture error/);
  } finally {
    globals.chrome = previous;
  }
});

test('passive takeScreenSelection unavailable error stays in Launcher mode without waking chat, while real errors still notify chat', async () => {
  const globals = globalThis as {chrome?: unknown};
  const previous = globals.chrome;
  let takeCalls = 0;
  let notify = () => {};
  let nextError: Error = new Error('Screen selection is unavailable here');
  globals.chrome = {auxMiniPopup: {
    onScreenSelectionChanged: {addListener(callback: () => void) {notify = callback;}, removeListener() {notify = () => {};}},
    async takeScreenSelection() {takeCalls++; throw nextError;},
  }};
  try {
    let ensured = 0;
    let preloaded = 0;
    const standIn = await standInChat({session: null});
    const host: PopupProps['host'] = {
      setSize() {}, hide() {}, newSession() {}, openInBrowser() {},
      launcher,
      preloadChat: () => {preloaded++;},
      ensureChat: async () => {ensured++; return standIn.chat;},
    };
    const props: PopupProps = {chat: undefined, host, placeholder: 'Ask Aux'};
    await act(async () => mount(props));
    assert.equal(browser.document.querySelector('.mini-popup')?.getAttribute('data-state'), 'launcher');
    assert.equal(ensured, 0, 'unavailable passive poll must not wake chat runtime');
    assert.equal(preloaded, 0, 'unavailable passive poll must not preload chat chunks');
    assert.equal(takeCalls, 1);

    // Updating the chat prop must NOT re-trigger takeScreenSelection via unstable screenError deps.
    await act(async () => render({...props, chat: standIn.chat}));
    assert.equal(takeCalls, 1, 'screenError ref keeps takeScreenSelection effect stable across chat updates');
    assert.equal(browser.document.querySelector('.mini-popup')?.getAttribute('data-state'), 'launcher');

    // A genuine screen-selection failure still switches to chat mode and notifies the user.
    nextError = new Error('Capture permission denied');
    await act(async () => {notify();});
    assert.equal(browser.document.querySelector('.mini-popup')?.getAttribute('data-state'), 'new');
    assert.match(browser.document.body.textContent ?? '', /Capture permission denied/);
  } finally {
    globals.chrome = previous;
  }
});

test('PopupComposer loads via composerResource immediately on resolve (no Suspense throttle) and retries on failure', async t => {
  const {composerResource} = await vite.ssrLoadModule('/src/minipopup/Popup.tsx') as typeof import('./Popup.tsx');
  const first = Promise.withResolvers<typeof import('./PopupComposer.tsx')>();
  const retry = Promise.withResolvers<typeof import('./PopupComposer.tsx')>();
  let loads = 0;
  const composer = composerResource(() => ++loads === 1 ? first.promise : retry.promise);
  const standIn = await standInChat({session: null});
  const host: PopupProps['host'] = {
    setSize() {}, hide() {}, newSession() {}, openInBrowser() {},
    launcher,
    ensureChat: async () => standIn.chat,
  };
  await act(async () => mount({chat: standIn.chat, host, placeholder: 'Ask Aux', composer}));
  assert.equal(browser.document.querySelector('.mini-popup')?.getAttribute('data-state'), 'launcher');
  assert.equal(loads, 0, 'Launcher idle does not fetch PopupComposer');

  // Entering compose starts composerResource immediately and shows spinner without Suspense.
  const field = browser.document.querySelector('input[role="combobox"]')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(browser.HTMLInputElement.prototype, 'value')!.set!.call(field, 'hello');
    field.dispatchEvent(new browser.Event('input', {bubbles: true}));
  });
  assert.equal(loads, 1);
  assert.equal(composer.get(), 'loading');

  // Switch into chat mode while composer chunk is still pending: shows loading spinner, then retries cleanly after error.
  await act(async () => {
    standIn.chat.addDraft('draft');
    await Promise.resolve();
  });
  await act(async () => render({chat: standIn.chat, host: {...host, launcher: undefined}, placeholder: 'Ask Aux', composer}));
  assert.ok(browser.document.querySelector('.mini-popup__transcript-loading'));
  await act(async () => first.reject(new Error('chunk failed')));
  assert.match(browser.document.querySelector('[role="alert"]')?.textContent ?? '', /Something went wrong/);

  await act(async () => [...browser.document.querySelectorAll('button')].find(b => b.textContent === 'Retry')!.click());
  assert.equal(loads, 2);
  assert.equal(composer.get(), 'loading');
  const chunk = await vite.ssrLoadModule('/src/minipopup/PopupComposer.tsx') as typeof import('./PopupComposer.tsx');
  // Flush the resolved import and React updates without letting a delayed reveal run.
  t.mock.timers.enable({apis: ['setTimeout']});
  await act(async () => retry.resolve(chunk));
  assert.equal(composer.get(), chunk.default);
  assert.ok(browser.document.querySelector('.composer-field'), 'PopupComposer commits before any timer fires');
  assert.equal(browser.document.querySelector('.mini-popup__transcript-loading'), null);
});
