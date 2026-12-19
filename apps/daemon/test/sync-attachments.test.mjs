import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync, mkdirSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {after, test} from 'node:test';
import {boundIn, chat, SEALED, service, store} from './sync-chats-standin.mjs';

const {createChatSync, ATTACHMENT_TEXT, indexFileName, picturePath} = await import(new URL('../src/sync/chats.ts', import.meta.url).href);
const {attachmentToken, openAttachment} = await import(new URL('../src/sync/attachment-crypto.ts', import.meta.url).href);
const root = mkdtempSync(path.join(os.tmpdir(), 'aux-attachments-'));
after(() => rmSync(root, {recursive: true, force: true}));

const {createFilesChannel} = await import(new URL('../src/remote/files-channel.ts', import.meta.url).href);
const {prepareFileAttachment, readStoredAttachment, writeRestoredAttachment} = await import(new URL('../src/data/attachments.ts', import.meta.url).href);

const KEY = Buffer.alloc(32, 5), sha = bytes => createHash('sha256').update(bytes).digest('hex');
/** `world.keyless`: this Mac has no sync key (`device_required`); `world.retired`: every Mac of the account seals; `world.logs`
 * holds what it said, `world.reads` the files it read. */
function mac(name, stub, world = {synced: true}, chats = store()) {
  const taskDir = id => path.join(root, name, 'sessions', id);
  world.logs ??= [];
  world.reads ??= [];
  const sync = createChatSync({store: chats, owner: () => world.synced ? {identity: 'owner-u1-g1', userId: 'u1', generation: 1} : null, transfer: () => world.transfer ?? 'account-0',
    key: async () => { if (world.keyless) throw Error('This Mac has no sync key for this account.'); return Buffer.from(KEY); },
    request: stub.request, syncDir: () => path.join(root, name, 'sync'), log: message => world.logs.push(message), write: work => work(),
    readableRetired: async () => !!world.retired,
    readAttachment: (_accountId, id, file) => (world.reads.push(`${id}:${file}`), readStoredAttachment(taskDir(id), file, 1024 * 1024))});
  return {chats, sync, world, taskDir};
}
/** The Mac's attachment journals, and each made due now (a minute, or six hours, on). */
const journals = name => readdirSync(path.join(root, name, 'sync')).filter(file => /^cloud-attachment-[a-f0-9]{64}\.json$/.test(file)).map(file => path.join(root, name, 'sync', file));
const due = name => journals(name).forEach(file => writeFileSync(file, JSON.stringify({...JSON.parse(readFileSync(file, 'utf8')), retryAt: 0})));
const indexOn = name => JSON.parse(readFileSync(path.join(root, name, 'sync', indexFileName('u1')), 'utf8'));
const photo = {id: 'att-1', name: 'garden.png', mimeType: 'image/png', path: './attachments/garden.png'};
const bytes = Buffer.from('PNG garden');
const attachmentCalls = stub => stub.calls.filter(call => /attachment/.test(call));
const context = (family, ident, kind = 'file') => ({userId: 'u1', generation: 1, family, kind, ident});
const sealedAt = (family, ident, kind) => `attachments/${attachmentToken(KEY, context(family, ident, kind))}`;
/** The one binding `family` holds, with its blob. */
const only = (stub, family) => {
  const held = boundIn(stub, family);
  assert.equal(held.length, 1, `${family} holds one binding: ${held.map(([at]) => at)}`);
  return {...held[0][1], blob: stub.blobs.get(held[0][1].id)};
};

async function publishChat(macInstance, id = 'c1') {
  macInstance.chats.chats.set(id, chat(id, 'Garden', 'photo'));
  await macInstance.sync.persist(0, id);
}

test('an upload in a synced chat is sealed, bound at its token, and says nothing of its name, type or content; incognito, ephemeral or not synced makes none', async () => {
  const stub = service(), a = mac('a1', stub);
  await publishChat(a);
  stub.calls.length = 0;
  await a.sync.backupAttachment(0, {id: 'c1'}, photo, async file => (assert.equal(file, 'attachments/garden.png'), bytes));
  assert.deepEqual(attachmentCalls(stub).map(call => call.replace(/[a-f0-9-]{36}/, '<id>')),
    ['POST /attachments/intents', 'POST /attachments/<id>/upload-url', 'PUT /attachments/<id>/object-upload', 'POST /attachments/<id>/commit', 'PUT /attachment-sessions/c1/files']);
  const bound = only(stub, 'c1');
  assert.deepEqual([bound.localPath, bound.attachmentId, bound.mimeType, bound.blob.intent.name, bound.sha256], [sealedAt('c1', 'attachments/garden.png'),
    sealedAt('c1', 'attachments/garden.png').slice(12), SEALED, `file-${sha(bound.blob.bytes)}`, sha(bound.blob.bytes)], 'opaque name, type, path and id; the hash is the ciphertext\'s');
  assert.ok(!bound.blob.bytes.includes(bytes) && !bound.blob.bytes.includes(Buffer.from('garden')) && bound.sha256 !== sha(bytes));
  assert.deepEqual(openAttachment(KEY, context('c1', 'attachments/garden.png'), bound.blob.bytes), {header: {id: 'att-1', name: 'garden.png', type: 'image/png'}, bytes});

  const quiet = service(), off = mac('a2', quiet, {synced: false}), b = mac('a3', quiet);
  for (const [sync, chatRow, file] of [[off.sync, {id: 'c1'}, photo.path], [b.sync, {id: 'c1', incognito: true}, photo.path], [b.sync, {id: 'c1', ephemeral: true}, photo.path],
    [b.sync, {id: 'c1'}, 'artifacts/report.md'], [b.sync, {id: 'c1'}, 'attachments/../x']]) {
    await sync.backupAttachment(0, chatRow, {...photo, path: file}, async () => assert.fail('nothing read'));
    await sync.forgetAttachment(0, chatRow, file);
    assert.equal(await sync.restoreAttachment(0, chatRow, file, async () => assert.fail('nothing written')), null);
  }
  assert.deepEqual(quiet.calls, []);
});

test('a backup that fails throws to its caller (which keeps the upload); an account that changes mid-way stops it', async () => {
  const stub = service(), a = mac('b1', stub);
  await publishChat(a);
  stub.fail.add('PUT /attachment-sessions/c1/files');
  await assert.rejects(a.sync.backupAttachment(0, {id: 'c1'}, photo, async () => bytes));
  stub.fail.clear();
  await assert.rejects(a.sync.backupAttachment(0, {id: 'c1'}, photo, async () => (a.world.transfer = 'account-0-again', bytes)), {message: ATTACHMENT_TEXT.changed});
});

