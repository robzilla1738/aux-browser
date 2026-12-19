// Regression tests for the Agent Tabs runaway-tab fix (search tab reuse, transient tab pooling,
// URL dedup, runaway retry-loop prevention, and zero-nerf multi-tab research preservation).
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {createReplSession} from '../src/repl/session.ts';
import {readSourcePage} from '../src/browse/source-page.ts';
import {readRenderedSearch} from '../src/tools/rendered-search.ts';
import {createWebSearchTool, clearWebSearchCache} from '../src/tools/websearch.ts';
import {normalizeNavUrl, searchEngineOf, isSearchResultsUrl} from '../src/browser/search-url.ts';
import {createOperator} from '../../../vendor/aux-daemon/computer/operator.mjs';
import {fakeActor, renderFake} from '../../../vendor/aux-daemon/computer-harness.mjs';

test('search-url: exact structured search engine recognition without substring heuristics', () => {
  assert.equal(searchEngineOf('https://www.google.com/search?q=aux+browser'), 'google');
  assert.equal(searchEngineOf('https://google.co.uk/search?q=weather'), 'google');
  assert.equal(searchEngineOf('https://www.bing.com/search?q=test'), 'bing');
  assert.equal(searchEngineOf('https://duckduckgo.com/?q=privacy'), 'duckduckgo');
  assert.equal(searchEngineOf('https://search.brave.com/search?q=rust'), 'brave');
  assert.equal(searchEngineOf('https://www.amazon.com/s?k=usb+c+cable'), 'amazon');
  assert.equal(searchEngineOf('https://github.com/search?q=effect+rpc'), 'github');
  assert.equal(searchEngineOf('https://www.reddit.com/search/?q=macbook'), 'reddit');
  assert.equal(searchEngineOf('https://www.youtube.com/results?search_query=sqlite'), 'youtube');
  assert.equal(isSearchResultsUrl('https://en.wikipedia.org/w/index.php?search=chromium'), true);

  // Non-search pages on the same domains or arbitrary sites MUST NOT match.
  assert.equal(searchEngineOf('https://www.google.com/maps/place/Birmingham'), undefined);
  assert.equal(searchEngineOf('https://www.google.com/'), undefined);
  assert.equal(searchEngineOf('https://www.amazon.com/dp/B09V3KXJPB'), undefined);
  assert.equal(searchEngineOf('https://github.com/octocat/Aux'), undefined);
  assert.equal(searchEngineOf('https://example.com/search?q=anything'), undefined);
  assert.equal(searchEngineOf('not a url'), undefined);

  assert.equal(normalizeNavUrl('https://example.com/docs/#section'), 'https://example.com/docs');
});

