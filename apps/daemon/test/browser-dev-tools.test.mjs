// Focused tests for browser_console, browser_network, and browser_screenshot_diff handle bridging
// (`handle: "s1"` and `target_id: "s1"` resolving chat-scoped browser_* surfaces + auto-attaching in REPL).
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {Type} from 'typebox';
import {createBrowserDevTools} from '../src/tools/browser-dev.ts';
import {withToolText} from '../src/prompts/tools.ts';
import {createOperator} from '../../../vendor/aux-daemon/computer/operator.mjs';
import {createComputerTools, RESOLVE_HANDLE} from '../../../vendor/aux-daemon/computer/tools.mjs';
import {fakeActor, renderFake} from '../../../vendor/aux-daemon/computer-harness.mjs';

test('browser_console, browser_network, and browser_screenshot_diff accept browser_* handles and auto-attach in REPL', async () => {
  const attached = new Set();
  const calls = [];
  const repl = {
    async run(code) {
      calls.push(['run', code]);
      const match = /attachBrowserTab\("([^"]+)"\)/.exec(code);
      if (match) attached.add(match[1]);
      return {text: ''};
    },
    async getConsole(opts) {
      calls.push(['console', opts]);
      if (!attached.has(opts.targetId)) return {available: false, entries: [], errorCount: 0, warningCount: 0};
      return {
        available: true, targetId: opts.targetId, url: 'https://app.example/',
        entries: [{id: 1, type: 'error', source: 'console', text: 'boom'}],
        errorCount: 1, warningCount: 0,
      };
    },
    async getNetwork(opts) {
      calls.push(['network', opts]);
      if (!attached.has(opts.targetId)) return {available: false, entries: [], failedCount: 0, capturing: false};
      return {
        available: true, targetId: opts.targetId, url: 'https://app.example/', capturing: true, failedCount: 0,
        entries: [{requestId: 'r1', method: 'GET', status: 200, type: 'fetch', ms: 12, size: 42, url: 'https://app.example/api'}],
      };
    },
    async networkAction(opts) {
      calls.push(['networkAction', opts]);
      if (!attached.has(opts.targetId)) throw new Error(`tab ${opts.targetId} is not attached`);
      return {ok: true, targetId: opts.targetId, action: opts.action};
    },
    async diffScreenshot(opts) {
      calls.push(['diff', opts]);
      if (!attached.has(opts.targetId)) throw new Error('No page is attached.');
      return {action: 'baseline', name: opts.name ?? 'default', bytes: 128, targetId: opts.targetId};
    },
  };
  const handles = new Map([['s1', 'T-surface-1'], ['s2', 'T-surface-2']]);
  const tools = Object.fromEntries(createBrowserDevTools(async () => repl, {
    resolveHandle: h => handles.get(h),
  }).map(tool => [tool.name, tool]));

  // Unknown surface handle returns actionable message without touching REPL.
  const missing = await tools.browser_console.execute('c0', {handle: 's99'});
  assert.match(missing.content[0].text, /No open browser surface "s99"/);
  assert.equal(calls.length, 0);

  // Valid handle resolves to targetId, auto-attaches once, and reads console.
  const con = await tools.browser_console.execute('c1', {handle: ' s1 '});
  assert.match(con.content[0].text, /Console on https:\/\/app\.example\/ \(1 shown, 1 errors/);
  assert.ok(attached.has('T-surface-1'));
  assert.equal(calls.filter(([kind]) => kind === 'run').length, 1);

  // Handle passed in target_id also resolves and works for network entries.
  const net = await tools.browser_network.execute('n1', {target_id: 's1'});
  assert.match(net.content[0].text, /GET 200 fetch 12ms 42B https:\/\/app\.example\/api/);

  // Unattached second handle auto-attaches on networkAction and screenshot diff.
  const throttle = await tools.browser_network.execute('n2', {handle: 's2', action: 'mocks'});
  assert.match(throttle.content[0].text, /"targetId": "T-surface-2"/);
  assert.ok(attached.has('T-surface-2'));

  attached.delete('T-surface-2');
  const diff = await tools.browser_screenshot_diff.execute('d1', {handle: 's2', action: 'baseline', name: 'hero'});
  assert.match(diff.content[0].text, /Captured screenshot baseline "hero" \(128 bytes\)/);
  assert.ok(attached.has('T-surface-2'));
});

test('RESOLVE_HANDLE survives withToolText and scopes handles strictly to their own chat', async () => {
  const SHOP = 'https://shop.example/';
  const bridge = fakeActor({[SHOP]: {title: 'Shop', nodes: {}}});
  const baseCall = bridge.call.bind(bridge);
  bridge.call = async (method, params) => {
    const res = await baseCall(method, params);
    if (method === 'createSurface') return {surface: {...res.surface, targetId: `T-${params.chat}`}};
    return res;
  };
  const operator = createOperator({bridge, render: renderFake});
  const factory = createComputerTools({
    typebox: Type,
    tools: {isReadOnlySubagent: () => false, isHeadlessSessionTrigger: () => false},
    operator,
    requestOrigins: () => [SHOP],
  });
  const chatA = factory({accountId: 0, session: {id: 'a', permissionMode: 'full-access'}}).map(tool => withToolText(tool));
  const chatB = factory({accountId: 0, session: {id: 'b', permissionMode: 'full-access'}}).map(tool => withToolText(tool));
  const openA = chatA.find(tool => tool.name === 'browser_open');
  const openB = chatB.find(tool => tool.name === 'browser_open');
  assert.equal(typeof openA[RESOLVE_HANDLE], 'function', 'withToolText preserves RESOLVE_HANDLE symbol');
  await openA.execute('oA', {url: SHOP});
  assert.equal(openA[RESOLVE_HANDLE]('s1'), 'T-chat:a');
  assert.equal(openB[RESOLVE_HANDLE]('s1'), undefined, 'chat B cannot resolve chat A handle');
});
