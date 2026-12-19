// The in-page frames: their address, their size, and each frame's messages (capture-overlays.md acceptance).
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {test} from 'node:test';
import {Window} from 'happy-dom';
import {addressOf, applyFrameScheme, createLink, FIRST_RETRY_MS, hostLink, measured, type Fields, type HostPort, type Link} from './frame.ts';
import {HOST_KEY} from '../content/frame-host.ts';
import {actionOf, canSave, shown, toSave} from '../settings/pages/lasso.ts';
import {canRun, codeRoom, instructionFor, isDisabled, linkFor, MAX_LINK, request, settingsAddress, shortcutsFor, shownText, type Selection} from './lasso-rules.ts';
import {STRINGS} from './strings.ts';
import {languageOf, LANGUAGES, menuItems} from './translate-status.ts';

const browser = new Window({url: 'http://localhost/'});
for (const name of ['window', 'document', 'HTMLElement', 'Element', 'Node'] as const) Object.defineProperty(globalThis, name, {value: name === 'window' ? browser : browser[name as 'document'], configurable: true, writable: true});

const encode = (parameters: object) => btoa(encodeURIComponent(JSON.stringify(parameters))).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');

test('a hidden frame reports its size at once, and measures again shortly while its content has none yet', () => {
  // Hidden, it gets no animation frame or observer callback: only its own timer can bring the first report.
  const posted: unknown[] = [];
  const timers: (() => void)[] = [];
  const port = {postMessage: (message: unknown) => void posted.push(message), close() {}, onmessage: null} as HostPort;
  const frame = {document: {body: {style: {}}}, requestAnimationFrame: () => 0, setTimeout: (fire: () => void, ms: number) => (assert.equal(ms, FIRST_RETRY_MS), timers.push(fire), 0)};
  let box = {width: 0, height: 0};
  const element = {get scrollWidth() { return box.width; }, get scrollHeight() { return box.height; }, getBoundingClientRect: () => box} as unknown as HTMLElement;
  const observed = globalThis.ResizeObserver;
  globalThis.ResizeObserver = class {
    observe() {}
    disconnect() {}
    unobserve() {}
  } as unknown as typeof ResizeObserver;
  try {
    createLink(frame as unknown as Parameters<typeof createLink>[0], 'f1', port).reportSize(element, 'SELECTION_HANDLE_READY');
    assert.deepEqual([posted, timers.length], [[], 1]);
    box = {width: 40, height: 40};
    timers.shift()!();
    assert.deepEqual([posted, timers.length], [[{type: 'SELECTION_HANDLE_READY', frameId: 'f1', width: 40, height: 40}], 0]);
  } finally {
    globalThis.ResizeObserver = observed;
  }
});

test('a frame’s address carries its route and parameters; without a frame id it is nothing', () => {
  assert.deepEqual(addressOf(`#/selection-handle/?data=${encode({frameId: 'f1', handlePlacement: 'top-left', note: 'ünï'})}`), {route: 'selection-handle', parameters: {frameId: 'f1', handlePlacement: 'top-left', note: 'ünï'}});
  assert.deepEqual([addressOf(`#/lasso/?data=${encode({accountId: 4})}`), addressOf('#/lasso/?data=nonsense'), addressOf('#/lasso/'), addressOf('')], [undefined, undefined, undefined, undefined]);
});