test('readRenderedSearch: pools & reuses transient tabs (<=2 created for 12 queries), deduplicates identical URLs, and closes all tabs when idle', async () => {
  let seq = 0, sessionSeq = 0, loaderSeq = 0, navigateCalls = 0;
  let peakOpenTabs = 0;
  const liveTabs = new Map();
  const sessions = new Map();
  const createdUrls = [];

  const host = {
    async createAgentTab(url) {
      createdUrls.push(url);
      const targetId = `RS-${++seq}`;
      const tab = {targetId, url, loaderId: `L-${++loaderSeq}`, readyAt: Date.now() + 8};
      liveTabs.set(targetId, tab);
      peakOpenTabs = Math.max(peakOpenTabs, liveTabs.size);
      return {targetId};
    },
    async controlTab(params) {
      if (params.action === 'close') liveTabs.delete(params.targetId);
      return {ok: true};
    },
    async send(method, params = {}, sessionId) {
      if (method === 'Target.attachToTarget') {
        const sid = `S-${++sessionSeq}`;
        sessions.set(sid, params.targetId);
        return {sessionId: sid};
      }
      if (method === 'Target.detachFromTarget') {
        sessions.delete(params.sessionId);
        return {};
      }
      const targetId = sessions.get(sessionId);
      const tab = liveTabs.get(targetId);
      if (!tab) throw new Error('Tab closed');
      if (method === 'Page.navigate') {
        navigateCalls += 1;
        tab.url = params.url;
        tab.loaderId = `L-${++loaderSeq}`;
        tab.readyAt = Date.now() + 8;
        return {frameId: `F-${targetId}`, loaderId: tab.loaderId};
      }
      if (method === 'Page.getFrameTree') {
        return {frameTree: {frame: {id: `F-${targetId}`, loaderId: tab.loaderId}}};
      }
      if (method === 'Page.createIsolatedWorld') {
        return {executionContextId: 1};
      }
      if (method === 'Runtime.evaluate') {
        const ready = Date.now() >= tab.readyAt;
        const parsed = new URL(tab.url);
        const q = parsed.searchParams.get('q') ?? '';
        const results = ready
          ? [{url: `https://result.test/${encodeURIComponent(q)}`, title: `Result ${q}`, snippet: `Snippet for ${q}`}]
          : [];
        return {result: {value: {url: tab.url, results, challenge: false, consent: false, loaded: ready}}};
      }
      return {};
    },
  };

  // Fire 12 concurrent searches (including 2 exact duplicates).
  const queries = [
    'q1', 'q2', 'q3', 'q4', 'q5', 'q6',
    'q7', 'q8', 'q9', 'q10', 'q1', 'q2',
  ];
  const results = await Promise.all(
    queries.map(q => readRenderedSearch(host, `https://www.google.com/search?q=${encodeURIComponent(q)}`, 6, {waitMs: 2_000, pollMs: 5})),
  );

  for (let i = 0; i < queries.length; i += 1) {
    assert.equal(results[i].results.length, 1);
    assert.equal(results[i].results[0].title, `Result ${queries[i]}`);
    assert.equal(results[i].url, `https://www.google.com/search?q=${encodeURIComponent(queries[i])}`);
  }
  assert.ok(createdUrls.length <= 2, `expected <= 2 transient tabs created, got ${createdUrls.length}`);
  assert.ok(peakOpenTabs <= 2, `expected peak open tabs <= 2, got ${peakOpenTabs}`);
  assert.equal(liveTabs.size, 0, 'all transient search tabs closed cleanly when queue drained');
  assert.equal(createdUrls.length + navigateCalls, 10, `expected 10 total navigations (2 duplicates deduped), got ${createdUrls.length} creates + ${navigateCalls} navigates`);
  const held = new Map();
  host.keepResearchTab = (target, url) => !!held.set(target, url);
  const query = 'https://www.google.com/search?q=keep';
  await readRenderedSearch(host, query, 6, {waitMs: 2_000, pollMs: 5});
  assert.deepEqual([...held.values()], [query]);
  assert.deepEqual([...liveTabs.keys()], [...held.keys()]);
  assert.equal(sessions.size, 0, 'the tab stays while the debugger detaches');
});

test('websearch: stops queued rendered queries immediately on first Google /sorry/ bot challenge', async () => {
  clearWebSearchCache();
  let abortedCount = 0;
  let callIndex = 0;
  const tool = createWebSearchTool({
    accountId: 99,
    braveKey: () => undefined,
    browser: async () => ({
      url: 'https://www.google.com/search?q=test',
      status: 200,
      html: '<html><body><noscript><meta content="0;url=/httpservice/retry/enablejs" http-equiv="refresh"></noscript></body></html>',
    }),
    render: async (url, signal) => {
      const idx = ++callIndex;
      if (signal?.aborted) {
        abortedCount += 1;
        throw new DOMException('Aborted', 'AbortError');
      }
      if (idx === 1) {
        return {url: 'https://www.google.com/sorry/index?continue=x', results: [], challenge: true, consent: false};
      }
      await new Promise((resolve, reject) => {
        const timer = setTimeout(resolve, 150);
        signal?.addEventListener('abort', () => {
          clearTimeout(timer);
          abortedCount += 1;
          reject(new DOMException('Aborted', 'AbortError'));
        }, {once: true});
      });
      return {url, results: [], challenge: false, consent: false};
    },
  });

  await assert.rejects(
    tool.execute('call-sorry', {
      objective: 'rate limit test',
      search_queries: ['query alpha', 'query beta', 'query gamma', 'query delta'],
    }),
    /bot check|rate limit|challenge/i,
  );
  assert.ok(abortedCount >= 1, `expected sibling queries to abort on first challenge, abortedCount=${abortedCount}`);
});