test('a missing attachment is restored from its seal with its own id, name and type; none on the service is null; a wrong sha256 writes nothing', async () => {
  const stub = service(), a = mac('c1', stub), written = [];
  await publishChat(a);
  await a.sync.backupAttachment(0, {id: 'c1'}, photo, async () => bytes);
  await a.sync.backupAttachment(0, {id: 'c1'}, {...photo, id: 'att-2', mimeType: 'image/x-garden', path: 'attachments/odd.bin'}, async () => bytes);
  const write = async file => (written.push(file), `./attachments/${file.name}`);
  const [one, two] = await Promise.all([a.sync.restoreAttachment(0, {id: 'c1'}, 'attachments/garden.png', write), a.sync.restoreAttachment(0, {id: 'c1'}, './attachments/garden.png', write)]);
  assert.deepEqual([one, two, written.length], ['./attachments/garden.png', './attachments/garden.png', 1], 'two reads share one restore');
  assert.deepEqual({...written[0], data: Buffer.from(written[0].data, 'base64').toString()}, {id: 'att-1', name: 'garden.png', mimeType: 'image/png', data: 'PNG garden'});
  await a.sync.restoreAttachment(0, {id: 'c1'}, 'attachments/odd.bin', write);
  assert.deepEqual([written[1].id, written[1].mimeType], ['att-2', 'image/x-garden'], 'its own type, which the service never held');
  assert.equal(await a.sync.restoreAttachment(0, {id: 'c1'}, 'attachments/never.png', write), null);
  const bound = stub.bindings.get(`c1:${sealedAt('c1', 'attachments/garden.png')}`);
  bound.sha256 = 'f'.repeat(64);
  await assert.rejects(a.sync.restoreAttachment(0, {id: 'c1'}, 'attachments/garden.png', write), {message: ATTACHMENT_TEXT.integrity});
  bound.size = 3;
  await assert.rejects(a.sync.restoreAttachment(0, {id: 'c1'}, 'attachments/garden.png', write), {message: ATTACHMENT_TEXT.overSize});
  bound.id = 'not-a-uuid';
  await assert.rejects(a.sync.restoreAttachment(0, {id: 'c1'}, 'attachments/garden.png', write), {message: ATTACHMENT_TEXT.metadata});
  assert.equal(written.length, 2);
});

test('a sealed blob changed, or moved to another chat, path or account, does not open: nothing is written', async () => {
  const stub = service(), a = mac('tamper', stub), written = [];
  await publishChat(a, 'c1');
  await publishChat(a, 'c2');
  await a.sync.backupAttachment(0, {id: 'c1'}, photo, async () => bytes);
  const write = async file => (written.push(file), './attachments/x');
  const original = only(stub, 'c1'), copyAs = (family, localPath, blob = original.blob) => {
    const sha256 = sha(blob.bytes), id = `00000000-0000-4000-8000-${String(stub.blobs.size).padStart(12, '0')}`;
    stub.blobs.set(id, {...blob, bytes: Buffer.from(blob.bytes)});
    stub.bindings.set(`${family}:${localPath}`, {...original, id, sha256, size: blob.bytes.length, localPath, attachmentId: localPath.slice(12)});
    return stub.blobs.get(id);
  };
  // The service moves c1's blob to c2, at the token c2's own file of that name would have.
  copyAs('c2', sealedAt('c2', 'attachments/garden.png'));
  await assert.rejects(a.sync.restoreAttachment(0, {id: 'c2'}, 'attachments/garden.png', write), {message: ATTACHMENT_TEXT.integrity}, 'moved between chats');
  copyAs('c1', sealedAt('c1', 'attachments/other.png'));
  await assert.rejects(a.sync.restoreAttachment(0, {id: 'c1'}, 'attachments/other.png', write), {message: ATTACHMENT_TEXT.integrity}, 'moved between paths');
  const changed = copyAs('c1', sealedAt('c1', 'attachments/garden.png'));
  changed.bytes[40] ^= 1;
  stub.bindings.get(`c1:${sealedAt('c1', 'attachments/garden.png')}`).sha256 = sha(changed.bytes);
  await assert.rejects(a.sync.restoreAttachment(0, {id: 'c1'}, 'attachments/garden.png', write), {message: ATTACHMENT_TEXT.integrity}, 'a changed byte');
  assert.throws(() => openAttachment(KEY, {...context('c1', 'attachments/garden.png'), userId: 'u2'}, original.blob.bytes), 'another account');
  assert.throws(() => openAttachment(KEY, {...context('c1', 'attachments/garden.png'), generation: 2}, original.blob.bytes), 'another generation');
  assert.deepEqual(written, []);
});

test('a delete removes the chat\'s sealed and readable records for that path; a failing DELETE throws, so the file stays', async () => {
  const stub = service(), a = mac('d1', stub);
  await publishChat(a);
  await a.sync.backupAttachment(0, {id: 'c1'}, photo, async () => bytes);
  stub.readable('c1', 'attachments/garden.png', bytes);
  stub.fail.add('DELETE /attachment-sessions/c1/files');
  await assert.rejects(a.sync.forgetAttachment(0, {id: 'c1'}, './attachments/garden.png'));
  assert.equal(boundIn(stub, 'c1').length, 2);
  stub.fail.clear();
  await a.sync.forgetAttachment(0, {id: 'c1'}, './attachments/garden.png');
  assert.deepEqual(boundIn(stub, 'c1'), []);
});

test('a chat another Mac first published binds its attachments under that chat\'s id', async () => {
  const stub = service(), a = mac('e1', stub), b = mac('e2', stub);
  a.chats.chats.set('c1', chat('c1', 'Plan', 'one'));
  await a.sync.persist(0, 'c1');
  await b.sync.discover(0);
  a.chats.chats.get('c1').session.title = 'Plan A';
  a.chats.chats.get('c1').session.updatedAt = '2026-11-13T12:00:01.000Z';
  b.chats.chats.get('c1').session.title = 'Plan B';
  b.chats.chats.get('c1').session.updatedAt = '2026-11-13T12:00:01.000Z';
  await a.sync.persist(0, 'c1');
  await b.sync.persist(0, 'c1');
  await a.sync.discover(0);
  const copy = [...a.chats.chats.keys()].find(id => id.startsWith('c1-conflict-'));
  assert.ok(copy, 'the conflict copy arrived');
  await a.sync.backupAttachment(0, {id: copy}, photo, async () => bytes);
  assert.equal(only(stub, 'c1').localPath, sealedAt('c1', 'attachments/garden.png'), 'bound under the chat it was first published as');
});

