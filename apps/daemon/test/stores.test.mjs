import assert from 'node:assert/strict';

import {existsSync, mkdirSync, readFileSync, writeFileSync, statSync} from 'node:fs';

import path from 'node:path';

import {after, test} from 'node:test';

import {z} from '../node_modules/zod/index.js';

import {REPO, startTestDaemon} from './helpers.mjs';

const server = await startTestDaemon();

after(() => server.close());

const api = await server.running.api(), bindings = await api.bindings(), {daemon} = server.running, {paths} = daemon.data;

const store = async file => (await import(path.join(REPO, 'vendor/aux-daemon/stores', file))).create(bindings);

const call = async (method, procedure, input) => {
  const reply = method === 'GET' ? await server.authorized('GET', `/trpc/${procedure}?input=${encodeURIComponent(JSON.stringify(input))}`) : await server.authorized('POST', `/trpc/${procedure}`, {body: input});
  return reply.body.result ? reply.body.result.data : reply.body.error;
};

const sorted = value => Array.isArray(value) ? value.map(sorted) : value && typeof value === 'object' ? Object.fromEntries(Object.keys(value).sort().map(key => [key, sorted(value[key])])) : value;

test('stores/settings.mjs: defaults for an empty home, a locked write, older shapes read as today\'s, an invalid file left alone', async () => {
  const schemas = await server.bundle.loadSchemas(), settings = bindings.settings(0), file = paths.settingsJson(0);
  // Production procedures wait for recovery. This test calls the synchronous store and edits its file directly.
  await daemon.whenRecovered(0);
  const {routineDeviceId, timezone, ...rest} = settings.getAll();
  assert.deepEqual(sorted(rest), sorted(schemas.RECORDED_SETTINGS_DEFAULTS));
  assert.deepEqual([/^local:[0-9a-f-]{36}$/.test(routineDeviceId), typeof timezone], [true, 'string']);
  assert.equal(settings.get('defaultPermissionMode'), 'guard');
  const changes = [];
  bindings.onAgentFileChange((accountId, change) => changes.push([accountId, change]));
  const result = settings.set('followUpBehavior', () => 'steer');
  assert.deepEqual([result.settings.followUpBehavior, result.warnings, changes], ['steer', [], []]);
  settings.set('experimental', value => ({...value, computerUse: true}));
  assert.deepEqual(changes, [[0, 'reconcile']]);
  const written = JSON.parse(readFileSync(file, 'utf8'));
  assert.deepEqual([written.followUpBehavior, written.experimental.computerUse, readFileSync(file, 'utf8').startsWith('{\n  "')], ['steer', true, true]);
  // Settings › Models › Prepare summaries early: its off survives the schema.
  settings.set('compaction', value => ({...value, background: false}));
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).compaction.background, false);
  assert.equal(bindings.settings(0), settings, 'a second store was made for the account');
  // Older shapes.
  writeFileSync(file, JSON.stringify({completionSound: true, sidebarRecentChatLimit: 'all', customModels: [{nonsense: true}], futureKey: 1}));
  settings.reload();
  assert.deepEqual([settings.get('completionSound').enabled, settings.get('customModels')], [true, []]);
  assert.match(settings.set('followUpBehavior', () => 'queue').warnings.join(' '), /Removed 1 invalid custom model/);
  // Background browsing and Mac apps were off by default before format v3: an older file's off turns on once, and an
  // off saved after that stays.
  writeFileSync(file, JSON.stringify({experimental: {format: 'aux.experimental.v2', computerUse: false, computerUseApps: false}}));
  settings.reload();
  assert.deepEqual([settings.get('experimental').computerUse, settings.get('experimental').computerUseApps], [true, true]);
  settings.set('experimental', value => ({...value, computerUse: false}));
  settings.reload();
  assert.equal(settings.get('experimental').computerUse, false);
  // A file that fails the schema: the store keeps what it had, does not rewrite the file, and heals it on the next write.
  writeFileSync(file, JSON.stringify({compaction: {thresholdPercent: 5}}));
  settings.reload();
  assert.equal(settings.get('followUpBehavior'), 'queue');
  assert.equal(readFileSync(file, 'utf8'), JSON.stringify({compaction: {thresholdPercent: 5}}));
  assert.deepEqual(settings.set('followUpBehavior', () => 'steer').warnings, ['Your settings file was invalid and has been repaired.']);
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).compaction.thresholdPercent, 85);
});

