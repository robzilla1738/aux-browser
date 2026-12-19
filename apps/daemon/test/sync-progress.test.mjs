// Sync progress and the first restore, ported from Aux's sync-progress.test.mjs onto src/sync/progress.ts.
import assert from 'node:assert/strict';
import {mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';

const {cardError, createSyncProgress, firstRestoreStep, isRestored, FIRST_RESTORE_ATTENTION_MS} = await import(new URL('../src/sync/progress.ts', import.meta.url).href);
const OWNER = '["u1",1,"2026-01-01"]';

function progress(directory, options = {}) {
  const sent = [], warnings = [];
  const world = {owner: OWNER, enabled: true, flags: {}, conflicts: 0, closing: false, organization: {}, profiles: [], ...options};
  const made = createSyncProgress({
    owner: () => world.owner, syncEnabled: () => world.enabled, flags: () => world.flags, conflicts: () => world.conflicts,
    controlRoot: () => directory, organization: () => world.organization, profiles: () => world.profiles,
    command: async (command, route) => sent.push({command, route}), closing: () => world.closing, run: work => Promise.resolve().then(work), write: work => (world.writes = (world.writes ?? 0) + 1, work()),
    log: (...args) => warnings.push(args), now: () => world.now ?? Date.now(),
  });
  return {made, world, sent, warnings};
}
const temporary = t => {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'aux-first-restore-'));
  t.after(() => rmSync(directory, {recursive: true, force: true}));
  return directory;
};
const settle = () => new Promise(resolve => setTimeout(resolve, 5));

test('a pass reports synced, pending with conflicts, or its error; a changed owner or categories leave no report', async t => {
  const {made, world} = progress(temporary(t));
  assert.equal(made.progress(0).agent.status, 'idle');
  await made.track(0, 'agent', async () => {});
  assert.equal(made.progress(0).agent.status, 'synced');
  world.conflicts = 2;
  await made.track(0, 'agent', async () => {});
  assert.deepEqual([made.progress(0).agent.status, made.progress(0).agent.pending], ['pending', 2]);
  await assert.rejects(made.track(0, 'chats', async () => { throw Object.assign(Error('down'), {code: 'AUX_API_ERROR'}); }));
  assert.deepEqual([made.progress(0).chats.status, made.progress(0).chats.error], ['error', 'AUX_API_ERROR']);
  await made.track(0, 'agent', async () => { world.flags = {syncMemory: false}; });
  assert.equal(made.progress(0).agent.status, 'syncing', 'the old categories\' pass does not report');
  await made.track(0, 'agent', async () => { world.owner = 'someone else'; });
  assert.equal(made.progress(0).agent.status, 'idle', 'a new owner starts clean');
  world.enabled = false;
  assert.deepEqual([made.progress(0).agent.status, made.progress(0).chats.status], ['off', 'off']);
});

test('first restore survives relaunch and pauses without completing deferred work or a different owner', async t => {
  const directory = temporary(t), complete = {status: 'synced'};
  const first = progress(directory, {organization: {categories: {spaces: complete, settings: complete}}});
  assert.equal(first.made.firstRestoreStatus(0).status, 'none');
  first.made.beginFirstRestore(0);
  assert.equal(first.world.writes, 1, 'first-restore.json is written through the boundary');
  // The chats phase has not reported: it reads idle, so the restore is still syncing.
  assert.equal(first.made.firstRestoreStatus(0).status, 'syncing');
  first.world.enabled = false;
  assert.equal(first.made.firstRestoreStatus(0).status, 'paused');
  assert.equal(JSON.parse(readFileSync(path.join(directory, 'first-restore.json'))).completedAt, null);

  const restarted = progress(directory, {organization: {categories: {spaces: complete, settings: complete}}});
  await restarted.made.track(0, 'agent', async () => {});
  await restarted.made.track(0, 'chats', async () => {});
  assert.equal(restarted.made.firstRestoreStatus(0).status, 'complete');
  assert.equal(JSON.parse(readFileSync(path.join(directory, 'first-restore.json'))).completedAt, null, 'a query writes nothing');
  restarted.made.reconcile(0);
  await settle();
  assert.equal(typeof JSON.parse(readFileSync(path.join(directory, 'first-restore.json'))).completedAt, 'number', 'the presentation pass saves it');

  restarted.world.owner = 'other-owner';
  assert.equal(restarted.made.firstRestoreStatus(0).status, 'none');
  const file = path.join(directory, 'first-restore.json'), unknown = {version: 9};
  writeFileSync(file, JSON.stringify(unknown));
  assert.throws(() => restarted.made.beginFirstRestore(0), /preserved without overwrite/);
  assert.deepEqual(JSON.parse(readFileSync(file)), unknown);
});

