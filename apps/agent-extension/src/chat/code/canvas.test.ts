// The Canvas: its offline preview documents (canvas.ts) and its panel in a document (CanvasPanel.tsx).
import assert from 'node:assert/strict';
import path from 'node:path';
import {after, test} from 'node:test';
import {Window} from 'happy-dom';
import type {ViteDevServer} from 'vite';
import {DaemonError} from '../../platform/daemon.ts';
import {THEME_STYLE_ID} from '../visual/visual.ts';
import {buildCanvasDocument, CanvasCompileError, compileReact, markdownHtml, tailwindCss, type CanvasView} from './canvas.ts';

const THEME = {'--foreground': 'black', '--border': '#ddd'};

/** Runs a built document's scripts in a happy-dom page: what it draws, and the errors it reports to its parent. */
async function run(html: string) {
  const page = new Window({url: 'https://canvas.invalid/'});
  page.document.body.innerHTML = /<body>([\s\S]*?)<script>/.exec(html)?.[1] ?? '';
  const reported: string[] = [];
  const parent = {postMessage: (message: {type?: string; message?: string}) => void (message.type === 'aux-canvas-error' && reported.push(message.message!))};
  const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(match => match[1]!).filter(script => !script.includes('ui/notifications'));
  for (const script of scripts) new Function('window', 'document', 'parent', 'addEventListener', script)(page, page.document, parent, page.addEventListener.bind(page));
  await new Promise(resolve => setTimeout(resolve, 5));
  return {page, reported};
}

test('an HTML canvas is the visual frame’s document with the error reporter running before anything it runs', () => {
  const html = buildCanvasDocument('html', '<!doctype html><html><head><script>boom()</script></head><body><p>Hi</p></body></html>', THEME, 'dark');
  const reporter = html.indexOf('aux-canvas-error'), theme = html.indexOf(`<style id="${THEME_STYLE_ID}">`), own = html.indexOf('boom()');
  assert.ok(reporter > 0 && reporter < theme && theme < own, 'reporter, then theme, then the document’s own script');
  assert.match(html, /color-scheme:dark;--foreground:black;/);
  assert.match(html, /<p>Hi<\/p>/);
});

test('an SVG canvas is centred and scales to the pane', () => {
  const html = buildCanvasDocument('svg', '<?xml version="1.0"?>\n<svg viewBox="0 0 10 10"><circle r="4"/></svg>', THEME, 'light');
  assert.doesNotMatch(html, /<\?xml/);
  assert.match(html, /<body><svg viewBox="0 0 10 10"><circle r="4"\/><\/svg><\/body>/);
  assert.match(html, /place-items: center/);
  assert.match(html, /body > svg \{[^}]*max-width: 100%/);
});

test('Markdown becomes HTML with raw HTML as text: headings, emphasis, code, links, lists, tasks, quotes, tables, fences and rules', () => {
  const html = markdownHtml([
    '# Plan <b>now</b>', '', 'Some **bold**, *italic*, ~~gone~~ and `a <tag>`.', '', '- one', '- [x] done', '  - nested', '', '1. first', '2. second', '',
    '> quoted', '', '| a | b |', '|---|:-:|', '| 1 | 2 |', '', '```js', 'if (a < b) {}', '```', '', '---', '', '[safe](https://a.example) [unsafe](javascript:alert)', '<script>alert(1)</script>',
  ].join('\n'));
  assert.match(html, /<h1>Plan &lt;b&gt;now&lt;\/b&gt;<\/h1>/);
  assert.match(html, /<strong>bold<\/strong>, <em>italic<\/em>, <del>gone<\/del> and <code>a &lt;tag&gt;<\/code>/);
  assert.match(html, /<ul><li>one<\/li><li class="task"><input type="checkbox" disabled checked>done\n<ul><li>nested<\/li><\/ul><\/li><\/ul>/);
  assert.match(html, /<ol><li>first<\/li><li>second<\/li><\/ol>/);
  assert.match(html, /<blockquote><p>quoted<\/p><\/blockquote>/);
  assert.match(html, /<th style="text-align:center">b<\/th>/);
  assert.match(html, /<pre><code class="language-js">if \(a &lt; b\) \{\}<\/code><\/pre>/);
  assert.match(html, /<hr>/);
  assert.match(html, /<a href="https:\/\/a.example">safe<\/a> <a href="#">unsafe<\/a>/);
  assert.doesNotMatch(html, /<script>/);
  assert.match(buildCanvasDocument('markdown', '# Hi', THEME, 'light'), /<body><h1>Hi<\/h1><\/body>/);
});