test('an async settings write becomes visible when its replace completes, not while it is still inside the lock', async () => {
  const schemas = await server.bundle.loadSchemas(), defaults = schemas.RECORDED_SETTINGS_DEFAULTS;
  let open, release;
  const gate = new Promise(resolve => { release = resolve; });
  class Backend {
    withLock(fn) { return fn(structuredClone(defaults)).result; }
    async withLockAsync(fn) {
      const outcome = fn(structuredClone(defaults));
      open?.();
      await gate;
      return outcome.result;
    }
  }
  const started = new Promise(resolve => { open = resolve; });
  const createSettings = (await import(path.join(REPO, 'vendor/aux-daemon/stores/settings.mjs'))).create;
  const make = createSettings({stores: {settings: {settingsCache: new Map(), FileJsonStoreBackend: Backend, getSettingsJsonPath: () => 'unused', schema: schemas.settingsSchema().schema, defaults, notifyAgentFileChange() {}}}});
  const isolated = make(77);
  const write = isolated.setAsync('defaultPermissionMode', () => 'full-access');
  await started;
  assert.equal(isolated.get('defaultPermissionMode'), 'guard', 'an in-flight write is not visible yet');
  release();
  await write;
  assert.equal(isolated.get('defaultPermissionMode'), 'full-access');
});