test('the restore card goes to default profiles only, once per change, never for another owner or while closing', async t => {
  const directory = temporary(t);
  const {made, world, sent} = progress(directory, {profiles: [{profileId: 'default', browserMode: 'default', connectionId: 'c1', windowId: 4}, {profileId: 'private', browserMode: 'incognito', connectionId: 'c2'}]});
  made.beginFirstRestore(0);
  made.reconcile(0);
  await settle();
  assert.deepEqual(sent.map(({command, route}) => [command.method, command.params.active, route.profileId, route.windowId]), [['Aux.setFirstRestoreStatus', true, 'default', 4]]);
  made.reconcile(0);
  await settle();
  assert.equal(sent.length, 1, 'an unchanged card is not sent again');
  world.closing = true;
  made.reconcile(0);
  await settle();
  assert.equal(sent.length, 1);
});

test('SM-06: the first restore ends complete, or needs attention once no phase has moved forward for the limit', () => {
  const record = {version: 1, identity: 'owner', startedAt: 0, completedAt: null, hasRemoteData: false};
  const synced = {status: 'synced'}, pending = {status: 'pending'}, failed = {status: 'error', error: 'offline'}, syncing = {status: 'syncing', hasRemoteData: true};
  const step = (phases, extra = {}, saved = record) => firstRestoreStep(saved, {enabled: true, phases, now: 1000, ...extra});
  assert.deepEqual(firstRestoreStep(null, {enabled: true, phases: {}, now: 1}), {phase: 'none', active: false, record: null, save: false});
  assert.equal(step({a: synced}, {enabled: false}).phase, 'paused');
  const complete = step({a: synced, b: synced});
  assert.deepEqual([complete.phase, complete.active, complete.save, complete.record.completedAt], ['complete', false, true, 1000]);
  assert.equal(step({a: failed}, {}, complete.record).phase, 'complete', 'complete is terminal');
  const discovered = step({a: syncing, b: synced});
  assert.deepEqual([discovered.phase, discovered.active, discovered.save, discovered.record.hasRemoteData], ['syncing', true, true, true]);
  assert.deepEqual([step({a: pending, b: synced}).phase, step({a: failed, b: pending}, {quietSince: 900}).phase], ['pending', 'error']);
  for (const [name, phases] of [['settled short of synced', {a: failed, b: synced}], ['still syncing', {a: syncing, b: failed}], ['never started', {a: {status: 'idle'}, b: synced}]]) {
    assert.equal(step(phases, {now: FIRST_RESTORE_ATTENTION_MS - 1, quietSince: 0}).active, true, `${name}: still waiting inside the limit`);
    const attention = step(phases, {now: FIRST_RESTORE_ATTENTION_MS, quietSince: 0});
    assert.deepEqual([attention.phase, attention.active, attention.save, attention.record.outcome], ['needs-attention', false, true, 'needs-attention'], name);
  }
  const attention = step({a: failed, b: synced}, {now: FIRST_RESTORE_ATTENTION_MS, quietSince: 0});
  assert.equal(step({a: failed}, {}, attention.record).phase, 'needs-attention', 'it stops polling');
  const later = step({a: synced}, {}, attention.record);
  assert.deepEqual([later.phase, later.record.outcome, later.save], ['complete', undefined, true], 'it still completes once every phase is restored');
});

