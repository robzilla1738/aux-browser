import assert from 'node:assert/strict';
import {after, test} from 'node:test';
import {Window} from 'happy-dom';
import {installRegistry, type ContentChrome, type Feature} from './registry.ts';
import {rangesOf, readPage} from './since-visit-read.ts';
import {createSinceVisit, type SinceVisitState} from '../worker/since-visit.ts';
import {createSnapshots, type SnapshotEntry} from '../worker/since-visit-store.ts';

const browser = new Window({url: 'https://news.example/front', width: 1000, height: 800, settings: {disableIframePageLoading: true}});
const {document} = browser;
for (const name of ['window', 'document', 'location', 'Node', 'Element', 'HTMLElement', 'MutationObserver', 'getComputedStyle', 'requestAnimationFrame', 'cancelAnimationFrame', 'innerWidth', 'innerHeight', 'addEventListener', 'removeEventListener'] as const) {
  const value = (browser as unknown as Record<string, unknown>)[name];
  Object.defineProperty(globalThis, name, {value: typeof value === 'function' && !/^[A-Z]/.test(name) ? value.bind(browser) : value, configurable: true, writable: true});
}
Object.assign(globalThis, {matchMedia: (query: string) => ({matches: query.includes('reduce')})});
after(() => browser.close());

const registry = installRegistry(() => {});
await import('./since-visit.ts');
type Message = Record<string, unknown> & {type: string};
const start = (send: (message: Message) => Promise<unknown>) =>
  registry.starters.get('since-visit')!({chrome: {} as ContentChrome, send: message => send(message as Message)}) as Feature & {message(message: object): unknown};
const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

const read = (html: string) => {
  document.body.innerHTML = html;
  return readPage(document as unknown as Document, {pause: async () => {}});
};
const texts = async (html: string) => (await read(html))!.blocks.map(block => [block.kind, block.text.trim()]);

test('the main content is read as blocks; page chrome, ads, live lines, controls and hidden text are not', async () => {
  const html = `
    <header><a href="/">News</a> <nav>Home World Sport</nav></header>
    <main>
      <h1>Front page</h1>
      <p>Rust 2.0 is out with a <em>new</em> borrow checker that is easier to learn than ever before.</p>
      <ul><li>Local bakery wins the bread prize</li><li>Bike lanes approved</li></ul>
      <div class="ad">Buy shoes now</div>
      <ins class="adsbygoogle">Sponsored link</ins>
      <div role="status">Last updated a moment ago</div>
      <p hidden>Secret draft</p>
      <p aria-hidden="true">Decoration</p>
      <form><input value="typed"><button>Send</button></form>
      <div contenteditable>My own notes</div>
      <aside>Related stories</aside>
      <script>var x = 1</script>
      <table><tr><td>Score</td><td>3 - 1</td></tr></table>
      <pre>let answer = 42;</pre>
      <blockquote>Quoted words matter here.</blockquote>
    </main>
    <footer>Copyright and links</footer>`;
  assert.deepEqual(await texts(html), [
    ['heading', 'Front page'],
    ['text', 'Rust 2.0 is out with a new borrow checker that is easier to learn than ever before.'],
    ['item', 'Local bakery wins the bread prize'],
    ['item', 'Bike lanes approved'],
    ['cell', 'Score'],
    ['cell', '3 - 1'],
    ['code', 'let answer = 42;'],
    ['quote', 'Quoted words matter here.'],
  ]);
});

test('without a main region the body is read, its own header and footer left out but an article\'s kept', async () => {
  assert.deepEqual(await texts('<header>Site</header><article><header><h2>Story title</h2></header><p>Body text.</p></article><footer>Site footer</footer>'), [
    ['heading', 'Story title'],
    ['text', 'Body text.'],
  ]);
});

test('times the page marks are spans the diff masks; a line break separates words', async () => {
  const reading = (await read('<p>Posted <time datetime="2026-12-04">Thursday</time> by Ana</p><p>first<br>second</p>'))!;
  const [posted, broken] = reading.blocks;
  assert.deepEqual(posted!.times!.map(([start, end]) => posted!.text.slice(start, end)), ['Thursday']);
  assert.equal(broken!.text, 'first\nsecond');
});

test('character ranges map back onto the page text, across inline elements', async () => {
  const reading = (await read('<p>Tabs now <b>remember zoom</b> between visits.</p>'))!;
  const text = reading.blocks[0]!.text;
  const start = text.indexOf('remember');
  const ranges = rangesOf(document as unknown as Document, reading.segments[0]!, [[start - 4, start + 'remember zoom between'.length]]);
  assert.deepEqual(ranges.map(range => range.toString()), ['now ', 'remember zoom', ' between']);
});