test('readSourcePage: pools transient reader tabs (<=2 created for 8 concurrent reads) and closes all when idle', async () => {
  let opened = 0, peak = 0;
  const openTabs = new Set();

  const world = {
    async openTab() {
      const id = `SRC-${++opened}`;
      let currentUrl = 'about:blank';
      let isClosed = false;
      let worldCall = 0;
      const page = {
        targetId: id,
        sessionId: `S-${id}`,
        owned: true,
        get closed() { return isClosed; },
        url: () => currentUrl,
        async goto(url) {
          currentUrl = url;
          worldCall = 0;
          await new Promise(resolve => setTimeout(resolve, 12));
        },
        async inWorld() {
          worldCall += 1;
          // 1st inWorld call is probePage, 2nd is extractBlocks.
          if (worldCall === 1) return {title: `Title ${currentUrl}`, text: `Body ${currentUrl}`, length: 500, scripts: [], frames: [], present: [], visible: []};
          return {
            url: currentUrl,
            title: `Title ${currentUrl}`,
            blocks: [
              {type: 'heading', text: `Heading ${currentUrl}`},
              {type: 'paragraph', text: `Detailed documentation body for ${currentUrl} covering caching, pools, tabs, and navigation cleanly across pages.`},
            ],
          };
        },
        async close() {
          isClosed = true;
          openTabs.delete(id);
        },
      };
      openTabs.add(id);
      peak = Math.max(peak, openTabs.size);
      return page;
    },
  };

  const host = {
    world,
    coordinator: {async hold() { return async () => {}; }},
    admit() {},
    permit() {},
    async checkSite() {},
  };

  const urls = Array.from({length: 8}, (_, i) => `https://docs.example.test/page-${i + 1}`);
  const pages = await Promise.all(
    urls.map(url => readSourcePage(host, url, 'documentation pools tabs')),
  );

  for (let i = 0; i < urls.length; i += 1) {
    assert.equal(pages[i].url, urls[i]);
    assert.ok(pages[i].passages[0].text.includes(urls[i]));
  }
  assert.ok(opened <= 2, `expected <= 2 reader tabs opened for 8 concurrent reads, got ${opened}`);
  assert.ok(peak <= 2, `expected peak reader tabs <= 2, got ${peak}`);
  assert.equal(openTabs.size, 0, 'all pooled reader tabs closed when idle');
});

test('reader tabs follow source order when an earlier site check finishes after the last navigation', async () => {
  const urls = [1, 2, 3, 4].map(n => `https://docs.example.test/page-${n}`);
  for (const lastPagesReadable of [false, true]) {
    const lastNavigation = Promise.withResolvers();
    const tabs = [], kept = [], closed = [], released = [];
    const host = {
      world: {
        async openTab() {
          const history = [];
          const targetId = tabs.push(history);
          return {
            targetId, sessionId: String(targetId),
            url: () => history.at(-1),
            async goto(url) {
              history.push(url);
              if (url === urls[3]) lastNavigation.resolve();
            },
            async inWorld(probe, options) {
              if (!options.research) return {title: '', text: '', length: 500, scripts: [], frames: [], present: [], visible: []};
              const url = history.at(-1);
              const readable = lastPagesReadable || urls.indexOf(url) < 2;
              return {url, title: url, blocks: readable ? [{type: 'paragraph', text: 'Reader content'}] : []};
            },
            async close() { closed.push(targetId); },
          };
        },
        async releasePage(id) { released.push(id); },
      },
      coordinator: {async hold() { return async () => {}; }},
      admit() {},
      permit() {},
      async checkSite(url) { if (url === urls[0]) await lastNavigation.promise; },
      keepResearchTab(id, url) { kept.push(url); return true; },
    };
    const reads = await Promise.allSettled(urls.map(url => readSourcePage(host, url, 'reader')));
    assert.deepEqual(reads.map(r => r.status), ['fulfilled', 'fulfilled', ...Array(2).fill(lastPagesReadable ? 'fulfilled' : 'rejected')]);
    assert.deepEqual(tabs.sort((a, b) => a[0].localeCompare(b[0])), [[urls[0], urls[2]], [urls[1], urls[3]]]);
    assert.deepEqual(kept.sort(), lastPagesReadable ? urls.slice(2) : []);
    assert.deepEqual(closed.sort(), lastPagesReadable ? [] : [1, 2]);
    assert.deepEqual(released.sort(), lastPagesReadable ? [1, 2] : []);
  }
});