test('the settings namespace reads and writes through that store, and says what waits on another service', async () => {
  assert.equal(await call('GET', 'settings.get', {accountId: 0, key: 'followUpBehavior'}), 'steer');
  assert.equal((await call('GET', 'settings.getAll', {accountId: 0})).defaultPermissionMode, 'guard');
  const set = await call('POST', 'settings.set', {accountId: 0, key: 'followUpBehavior', value: 'queue'});
  assert.deepEqual([set.settings.followUpBehavior, set.warnings], ['queue', []]);
  // Concurrent settings.set RPCs and background setAsync writes serialize without freezing or clobbering cache order.
  const [rpcWrite, bgWrite] = await Promise.all([
    call('POST', 'settings.set', {accountId: 0, key: 'followUpBehavior', value: 'steer'}),
    bindings.settings(0).setAsync('defaultPermissionMode', () => 'full-access'),
  ]);
  assert.equal(rpcWrite.settings.followUpBehavior, 'steer');
  assert.equal(bgWrite.settings.defaultPermissionMode, 'full-access');
  assert.equal(bindings.settings(0).get('followUpBehavior'), 'steer');
  assert.equal(bindings.settings(0).get('defaultPermissionMode'), 'full-access');
  await bindings.settings(0).setAsync('defaultPermissionMode', () => 'guard');
  await call('POST', 'settings.set', {accountId: 0, key: 'followUpBehavior', value: 'queue'});
  const bad = await call('POST', 'settings.set', {accountId: 0, key: 'followUpBehavior', value: 'sideways'});
  assert.equal(bad.data.code, 'BAD_REQUEST');
  assert.equal((await call('POST', 'settings.set', {accountId: 0, key: 'noSuchKey', value: 1})).data.code, 'BAD_REQUEST');
  // A patch is merged with what is stored when it runs, and every write, the daemon's own included, is announced (SET-1).
  const announced = [];
  const stop = daemon.bus.on('settings:changed', ({data}) => void announced.push(data));
  await bindings.settings(0).setAsync('experimental', value => ({...value, computerUseAllowedApps: [{chat: 'c1', bundleId: 'com.apple.Notes', app: 'Notes'}]}));
  const patched = await call('POST', 'settings.patch', {accountId: 0, key: 'experimental', patch: {promptSuggestions: true}});
  assert.deepEqual([patched.settings.experimental.promptSuggestions, patched.settings.experimental.computerUseAllowedApps], [true, [{chat: 'c1', bundleId: 'com.apple.Notes', app: 'Notes'}]]);
  assert.equal((await call('POST', 'settings.patch', {accountId: 0, key: 'agentTabs', patch: {closeAfterIdleMinutes: 'soon'}})).data.code, 'BAD_REQUEST');
  assert.equal((await call('POST', 'settings.patch', {accountId: 0, key: 'followUpBehavior', patch: {to: 'steer'}})).data.code, 'BAD_REQUEST');
  // experimental's input schema is open; the store's schema refuses a sync that is not a boolean, as bad input.
  assert.equal((await call('POST', 'settings.patch', {accountId: 0, key: 'experimental', patch: {sync: 'yes'}})).data.code, 'BAD_REQUEST');
  assert.equal((await call('POST', 'settings.patch', {accountId: 0, key: 'compaction', patch: {background: false}})).settings.compaction.background, false);
  stop();
  assert.deepEqual(announced, [{accountId: 0, key: 'experimental'}, {accountId: 0, key: 'experimental'}, {accountId: 0, key: 'compaction'}]);
  // Removing one Mac app works on the grants as stored: a grant a chat makes at the same moment stays.
  const {settingsApprovals} = await import(path.join(REPO, 'vendor/aux-daemon/computer/mac.mjs'));
  const granting = settingsApprovals(bindings.settings).add(0, 'c2', {bundleId: 'com.apple.mail', app: 'Mail'});
  const removed = await call('POST', 'settings.removeMacApp', {accountId: 0, bundleId: 'com.apple.Notes'});
  await granting;
  assert.deepEqual([removed.settings.experimental.computerUseAllowedApps, bindings.settings(0).get('experimental').computerUseAllowedApps],
    [[{chat: 'c2', bundleId: 'com.apple.mail', app: 'Mail'}], [{chat: 'c2', bundleId: 'com.apple.mail', app: 'Mail'}]]);
  writeFileSync(path.join(paths.accountTaskRoot(0), 'AGENTS.md'), '# Mine\n');
  assert.deepEqual(await call('GET', 'settings.readContextFile', {accountId: 0, fileName: 'AGENTS.md'}), {content: '# Mine\n'});
  // The character file start-up seeded (step 4, src/agent/seeds.ts) until someone writes their own.
  const {ACCOUNT_SEED_FILES} = await import(new URL('../src/agent/seeds.ts', import.meta.url).href);
  assert.deepEqual(await call('GET', 'settings.readContextFile', {accountId: 0, fileName: 'SOUL.md'}), {content: ACCOUNT_SEED_FILES['SOUL.md']});
  assert.equal(statSync(path.join(paths.accountTaskRoot(0), 'memory')).mode & 0o777, 0o700, 'the memory folder is the person\'s alone');
  assert.equal((await call('GET', 'settings.readContextFile', {accountId: 0, fileName: '../accounts.json'})).data.code, 'BAD_REQUEST');
  assert.equal(await call('GET', 'settings.getCompletionSound', {accountId: 0}), null);
});

