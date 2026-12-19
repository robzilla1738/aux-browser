import assert from 'node:assert/strict';
import {test} from 'node:test';

const {askFirstCard, askFirstWaiting, createBoundCdp} = await import('../src/browser/bound-actions.ts');

test('a chat is waiting while any of its cards is open, and only that chat', () => {
  assert.equal(askFirstWaiting('0:c1'), false);
  const first = askFirstCard('0:c1'), second = askFirstCard('0:c1');
  assert.equal(askFirstWaiting('0:c1'), true);
  assert.equal(askFirstWaiting('0:c2'), false);
  assert.equal(askFirstWaiting(undefined), false);
  first();
  first();
  assert.equal(askFirstWaiting('0:c1'), true, 'one card still open even if release is called twice');
  second();
  assert.equal(askFirstWaiting('0:c1'), false);
});

test('BoundCdp.close detaches all attached root sessions and clears listeners without sending extra commands', async () => {
  const commands = [], detached = [];
  let unsubscribed = false;
  const bridge = {
    async runCommand({method}) {
      commands.push(method);
      if (method === 'Aux.getBrowserActionContext') return {accountId: 0, profileId: 'Default', browserContextId: 'ctx', cookieBindingEpoch: '1', cookieRestoreEpoch: '1', hasAccountSession: false, windowId: 7};
      if (method === 'Aux.debuggerAttach') return {sessionId: 'root-session-1'};
      return {closed: true};
    },
    listConnectedProfiles: () => [{profileId: 'Default', connectionId: 'conn-1'}],
    onBrowserActionEvent: () => () => { unsubscribed = true; },
  };
  const cdp = await createBoundCdp({bridge, accountId: 0, profileId: 'Default', chatId: 'chat-close', windowId: 7});
  cdp.onEvent(event => {
    if (event.method === 'Target.detachedFromTarget') detached.push(event);
  });
  await cdp.send('Target.attachToTarget', {targetId: 'T1'});
  await cdp.close();
  assert.equal(unsubscribed, true);
  assert.deepEqual(detached, [{method: 'Target.detachedFromTarget', params: {sessionId: 'root-session-1'}, sessionId: 'root-session-1'}]);
  assert.equal(commands.filter(method => method === 'Aux.debuggerCloseTask').length, 1);
  // Adding a listener after close is a no-op.
  cdp.onEvent(() => assert.fail('listener added after close must not run'));
});