function makeMockReplBrowser() {
  let seq = 0, sessionSeq = 0, loaderSeq = 0;
  const listeners = new Set();
  const tabs = new Map();
  const sessions = new Map();
  const createLog = [];
  const emit = event => { for (const listener of [...listeners]) listener(event); };

  const tab = {
    task: {taskId: 'runaway-task', owner: '0:chat-runaway', context: {windowId: 1}},
    onEvent(listener) { listeners.add(listener); return () => listeners.delete(listener); },
    isOver: () => false,
    async closeAfterOver(targetId) { tabs.delete(targetId); return true; },
    async createAgentTab(url = 'about:blank') {
      const targetId = `T${++seq}`;
      createLog.push({targetId, url});
      tabs.set(targetId, {targetId, url, title: url === 'about:blank' ? '' : `Title ${url}`, owned: true, loaderId: `L0-${targetId}`});
      return {targetId};
    },
    async controlTab(params) {
      if (params.action === 'close') tabs.delete(params.targetId);
      return {ok: true};
    },
    async send(method, params = {}, sessionId) {
      if (method === 'Target.getTargets') {
        return {targetInfos: [...tabs.values()].map(item => ({id: item.targetId, targetId: item.targetId, url: item.url, title: item.title}))};
      }
      if (method === 'Target.getTargetInfo') {
        const found = tabs.get(params.targetId);
        if (!found) throw new Error('Gone');
        return {targetInfo: {targetId: found.targetId, url: found.url, title: found.title}};
      }
      if (method === 'Target.attachToTarget') {
        const found = tabs.get(params.targetId);
        if (!found) throw new Error('Gone');
        const sid = `S${++sessionSeq}`;
        sessions.set(sid, found.targetId);
        return {sessionId: sid, agentTab: found.owned};
      }
      if (method === 'Target.detachFromTarget') {
        sessions.delete(params.sessionId);
        return {};
      }
      const targetId = sessions.get(sessionId);
      const found = targetId ? tabs.get(targetId) : undefined;
      if (!found) throw new Error('Session closed');
      if (method === 'Page.enable' || method === 'Network.enable' || method === 'Target.setAutoAttach' || method === 'Fetch.enable' || method === 'Fetch.disable') return {};
      if (method === 'Page.getFrameTree') {
        return {frameTree: {frame: {id: `F-${targetId}`, url: found.url, loaderId: found.loaderId}}};
      }
      if (method === 'Page.createIsolatedWorld') return {executionContextId: 1};
      if (method === 'Page.navigate') {
        const loaderId = `L${++loaderSeq}`;
        found.url = params.url;
        found.title = `Title ${params.url}`;
        found.loaderId = loaderId;
        emit({method: 'Page.frameNavigated', sessionId, params: {frame: {id: `F-${targetId}`, url: found.url, loaderId}}});
        return {frameId: `F-${targetId}`, loaderId};
      }
      if (method === 'Runtime.evaluate') {
        const expr = String(params.expression ?? '');
        if (expr.includes('document.title')) return {result: {value: found.title}};
        if (expr.includes('innerWidth')) return {result: {value: {width: 1280, height: 800}}};
        if (expr.includes('readyState') && expr.includes('hasContent')) return {result: {value: {ready: 'complete', hasContent: true}}};
        if (expr.includes('readyState')) return {result: {value: 'complete'}};
        if (expr.includes('snapshot')) return {result: {value: {tree: `- document "${found.title}"\n  - heading "${found.url}"`, refs: {}, url: found.url, title: found.title}}};
        if (expr.includes('mutations')) return {result: {value: 0}};
        return {result: {value: null}};
      }
      return {};
    },
    async close() {},
  };

  return {tab, tabs, createLog};
}

test('REPL openTab: 20 iterative Google searches reuse 1 search tab; runaway retries stop at 2; multi-tab distinct research stays un-nerfed', async () => {
  const mock = makeMockReplBrowser();
  const repl = await createReplSession({tab: mock.tab, naturalInput: false});
  try {
    // 1. 20 iterative Google searches reuse 1 single search tab.
    for (let i = 1; i <= 20; i += 1) {
      await repl.run(`await openTab('https://www.google.com/search?q=query+${i}')`);
    }
    assert.equal(mock.createLog.length, 1, '20 iterative Google searches should reuse 1 tab');
    assert.equal(mock.tabs.size, 1);

    // 2. Opening 6 distinct result pages does NOT hijack the search tab (zero nerf!).
    for (let i = 1; i <= 6; i += 1) {
      await repl.run(`await openTab('https://article-${i}.example.test/post')`);
    }
    assert.equal(mock.createLog.length, 7, '1 search tab + 6 distinct research tabs = 7 tabs (un-nerfed)');

    // 3. Runaway identical-URL retry loop across steps stops at 2 tabs (allowing 2-tab comparison, blocking 10x spam).
    const beforeRetry = mock.createLog.length;
    for (let i = 1; i <= 10; i += 1) {
      await repl.run(`await openTab('https://retry-target.example.test/dashboard')`);
    }
    assert.equal(mock.createLog.length - beforeRetry, 2, 'identical-URL retry loop across steps caps at 2 untouched tabs');
  } finally {
    await repl.dispose('close-owned-tabs');
  }
});