test('stores/inbox.mjs and the inbox namespace: messages and notification grants in state.db', async () => {
  const inbox = await store('inbox.mjs');
  const {message, inserted} = inbox.ingestInboxMessage(0, {source: 'test', title: 'Hello', content: 'Body', metadata: {a: 'b'}});
  assert.match(message.id, /^[0-9a-zA-Z]{16}$/);
  assert.equal(inserted, true);
  assert.equal(message.deliveryState, 'pending');
  // Listing a message is what delivers it.
  assert.deepEqual(inbox.listInboxMessages(0, {limit: 5}).map(row => [row.title, row.metadata, row.deliveryState]), [['Hello', {a: 'b'}, 'delivered']]);
  const viaApi = await call('POST', 'inbox.ingest', {accountId: 0, source: 'api', title: 'Second', content: 'More'});
  assert.equal(viaApi.message.title, 'Second');
  const overview = await call('GET', 'inbox.overview', {accountId: 0});
  assert.deepEqual([overview.messages.length, overview.notificationGrants], [2, []]);
  const synced = await call('POST', 'inbox.syncNotificationPermission', {accountId: 0, origin: 'https://example.com/page', permission: 'allow_for_ai', source: 'api'});
  assert.deepEqual([synced.success, synced.grant.origin], [true, 'https://example.com']);
  assert.equal((await call('GET', 'inbox.getNotificationGrant', {accountId: 0, origin: 'https://example.com'})).origin, 'https://example.com');
  assert.deepEqual(await call('POST', 'inbox.revokeNotificationGrant', {accountId: 0, origin: 'https://example.com'}), {success: true});
  assert.deepEqual(await call('GET', 'inbox.listNotificationGrants', {accountId: 0}), []);
  // CORE-7: only the newest 500 are kept.
  for (let at = 0; at < 500; at++) inbox.ingestInboxMessage(0, {source: 'test', title: `Bulk ${at}`, content: 'x', metadata: {}});
  const kept = inbox.listInboxMessages(0, {limit: 1000}).map(row => row.title);
  assert.deepEqual([kept.length, kept.includes('Hello'), kept.includes('Second'), kept.includes('Bulk 0'), kept.includes('Bulk 499')], [500, false, false, true, true]);
  // An outside event's message outlives the trim inside the resend window, so the event sent again is still not delivered twice.
  const event = {source: 'telegram', externalEventId: 'evt-1', title: 'Event', content: 'x', metadata: {}}, database = bindings.stateDb(0).$client;
  assert.equal(inbox.ingestInboxMessage(0, event).inserted, true);
  for (let at = 0; at < 500; at++) inbox.ingestInboxMessage(0, {source: 'test', title: `Later ${at}`, content: 'x', metadata: {}});
  assert.equal(inbox.ingestInboxMessage(0, event).inserted, false, 'sent again: found, not inserted');
  database.prepare(`UPDATE "inbox_messages" SET "received_at" = '2000-01-01T00:00:00.000Z' WHERE "external_event_id" = 'evt-1'`).run();
  inbox.ingestInboxMessage(0, {source: 'test', title: 'After the window', content: 'x', metadata: {}});
  assert.equal(inbox.listInboxMessages(0, {limit: 1000}).some(row => row.title === 'Event'), false, 'past the window it goes');
  // The trim is by insertion: rows the clock put in the future don't push out the one just inserted.
  database.prepare(`UPDATE "inbox_messages" SET "received_at" = '2100-01-01T00:00:00.000Z'`).run();
  inbox.ingestInboxMessage(0, {source: 'test', title: 'Fresh', content: 'x', metadata: {}});
  assert.ok(inbox.listInboxMessages(0, {limit: 1000}).some(row => row.title === 'Fresh'));
  assert.equal(inbox.listInboxMessages(0, {limit: 1000}).length, 500);
});

test('stores/projects.mjs: Projects in state.db, their folders made, their times as dates', async () => {
  const projects = await store('projects.mjs'), folder = path.join(server.home, 'work/garden');
  const created = projects.create(0, {id: 'garden', name: 'Garden', workspacePath: folder});
  assert.deepEqual([created.id, created.icon, created.color, created.workspacePath, created.createdAt instanceof Date, existsSync(folder)], ['garden', 'folder', 'mono', folder, true, true]);
  assert.equal(projects.getAvailableId(0, 'garden'), 'garden-2');
  projects.update(0, 'garden', {name: 'Kitchen garden'});
  projects.archive(0, 'garden');
  const [listed] = projects.list(0);
  assert.deepEqual([listed.name, listed.archivedAt instanceof Date], ['Kitchen garden', true]);
  assert.throws(() => projects.create(0, {id: 'bad', name: 'Bad', workspacePath: 'relative'}), {name: 'ProjectWorkspaceError'});
  assert.throws(() => projects.create(0, {id: 'garden', name: 'Again', workspacePath: folder}), /already exists/);
  projects.remove(0, 'garden');
  assert.equal(projects.get(0, 'garden'), undefined);
});

