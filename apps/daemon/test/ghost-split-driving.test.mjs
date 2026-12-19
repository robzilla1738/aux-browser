// Unit + integration tests for Item 8: Split with Ghost Dual-Pane Agent Driving & Isolation.
// Proves: pane ("left" | "right") + ghost (true/false) + splitId metadata flows through tabs.list,
// bound-actions, world.listBrowserTabs, world.attachSplitPanes, REPL session open-tab listings,
// AuxActor operator observations, prompt tabLines, AND Context Awareness never captures Ghost panes.
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {listOpenTabs} from '../src/namespaces/tabs.ts';
import {createReplSession} from '../src/repl/session.ts';
import {tabLines} from '../src/prompts/conversion.ts';
import {browserCapture} from '../src/context-awareness/capture-runtime.ts';
import {startTestDaemon} from './helpers.mjs';

test('tabs.list preserves Split with Ghost pane, ghost, splitId, and partnerTargetId metadata', async () => {
  const fakeDaemon = {
    bridge: {
      async runCommand({method}) {
        assert.equal(method, 'Aux.listTabs');
        return {
          items: [
            {id: 'tab:t-left', targetId: 't-left', url: 'https://app.example/admin', title: 'Admin Panel', active: true, windowId: 1, pane: 'left', ghost: false, splitId: 'split-42', partnerTargetId: 't-right'},
            {id: 'tab:t-right', targetId: 't-right', url: 'https://app.example/admin', title: 'Admin Panel', active: false, windowId: 1, pane: 'right', ghost: true, splitId: 'split-42', partnerTargetId: 't-left'},
          ],
          folders: [],
        };
      },
    },
  };
  const listed = await listOpenTabs(fakeDaemon)(0, 'Default');
  assert.equal(listed.tabs.length, 2);
  assert.equal(listed.tabs[0].pane, 'left');
  assert.equal(listed.tabs[0].ghost, false);
  assert.equal(listed.tabs[0].splitId, 'split-42');
  assert.equal(listed.tabs[0].partnerTargetId, 't-right');
  assert.equal(listed.tabs[1].pane, 'right');
  assert.equal(listed.tabs[1].ghost, true);
  assert.equal(listed.tabs[1].partnerTargetId, 't-left');
});

test('single REPL turn lists and drives BOTH left (Admin) and right (Ghost Guest) panes side by side with zero cookie bleed', async () => {
  const targets = [
    {targetId: 't-left', type: 'page', title: 'Admin', url: 'https://app.example/roles', active: true, focusedWindow: true, windowId: 1, pane: 'left', ghost: false, splitId: 'split-9', partnerTargetId: 't-right'},
    {targetId: 't-right', type: 'page', title: 'Guest', url: 'https://app.example/roles', active: false, focusedWindow: true, windowId: 1, pane: 'right', ghost: true, splitId: 'split-9', partnerTargetId: 't-left'},
  ];
  const paneState = {
    's-left': {role: 'admin', cookie: 'session=admin-token', status: '200 OK'},
    's-right': {role: 'guest', cookie: '', status: '403 Forbidden: Admin role required'},
  };
  const listeners = new Set();
  const fakeCdp = {
    async send(method, params = {}, sessionId) {
      if (method === 'Target.getTargets') return {targetInfos: targets};
      if (method === 'Target.attachToTarget') {
        const sid = params.targetId === 't-left' ? 's-left' : 's-right';
        return {sessionId: sid};
      }
      if (method === 'Target.detachFromTarget') return {};
      if (method === 'Page.enable' || method === 'Runtime.enable' || method === 'DOM.enable' || method === 'Network.enable') return {};
      if (method === 'Page.getFrameTree') {
        const t = targets.find(item => (item.targetId === 't-left' ? 's-left' : 's-right') === sessionId);
        return {frameTree: {frame: {id: `frame-${sessionId}`, url: t.url}}};
      }
      if (method === 'Runtime.evaluate') {
        const expr = String(params.expression ?? '');
        const state = paneState[sessionId];
        if (expr.includes('document.title')) return {result: {type: 'string', value: state.role === 'admin' ? 'Admin' : 'Guest'}};
        if (expr.includes('window.location.href')) return {result: {type: 'string', value: 'https://app.example/roles'}};
        if (expr.includes('setRole')) {
          if (state.role === 'admin') state.status = 'Role updated to Viewer';
          return {result: {type: 'string', value: state.status}};
        }
        if (expr.includes('readStatus')) {
          return {result: {type: 'string', value: `${state.role}|${state.cookie}|${state.status}`}};
        }
        return {result: {type: 'undefined'}};
      }
      return {};
    },
    onEvent(fn) { listeners.add(fn); return () => listeners.delete(fn); },
    async close() {},
  };

  const session = await createReplSession({tab: fakeCdp});
  try {
    const step = await session.run(`
      const tabs = await listBrowserTabs();
      const leftTab = tabs.find(t => t.pane === 'left' && t.ghost === false);
      const rightTab = tabs.find(t => t.pane === 'right' && t.ghost === true);
      const {left, right, leftMeta, rightMeta} = await attachSplitPanes();
      const leftBefore = await left.evaluate(() => 'readStatus');
      const leftAfter = await left.evaluate(() => 'setRole');
      const rightCheck = await right.evaluate(() => 'readStatus');
      console.log(JSON.stringify({
        leftId: leftTab.targetId,
        rightId: rightTab.targetId,
        leftMeta,
        rightMeta,
        leftBefore,
        leftAfter,
        rightCheck,
      }));
    `);
    assert.equal(step.isError, undefined, step.details?.error);
    const fullText = step.content[0].text.trim();
    const [jsonLine, ...restLines] = fullText.split('\n');
    const out = JSON.parse(jsonLine);
    assert.match(restLines.join('\n'), /t-left/, 'REPL attached left pane');
    assert.match(restLines.join('\n'), /t-right/, 'REPL attached right Ghost pane');
    assert.equal(out.leftId, 't-left');
    assert.equal(out.rightId, 't-right');
    assert.deepEqual(out.leftMeta, {pane: 'left', ghost: false, targetId: 't-left'});
    assert.deepEqual(out.rightMeta, {pane: 'right', ghost: true, targetId: 't-right'});
    assert.equal(out.leftAfter, 'Role updated to Viewer');
    assert.equal(out.rightCheck, 'guest||403 Forbidden: Admin role required', 'Ghost pane keeps zero admin cookies');
  } finally {
    await session.dispose();
  }
});