const COUNTER = `import React, {useState, useEffect, useMemo, useRef, createContext, useContext, type ReactNode} from 'react';
import {Check, Plus as Add} from 'lucide-react';
import {motion} from 'framer-motion';
import './styles.css';

interface Item { id: number; label: string; done?: boolean }
type Filter = 'all' | 'done';
const Theme = createContext<string>('plain');

function Row({item, onToggle}: {item: Item; onToggle: (id: number) => void}): JSX.Element {
  const theme = useContext(Theme);
  return <li data-theme={theme} className={item.done ? 'line-through text-gray-400' : 'text-gray-900'} onClick={() => onToggle(item.id)}>
    {item.done && <Check size={14} />} {item.label}
  </li>;
}

export default function App() {
  const [items, setItems] = useState<Item[]>([{id: 1, label: 'Write'}, {id: 2, label: 'Ship', done: true}]);
  const [filter] = useState<Filter>('all');
  const renders = useRef(0);
  const shown = useMemo(() => items.filter(item => filter === 'all' || item.done!), [items, filter]);
  useEffect(() => { renders.current++; }, [items]);
  const toggle = (id: number) => setItems(all => all.map(x => x.id === id ? {...x, done: !x.done} as Item : x));
  return (
    <Theme.Provider value="fancy">
      <motion.div animate={{opacity: 1}} className="flex gap-2 p-4 md:grid-cols-3 hover:bg-blue-500/50">
        <button type="button" aria-label="Add" style={{marginTop: 4, opacity: 0.5}}><Add /></button>
        {/* the list */}
        <ul>{shown.map(item => <Row key={item.id} item={item} onToggle={toggle} />)}</ul>
        <>
          <p>Done: {items.filter(i => i.done).length} &amp; counting</p>
        </>
      </motion.div>
    </Theme.Provider>
  );
}`;

test('a React canvas compiles TSX offline and runs with hooks, context, events, lucide and stand-in modules', async () => {
  const code = compileReact(COUNTER);
  assert.doesNotMatch(code, /interface|type Filter|: Item|<Item\[\]>|as Item|import /);
  const {page, reported} = await run(buildCanvasDocument('react', COUNTER, THEME, 'light'));
  assert.deepEqual(reported, []);
  const root = page.document.getElementById('root')!;
  assert.equal(root.querySelector('div')!.getAttribute('class'), 'flex gap-2 p-4 md:grid-cols-3 hover:bg-blue-500/50');
  assert.equal(root.querySelector('div')!.hasAttribute('animate'), false, 'motion props are dropped');
  assert.equal((root.querySelector('button') as unknown as HTMLElement).style.marginTop, '4px');
  assert.equal(root.querySelector('button svg path')!.getAttribute('d'), 'M5 12h14M12 5v14');
  assert.deepEqual([...root.querySelectorAll('li')].map(li => [li.textContent, li.getAttribute('data-theme')]), [[' Write', 'fancy'], [' Ship', 'fancy']]);
  assert.equal(root.querySelector('p')!.textContent, 'Done: 1 & counting');
  (root.querySelector('li') as unknown as HTMLElement).click();
  await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal(root.querySelector('p')!.textContent, 'Done: 2 & counting');
  assert.equal(root.querySelector('li')!.getAttribute('class'), 'line-through text-gray-400');
  assert.equal(root.querySelectorAll('li svg').length, 2);
});

