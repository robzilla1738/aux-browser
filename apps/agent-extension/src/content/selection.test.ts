import assert from 'node:assert/strict';
import {after, test, type TestContext} from 'node:test';
import {Window} from 'happy-dom';
import {installRegistry, type ContentChrome, type Feature} from './registry.ts';

const browser = new Window({url: 'https://example.com/', width: 1000, height: 800, settings: {disableIframePageLoading: true}});
const {document} = browser;
for (const name of ['window', 'document', 'navigator', 'location', 'Node', 'Element', 'HTMLElement', 'HTMLImageElement', 'HTMLInputElement', 'HTMLTextAreaElement', 'MutationObserver', 'CSSStyleSheet', 'CSS', 'getComputedStyle', 'getSelection', 'requestAnimationFrame', 'cancelAnimationFrame', 'innerWidth', 'innerHeight'] as const)
  Object.defineProperty(globalThis, name, {value: name === 'window' ? browser : (browser as unknown as Record<string, unknown>)[name], configurable: true, writable: true});
Object.assign(globalThis, {
  InputEvent: browser.InputEvent,
  // Reduced motion: nothing animates, so what is drawn is there, or gone, at once.
  matchMedia: (query: string) => ({matches: query.includes('reduce')}),
  OffscreenCanvas: class {
    getContext = () => ({font: '', measureText: () => ({width: 0})});
  },
});
// The drawing's length and the pointer's capture, which happy-dom does not lay out or track.
Object.assign(browser.SVGElement.prototype, {getTotalLength: () => 100});
Object.assign(browser.HTMLElement.prototype, {setPointerCapture() {}});

// The page: two cards a loop can go round, where the layout would put them.
document.body.innerHTML = '<div id="a">First card</div><div id="b">Second card</div>';
const boxes: Record<string, {left: number; top: number; right: number; bottom: number}> = {a: {left: 100, top: 100, right: 300, bottom: 200}, b: {left: 500, top: 400, right: 700, bottom: 500}};
for (const [id, box] of Object.entries(boxes)) Object.assign(document.getElementById(id)!, {getBoundingClientRect: () => ({...box, x: box.left, y: box.top, width: box.right - box.left, height: box.bottom - box.top})});
const inside = (x: number, y: number) => Object.entries(boxes).filter(([, box]) => x >= box.left && x <= box.right && y >= box.top && y <= box.bottom).map(([id]) => document.getElementById(id)!);
Object.assign(document, {elementsFromPoint: inside});

const sent: {type: string; selection?: unknown}[] = [];
const chrome = {
  runtime: {id: 'ext', getURL: (path: string) => `chrome-extension://ext/${path}`, sendMessage: async () => undefined, onMessage: {addListener() {}, removeListener() {}}},
  storage: {local: {get: async () => ({})}, onChanged: {addListener() {}, removeListener() {}}},
} as unknown as ContentChrome;
const registry = installRegistry(() => {});
await import('./selection.ts');
const lasso = registry.starters.get('selection')!({chrome, send: async message => void sent.push(message as never)}) as Feature & {configure(settings: object, account: number): void; arm(until: number): void};
lasso.configure({textSelectionEnabled: false, lassoSelectionEnabled: true}, 7);
after(() => (lasso.dispose(), browser.close()));

async function frame() {
  // A mutation observer can reschedule the selection check before the next paint.
  await Promise.resolve();
  await new Promise<number>(resolve => requestAnimationFrame(resolve));
}
const on = (selector: string) => document.querySelectorAll(selector).length;

/** Keep the frame side of each channel. Focus the real closed shadow host as seen by the
 * content script, before its iframe has had a chance to post a focus policy. */
async function focusPopup(t: TestContext) {
  const Channel = globalThis.MessageChannel;
  const ports: MessagePort[] = [];
  globalThis.MessageChannel = class extends Channel {
    constructor() {
      super();
      ports.push(this.port2);
    }
  };
  t.after(() => {
    lasso.configure({textSelectionEnabled: false}, 7);
    globalThis.MessageChannel = Channel;
    for (const port of ports) port.close();
  });
  lasso.configure({textSelectionEnabled: true}, 7);
  const before = sent.length;
  document.dispatchEvent(new browser.Event('selectionchange'));
  await t.waitFor(() => assert.ok(sent.length > before && sent.at(-1)?.selection && ports[0]), {interval: 5});
  const selection = sent.at(-1)!.selection as {text: string; requestKey: string};
  assert.ok(selection?.requestKey);
  ports[0]!.postMessage({type: 'SELECTION_HANDLE_CLICK'});
  await t.waitFor(() => assert.ok(ports[1] && on('aux-selection-popup')), {interval: 5});
  const host = document.querySelector('aux-selection-popup') as typeof document.body;
  host.tabIndex = 0;
  host.focus();
  assert.equal(document.activeElement, host);
  browser.dispatchEvent(new browser.Event('blur'));
  await frame();
  assert.equal(document.querySelector('aux-selection-popup'), host);
  const popup = ports[1]!;
  const replies: {type: string; success?: boolean; requestKey?: string}[] = [];
  popup.onmessage = event => {
    if (event.data.type === 'SELECTION_POPUP_APPLY_RESULT') replies.push(event.data);
  };
  popup.postMessage({type: 'SELECTION_POPUP_FOCUS_POLICY', focusPolicy: 'popup-focused'});
  const apply = async (replacement: string, requestKey = selection.requestKey) => {
    const next = replies.length;
    popup.postMessage({type: 'SELECTION_POPUP_APPLY', replacement, requestKey});
    await t.waitFor(() => assert.ok(replies[next]), {interval: 5});
    const reply = replies[next]!;
    assert.equal(reply.requestKey, requestKey);
    return reply.success;
  };
  return {selection, host, apply};
}

