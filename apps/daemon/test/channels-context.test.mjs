import assert from 'node:assert/strict';
import {existsSync} from 'node:fs';
import path from 'node:path';
import {after, test} from 'node:test';
import {REPO, startTestDaemon} from './helpers.mjs';

const server = await startTestDaemon(), api = await server.running.api(), bindings = await api.bindings();
const caller = api.core.createCallerFactory(api.router)({honoCtx: undefined, clientKind: undefined});
const A = {accountId: 0};
const store = (await import(path.join(REPO, 'vendor/aux-daemon/stores/channels.mjs'))).create(bindings);
after(() => server.close());

const ID = '6f1c2a3b-4d5e-4f60-8a7b-9c0d1e2f3a4b';

test('channels: a stored connection is listed without secrets; its policy, principals and pairing requests are read and changed; removing it deletes it', async () => {
  assert.deepEqual(await caller.channels.connections.list(A), []);
  store.insertConnection(0, {id: ID, platform: 'telegram', displayName: 'Family bot', configJson: {platform: 'telegram', projectId: null}});
  const [listed] = await caller.channels.connections.list(A);
  assert.deepEqual([listed.id, listed.platform, listed.displayName, listed.status, listed.pendingPairingCount, 'configJson' in listed], [ID, 'telegram', 'Family bot', 'disconnected', 0, false]);
  const byConnection = {...A, connectionId: ID};
  const policy = await caller.channels.policies.get(byConnection);
  assert.equal(policy.dm.access, 'pairing', 'the default policy');
  await caller.channels.policies.update({...byConnection, policy: {...policy, dm: {access: 'everyone'}}});
  assert.equal((await caller.channels.policies.get(byConnection)).dm.access, 'everyone');
  store.upsertPrincipal(0, {connectionId: ID, senderId: '42', displayName: 'Mum'});
  await caller.channels.principals.update({...byConnection, senderId: '42', canApprovePairing: true});
  const [principal] = await caller.channels.principals.list(byConnection);
  assert.deepEqual([principal.senderId, principal.displayName, principal.canApprovePairing, principal.avatarUrl], ['42', 'Mum', true, null]);
  await caller.channels.principals.remove({...byConnection, senderId: '42'});
  assert.deepEqual([await caller.channels.principals.list(byConnection), await caller.channels.pairing.list(byConnection)], [[], []]);
  assert.deepEqual(await caller.channels.connections.remove(byConnection), {success: true});
  assert.deepEqual(await caller.channels.connections.list(A), []);
});