test('a temporary outage leaves desktop attachments queued across restart, including a committed blob awaiting binding', async () => {
  const stub = service(), a = mac('restart', stub), chatRow = {id: 'c1'};
  await publishChat(a, chatRow.id);
  const stored = await prepareFileAttachment(a.taskDir(chatRow.id), {...photo, path: undefined, data: bytes.toString('base64')}, work => work());
  stub.fail.add('POST /attachments/intents');
  await assert.rejects(a.sync.backupAttachment(0, chatRow, stored));
  assert.equal(stub.bindings.size, 0);

  stub.fail.clear();
  stub.fail.add('PUT /attachment-sessions/c1/files');
  const restarted = mac('restart', stub, a.world, a.chats), tried = stub.calls.length;
  await restarted.sync.retryUnsent(0);
  assert.deepEqual([stub.bindings.size, stub.calls.slice(tried).filter(call => call === 'POST /attachments/intents').length], [0, 0], 'it waits its minute, across the restart');
  due('restart');
  await restarted.sync.retryUnsent(0);
  assert.equal(stub.bindings.size, 0);
  const intents = stub.calls.filter(call => call === 'POST /attachments/intents').length;

  stub.fail.clear();
  due('restart');
  await mac('restart', stub, a.world, a.chats).sync.retryUnsent(0);
  assert.equal(stub.calls.filter(call => call === 'POST /attachments/intents').length, intents, 'retry reused its committed blob');
  assert.equal(stub.bindings.size, 1);
});

test('a phone upload acknowledges the local file before its first snapshot, then another Mac can restore it', async () => {
  const stub = service(), bound = Promise.withResolvers();
  const a = mac('phone-source', {...stub, async request(accountId, method, target, init) {
    const result = await stub.request(accountId, method, target, init);
    if (method === 'PUT' && target === '/attachment-sessions/c1/files') bound.resolve();
    return result;
  }}), b = mac('phone-destination', stub), chatRow = {id: 'c1'};
  const dir = a.taskDir(chatRow.id);
  const cloudBackup = Promise.withResolvers();
  a.chats.chats.set(chatRow.id, chat(chatRow.id, 'Garden', 'photo'));
  const source = createFilesChannel({chatId: 'c1', exists: () => true, taskDir: dir, write: work => work(), log: assert.fail,
    async uploaded(attachment) {
      assert.equal(readFileSync(path.join(dir, attachment.path), 'utf8'), 'PNG garden');
      a.sync.backupAttachment(0, chatRow, attachment).then(cloudBackup.resolve, cloudBackup.reject);
    },
  });
  const uploaded = Promise.withResolvers();
  source.onMessage(text => {
    const frame = JSON.parse(text);
    if (frame.op === 'done') uploaded.resolve(frame.attachment);
  });
  for (const frame of [{op: 'put', ...photo, size: bytes.length}, {op: 'chunk', id: photo.id, data: bytes.toString('base64')}, {op: 'end', id: photo.id}]) {
    source.send(JSON.stringify(frame));
  }
  const attachment = await uploaded.promise;
  await cloudBackup.promise;
  assert.deepEqual(stub.calls, [], 'the acknowledged upload is already local and has not contacted the service');
  await a.sync.persist(0, chatRow.id);
  await bound.promise;
  await b.sync.discover(0);

  const restored = Promise.withResolvers(), chunks = [];
  const destination = createFilesChannel({
    chatId: chatRow.id, exists: () => b.chats.exists(0, chatRow.id), taskDir: b.taskDir(chatRow.id), write: work => work(), log: assert.fail,
    recoverAttachment: file => b.sync.restoreAttachment(0, chatRow, file, record => writeRestoredAttachment(b.taskDir(chatRow.id), record, work => work())),
  });
  destination.onMessage(text => {
    const frame = JSON.parse(text);
    if (frame.op === 'chunk') chunks.push(Buffer.from(frame.data, 'base64'));
    if (frame.op === 'end') restored.resolve(Buffer.concat(chunks));
  });
  destination.send(JSON.stringify({op: 'get', id: 'read', path: attachment.path}));
  assert.deepEqual(await restored.promise, bytes);
});

test('the service retiring a late upload clears its retry journal when the local chat was deleted', async () => {
  const stub = service(), chatRow = {id: 'c1'}, chats = store();
  const binding = Promise.withResolvers(), release = Promise.withResolvers();
  const macWithUpload = mac('deleted-during-upload', {...stub, async request(accountId, method, route, init) {
    if (method === 'PUT' && route === '/attachment-sessions/c1/files') {
      binding.resolve();
      await release.promise;
      return Response.json({error: {code: 'SESSION_BACKUP_DELETED'}}, {status: 410});
    }
    return stub.request(accountId, method, route, init);
  }}, undefined, chats);

  await publishChat(macWithUpload, chatRow.id);
  const stored = await prepareFileAttachment(macWithUpload.taskDir(chatRow.id), {...photo, path: undefined, data: bytes.toString('base64')}, work => work());
  const backup = macWithUpload.sync.backupAttachment(0, chatRow, stored);
  await binding.promise;
  chats.chats.delete(chatRow.id);
  release.resolve();
  await backup;
  assert.ok(readdirSync(path.join(root, 'deleted-during-upload', 'sync')).every(file => !file.startsWith('cloud-attachment-')));
});

test('a chat deleted before its first snapshot leaves no attachment request or binding', async () => {
  const stub = service(), a = mac('deleted-before-snapshot', stub), chatRow = {id: 'c1'};
  a.chats.chats.set(chatRow.id, chat(chatRow.id, 'Garden', 'photo'));
  const folder = a.taskDir(chatRow.id);
  const stored = await prepareFileAttachment(folder, {...photo, path: undefined, data: bytes.toString('base64')}, work => work());
  await a.sync.backupAttachment(0, chatRow, stored);
  assert.deepEqual(readFileSync(path.join(folder, stored.path)), bytes);

  const afterRestart = mac('deleted-before-snapshot', stub, a.world, a.chats);
  await afterRestart.sync.retryUnsent(0);
  assert.deepEqual(stub.calls, [], 'the durable retry also waits for a chat snapshot');

  a.chats.chats.delete(chatRow.id);
  afterRestart.sync.queueDelete(0, chatRow.id);
  await afterRestart.sync.discover(0);
  await afterRestart.sync.retryUnsent(0);
  assert.deepEqual(stub.calls, ['GET /sync/sessions'], 'nothing discloses the deleted chat or its attachment');
  assert.equal(stub.bindings.size, 0);
  assert.deepEqual(readdirSync(path.join(root, 'deleted-before-snapshot', 'sync')).filter(name => !name.startsWith('cloud-session-index-')), []);
});

