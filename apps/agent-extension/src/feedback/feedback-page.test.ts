// The feedback form in a document: ⌘Return sends, and a drag over the page shows its drop state until it ends.
import assert from 'node:assert/strict';
import path from 'node:path';
import {after, test} from 'node:test';
import {Window} from 'happy-dom';
import type {ViteDevServer} from 'vite';

const browser = new Window({url: 'http://localhost/'});
for (const name of ['window', 'document', 'navigator', 'HTMLElement', 'Element', 'Node', 'MutationObserver', 'getComputedStyle', 'localStorage'] as const)
  Object.defineProperty(globalThis, name, {value: name === 'window' ? browser : browser[name as 'document'], configurable: true, writable: true});
Object.assign(globalThis, {IS_REACT_ACT_ENVIRONMENT: true});

let vite: ViteDevServer;
let act: typeof import('react').act;
let unmount = () => {};
const sent: FormData[] = [];
const all = (selector: string) => [...browser.document.querySelectorAll(selector)] as unknown as HTMLElement[];

{
  const {createServer} = await import('vite');
  vite = await createServer({configFile: false, root: path.join(import.meta.dirname, '../..'), appType: 'custom', logLevel: 'error', server: {middlewareMode: true, hmr: false, ws: false}, optimizeDeps: {noDiscovery: true, include: []}});
  const {Feedback} = (await vite.ssrLoadModule('/src/feedback/Feedback.tsx')) as typeof import('./Feedback.tsx');
  const react = await import('react');
  const {createRoot} = await import('react-dom/client');
  act = react.act;
  const root = createRoot(browser.document.body.appendChild(browser.document.createElement('div')) as unknown as HTMLElement);
  unmount = () => act(() => root.unmount());
  await act(async () => root.render(react.createElement(Feedback, {storage: browser.localStorage as unknown as Storage, readDiagnostics: async () => ({version: '1', system: '15'}), send: async form => (sent.push(form), {ok: true}), close: async () => {}})));
}
after(() => (unmount(), vite.close()));

const fire = (target: unknown, event: Event) => act(async () => void (target as Element).dispatchEvent(event));
const drag = (type: string) => Object.assign(new browser.Event(type, {bubbles: true, cancelable: true}), {dataTransfer: {types: ['Files'], files: []}}) as unknown as Event;

test('⌘Return in the message sends it; Return alone and an empty message do not; the sent screen shows no reference', async () => {
  const field = all('textarea')[0] as HTMLTextAreaElement;
  const key = (init: object) => fire(field, new browser.KeyboardEvent('keydown', {key: 'Enter', bubbles: true, cancelable: true, ...init}) as unknown as Event);
  await act(async () => {
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), 'value')!.set!.call(field, '');
    field.dispatchEvent(new browser.Event('input', {bubbles: true}) as unknown as Event);
  });
  await key({metaKey: true});
  assert.equal(sent.length, 0);
  await act(async () => {
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), 'value')!.set!.call(field, 'It crashed');
    field.dispatchEvent(new browser.Event('input', {bubbles: true}) as unknown as Event);
  });
  await key({});
  assert.equal(sent.length, 0);
  await key({metaKey: true});
  await act(async () => void (await new Promise(resolve => setTimeout(resolve, 10))));
  assert.deepEqual([sent.length, sent[0]?.get('message')], [1, 'It crashed']);
  // The sent screen is its heading and two buttons: nothing of the service's own bookkeeping is shown.
  assert.deepEqual([all('.feedback-page--sent h1')[0]?.textContent, all('.feedback-page--sent p').length, all('.feedback-page--sent button').map(button => button.textContent)], ['Thanks, it’s sent', 0, ['Send another', 'Done']]);
});

test('a drag over the page shows the drop state, and it clears when the drag ends or the window loses it', async () => {
  await act(async () => void all('button').find(button => button.textContent === 'Send another')?.click());
  const dragging = () => all('.feedback-drop[data-dragging]').length === 1;
  const main = all('main')[0]!;
  await fire(main, drag('dragenter'));
  assert.equal(dragging(), true);
  await fire(browser.window, new browser.Event('dragend') as unknown as Event);
  assert.equal(dragging(), false);
  await fire(main, drag('dragenter'));
  await fire(browser.window, new browser.Event('blur') as unknown as Event);
  assert.equal(dragging(), false);
  await fire(main, drag('dragenter'));
  await fire(main, drag('dragleave'));
  assert.equal(dragging(), false);
});

test('individually valid attachments that exceed the combined limit identify the rejected file', async () => {
  const recording = new browser.File([new Uint8Array(20 * 1024 ** 2)], 'recording.mp4', {type: 'video/mp4'});
  const picture = new browser.File([new Uint8Array(5 * 1024 ** 2)], 'screenshot.png', {type: 'image/png'});
  await fire(all('main')[0], Object.assign(drag('drop'), {dataTransfer: {types: ['Files'], files: [recording, picture]}}));
  assert.deepEqual(all('.feedback-files li span').map(file => file.textContent), ['recording.mp4']);
  assert.equal(all('[role="alert"]')[0]?.textContent, '“screenshot.png” wasn’t attached. Keep attachments under 24 MB total.');
});

test('a reply address the service would refuse is named before anything is sent', async () => {
  const set = (field: HTMLInputElement | HTMLTextAreaElement, value: string) => act(async () => {
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), 'value')!.set!.call(field, value);
    field.dispatchEvent(new browser.Event('input', {bubbles: true}) as unknown as Event);
  });
  const before = sent.length;
  await set(all('textarea')[0] as HTMLTextAreaElement, 'Hello');
  await set(all('input[type="email"]')[0] as HTMLInputElement, 'me@localhost');
  await fire(all('form')[0], new browser.Event('submit', {bubbles: true, cancelable: true}) as unknown as Event);
  assert.deepEqual([sent.length - before, all('.feedback-problem')[0]?.textContent], [0, 'Please enter a valid email address']);
});