test('stores/channels.mjs: connections, paired senders and policy through the typed tables', async () => {
  const channels = await store('channels.mjs');
  const made = channels.insertConnection(0, {id: 'c1', platform: 'telegram', displayName: 'Bot', configJson: {platform: 'telegram'}});
  assert.deepEqual([made.id, made.enabled, made.status, made.configJson, made.createdAt instanceof Date], ['c1', true, 'disconnected', {platform: 'telegram'}, true]);
  channels.updateConnection(0, 'c1', {status: 'connected'});
  assert.equal(channels.getConnection(0, 'c1').status, 'connected');
  assert.deepEqual(channels.getConnectionPolicy(0, 'c1'), bindings.stores.channels.defaultPolicy);
  const policy = {...structuredClone(bindings.stores.channels.defaultPolicy), dm: {access: 'disabled'}};
  channels.setConnectionPolicy(0, 'c1', policy);
  assert.equal(channels.getConnectionPolicy(0, 'c1').dm.access, 'disabled');
  channels.upsertPrincipal(0, {connectionId: 'c1', senderId: 's1', displayName: 'Ada'});
  channels.setPrincipalPairingApproval(0, 'c1', 's1', true);
  assert.deepEqual(channels.listPrincipals(0, 'c1').map(row => [row.senderId, row.displayName, row.canApprovePairing]), [['s1', 'Ada', true]]);
  const shown = channels.toPublicConnection(0, channels.getConnection(0, 'c1'));
  assert.deepEqual([shown.id, shown.platform, shown.lastUsedAt, shown.pendingPairingCount], ['c1', 'telegram', null, 0]);
  channels.deleteConnection(0, 'c1');
  assert.deepEqual(channels.listPrincipals(0, 'c1'), [], 'deleting a connection left its senders');
});

test('stores/transcripts.mjs: a chat\'s transcript in its dated folder, a row\'s id its byte offset', async () => {
  const Transcripts = await store('transcripts.mjs'), transcripts = new Transcripts(0);
  const session = {id: 'chat0000000000a1', createdAt: new Date(2026, 0, 2, 23, 59)};
  const first = transcripts.append(session, {role: 'user', content: [{type: 'text', text: 'hello'}], timestamp: 1});
  const second = transcripts.append(session, {role: 'assistant', content: [], timestamp: 2});
  const file = path.join(paths.accountRoot(0), 'sessions/2026-01-02_chat0000000000a1/messages.jsonl'), lines = readFileSync(file, 'utf8').split('\n');
  assert.deepEqual([first, second, lines.length, JSON.parse(lines[1]).role], ['0', String(Buffer.byteLength(`${lines[0]}\n`)), 3, 'assistant']);
  // A chat written just after midnight is still found in the folder it was made in.
  const {resolveSessionMessageDir} = bindings.stores.transcripts;
  assert.equal(resolveSessionMessageDir(0, {...session, createdAt: new Date(2026, 0, 3, 0, 1)}), path.dirname(file));
  assert.equal(path.basename(resolveSessionMessageDir(0, {id: 'chat0000000000b2', createdAt: new Date(2026, 4, 6)})), '2026-05-06_chat0000000000b2');
  assert.throws(() => resolveSessionMessageDir(0, {id: '../escape', createdAt: new Date()}), /Not a chat id/);
  // Once shutdown has closed the write boundary, a write is refused rather than half done.
  mkdirSync(path.join(server.home, 'scratch'), {recursive: true});
  await bindings.boundary.close();
  // The refusal is the boundary's own.
  assert.throws(() => transcripts.append(session, {role: 'user', content: [], timestamp: 3}), {code: 'AUX_BROKER_CLOSED', message: 'AUX_BROKER_CLOSED'});
});

