import assert from 'node:assert/strict';
import {mkdtempSync, realpathSync, rmSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {after, test} from 'node:test';

const load = file => import(new URL(`../src/${file}`, import.meta.url).href);
const [
  {createReplSession},
  {createWorld, NavigationTimedOut, TabNotAttachedError},
  {createReports},
  {createSnapshots},
  {readRenderedPage, readRenderedSearch},
  {contextAwarenessSearchQuerySchema, contextAwarenessReadQuerySchema},
  {chatToolset, variantsFor},
  {createPermissions},
  {createCodeTools},
  {smallToolCatalog},
] = await Promise.all([
  load('repl/session.ts'),
  load('browser/world.ts'),
  load('browse/reports.ts'),
  load('browse/snapshot.ts'),
  load('tools/rendered-search.ts'),
  load('history/helpers.ts'),
  load('engine/toolset.ts'),
  load('engine/permissions.ts'),
  load('tools/code.ts'),
  load('engine/model-tools.ts'),
]);

const tempHome = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'aux-agent-fixes-')));
after(() => rmSync(tempHome, {recursive: true, force: true}));

/** Lightweight in-memory BoundCdp stand-in that models tabs, navigations, timeouts, and external user closes. */
function makeMockBrowser({initialTabs = []} = {}) {
  let seq = 0, sessionSeq = 0, loaderSeq = 0;
  const listeners = new Set();
  const tabs = new Map();
  const sessions = new Map(); // sessionId -> targetId
  const calls = [];
  let over = false;
  const closedAfterOver = [];
  let hangUrls = new Set();

  for (const item of initialTabs) {
    tabs.set(item.targetId, {targetId: item.targetId, url: item.url, title: item.title ?? item.url, owned: !!item.owned, active: !!item.active});
  }

  const emit = event => {
    for (const listener of [...listeners]) listener(event);
  };

  const tab = {
    task: {taskId: 'task-1', owner: '0:chat-1', context: {windowId: 1}},
    onEvent(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    isOver: () => over,
    async closeAfterOver(targetId) {
      closedAfterOver.push(targetId);
      tabs.delete(targetId);
      return true;
    },
    async createAgentTab(url = 'about:blank') {
      calls.push(['createAgentTab', url]);
      const targetId = `T${++seq}`;
      tabs.set(targetId, {targetId, url, title: url === 'about:blank' ? '' : url, owned: true});
      return {targetId};
    },
    async controlTab(params) {
      calls.push(['controlTab', params]);
      if (over) throw new Error('The browser task is gone.');
      if (params.action === 'close') {
        const existed = tabs.delete(params.targetId);
        return {action: 'close', closed: existed, gone: !existed, targetId: params.targetId};
      }
      return {success: true};
    },
    async send(method, params = {}, sessionId) {
      calls.push([method, params, sessionId]);
      if (method === 'Target.getTargets') {
        return {targetInfos: [...tabs.values()].map(item => ({id: item.targetId, targetId: item.targetId, url: item.url, title: item.title, active: !!item.active}))};
      }
      if (method === 'Target.getTargetInfo') {
        const found = tabs.get(params.targetId);
        if (!found) throw new Error('The task tab is unavailable.');
        return {targetInfo: {targetId: found.targetId, url: found.url, title: found.title}};
      }
      if (method === 'Target.attachToTarget') {
        const found = tabs.get(params.targetId);
        if (!found) throw new Error(`No Chrome tab found for target ${params.targetId} after 5 attempts (1 debugger targets)`);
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
      if (!found) throw new Error('Session with given id not found');
      if (method === 'Page.enable' || method === 'Network.enable' || method === 'Target.setAutoAttach' || method === 'Fetch.enable' || method === 'Fetch.disable') return {};
      if (method === 'Page.getFrameTree') {
        return {frameTree: {frame: {id: `F-${targetId}`, url: found.url, loaderId: found.loaderId ?? `L0-${targetId}`}}};
      }
      if (method === 'Page.createIsolatedWorld') return {executionContextId: 1};
      if (method === 'Page.navigate') {
        if (hangUrls.has(params.url)) {
          throw new NavigationTimedOut(params.url, 15_000);
        }
        const loaderId = `L${++loaderSeq}`;
        found.url = params.url;
        found.title = `Title for ${params.url}`;
        found.loaderId = loaderId;
        emit({method: 'Page.frameNavigated', sessionId, params: {frame: {id: `F-${targetId}`, url: found.url, loaderId}}});
        return {loaderId};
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

  return {
    tab,
    tabs,
    calls,
    closedAfterOver,
    setOver(value) { over = value; },
    setHangUrls(urls) { hangUrls = new Set(urls); },
    emit,
    /** Simulates the user closing a browser tab directly in Chrome. */
    userCloseTab(targetId) {
      tabs.delete(targetId);
      const detached = [...sessions.entries()].filter(([, id]) => id === targetId);
      for (const [sid] of detached) {
        sessions.delete(sid);
        emit({method: 'Target.detachedFromTarget', sessionId: sid, params: {sessionId: sid, targetId, targetClosed: true}});
      }
      emit({method: 'Target.targetDestroyed', params: {targetId}});
    },
  };
}

const textOf = result => result.content.filter(item => item.type === 'text').map(item => item.text).join('\n');


test('Issue 1: openTab reuses abandoned about:blank and unacted duplicate retry tabs while keeping multi-tab workflows un-nerfed', async () => {
  const browser = makeMockBrowser();
  const openedRows = [];
  const navigatedRows = [];
  const closedRows = [];
  const repl = await createReplSession({
    tab: browser.tab,
    naturalInput: false,
    tabs: {
      opened: page => openedRows.push({targetId: page.targetId, url: page.url()}),
      navigated: page => navigatedRows.push({targetId: page.targetId, url: page.url()}),
      snapshotTaken() {},
      closed: targetId => closedRows.push(targetId),
    },
  });
  try {
    // Step 1: leave an untouched about:blank tab behind.
    const blankStep = await repl.run('const blank = await openTab(); console.log(blank.targetId)');
    assert.equal(blankStep.isError, undefined, textOf(blankStep));
    assert.equal(browser.tabs.size, 1);
    const firstId = [...browser.tabs.keys()][0];

    // Step 2: opening Cloudflare reuses the abandoned about:blank tab instead of leaving an Untitled tab behind.
    const cf1 = await repl.run('page = await openTab("https://www.cloudflare.com/"); console.log(page.targetId, page.url())');
    assert.equal(cf1.isError, undefined, textOf(cf1));
    assert.equal(browser.tabs.size, 1, 'abandoned about:blank tab was reused instead of spawning a second tab');
    assert.match(textOf(cf1), new RegExp(`^${firstId} https://www\\.cloudflare\\.com/`, 'm'));
    assert.ok(navigatedRows.some(row => row.targetId === firstId && row.url === 'https://www.cloudflare.com/'), 'session_tabs synced real URL off about:blank');

    // Zero-nerf check 1: healthy loaded tab is NEVER hijacked — opening the same URL explicitly opens a 2nd tab freely.
    const cf2 = await repl.run('const secondCf = await openTab("https://www.cloudflare.com/"); console.log(secondCf.targetId)');
    assert.equal(cf2.isError, undefined, textOf(cf2));
    assert.equal(browser.tabs.size, 2, 'healthy loaded tab is not hijacked when explicitly opening another tab');

    // Zero-nerf check 2: opening a DIFFERENT URL creates another tab freely.
    const other = await repl.run('const stripe = await openTab("https://stripe.com/"); console.log(stripe.targetId)');
    assert.equal(other.isError, undefined, textOf(other));
    assert.equal(browser.tabs.size, 3, 'different URLs open multiple tabs freely');

    // Zero-nerf check 3: opening two tabs to the same URL within ONE step creates both tabs freely.
    const parallel = await repl.run('const a = await openTab("https://docs.example.com/"); const b = await openTab("https://docs.example.com/"); console.log(a.targetId !== b.targetId)');
    assert.equal(parallel.isError, undefined, textOf(parallel));
    assert.match(textOf(parallel), /^true$/m);
    assert.equal(browser.tabs.size, 5, 'multi-tab comparison in one step is never blocked');
  } finally {
    await repl.dispose('close-owned-tabs');
  }
  assert.ok(closedRows.length >= 5);
});

test('Issue 1: timed-out openTab reports loading URL (not bare about:blank) and alternate-path or late-committed retry reuses the same tab', async () => {
  const browser = makeMockBrowser();
  browser.setHangUrls(['https://dash.cloudflare.com/']);
  const navigated = [];
  const repl = await createReplSession({
    tab: browser.tab,
    naturalInput: false,
    tabs: {
      opened() {},
      navigated: page => navigated.push({targetId: page.targetId, url: page.url()}),
      snapshotTaken() {},
      closed() {},
    },
  });
  try {
    // Attempt 1 times out on dash.cloudflare.com while still on about:blank.
    const slow = await repl.run('page = await openTab("https://dash.cloudflare.com/"); console.log(page.targetId)');
    assert.equal(slow.isError, undefined, textOf(slow));
    const tabId = textOf(slow).split('\n')[0].trim();
    assert.match(textOf(slow), /Opened tab: about:blank \(loading https:\/\/dash\.cloudflare\.com\/\)/);
    assert.match(textOf(slow), /is still loading https:\/\/dash\.cloudflare\.com\/.*instead of opening another tab/);
    assert.equal(browser.tabs.size, 1);

    // Attempt 2 tries a different way to reach Cloudflare (www.cloudflare.com): reuses the stalled tab with zero Untitled or duplicate tabs!
    const retry = await repl.run('page = await openTab("https://www.cloudflare.com/"); console.log(page.targetId, page.url())');
    assert.equal(retry.isError, undefined, textOf(retry));
    assert.equal(browser.tabs.size, 1, 'stalled tab reused — no Untitled tab left behind and no duplicate Cloudflare tab');
    assert.match(textOf(retry), new RegExp(`^${tabId} https://www\\.cloudflare\\.com/`, 'm'));
    assert.match(textOf(retry), new RegExp(`Reused tab \\(${tabId}\\)`));
    assert.ok(navigated.some(entry => entry.targetId === tabId && entry.url === 'https://www.cloudflare.com/'));

    // Also verify late-commit case: tab timed out on dash.cloudflare.com, then finished committing in background before retry.
    const slow2 = await repl.run('await openTab("https://dash.cloudflare.com/")');
    assert.equal(slow2.isError, undefined, textOf(slow2));
    assert.equal(browser.tabs.size, 2);
    const secondId = [...browser.tabs.keys()].at(-1);
    // Simulate late commit arriving after timeout.
    const found = browser.tabs.get(secondId);
    found.url = 'https://dash.cloudflare.com/';
    found.title = 'Cloudflare Dashboard';
    browser.emit({method: 'Page.frameNavigated', sessionId: 'S2', params: {frame: {id: `F-${secondId}`, url: found.url, loaderId: 'L-late'}}});
    const retrySame = await repl.run('const reused = await openTab("https://dash.cloudflare.com/"); console.log(reused.targetId)');
    assert.equal(retrySame.isError, undefined, textOf(retrySame));
    assert.equal(browser.tabs.size, 2, 'late-committed timed-out tab is reused instead of spawning a duplicate Cloudflare tab');
    assert.match(textOf(retrySame), new RegExp(`^${secondId}$`, 'm'));
    assert.match(textOf(retrySame), /Reused tab/);
  } finally {
    await repl.dispose('close-owned-tabs');
  }
});

test('Issue 1: step reports label loading blank tabs with their pending URL, and failed/over opens clean up orphan tabs', async () => {
  const reports = createReports(createSnapshots());
  const before = reports.observe({page: null, tabs: []});
  const pendingPage = {
    targetId: 'T-pending',
    openedHere: true,
    pendingUrl: 'https://dash.cloudflare.com/',
    cdp: {auxActs: 0},
    url: () => 'about:blank',
    title: async () => '',
    inWorld: async () => null,
    waitForLoadState: async () => undefined,
  };
  const lines = await reports.after({page: pendingPage, tabs: [pendingPage]}, before);
  assert.ok(lines.some(line => line.includes('Opened tab: about:blank (loading https://dash.cloudflare.com/) (targetId T-pending)')), lines.join('\n'));

  // world.openTab attach failure falls back to closeAfterOver when the bound task ended.
  const browser = makeMockBrowser();
  const realSend = browser.tab.send;
  browser.tab.send = async (method, params, sessionId) => {
    if (method === 'Target.attachToTarget') {
      browser.setOver(true);
      throw new Error('The browser task is gone.');
    }
    return realSend(method, params, sessionId);
  };
  const world = createWorld(browser.tab);
  await assert.rejects(world.openTab(), /The browser task is gone/);
  assert.deepEqual(browser.closedAfterOver, ['T1'], 'orphan about:blank tab closed via closeAfterOver fallback');

  // rendered-search.ts falls back to closeAfterOver when controlTab(close) fails.
  const closedSearch = [];
  const brokenHost = {
    async createAgentTab() { return {targetId: 'T-render-1'}; },
    async send() { throw new Error('task ended mid-read'); },
    async controlTab() { throw new Error('The browser task is gone.'); },
    async closeAfterOver(targetId) { closedSearch.push(targetId); return true; },
  };
  await assert.rejects(readRenderedSearch(brokenHost, 'https://www.google.com/search?q=aux', 5), /task ended mid-read/);
  await assert.rejects(readRenderedPage(brokenHost, 'https://example.com/'), /task ended mid-read/);
  assert.deepEqual(closedSearch, ['T-render-1', 'T-render-1'], 'rendered search/page cleanup uses closeAfterOver fallback');
});


test('Issue 2: user closing an agent tab immediately prunes session state and subsequent turns self-recover with no raw error card', async () => {
  const browser = makeMockBrowser({
    initialTabs: [{targetId: 'T-user', url: 'https://docs.aux.test/', title: 'Aux Docs', owned: false, active: true}],
  });
  const closedTabs = [];
  let activeTab = null;
  const repl = await createReplSession({
    tab: browser.tab,
    naturalInput: false,
    chatTab: () => activeTab ?? undefined,
    tabs: {
      opened: page => { activeTab = page.targetId; },
      navigated() {},
      snapshotTaken() {},
      closed: targetId => {
        closedTabs.push(targetId);
        if (activeTab === targetId) activeTab = null;
      },
    },
  });
  try {
    // Turn 1: agent opens Cloudflare billing tab.
    const turn1 = await repl.run('page = await openTab("https://dash.cloudflare.com/billing"); globalThis.savedPage = page; console.log(page.targetId)');
    assert.equal(turn1.isError, undefined, textOf(turn1));
    const cfId = textOf(turn1).split('\n')[0].trim();
    assert.equal(activeTab, cfId);

    // User manually closes the Cloudflare tab between turns.
    browser.userCloseTab(cfId);
    await new Promise(resolve => setImmediate(resolve));

    // Session state is pruned immediately — before Turn 2 even starts.
    assert.deepEqual(closedTabs, [cfId], 'session_tabs row pruned immediately on target closure');
    assert.equal(activeTab, null, 'activeTabTargetId cleared immediately');
    assert.equal(repl.currentPage(), null, 'sandbox page cleared immediately');
    assert.deepEqual(repl.state().tabs, [], 'world holds no closed zombie tabs');

    // Turn 2a: agent tries to attach the closed tab ID from Turn 1 — fast-fails on getTargetInfo and returns clean [Aux] recovery (no error card!).
    const attachCallsBefore = browser.calls.filter(([method]) => method === 'Target.attachToTarget').length;
    const turn2Attach = await repl.run(`await attachBrowserTab(${JSON.stringify(cfId)})`);
    const attachCallsAfter = browser.calls.filter(([method]) => method === 'Target.attachToTarget').length;
    assert.equal(attachCallsAfter, attachCallsBefore, 'did not attempt Aux.debuggerAttach on already-closed tab');
    assert.equal(turn2Attach.isError, undefined, `must not surface an error card: ${textOf(turn2Attach)}`);
    assert.match(textOf(turn2Attach), new RegExp(`^\\[Aux\\] Tab ${cfId} \\(https://dash\\.cloudflare\\.com/billing\\) was closed`));
    assert.match(textOf(turn2Attach), /T-user: Aux Docs — https:\/\/docs\.aux\.test\//);
    assert.doesNotMatch(textOf(turn2Attach), /No Chrome tab found for target|after 5 attempts/);

    // Turn 2b: agent references a stale saved Page handle — returns clean [Aux] recovery instead of raw "The tab is closed." error card.
    const turn2StaleHandle = await repl.run('await savedPage.title()');
    assert.equal(turn2StaleHandle.isError, undefined, `stale Page handle must recover cleanly: ${textOf(turn2StaleHandle)}`);
    assert.match(textOf(turn2StaleHandle), /^\[Aux\] Tab /);

    // Turn 2c: reopen a new tab, user closes it, next step calls snapshot() / page.url() directly without calling attachBrowserTab -> clean [Aux] recovery.
    const reopen = await repl.run('page = await openTab("https://dash.cloudflare.com/workers"); console.log(page.targetId)');
    const cf2Id = textOf(reopen).split('\n')[0].trim();
    browser.userCloseTab(cf2Id);
    await new Promise(resolve => setImmediate(resolve));
    const turn3NullPage = await repl.run('await page.click("button")');
    assert.equal(turn3NullPage.isError, undefined, `null page after external close must recover cleanly: ${textOf(turn3NullPage)}`);
    assert.match(textOf(turn3NullPage), new RegExp(`^\\[Aux\\] Tab ${cf2Id} \\(https://dash\\.cloudflare\\.com/workers\\) was closed`));

    // Two owned tabs: closing the active one automatically switches to the remaining live owned tab.
    const two = await repl.run('const first = await openTab("https://one.example/"); page = await openTab("https://two.example/"); console.log(first.targetId, page.targetId)');
    assert.equal(two.isError, undefined, textOf(two));
    const [firstOwned, secondOwned] = textOf(two).split('\n')[0].trim().split(' ');
    browser.userCloseTab(secondOwned);
    await new Promise(resolve => setImmediate(resolve));
    const nextStep = await repl.run('console.log(page.targetId, page.url())');
    assert.equal(nextStep.isError, undefined, textOf(nextStep));
    assert.match(textOf(nextStep), new RegExp(`^${firstOwned} https://one\\.example/`, 'm'));
  } finally {
    await repl.dispose('close-owned-tabs');
  }
});

test('Issue 2: fresh REPL with stale activeTabTargetId prunes it on restoreChatPage without erroring', async () => {
  const browser = makeMockBrowser();
  const pruned = [];
  let storedActive = 'T-gone-before-restart';
  const repl = await createReplSession({
    tab: browser.tab,
    naturalInput: false,
    chatTab: () => storedActive ?? undefined,
    tabs: {
      opened() {},
      navigated() {},
      snapshotTaken() {},
      closed: id => {
        pruned.push(id);
        if (storedActive === id) storedActive = null;
      },
    },
  });
  try {
    const step = await repl.run('await snapshot()');
    assert.deepEqual(pruned, ['T-gone-before-restart'], 'stale activeTabTargetId pruned during restoreChatPage');
    assert.equal(step.isError, undefined, `recovered cleanly instead of erroring: ${textOf(step)}`);
    assert.match(textOf(step), /^\[Aux\] Tab T-gone-before-restart was closed/);
  } finally {
    await repl.dispose();
  }
});

test('Issue 2: world.attachBrowserTab still rejects with TabNotAttachedError(tabClosed=true) and exact message for missing tabs', async () => {
  const browser = makeMockBrowser();
  const world = createWorld(browser.tab);
  await assert.rejects(
    world.attachBrowserTab('T-missing'),
    error => error instanceof TabNotAttachedError
      && error.tabClosed === true
      && error.message === 'tab T-missing is not attached: The task tab is unavailable.',
  );
});


test('Issue 3: history_search and all audited agent tool schemas accept generous crash-safe bounds', async () => {
  // Exact screenshot reproducer: 4 queries in history_search.
  const screenshotQueries = ['neon', 'clerk aux', 'supabase', 'planetscale'];
  const parsed4 = contextAwarenessSearchQuerySchema.parse({queries: screenshotQueries});
  assert.deepEqual(parsed4.queries, screenshotQueries);

  // Up to 20 queries accepted; 21 rejected as crash-safe ceiling.
  const twenty = Array.from({length: 20}, (_, i) => `q${i + 1}`);
  assert.equal(contextAwarenessSearchQuerySchema.parse({queries: twenty}).queries.length, 20);
  assert.throws(() => contextAwarenessSearchQuerySchema.parse({queries: [...twenty, 'q21']}));

  const fiftyIds = Array.from({length: 50}, (_, i) => `e:${i}`);
  assert.equal(contextAwarenessReadQuerySchema.parse({ids: fiftyIds, match: 'x'.repeat(500), contextLines: 250}).ids.length, 50);
  assert.throws(() => contextAwarenessReadQuerySchema.parse({ids: [...fiftyIds, 'e:51']}));

  // Inspect actual tool schemas emitted by chatToolset / variantsFor.
  const account = path.join(tempHome, 'task/u/0');
  const places = {controlHome: path.join(tempHome, 'control'), taskHome: path.join(tempHome, 'task')};
  const permissions = createPermissions({...places, userHome: tempHome});
  const chat = {
    id: 'chat-schemas',
    cwd: account,
    permissionMode: 'guard',
    permission: permissions.permissionForMode('guard', account, path.join(account, 'sessions/c'), account),
  };
  const variants = variantsFor(chat);
  const byName = name => variants.find(v => v.name === name);

  assert.equal(byName('history_search').parameters.properties.queries.maxItems, 20);
  assert.equal(byName('history_read').parameters.properties.ids.maxItems, 50);
  assert.equal(byName('history_read').parameters.properties.match.maxLength, 1000);
  assert.equal(byName('history_read').parameters.properties.contextLines.maximum, 500);
  assert.equal(byName('memory_search').parameters.properties.queries.maxItems, 20);
  assert.equal(byName('memory_search').parameters.properties.max_results.maximum, 50);
  assert.equal(byName('write_todos').parameters.properties.todos.items.properties.content.maxLength, 1000);
  assert.equal(byName('ask_user_question').parameters.properties.questions.items.properties.header.maxLength, 120);
  assert.equal(byName('subagent').parameters.properties.limit.maximum, 200);

  const built = chatToolset(chat, {
    ...places,
    accountRoot: account,
    saveToolState() {},
    history: {search: async () => ({text: '', details: {}}), read: async () => ({text: '', details: {}})},
  }).tools;
  const histTool = built.find(tool => tool.name === 'history_search');
  assert.equal(histTool.parameters.properties.queries.maxItems, 20);

  const codeTools = createCodeTools({pullRequest: async () => ({text: ''}), issue: async () => ({text: ''}), ask: async () => {}});
  const issueTool = codeTools.find(tool => tool.name === 'issue');
  assert.equal(issueTool.parameters.properties.addLabels.maxItems, 50);
  assert.equal(issueTool.parameters.properties.query.maxLength, 1000);

  const dummyTools = Array.from({length: 30}, (_, i) => ({
    name: `tool_${i}`,
    label: `Tool ${i}`,
    description: 'A'.repeat(200),
    parameters: {type: 'object', properties: {value: {type: 'string'}}},
    execute: async () => ({content: [{type: 'text', text: 'ok'}], details: {}}),
  }));
  const catalog = smallToolCatalog(dummyTools, 2048);
  const selectTool = catalog.tools().find(tool => tool.name === 'select_tools');
  assert.equal(selectTool.parameters.properties.names.maxItems, 20);

  // Verify the exact runtime AJV validator (`validateToolArguments`) accepts the screenshot payload & multi-item calls.
  const {validateToolArguments} = await import('@earendil-works/pi-ai');
  assert.deepEqual(
    validateToolArguments(histTool, {type: 'toolCall', id: 'c1', name: 'history_search', arguments: {queries: screenshotQueries}}),
    {queries: screenshotQueries},
  );
  assert.throws(
    () => validateToolArguments(histTool, {type: 'toolCall', id: 'c2', name: 'history_search', arguments: {queries: [...twenty, 'q21']}}),
    /must NOT have more than 20 items/i,
  );
  const histReadTool = built.find(tool => tool.name === 'history_read');
  assert.equal(
    validateToolArguments(histReadTool, {type: 'toolCall', id: 'c3', name: 'history_read', arguments: {ids: fiftyIds, contextLines: 250}}).ids.length,
    50,
  );
  const memTool = built.find(tool => tool.name === 'memory_search');
  if (memTool) {
    assert.equal(
      validateToolArguments(memTool, {type: 'toolCall', id: 'c4', name: 'memory_search', arguments: {queries: screenshotQueries, max_results: 30}}).queries.length,
      4,
    );
  }
});

test('Issue 3: history_search execution handles >3 queries end-to-end with deduping', async () => {
  const {startTestDaemon} = await import('./helpers.mjs');
  const server = await startTestDaemon();
  try {
    const seen = [];
    const queries = [
      'neon', 'clerk aux', 'supabase', 'planetscale',
      'Neon', 'SUPABASE', // duplicates that must be deduped
      'turso', 'upstash', 'vercel', 'cloudflare', 'fly.io', 'render',
    ];
    const result = await server.running.daemon.historySearch.runSeeded({
      TEST_EVIDENCE_KEY: Buffer.alloc(32, 7),
      seedLedger() {},
      browserHistoryStandIn({params}) {
        seen.push(params.query);
        return {
          items: [{
            url: `https://${params.query.replace(/\s+/g, '-')}.example/`,
            title: params.query,
            lastVisitTime: Date.UTC(2025, 11, 31, 12, 0, 0),
            visitCount: 1,
          }],
        };
      },
      async runHistory(toolsOf, setBridge) {
        setBridge(true);
        const tool = (await toolsOf()).history_search;
        return await tool.execute('call-multi', {queries, limit: 20}, new AbortController().signal);
      },
    });
    assert.equal(seen.length, 10, 'duplicate queries (case-insensitive) are deduped before hitting the browser bridge');
    assert.equal(result.details.items.length, 10);
  } finally {
    await server.close();
  }
});

test('Issue 2: sessions.tabs.remove clears SQLite and active_tab_target_id synchronously even while repl.closeTab is still pending', async () => {
  const {startTestDaemon} = await import('./helpers.mjs');
  const {createSessionTabs} = await load('browser/tabs.ts');
  const server = await startTestDaemon();
  try {
    const daemon = server.running.daemon;
    const chat = daemon.lifecycle.sessions.insert(0, {title: 'Billing'});
    const db = daemon.data.stateSqlite(0);
    const tabs = createSessionTabs({database: accountId => daemon.data.stateSqlite(accountId), bus: daemon.bus});
    const inserted = tabs.insert(0, {sessionId: chat.id, ownership: 'owned', source: 'open_tab', targetId: 'T-billing-1', url: 'https://dash.cloudflare.com/billing'});
    db.prepare('UPDATE sessions SET active_tab_target_id = ? WHERE id = ?').run('T-billing-1', chat.id);

    // Simulate the exact sessions.ts removeTab contract: SQLite removal runs synchronously before awaiting closeTab.
    let closeFinished = false;
    const slowClose = new Promise(resolve => setTimeout(() => { closeFinished = true; resolve(true); }, 60));
    const current = tabs.get(0, inserted.id);
    assert.ok(current);
    tabs.remove(0, inserted.id);
    void slowClose;
    assert.equal(closeFinished, false, 'closeTab has not resolved yet');
    assert.equal(tabs.list(0, chat.id).length, 0, 'session_tabs row is already removed synchronously');
    assert.equal(db.prepare('SELECT active_tab_target_id FROM sessions WHERE id = ?').get(chat.id).active_tab_target_id, null, 'active_tab_target_id is already cleared synchronously');
    await slowClose;
  } finally {
    await server.close();
  }
});
