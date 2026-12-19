import assert from 'node:assert/strict';
import {readdirSync, readFileSync} from 'node:fs';
import path from 'node:path';
import {after, test} from 'node:test';
import {Window} from 'happy-dom';
import type {Plugin, ViteDevServer} from 'vite';
import type {Message} from '../messages.ts';

const browser = new Window({url: 'http://localhost/'});
browser.document.write('<!doctype html><html><body></body></html>');
for (const name of ['window', 'document', 'navigator', 'HTMLElement', 'Element', 'Node', 'MutationObserver', 'getComputedStyle', 'matchMedia', 'requestAnimationFrame', 'cancelAnimationFrame'] as const)
  Object.defineProperty(globalThis, name, {value: name === 'window' ? browser : browser[name as 'document'], configurable: true, writable: true});
Object.assign(globalThis, {IS_REACT_ACT_ENVIRONMENT: true, ResizeObserver: class {observe() {} disconnect() {}}});

/** Every Streamdown island drawn, counted where the renderer imports it. */
const COUNTED = '\0counted-streamdown';
const counting: Plugin = {
  name: 'count-streamdown',
  enforce: 'pre',
  resolveId: (id, importer) => (id === 'streamdown' && importer !== COUNTED ? COUNTED : undefined),
  load: id => id === COUNTED ? `import {createElement} from 'react';
import {Streamdown as Drawn} from 'streamdown';
export * from 'streamdown';
export function Streamdown(props) { globalThis.streamdownDrawn = (globalThis.streamdownDrawn ?? 0) + 1; return createElement(Drawn, props); }` : undefined,
};
const drawnCount = () => (globalThis as {streamdownDrawn?: number}).streamdownDrawn ?? 0;

const APP = path.join(import.meta.dirname, '../../..');
let vite: ViteDevServer;
let draw: (text: string, isStreaming: boolean) => void;
let fresh: () => void;
let replies: string[];
{
  const {createServer} = await import('vite');
  vite = await createServer({configFile: false, root: APP, appType: 'custom', logLevel: 'error', plugins: [counting], server: {middlewareMode: true, hmr: false, ws: false},
    optimizeDeps: {noDiscovery: true, include: []}});
  const {default: Renderer} = (await vite.ssrLoadModule('/src/chat/view/MarkdownRenderer.tsx')) as typeof import('./MarkdownRenderer.tsx');
  const {act, createElement} = await import('react');
  const {createRoot} = await import('react-dom/client');
  let root: ReturnType<typeof createRoot> | undefined;
  fresh = () => {
    if (root) act(() => root!.unmount());
    browser.document.body.innerHTML = '';
    root = createRoot(browser.document.body.appendChild(browser.document.createElement('div')) as unknown as HTMLElement);
  };
  draw = (text, isStreaming) => act(() => root!.render(createElement(Renderer, {text, isStreaming})));

  const fixtures = path.join(APP, '../../apps/agent-extension/fixtures/chat');
  const recorded = readdirSync(fixtures).filter(name => name.endsWith('.json')).map(name => (JSON.parse(readFileSync(path.join(fixtures, name), 'utf8')) as {messages: Message[]}).messages);
  const standIns = (await vite.ssrLoadModule('/src/chat/preview/stand-ins.ts')) as typeof import('../preview/stand-ins.ts');
  const {STATES} = (await vite.ssrLoadModule('/src/chat/preview/states.ts')) as typeof import('../preview/states.ts');
  const chats: Message[][] = [...recorded, standIns.CITED, standIns.RESEARCH, standIns.EVERY_ROW, standIns.PICTURES, standIns.LONG.slice(0, 6),
    ...STATES.map(state => (state.replies?.['sessions.messages'] ?? []) as Message[])];
  replies = [...new Set(chats.flat().flatMap(message => message.role === 'assistant' ? message.content.flatMap(block => block.type === 'text' && block.text.trim() ? [block.text] : []) : []))];
}
after(() => vite.close());

/** The drawn document, comparable: attributes in one order (an attribute added late is serialised last) and React's ids as one. */
function documentNow(): string {
  for (const element of browser.document.body.querySelectorAll('*')) {
    const attributes = [...element.attributes].map(({name, value}) => [name, value] as const).sort(([a], [b]) => a.localeCompare(b));
    for (const [name] of attributes) element.removeAttribute(name);
    for (const [name, value] of attributes) element.setAttribute(name, value ?? '');
  }
  return browser.document.body.innerHTML.replace(/_r_[0-9a-z]+_/gi, 'id');
}

