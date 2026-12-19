import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {test} from 'node:test';
import {Window} from 'happy-dom';
import {chatPath, contextChanged, heightOf, isFinished, linkToOpen, pictureReferences, prepared, reportedHeight, rootRule, themeVariables, titleOf, visualHelper, withPictures} from './visual.ts';

test('a document is finished when it ends in </html>; its title is its <title>, else the fallback', () => {
  assert.deepEqual([isFinished('<html><body>x</body></html>\n'), isFinished('<html><body>x</body>'), isFinished('<HTML></HTML>')], [true, false, true]);
  assert.deepEqual([titleOf('<title>  Rail &amp; road\n times </title>', 'Visual'), titleOf('<p>none</p>', 'Visual')], ['Rail & road times', 'Visual']);
});

test('a reported height is a finite number above 0, clamped to 80 to 2,000 and rounded up', () => {
  assert.deepEqual([heightOf(412.2), heightOf(10), heightOf(9_000), heightOf(0), heightOf(-3), heightOf(Number.NaN), heightOf('300')], [413, 80, 2_000, undefined, undefined, undefined, undefined]);
});

test('the chat’s pictures: quoted paths and url(…) under tmp/, artifacts/, output/, an absolute path or a drive, with an image extension', () => {
  const html = `<img src="artifacts/chart.png"><img src='./tmp/a.JPG'><div style="background:url(output/bg.webp)"></div><img src="https://cdn.example/x.png"><img src="notes/a.png"><a href="/Users/me/plan.svg">p</a><img src="C:\\pics\\a.gif"><img src="artifacts/data.csv">`;
  assert.deepEqual(pictureReferences(html), ['artifacts/chart.png', './tmp/a.JPG', '/Users/me/plan.svg', 'C:\\pics\\a.gif', 'output/bg.webp']);
  assert.deepEqual([chatPath('./tmp/a.png', 'c1'), chatPath('artifacts/../../x.png', 'c1'), chatPath('/abs/a.png', 'c1')], ['tmp/a.png', undefined, undefined]);
  // An absolute path inside the chat's own folder (<account root>/sessions/<chat id>) is that chat file.
  assert.deepEqual([chatPath('/Users/me/Aux/u/0/sessions/c1/artifacts/chart.png', 'c1'), chatPath('C:\\Aux\\u\\0\\sessions\\c1\\out.png', 'c1'), chatPath('/Users/me/Aux/u/0/sessions/c2/a.png', 'c1')], ['artifacts/chart.png', 'out.png', undefined]);
  assert.deepEqual(pictureReferences('<script>img.src = `artifacts/late.png`;</script>'), ['artifacts/late.png']);
  assert.equal(withPictures('const a = `artifacts/late.png`;', new Map([['artifacts/late.png', 'data:image/png;base64,AA']])), 'const a = `data:image/png;base64,AA`;');
  assert.equal(withPictures(`<img src="artifacts/a.png"><i style="background:url(artifacts/a.png)">`, new Map([['artifacts/a.png', 'data:image/png;base64,AA']])), `<img src="data:image/png;base64,AA"><i style="background:url(data:image/png;base64,AA)">`);
});

test('the theme is the visualize skill’s names, made from Aux’s tokens: never an --aux- name, with the charts and fonts', () => {
  const tokens: Record<string, string> = {'--aux-page': 'rgb(25, 25, 27)', '--aux-text': 'rgb(250, 250, 250)', '--aux-brand': 'rgb(1, 2, 3)', '--aux-radius-base': '10px'};
  const dark = themeVariables(token => tokens[token] ?? '', 'dark');
  assert.deepEqual([dark['--background'], dark['--foreground'], dark['--chart-1'], dark['--chart-2'], dark['--chart-6'], dark['--radius'], '--muted' in dark], ['rgb(25, 25, 27)', 'rgb(250, 250, 250)', 'rgb(1, 2, 3)', '#2dd4bf', '#a3e635', '10px', false]);
  assert.equal(themeVariables(() => '', 'light')['--chart-2'], '#0d9488');
  assert.ok(Object.keys(dark).every(name => !name.startsWith('--aux-')));
  assert.equal(rootRule({'--brand': 'red;}</style><script>'}, 'dark'), ':root{color-scheme:dark;--brand:red/stylescript;}');
});