test('a frame takes its host by the key only the extension can give: nothing a page posts, and no port of a page’s, is acted on', async () => {
  const turn = () => new Promise(resolve => setTimeout(resolve, 5));
  /** A frame window, the page around it posting to it, and what its handler was given. */
  function frame(key: string | undefined, hash = '#/selection-handle/?data=x') {
    let listener: ((event: unknown) => void) | undefined;
    const got: unknown[] = [];
    let link: Link | undefined;
    const window_ = {addEventListener: (_: string, given: (event: unknown) => void) => void (listener = given), removeEventListener: () => void (listener = undefined)};
    void hostLink(window_ as never, 'f1', hash, async () => key, port => createLink({} as never, 'f1', port)).then(made => ((link = made), made.onMessage(message => void got.push(message))));
    const parent = {};
    return {got, post: (data: unknown, ports: MessagePort[] = []) => listener?.({source: parent, origin: 'https://site.example', data, ports}), isListening: () => listener !== undefined, link: () => link};
  }
  const FORGED = {type: 'SELECTION_HANDLE_SYNC', handlePlacement: 'top-left', requestKey: 'forged'};
  const channels: MessageChannel[] = [];
  const channel = () => (channels.push(new MessageChannel()), channels.at(-1)!);
  try {
    const one = frame('k1');
    // The page speaks as the parent, with the frame's own id: a window message is never a host's word.
    one.post({...FORGED, frameId: 'f1'});
    // The page offers its own port, saying what a host would: without the key it is closed, whatever else it says.
    const pages = channel();
    pages.port1.postMessage({type: HOST_KEY, key: 'guess', hash: '#/selection-handle/?data=x'});
    pages.port1.postMessage(FORGED);
    one.post({type: 'aux-frame:port'}, [pages.port2]);
    await turn();
    assert.deepEqual([one.got, one.link()], [[], undefined]);
    // The host's port opens with the key, and what the host said meanwhile is not lost.
    const hosts = channel();
    hosts.port1.postMessage({type: HOST_KEY, key: 'k1', hash: '#/selection-handle/?data=x'});
    hosts.port1.postMessage({type: 'SELECTION_HANDLE_SYNC', handlePlacement: 'bottom-right', requestKey: 'k2'});
    one.post({type: 'aux-frame:port'}, [hosts.port2]);
    await turn();
    assert.deepEqual([one.got, one.isListening()], [[{type: 'SELECTION_HANDLE_SYNC', handlePlacement: 'bottom-right', requestKey: 'k2'}], false]);
    one.post({...FORGED, frameId: 'f1'});
    const heard = new Promise(resolve => (hosts.port1.onmessage = event => resolve(event.data)));
    one.link()!.send('SELECTION_HANDLE_CLICK');
    assert.deepEqual(await heard, {type: 'SELECTION_HANDLE_CLICK', frameId: 'f1'});
    assert.equal(one.got.length, 1);
    // A frame the page navigated to another address, and one some page embedded (no key to be had), never start.
    for (const other of [frame('k1', '#/lasso/?data=y'), frame(undefined)]) {
      const offered = channel();
      offered.port1.postMessage({type: HOST_KEY, key: 'k1', hash: '#/selection-handle/?data=x'});
      other.post({type: 'aux-frame:port'}, [offered.port2]);
      await turn();
      assert.deepEqual([other.got, other.link()], [[], undefined]);
    }
  } finally {
    for (const each of channels) each.port1.close(), each.port2.close();
  }
});

test('the size is the larger of scroll and box, never zero', () => {
  const element = (scrollWidth: number, scrollHeight: number, width: number, height: number) => ({scrollWidth, scrollHeight, getBoundingClientRect: () => ({width, height})});
  assert.deepEqual([measured(element(40, 40, 39.2, 40.4)), measured(element(0, 0, 0, 12))], [{width: 40, height: 41}, undefined]);
});

test('every string has the catalog’s own key', () => {
  assert.deepEqual(Object.values(STRINGS).filter(([key, english]) => key !== `own.${createHash('sha256').update(english).digest('hex').slice(0, 10)}`), []);
});

/** A link that records what the frame sends and lets the test speak as the host. */
function host() {
  const sent: [string, Fields][] = [];
  let handler: (message: {type: string} & Fields) => void = () => {};
  const link: Link = {send: (type, fields = {}) => void sent.push([type, fields]), onMessage: given => void (handler = given), reportSize: (_, type) => (sent.push([type, {width: 1, height: 1}]), () => {})};
  const root = browser.document.createElement('div') as unknown as HTMLElement;
  browser.document.body.replaceChildren(root as never);
  return {link, sent, root, say: (type: string, fields: Fields = {}) => handler({type, ...fields}), types: () => sent.map(([type]) => type)};
}
const press = (element: Element, type = 'click', more: object = {}) => element.dispatchEvent(new browser.MouseEvent(type, {bubbles: true, cancelable: true, ...more}) as unknown as Event);