test('computer operator browser_open: reuses search tab across 12 searches, reuses blank retry tab, preserves distinct multi-tab research', async () => {
  const mkPage = (title, label) => ({title, nodes: {'d1:1': {role: 'link', name: label}}, text: 'Details for ' + label});
  const pages = {
    'https://blank-site.example/app': {title: '', nodes: {}, text: ''},
    'https://site-a.example/': mkPage('Site A', 'Article A'),
    'https://site-b.example/': mkPage('Site B', 'Article B'),
    'https://site-c.example/': mkPage('Site C', 'Article C'),
  };
  for (let i = 1; i <= 12; i += 1) {
    pages[`https://www.google.com/search?q=aux+query+${i}`] = mkPage(`Google query ${i}`, `Result ${i}`);
  }
  const bridge = fakeActor(pages);
  let openCount = 0;
  let navigateCount = 0;
  const origCall = bridge.call.bind(bridge);
  bridge.call = async (method, params) => {
    if (method === 'createSurface') openCount += 1;
    if (method === 'act' && params?.actions?.some(a => a.type === 'navigate')) navigateCount += 1;
    return origCall(method, params);
  };

  const op = createOperator({bridge, render: renderFake});
  const scope = ['https://www.google.com/search?q=aux', 'https://blank-site.example/app', 'https://site-a.example/', 'https://site-b.example/', 'https://site-c.example/'];

  // 12 sequential Google searches through operator.open => 1 background tab opened, 11 navigated in place.
  const handles = [];
  for (let i = 1; i <= 12; i += 1) {
    const res = await op.open('chat-search', {spaceId: 'main', url: `https://www.google.com/search?q=aux+query+${i}`, scope});
    assert.equal(res.observation.url, `https://www.google.com/search?q=aux+query+${i}`);
    assert.equal(res.observation.title, `Google query ${i}`);
    handles.push(res.handle);
  }
  assert.equal(openCount, 1, '12 Google searches open only 1 background tab');
  assert.equal(navigateCount, 11, 'subsequent 11 Google searches navigate in place');
  assert.ok(handles.every(h => h === handles[0]), 'all 12 search calls reuse the same surface handle');

  // Blank/unpainted retry on the exact same URL reuses the blank surface instead of duplicating it.
  const beforeBlank = openCount;
  const blank1 = await op.open('chat-search', {spaceId: 'main', url: 'https://blank-site.example/app', scope});
  const blank2 = await op.open('chat-search', {spaceId: 'main', url: 'https://blank-site.example/app', scope});
  assert.equal(openCount - beforeBlank, 1, 'retrying a blank/unpainted URL opens only 1 tab');
  assert.equal(blank1.handle, blank2.handle, 'retrying a blank/unpainted URL reuses the same surface');

  // Distinct non-search pages still open separate surfaces freely.
  const a = await op.open('chat-search', {spaceId: 'main', url: 'https://site-a.example/', scope});
  const b = await op.open('chat-search', {spaceId: 'main', url: 'https://site-b.example/', scope});
  const c = await op.open('chat-search', {spaceId: 'main', url: 'https://site-c.example/', scope});
  assert.notEqual(a.handle, b.handle);
  assert.notEqual(b.handle, c.handle);
});