test('a chat deleted elsewhere that goes as a copy of its own takes the files the person attached into its own family, from this Mac', async () => {
  const stub = service(), a = mac('copy-a', stub), b = mac('copy-b', stub);
  const withPhoto = () => ({...chat('c1', 'Garden', 'photo'), rows: [{id: '0', msg: {role: 'user', content: 'Look.', timestamp: 1, attachments: [photo]}}]});
  a.chats.chats.set('c1', withPhoto());
  await a.sync.persist(0, 'c1');
  const stored = await prepareFileAttachment(a.taskDir('c1'), {...photo, path: undefined, data: bytes.toString('base64')}, work => work());
  await a.sync.backupAttachment(0, {id: 'c1'}, {...photo, path: stored.path});
  await b.sync.discover(0);
  await prepareFileAttachment(b.taskDir('c1'), {...photo, path: undefined, data: bytes.toString('base64')}, work => work());
  // B goes on with the chat; A deletes it before B's backup.
  b.chats.chats.get('c1').rows.push({id: '1', msg: {role: 'assistant', content: 'A fine garden.', timestamp: 2}});
  a.chats.chats.delete('c1');
  a.sync.queueDelete(0, 'c1');
  await new Promise(resolve => setTimeout(resolve, 50));
  await b.sync.discover(0);
  const copy = [...stub.records.keys()].find(id => id.startsWith('c1-conflict-'));
  assert.ok(copy, 'B\'s work is kept as a copy');
  const bound = only(stub, copy);
  assert.equal(bound.localPath, sealedAt(copy, 'attachments/garden.png'), 'its attachment is in its own family');
  assert.deepEqual(openAttachment(KEY, context(copy, 'attachments/garden.png'), bound.blob.bytes).bytes, bytes, 'from this Mac\'s copy, sealed for that family');
});

// LEGACY: a build before sealing.

test('a readable attachment from a build before sealing is restored as before and sealed in place; the readable one stays for those builds until every Mac seals', async () => {
  const stub = service(), a = mac('legacy-restore', stub), written = [];
  await publishChat(a);
  stub.readable('c1', 'attachments/garden.png', bytes, {name: 'garden.png', contentType: 'image/png', attachmentId: 'att-1'});
  const folder = a.taskDir('c1');
  const restored = await a.sync.restoreAttachment(0, {id: 'c1'}, 'attachments/garden.png', file => (written.push(file), writeRestoredAttachment(folder, file, work => work())));
  assert.deepEqual([restored, written[0].id, written[0].mimeType, Buffer.from(written[0].data, 'base64')], ['./attachments/garden.png', 'att-1', 'image/png', bytes]);
  await new Promise(resolve => setTimeout(resolve, 50));
  const sealed = stub.bindings.get(`c1:${sealedAt('c1', 'attachments/garden.png')}`);
  assert.deepEqual(openAttachment(KEY, context('c1', 'attachments/garden.png'), stub.blobs.get(sealed.id).bytes).header, {id: 'att-1', name: 'garden.png', type: 'image/png'}, 'sealed with its own id, name and type');
  assert.ok(stub.bindings.has('c1:attachments/garden.png'), 'a build before sealing still finds the readable one');
  assert.deepEqual(indexOn('legacy-restore').sessions.c1.readable, ['attachments/garden.png'], 'seen beside its sealed twin');
  // Once every Mac seals, it goes, and its blob is retired.
  const readableId = stub.bindings.get('c1:attachments/garden.png').id;
  a.world.retired = true;
  await mac('legacy-restore', stub, a.world, a.chats).sync.retryUnsent(0);
  assert.deepEqual([stub.bindings.has('c1:attachments/garden.png'), stub.retired.has(readableId), indexOn('legacy-restore').sessions.c1.readable], [false, true, undefined]);
  // Without the key the readable one is still restored, and nothing is sent.
  const keyless = mac('legacy-restore-keyless', stub, {synced: true, keyless: true}), before = stub.calls.length;
  stub.readable('c1', 'attachments/plan.txt', Buffer.from('plan'), {contentType: 'text/plain', attachmentId: 'att-9'});
  await publishChat(keyless, 'c1').catch(() => {});
  const plan = await keyless.sync.restoreAttachment(0, {id: 'c1'}, 'attachments/plan.txt', async file => (written.push(file), './attachments/plan.txt'));
  assert.deepEqual([plan, written.at(-1).mimeType, stub.calls.slice(before).filter(call => call.startsWith('POST') || call.startsWith('PUT') || call.startsWith('DELETE'))],
    ['./attachments/plan.txt', 'text/plain', []]);
});

/** A Mac from before sealing's journal and index, as 717 left them: `chats` already backed up, each with a file the person
 * attached bound readable, and a picture bound readable. */
async function as717(name, stub, chatIds, size = bytes.length) {
  const a = mac(name, stub), file = size === bytes.length ? bytes : Buffer.alloc(size, 4);
  for (const id of chatIds) {
    const picture = {type: 'image', data: Buffer.alloc(500, id.length).toString('base64'), mimeType: 'image/png'};
    a.chats.chats.set(id, {...chat(id, 'Old', 'x'), rows: [{id: '0', msg: {role: 'user', content: 'Look.', timestamp: 1, attachments: [{...photo, path: './attachments/garden.png'}]}},
      {id: '1', msg: {role: 'toolResult', toolCallId: 't', content: [picture], timestamp: 2}}]});
    mkdirSync(path.join(a.taskDir(id), 'attachments'), {recursive: true});
    writeFileSync(path.join(a.taskDir(id), 'attachments', 'garden.png'), file);
  }
  for (const id of chatIds) await a.sync.persist(0, id);
  // What 717 bound: each file and picture readable, and its index naming the pictures as bound.
  const index = indexOn(name);
  for (const [at, held] of [...stub.bindings]) (stub.bindings.delete(at), stub.retired.add(held.id));
  for (const id of chatIds) {
    const picture = Buffer.alloc(500, id.length);
    stub.readable(id, 'attachments/garden.png', file, {name: 'garden.png', contentType: 'image/png', attachmentId: 'att-1'});
    stub.readable(id, picturePath(sha(picture)), picture, {name: `picture-${sha(picture)}`, contentType: 'image/png', purpose: 'picture', attachmentId: `picture-${sha(picture)}`});
    Object.assign(index.sessions[id], {pictures: [sha(picture)]});
    delete index.sessions[id].picturesOwed;
  }
  delete index.attachmentScan;
  writeFileSync(path.join(root, name, 'sync', indexFileName('u1')), JSON.stringify(index));
  return a;
}
const readableLeft = stub => [...stub.bindings].filter(([, bound]) => bound.mimeType !== SEALED).map(([at]) => at);
const sealedFiles = stub => [...stub.bindings].filter(([, bound]) => bound.mimeType === SEALED && stub.blobs.get(bound.id).intent.purpose === 'attachment').length;