test('channels from Settings with no network: a token that cannot be checked is refused first; an unknown connection is not found; a known one changes, and restarting it without a stored token fails', async () => {
  // Nothing may leave the process: the platform's check is refused.
  const realFetch = globalThis.fetch;
  globalThis.fetch = async url => { throw new Error(`network request to ${new URL(String(url)).origin} refused`); };
  try {
    const telegram = {...A, platform: 'telegram', projectId: null, botToken: '123456:abcdefghijklmnopqrst'};
    await assert.rejects(caller.channels.connections.create(telegram), {code: 'BAD_REQUEST', message: /^Telegram bot credential check failed: network request to https:\/\/api\.telegram\.org refused$/});
    await assert.rejects(caller.channels.connections.restart({...A, connectionId: ID}), {code: 'NOT_FOUND', message: 'Connection not found'});
    await assert.rejects(caller.channels.connections.update({...A, connectionId: ID, enabled: false}), {code: 'NOT_FOUND', message: 'Connection not found'});
    store.insertConnection(0, {id: ID, platform: 'telegram', displayName: 'Family bot', configJson: {platform: 'telegram', projectId: null}});
    assert.equal((await caller.channels.connections.update({...A, connectionId: ID, enabled: false})).enabled, false);
    await assert.rejects(caller.channels.connections.update({...A, connectionId: ID, appToken: 'xapp-1'}), {code: 'BAD_REQUEST', message: 'App token is only supported for Slack'});
    await assert.rejects(caller.channels.connections.restart({...A, connectionId: ID}), {code: 'INTERNAL_SERVER_ERROR', message: 'Missing bot token'});
    assert.deepEqual((({status, statusCode}) => ({status, statusCode}))((await caller.channels.connections.list(A))[0]), {status: 'error', statusCode: 'AUTH_INVALID'});
    store.deleteConnection(0, ID);
    await assert.rejects(caller.channels.pairing.approve({...A, requestId: ID}), {code: 'BAD_REQUEST'});
    await assert.rejects(caller.channels.pairing.reject({...A, requestId: ID}), {code: 'BAD_REQUEST'});
    await assert.rejects(caller.channels.connections.create({...A, platform: 'slack', projectId: null, botToken: 'not-a-bot-token-at-all', appToken: 'xapp-1'}), {code: 'BAD_REQUEST'});
    assert.deepEqual(await caller.channels.connections.list(A), [], 'nothing stored by a refused create');
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('removing a channel during token verification prevents the update from recreating its token', {timeout: 5000}, async t => {
  const checking = Promise.withResolvers(), verified = Promise.withResolvers();
  const connection = {...A, connectionId: ID};
  store.insertConnection(0, {id: ID, platform: 'telegram', displayName: 'Pending bot', configJson: {platform: 'telegram', projectId: null}});
  t.mock.method(globalThis, 'fetch', () => {
    checking.resolve();
    return verified.promise;
  });

  const pending = assert.rejects(caller.channels.connections.update({...connection, enabled: false, botToken: '123456:replacement-fixture-token'}),
    {code: 'NOT_FOUND', message: 'Connection not found'});
  await checking.promise;
  try {
    assert.deepEqual(await caller.channels.connections.remove(connection), {success: true});
  } finally {
    verified.resolve(Response.json({ok: true, result: {is_bot: true, username: 'fixture_bot', can_join_groups: true, can_read_all_group_messages: true}}));
  }
  await pending;
  assert.equal(existsSync(path.join(server.home, 'control/secure-store.json')), false);
  assert.deepEqual(await caller.channels.connections.list(A), []);
});

test('context awareness, capture off: nothing to find, read, check, replay, summarize or digest, and a tab signal ignored, as today; capture on, comprehension and resummarize run', async () => {
  const day = {from: Date.UTC(2026, 10, 13), to: Date.UTC(2026, 10, 14)};
  assert.deepEqual(await caller.contextAwareness.summaries({...A, ...day}), []);
  assert.deepEqual(await caller.contextAwareness.events({...A, ...day}), []);
  assert.deepEqual(await caller.contextAwareness.search({...A, queries: ['invoice'], limit: 5, offset: 0}), {rows: [], moreBelow: false});
  assert.deepEqual(await caller.contextAwareness.read({...A, ids: ['no-such-event']}), []);
  assert.deepEqual(await caller.contextAwareness.verifyStore({...A, sample: 1, all: false}), {checked: 0, framed: 0, inline: 0, mismatched: []});
  assert.deepEqual(await caller.contextAwareness.comprehend(A), {queued: 0, completed: 0, skipped: 0, retried: 0, failed: 0, gated: 'disabled'});
  assert.deepEqual(await caller.contextAwareness.digest(A), {days: 0, summaries: 0, failed: 0, gated: 'disabled'});
  assert.equal(await caller.contextAwareness.replay({...A, at: day.from}), null);
  assert.equal(await caller.contextAwareness.resummarize({...A, at: day.from}), null);
  // A window with an event and a summary: resummarizing drops the summary and queues the window again, inside the ledger's
  // transaction (the ledger store's enqueueWindow, on its own connection).
  {
    const ledgerDb = server.running.daemon.data.ledgerSqlite(0), at = day.from + 60_000, window = {from: day.from, to: day.from + 600_000};
    ledgerDb.prepare("INSERT INTO context_awareness_events (id, occurred_at, source, kind, app_name, bundle_id, window_title, payload) VALUES ('ev-resum', ?, 'aux_dom', 'keyboard.submit', 'Aux', 'dev.aux.browser', 'Mail', '{}')").run(at);
    ledgerDb.prepare("INSERT INTO context_awareness_summaries (id, kind, window_from, window_to, created_at, updated_at, source_ids, status, available_at) VALUES ('sum-old', '10min', ?, ?, ?, ?, '[]', 'done', ?)").run(window.from, window.to, at, at, at);
    await caller.contextAwareness.resummarize({...A, at});
    const rows = ledgerDb.prepare("SELECT id, source_ids FROM context_awareness_summaries WHERE kind = '10min' AND window_from = ?").all(window.from);
    assert.equal(rows.length, 1);
    assert.notEqual(rows[0].id, 'sum-old', 'the old summary is gone');
    assert.deepEqual(JSON.parse(rows[0].source_ids), ['ev-resum']);
    ledgerDb.exec("DELETE FROM context_awareness_summaries; DELETE FROM context_awareness_events");
  }
  assert.deepEqual(await caller.contextAwareness.reportTabSignal({...A, targetId: 'T1', url: 'https://example.com', kind: 'activation'}), {ok: true});
  assert.deepEqual(await caller.contextAwareness.permissions(A), {supported: process.platform === 'darwin', platform: process.platform, built: false,
    accessibility: false, inputMonitoring: false, secureInput: false, screenRecording: true});
  assert.deepEqual(await caller.contextAwareness.clear({...A, target: {kind: 'all'}}), {events: 0, blobs: 0, sessions: 0, summaries: 0, days: []});
  // App icons: none (no page asks for them); the applications list answers without them rather than failing.
  assert.deepEqual(await caller.contextAwareness.appIcons({...A, bundleIds: ['com.apple.Safari']}), {'com.apple.Safari': null});
  assert.deepEqual(await caller.contextAwareness.listApplications(A), process.platform === 'darwin' ? [{name: 'Safari', bundleId: 'com.apple.Safari', icon: null}] : [],
    'no installed list from an unsupported helper; Safari on macOS, without an icon');
  bindings.settings(0).set('contextAwareness', value => ({...value, enabled: true}));
  const pass = await caller.contextAwareness.comprehend(A);
  assert.deepEqual([pass.queued, pass.completed, pass.failed], [0, 0, 0]);
  assert.equal(await caller.contextAwareness.resummarize({...A, at: day.from}), null);
  // A window with an event and a summary: resummarizing drops the summary and queues the window again, inside the ledger's
  // transaction (the ledger store's enqueueWindow, on its own connection).
  const ledger = server.running.daemon.data.ledgerSqlite(0), at = day.from + 60_000, window = {from: day.from, to: day.from + 600_000};
  ledger.prepare("INSERT INTO context_awareness_events (id, occurred_at, source, kind, app_name, bundle_id, window_title, payload) VALUES ('ev-resum', ?, 'aux_dom', 'keyboard.submit', 'Aux', 'dev.aux.browser', 'Mail', '{}')").run(at);
  ledger.prepare("INSERT INTO context_awareness_summaries (id, kind, window_from, window_to, created_at, updated_at, source_ids, status, available_at) VALUES ('sum-old', '10min', ?, ?, ?, ?, '[]', 'done', ?)").run(window.from, window.to, at, at, at);
  await caller.contextAwareness.resummarize({...A, at});
  const rows = ledger.prepare("SELECT id, source_ids FROM context_awareness_summaries WHERE kind = '10min' AND window_from = ?").all(window.from);
  assert.equal(rows.length, 1);
  assert.notEqual(rows[0].id, 'sum-old', 'the old summary is gone');
  assert.deepEqual(JSON.parse(rows[0].source_ids), ['ev-resum']);
  ledger.exec("DELETE FROM context_awareness_summaries; DELETE FROM context_awareness_events");
  assert.deepEqual(await caller.contextAwareness.reportTabSignal({...A, targetId: 'T1', url: 'https://example.com', kind: 'activation'}), {ok: true});
  bindings.settings(0).set('contextAwareness', value => ({...value, enabled: false}));
});

test("removing an account stops its Context Awareness: its ledger is let go before the folder goes, its state.db left to the next step", async () => {
  const {stopContextAwarenessAccount} = await import('../src/namespaces/context-awareness.ts');
  const {data} = server.running.daemon;
  const ledger = data.ledgerSqlite(0), state = data.stateSqlite(0);
  await stopContextAwarenessAccount(server.running.daemon, bindings, 0);
  assert.throws(() => ledger.exec('SELECT 1'), /not open/);
  assert.doesNotThrow(() => state.exec('SELECT 1'));
  assert.notEqual(data.ledgerSqlite(0), ledger, 'opened afresh when asked again');
});