test('a phase has restored the account\'s data when it is synced, or pending only on work that is not the restore\'s', () => {
  const inbox = {'native-inbox': {reason: 'native-inbox', count: 4}}, upload = {'spaces/a.json.gz': {reason: 'quota', retryAt: 9}};
  assert.deepEqual([{status: 'synced'}, {status: 'pending', pending: inbox}, {status: 'pending', pending: {...inbox, ...upload}}, {status: 'pending', pending: 0, restore: {completed: 3, total: 3}}].map(isRestored), [true, true, true, true]);
  assert.deepEqual([undefined, {status: 'idle'}, {status: 'syncing', pending: inbox}, {status: 'error', pending: inbox}, {status: 'pending'},
    {status: 'pending', pending: {...inbox, 'account.json.gz': {reason: 'protected'}}}, {status: 'pending', pending: 1, restore: {completed: 2, total: 3}},
    {status: 'pending', pending: 2, restore: {completed: 0, total: null}}].map(isRestored), [false, false, false, false, false, false, false, false]);
});

const inboxPending = count => ({status: 'pending', hasRemoteData: true, restore: {completed: 2, total: 2 + count}, pending: {'native-inbox': {reason: 'native-inbox', count}}});

test('note 03: Spaces left pending on the browser\'s inbox do not hold the first restore open once the chats are here', async t => {
  const directory = temporary(t);
  const {made, sent} = progress(directory, {organization: {categories: {spaces: inboxPending(40), settings: {status: 'synced'}}},
    profiles: [{profileId: 'default', browserMode: 'default', connectionId: 'c1'}]});
  made.beginFirstRestore(0);
  await made.track(0, 'agent', async () => {});
  assert.deepEqual([made.firstRestoreStatus(0).status, made.firstRestoreStatus(0).remaining], ['syncing', ['chats']], 'only the chats are still to come');
  await made.track(0, 'chats', async () => {});
  const done = made.firstRestoreStatus(0);
  assert.deepEqual([done.status, done.active, done.hasRemoteData, done.remaining], ['complete', false, true, []]);
  await settle();
  assert.equal(typeof JSON.parse(readFileSync(path.join(directory, 'first-restore.json'))).completedAt, 'number');
  assert.deepEqual(sent.at(-1).command.params, {active: false, status: 'complete'}, 'the card is told');

  const unread = progress(temporary(t), {organization: {categories: {spaces: {status: 'pending', error: 'Some synced Spaces couldn’t be read on this Mac.', pending: {'browser/organization/v1/spaces/a.json.gz': {reason: 'protected'}}}, settings: {status: 'synced'}}}});
  unread.made.beginFirstRestore(0);
  await unread.made.track(0, 'agent', async () => {});
  await unread.made.track(0, 'chats', async () => {});
  const waiting = unread.made.firstRestoreStatus(0);
  assert.deepEqual([waiting.status, waiting.active, waiting.remaining, waiting.error], ['pending', true, ['spaces'], 'Some synced Spaces couldn’t be read on this Mac.'], 'a remote file this Mac could not read is not restored');
});

test('note 03: a restore whose phase stays syncing or idle stops waiting once nothing has moved for the limit, and completes when it does', async t => {
  const directory = temporary(t), waitingForBrowser = {status: 'syncing', waiting: true, restore: {completed: 0, total: 0}, pending: {}};
  const {made, world} = progress(directory, {now: 1000, organization: {categories: {spaces: waitingForBrowser, settings: {status: 'idle'}}}});
  made.beginFirstRestore(0);
  await made.track(0, 'agent', async () => {});
  await made.track(0, 'chats', async () => {});
  assert.deepEqual([made.firstRestoreStatus(0).status, made.firstRestoreStatus(0).remaining], ['syncing', ['spaces', 'settings']]);
  world.now += FIRST_RESTORE_ATTENTION_MS - 1;
  assert.equal(made.firstRestoreStatus(0).status, 'syncing');
  world.now += 1;
  const stopped = made.firstRestoreStatus(0);
  assert.deepEqual([stopped.status, stopped.active, stopped.remaining], ['needs-attention', false, ['spaces', 'settings']]);
  assert.equal(JSON.parse(readFileSync(path.join(directory, 'first-restore.json'))).outcome, undefined, 'a query writes nothing');
  made.reconcile(0);
  await settle();
  assert.equal(JSON.parse(readFileSync(path.join(directory, 'first-restore.json'))).outcome, 'needs-attention');
  world.organization = {categories: {spaces: inboxPending(3), settings: {status: 'synced'}}};
  assert.deepEqual([made.firstRestoreStatus(0).status, made.firstRestoreStatus(0).remaining], ['complete', []]);
});