test('this Mac\'s own readable files and pictures are sealed by the minute poll, at most 20 files a poll, outside the account\'s queue, then never looked for again', async () => {
  const stub = service(), ids = Array.from({length: 25}, (_, n) => `c${String(n).padStart(2, '0')}`), old = await as717('legacy-scan', stub, ids);
  const a = mac('legacy-scan', stub, old.world, old.chats), perPoll = [];
  for (let poll = 0; poll < 6; poll++) {
    const before = sealedFiles(stub);
    await a.sync.retryUnsent(0);
    perPoll.push(sealedFiles(stub) - before);
  }
  assert.ok(perPoll.every(count => count <= 20) && perPoll.reduce((sum, count) => sum + count) === 25, `per poll: ${perPoll}`);
  for (const id of ids) assert.ok(stub.bindings.has(`${id}:${sealedAt(id, 'attachments/garden.png')}`) && stub.bindings.has(`${id}:${sealedAt(id, sha(Buffer.alloc(500, id.length)), 'picture')}`));
  assert.equal(readableLeft(stub).length, 50, 'the readable ones stay while a build before sealing may read them');
  const index = indexOn('legacy-scan');
  assert.deepEqual([index.attachmentScan, index.sessions.c00.readable], [true, ['attachments/garden.png', picturePath(sha(Buffer.alloc(500, 3)))]]);
  const calls = stub.calls.length;
  await a.sync.retryUnsent(0);
  assert.equal(stub.calls.length, calls, 'nothing more to look for');
  // Another Mac restores the files and pictures from their seals alone.
  const b = mac('legacy-scan-b', stub), written = [];
  await b.sync.discover(0);
  assert.deepEqual(b.chats.chats.get('c00').rows[1].msg.content[0].data, Buffer.alloc(500, 3).toString('base64'));
  await b.sync.restoreAttachment(0, {id: 'c00'}, 'attachments/garden.png', async file => (written.push(file), './attachments/garden.png'));
  assert.deepEqual(Buffer.from(written[0].data, 'base64'), bytes);
  // Once every Mac seals, the readable ones go, about 50 chats a poll.
  a.world.retired = true;
  await mac('legacy-scan', stub, a.world, a.chats).sync.retryUnsent(0);
  assert.deepEqual(readableLeft(stub), []);
});

test('the look\'s uploads never hold the account\'s queue: a chat backs up while they are under way', async () => {
  const stub = service(), old = await as717('legacy-queue', stub, ['c1', 'c2'], 4000), release = Promise.withResolvers(), started = Promise.withResolvers();
  const a = mac('legacy-queue', {...stub, async request(accountId, method, target, init) {
    if (method === 'PUT' && target.endsWith('/object-upload') && Buffer.byteLength(init.body) > 1000 && Buffer.from(init.body).includes(Buffer.from('AXS1'))) {
      started.resolve();
      await release.promise;
    }
    return stub.request(accountId, method, target, init);
  }}, old.world, old.chats);
  stub.state.quota = 10 * 1024 * 1024;
  await a.sync.retryUnsent(0);
  const poll = a.sync.retryUnsent(0);
  await started.promise;
  a.chats.chats.set('c9', chat('c9', 'Meanwhile', 'x'));
  await a.sync.persist(0, 'c9');
  assert.ok(stub.records.has('c9'), 'backed up while an upgrade upload hangs');
  release.resolve();
  await poll;
});

test('a full account\'s storage, a rate or a Worker before sealing makes a waiting upload wait, doubling, not re-read each minute; the look holds; the rate goes untouched', async () => {
  const stub = service(), old = await as717('legacy-full', stub, ['c1', 'c2', 'c3']);
  const a = mac('legacy-full', stub, old.world, old.chats), media = stub.state.started.media;
  stub.state.quota = stub.stored();
  await a.sync.retryUnsent(0);
  await a.sync.retryUnsent(0);
  const first = journals('legacy-full').map(file => JSON.parse(readFileSync(file, 'utf8')));
  assert.ok(first.length === 3 && first.every(pending => pending.upgrade && pending.retryAt > Date.now() && pending.delay === 60_000), JSON.stringify(first));
  assert.equal(stub.state.started.media, media, 'a refusal for storage spends none of the rate');
  const reads = a.world.reads.length;
  for (let poll = 0; poll < 3; poll++) await a.sync.retryUnsent(0);
  assert.equal(a.world.reads.length, reads, 'nothing read or sealed again before its time');
  due('legacy-full');
  await a.sync.retryUnsent(0);
  assert.ok(journals('legacy-full').every(file => JSON.parse(readFileSync(file, 'utf8')).delay === 120_000), 'its next wait doubles');
  // A Worker from before sealing refuses the type: the same.
  const legacy = service(), b = mac('legacy-old-worker', legacy);
  legacy.state.legacy = true;
  await publishChat(b);
  await assert.rejects(b.sync.backupAttachment(0, {id: 'c1'}, photo, async () => bytes));
  assert.equal(JSON.parse(readFileSync(journals('legacy-old-worker')[0], 'utf8')).delay, 60_000);
  // Room again: it goes.
  stub.state.quota = 1_073_741_824;
  due('legacy-full');
  await a.sync.retryUnsent(0);
  assert.equal(sealedFiles(stub), 3);
});