test('computer operator browser_open reuse (B1): sends valid id without spaceId, serializes via onSurface, handles failed act results, and reuses non-blank closing observation', async () => {
  const mkPage = (title, label) => ({title, nodes: {'d1:1': {role: 'link', name: label}, 'd1:2': {role: 'link', name: `${label} detail`}}, text: `Results for ${label}`});
  const q1 = 'https://www.google.com/search?q=first';
  const q2 = 'https://www.google.com/search?q=second';
  const q3 = 'https://www.google.com/search?q=third';
  const q4 = 'https://www.google.com/search?q=fourth';
  const pages = {
    [q1]: mkPage('Google first', 'Result 1'),
    [q2]: mkPage('Google second', 'Result 2'),
    [q3]: mkPage('Google third', 'Result 3'),
    [q4]: mkPage('Google fourth', 'Result 4'),
  };
  const bridge = fakeActor(pages);
  const actParams = [];
  let observeCalls = 0, createCalls = 0;
  const origCall = bridge.call.bind(bridge);
  bridge.call = async (method, params) => {
    if (method === 'createSurface') createCalls += 1;
    if (method === 'observe') observeCalls += 1;
    if (method === 'act') actParams.push(params);
    return origCall(method, params);
  };

  const op = createOperator({bridge, render: renderFake});
  const scope = [q1, q2, q3, q4];
  const first = await op.open('chat-b1', {spaceId: 'main', url: q1, scope});
  const observesAfterFirst = observeCalls;

  // 1. Valid contract act payload (non-empty id, no spaceId, valid observationId) and reuses non-blank reply.observation without extra observe.
  const second = await op.open('chat-b1', {spaceId: 'main', url: q2, scope});
  assert.equal(second.handle, first.handle);
  assert.equal(second.reused, true);
  assert.equal(second.observation.url, q2);
  assert.equal(createCalls, 1);
  assert.equal(observeCalls, observesAfterFirst, 'reuses non-blank closing observation from act without redundant observe');
  assert.equal(actParams.length, 1);
  assert.equal('spaceId' in actParams[0], false, 'act must not send non-contract spaceId');
  assert.equal(typeof actParams[0].actions[0].id, 'string');
  assert.ok(actParams[0].actions[0].id.length > 0, 'navigate action must include non-empty id');
  assert.ok(actParams[0].observationId > 0, 'act must include a valid observationId');

  // 2. When act returns a failed result (e.g. blocked-origin), reuse must NOT treat it as navigated; it falls through to createSurface.
  bridge.failNext('blocked-origin', {dispatched: false});
  const third = await op.open('chat-b1', {spaceId: 'main', url: q3, scope});
  assert.equal(createCalls, 2, 'failed navigate result falls through to open a clean surface');
  assert.notEqual(third.handle, first.handle);
  assert.equal(third.observation.url, q3);

  // 3. Transient stale-ref on reuse re-observes once and retries navigation cleanly without creating a new surface.
  bridge.failNext('stale-ref', {dispatched: false});
  const fourth = await op.open('chat-b1', {spaceId: 'main', url: q4, scope});
  assert.equal(createCalls, 2, 'stale-ref on reuse recovers cleanly without opening a duplicate tab');
  assert.equal(fourth.reused, true);
  assert.equal(fourth.observation.url, q4);
});