test('the selection handle opens on a press, keeps the page’s selection, and says which way it faces', async () => {
  const {selectionHandle} = await import('./simple.ts');
  const {link, sent, root, say} = host();
  selectionHandle(root, link, {frameId: 'f', handlePlacement: 'top-left'});
  const button = root.querySelector('button')!;
  assert.deepEqual([button.getAttribute('aria-label'), button.dataset.placement, sent], ['Open selection tools', 'top-left', [['SELECTION_HANDLE_READY', {width: 1, height: 1}], ['SELECTION_HANDLE_SYNCED', {requestKey: null, handlePlacement: 'top-left'}]]]);
  const down = new browser.MouseEvent('pointerdown', {bubbles: true, cancelable: true, button: 0});
  button.dispatchEvent(down as unknown as Event);
  assert.deepEqual([down.defaultPrevented, sent.at(-1)], [true, ['SELECTION_HANDLE_CLICK', {}]]);
  say('SELECTION_HANDLE_SYNC', {handlePlacement: 'bottom-right', requestKey: 'k2'});
  assert.deepEqual([button.dataset.placement, sent.at(-1)], ['bottom-right', ['SELECTION_HANDLE_SYNCED', {requestKey: 'k2', handlePlacement: 'bottom-right'}]]);
});

test('translate status: a locale’s language, the menus’ order with the other side disabled, and the menu opening only on the host’s reply', async () => {
  assert.deepEqual([LANGUAGES.length, ...['zh_TW', 'zh-Hant-HK', 'pt-BR', 'iw', 'nb-NO', 'xx', 'EN-us'].map(languageOf)], [39, 'zh-Hant', 'zh-Hant', 'pt', 'he', 'no', 'en', 'en']);
  const source = menuItems('source', {targetLanguage: 'de', sourceLanguage: 'ja'});
  const target = menuItems('target', {targetLanguage: 'de'});
  assert.deepEqual([source.slice(0, 3).map(item => item.name), source.find(item => item.code === 'de')?.isDisabled, target[0], target.length], [['Auto', '日本語', 'العربية'], true, {code: 'de', name: 'Deutsch', isChosen: true, isDisabled: false}, 39]);
  const {translateStatus} = await import('./translate-status.ts');
  const {link, sent, root, say} = host();
  translateStatus(root, link, 'fr-CA');
  const [from, to] = [...root.querySelectorAll<HTMLButtonElement>('.frame-select')];
  assert.deepEqual([from!.textContent, to!.textContent, to!.querySelector('.frame-spinner') !== null], ['Auto', 'Français', true]);
  say('TRANSLATE_STATUS_SYNC', {status: 'translated', targetLanguage: 'de', sourceLanguage: 'ja'});
  press(to!);
  assert.deepEqual([sent.at(-1), root.querySelector<HTMLElement>('.frame-menu')!.hidden], [['TRANSLATE_STATUS_PREPARE_LANGUAGE_MENU', {menu: 'target'}], true]);
  say('TRANSLATE_STATUS_SET_LANGUAGE_MENU_OPEN', {menu: 'target'});
  const options = [...root.querySelectorAll<HTMLButtonElement>('.frame-menu__item')];
  assert.deepEqual([options[0]!.textContent, options.find(option => option.textContent === '日本語')!.disabled], ['Deutsch', true]);
  press(options.find(option => option.textContent === 'Español')!);
  assert.deepEqual(sent.slice(-2), [['TRANSLATE_STATUS_LANGUAGE_MENU_CLOSED', {}], ['TRANSLATE_STATUS_CHANGE_LANGUAGES', {targetLanguage: {code: 'es', displayName: 'Español'}, sourceLanguage: {code: 'ja', displayName: '日本語'}}]]);
});

const TEXT: Selection = {text: 'Lisbon is lovely', selectionKind: 'text', sourceKind: 'document', canApply: true, requestKey: 'k1', focusPolicy: 'preserve-selection'};
const REGION: Selection = {text: '', selectionKind: 'region', sourceKind: 'document', hasCode: true, previewImage: 'data:image/png;base64,AA', elementSummary: 'A paragraph', requestKey: 'k2'};