test('two Macs sealing the same files at once, or one cut short, leave one sealed copy each and lose nothing; the earlier copy is retired', async () => {
  const stub = service(), old = await as717('legacy-two-a', stub, ['c1']);
  const a = mac('legacy-two-a', stub, old.world, old.chats);
  // B has the same chat and file, from before sealing too.
  const b = mac('legacy-two-b', stub);
  b.chats.chats.set('c1', structuredClone(old.chats.chats.get('c1')));
  mkdirSync(path.join(b.taskDir('c1'), 'attachments'), {recursive: true});
  writeFileSync(path.join(b.taskDir('c1'), 'attachments', 'garden.png'), bytes);
  await b.sync.discover(0);
  const saved = indexOn('legacy-two-b');
  delete saved.attachmentScan;
  writeFileSync(path.join(root, 'legacy-two-b', 'sync', indexFileName('u1')), JSON.stringify(saved));
  // A is cut short after its sealed upload: binding it fails once.
  const flaky = {cut: true};
  const cutting = mac('legacy-two-a', {...stub, async request(accountId, method, target, init) {
    if (flaky.cut && method === 'PUT' && target === '/attachment-sessions/c1/files' && JSON.parse(init.body).localPath === sealedAt('c1', 'attachments/garden.png')) {
      flaky.cut = false;
      return Response.json({error: {code: 'UNAVAILABLE'}}, {status: 503});
    }
    return stub.request(accountId, method, target, init);
  }}, a.world, a.chats), other = mac('legacy-two-b', stub, b.world, b.chats);
  for (let poll = 0; poll < 3; poll++) {
    await Promise.all([cutting.sync.retryUnsent(0), other.sync.retryUnsent(0)]);
    due('legacy-two-a');
    due('legacy-two-b');
  }
  const intents = stub.calls.filter(call => call === 'POST /attachments/intents').length;
  assert.deepEqual(boundIn(stub, 'c1').map(([at]) => at).sort(), [sealedAt('c1', 'attachments/garden.png'), sealedAt('c1', sha(Buffer.alloc(500, 2)), 'picture'), 'attachments/garden.png', picturePath(sha(Buffer.alloc(500, 2)))].sort());
  assert.deepEqual(openAttachment(KEY, context('c1', 'attachments/garden.png'), stub.blobs.get(stub.bindings.get(`c1:${sealedAt('c1', 'attachments/garden.png')}`).id).bytes).bytes, bytes);
  const sealedBlobs = [...stub.blobs].filter(([, blob]) => blob.intent.purpose === 'attachment' && blob.intent.contentType === SEALED).map(([id]) => id);
  assert.equal(sealedBlobs.filter(id => !stub.retired.has(id)).length, 1, 'the copy a Mac bound over is retired');
  assert.deepEqual([journals('legacy-two-a'), journals('legacy-two-b')], [[], []], 'their journals are done with');
  await Promise.all([cutting.sync.retryUnsent(0), other.sync.retryUnsent(0)]);
  assert.equal(stub.calls.filter(call => call === 'POST /attachments/intents').length, intents, 'the cut-short one reused its upload');
});

test('a 717 journal\'s committed readable upload is retired once the sealed one is bound, only if nothing binds it', async () => {
  const stub = service(), a = mac('legacy-journal', stub);
  await publishChat(a);
  mkdirSync(path.join(a.taskDir('c1'), 'attachments'), {recursive: true});
  writeFileSync(path.join(a.taskDir('c1'), 'attachments', 'garden.png'), bytes);
  const unbound = stub.readable('c1', 'attachments/garden.png', bytes, {contentType: 'image/png', bind: false});
  // Another (a 717 journal's whose answer was lost) is bound in a live conflict copy's family.
  const bound = stub.readable('c1-conflict-0123456789abcdef', 'attachments/notes.txt', Buffer.from('notes'), {contentType: 'text/plain'});
  const write = (localPath, id) => writeFileSync(path.join(root, 'legacy-journal', 'sync', `cloud-attachment-${sha(JSON.stringify(['owner-u1-g1', 'c1', localPath]))}.json`),
    JSON.stringify({version: 1, owner: 'owner-u1-g1', transfer: 'account-0', chatId: 'c1', localPath, attachmentId: 'att-1', name: localPath.slice(12), type: 'image/png', uploaded: {id, sha256: 'a'.repeat(64)}}));
  writeFileSync(path.join(a.taskDir('c1'), 'attachments', 'notes.txt'), 'notes');
  write('attachments/garden.png', unbound);
  write('attachments/notes.txt', bound);
  await a.sync.retryUnsent(0);
  assert.deepEqual([stub.retired.has(unbound), stub.retired.has(bound), stub.bindings.has('c1-conflict-0123456789abcdef:attachments/notes.txt'), stub.blobs.has(unbound)], [true, false, true, true],
    'retired by the service, never deleted outright; the bound one is left to its binding');
  assert.equal(boundIn(stub, 'c1').length, 2, 'both sealed');
});

test('a sealed upload whose chat moved family before it was bound is sealed again for the new family, and the earlier one retired', async () => {
  const stub = service(), a = mac('legacy-family', stub);
  await publishChat(a);
  mkdirSync(path.join(a.taskDir('c1'), 'attachments'), {recursive: true});
  writeFileSync(path.join(a.taskDir('c1'), 'attachments', 'garden.png'), bytes);
  stub.fail.add('PUT /attachment-sessions/c1/files');
  await assert.rejects(a.sync.backupAttachment(0, {id: 'c1'}, photo));
  stub.fail.clear();
  const file = journals('legacy-family')[0], pending = JSON.parse(readFileSync(file, 'utf8')), stale = pending.uploaded.id;
  writeFileSync(file, JSON.stringify({...pending, uploaded: {...pending.uploaded, family: 'c0-older'}, retryAt: 0}));
  await a.sync.retryUnsent(0);
  assert.deepEqual([stub.retired.has(stale), only(stub, 'c1').id !== stale], [true, true]);
});

test('a readable picture another Mac bound before sealing comes back here, and is then sealed from this Mac\'s copy at the upgrade\'s pace', async () => {
  const stub = service(), picture = Buffer.alloc(500, 2);
  await as717('legacy-picture-a', stub, ['c1']);
  // Only the readable picture is on the service; A (still before sealing) is gone.
  const b = mac('legacy-picture-b', stub);
  await b.sync.discover(0);
  assert.deepEqual(b.chats.chats.get('c1').rows[1].msg.content[0].data, picture.toString('base64'), 'restored from the readable one');
  await b.sync.retryUnsent(0);
  assert.deepEqual(openAttachment(KEY, context('c1', sha(picture), 'picture'), stub.blobs.get(stub.bindings.get(`c1:${sealedAt('c1', sha(picture), 'picture')}`).id).bytes).bytes, picture);
  assert.deepEqual(indexOn('legacy-picture-b').sessions.c1.readable, [picturePath(sha(picture))]);
});

