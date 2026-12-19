import assert from 'node:assert/strict';
import {test} from 'node:test';
import {
  createAgentCursor,
  cursorActionFromCdp,
  isInjectableCursorUrl,
  parseCursorAction,
  type CursorTabInfo,
  type CursorWindowInfo,
} from './agent-cursor.ts';
import {CONTENT_FEATURES} from './main.ts';
import {createRelay, EMPTY_RELAY, type RelayState} from './relay.ts';
import {createLease} from './lease.ts';
import type {Slot} from './state.ts';
import type {AgentCursorMessage} from '../content/agent-cursor.ts';
import {PAGE, world} from './testing/world.ts';

function slotOf<T>(initial: T): Slot<T> {
  let value = initial;
  return {
    read: async () => value,
    update: async fn => (value = fn(value)),
  };
}

function makeHarness(tabsList: CursorTabInfo[], windowsList: CursorWindowInfo[], zooms: Record<number, number> = {}) {
  const tabs = new Map(tabsList.map(tab => [tab.id!, {...tab}]));
  const sent: {tabId: number; message: AgentCursorMessage}[] = [];
  const coreInjected: number[] = [];
  let getTabCalls = 0;
  let getWindowsCalls = 0;

  const cursor = createAgentCursor({
    async sendToTab(tabId, message) {
      sent.push({tabId, message});
      return {ok: true};
    },
    async ensureCore(tabId) {
      coreInjected.push(tabId);
    },
    async getTab(tabId) {
      getTabCalls += 1;
      return tabs.get(tabId);
    },
    async getWindows() {
      getWindowsCalls += 1;
      return windowsList.map(win => ({...win}));
    },
    async getActiveTab(windowId) {
      return [...tabs.values()].find(tab => tab.windowId === windowId && tab.active);
    },
    async getZoom(tabId) {
      return zooms[tabId] ?? 1;
    },
  });

  return {
    cursor,
    sent,
    coreInjected,
    counts: () => ({getTabCalls, getWindowsCalls}),
  };
}

test('createAgentCursor is a zero-IPC no-op across actions, handleTargetCommand, and aroundScreenshot', async () => {
  const h = makeHarness(
    [{id: 1, windowId: 10, active: true, url: 'https://appstoreconnect.apple.com/apps/1'}],
    [{id: 10, focused: true, state: 'normal'}],
    {1: 1.25},
  );

  await h.cursor.send(1, {kind: 'click', x: 300, y: 200});
  assert.equal(h.cursor.isShown(1), false);
  assert.deepEqual(
    await h.cursor.handleTargetCommand({targetId: 'target-1', kind: 'click', x: 200, y: 150}, async () => 'target-1'),
    {ok: true, shown: false},
  );
  assert.deepEqual(
    await h.cursor.handleTargetCommand({targetId: 'target-1', kind: 'suspend'}, async () => 'target-1'),
    {ok: true, shown: false},
  );
  const shot = await h.cursor.aroundScreenshot(1, async () => 'shot-bytes');
  assert.equal(shot, 'shot-bytes');
  assert.deepEqual(h.sent, [], 'zero tab cursor messages ever sent');
  assert.deepEqual(h.coreInjected, [], 'zero core.js script injections triggered');
  assert.deepEqual(h.counts(), {getTabCalls: 0, getWindowsCalls: 0}, 'zero tab/window metadata IPC');
  assert.equal(isInjectableCursorUrl('chrome://settings'), false);
  assert.equal(isInjectableCursorUrl('https://example.com'), true);
});

test('relay dispatches CDP actions and Page.captureScreenshot directly with zero cursor IPC or suspend overhead', async () => {
  const cdpCalls: string[] = [];
  const relay = createRelay({
    state: slotOf<RelayState>(EMPTY_RELAY),
    lease: createLease({uuid: () => 'lease-1', isServiceWorker: true}),
    uuid: () => 'session-1',
    now: () => 1000,
    tabOfTarget: async () => 5,
    hasTab: async () => true,
    attach: async () => {},
    detach: async () => {},
    send: async (_source, method) => {
      cdpCalls.push(method);
      if (method === 'Page.captureScreenshot') return {data: 'BASE64'};
      return {};
    },
    isPicking: () => false,
    validate: undefined,
    emit: () => true,
  });

  const signal = new AbortController().signal;
  await relay.run('task-1', {}, 'Aux.debuggerAttach', {targetId: 't-5'}, signal);
  await relay.run('task-1', {}, 'Aux.debuggerDispatch', {
    sessionId: 'session-1',
    method: 'Input.dispatchMouseEvent',
    params: {type: 'mousePressed', x: 420, y: 260, button: 'left', clickCount: 1},
  }, signal);
  const shot = await relay.run('task-1', {}, 'Aux.debuggerDispatch', {
    sessionId: 'session-1',
    method: 'Page.captureScreenshot',
    params: {format: 'png'},
  }, signal);
  assert.deepEqual(shot, {data: 'BASE64'});
  await relay.run('task-1', {}, 'Aux.debuggerDetach', {sessionId: 'session-1'}, signal);
  assert.deepEqual(cdpCalls, ['Aux.beginDownloads', 'Input.dispatchMouseEvent', 'Page.captureScreenshot']);
});

test('worker Aux.agentCursor is an instant no-op and refuses agent-cursor content script injection', async () => {
  assert.equal(CONTENT_FEATURES.includes('agent-cursor'), false, 'agent-cursor removed from CONTENT_FEATURES');
  const {browser, boot} = world();
  const life = boot();
  await life.worker.started;
  const reply = await life.command(91, 'Aux.agentCursor', {targetId: 'target-1', kind: 'click', x: 100, y: 200});
  assert.deepEqual(reply?.result, {ok: true, shown: false});
  assert.deepEqual(browser.tabMessages, [], 'Aux.agentCursor sends zero messages to web tabs');
  assert.deepEqual(browser.injected, [], 'Aux.agentCursor injects zero content scripts');
  const loadReply = await life.send({type: 'aux-content:load', feature: 'agent-cursor'}, PAGE(1));
  assert.deepEqual(loadReply, {ok: false, error: 'Unknown content feature.'});
});

test('cursorActionFromCdp and parseCursorAction normalize every supported browser event cleanly', () => {
  assert.deepEqual(
    cursorActionFromCdp('Input.dispatchMouseEvent', {type: 'mousePressed', x: 10, y: 20, button: 'right', clickCount: 2}),
    {kind: 'press', x: 10, y: 20, button: 'right', clickCount: 2},
  );
  assert.deepEqual(
    cursorActionFromCdp('Input.dispatchMouseEvent', {type: 'mouseWheel', x: 10, y: 20, deltaX: 0, deltaY: 180}),
    {kind: 'scroll', x: 10, y: 20, deltaX: 0, deltaY: 180},
  );
  assert.deepEqual(cursorActionFromCdp('Input.insertText', {text: 'hello'}), {kind: 'type'});
  assert.deepEqual(cursorActionFromCdp('Page.navigate', {url: 'https://example.com'}), {kind: 'navigate'});
  assert.equal(cursorActionFromCdp('Runtime.evaluate', {expression: '1+1'}), null);

  assert.deepEqual(
    parseCursorAction({targetId: 't1', kind: 'focus', x: 55, y: 66, animate: false}),
    {action: {kind: 'focus', x: 55, y: 66}, animate: false},
  );
  assert.equal(parseCursorAction({targetId: 't1', kind: 'click'}), null, 'click without coordinates rejected');
});
