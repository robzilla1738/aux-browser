import assert from 'node:assert/strict';
import {test} from 'node:test';
import {startTestDaemon} from './helpers.mjs';
import {contextStores, useEvidenceKeySource} from '../src/context-awareness/stores.ts';
import {comprehensionHelpers, replayContextAwarenessWindow as replay, runContextAwarenessComprehension as comprehend} from '../src/context-awareness/comprehension.ts';

async function fixture(t) {
  const server = await startTestDaemon();
  t.after(() => server.close());
  const {daemon} = server.running, bindings = await (await server.running.api()).bindings();
  let keyAvailable = true;
  useEvidenceKeySource(daemon, () => {
    if (!keyAvailable) throw Error('synthetic evidence key unavailable');
    return Buffer.alloc(32, 11);
  });
  bindings.settings(0).set('contextAwareness', value => ({...value, enabled: true, summaryModel: {provider: 'fixture', modelId: 'fixture', thinkingLevel: 'off', fastMode: false}}));
  const stores = contextStores(daemon, bindings), db = daemon.data.ledgerSqlite(0);
  for (const [targetId, content] of [['fixture-1', 'Synthetic diagnostic page one.'], ['fixture-2', 'Synthetic diagnostic page two.']])
    await stores.write.recordCapture({accountId: 0, targetId, url: `https://diagnostic.example/${targetId}`, title: 'Synthetic diagnostic', content, shape: 'text', captureMs: 1, trigger: 'navigation'}, {shouldCommit: () => true});
  return {daemon, bindings, stores, db, lockKey() {keyAvailable = false; stores.keys.clear(0);}};
}

test('verification rereads authenticated frame bytes instead of trusting a warm plaintext cache', async t => {
  const {stores, db} = await fixture(t);
  const sealed = await stores.evidence.sealContextAwarenessFrames(0, Date.now() + 2 * 60 * 60 * 1000);
  assert.ok(sealed.frames > 0);
  const events = db.prepare('SELECT id FROM context_awareness_events').all();
  await stores.evidence.readEventContent(0, events.map(row => row.id));
  const frame = db.prepare('SELECT id, content FROM context_awareness_frames LIMIT 1').get();
  const damaged = Buffer.from(frame.content); damaged[damaged.length - 1] ^= 1;
  db.prepare('UPDATE context_awareness_frames SET content = ? WHERE id = ?').run(damaged, frame.id);
  const ids = db.prepare('SELECT id FROM context_awareness_blobs WHERE frame_id = ? ORDER BY id').all(frame.id).map(row => row.id);
  const report = await stores.evidence.verifyContextAwarenessStore(0, {all: true});
  assert.deepEqual(report.mismatched.sort(), ids);
  assert.equal(report.checked, 2);
  assert.deepEqual(Object.keys(report).sort(), ['checked', 'framed', 'inline', 'mismatched']);
  assert.doesNotMatch(JSON.stringify(report), /Synthetic diagnostic page/);
});

test('verification identifies one corrupt inline blob, while unavailable evidence keys remain errors', async t => {
  const {stores, db, lockKey} = await fixture(t);
  const blob = db.prepare('SELECT id, content FROM context_awareness_blobs ORDER BY id LIMIT 1').get();
  const damaged = Buffer.from(blob.content); damaged[12] ^= 1;
  db.prepare('UPDATE context_awareness_blobs SET content = ? WHERE id = ?').run(damaged, blob.id);
  const report = await stores.evidence.verifyContextAwarenessStore(0, {all: true});
  assert.deepEqual(report.mismatched, [blob.id]);
  assert.equal(report.checked, 2);
  lockKey();
  await assert.rejects(stores.evidence.verifyContextAwarenessStore(0, {all: true}), /synthetic evidence key unavailable/);
});

for (const change of ['disable', 'clear']) test(`replay does not send captures when ${change} occurs during briefing preparation`, async t => {
  const {daemon, bindings, stores, db} = await fixture(t);
  const original = comprehensionHelpers(daemon, bindings), at = db.prepare('SELECT occurred_at FROM context_awareness_events LIMIT 1').get().occurred_at;
  let changed = false, calls = 0;
  const helpers = {...original, contentOf: accountId => {
    const contentOf = original.contentOf(accountId);
    return async (...args) => {
      const content = await contentOf(...args);
      if (!changed) {
        changed = true;
        if (change === 'clear') stores.write.bumpDeletionEpoch(accountId);
        else bindings.settings(accountId).set('contextAwareness', value => ({...value, enabled: false}));
      }
      return content;
    };
  }};
  const models = {quickModel: async () => undefined, models: async () => ({
    resolve: async () => ({model: {id: 'fixture', provider: 'fixture'}}),
    streamSimple() {calls++; throw Error('stale synthetic inference reached');},
  })};
  assert.equal(await replay(daemon, bindings, 0, at, false, helpers, models), null);
  assert.equal(calls, 0);
  assert.equal(db.prepare('SELECT count(*) AS n FROM context_awareness_summaries').get().n, 0);
});

for (const phase of ['model selection', 'stream lookup', 'repair']) for (const change of ['disable', 'clear'])
test(`replay rechecks ${change} during ${phase}`, async t => {
  const {daemon, bindings, stores, db} = await fixture(t);
  const at = db.prepare('SELECT occurred_at FROM context_awareness_events LIMIT 1').get().occurred_at;
  const revoke = () => {
    if (change === 'clear') stores.write.bumpDeletionEpoch(0);
    else bindings.settings(0).set('contextAwareness', value => ({...value, enabled: false}));
  };
  let lookups = 0, calls = 0;
  const registry = {
    resolve: async () => {
      if (phase === 'model selection') revoke();
      return {model: {id: 'fixture', provider: 'fixture'}};
    },
    streamSimple() {
      calls++;
      assert.equal(phase, 'repair', 'revoked evidence must not reach the model');
      return {result: async () => {
        revoke();
        return {role: 'assistant', content: [], stopReason: 'stop'};
      }};
    },
  };
  const models = {quickModel: async () => undefined, models: async () => {
    if (++lookups === 2 && phase === 'stream lookup') revoke();
    return registry;
  }};
  assert.equal(await replay(daemon, bindings, 0, at, false, undefined, models), null);
  assert.equal(calls, phase === 'repair' ? 1 : 0);
  assert.equal(db.prepare('SELECT count(*) AS n FROM context_awareness_summaries').get().n, 0);
});

test('disabling during a queued briefing leaves its job pending without consuming an attempt', async t => {
  const {daemon, bindings, db} = await fixture(t);
  const at = db.prepare('SELECT occurred_at FROM context_awareness_events LIMIT 1').get().occurred_at;
  const original = comprehensionHelpers(daemon, bindings);
  const helpers = {...original, contentOf: accountId => async (...args) => {
    const content = await original.contentOf(accountId)(...args);
    bindings.settings(accountId).set('contextAwareness', value => ({...value, enabled: false}));
    return content;
  }};
  const models = {models: async () => {throw Error('revoked evidence must not reach model selection');}, quickModel: async () => undefined};
  const result = await comprehend(daemon, bindings, 0, helpers, {now: () => Math.floor(at / 600_000) * 600_000 + 606_000, models});
  assert.equal(result.gated, 'disabled');
  assert.equal(result.failed + result.retried + result.skipped + result.completed, 0);
  const jobs = db.prepare('SELECT status, attempt_count FROM context_awareness_summaries').all();
  assert.equal(jobs.length, 1);
  assert.deepEqual({...jobs[0]}, {status: 'pending', attempt_count: 0});
});
