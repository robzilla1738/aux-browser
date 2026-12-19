import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {test} from 'node:test';
import {registerChannelAccountStep} from '../src/channels/start-step.ts';
import {AUX_CHANNEL_ADMISSION_CLOSED, createChannels} from '../src/channels/runtime.ts';
import {STATE_DDL} from '../src/data/schema/ddl.ts';
import {accountBootstrap} from '../src/startup/accounts.ts';
import {SecretReferenceError} from '../src/secret-references.ts';

const DAY = 86400;
function database() {
  const db = new DatabaseSync(':memory:');
  for (const statement of STATE_DDL) db.exec(statement);
  return db;
}
const connection = (db, id, {enabled = 1} = {}) => db.prepare("INSERT INTO channel_connections (id, platform, display_name, enabled) VALUES (?, 'telegram', 'Telegram', ?)").run(id, enabled);
function outboxRow(db, id, state, {age = 0, text = 'Hello'} = {}) {
  db.prepare("INSERT OR IGNORE INTO channel_conversations (id, connection_id, platform, transport_thread_id, transport_channel_id, kind, scope_key, route_key) VALUES ('conv', 'c1', 'telegram', 'telegram:1', 'telegram:1', 'direct', 'k', 'r')").run();
  db.prepare("INSERT INTO channel_outbox (id, connection_id, conversation_id, session_id, logical_key, state, desired_text, final_revision, payload_json, updated_at) VALUES (?, 'c1', 'conv', 's', ?, ?, ?, 1, '{}', unixepoch() - ?)")
    .run(id, id, state, text, age);
}

function channelsOn(db, {valid = () => true, ...more} = {}) {
  const stops = new Map(), warnings = [];
  const store = {
    listConnections: () => db.prepare('SELECT id, enabled, config_json AS configJson FROM channel_connections').all().map(row => ({...row, enabled: !!row.enabled})),
    updateConnection: (_accountId, id, changes) => db.prepare('UPDATE channel_connections SET status = ?, status_code = ? WHERE id = ?').run(changes.status, changes.statusCode ?? null, id),
  };
  const channels = createChannels({database: () => db, store, logger: {warn: (message, fields) => warnings.push([message, fields])}, connectionConfigValid: valid,
    onStop: (label, stop) => stops.set(label, stop), ...more});
  return {channels, stops, warnings, status: id => ({...db.prepare('SELECT status, status_code FROM channel_connections WHERE id = ?').get(id)})};
}
const standIn = (log, {post = async () => ({messageId: 'm1'}), shutdown = async () => void log.push('shutdown')} = {}) => ({platform: 'telegram', post, edit: async () => {}, shutdown});

test('initialize: old sent rows pruned, every enabled connection started at once (a runtime connects; one with no secret fails final), a posting row recovered', async () => {
  const db = database(), log = [];
  connection(db, 'c1');
  connection(db, 'c2');
  connection(db, 'c3', {enabled: 0});
  outboxRow(db, 'old', 'sent', {age: 31 * DAY});
  outboxRow(db, 'recent', 'sent', {age: 2 * DAY});
  outboxRow(db, 'waiting', 'posting');
  const {channels, warnings, status} = channelsOn(db);
  channels.hook.registerChannelRuntime(0, 'c1', standIn(log, {post: async (_to, body) => (log.push(body.markdown), {messageId: 'm7'})}));
  await channels.initialize(0);
  assert.deepEqual(db.prepare('SELECT id FROM channel_outbox ORDER BY id').all().map(row => row.id), ['recent', 'waiting']);
  assert.deepEqual(status('c1'), {status: 'connected', status_code: null});
  assert.deepEqual(status('c2'), {status: 'error', status_code: 'AUTH_INVALID'}, 'no bot token in the secure store: "Missing bot token", final');
  assert.deepEqual(status('c3'), {status: 'disconnected', status_code: null}, 'a disabled connection is not started');
  assert.deepEqual(warnings.map(([message]) => message), ['[Channels] 1 connection(s) failed to start']);
  assert.deepEqual(log, ['Hello'], 'the posting row was delivered again');
  assert.equal(db.prepare("SELECT state FROM channel_outbox WHERE id = 'waiting'").get().state, 'sent');
});

test('a token kept as a 1Password reference is read as its connection starts; one 1Password doesn\'t give fails final, never retried', async () => {
  const db = database(), asked = [];
  connection(db, 'c1');
  const {channels, status} = channelsOn(db, {secrets: {read: () => 'op://Private/Telegram bot/token'},
    resolveSecret: async value => { asked.push(value); throw new SecretReferenceError('denied', 'The 1Password request wasn’t approved. Try again and approve it in 1Password.'); }});
  await assert.rejects(channels.startConnection(0, {id: 'c1', configJson: {platform: 'telegram'}}), /wasn’t approved/);
  assert.deepEqual([asked, status('c1')], [['op://Private/Telegram bot/token'], {status: 'error', status_code: 'AUTH_INVALID'}]);
});

test('a connection whose config fails the schema is set to INVALID_PAYLOAD and not started', async () => {
  const db = database();
  connection(db, 'c1');
  const {channels, status} = channelsOn(db, {valid: () => false});
  await assert.rejects(channels.startConnection(0, {id: 'c1', configJson: {}}), /Invalid connection config/);
  assert.deepEqual(status('c1'), {status: 'error', status_code: 'INVALID_PAYLOAD'});
});