test('Lasso: the shortcuts for a selection, when each is off, links with their values, and what is sent', () => {
  const mine = {shortcuts: [{id: 's1', icon: 'x', type: 'text-selection' as const, name: 'Shorten', action: {type: 'prompt' as const, prompt: 'Shorten: {text}'}}]};
  assert.deepEqual([shortcutsFor(mine, 'text').map(each => each.name), shortcutsFor(mine, 'region').map(each => each.name), shortcutsFor(undefined, 'text').map(each => each.name)], [['Shorten'], [], ['Summarize', 'Translate']]);
  const cleared = toSave(undefined, shown(undefined), {shortcuts: []});
  assert.deepEqual([shortcutsFor(cleared, 'text'), shortcutsFor(cleared, 'region')], [[], []]);
  const draft = {name: 'Search', kind: 'text-selection' as const, action: 'open-url' as const, text: 'example.org/?q={text}'};
  assert.equal(canSave(draft), true);
  const action = actionOf(draft);
  assert.equal(action.type === 'open-url' && linkFor(action.href, TEXT), 'https://example.org/?q=Lisbon%20is%20lovely');
  assert.equal(canSave({...draft, text: 'not a link {text}'}), false);
  assert.equal(linkFor('custom://search/?q={text}', TEXT), 'custom://search/?q=Lisbon%20is%20lovely');
  const state = {selection: TEXT, isStreaming: false, isCopying: false};
  const prompt = (text: string) => ({id: 'p', icon: '', type: 'lasso' as const, name: 'P', action: {type: 'prompt' as const, prompt: text}});
  assert.deepEqual([isDisabled(prompt('{text}'), state), isDisabled(prompt('{text}'), {...state, isStreaming: true}), isDisabled(prompt('{code}'), state), isDisabled(prompt('{text}'), {...state, selection: {...TEXT, text: ''}})], [false, true, true, true]);
  assert.deepEqual([linkFor('https://search.example/?q={text}', TEXT), linkFor('https://search.example/?q={code}', TEXT), linkFor('not a link {text}', TEXT)], ['https://search.example/?q=Lisbon%20is%20lovely', undefined, undefined]);
  assert.deepEqual([instructionFor('What is this?', REGION), instructionFor('Describe {image}', REGION), instructionFor('Shorter', TEXT)], ['What is this?\n{image}', 'Describe {image}', 'Shorter']);
  assert.deepEqual([shownText({role: 'user', content: 'x', display: 'Summarize'}), shownText({role: 'user', content: 'Explain\n\n\n\n{image}\n'})], ['Summarize', 'Explain']);
  assert.deepEqual(request(TEXT, [{role: 'user', content: 'Shorten: {text}', display: 'Shorten'}]), {selection: {text: 'Lisbon is lovely', selectionKind: 'text', sourceKind: 'document'}, messages: [{role: 'user', content: 'Shorten: {text}'}]});
  // {code} is there on any region with circled elements, read when it is used: a link's {code} is the code itself, and
  // the agent is given its record about the code, never the markup.
  const codeLink = {id: 'l', icon: '', type: 'lasso' as const, name: 'L', action: {type: 'open-url' as const, href: 'https://search.example/?q={code}'}};
  assert.deepEqual([isDisabled(codeLink, {...state, selection: REGION}), isDisabled(codeLink, {...state, selection: {...REGION, hasCode: false}})], [false, true]);
  assert.equal(linkFor('https://search.example/?q={code}', REGION, '<p>x</p>'), 'https://search.example/?q=%3Cp%3Ex%3C%2Fp%3E');
  assert.deepEqual(request({...REGION, code: {kind: 'html', codexPrompt: 'Change this part.'}}, []).selection, {text: '', selectionKind: 'region', sourceKind: 'document', code: {kind: 'html', codexPrompt: 'Change this part.'}, previewImage: 'data:image/png;base64,AA', elementSummary: 'A paragraph'});
  // A link stays within Chrome's longest address: each {code} gets an equal share of the room the rest leaves.
  assert.equal(codeRoom('https://s.example/?a={code}&b={code}', REGION), Math.floor((MAX_LINK - 'https://s.example/?a=&b='.length) / 2));
  assert.equal(linkFor('https://s.example/?q={code}', REGION, 'x'.repeat(MAX_LINK)), undefined);
  assert.deepEqual([canRun(' ', state), canRun('x', state), canRun('x', {...state, selection: {...TEXT, text: ''}}), settingsAddress(4), settingsAddress(undefined)], [false, true, false, 'aux-settings.html#/u/4/settings/lasso', 'aux-settings.html#/u/current/settings/lasso']);
});