test('readRenderedSearch: releases pool slots on trackBackgroundRead errors and isolates deduped sibling aborts', async () => {
  // 1. Throwing inside trackBackgroundRead 4 times (> TRANSIENT_TAB_POOL_SIZE = 2) must NEVER deadlock the pool.
  let failExtensionApi = 4;
  let seq = 0;
  const openTabs = new Set();
  const hostWithFlakyTrack = {
    get extensionApi() {
      if (failExtensionApi > 0) {
        failExtensionApi -= 1;
        throw new Error('transient host extensionApi failure');
      }
      return undefined;
    },
    async createAgentTab(url) {
      const id = `FT-${++seq}`;
      openTabs.add(id);
      return {targetId: id, url};
    },
    async send(method) {
      if (method === 'Target.attachToTarget') return {sessionId: `FS-${seq}`};
      if (method === 'Page.getFrameTree') return {frameTree: {frame: {id: 'F1', loaderId: `L${seq}`}}};
      if (method === 'Page.createIsolatedWorld') return {executionContextId: 1};
      if (method === 'Runtime.evaluate') {
        return {result: {value: {url: 'https://www.google.com/search?q=recovered', loaded: true, challenge: false, consent: false, results: [{title: 'Recovered', url: 'https://example.com/ok', snippet: 'ok'}]}}};
      }
      return {};
    },
    async controlTab({action, targetId}) {
      if (action === 'close') openTabs.delete(targetId);
      return {};
    },
  };

  for (let i = 0; i < 4; i += 1) {
    await assert.rejects(
      readRenderedSearch(hostWithFlakyTrack, `https://www.google.com/search?q=boom-${i}`, 5, {pollMs: 5, waitMs: 200}),
      /transient host extensionApi failure/,
    );
  }
  const recovered = await readRenderedSearch(hostWithFlakyTrack, 'https://www.google.com/search?q=recovered', 5, {pollMs: 5, waitMs: 400});
  assert.equal(recovered.results[0]?.title, 'Recovered', 'pool recovered cleanly without slot leak deadlock');
  assert.equal(openTabs.size, 0);

  // 2. Deduplicated sibling abort isolation: aborting Caller 1 must NOT abort Caller 2 sharing the same in-flight URL.
  let slowSeq = 0;
  const slowHost = {
    async createAgentTab() {
      await new Promise(resolve => setTimeout(resolve, 40));
      return {targetId: `ST-${++slowSeq}`};
    },
    async send(method) {
      if (method === 'Target.attachToTarget') return {sessionId: `SS-${slowSeq}`};
      if (method === 'Page.getFrameTree') return {frameTree: {frame: {id: 'F1', loaderId: `SL${slowSeq}`}}};
      if (method === 'Page.createIsolatedWorld') return {executionContextId: 1};
      if (method === 'Runtime.evaluate') {
        return {result: {value: {url: 'https://www.google.com/search?q=shared-url', loaded: true, challenge: false, consent: false, results: [{title: 'Shared Result', url: 'https://example.com/shared', snippet: 'ok'}]}}};
      }
      return {};
    },
    async controlTab() { return {}; },
  };

  const c1 = new AbortController();
  const c2 = new AbortController();
  const p1 = readRenderedSearch(slowHost, 'https://www.google.com/search?q=shared-url', 5, {pollMs: 5, waitMs: 500, signal: c1.signal});
  const p2 = readRenderedSearch(slowHost, 'https://www.google.com/search?q=shared-url', 5, {pollMs: 5, waitMs: 500, signal: c2.signal});
  c1.abort(new DOMException('Caller 1 cancelled', 'AbortError'));

  await assert.rejects(p1, /Caller 1 cancelled/);
  const r2 = await p2;
  assert.equal(r2.results[0]?.title, 'Shared Result', 'Caller 2 still receives results when Caller 1 aborts');
  assert.equal(slowSeq, 1, 'still only 1 tab created for both deduplicated callers');
});

test('concurrent refinements serialize first creation, recover busy and closed tabs, and never replay a dispatched failure', async () => {
  const urls = Array.from({length: 8}, (_, i) => 'https://www.google.com/search?q=' + i);
  const bridge = fakeActor(Object.fromEntries(urls.map(url => [url, {title: url, text: 'Result\nDetails', nodes: {}}])));
  const operator = createOperator({bridge, render: renderFake});
  const open = (url, spaceId = 'main') => operator.open('search', {spaceId, url, scope: urls});
  const results = await Promise.all(urls.slice(0, 3).map(url => open(url)));
  assert.deepEqual(results.map(r => r.observation.url), urls.slice(0, 3));
  assert.equal(bridge.created.length, 1);
  bridge.failNext('surface-busy');
  assert.equal((await open(urls[3])).observation.url, urls[3]);
  assert.equal(bridge.created.length, 1);
  bridge.failNext('timeout', {dispatched: true});
  await assert.rejects(open(urls[4]), /not confirmed.*timeout/);
  assert.equal(bridge.created.length, 1);
  await operator.close('search', results[0].handle);
  const reopened = await open(urls[5]);
  assert.equal(reopened.observation.url, urls[5]);
  assert.equal(bridge.created.length, 2);
  const other = await open(urls[6], 'work');
  assert.notEqual(reopened.handle, other.handle);
  assert.equal(bridge.created.length, 3);
});

test('a successful navigation that returns the previous observation reads again before reporting the new results', async () => {
  const urls = ['one', 'two'].map(term => 'https://www.google.com/search?q=' + term);
  const bridge = fakeActor(Object.fromEntries(urls.map(url => [url, {title: url, text: 'Result\nDetails', nodes: {}}])));
  const operator = createOperator({bridge, render: renderFake});
  const call = bridge.call.bind(bridge);
  let previous, reads = 0;
  bridge.call = async (method, params) => {
    const reply = await call(method, params);
    if (method === 'observe') { previous = reply.observation; reads++; }
    if (method === 'act') return {...reply, observation: previous};
    return reply;
  };
  for (const url of urls) assert.equal((await operator.open('race', {spaceId: 'main', scope: urls, url})).observation.url, url);
  assert.equal(reads, 2);
  assert.equal(bridge.created.length, 1);
});
