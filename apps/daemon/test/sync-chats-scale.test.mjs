import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtempSync, readFileSync, rmSync, statSync, writeFileSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {after, test} from 'node:test';
import {chat, service, store} from './sync-chats-standin.mjs';

const {createChatSync, indexFileName} = await import(new URL('../src/sync/chats.ts', import.meta.url).href);
const {createSyncProgress} = await import(new URL('../src/sync/progress.ts', import.meta.url).href);
const root = mkdtempSync(path.join(os.tmpdir(), 'aux-chat-scale-'));
after(() => rmSync(root, {recursive: true, force: true}));

const OWNER = 'owner-u1-g1', RECORDS = 10_000;
const syncOf = (chats, request, name, progress) => createChatSync({
  store: chats, owner: () => ({identity: OWNER, userId: 'u1', generation: 1}), key: async () => Buffer.alloc(32, 5),
  request, syncDir: () => path.join(root, name), log: () => {}, write: work => work(), ...progress ? {progress} : {},
});
const settle = async () => { for (let i = 0; i < 20; i++) await new Promise(resolve => setImmediate(resolve)); };
const ids = (prefix, count) => Array.from({length: count}, (_, index) => `${prefix}${index}`);
const edit = (held, title) => Object.assign(held.session, {title, updatedAt: '2026-11-13T12:00:01.000Z'});