test('the pill shows the changes, steps through them, and clears; looking keeps the reading', async () => {
  document.body.innerHTML = '<main><h1>Front page</h1><p>A brand new story about the storm.</p><p>Older story one stays the same for a long while yet.</p><p>Another new paragraph appears here.</p></main>';
  for (const [index, element] of [...document.querySelectorAll('h1, p')].entries()) {
    Object.assign(element, {getBoundingClientRect: () => ({left: 40, right: 600, top: 100 + index * 120, bottom: 160 + index * 120, width: 560, height: 60, x: 40, y: 100 + index * 120}), scrollIntoView() {}});
  }
  const sent: Array<Record<string, unknown>> = [];
  const diff = {changes: [{index: 1, kind: 'added', ranges: [], group: 0}, {index: 3, kind: 'added', ranges: [], group: 1}], groups: 2, removed: 0, replaced: false};
  const feature = start(async message => (sent.push(message), message.type === 'since-visit:visit' ? diff : {ok: true}));
  try {
    assert.deepEqual(await feature.message({type: 'since-visit:command', command: 'toggle'}), {ok: false}, 'nothing to show before the page is read');
    feature.message({type: 'since-visit:track'});
    await new Promise(resolve => setTimeout(resolve, 1200));
    const visit = sent.find(message => message.type === 'since-visit:visit')!;
    assert.equal(visit.url, 'https://news.example/front');
    assert.equal((visit.blocks as unknown[]).length, 4);

    assert.deepEqual(sent.filter(message => message.type === 'since-visit:state').at(-1), {type: 'since-visit:state', changes: 2, active: false, current: 0, url: 'https://news.example/front'}, 'the page tells the pill once it holds the changes');
    assert.deepEqual(await feature.message({type: 'since-visit:command', command: 'toggle', accent: '#7c3aed'}), {ok: true});
    const overlay = document.querySelector('aux-since-visit')!;
    assert.equal(overlay.getAttribute('aria-hidden'), 'true');
    const drawn = overlay.shadowRoot!.querySelector('svg')!;
    assert.equal(drawn.querySelector('path')!.getAttribute('fill-rule'), 'evenodd');
    assert.equal(drawn.querySelector('path')!.getAttribute('fill'), 'Canvas', 'a page with no background of its own is veiled in its canvas colour');
    assert.match(overlay.shadowRoot!.querySelector('style')!.textContent!, /color-scheme:inherit/, 'in the page\'s own colour scheme');
    assert.ok([...drawn.querySelectorAll('rect')].every(bar => bar.getAttribute('fill') === '#7c3aed'));
    assert.deepEqual(sent.filter(message => message.type === 'since-visit:state').at(-1), {type: 'since-visit:state', changes: 2, active: true, current: 0, url: 'https://news.example/front'});

    await feature.message({type: 'since-visit:command', command: 'next'});
    assert.equal(sent.filter(message => message.type === 'since-visit:state').at(-1)!.current, 1);
    await feature.message({type: 'since-visit:command', command: 'next'});
    assert.equal(sent.filter(message => message.type === 'since-visit:state').at(-1)!.current, 0, 'stepping wraps round');

    await new Promise(resolve => setTimeout(resolve, 50));
    assert.ok(sent.some(message => message.type === 'since-visit:seen'), 'turning it on is a look');

    document.dispatchEvent(new browser.KeyboardEvent('keydown', {key: 'Escape', bubbles: true}));
    assert.equal(document.querySelector('aux-since-visit'), null, 'Escape clears it');
    assert.equal(sent.filter(message => message.type === 'since-visit:state').at(-1)!.active, false);

    await feature.message({type: 'since-visit:command', command: 'toggle'});
    await feature.message({type: 'since-visit:command', command: 'toggle'});
    assert.equal(document.querySelector('aux-since-visit'), null, 'clicking again clears it');

    feature.message({type: 'since-visit:untrack'});
    assert.deepEqual(await feature.message({type: 'since-visit:command', command: 'toggle'}), {ok: false});
  } finally {
    feature.dispose();
  }
});

