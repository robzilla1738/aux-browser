import assert from 'node:assert/strict';
import path from 'node:path';
import {after, test} from 'node:test';
import {Window} from 'happy-dom';
import type {ViteDevServer} from 'vite';
import {DOCUMENT_MESSAGE} from './visual.ts';

const browser = new Window({url: 'http://localhost/'});
for (const name of ['window', 'document', 'navigator', 'HTMLElement', 'Element', 'Node', 'MutationObserver', 'getComputedStyle', 'matchMedia', 'FileReader'] as const)
  Object.defineProperty(globalThis, name, {value: name === 'window' ? browser : browser[name as 'document'], configurable: true, writable: true});
Object.assign(globalThis, {IS_REACT_ACT_ENVIRONMENT: true});

let vite: ViteDevServer;
let draw: (code: string, isIncomplete: boolean) => Promise<void>;
let drawMarkdown: (text: string) => Promise<void>;
let drawCard: (html: string) => Promise<void>;
let unmount = () => {};
let act: typeof import('react').act;

// Set up as the file loads: node:test counts a top-level before() against the first test's timeout.
{
  const {createServer} = await import('vite');
  vite = await createServer({configFile: false, root: path.join(import.meta.dirname, '../../..'), appType: 'custom', logLevel: 'error', server: {middlewareMode: true, hmr: false, ws: false}, optimizeDeps: {noDiscovery: true, include: []}});
  const {VisualBlock, VisualCard} = (await vite.ssrLoadModule('/src/chat/visual/VisualBlock.tsx')) as typeof import('./VisualBlock.tsx');
  const {default: MarkdownRenderer} = (await vite.ssrLoadModule('/src/chat/view/MarkdownRenderer.tsx')) as typeof import('../view/MarkdownRenderer.tsx');
  const react = await import('react');
  const {createRoot} = await import('react-dom/client');
  act = react.act;
  const root = createRoot(browser.document.body.appendChild(browser.document.createElement('div')) as unknown as HTMLElement);
  unmount = () => act(() => root.unmount());
  draw = async (code, isIncomplete) => act(async () => root.render(react.createElement(VisualBlock, {code, isIncomplete})));
  drawCard = async html => act(async () => root.render(react.createElement(VisualCard, {html})));
  drawMarkdown = async text => act(async () => root.render(react.createElement(MarkdownRenderer, {text, isStreaming: false})));
}
after(() => (unmount(), vite.close()));

const wait = (ms: number) => act(async () => void (await new Promise(resolve => setTimeout(resolve, ms))));
const text = (selector: string) => browser.document.querySelector(selector)?.textContent ?? null;

test('“Building visual” while the fence is open; a finished document is drawn at once in the sandboxed frame page', async () => {
  await draw('<html><head><title>Fares', true);
  assert.equal(text('.chat-visual-placeholder'), 'Building visual');
  await draw('<html><head><title>Fares by month</title></head><body>chart</body></html>', false);
  await wait(10);
  const frame = browser.document.querySelector('iframe');
  assert.deepEqual([frame?.getAttribute('src'), frame?.getAttribute('sandbox'), frame?.getAttribute('title'), browser.document.querySelector('[aria-label="Expand visual"]') !== null], ['/aux-visual-frame.html', 'allow-scripts allow-forms', 'Fares by month', true]);
});

test('a document that never closes is drawn once it has not changed for 1.5 s', async () => {
  await draw('<p>cut short', false);
  await wait(1_000);
  assert.equal(text('.chat-visual-placeholder'), 'Building visual');
  await wait(700);
  assert.equal(browser.document.querySelector('iframe')?.getAttribute('title'), 'Visual');
});

test('a ```visual fence in the assistant’s Markdown is drawn as a visual; any other fence stays code', async () => {
  await drawMarkdown('Here it is:\n\n```visual\n<html><head><title>Trains</title></head><body>x</body></html>\n```\n\n```js\nlet a = 1;\n```');
  await wait(50);
  assert.deepEqual([browser.document.querySelector('iframe')?.getAttribute('title'), browser.document.body.textContent?.includes('let a = 1;')], ['Trains', true]);
});

test('a new document for a loaded frame is posted to it at once, without reloading the frame page', async () => {
  await drawCard('<html><head><title>Plan</title></head><body>one</body></html>');
  await wait(10);
  const frame = browser.document.querySelector('iframe')!;
  const posted: unknown[] = [];
  Object.defineProperty(frame, 'contentWindow', {value: {postMessage: (message: unknown) => posted.push(message)}, configurable: true});
  await act(async () => void frame.dispatchEvent(new browser.Event('load')));
  await drawCard('<html><head><title>Plan</title></head><body>two</body></html>');
  await wait(10);
  const documents = posted.flatMap(message => (message as {type?: string; html?: string}).type === DOCUMENT_MESSAGE ? [(message as {html: string}).html] : []);
  assert.equal(browser.document.querySelector('iframe'), frame);
  assert.deepEqual(documents.map(html => html.includes('>two<')), [false, true]);
});