test('the theme and helper go at the start of <head>, skipping comments and raw text; else a head is made', () => {
  const at = (html: string) => prepared(html, {'--foreground': 'black'}, 'light');
  const withHead = at('<!doctype html><html><!-- <head> --><head><title>T</title></head><body></body></html>');
  assert.ok(withHead.indexOf('<style id="aux-visual-theme-v2">') > withHead.indexOf('<head><') && withHead.indexOf('<!-- <head> -->') < withHead.indexOf('<meta charset'));
  assert.match(at('<html><body>x</body></html>'), /^<html><head><meta charset="utf-8"><meta name="viewport"[^>]+><style id="aux-visual-theme-v2">:root\{color-scheme:light;--foreground:black;\}/);
  assert.match(at('<p>bare</p>'), /^<!doctype html><head>.*<\/head><p>bare<\/p>$/s);
  const declared = at('<html><head><meta charset="utf-8"><meta name="viewport" content="x"></head></html>');
  assert.deepEqual([declared.match(/charset/g)?.length, declared.match(/name="viewport"/g)?.length], [1, 1]);
  assert.match(at('<html><head><script>var s = "<head>";</script></head></html>'), /<html><head><meta charset/);
});

test('messages from the frame: a size report gives a clamped height; only an http(s) link may be opened', () => {
  const size = (height: unknown) => reportedHeight({jsonrpc: '2.0', method: 'ui/notifications/size-changed', params: {height}});
  assert.deepEqual([size(300.5), size(5_000), size('x'), reportedHeight({method: 'ui/notifications/size-changed', params: {height: 300}})], [301, 2_000, undefined, undefined]);
  const link = (url: unknown) => linkToOpen({jsonrpc: '2.0', method: 'ui/open-link', params: {url}});
  assert.deepEqual([link('https://a.example/x'), link('javascript:alert(1)'), link('chrome://settings'), link(7)], ['https://a.example/x', undefined, undefined, undefined]);
  assert.deepEqual(contextChanged({'--foreground': 'x'}, 'dark'), {jsonrpc: '2.0', method: 'ui/notifications/host-context-changed', params: {theme: 'dark', styles: {variables: {'--foreground': 'x'}}}});
});

/** Runs the helper in a document of its own, with a parent that collects what it posts. */
function inVisual(body: string) {
  const window = new Window({url: 'https://visual.invalid/'});
  window.document.write(`<html><head><style id="aux-visual-theme-v2">:root{color-scheme:light;--foreground:black;}body{margin:0}</style></head><body>${body}</body></html>`);
  // happy-dom lays nothing out: the document overflows its 100-high box at 240.
  Object.defineProperty(window.document.documentElement, 'scrollHeight', {value: 240});
  Object.defineProperty(window.document.documentElement, 'clientHeight', {value: 100});
  const posted: unknown[] = [];
  const parent = {postMessage: (message: unknown) => void posted.push(message)};
  class Sizes {
    observe() {}
  }
  new Function('parent', 'document', 'addEventListener', 'ResizeObserver', 'URL', `(${visualHelper.toString()})()`)(parent, window.document, window.addEventListener.bind(window), Sizes, URL);
  return {window, posted, parent};
}

test('the helper reports the height once per change, rewrites only the theme rule on a host message, and leaves a scripted click alone', () => {
  const {window, posted, parent} = inVisual('<a id="go" href="https://a.example/">go</a>');
  window.dispatchEvent(new window.Event('load'));
  window.dispatchEvent(new window.Event('load'));
  assert.deepEqual(posted, [{jsonrpc: '2.0', method: 'ui/notifications/size-changed', params: {height: 240}}]);
  const message = (data: unknown, source: unknown) => window.dispatchEvent(new window.MessageEvent('message', {data, source: source as never}));
  message({jsonrpc: '2.0', method: 'ui/notifications/host-context-changed', params: {theme: 'dark', styles: {variables: {'--foreground': 'white;}', '--Bad': 'x', 'not-a-name': 'y'}}}}, {});
  assert.equal(window.document.getElementById('aux-visual-theme-v2')!.textContent, ':root{color-scheme:light;--foreground:black;}body{margin:0}', 'a message from elsewhere is ignored');
  message({jsonrpc: '2.0', method: 'ui/notifications/host-context-changed', params: {theme: 'dark', styles: {variables: {'--foreground': 'white;}', '--Bad': 'x', 'not-a-name': 'y'}}}}, parent);
  assert.equal(window.document.getElementById('aux-visual-theme-v2')!.textContent, ':root{color-scheme:dark;--foreground:white;}body{margin:0}');
  (window.document.getElementById('go') as unknown as {click(): void}).click();
  assert.equal(posted.some(each => (each as {method: string}).method === 'ui/open-link'), false);
});