test('the dimming fades out as it fades in, and a show during the fade-out keeps it up', async () => {
  document.body.innerHTML = '<main><h1>Front page</h1><p>A brand new story about the storm, long enough.</p></main>';
  const diff = {changes: [{index: 1, kind: 'added', ranges: [], group: 0}], groups: 1, removed: 0, replaced: false};
  const feature = start(async message => (message.type === 'since-visit:visit' ? diff : {ok: true}));
  const reduced = globalThis.matchMedia;
  Object.assign(globalThis, {matchMedia: () => ({matches: false})});
  const overlay = () => document.querySelector('aux-since-visit');
  const shown = () => overlay()?.shadowRoot!.querySelector('svg')!.hasAttribute('data-shown');
  const toggle = () => feature.message({type: 'since-visit:command', command: 'toggle'});
  try {
    feature.message({type: 'since-visit:track'});
    await wait(1200);
    await toggle();
    await wait(30);
    assert.equal(shown(), true);
    await toggle();
    assert.deepEqual([!!overlay(), shown()], [true, false], 'fading out, still on the page');
    await toggle();
    await wait(300);
    assert.deepEqual([!!overlay(), shown()], [true, true], 'shown again during the fade-out, it stays');
    await toggle();
    await wait(300);
    assert.equal(overlay(), null, 'gone once faded');
  } finally {
    Object.assign(globalThis, {matchMedia: reduced});
    feature.dispose();
  }
});

test('a page with its own background is veiled in it', async () => {
  document.body.innerHTML = '<main><h1>Dark page</h1><p>A brand new story about the storm, long enough.</p></main>';
  document.body.style.backgroundColor = 'rgb(16, 18, 24)';
  const diff = {changes: [{index: 1, kind: 'added', ranges: [], group: 0}], groups: 1, removed: 0, replaced: false};
  const feature = start(async message => (message.type === 'since-visit:visit' ? diff : {ok: true}));
  try {
    feature.message({type: 'since-visit:track'});
    await wait(1200);
    await feature.message({type: 'since-visit:command', command: 'toggle'});
    const shade = document.querySelector('aux-since-visit')!.shadowRoot!.querySelector('path')!;
    assert.equal(shade.getAttribute('fill'), 'rgb(16, 18, 24)');
  } finally {
    feature.dispose();
    document.body.style.backgroundColor = '';
  }
});

test('a single-page app moving on while the page is being read never keeps that reading as the new address\'s', async () => {
  const first = location.href;
  document.body.innerHTML = '<main><h1>Story A</h1><p>The first story, with enough words to be read as one.</p></main>';
  const sent: Message[] = [];
  const diff = {changes: [{index: 1, kind: 'added', ranges: [], group: 0}], groups: 1, removed: 0, replaced: false};
  const feature = start(async message => (sent.push(message), message.type === 'since-visit:visit' ? diff : {ok: true}));
  try {
    feature.message({type: 'since-visit:track'});
    await wait(1200);
    // Pressing the pill is a look: the page starts reading itself to keep as A's reading, and moves to B meanwhile.
    await feature.message({type: 'since-visit:command', command: 'toggle'});
    browser.history.pushState(null, '', '/story-b');
    document.body.innerHTML = '<main><h1>Story B</h1><p>Another story entirely, with its own words in it.</p></main>';
    browser.dispatchEvent(new browser.Event('popstate'));
    await wait(1200);
    const b = 'https://news.example/story-b';
    assert.deepEqual(sent.filter(message => message.type === 'since-visit:seen' && message.url === b), [], 'nothing saved as B\'s baseline');
    const visit = sent.findLast(message => message.type === 'since-visit:visit')!;
    assert.equal(visit.url, b);
    assert.match((visit.blocks as Array<{text: string}>)[0]!.text, /Story B/);
  } finally {
    feature.dispose();
    browser.history.replaceState(null, '', first);
  }
});