test('the Lasso popup: a shortcut runs and streams, the chat shows its name, Apply sends the answer, and a new selection resets it', async () => {
  const {lassoPopup} = await import('./lasso.ts');
  const {link, sent, root, say} = host();
  const posted: object[] = [];
  let onPort: (message: {type: string; chunk?: string; error?: string}) => void = () => {};
  lassoPopup(root, link, {frameId: 'f', accountId: 4}, {
    connect: () => ({postMessage: message => void posted.push(message), disconnect() {}, onMessage: {addListener: listener => void (onPort = listener)}, onDisconnect: {addListener() {}}}),
    lastError: () => undefined,
    cachedSettings: async () => undefined,
    loadSettings: async () => undefined,
    copy: async () => {},
    openTop() {},
    renderAnswer: (element, markdown) => void (element.textContent = markdown),
  });
  say('SELECTION_POPUP_SYNC', TEXT);
  await new Promise(resolve => setTimeout(resolve, 0));
  const shortcuts = () => [...root.querySelectorAll<HTMLButtonElement>('.frame-lasso__shortcut')];
  assert.deepEqual([shortcuts().map(each => each.textContent), root.querySelector<HTMLInputElement>('input')!.placeholder], [['Summarize', 'Translate'], 'What would you like to do?']);
  press(shortcuts()[0]!);
  assert.deepEqual([(posted[0] as {type: string}).type, (posted[0] as {request: {messages: unknown[]}}).request.messages.length, root.querySelector('.frame-lasso__said')!.textContent, root.querySelector<HTMLInputElement>('input')!.placeholder], ['lasso:transform:start', 1, 'Summarize', 'Ask a follow-up']);
  onPort({type: 'lasso:transform:chunk', chunk: 'A city '});
  const streaming = root.querySelector('.frame-lasso__answer')!;
  onPort({type: 'lasso:transform:chunk', chunk: 'by the sea. '});
  assert.equal(root.querySelector('.frame-lasso__answer'), streaming, 'a token updates the same answer row');
  const apply = root.querySelector<HTMLButtonElement>('.frame-lasso__apply')!;
  assert.deepEqual([root.querySelector('.frame-lasso__answer')!.textContent, apply.hidden, apply.disabled], ['A city by the sea. ', false, true]);
  onPort({type: 'lasso:transform:complete'});
  assert.equal(root.querySelector('.frame-lasso__answer'), streaming, 'completion finishes the same answer row');
  press(apply);
  assert.deepEqual(sent.at(-1), ['SELECTION_POPUP_APPLY', {replacement: 'A city by the sea.', requestKey: TEXT.requestKey}]);
  say('SELECTION_POPUP_SYNC', {...TEXT, requestKey: 'another'});
  assert.deepEqual([root.querySelectorAll('.frame-lasso__said').length, shortcuts().length], [0, 2]);
  let renderCalls = 0;
  let unmountCalls = 0;
  const {lassoPopup: lassoPopup2} = await import('./lasso.ts');
  const h2 = host();
  let onPort2: (message: {type: string; chunk?: string; error?: string}) => void = () => {};
  lassoPopup2(h2.root, h2.link, {frameId: 'f2', accountId: 4}, {
    connect: () => ({postMessage() {}, disconnect() {}, onMessage: {addListener: listener => void (onPort2 = listener)}, onDisconnect: {addListener() {}}}),
    lastError: () => undefined,
    cachedSettings: async () => undefined,
    loadSettings: async () => undefined,
    copy: async () => {},
    openTop() {},
    renderAnswer: (element, markdown) => { renderCalls++; element.textContent = markdown; },
    unmountAnswer: () => { unmountCalls++; },
  });
  h2.say('SELECTION_POPUP_SYNC', TEXT);
  await new Promise(resolve => setTimeout(resolve, 0));
  press(h2.root.querySelector<HTMLButtonElement>('.frame-lasso__shortcut')!);
  onPort2({type: 'lasso:transform:chunk', chunk: 'Streamed'});
  const rendersAfterChunk = renderCalls;
  const followInput = h2.root.querySelector<HTMLInputElement>('input')!;
  followInput.value = 'typing';
  followInput.dispatchEvent(new browser.Event('input') as unknown as Event);
  assert.equal(renderCalls, rendersAfterChunk, 'typing does not re-render the streamed Markdown answer');
  h2.say('SELECTION_POPUP_RESET', {});
  assert.ok(unmountCalls >= 1, 'reset unmounts mounted answer roots');
});