test('the sync key recovered: a restore that stopped waiting for want of it waits again, with a new limit from now, and completes as the phases do', async t => {
  const directory = temporary(t), refused = {status: 'error', error: 'This Mac has no sync key for this account. Recover it in Settings › Account.', restore: {completed: 0, total: null}, pending: {}};
  const {made, world, sent} = progress(directory, {now: 1000, organization: {categories: {spaces: refused, settings: refused}}, profiles: [{profileId: 'Default', connectionId: 'c1', browserMode: 'default'}]});
  made.beginFirstRestore(0);
  await assert.rejects(made.track(0, 'agent', async () => { throw Error(refused.error); }));
  world.now += FIRST_RESTORE_ATTENTION_MS;
  made.reconcile(0);
  await settle();
  assert.equal(JSON.parse(readFileSync(path.join(directory, 'first-restore.json'))).outcome, 'needs-attention');
  // The words open the key; the phases have not run yet.
  world.organization = {categories: {spaces: {status: 'syncing', restore: {completed: 0, total: 40}, pending: {}}, settings: {status: 'syncing', restore: {completed: 0, total: 2}, pending: {}}}};
  made.resumeFirstRestore(0);
  await settle();
  const saved = JSON.parse(readFileSync(path.join(directory, 'first-restore.json')));
  assert.deepEqual([saved.outcome, saved.completedAt, made.firstRestoreStatus(0).active], [undefined, null, true]);
  assert.equal(sent.at(-1).command.params.active, true, 'the card shows the restore going on at once');
  world.now += FIRST_RESTORE_ATTENTION_MS - 1;
  assert.equal(made.firstRestoreStatus(0).active, true, 'its limit runs from the recovery, not from when it stopped');
  await made.track(0, 'agent', async () => {});
  await made.track(0, 'chats', async () => {});
  world.organization = {categories: {spaces: {status: 'synced'}, settings: {status: 'synced'}}};
  assert.equal(made.firstRestoreStatus(0).status, 'complete');
  // A restore already complete, or none at all, is left as it is.
  made.reconcile(0);
  await settle();
  const complete = readFileSync(path.join(directory, 'first-restore.json'), 'utf8');
  made.resumeFirstRestore(0);
  await settle();
  assert.equal(readFileSync(path.join(directory, 'first-restore.json'), 'utf8'), complete);
});

test('the limit runs from the last step forward: counts that rise restart it; a pass that starts over or fails again does not', async t => {
  const spaces = completed => ({status: 'syncing', restore: {completed, total: 900}, pending: {}});
  const {made, world} = progress(temporary(t), {now: 1000, organization: {categories: {spaces: spaces(0), settings: {status: 'synced'}}}});
  made.beginFirstRestore(0);
  await made.track(0, 'agent', async () => {});
  await made.track(0, 'chats', async () => {});
  assert.equal(made.firstRestoreStatus(0).status, 'syncing');
  world.now += FIRST_RESTORE_ATTENTION_MS - 1;
  world.organization.categories.spaces = spaces(512);
  assert.equal(made.firstRestoreStatus(0).status, 'syncing');
  world.now += FIRST_RESTORE_ATTENTION_MS - 1;
  assert.equal(made.firstRestoreStatus(0).status, 'syncing', 'the 512 applied meanwhile gave it another limit');
  world.organization.categories.spaces = {status: 'error', error: 'Native organization apply rejected upsertEntry (INBOX_READ_FAILED)', restore: {completed: 512, total: 900}, pending: {}};
  assert.equal(made.firstRestoreStatus(0).status, 'error');
  world.organization.categories.spaces = spaces(0);
  world.now += 1;
  assert.equal(made.firstRestoreStatus(0).status, 'needs-attention', 'failing, then starting over, is no step forward');
});