async function pillAndPage(before: string, after: string) {
  const entries = new Map<string, SnapshotEntry>();
  const pages = new Map<string, Uint32Array>();
  const snapshots = createSnapshots({
    entries: async () => [...entries.values()],
    read: async key => pages.get(key),
    write: async (entry, data) => void (entries.set(entry.key, entry), pages.set(entry.key, data)),
    remove: async keys => keys.forEach(key => (entries.delete(key), pages.delete(key))),
  });
  let pill: SinceVisitState = {changes: 0, active: false, current: 0, url: ''};
  let feature: ReturnType<typeof start> | undefined;
  const worker = createSinceVisit({
    snapshots,
    tracked: async () => true,
    sites: async () => ['news.example'],
    report: async (_, state) => void (state.url === location.href.split('#')[0] && (pill = state)),
    send: async (_, message) => feature!.message(message),
    tabs: async () => [{id: 1, url: location.href}],
    tabUrl: async () => location.href,
  });
  // A row per block, each with its own place on screen, as a feed lays them out.
  const place = function (this: never) {
    const row = [...document.querySelectorAll('main > *')].indexOf(this);
    return {left: 40, right: 600, top: 40 + row * 70, bottom: 100 + row * 70, width: 560, height: 60, x: 40, y: 40 + row * 70};
  };
  Object.assign(browser.HTMLElement.prototype, {getBoundingClientRect: place, scrollIntoView() {}});
  document.body.innerHTML = before;
  const last = (await readPage(document as unknown as Document, {pause: async () => {}}))!;
  await worker.seen(1, location.href, last.blocks);
  document.body.innerHTML = after;
  feature = start(async message => {
    const {type, url, blocks} = message as Message & {url: string; blocks: never};
    if (type === 'since-visit:visit') return worker.visit(1, url, blocks);
    if (type === 'since-visit:seen') return worker.seen(1, url, blocks);
    if (type === 'since-visit:state') return worker.state(1, message as unknown as SinceVisitState);
    return undefined;
  });
  /** Presses the pill as the browser does; what was marked on the page. */
  const press = async () => {
    await worker.request({tabId: 1, kind: 'toggle'});
    const marks = document.querySelector('aux-since-visit')?.shadowRoot?.querySelectorAll('rect').length ?? 0;
    if (document.querySelector('aux-since-visit')) await worker.request({tabId: 1, kind: 'toggle'});
    return marks;
  };
  const close = () => {
    feature!.dispose();
    delete (browser.HTMLElement.prototype as {getBoundingClientRect?: unknown}).getBoundingClientRect;
    delete (browser.HTMLElement.prototype as {scrollIntoView?: unknown}).scrollIntoView;
  };
  return {feature, pill: () => pill.changes, press, close};
}

const FEED_BEFORE = '<main><h1>Home</h1><p>Yesterday\'s post about the harbour, read already.</p><p>An older post about the bakery prize, read already.</p></main>';
const FEED_AFTER = '<main><h1>Home</h1><p>A brand new post about the storm on the coast tonight.</p><p>Yesterday\'s post about the harbour, read already.</p><p>An older post about the bakery prize, read already.</p></main>';

test('coming back to a page after a while: the pill drops the last visit\'s changes while this one is read', async () => {
  let visibility = 'visible';
  Object.defineProperty(document, 'visibilityState', {get: () => visibility, configurable: true});
  const now = Date.now;
  let later = 0;
  Date.now = () => now() + later;
  const {feature, pill, press, close} = await pillAndPage(FEED_BEFORE, FEED_AFTER);
  try {
    feature.message({type: 'since-visit:track'});
    await wait(1200);
    assert.equal(pill(), 1);
    visibility = 'hidden';
    document.dispatchEvent(new browser.Event('visibilitychange'));
    later = 6 * 60_000;
    visibility = 'visible';
    document.dispatchEvent(new browser.Event('visibilitychange'));
    // A page that never settles (an inbox, a feed) takes up to eight seconds to be read again; a press meanwhile.
    assert.equal(pill(), 0, 'no pill while there is nothing the page could mark');
    assert.equal(await press(), 0);
    await wait(1200);
    assert.equal(pill(), 1, 'the pill is back once this visit is read');
    assert.ok((await press()) > 0, 'and pressing it marks the change');
  } finally {
    close();
    Date.now = now;
    delete (document as {visibilityState?: unknown}).visibilityState;
  }
});

test('a page that re-renders its rows: pressing the pill still marks each change, found again by its text', async () => {
  const {feature, pill, press, close} = await pillAndPage(FEED_BEFORE, FEED_AFTER);
  try {
    feature.message({type: 'since-visit:track'});
    await wait(1200);
    assert.equal(pill(), 1);
    // The feed draws its rows again, as new elements with the same words (a timeline refreshing).
    document.querySelector('main')!.innerHTML = document.querySelector('main')!.innerHTML;
    assert.ok((await press()) > 0, 'the re-rendered change is marked');
    assert.equal(pill(), 1);
  } finally {
    close();
  }
});

test('a page that drops the changed row: the pill goes, never left promising a change the page cannot show', async () => {
  const {feature, pill, press, close} = await pillAndPage(FEED_BEFORE, FEED_AFTER);
  try {
    feature.message({type: 'since-visit:track'});
    await wait(1200);
    assert.equal(pill(), 1);
    // A virtualized feed recycles the row out of the page once it is scrolled past.
    document.querySelector('main p')!.remove();
    await wait(1000);
    assert.equal(pill(), 0);
    assert.equal(await press(), 0);
  } finally {
    close();
  }
});