test('a picture this Mac already had when a chat restored over it, readable on the service, is sealed too (L5)', async () => {
  const stub = service(), old = await as717('legacy-held-a', stub, ['c1']), picture = Buffer.alloc(500, 2);
  const b = mac('legacy-held-b', stub);
  await b.sync.discover(0);
  // As an entry this build made before it knew: the picture here, nothing owed of it.
  const file = path.join(root, 'legacy-held-b', 'sync', indexFileName('u1')), index = indexOn('legacy-held-b');
  for (const field of ['unsealed', 'picturesOwed']) delete index.sessions.c1[field];
  writeFileSync(file, JSON.stringify(index));
  old.chats.chats.get('c1').rows.push({id: '2', msg: {role: 'assistant', content: 'More.', timestamp: 3}});
  old.chats.chats.get('c1').session.updatedAt = '2026-11-13T12:00:05.000Z';
  await mac('legacy-held-a', stub, old.world, old.chats).sync.persist(0, 'c1');
  for (const at of [...stub.bindings.keys()]) if (at.includes('sealed-')) stub.bindings.delete(at);
  const later = mac('legacy-held-b', stub, b.world, b.chats);
  await later.sync.discover(0);
  assert.equal(b.chats.chats.get('c1').rows.length, 3, 'restored over the chat here');
  await later.sync.retryUnsent(0);
  assert.ok(stub.bindings.has(`c1:${sealedAt('c1', sha(picture), 'picture')}`), 'sealed from this Mac\'s copy');
});

test('the upgrade has its own pace: 100 a window, and a new picture is never held back by it', async () => {
  const stub = service(), ids = Array.from({length: 120}, (_, n) => `p${String(n).padStart(3, '0')}`), a = mac('legacy-pace', stub);
  for (const id of ids) a.chats.chats.set(id, {...chat(id, 'Shots', 'x'), rows: [{id: '0', msg: {role: 'toolResult', toolCallId: 't', content: [{type: 'image', data: Buffer.from(id).toString('base64'), mimeType: 'image/png'}], timestamp: 1}}]});
  for (const id of ids) await a.sync.persist(0, id);
  const index = indexOn('legacy-pace');
  for (const id of ids) {
    const picture = Buffer.from(id);
    stub.readable(id, picturePath(sha(picture)), picture, {name: `picture-${sha(picture)}`, contentType: 'image/png', purpose: 'picture'});
    stub.bindings.delete(`${id}:${sealedAt(id, sha(picture), 'picture')}`);
    index.sessions[id].pictures = [sha(picture)];
  }
  delete index.attachmentScan;
  writeFileSync(path.join(root, 'legacy-pace', 'sync', indexFileName('u1')), JSON.stringify(index));
  const b = mac('legacy-pace', stub, a.world, a.chats), started = stub.state.started.media;
  for (let poll = 0; poll < 3; poll++) await b.sync.retryUnsent(0);
  assert.ok(stub.state.started.media - started <= 100, `${stub.state.started.media - started} in the window`);
  a.chats.chats.set('new', {...chat('new', 'Fresh', 'x'), rows: [{id: '0', msg: {role: 'toolResult', toolCallId: 't', content: [{type: 'image', data: Buffer.from('fresh').toString('base64'), mimeType: 'image/png'}], timestamp: 1}}]});
  await b.sync.persist(0, 'new');
  assert.ok(stub.bindings.has(`new:${sealedAt('new', sha(Buffer.from('fresh')), 'picture')}`), 'a new picture goes at once');
});

/** Two chats from before sealing, sealed in place on Mac `name` (its readable twins recorded), with a second Mac's
 * instance on the same service. */
async function sealedBeside(name, stub) {
  const old = await as717(name, stub, ['c1', 'c2']), a = mac(name, stub, old.world, old.chats);
  for (let poll = 0; poll < 3; poll++) await a.sync.retryUnsent(0);
  assert.equal(readableLeft(stub).length, 4, 'all readable ones kept while a build before sealing may be signed in');
  return a;
}
const later = (name, stub, a) => mac(name, stub, a.world, a.chats);

test('every other Mac sealing: the readable copies are retired through the service, each once, sealed copies intact; with a 717 Mac signed in they stay and it restores them', async () => {
  const stub = service(), a = await sealedBeside('retire-two-a', stub);
  // A 717 Mac is signed in: nothing goes, and it reads the readable ones.
  await later('retire-two-a', stub, a).sync.retryUnsent(0);
  assert.equal(readableLeft(stub).length, 4);
  assert.equal((await stub.request(0, 'GET', `/attachment-sessions/c1/files?path=${encodeURIComponent('attachments/garden.png')}`)).status, 200, 'the 717 Mac restores it');
  // It updates (its devices event): both sealing Macs retire, and each readable one goes once.
  a.world.retired = true;
  const b = mac('retire-two-b', stub, {synced: true, retired: true});
  const bIndex = indexOn('retire-two-a');
  mkdirSync(path.join(root, 'retire-two-b', 'sync'), {recursive: true});
  writeFileSync(path.join(root, 'retire-two-b', 'sync', indexFileName('u1')), JSON.stringify(bIndex));
  await Promise.all([later('retire-two-a', stub, a).sync.retryUnsent(0), b.sync.retryUnsent(0)]);
  // Recorded by the sealed twins alone: no readable name or picture hash is kept.
  assert.deepEqual([readableLeft(stub), stub.state.retirements, [...stub.retiredPaths].sort()], [[], 4, ['c1', 'c2'].flatMap(id => [`${id}:${sealedAt(id, 'attachments/garden.png')}`,
    `${id}:${sealedAt(id, sha(Buffer.alloc(500, 2)), 'picture')}`]).sort()]);
  assert.ok([...stub.retiredPaths].every(at => !at.includes('garden') && !at.includes(sha(Buffer.alloc(500, 2)))));
  for (const id of ['c1', 'c2']) assert.ok(stub.bindings.has(`${id}:${sealedAt(id, 'attachments/garden.png')}`) && stub.bindings.has(`${id}:${sealedAt(id, sha(Buffer.alloc(500, 2)), 'picture')}`));
  assert.deepEqual([indexOn('retire-two-a').sessions.c1.readable, indexOn('retire-two-b').sessions.c1.readable], [undefined, undefined]);
  // The person deletes the file: its sealed binding goes, and the record with it.
  await later('retire-two-a', stub, a).sync.forgetAttachment(0, {id: 'c1'}, 'attachments/garden.png');
  assert.ok(!stub.retiredPaths.has(`c1:${sealedAt('c1', 'attachments/garden.png')}`));
});