test('the card says a phase\'s error in words: a sentence as written, a code as the wait for the service, an engine\'s message never', () => {
  const words = 'Some Spaces, pins or bookmarks couldn’t be added to this Mac. Aux tries again on its own.';
  assert.deepEqual([words, 'BROWSER_NOT_READY', 'Native organization apply rejected upsertBookmark (BOOKMARK_HOME_MISMATCH)', 'Drive head failed: 400', null, 'ERR_SQLITE_ERROR', 'ENOSPC'].map(cardError),
    [words, 'Can’t reach your Aux account yet. Retrying…', 'Sync couldn’t finish. It tries again on its own.', 'Sync couldn’t finish. It tries again on its own.', null,
      'Sync couldn’t finish. It tries again on its own.', 'Sync couldn’t finish. It tries again on its own.']);
});

// The gate's item-by-item pass (build-index.md, sync-progress 1 to 4), against Aux's sync-progress.test.mjs.
import {chat, service, store} from './sync-chats-standin.mjs';
const {createChatSync} = await import(new URL('../src/sync/chats.ts', import.meta.url).href);
const {discoverNow, CHATS_STILL_WAITING, CHATS_AT_LIMIT, chatsSetAside, chatsTooLarge, chatsUnreadable, chatsPicturesFull} = await import(new URL('../src/sync/progress.ts', import.meta.url).href);
const CHAT_OWNER = 'owner-u1-g1';
const chatMac = (directory, name, stub, tracker) => {
  const chats = store();
  return {chats, sync: createChatSync({store: chats, ...tracker ? {progress: tracker} : {}, owner: () => ({identity: CHAT_OWNER, userId: 'u1', generation: 1}), key: async () => Buffer.alloc(32, 5),
    request: stub.request, syncDir: () => path.join(directory, name), log: () => {}, write: work => work()})};
};

test('chat discovery reports deferred work, and completes only after the busy chat restores', async t => {
  const directory = temporary(t), stub = service(), {made} = progress(directory, {owner: CHAT_OWNER});
  const a = chatMac(directory, 'a', stub), b = chatMac(directory, 'b', stub, made);
  const now = () => discoverNow(made, 0, () => made.track(0, 'chats', () => b.sync.discover(0)));
  for (const id of ['done', 'busy']) a.chats.chats.set(id, chat(id, id, 'x'));
  for (const id of ['done', 'busy']) await a.sync.persist(0, id);
  await now();
  const before = made.progress(0).chats.lastSynced;
  a.chats.chats.get('busy').session.title = 'busy, renamed';
  a.chats.chats.get('busy').session.updatedAt = '2026-11-13T12:00:01.000Z';
  await a.sync.persist(0, 'busy');
  a.chats.chats.set('new', chat('new', 'new', 'y'));
  await a.sync.persist(0, 'new');
  b.chats.chats.get('busy').busy = true;
  await assert.rejects(now(), {message: CHATS_STILL_WAITING});
  let chats = made.progress(0).chats;
  assert.deepEqual([chats.status, chats.restore, chats.pending, chats.hasRemoteData, chats.lastSynced], ['pending', {completed: 2, total: 3}, 1, true, before]);
  b.chats.chats.get('busy').busy = false;
  await now();
  chats = made.progress(0).chats;
  assert.deepEqual([chats.status, chats.restore, chats.pending, b.chats.chats.get('busy').session.title], ['synced', {completed: 3, total: 3}, 0, 'busy, renamed']);
  assert.equal(typeof chats.lastSynced, 'number');
});