for (const tag of ['input', 'textarea'] as const) {
  test(`a selected ${tag} survives popup focus, suggestions and scrolling, then Apply updates only the selection`, async t => {
    const field = document.createElement(tag), suggestions = document.createElement('div');
    if (tag === 'input') field.setAttribute('type', 'search');
    document.body.append(field, suggestions);
    t.after(() => { field.remove(); suggestions.remove(); });
    field.value = 'visit bryce canyon national park today';
    field.focus();
    field.setSelectionRange(6, 32);
    const {selection, host, apply} = await focusPopup(t);
    assert.equal(selection.text, 'bryce canyon national park');
    for (const word of ['one', 'two', 'three']) {
      suggestions.textContent = word;
      browser.dispatchEvent(new browser.Event('scroll'));
      await frame();
      assert.equal(document.querySelector('aux-selection-popup'), host);
      assert.equal(sent.at(-1)?.selection, selection);
    }
    assert.equal(await apply('Old result', 'previous-key'), false);
    assert.equal(await apply('   '), false);
    assert.equal(field.value, 'visit bryce canyon national park today');
    let count = 0;
    field.addEventListener('input', () => count++);
    assert.equal(await apply('Bryce Canyon National Park'), true);
    assert.equal(field.value, 'visit Bryce Canyon National Park today');
    assert.equal(count, 1);
  });
}

test('a field that changes on refocus keeps the page’s update, and Escape never replaces it', async t => {
  const field = document.createElement('input');
  document.body.append(field);
  t.after(() => field.remove());
  field.value = 'selected';
  field.focus();
  field.select();
  const {apply} = await focusPopup(t);
  field.addEventListener('focus', () => { field.value = 'new value'; }, {once: true});
  assert.equal(await apply('stale answer'), false);
  browser.dispatchEvent(new browser.KeyboardEvent('keydown', {key: 'Escape'}));
  assert.equal(field.value, 'new value');
  assert.equal(on('aux-selection-popup'), 0);
});

test('moving to another copy of the same text changes the selection key', async t => {
  const field = document.createElement('textarea');
  document.body.append(field);
  t.after(() => field.remove());
  field.value = 'word word';
  field.focus();
  field.setSelectionRange(0, 4);
  const {selection, apply} = await focusPopup(t);
  field.focus();
  field.setSelectionRange(5, 9);
  const before = sent.length;
  document.dispatchEvent(new browser.Event('selectionchange'));
  await t.waitFor(() => assert.ok(sent.length > before), {interval: 5});
  const changed = sent.at(-1)?.selection as typeof selection | undefined;
  assert.ok(changed);
  assert.notEqual(changed.requestKey, selection.requestKey);
  assert.equal(await apply('wrong occurrence'), false);
  assert.equal(field.value, 'word word');
});

test('an editable range survives popup focus but a detached range can never receive Apply', async t => {
  const field = document.createElement('div');
  document.body.append(field);
  field.contentEditable = 'true';
  field.textContent = 'original';
  field.focus();
  const range = document.createRange();
  range.selectNodeContents(field.firstChild!);
  const selection = browser.getSelection()!;
  selection.removeAllRanges();
  selection.addRange(range);
  const commands: string[] = [];
  Object.assign(document, {execCommand: (name: string, _: boolean, replacement: string) => {
    assert.equal(selection.toString(), 'original');
    commands.push(name, replacement);
    return true;
  }});
  t.after(() => { selection.removeAllRanges(); field.remove(); });
  const {apply} = await focusPopup(t);
  assert.equal(await apply('new'), true);
  assert.deepEqual(commands, ['insertText', 'new']);
  field.remove();
  assert.equal(await apply('stale'), false);
  assert.deepEqual(commands, ['insertText', 'new']);
});