test('Apply needs a completed answer to this instruction on this selection, including after failure, retry and reset', async () => {
  const {lassoPopup} = await import('./lasso.ts');
  const {link, sent, root, say} = host();
  let emit: (message: {type: string; chunk?: string; error?: string}) => void = () => {};
  let disconnect = () => {};
  const requests: {type: string; request?: {messages: {content: string}[]}}[] = [];
  lassoPopup(root, link, {frameId: 'f', accountId: 4}, {
    connect: () => ({
      postMessage: message => requests.push(message as typeof requests[number]), disconnect() {},
      onMessage: {addListener: listener => { emit = listener; }},
      onDisconnect: {addListener: listener => { disconnect = listener; }},
    }),
    lastError: () => undefined,
    cachedSettings: async () => undefined, loadSettings: async () => undefined,
    copy: async () => {}, openTop() {},
    renderAnswer: (element, markdown) => { element.textContent = markdown; },
  });
  say('SELECTION_POPUP_SYNC', TEXT);
  const input = root.querySelector('input')!;
  const apply = root.querySelector<HTMLButtonElement>('.frame-lasso__apply')!;
  const ask = (value: string) => {
    input.value = value;
    input.dispatchEvent(new browser.Event('input') as unknown as Event);
    input.form!.requestSubmit();
  };
  const chunk = (value: string) => emit({type: 'lasso:transform:chunk', chunk: value});
  const complete = () => emit({type: 'lasso:transform:complete'});
  const blocked = () => {
    assert.equal(apply.disabled, true);
    press(apply);
    assert.equal(sent.some(([type]) => type === 'SELECTION_POPUP_APPLY'), false);
  };
  ask('Rewrite');
  chunk('Original answer');
  complete();
  assert.equal(apply.disabled, false);
  ask('Shorten');
  chunk('Partial reply');
  emit({type: 'lasso:transform:error', error: 'Connection lost.'});
  blocked();
  assert.equal(root.querySelector('.frame-lasso__error')!.textContent, 'Connection lost.');
  assert.deepEqual([...root.querySelectorAll('.frame-lasso__answer')].map(node => node.textContent), ['Original answer']);
  ask('Try again');
  assert.equal(requests.at(-1)?.request?.messages.some(message => message.content === 'Partial reply'), false);
  emit({type: 'lasso:transform:error'});
  blocked();
  ask('Try again');
  chunk('  \n ');
  complete();
  blocked();
  ask('Try again');
  chunk('Disconnected');
  disconnect();
  blocked();
  ask('Try again');
  chunk('Older request');
  input.value = 'unsent draft';
  const stale = emit;
  say('SELECTION_POPUP_SYNC', {...TEXT, requestKey: 'new'});
  assert.equal(input.value, '');
  assert.equal(requests.at(-1)?.type, 'lasso:transform:abort');
  stale({type: 'lasso:transform:complete'});
  blocked();
  ask('Rewrite the new text');
  chunk('Provisional');
  emit({type: 'lasso:transform:replace', chunk: 'Final reply'});
  complete();
  press(apply);
  assert.deepEqual(sent.at(-1), ['SELECTION_POPUP_APPLY', {requestKey: 'new', replacement: 'Final reply'}]);
  say('SELECTION_POPUP_APPLY_RESULT', {requestKey: TEXT.requestKey, success: false});
  assert.equal(apply.disabled, true);
  say('SELECTION_POPUP_APPLY_RESULT', {requestKey: 'new', success: true});
  assert.equal(apply.disabled, false);
});