test('localhost with port: v1 visit -> dwell -> mutate (+3 blocks) -> reload notifies Updated pill and marks new blocks', async () => {
  const previousUrl = location.href;
  const ARTICLE_URL = 'http://127.0.0.1:8788/article.html';
  const V1 = '<main><h1>Aux Release Notes Feed</h1><p>This local page publishes an RSS feed for Live Folders and updates its content on version flip to exercise Since Last Visit.</p><h2>Section One: Core Architecture</h2><p>Aux keeps Chromium fast on Apple silicon with native macOS surfaces, Spaces, Ghost clean rooms, and local-first privacy.</p></main>';
  const V2 = '<main><h1>Aux Release Notes Feed</h1><p>This local page publishes an RSS feed for Live Folders and updates its content on version flip to exercise Since Last Visit.</p><h2>Section One: Core Architecture</h2><p>Aux keeps Chromium fast on Apple silicon with native macOS surfaces, Spaces, Ghost clean rooms, and local-first privacy.</p><h2>Breaking Update: Build 770 Verified</h2><p>The polish release passed every native test, Ghost isolation check, and Pop Out Element verification in both Light and Dark themes.</p><p>All regression suites are now locked down against future regressions.</p></main>';
  const entries = new Map<string, SnapshotEntry>();
  const pages = new Map<string, Uint32Array>();
  const snapshots = createSnapshots({
    entries: async () => [...entries.values()],
    read: async key => pages.get(key),
    write: async (entry, data) => void (entries.set(entry.key, entry), pages.set(entry.key, data)),
    remove: async keys => keys.forEach(key => (entries.delete(key), pages.delete(key))),
  });
  const reported: SinceVisitState[] = [];
  let feature: ReturnType<typeof start> | undefined;
  const worker = createSinceVisit({
    snapshots,
    tracked: async () => true,
    sites: async () => ['127.0.0.1'],
    report: async (_, state) => void reported.push(state),
    send: async (_, message) => feature!.message(message),
    tabs: async () => [{id: 1, url: ARTICLE_URL}],
    tabUrl: async () => ARTICLE_URL,
  });
  const place = function (this: never) {
    const row = [...document.querySelectorAll('main > *')].indexOf(this);
    return {left: 40, right: 600, top: 40 + row * 70, bottom: 100 + row * 70, width: 560, height: 60, x: 40, y: 40 + row * 70};
  };
  Object.assign(browser.HTMLElement.prototype, {getBoundingClientRect: place, scrollIntoView() {}});
  browser.happyDOM.setURL(ARTICLE_URL);
  const wire = () => start(async message => {
    const {type, url, blocks, changes, active, current} = message as Message & {
      url: string;
      blocks: never;
      changes: number;
      active: boolean;
      current: number;
    };
    if (type === 'since-visit:visit') return worker.visit(1, url, blocks);
    if (type === 'since-visit:seen') return worker.seen(1, url, blocks);
    if (type === 'since-visit:state') return worker.state(1, {changes, active, current, url});
    return undefined;
  });
  try {
    // v1 load + site-on: baseline stored under exact key and host '127.0.0.1'.
    document.body.innerHTML = V1;
    feature = wire();
    await worker.request({kind: 'site-on', host: '127.0.0.1'});
    await wait(1200);
    assert.deepEqual([...entries.keys()], [ARTICLE_URL]);
    assert.equal(entries.get(ARTICLE_URL)!.host, '127.0.0.1');
    assert.equal(reported.at(-1)?.changes, 0);
    // Simulate dwell completing LOOK_MS (saving v1 as seen).
    await worker.seen(1, ARTICLE_URL, (await readPage(document as unknown as Document, {pause: async () => {}}))!.blocks);
    feature.dispose();

    // Mutate to v2 (+3 blocks) and reload into a fresh document/feature instance.
    document.body.innerHTML = V2;
    feature = wire();
    await worker.consider(1);
    await wait(1200);
    assert.deepEqual(reported.at(-1), {changes: 1, active: false, current: 0, url: ARTICLE_URL});

    // Pressing the Updated pill marks the 3 added blocks and reports active state.
    await worker.request({tabId: 1, kind: 'toggle', accent: '#0071e8'});
    assert.ok((document.querySelector('aux-since-visit')?.shadowRoot?.querySelectorAll('rect').length ?? 0) > 0);
    assert.deepEqual(reported.at(-1), {changes: 1, active: true, current: 0, url: ARTICLE_URL});
  } finally {
    feature?.dispose();
    browser.happyDOM.setURL(previousUrl);
    delete (browser.HTMLElement.prototype as {getBoundingClientRect?: unknown}).getBoundingClientRect;
    delete (browser.HTMLElement.prototype as {scrollIntoView?: unknown}).scrollIntoView;
  }
});