test(`discovery over ${RECORDS} cloud records stays fast and does the same work`, async t => {
  const stub = service(), a = store(), b = store(), macA = syncOf(a, stub.request, 'a'), macB = syncOf(b, stub.request, 'b');
  const groups = {newer: ids('r', 10), both: ids('x', 5), gone: ids('d', 10), goneChanged: ids('k', 3), deleting: ids('p', 3), busy: ids('busy', 2), fresh: ids('n', 20), held: ids('h', 2)};
  // Both Macs hold the first groups at one revision.
  for (const id of [...groups.newer, ...groups.both, ...groups.gone, ...groups.goneChanged, ...groups.deleting, ...groups.busy]) {
    a.chats.set(id, chat(id, `${id} one`, id));
    await macA.persist(0, id);
  }
  await macB.discover(0);
  // Elsewhere: newer versions, new chats, deletions, and a chat named as a local id already synced as another record.
  for (const id of [...groups.newer, ...groups.both, ...groups.busy]) {
    edit(a.chats.get(id), `${id} two`);
    await macA.persist(0, id);
  }
  for (const id of [...groups.fresh, ...groups.held]) {
    a.chats.set(id, chat(id, `${id} new`, id));
    await macA.persist(0, id);
  }
  for (const id of [...groups.gone, ...groups.goneChanged]) macA.queueDelete(0, id);
  await settle();
  // Here: changes of its own, a busy chat, and deletions the service has not taken yet.
  for (const id of [...groups.both, ...groups.goneChanged]) edit(b.chats.get(id), `${id} here`);
  for (const id of groups.busy) b.chats.get(id).busy = true;
  for (const id of groups.deleting) {
    stub.fail.add(`DELETE /sync/sessions/${id}`);
    b.chats.delete(id);
    macB.queueDelete(0, id);
  }
  await settle();
  for (const id of groups.deleting) stub.fail.delete(`DELETE /sync/sessions/${id}`);

  // The rest, up to the limit: chats both Macs already hold at the listed revision.
  const file = path.join(root, 'b', indexFileName('u1')), index = JSON.parse(readFileSync(file, 'utf8'));
  for (const id of groups.held) {
    index.sessions[id] = {cloudId: `${id}-elsewhere`, revision: 1};
    stub.records.set(`${id}-elsewhere`, {id: `${id}-elsewhere`, revision: 1, generation: 1, blobId: randomUUID(), sha256: 'a'.repeat(64), size: 10, updatedAt: new Date().toISOString(), deletedAt: null});
    b.chats.set(id, chat(id, `${id} local`, id));
  }
  // Entries as large as real ones (chat ids are UUIDs): the index passes 2 MB well before the limit.
  const digest = () => randomUUID().replaceAll('-', '').repeat(2);
  while (stub.records.size < RECORDS) {
    const id = randomUUID();
    index.sessions[id] = {cloudId: id, revision: 1, contentDigest: digest(), localState: digest(), originSessionId: id};
    stub.records.set(id, {id, revision: 1, generation: 1, blobId: randomUUID(), sha256: 'a'.repeat(64), size: 10, updatedAt: new Date().toISOString(), deletedAt: null});
    b.chats.set(id, chat(id, id, id));
  }
  writeFileSync(file, JSON.stringify(index));
  assert.ok(statSync(file).size > 2_500_000, 'a full-size index');

  // The service lists 200 at a time, in id order.
  const sorted = () => [...stub.records.values()].sort((left, right) => left.id < right.id ? -1 : left.id > right.id ? 1 : 0);
  const listing = async (accountId, method, target, init) => {
    const url = new URL(target, 'https://api.getaux.co');
    if (method !== 'GET' || url.pathname !== '/sync/sessions') return stub.request(accountId, method, target, init);
    const after = url.searchParams.get('cursor') ?? '', rest = sorted().filter(record => record.id > after);
    return Response.json({items: rest.slice(0, 200), nextCursor: rest.length > 200 ? rest[199].id : null});
  };
  const world = {};
  const progress = createSyncProgress({
    owner: () => OWNER, syncEnabled: () => true, flags: () => ({}), conflicts: () => 0, controlRoot: () => path.join(root, 'control'),
    organization: () => ({}), profiles: () => [], command: async () => {}, closing: () => false, run: work => Promise.resolve().then(work),
    write: work => work(), log: () => {}, now: () => world.now ?? Date.now(),
  });
  const restarted = syncOf(b, listing, 'b', progress);
  b.calls.length = 0;
  // Backups the discovery queues wait 5 s; this test reads only what discovery itself did.
  t.mock.timers.enable({apis: ['setTimeout']});
  const started = performance.now();
  await progress.track(0, 'chats', () => restarted.discover(0)).catch(() => {});
  const elapsed = performance.now() - started;
  t.mock.timers.reset();

  const records = [...stub.records.values()], titles = id => b.chats.get(id)?.session.title;
  const count = kind => b.calls.filter(call => call[0] === kind).length;
  const {status, restore, pending} = progress.progress(0).chats;
  assert.deepEqual({
    restored: count('restore'), removed: count('remove'), status, restore, pending,
    records: records.length, deleted: records.filter(record => record.deletedAt).length, conflictCopies: records.filter(record => record.id.includes('-conflict-')).length,
    newer: groups.newer.map(titles), both: groups.both.map(titles), gone: groups.gone.map(titles), goneChanged: groups.goneChanged.map(titles),
    deleting: groups.deleting.map(id => stub.records.get(id).deletedAt !== null), busy: groups.busy.map(titles), fresh: groups.fresh.map(titles),
    held: groups.held.map(id => [titles(id), [...b.chats.keys()].filter(key => key.startsWith(`${id}-restored-`)).map(titles)]),
  }, {
    restored: 32, removed: 10, status: 'pending', restore: {completed: 9990, total: 10000}, pending: 10,
    records: 10008, deleted: 16, conflictCopies: 8,
    newer: groups.newer.map(id => `${id} two`), both: groups.both.map(id => `${id} here`), gone: groups.gone.map(() => undefined), goneChanged: groups.goneChanged.map(id => `${id} here`),
    deleting: groups.deleting.map(() => true), busy: groups.busy.map(id => `${id} one`), fresh: groups.fresh.map(id => `${id} new`),
    held: groups.held.map(id => [`${id} local`, [`${id} new`]]),
  });
  assert.ok(elapsed < 5000, `discovery over ${RECORDS} records took ${Math.round(elapsed)} ms`);
});

test('a listing past 10,000 records, as today\'s service keeps every deletion, is read to its end', async () => {
  const stub = service(), chats = store();
  for (let n = 0; n < 12_000; n++) {
    const id = `t${String(n).padStart(5, '0')}`;
    stub.records.set(id, {id, revision: 2, generation: 1, blobId: null, sha256: null, size: null, updatedAt: new Date().toISOString(), deletedAt: new Date().toISOString()});
  }
  const started = performance.now();
  await syncOf(chats, stub.request, 'tombstones').discover(0);
  assert.ok(stub.listings.length > 50 && performance.now() - started < 5000, `${stub.listings.length} pages in ${Math.round(performance.now() - started)} ms`);
});