test('the frame page writes the one document its parent posts, and nothing from anywhere else', () => {
  const page = readFileSync(new URL('../../../public/aux-visual-frame.html', import.meta.url), 'utf8');
  const script = /<script>([\s\S]*?)<\/script>/.exec(page)![1]!;
  type Listener = (event: {source: unknown; data: unknown}) => void;
  const listeners: Listener[] = [];
  const written: string[] = [], policies: string[] = [];
  const parent = {};
  const meta = {httpEquiv: '', content: ''};
  const document = {open() {}, write: (html: string) => void written.push(html), close() {}, createElement: () => meta,
    head: {prepend: (element: typeof meta) => void policies.push(`${element.httpEquiv}: ${element.content}`)}};
  new Function('addEventListener', 'removeEventListener', 'parent', 'document', script)((_: string, listener: Listener) => listeners.push(listener), (_: string, listener: Listener) => listeners.splice(listeners.indexOf(listener), 1), parent, document);
  const send = (source: unknown, data: unknown) => [...listeners].forEach(listener => listener({source, data}));
  send({}, {type: 'aux-visual-document-v2', html: '<p>stranger</p>'});
  send(parent, {type: 'other', html: '<p>x</p>'});
  send(parent, {type: 'aux-visual-document-v2', html: '<p>one</p>'});
  send(parent, {type: 'aux-visual-document-v2', html: '<p>two</p>'});
  assert.deepEqual(written, ['<p>one</p>']);
  // The visual's closed policy goes on first: no source by address, so it reaches no host.
  assert.equal(policies.length, 1);
  assert.match(policies[0]!, /^Content-Security-Policy: default-src 'none'; /);
  assert.doesNotMatch(policies[0]!, /https?:|connect-src/);
});

test('the MCP App page allows exactly the origins the app declares, in its own policy and its child\'s', () => {
  const page = readFileSync(new URL('../../../public/aux-mcp-frame.html', import.meta.url), 'utf8');
  const script = /<script>([\s\S]*?)<\/script>/.exec(page)![1]!;
  const policyFor = new Function('addEventListener', `${script}; return policyFor;`)(() => {}) as (csp: unknown, outer: boolean) => string;
  const closed = policyFor(undefined, false);
  assert.match(closed, /connect-src 'none'/);
  assert.doesNotMatch(closed, /https:/);
  const csp = {connectDomains: ['https://api.example.com', 'http://plain.example.com', "https://x.test; script-src *"], resourceDomains: ['https://*.cdn.example.com']};
  const inner = policyFor(csp, false), outer = policyFor(csp, true);
  assert.match(inner, /connect-src https:\/\/api\.example\.com;/, 'only a plain https origin, nothing that could add a directive');
  assert.match(inner, /script-src 'unsafe-inline' https:\/\/\*\.cdn\.example\.com;/);
  assert.match(inner, /img-src data: blob: https:\/\/\*\.cdn\.example\.com;/);
  assert.match(inner, /frame-src 'none'$/);
  assert.equal(outer.replace("frame-src about:", ''), inner.replace("frame-src 'none'", ''), 'the outer document carries the same sources, which its child inherits');
});

test('optional trend cards keep each original observation and support keyboard inspection', () => {
  const list = '<article class="aux-card"><details><summary>Daily values</summary><ol class="aux-trend"><li><time>Mon</time><data value="9">$9</data></li><li><time>Tue</time><data value="11">$11</data></li></ol></details></article>';
  const {window} = inVisual(list + list.replace('value="11"', 'value="invalid"'));
  const document = window.document;
  const script = prepared(list, {}, 'dark').match(/<script>document.addEventListener\('DOMContentLoaded', ([\s\S]+?)\)<\/script>/)?.[1];
  assert.ok(script);
  new Function('document', '(' + script + ')()')(document);
  assert.equal(document.querySelectorAll('li').length, 4);
  assert.equal(document.querySelectorAll('[role="slider"]').length, 1, 'invalid data leaves an ordinary readable list');
  const chart = document.querySelector('[role="slider"]')!;
  assert.equal(chart.getAttribute('aria-valuetext'), 'Tue · $11');
  chart.dispatchEvent(new window.KeyboardEvent('keydown', {key: 'ArrowLeft'}));
  assert.equal(chart.getAttribute('aria-valuetext'), 'Mon · $9');
  assert.equal(chart.querySelector('polyline')?.getAttribute('points'), '0,92 100,8');
});
