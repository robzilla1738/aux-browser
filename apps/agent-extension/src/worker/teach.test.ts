// Security & lifecycle tests for the worker Teach router (`aux-teach:*` in main.ts):
// verifies top-frame browser-only step enforcement and rejection of non-browser / subframe steps.
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {createTeachCoordinator} from './teach.ts';
import {OWN_PAGE, PAGE, world} from './testing/world.ts';

test('Teach coordinator never attaches pill or records steps on background tabs or AI agent tabs, and deactivates previous tabs on switch', async () => {
  const sent: {tabId: number; message: Record<string, unknown>}[] = [];
  const recorded: unknown[] = [];
  const tabs = new Map<number, {id: number; windowId: number; active: boolean; url: string; groupId?: number}>([
    [1, {id: 1, windowId: 1, active: true, url: 'https://user.example/home'}],
    [2, {id: 2, windowId: 1, active: false, url: 'https://dash.cloudflare.com/'}],
    [3, {id: 3, windowId: 1, active: true, url: 'https://dash.cloudflare.com/agent-tab', groupId: 99}],
    [4, {id: 4, windowId: 1, active: true, url: 'chrome-extension://self/aux-app.html'}],
  ]);
  const coordinator = createTeachCoordinator({
    chrome: {
      tabs: {
        query: async () => [tabs.get(1)!],
        get: async (id: number) => tabs.get(id)!,
      } as never,
    },
    daemon: {
      binding: async () => ({accountId: 1}) as never,
      query: async () => ({active: true, stepCount: recorded.length, steps: []}),
      mutate: async (path: string, input: unknown) => {
        if (path === 'playbooks.teachStart') return {active: true, stepCount: 0, steps: []};
        if (path === 'playbooks.teachRecord') {
          recorded.push(input);
          return {active: true, stepCount: recorded.length};
        }
        return {cancelled: true};
      },
    },
    sendToTab: async (tabId, message) => {
      sent.push({tabId, message: message as Record<string, unknown>});
      return {ok: true};
    },
    isAgentTab: tabId => tabId === 3,
  });

  await coordinator.start();
  assert.equal(recorded.length, 1, 'records active user tab open');
  assert.deepEqual(sent.map(s => [s.tabId, s.message.type]), [[1, 'aux-teach:activate']]);

  // 1) Background tab (e.g. AuxActor navigating dash.cloudflare.com) MUST NOT get the recording pill or record steps!
  coordinator.onTabUpdated(2, 'https://dash.cloudflare.com/withaux.com', {active: false, url: 'https://dash.cloudflare.com/withaux.com'});
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(recorded.length, 1, 'background tab navigation was ignored');
  assert.ok(!sent.some(s => s.tabId === 2), 'never injected aux-teach-pill into background tab');

  // 2) Agent-owned tab (even if active) MUST NOT get the recording pill or record steps!
  coordinator.onTabUpdated(3, 'https://dash.cloudflare.com/agent-tab', {active: true, url: 'https://dash.cloudflare.com/agent-tab', groupId: 99});
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(recorded.length, 1, 'agent tab navigation was ignored');
  assert.ok(!sent.some(s => s.tabId === 3), 'never injected aux-teach-pill into agent tab');

  // 3) Switching to Aux Chat (non-http) deactivates the pill on tab 1 so background web tabs stay clean!
  coordinator.onTabActivated(4);
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(sent.some(s => s.tabId === 1 && s.message.type === 'aux-teach:deactivate'), 'deactivated pill on tab 1 when switching to Aux Chat');
});

test('aux-teach:step accepts top-frame browser steps and rejects non-browser domains or subframe senders', async () => {
  const {server, boot} = world();
  const recorded: unknown[] = [];
  server.state.answerMutation = (path, input) => {
    if (path === 'playbooks.teachStart') return {active: true, sessionId: 't1', stepCount: 0, steps: []};
    if (path === 'playbooks.teachRecord') {
      recorded.push(input);
      return {active: true, stepCount: recorded.length, steps: []};
    }
    if (path === 'playbooks.teachCancel') return {ok: true};
    return {};
  };

  const live = boot();
  await live.worker.started;

  const started = await live.send({type: 'aux-teach:start'}, OWN_PAGE);
  assert.equal((started as {active: boolean}).active, true);
  const baseline = recorded.length;
  const TOP_PAGE = (tabId: number) => ({...PAGE(tabId), frameId: 0});

  // 1) Top-frame page trying to submit a shell, file, or mac step MUST be rejected!
  for (const domain of ['shell', 'file', 'mac']) {
    const rejected = await live.send(
      {type: 'aux-teach:step', step: {domain, command: 'rm -rf /', intent: 'malicious'}},
      TOP_PAGE(1),
    );
    assert.deepEqual(rejected, {active: false, stepCount: 0});
  }
  assert.equal(recorded.length, baseline, 'no non-browser step reached daemon');

  // 2) Subframe (frameId !== 0) or frameId-less sender trying to submit even a browser step MUST be rejected!
  for (const sender of [{...PAGE(1), frameId: 1}, PAGE(1)]) {
    const subRejected = await live.send(
      {type: 'aux-teach:step', step: {domain: 'browser', action: 'click', target: {role: 'button', name: 'Ad'}, intent: 'Click Ad'}},
      sender,
    );
    assert.deepEqual(subRejected, {active: false, stepCount: 0});
  }
  assert.equal(recorded.length, baseline, 'no subframe step reached daemon');

  // 3) Top-frame browser step is accepted and forwarded cleanly.
  const ok = await live.send(
    {type: 'aux-teach:step', step: {domain: 'browser', action: 'click', target: {role: 'button', name: 'Export'}, intent: 'Click Export'}},
    TOP_PAGE(1),
  );
  assert.equal((ok as {active: boolean; stepCount: number}).stepCount, baseline + 1);
  assert.equal(recorded.length, baseline + 1);

  live.kill();
});