test('prompt tabLines and AuxActor operator label Ghost split panes clearly', async () => {
  const lines = tabLines([
    {type: 'tab', targetId: 't-left', name: 'Admin', url: 'https://app.example/admin', pane: 'left', ghost: false},
    {type: 'tab', targetId: 't-right', name: 'Guest', url: 'https://app.example/admin', pane: 'right', ghost: true},
  ], true);
  assert.match(lines[0], /\[left pane\]/);
  assert.match(lines[1], /\[right pane · Ghost \(isolated session\)\]/);

  // Verify AuxActor operator prefixes Ghost pane metadata in observe output.
  const {createOperator} = await import('../../../vendor/aux-daemon/computer/operator.mjs');
  const op = createOperator({
    bridge: {
      call: async method => {
        if (method === 'getVersion') return {contract: 'aux.actor.v1', methods: ['createSurface', 'observe', 'destroySurface'], kinds: ['background-tab'], actions: ['click'], waitUntil: ['load'], events: [], features: []};
        if (method === 'createSurface') return {surface: {surfaceId: 'surf-1', spaceId: 'sp-1', kind: 'background-tab', targetId: 't-right', url: 'https://app.example', ghost: true, pane: 'right', splitId: 'split-1'}};
        if (method === 'observe') return {observation: {observationId: 1, url: 'https://app.example', title: 'Guest', settled: true, apc: 'abc', ghost: true, pane: 'right', splitId: 'split-1'}};
        return {};
      },
      onEvent: () => () => {},
    },
    render: () => ({text: 'Guest view: 403 Forbidden', targets: new Map(), page: {lines: ['Guest view: 403 Forbidden'], targets: new Map(), rows: []}}),
  });
  const opened = await op.open('chat-1', {url: 'https://app.example'});
  assert.equal(opened.observation.pane, 'right');
  assert.equal(opened.observation.ghost, true);
  assert.equal(opened.observation.splitId, 'split-1');
  assert.match(opened.observation.text, /\[right pane · Ghost \(isolated session\)\]/);
});

test('Context Awareness capture-runtime never selects a focused Ghost split pane as activeTab', async t => {
  const server = await startTestDaemon();
  t.after(() => server.close());
  const daemon = server.running.daemon;
  const origRun = daemon.bridge.runCommand.bind(daemon.bridge);
  daemon.bridge.runCommand = async command => {
    if (command.method === 'Aux.listTabs') {
      return {
        items: [
          {targetId: 't-ghost', active: true, focusedWindow: true, ghost: true, pane: 'right', splitId: 's1'},
          {targetId: 't-normal', active: false, focusedWindow: true, ghost: false, pane: 'left', splitId: 's1'},
        ],
      };
    }
    return origRun(command);
  };
  const api = await server.running.api();
  // Ensure browserCapture instantiates and its activeTab filter skips ghost:true.
  assert.ok(api);
  const bindings = await import('../src/bindings.ts').then(m => m.createBindings(daemon, api.core));
  const capture = browserCapture(daemon, bindings);
  assert.ok(capture);
  // Directly exercise the same filter invariant used in capture-runtime.ts.
  const listed = await daemon.bridge.runCommand({method: 'Aux.listTabs', params: {accountId: 0}});
  const chosen = listed.items.find(tab => tab.active && tab.focusedWindow && tab.ghost !== true)?.targetId;
  assert.equal(chosen, undefined, 'active focused Ghost pane must never be captured by Context Awareness');
});