test('two discoveries in one chat pass count each restored chat once and settle synced', async t => {
  const {made} = progress(temporary(t), {owner: CHAT_OWNER});
  const index = {identity: CHAT_OWNER, generation: 1, sessions: {}};
  const records = ['a', 'b'].map(id => ({id, revision: 1, generation: 1, deletedAt: null}));
  await made.track(0, 'chats', async () => {
    for (let round = 0; round < 2; round++) {
      made.chatRecords(0, index, records);
      for (const record of records) {
        index.sessions[record.id] = {cloudId: record.id, revision: 1};
        made.chatCounts(0, index, record, index.sessions[record.id]);
      }
    }
  });
  const {status, restore, pending} = made.progress(0).chats;
  assert.deepEqual([status, restore, pending], ['synced', {completed: 2, total: 2}, 0]);
});

test('a deletion made here and still to send leaves the chats pending, and does not hold the first restore', async t => {
  const {made} = progress(temporary(t), {owner: CHAT_OWNER, organization: {categories: {spaces: {status: 'synced'}, settings: {status: 'synced'}}}});
  made.beginFirstRestore(0);
  await made.track(0, 'agent', async () => {});
  const index = {identity: CHAT_OWNER, generation: 1, sessions: {gone: {cloudId: 'gone', revision: 2, pendingDelete: true}}};
  const records = ['a', 'b'].map(id => ({id, revision: 1, generation: 1, deletedAt: null}));
  await made.track(0, 'chats', async () => {
    made.chatRecords(0, index, records);
    for (const record of records) {
      index.sessions[record.id] = {cloudId: record.id, revision: 1};
      made.chatCounts(0, index, record, index.sessions[record.id]);
    }
    made.chatCounts(0, index);
  });
  const {status, restore, pending} = made.progress(0).chats;
  assert.deepEqual([status, restore, pending], ['pending', {completed: 2, total: 2}, 1]);
  assert.equal(made.firstRestoreStatus(0).status, 'complete');
});

test('discovery failures and agent conflicts stay visible; a paused owner publishes no late progress', async t => {
  const directory = temporary(t), {made, world} = progress(directory, {owner: CHAT_OWNER});
  const offline = createChatSync({store: store(), owner: () => ({identity: CHAT_OWNER, userId: 'u1', generation: 1}), key: async () => Buffer.alloc(32, 5),
    request: async () => { throw Error('offline'); }, syncDir: () => path.join(directory, 'c'), log: () => {}, write: work => work()});
  await assert.rejects(made.track(0, 'chats', () => offline.discover(0)), /offline/);
  assert.deepEqual([made.progress(0).chats.status, made.progress(0).chats.error, made.progress(0).chats.restore.total], ['error', 'offline', null]);
  world.conflicts = 1;
  await made.track(0, 'agent', async () => {});
  assert.equal(made.progress(0).agent.status, 'pending');
  await made.track(0, 'agent', async () => { world.enabled = false; });
  assert.equal(made.progress(0).agent.status, 'off');
});

test('a restore that needs attention takes the card down as paused, and stops checking', async t => {
  const directory = temporary(t);
  t.mock.timers.enable({apis: ['setTimeout']});
  const {made, sent} = progress(directory, {profiles: [{profileId: 'default', browserMode: 'default', connectionId: 'c1', windowId: 4}]});
  made.beginFirstRestore(0);
  await assert.rejects(made.track(0, 'chats', async () => { throw Error('offline'); }));
  await Promise.resolve();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(sent.map(({command}) => command.params), [{active: true, status: 'error', error: 'Sync couldn’t finish. It tries again on its own.'}]);
  const file = path.join(directory, 'first-restore.json');
  writeFileSync(file, JSON.stringify({...JSON.parse(readFileSync(file)), completedAt: 5, outcome: 'needs-attention'}));
  t.mock.timers.tick(2000);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(sent.at(-1).command.params, {active: false, status: 'paused'}, 'a status the card accepts');
  const count = sent.length;
  t.mock.timers.tick(120_000);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(sent.length, count, 'no further check');
});