/** Arms Lasso and draws a closed loop round a box, as a pen would. */
async function circle({left, top, right, bottom}: {left: number; top: number; right: number; bottom: number}) {
  lasso.arm(Date.now() + 200);
  const guard = document.querySelector('aux-selection-guard')!;
  const at = (type: string, x: number, y: number) => guard.dispatchEvent(new browser.PointerEvent(type, {pointerId: 1, button: 0, clientX: x, clientY: y, bubbles: true, cancelable: true}));
  const [x0, y0, x1, y1] = [left - 20, top - 20, right + 20, bottom + 20];
  at('pointerdown', x0, y0);
  for (const [x, y] of [[x1, y0], [x1, y1], [x0, y1], [x0, y0 + 10]] as const) at('pointermove', x, y);
  await frame();
  at('pointerup', x0, y0 + 10);
  await frame();
}

test('closing a region’s popup takes away everything Lasso drew for it, and the chat stops offering it', async () => {
  await circle(boxes.a!);
  assert.deepEqual([on('aux-selection-highlight'), on('aux-selection-handle'), on('aux-selection-popup')], [1, 1, 1], 'the highlight, the handle and the popup');
  assert.match(String((sent.at(-1)?.selection as {text?: string})?.text), /First card/);
  browser.dispatchEvent(new browser.KeyboardEvent('keydown', {key: 'Escape'}));
  assert.deepEqual([on('aux-selection-highlight'), on('aux-selection-handle'), on('aux-selection-popup')], [0, 0, 0]);
  assert.deepEqual(sent.at(-1), {type: 'page-selection-context:update', selection: null});
});

test('a new loop replaces the region before it: one highlight, round what was circled last', async () => {
  await circle(boxes.a!);
  await circle(boxes.b!);
  const highlights = [...document.querySelectorAll('aux-selection-highlight')] as unknown as HTMLElement[];
  assert.deepEqual(highlights.map(each => each.style.left), ['500px']);
  assert.match(String((sent.at(-1)?.selection as {text?: string})?.text), /Second card/);
  browser.dispatchEvent(new browser.KeyboardEvent('keydown', {key: 'Escape'}));
  assert.equal(on('aux-selection-highlight'), 0);
});

test('non-passive wheel listener is attached only mid-stroke, never while merely armed or after release/cancel', async () => {
  let wheelAdded = 0;
  let wheelRemoved = 0;
  const origAdd = browser.HTMLElement.prototype.addEventListener;
  const origRemove = browser.HTMLElement.prototype.removeEventListener;
  browser.HTMLElement.prototype.addEventListener = function (...args: Parameters<typeof origAdd>) {
    if (this.tagName === 'AUX-SELECTION-GUARD' && args[0] === 'wheel') wheelAdded += 1;
    return origAdd.apply(this, args);
  };
  browser.HTMLElement.prototype.removeEventListener = function (...args: Parameters<typeof origRemove>) {
    if (this.tagName === 'AUX-SELECTION-GUARD' && args[0] === 'wheel') wheelRemoved += 1;
    return origRemove.apply(this, args);
  };
  try {
    lasso.arm(Date.now() + 200);
    const guard = document.querySelector('aux-selection-guard')!;
    assert.equal(wheelAdded, 0, 'no wheel listener attached while armed before pointerdown');

    const armedWheel = new browser.WheelEvent('wheel', {deltaY: 40, bubbles: true, cancelable: true});
    guard.dispatchEvent(armedWheel);
    assert.equal(armedWheel.defaultPrevented, false, 'wheel scrolls freely while armed');

    guard.dispatchEvent(new browser.PointerEvent('pointerdown', {pointerId: 7, button: 0, clientX: 80, clientY: 80, bubbles: true, cancelable: true}));
    assert.equal(wheelAdded, 1, 'wheel listener attached once stroke begins');

    const strokeWheel = new browser.WheelEvent('wheel', {deltaY: 40, bubbles: true, cancelable: true});
    guard.dispatchEvent(strokeWheel);
    assert.equal(strokeWheel.defaultPrevented, true, 'wheel is prevented mid-stroke');

    guard.dispatchEvent(new browser.PointerEvent('pointercancel', {pointerId: 7, button: 0, bubbles: true, cancelable: true}));
    assert.equal(wheelRemoved, 1, 'wheel listener removed on disarm/cancel');

    const afterWheel = new browser.WheelEvent('wheel', {deltaY: 40, bubbles: true, cancelable: true});
    guard.dispatchEvent(afterWheel);
    assert.equal(afterWheel.defaultPrevented, false);

    // Also verify pointerup (finishLoop) removes the wheel listener immediately.
    await circle(boxes.a!);
    assert.equal(wheelAdded, 2);
    assert.equal(wheelRemoved, 2, 'wheel listener removed on finishLoop');
    browser.dispatchEvent(new browser.KeyboardEvent('keydown', {key: 'Escape'}));
  } finally {
    browser.HTMLElement.prototype.addEventListener = origAdd;
    browser.HTMLElement.prototype.removeEventListener = origRemove;
  }
});