test('Tailwind classes the source names become real rules, shorthands before sides and variants after', () => {
  const css = tailwindCss('<div className="px-2 p-4 -mt-2 hover:bg-blue-500/50 dark:text-white md:grid-cols-3 bg-[#123456] w-1/2 rounded-lg shadow-md space-y-2 not-a-class">');
  assert.ok(css.indexOf('.p-4{padding:1rem}') < css.indexOf('.px-2{padding-left:0.5rem;padding-right:0.5rem}'));
  assert.match(css, /\.-mt-2\{margin-top:calc\(0\.5rem \* -1\)\}/);
  assert.match(css, /\.hover\\:bg-blue-500\\\/50:hover\{background-color:color-mix\(in oklab, oklch\([^)]+\) 50%, transparent\)\}/);
  assert.match(css, /@media \(prefers-color-scheme: dark\)\{\.dark\\:text-white\{color:#fff\}\}/);
  assert.match(css, /@media \(min-width: 768px\)\{\.md\\:grid-cols-3\{grid-template-columns:repeat\(3, minmax\(0, 1fr\)\)\}\}/);
  assert.match(css, /\.bg-\\\[\\#123456\\\]\{background-color:#123456\}/);
  assert.match(css, /\.w-1\\\/2\{width:50%\}/);
  assert.match(css, /\.space-y-2>:not\(:last-child\)\{margin-block-end:0\.5rem\}/);
  assert.match(css, /\.shadow-md\{--tw-shadow:/);
  assert.doesNotMatch(css, /not-a-class/);
});

test('a syntax error is reported to the panel with its line, not left as a blank frame; a runtime error is reported too', async () => {
  assert.throws(() => compileReact('export default function A() {\n  return <div><span></div>;\n}'), (error: unknown) => error instanceof CanvasCompileError && error.line === 2 && /Expected <\/span> but found <\/div>/.test(error.message));
  const broken = await run(buildCanvasDocument('react', 'export default function A() {\n  return <div><span></div>;\n}', THEME, 'light'));
  assert.equal(broken.reported.length, 1);
  assert.match(broken.reported[0]!, /^SyntaxError: Expected <\/span> but found <\/div> \(line 2\)/);
  const thrown = await run(buildCanvasDocument('react', 'export default function A() { return <p>{missing.value}</p>; }', THEME, 'light'));
  assert.match(thrown.reported[0] ?? '', /ReferenceError: missing is not defined/);
  const nothing = await run(buildCanvasDocument('react', 'const x: number = 1;', THEME, 'light'));
  assert.match(nothing.reported[0] ?? '', /export a default component/);
});

// ---- The panel in a document

const browser = new Window({url: 'http://localhost/'});
for (const name of ['window', 'document', 'navigator', 'HTMLElement', 'Element', 'Node', 'MutationObserver', 'ResizeObserver', 'getComputedStyle', 'matchMedia', 'requestAnimationFrame', 'cancelAnimationFrame', 'localStorage', 'customElements', 'CSSStyleSheet', 'ShadowRoot', 'SVGElement', 'Text', 'DOMParser'] as const)
  Object.defineProperty(globalThis, name, {value: name === 'window' ? browser : browser[name as 'document'], configurable: true, writable: true});
Object.assign(globalThis, {IS_REACT_ACT_ENVIRONMENT: true});
// happy-dom lays nothing out: the Canvas is as wide as a split needs.
Object.defineProperty(browser.HTMLElement.prototype, 'clientWidth', {configurable: true, get(this: HTMLElement) { return this.classList.contains('code-canvas') ? 720 : 0; }});

let vite: ViteDevServer;
let act: typeof import('react').act;
let react: typeof import('react');
let CanvasPanel: typeof import('./CanvasPanel.tsx').default;
let root: import('react-dom/client').Root | undefined;
{
  const {createServer} = await import('vite');
  vite = await createServer({configFile: false, root: path.join(import.meta.dirname, '../../..'), appType: 'custom', logLevel: 'error', server: {middlewareMode: true, hmr: false, ws: false}, optimizeDeps: {noDiscovery: true, include: []}});
  CanvasPanel = ((await vite.ssrLoadModule('/src/chat/code/CanvasPanel.tsx')) as typeof import('./CanvasPanel.tsx')).default;
  react = await import('react');
  act = react.act;
}
after(() => (root && act(() => root!.unmount()), vite.close()));

const settled = () => act(async () => void (await new Promise(resolve => setTimeout(resolve, 5))));
const until = async (done: () => boolean, what: string) => {
  for (const end = Date.now() + 5_000; !done() && Date.now() < end; ) await settled();
  assert.ok(done(), `${what} did not happen within 5 s`);
};
const all = <Kind extends Element = HTMLElement>(selector: string) => [...browser.document.querySelectorAll(selector)] as unknown as Kind[];
const button = (label: string) => all<HTMLButtonElement>('button').find(each => each.textContent?.trim() === label || each.getAttribute('aria-label') === label);
const click = async (label: string) => {
  const found = button(label);
  assert.ok(found, `no button ${label}`);
  await act(async () => found.click());
  await settled();
};
const type = async (field: HTMLTextAreaElement | HTMLInputElement, text: string) => {
  const prototype = field.tagName === 'TEXTAREA' ? browser.HTMLTextAreaElement.prototype : browser.HTMLInputElement.prototype;
  await act(async () => {
    Object.getOwnPropertyDescriptor(prototype, 'value')!.set!.call(field, text);
    field.dispatchEvent(new browser.Event('input', {bubbles: true}) as unknown as Event);
  });
};
const chip = () => all('.code-canvas__chip')[0]?.textContent;

type Stored = {content: string; summary?: string; author: 'agent' | 'user'; createdAt: number};
/** A daemon with two artifacts, the first at two versions; it answers the canvas procedures as the locked contract says. */
function canvasDaemon(missing = false) {
  const calls: [string, Record<string, unknown>][] = [];
  const meta: Record<string, {title: string; kind: CanvasView['kind']}> = {a1: {title: 'Chart', kind: 'html'}, a2: {title: 'Notes', kind: 'markdown'}};
  const versions: Record<string, Stored[]> = {
    a1: [{content: '<p>one</p>', author: 'agent', createdAt: 1, summary: 'First draft'}, {content: '<p>two</p>', author: 'agent', createdAt: 2}],
    a2: [{content: '# Notes', author: 'agent', createdAt: 3}],
  };
  const viewOf = (id: string, version?: number): CanvasView => {
    const list = versions[id]!, at = version ?? list.length, stored = list[at - 1]!;
    return {id, sessionId: 's1', ...meta[id]!, currentVersion: list.length, version: at, versionCount: list.length, content: stored.content, author: stored.author, createdAt: 1, updatedAt: stored.createdAt, ...(stored.summary ? {summary: stored.summary} : {})};
  };
  const answer = async (procedure: string, input: Record<string, unknown> = {}) => {
    calls.push([procedure, input]);
    if (missing) throw new DaemonError('No such procedure', 404, 'NOT_FOUND');
    const id = input.artifactId as string;
    switch (procedure) {
      case 'canvas.list':
        return {artifacts: Object.keys(versions).map(each => ({id: each, ...meta[each]!, currentVersion: versions[each]!.length, versionCount: versions[each]!.length, sizeBytes: 10, createdAt: 1, updatedAt: 2}))};
      case 'canvas.get':
        return viewOf(id, input.version as number | undefined);
      case 'canvas.versions':
        return {artifactId: id, ...meta[id]!, currentVersion: versions[id]!.length, versions: versions[id]!.map((each, index) => ({version: index + 1, author: each.author, createdAt: each.createdAt, sizeBytes: each.content.length, ...(each.summary ? {summary: each.summary} : {})}))};
      case 'canvas.diff':
        return {artifactId: id, fromVersion: input.fromVersion, toVersion: input.toVersion ?? versions[id]!.length, diff: '@@ -1 +1 @@\n-<p>one</p>\n+<p>two</p>\n', linesAdded: 1, linesDeleted: 1};
      case 'canvas.update':
        versions[id]!.push({content: input.content as string, author: 'user', createdAt: Date.now(), ...(input.summary ? {summary: input.summary as string} : {})});
        return viewOf(id);
      case 'canvas.revert':
        versions[id]!.push({...versions[id]![(input.version as number) - 1]!, author: 'user'});
        return viewOf(id);
    }
    return undefined;
  };
  return {calls, versions, daemon: {query: answer, mutate: answer}};
}

async function mount(missing = false) {
  const made = canvasDaemon(missing);
  const listeners: ((event: {name: string; data: Record<string, unknown>}) => void)[] = [];
  const toasts: unknown[] = [], drafts: string[] = [];
  const env = {accountId: '4', daemon: made.daemon, subscribe: (_patterns: readonly string[], listener: (typeof listeners)[number]) => (listeners.push(listener), () => {}),
    copy: async () => {}, toaster: {show: (toast: unknown) => void toasts.push(toast)}, open() {}} as never;
  const chat = {addDraft: (text: string) => (drafts.push(text), {})};
  if (root) act(() => root!.unmount());
  browser.document.body.innerHTML = '';
  const {createRoot} = await import('react-dom/client');
  root = createRoot(browser.document.body.appendChild(browser.document.createElement('div')) as unknown as HTMLElement);
  await act(async () => root!.render(react.createElement(CanvasPanel, {env, chat, chatId: 's1', isVisible: true})));
  await settled();
  const emit = (data: Record<string, unknown>) => act(async () => listeners.forEach(listener => listener({name: 'session:canvas-updated', data: {accountId: 4, sessionId: 's1', updatedAt: Date.now(), ...data}})));
  return {...made, toasts, drafts, emit};
}

test('the Canvas mounts its first artifact in the sandboxed frame, switches artifacts, and offers Preview, Code and Split', async () => {
  const {calls} = await mount();
  await until(() => chip() === 'v2', 'the first artifact');
  const frame = all('.code-canvas__frame')[0]!;
  assert.deepEqual([frame.getAttribute('src'), frame.getAttribute('sandbox'), frame.getAttribute('title')], ['/aux-visual-frame.html', 'allow-scripts allow-forms', 'Chart']);
  const select = all<HTMLSelectElement>('.code-canvas__switcher select')[0]!;
  assert.deepEqual([...select.options].map(option => option.textContent), ['Chart', 'Notes']);
  await click('Code');
  assert.equal(all<HTMLTextAreaElement>('.code-canvas__source')[0]!.value, '<p>two</p>');
  assert.equal(all('.code-canvas__preview')[0]!.hidden, true);
  assert.equal(all('.code-canvas__frame')[0], frame, 'the frame stays mounted behind the source');
  await click('Split');
  assert.deepEqual([all('.code-canvas__body')[0]!.dataset.layout, all('.code-canvas__preview')[0]!.hidden, all('.code-canvas__source').length], ['split', false, 1]);
  await act(async () => {
    select.value = 'string:a2';
    select.dispatchEvent(new browser.Event('change', {bubbles: true}) as unknown as Event);
  });
  await until(() => all<HTMLTextAreaElement>('.code-canvas__source')[0]?.value === '# Notes', 'the second artifact');
  assert.ok(calls.some(([procedure, input]) => procedure === 'canvas.get' && input.artifactId === 'a2'));
});

test('editing saves a new version; history opens an older one, whose diff and revert are one press each', async () => {
  const {calls} = await mount();
  await until(() => chip() === 'v2', 'the first artifact');
  await click('Code');
  const source = all<HTMLTextAreaElement>('.code-canvas__source')[0]!;
  await type(source, '<p>three</p>');
  assert.ok(all('.code-canvas__dirty').length, 'the edit is marked unsaved');
  await type(all<HTMLInputElement>('.code-canvas__note')[0]!, 'Shorter');
  await click('Save new version');
  await until(() => chip() === 'v3', 'the saved version');
  assert.deepEqual(calls.find(([procedure]) => procedure === 'canvas.update')![1], {accountId: 4, sessionId: 's1', artifactId: 'a1', content: '<p>three</p>', summary: 'Shorter'});
  assert.equal(all('.code-canvas__dirty').length, 0);

  await act(async () => all('.code-canvas-history').forEach(menu => menu.dispatchEvent(Object.assign(new browser.Event('beforetoggle'), {newState: 'open'}) as unknown as Event)));
  await until(() => all('.code-canvas-history__row').length === 3, 'the version list');
  assert.deepEqual(all('.code-canvas-history__row').map(row => row.querySelector('.code-canvas-history__version')!.textContent), ['v3', 'v2', 'v1']);
  assert.match(all('.code-canvas-history__row')[0]!.textContent!, /You/);
  assert.match(all('.code-canvas-history__row')[2]!.textContent!, /Agent.*First draft/);
  await click('Compare with previous');
  await until(() => all('.code-canvas__diff').length === 1, 'the comparison');
  assert.deepEqual(calls.findLast(([procedure]) => procedure === 'canvas.diff')![1], {accountId: 4, sessionId: 's1', artifactId: 'a1', fromVersion: 2, toVersion: 3});
  assert.deepEqual([all('.code-canvas__diff .code-added')[0]?.textContent, all('.code-canvas__diff .code-removed')[0]?.textContent], ['+1', '−1']);
  await click('Close changes');

  await act(async () => all<HTMLButtonElement>('.code-canvas-history__row')[2]!.click());
  await until(() => chip() === 'v1', 'the older version');
  assert.match(all('.code-canvas__notice')[0]!.textContent!, /Viewing v1 of v3/);
  await click('View diff');
  await until(() => all('.code-canvas__diff').length === 1, 'the diff to the latest');
  assert.deepEqual(calls.findLast(([procedure]) => procedure === 'canvas.diff')![1], {accountId: 4, sessionId: 's1', artifactId: 'a1', fromVersion: 1, toVersion: 3});
  await click('Revert to v1');
  await until(() => chip() === 'v4', 'the reverted version');
  assert.deepEqual(calls.find(([procedure]) => procedure === 'canvas.revert')![1], {accountId: 4, sessionId: 's1', artifactId: 'a1', version: 1});
  assert.equal(all<HTMLTextAreaElement>('.code-canvas__source')[0]!.value, '<p>one</p>');
  assert.equal(all('.code-canvas__notice').length, 0);
});

test('the agent’s updates refresh the Canvas live, and an unsaved edit stays with a notice to load the latest', async () => {
  const {versions, emit} = await mount();
  await until(() => chip() === 'v2', 'the first artifact');
  versions.a1!.push({content: '<p>agent three</p>', author: 'agent', createdAt: 9});
  await emit({artifactId: 'a1', title: 'Chart', kind: 'html', version: 3, action: 'updated'});
  await until(() => chip() === 'v3', 'the live update');
  await emit({artifactId: 'a1', title: 'Chart', kind: 'html', version: 3, action: 'updated', sessionId: 'elsewhere'});
  await click('Code');
  const source = all<HTMLTextAreaElement>('.code-canvas__source')[0]!;
  await type(source, '<p>mine</p>');
  versions.a1!.push({content: '<p>agent four</p>', author: 'agent', createdAt: 10});
  await emit({artifactId: 'a1', title: 'Chart', kind: 'html', version: 4, action: 'updated'});
  await until(() => all('.code-canvas__notice').some(notice => notice.textContent?.includes('Updated to v4')), 'the newer-version notice');
  assert.equal(all<HTMLTextAreaElement>('.code-canvas__source')[0]!.value, '<p>mine</p>', 'the edit is kept');
  assert.equal(chip(), 'v3');
  await click('Load latest');
  await until(() => all<HTMLTextAreaElement>('.code-canvas__source')[0]?.value === '<p>agent four</p>', 'the latest version');
  assert.equal(chip(), 'v4');
});

test('a preview error shows a calm strip whose Ask agent to fix drafts it into the chat', async () => {
  const {drafts} = await mount();
  await until(() => all('.code-canvas__frame').length === 1, 'the preview');
  const frame = all<HTMLIFrameElement>('.code-canvas__frame')[0]!;
  await act(async () => void browser.dispatchEvent(new browser.MessageEvent('message', {data: {type: 'aux-canvas-error', message: 'ReferenceError: chart is not defined'}, source: frame.contentWindow as never}) ));
  await until(() => all('.code-canvas__notice[data-tone="error"]').length === 1, 'the error strip');
  assert.match(all('.code-canvas__error')[0]!.textContent!, /ReferenceError: chart is not defined/);
  await click('Ask agent to fix');
  assert.equal(drafts.length, 1);
  assert.match(drafts[0]!, /“Chart” \(v2\).*\n\nReferenceError: chart is not defined/s);
  await click('Show code');
  assert.equal(all('.code-canvas__source').length, 1);
});

test('a daemon without canvas.* is the quiet empty state: no error, no toast, nothing to make', async () => {
  const errors: unknown[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => void errors.push(args);
  try {
    const {calls, toasts} = await mount(true);
    await until(() => all('.code-canvas .code-empty').length === 1, 'the empty state');
    assert.match(all('.code-canvas .code-empty')[0]!.textContent!, /No canvas yet/);
    assert.equal(button('New canvas'), undefined);
    assert.deepEqual([toasts, errors, all('[role="alert"]').length], [[], [], 0]);
    assert.deepEqual(calls.map(([procedure]) => procedure), ['canvas.list']);
  } finally {
    console.error = original;
  }
});