test('a full service keeps the chats pending and says why, and Sync now says the same; the first restore still completes', async t => {
  const {made} = progress(temporary(t), {owner: CHAT_OWNER, organization: {categories: {spaces: {status: 'synced'}, settings: {status: 'synced'}}}});
  made.beginFirstRestore(0);
  await made.track(0, 'agent', async () => {});
  const index = {identity: CHAT_OWNER, generation: 1, sessions: {a: {cloudId: 'a', revision: 1}}}, record = {id: 'a', revision: 1, generation: 1, deletedAt: null};
  const discover = () => made.track(0, 'chats', async () => {
    made.chatRecords(0, index, [record]);
    made.chatCounts(0, index, record, index.sessions.a);
    made.chatCounts(0, index);
  });
  await discover();
  made.chatLimit(0, index, 2);
  const {status, error, pending, restore} = made.progress(0).chats;
  assert.deepEqual([status, error, pending, restore], ['pending', CHATS_AT_LIMIT, 2, {completed: 1, total: 1}]);
  await assert.rejects(discoverNow(made, 0, discover), {message: CHATS_AT_LIMIT});
  assert.equal(made.firstRestoreStatus(0).status, 'complete', 'what the account holds came down');
  made.chatLimit(0, index, null);
  assert.deepEqual([made.progress(0).chats.status, made.progress(0).chats.error], ['synced', null]);
});

test('a chat set aside keeps the chats pending and says so, and the first restore still completes', async t => {
  const {made} = progress(temporary(t), {owner: CHAT_OWNER, organization: {categories: {spaces: {status: 'synced'}, settings: {status: 'synced'}}}});
  made.beginFirstRestore(0);
  await made.track(0, 'agent', async () => {});
  const index = {identity: CHAT_OWNER, generation: 1, sessions: {a: {cloudId: 'a', revision: 1}}}, records = [{id: 'a', revision: 1, generation: 1, deletedAt: null}, {id: 'bad', revision: 3, generation: 1, deletedAt: null}];
  const discover = () => made.track(0, 'chats', async () => {
    made.chatRecords(0, index, records);
    for (const record of records) made.chatCounts(0, index, record, index.sessions[record.id]);
    made.chatWaiting(0, index, {setAside: ['bad'], tooLarge: 0, unreadable: 0, picturesFull: 0});
  });
  await discover();
  const {status, error, setAside} = made.progress(0).chats;
  assert.deepEqual([status, error, setAside], ['pending', chatsSetAside(1), 1]);
  await assert.rejects(discoverNow(made, 0, discover), {message: chatsSetAside(1)});
  assert.equal(made.firstRestoreStatus(0).status, 'complete', 'all that this Mac can take came down');
  made.chatWaiting(0, index, {setAside: [], tooLarge: 2, unreadable: 0, picturesFull: 0});
  assert.deepEqual([made.progress(0).chats.status, made.progress(0).chats.error], ['pending', chatsTooLarge(2)]);
  made.chatWaiting(0, index, {setAside: [], tooLarge: 0, unreadable: 1, picturesFull: 0});
  assert.deepEqual([made.progress(0).chats.status, made.progress(0).chats.error], ['pending', chatsUnreadable(1)]);
  made.chatWaiting(0, index, {setAside: [], tooLarge: 0, unreadable: 0, picturesFull: 3});
  assert.deepEqual([made.progress(0).chats.status, made.progress(0).chats.error], ['pending', chatsPicturesFull(3)]);
});

test('Sync now during a discovery gets one more pass that retries what is set aside, after it; a plain ask gets the one under way (S-8)', async () => {
  const {discoveries} = await import(new URL('../src/sync/progress.ts', import.meta.url).href);
  const passes = [];
  let finish;
  const runs = discoveries((accountId, retry) => (passes.push(retry), passes.length === 1 ? new Promise(resolve => { finish = resolve; }) : Promise.resolve()));
  const first = runs.discover(0), plain = runs.discover(0), now = runs.discover(0, true), again = runs.discover(0, true);
  assert.equal(plain, first);
  assert.equal(again, now, 'two asks meanwhile share the one retry');
  finish();
  await now;
  assert.deepEqual(passes, [false, true]);
});