test("the Lasso popup: a region's code is read from the page only when used, the agent's record for a prompt and markup that fits for a {code} link", async () => {
  const {lassoPopup} = await import('./lasso.ts');
  const {link, sent, root, say} = host();
  const posted: {request: {selection: Selection}}[] = [];
  const opened: string[] = [];
  const shortcuts = [
    {id: 'e', icon: 'x', type: 'lasso' as const, name: 'Explain', action: {type: 'prompt' as const, prompt: 'Explain {code}'}},
    {id: 'o', icon: 'x', type: 'lasso' as const, name: 'Open', action: {type: 'open-url' as const, href: 'https://x.example/?q={code}'}},
  ];
  lassoPopup(root, link, {frameId: 'f4', accountId: 4}, {
    connect: () => ({postMessage: message => void posted.push(message as never), disconnect() {}, onMessage: {addListener() {}}, onDisconnect: {addListener() {}}}),
    lastError: () => undefined,
    cachedSettings: async () => ({shortcuts}),
    loadSettings: async () => undefined,
    copy: async () => {},
    openTop: address => void opened.push(address),
    renderAnswer() {},
  });
  say('SELECTION_POPUP_SYNC', {...REGION, text: 'Pro: $9'});
  await new Promise(resolve => setTimeout(resolve, 0));
  const row = (name: string) => [...root.querySelectorAll<HTMLButtonElement>('.frame-lasso__shortcut')].find(each => each.textContent === name)!;
  press(row('Explain'));
  assert.deepEqual([sent.at(-1), posted], [['SELECTION_POPUP_CODE_READ', {id: 1}], []], 'the prompt waits for the code');
  say('SELECTION_POPUP_CODE', {id: 1, code: {kind: 'html', codexPrompt: 'Change this part.'}});
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.deepEqual(posted[0]!.request.selection.code, {kind: 'html', codexPrompt: 'Change this part.'});
  say('SELECTION_POPUP_RESET', {});
  press(row('Open'));
  assert.deepEqual(sent.at(-1), ['SELECTION_POPUP_CODE_READ', {id: 2, room: codeRoom('https://x.example/?q={code}', REGION), note: 'Cut here to fit the link: the selection goes on.'}]);
  say('SELECTION_POPUP_CODE', {id: 2, markup: '<p>x</p>'});
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.deepEqual([opened, sent.at(-1)], [['https://x.example/?q=%3Cp%3Ex%3C%2Fp%3E'], ['SELECTION_POPUP_CLOSE', {}]]);
});

test("the Lasso popup: Copy code on a region asks the host for the region's code and says Copied, the popup copying nothing itself", async () => {
  const {lassoPopup} = await import('./lasso.ts');
  const {link, sent, root, say} = host();
  const copies: string[] = [];
  lassoPopup(root, link, {frameId: 'f3', accountId: 4}, {
    connect: () => ({postMessage() {}, disconnect() {}, onMessage: {addListener() {}}, onDisconnect: {addListener() {}}}),
    lastError: () => undefined,
    cachedSettings: async () => undefined,
    loadSettings: async () => undefined,
    copy: async text => void copies.push(text),
    openTop() {},
    renderAnswer() {},
  });
  say('SELECTION_POPUP_SYNC', REGION);
  await new Promise(resolve => setTimeout(resolve, 0));
  const copyCode = () => [...root.querySelectorAll<HTMLButtonElement>('.frame-lasso__shortcut')][0]!;
  press(copyCode());
  assert.deepEqual([sent.at(-1), copies], [['SELECTION_POPUP_COPY_CODE', {}], []]);
  say('SELECTION_POPUP_COPY_CODE_RESULT', {success: true});
  assert.deepEqual([copyCode().textContent, root.querySelector('.frame-said')!.textContent], ['Copied', 'Copied']);
});

test('in-page frames keep Incognito dark, preserve a pre-tinted Space scheme, and otherwise follow the system', () => {
  const el = (...initial: string[]) => {
    const node = browser.document.createElement('div') as unknown as HTMLElement;
    node.classList.add(...initial);
    return node;
  };
  const incognito = el('light');
  assert.equal(applyFrameScheme(incognito, {isIncognito: true}), 'dark');
  assert.deepEqual([incognito.classList.contains('dark'), incognito.classList.contains('light')], [true, false]);

  for (const scheme of ['light', 'dark']) {
    const tinted = el(scheme);
    assert.equal(applyFrameScheme(tinted, {}), scheme);
    assert.equal(tinted.classList.contains(scheme), true);
  }
  const system = el();
  assert.equal(applyFrameScheme(system, {}), 'system');
  assert.deepEqual([system.classList.contains('light'), system.classList.contains('dark')], [false, false]);
});
