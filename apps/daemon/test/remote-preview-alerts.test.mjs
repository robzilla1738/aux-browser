import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {test} from 'node:test';
import {createPreviewAlerts} from '../src/remote/preview-alerts.ts';

test('a Project preview alert admits one paired device, and opens only the verified server that became ready', async () => {
  const following = new Map(), claims = [], notifications = [], revocations = [];
  const selected = {accountId: 0, deviceId: 'phone', scope: 'current', generation: 10}, other = {...selected, deviceId: 'other'};
  const ready = randomUUID(), revoked = new Set(), registrationId = randomUUID();
  let advertised = {id: 'process/1', readyURL: 'http://localhost:3000/check?q=1#ok'};
  let moment = 1_000;
  function service() {
    return createPreviewAlerts({
      approved: pair => pair.scope === 'current' && pair.generation === 10 && !revoked.has(pair.deviceId),
      project: (_account, chat) => ({config: 'Project', build: 'Project', elsewhere: 'Other Project'})[chat],
      preview: async (_account, chat, id) => chat === 'build' && id === ready ? advertised : undefined,
      read: account => following.get(account) ?? [],
      edit: (account, update) => following.set(account, update(following.get(account) ?? [])),
      post: async (_account, message, current) => {
        assert.ok(current());
        if (message.action === 'claim') claims.push(message);
        else if (message.action === 'notify') notifications.push(message);
        else revocations.push(message);
      },
      now: () => moment,
    });
  }
  let alerts = service();
  const follow = {action: 'follow', accountId: 0, sessionId: 'config', registrationId};
  await assert.rejects(alerts.call({...selected, generation: 9}, follow), /not paired/);
  await assert.rejects(alerts.call(selected, {...follow, sessionId: 'unknown'}), /available Project/);
  await alerts.call(selected, follow);
  await assert.rejects(alerts.call(other, follow), /belongs to another Project or device/);
  await assert.rejects(alerts.call(selected, {...follow, sessionId: 'elsewhere'}), /belongs to another Project or device/);
  assert.deepEqual(claims, [{action: 'claim', registrationId}]);

  alerts.stop();
  alerts = service(); // The Mac restarted. Its paired Project subscription remains.
  await alerts.ready(0, 'elsewhere', ready);
  await alerts.ready(0, 'build', randomUUID());
  assert.deepEqual(notifications, []);
  await alerts.ready(0, 'build', ready);
  await alerts.ready(0, 'build', ready);
  assert.deepEqual(notifications, [{action: 'notify', registrationId, noticeId: ready}]);
  const open = {action: 'open', accountId: 0, registrationId, noticeId: ready};
  assert.deepEqual(await alerts.call(other, open), {available: false});
  assert.deepEqual(await alerts.call(selected, {...open, noticeId: randomUUID()}), {available: false});
  assert.deepEqual(await alerts.call(selected, open), {available: true, projectId: 'Project', sessionId: 'build', preview: advertised});
  advertised = {...advertised, id: 'replacement/2'};
  assert.deepEqual(await alerts.call(selected, open), {available: false});
  advertised = {...advertised, id: 'process/1'};
  moment += 31 * 60_000;
  assert.deepEqual(await alerts.call(selected, open), {available: false});
  revoked.add('phone');
  alerts.revoke(0, 'phone');
  await assert.rejects(alerts.call(selected, open), /not paired/);
  assert.deepEqual(following.get(0), []);
  assert.deepEqual(revocations, [{action: 'revoke', registrationId}]);
});

test('new ready notices wait for an in-flight push so an older alert cannot replace a newer one', async () => {
  const pair = {accountId: 0, deviceId: 'phone', scope: 'current', generation: 1}, id = randomUUID();
  const first = randomUUID(), second = randomUUID(), sent = [];
  let rows = [], admitFirst, firstStarted;
  const sending = new Promise(resolve => { admitFirst = resolve; });
  const started = new Promise(resolve => { firstStarted = resolve; });
  const alerts = createPreviewAlerts({
    approved: () => true, project: () => 'Project', preview: async () => ({id: 'process'}),
    read: () => rows, edit: (_account, update) => { rows = update(rows); },
    post: async (_account, request) => {
      if (request.action !== 'notify') return;
      if (request.noticeId === first) {
        firstStarted();
        await sending;
      }
      sent.push(request.noticeId);
    },
  });
  await alerts.call(pair, {action: 'follow', accountId: 0, sessionId: 'chat', registrationId: id});
  const firstDelivery = alerts.ready(0, 'chat', first);
  await started;
  const secondDelivery = alerts.ready(0, 'chat', second);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(sent, []);
  admitFirst();
  await Promise.all([firstDelivery, secondDelivery]);
  assert.deepEqual(sent, [first, second]);
});