/** `text` streamed in pieces of `size`, then finished; how many islands each delta drew. */
function stream(text: string, size: number): number[] {
  const drawn: number[] = [];
  for (let end = size; end < text.length; end += size) {
    const before = drawnCount();
    draw(text.slice(0, end), true);
    drawn.push(drawnCount() - before);
  }
  draw(text, false);
  return drawn;
}

test('a streamed delta re-renders the last block alone, however long the reply', () => {
  const sections = Array.from({length: 12}, (_, at) => [
    `## Part ${at}`,
    `Plain words for part ${at}, with **bold** and *emphasis* running past the end of one line of the panel.`,
    `See [the notes ${at}](https://example.com/${at}) and \`src/chat/view/Markdown.tsx\` for the details${at === 3 ? '[^1]' : ''}.`,
    `\`\`\`ts\nconst part${at} = ${at};\nconsole.log(part${at});\n\`\`\``,
    `- one ${at}\n- two, with a [link](https://example.com)\n- three`,
    `| Part | Cost |\n|---|---|\n| ${at} | ${at * 4} |`,
  ].join('\n\n'));
  fresh();
  const drawn = stream([...sections, '[^1]: A footnote, defined once.'].join('\n\n'), 24);
  // The tail, and the block it settles into once the next begins: never the blocks above them.
  assert.ok(Math.max(...drawn) <= 2, `a delta drew ${Math.max(...drawn)} islands`);
  assert.ok(drawn.reduce((sum, count) => sum + count, 0) <= drawn.length * 1.1, `${drawn.reduce((sum, count) => sum + count, 0)} islands over ${drawn.length} deltas`);
});

test('a streamed reply ends as the same document as the reply drawn whole', () => {
  assert.ok(replies.length >= 20, `only ${replies.length} replies in the preview`);
  for (const reply of replies) for (const size of [3, 29]) {
    fresh();
    stream(reply, size);
    const streamed = documentNow();
    fresh();
    draw(reply, false);
    assert.equal(streamed, documentNow(), `streamed in pieces of ${size}: ${reply.slice(0, 80)}`);
  }
});

test('a late first worker frame cannot erase the long reply already drawn during startup or a rewrite', async t => {
  const {act} = await import('react');
  const {PatchmarkStream} = await import('./patchmark-stream.ts');
  const client = await vite.ssrLoadModule('/src/chat/view/markdown-worker-client.ts') as typeof import('./markdown-worker-client.ts');
  const original = globalThis.Worker;
  const requests: {id: number; kind: string; text: string; isStreaming: boolean}[] = [];
  class HeldWorker extends EventTarget {
    postMessage(request: typeof requests[number]) { if (request.kind === 'project') requests.push(request); }
    terminate() {}
  }
  const worker = new HeldWorker();
  globalThis.Worker = class { constructor() { return worker; } } as unknown as typeof Worker;
  t.after(() => { fresh(); client.terminateMarkdownWorker(); globalThis.Worker = original; });
  const stream = new PatchmarkStream();
  const complete = async (index: number) => act(async () => {
    const {id, text, isStreaming} = requests[index]!;
    const projection = stream.project(text, isStreaming);
    worker.dispatchEvent(new MessageEvent('message', {data: {id, kind: 'project', projection, htmlByBlockId: {}}}));
  });
  const base = 'Long reply. '.repeat(2200) + '\n\nTail';
  const tail = () => browser.document.body.textContent?.slice(-12);
  fresh();
  draw(base, true);
  draw(base + ' 1', true);
  draw(base + ' 12', true);
  assert.match(tail()!, /Tail 12$/);
  await complete(0);
  assert.match(tail()!, /Tail 12$/);
  draw(base + ' 123', true);
  await complete(1);
  assert.match(tail()!, /Tail 12$/);
  await complete(2);
  assert.match(tail()!, /Tail 123$/);
  const changed = base.replace('Long reply.', 'A rewrite.');
  draw(changed, true);
  draw(changed + ' new', true);
  await complete(3);
  assert.match(tail()!, /Tail new$/);
  draw(changed + ' final', false);
  await complete(4);
  assert.match(tail()!, /Tail final$/);
  await complete(5);
  assert.match(tail()!, /Tail final$/);
});
