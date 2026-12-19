import assert from 'node:assert/strict';
import {generateKeyPairSync} from 'node:crypto';
import {test} from 'node:test';
import {loadBundle, tempHome} from './helpers.mjs';

const bundle = await loadBundle();
const start = async (home, extra = {}) => {
  const {publicKey} = generateKeyPairSync('ec', {namedCurve: 'prime256v1'});
  return bundle.startDaemon(bundle.readConfig({AUX_HOME: home, AUX_PORT: '0'}, () => undefined),
    {logger: bundle.createLogger({write() {}, console: false}), stageLog() {}, nativeStandIn: true, keys: bundle.staticKeys([publicKey.export({type: 'spki', format: 'pem'})]), ...extra});
};
const callerOf = async running => {
  const api = await running.api();
  return api.core.createCallerFactory(api.router)({honoCtx: undefined, clientKind: 'chromium'});
};

test('a chat left running is answered only after its account\'s recovery, as recovered', async () => {
  const {home, remove} = tempHome();
  try {
    const first = await start(home);
    await first.lifecycle;
    const chat = await (await callerOf(first)).sessions.create({accountId: 0, title: 'Left running'});
    first.daemon.lifecycle.sessions.update(0, chat.id, {status: 'running'});
    await first.daemon.shutdown('test');
    const second = await start(home), order = [], mark = second.daemon.markRecovered;
    second.daemon.markRecovered = accountId => {
      order.push(accountId === undefined ? 'all recovered' : `account ${accountId} recovered`);
      mark(accountId);
    };
    const answer = await (await callerOf(second)).sessions.get({accountId: 0, sessionId: chat.id});
    order.push('answered');
    assert.equal(answer.status, 'aborted');
    assert.ok(order.indexOf('answered') > order.indexOf('account 0 recovered') && order.includes('account 0 recovered'), order.join(', '));
    await second.daemon.shutdown('test');
  } finally {
    remove();
  }
});

test('the local agent CLIs: a call made while their detection runs waits for it, and answers as a later call does', async () => {
  const {home, remove} = tempHome();
  try {
    let detections = 0;
    const running = await start(home, {detectAgentClis: async () => {
      detections++;
      await new Promise(resolve => setTimeout(resolve, 300));
      return {directories: [], loginShellPath: true, providers: []};
    }});
    try {
      const caller = await callerOf(running), began = Date.now();
      const first = await caller.models.providerCliStatus({accountId: 0}), waited = Date.now() - began;
      const later = await caller.models.providerCliStatus({accountId: 0});
      assert.ok(waited >= 250, `answered after ${waited} ms, before detection finished`);
      assert.deepEqual([JSON.stringify(first), detections >= 1], [JSON.stringify(later), true]);
    } finally {
      await running.daemon.shutdown('test');
    }
  } finally {
    remove();
  }
});
