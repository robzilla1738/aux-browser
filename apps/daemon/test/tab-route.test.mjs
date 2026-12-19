import assert from 'node:assert/strict';
import {test} from 'node:test';

const {tabCloseRoute, tabClosed} = await import('../src/lifecycle/tab-route.ts');
const {runOwnedBrowserAction, WINDOW_REQUIRED} = await import('../src/browser/bound-actions.ts');
// HT-8's exec chat's binding, as his state.db held it.
const BINDING = {profileId: '4a75a5ce-0920-4826-a1f4-1fef8aa1b6a4', browserMode: 'default', windowId: 673559534, anchorTargetId: 'BCAC08B7350C7B11498AC09F28EF63BC'};
const close = {method: 'Aux.controlTab', params: {action: 'close', targetId: '41134BAF447E77C92AD0E45643C35E8A'}};
const worker = () => {
  const sent = [];
  return {sent, send: async (command, route) => (sent.push({command, route}), command.method === 'Aux.getBrowserActionContext' ? {accountId: 0, profileId: BINDING.profileId} : {closed: true})};
};

test('the close goes to the chat\'s window, and the bound path takes it', async () => {
  assert.deepEqual(tabCloseRoute(0, BINDING), {accountId: 0, profileId: BINDING.profileId, browserMode: 'default', windowId: 673559534});
  const {sent, send} = worker();
  assert.equal(tabClosed(await runOwnedBrowserAction(null, close, tabCloseRoute(0, BINDING), send)), true);
  const wrapped = sent.at(-1);
  assert.equal(wrapped.command.method, 'Aux.runBoundBrowserAction');
  assert.equal(wrapped.command.params.context.windowId, 673559534);
  assert.deepEqual(wrapped.command.params.command, close);
});

test('without the window, the bound path refuses the close (the purge before 579)', async () => {
  const {send} = worker();
  await assert.rejects(runOwnedBrowserAction(null, close, {accountId: 0, profileId: BINDING.profileId, browserMode: 'default'}, send), {message: WINDOW_REQUIRED});
});

test('no profile, no close; only the browser\'s "closed" counts', () => {
  assert.equal(tabCloseRoute(0, null), undefined);
  assert.equal(tabCloseRoute(0, {browserMode: 'default', windowId: 3}), undefined);
  assert.deepEqual(tabCloseRoute(0, {profileId: 'P'}), {accountId: 0, profileId: 'P', browserMode: 'default'});
  assert.equal(tabClosed({closed: true}), true);
  assert.equal(tabClosed({}), false);
  assert.equal(tabClosed(undefined), false);
});