test('a file the person deletes on a 717 Mac takes its sealed copy with it, and only then; a file never readable is left', async () => {
  const stub = service(), a = await sealedBeside('retire-delete', stub);
  await a.sync.backupAttachment(0, {id: 'c1'}, {...photo, id: 'att-new', path: 'attachments/new.png'}, async () => bytes);
  await later('retire-delete', stub, a).sync.retryUnsent(0);
  assert.ok(stub.bindings.has(`c1:${sealedAt('c1', 'attachments/garden.png')}`), 'nothing removed before the delete');
  // The 717 Mac deletes garden.png in c1: a plain DELETE of its readable binding.
  await stub.request(0, 'DELETE', `/attachment-sessions/c1/files?path=${encodeURIComponent('attachments/garden.png')}`);
  await later('retire-delete', stub, a).sync.retryUnsent(0);
  assert.deepEqual([stub.bindings.has(`c1:${sealedAt('c1', 'attachments/garden.png')}`), stub.bindings.has(`c1:${sealedAt('c1', 'attachments/new.png')}`),
    stub.bindings.has(`c2:${sealedAt('c2', 'attachments/garden.png')}`)], [false, true, true]);
});

test('the race: one sealing Mac retires a readable copy, a 717 Mac signs in, another sealing Mac never takes the retirement for a delete, nor a Worker that can\'t say', async () => {
  const stub = service(), a = await sealedBeside('race-a', stub);
  const b = mac('race-b', stub, {synced: true});
  mkdirSync(path.join(root, 'race-b', 'sync'), {recursive: true});
  writeFileSync(path.join(root, 'race-b', 'sync', indexFileName('u1')), JSON.stringify(indexOn('race-a')));
  a.world.retired = true;
  await later('race-a', stub, a).sync.retryUnsent(0);
  assert.equal(readableLeft(stub).length, 0, 'A retired them');
  // A 717 session signs in: B sees not every Mac seal, and finds the readable ones gone.
  await b.sync.retryUnsent(0);
  for (const id of ['c1', 'c2']) assert.ok(stub.bindings.has(`${id}:${sealedAt(id, 'attachments/garden.png')}`), 'the service says retired: no sealed copy goes');
  assert.equal(indexOn('race-b').sessions.c1.readable, undefined);
  // On a Worker that can't say, nothing is taken for a delete either.
  const old = service(), c = await sealedBeside('race-old', old);
  old.state.legacy = true;
  for (const [at] of [...old.bindings].filter(([at]) => at.endsWith(':attachments/garden.png'))) old.bindings.delete(at);
  await later('race-old', old, c).sync.retryUnsent(0);
  assert.ok(old.bindings.has(`c1:${sealedAt('c1', 'attachments/garden.png')}`) && indexOn('race-old').sessions.c1.readable.includes('attachments/garden.png'));
  c.world.retired = true;
  await later('race-old', old, c).sync.retryUnsent(0);
  assert.ok(readableLeft(old).length > 0, 'a Worker before this retires nothing');
});

test('a never-published copy\'s pictures go when the chat is deleted, readable ones without the key, sealed ones once it is back (L3)', async () => {
  const stub = service(), a = mac('legacy-orphan', stub);
  const picture = Buffer.alloc(300, 9), family = 'c1-conflict-00000000000000aa';
  a.chats.chats.set('c1', chat('c1', 'Copy', 'x'));
  await a.sync.persist(0, 'c1');
  const file = path.join(root, 'legacy-orphan', 'sync', indexFileName('u1')), index = indexOn('legacy-orphan');
  index.sessions.c1.pendingCopy = {id: family, family: true, pictures: [sha(picture)], unsealed: [sha(Buffer.alloc(300, 8))]};
  writeFileSync(file, JSON.stringify(index));
  stub.readable(family, picturePath(sha(Buffer.alloc(300, 8))), Buffer.alloc(300, 8), {name: `picture-${sha(Buffer.alloc(300, 8))}`, contentType: 'image/png', purpose: 'picture'});
  stub.bindings.set(`${family}:${sealedAt(family, sha(picture), 'picture')}`, {id: 'x', mimeType: SEALED, localPath: sealedAt(family, sha(picture), 'picture')});
  const b = mac('legacy-orphan', stub, {synced: true, keyless: true}, a.chats);
  a.chats.chats.delete('c1');
  b.sync.queueDelete(0, 'c1');
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.deepEqual(boundIn(stub, family).map(([at]) => at), [sealedAt(family, sha(picture), 'picture')], 'the readable one is gone; the sealed one waits for the key');
  b.world.keyless = false;
  await b.sync.retryUnsent(0);
  assert.deepEqual(boundIn(stub, family), []);
});

test('one step of the poll failing leaves the others, and the index is still written (L4)', async () => {
  const stub = service(), old = await as717('legacy-contain', stub, ['c1']);
  const a = mac('legacy-contain', {...stub, async request(accountId, method, target, init) {
    if (method === 'GET' && target.includes('path=attachments%2Fgarden.png')) return Response.json({error: {code: 'UNAVAILABLE'}}, {status: 503});
    return stub.request(accountId, method, target, init);
  }}, old.world, old.chats);
  await a.sync.retryUnsent(0);
  assert.ok(stub.bindings.has(`c1:${sealedAt('c1', sha(Buffer.alloc(500, 2)), 'picture')}`), 'the pictures still go');
  assert.equal(indexOn('legacy-contain').sessions.c1.picturesOwed, undefined, 'and the index is written');
  assert.ok(a.world.logs.some(line => line.includes('waits for the next poll')));
});

test('a Mac without its sync key uploads nothing, drops nothing it owes, says so once, and sends it all once the key is back', async () => {
  const stub = service(), a = mac('keyless', stub);
  await publishChat(a);
  a.world.keyless = true;
  stub.calls.length = 0;
  const stored = await prepareFileAttachment(a.taskDir('c1'), {...photo, path: undefined, data: bytes.toString('base64')}, work => work());
  await a.sync.backupAttachment(0, {id: 'c1'}, stored);
  stub.readable('c1', 'attachments/old.txt', Buffer.from('old'), {contentType: 'text/plain'});
  await a.sync.forgetAttachment(0, {id: 'c1'}, 'attachments/old.txt');
  for (let poll = 0; poll < 3; poll++) await a.sync.retryUnsent(0);
  assert.deepEqual(stub.calls, ['DELETE /attachment-sessions/c1/files'], 'only the readable binding of the file the person deleted, which needs no key');
  assert.equal(a.world.logs.filter(line => line.includes('sync key')).length, 1, 'said once');
  assert.equal(readdirSync(path.join(root, 'keyless', 'sync')).filter(name => name.startsWith('cloud-attachment-')).length, 2, 'the backup and the forget wait');
  a.world.keyless = false;
  await a.sync.retryUnsent(0);
  assert.deepEqual([only(stub, 'c1').localPath, readdirSync(path.join(root, 'keyless', 'sync')).filter(name => name.startsWith('cloud-attachment-'))], [sealedAt('c1', 'attachments/garden.png'), []]);
});