test('stopping a connection unregisters it, sets disconnected and shuts its runtime down', async () => {
  const db = database(), log = [];
  connection(db, 'c1');
  const {channels, status} = channelsOn(db);
  channels.hook.registerChannelRuntime(0, 'c1', standIn(log));
  await channels.stopConnection(0, 'c1');
  assert.deepEqual([status('c1').status, log, channels.transport(0, 'c1')], ['disconnected', ['shutdown'], undefined]);
  const firstShutdown = Promise.withResolvers();
  let attempts = 0;
  channels.hook.registerChannelRuntime(0, 'c1', standIn(log, {shutdown: async () => {
    if (++attempts === 1) await firstShutdown.promise;
  }}));
  const first = channels.stopConnection(0, 'c1'), second = channels.stopConnection(0, 'c1');
  const failure = {name: 'AggregateError', message: 'Aux channel did not close'};
  const stopped = Promise.all([assert.rejects(first, failure), assert.rejects(second, failure)]);
  assert.equal(channels.transport(0, 'c1'), undefined, 'delivery stops before the transport settles');
  firstShutdown.reject(new Error('socket stuck'));
  await stopped;
  assert.equal(attempts, 1, 'concurrent stops wait for the same disconnect');

  await channels.stopConnection(0, 'c1');
  assert.equal(attempts, 2, 'the failed transport remains reachable for cleanup');
  await channels.stopConnection(0, 'c1');
  assert.equal(attempts, 2, 'successful cleanup releases the transport');
});

test('the channels stop: nothing admitted, a start in flight and every runtime\'s stop waited for, failures as one error', async () => {
  const db = database(), log = [];
  connection(db, 'c1');
  outboxRow(db, 'waiting', 'posting');
  let release;
  const {channels, stops} = channelsOn(db);
  channels.hook.registerChannelRuntime(0, 'c1', standIn(log, {post: () => new Promise(resolve => { release = () => resolve({messageId: 'm2'}); })}));
  const starting = channels.initialize(0);
  await new Promise(resolve => setImmediate(resolve));
  let stopped = false;
  const stop = stops.get('channels')().then(() => { stopped = true; });
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(stopped, false, 'the initialization in flight holds the stop');
  release();
  await stop;
  await starting;
  assert.deepEqual(log, ['shutdown']);
  await assert.rejects(channels.initialize(0), {message: AUX_CHANNEL_ADMISSION_CLOSED});
  await assert.rejects(channels.startConnection(0, {id: 'c1', configJson: {}}), {message: AUX_CHANNEL_ADMISSION_CLOSED});

  const other = channelsOn(database());
  other.channels.hook.registerChannelRuntime(0, 'c9', standIn([], {shutdown: async () => { throw new Error('gateway stuck'); }}));
  await assert.rejects(other.stops.get('channels')(), {name: 'AggregateError', message: 'Aux channels did not settle'});
});

test('the outbox stop: retry timers cleared, then a send in flight waited for', async () => {
  const db = database();
  connection(db, 'c1');
  outboxRow(db, 'row', 'posting');
  let release;
  const {channels, stops} = channelsOn(db);
  channels.hook.registerChannelRuntime(0, 'c1', standIn([], {post: () => new Promise(resolve => { release = () => resolve({messageId: 'm3'}); })}));
  const target = {connectionId: 'c1', transportThreadId: 'telegram:1', transportChannelId: 'telegram:1', platform: 'telegram'};
  const sending = channels.hook.deliverAssistantSnapshot(0, target, {outboxId: 'row', text: 'Final', isFinal: true});
  let stopped = false;
  const stop = stops.get('outbox')().then(() => { stopped = true; });
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(stopped, false, 'the send holds the stop');
  release();
  await Promise.all([stop, sending]);
  assert.equal(db.prepare("SELECT state FROM channel_outbox WHERE id = 'row'").get().state, 'sent');
});

test('start-up step 8: nothing loads without channel work; with an enabled connection, initialize runs as background work and its failure is only logged', async () => {
  const db = database(), background = [], warnings = [];
  const daemon = {data: {stateSqlite: () => db, migrate() {}}, background: (label, start) => background.push([label, start]), logger: {warn: (message, fields) => warnings.push([message, fields]), info() {}}};
  let loads = 0;
  registerChannelAccountStep(daemon, async () => {
    loads++;
    return {initialize: async () => { throw new Error('boom'); }};
  });
  const boot = accountBootstrap(daemon);
  await boot.ensure({id: 0, createdAt: 1});
  assert.deepEqual([background.length, loads], [0, 0], 'no connection, nothing in the outbox: nothing loads');

  connection(db, 'c1');
  await boot.forget(0);
  await boot.ensure({id: 0, createdAt: 2});
  assert.deepEqual(background.map(([label]) => label), ['channels']);
  await background[0][1]();
  assert.equal(loads, 1);
  assert.deepEqual(warnings.map(([message, fields]) => [message, fields.accountId, fields.error.message]), [['[Channels] failed to initialize', 0, 'boom']]);
});
