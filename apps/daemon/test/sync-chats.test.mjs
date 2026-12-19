// Chat sync between two Macs of one account on a stub of the service (session-sync.ts, attachments.ts), with stand-in chat
// stores: backup and restore, sealed; a chat changed on both becomes a conflict copy, marked once; deletions follow; busy and
// incognito chats are left alone; an interrupted restore is put back; a read is no change to send; a busy chat's backup waits;
// a full service keeps new chats here without uploading them again.
import assert from 'node:assert/strict';
import {createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID} from 'node:crypto';
import {existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {after, test} from 'node:test';
import {chat, service, store} from './sync-chats-standin.mjs';

const {createChatSync, discoveredLocalId, indexFileName} = await import(new URL('../src/sync/chats.ts', import.meta.url).href);
const {sealAttachment} = await import(new URL('../src/sync/attachment-crypto.ts', import.meta.url).href);
const {legacyEnvelopeSize, openedEnvelope, sealedEnvelope, snapshotJson} = await import(new URL('../src/sync/chat-snapshot-parts.ts', import.meta.url).href);
const root = mkdtempSync(path.join(os.tmpdir(), 'aux-chat-sync-'));
after(() => rmSync(root, {recursive: true, force: true}));

const writes = {count: 0};
function mac(name, stub, chats = store()) {
  const sync = createChatSync({
    store: chats, owner: () => ({identity: 'owner-u1-g1', userId: 'u1', generation: 1}), key: async () => Buffer.alloc(32, 5),
    request: stub.request, syncDir: () => path.join(root, name), log: () => {}, write: work => (writes.count++, work()),
  });
  return {chats, sync};
}

test('a chat backed up on one Mac is restored on the other, sealed; an update follows', async () => {
  const stub = service(), a = mac('a1', stub), b = mac('b1', stub);
  a.chats.chats.set('c1', chat('c1', 'Garden', 'Plant beans.'));
  const memorySpaceId = 'aaaa1111-0000-4000-8000-000000000001';
  a.chats.chats.get('c1').session.memorySpaceId = memorySpaceId;
  a.chats.chats.set('secret', {...chat('secret', 'Private', 'x'), incognito: true});
  await a.sync.persist(0, 'c1');
  await a.sync.persist(0, 'secret');
  assert.deepEqual([...stub.records.keys()], ['c1'], 'incognito chats are never backed up');
  assert.ok([...stub.blobs.values()].every(blob => !blob.bytes.toString().includes('Plant beans') && !blob.bytes.toString().includes(memorySpaceId)), 'sealed');
  await b.sync.discover(0);
  assert.equal(b.chats.chats.get('c1').rows[0].msg.content, 'Plant beans.');
  assert.equal(b.chats.chats.get('c1').session.memorySpaceId, memorySpaceId);

  a.chats.chats.get('c1').rows.push({id: String(Buffer.byteLength(JSON.stringify(a.chats.chats.get('c1').rows[0].msg) + '\n')), msg: {role: 'assistant', content: 'Done.', timestamp: 2}});
  await a.sync.persist(0, 'c1');
  await b.sync.discover(0);
  assert.equal(b.chats.chats.get('c1').rows.length, 2);
  assert.ok(writes.count > 0, 'the index and journals are written through the boundary');
});

test('a chat changed on both Macs keeps both: the second becomes a conflict copy', async () => {
  const stub = service(), a = mac('a2', stub), b = mac('b2', stub);
  a.chats.chats.set('c1', chat('c1', 'Plan', 'one'));
  await a.sync.persist(0, 'c1');
  await b.sync.discover(0);
  a.chats.chats.get('c1').session.title = 'Plan A';
  a.chats.chats.get('c1').session.updatedAt = '2026-11-13T12:00:01.000Z';
  b.chats.chats.get('c1').session.title = 'Plan B';
  b.chats.chats.get('c1').session.updatedAt = '2026-11-13T12:00:01.000Z';
  await a.sync.persist(0, 'c1');
  await b.sync.persist(0, 'c1');
  const ids = [...stub.records.keys()];
  assert.equal(ids.length, 2);
  assert.ok(ids.some(id => /^c1-conflict-[a-f0-9]{16}$/.test(id)));
  assert.equal(b.chats.chats.get('c1').session.title, 'Plan B', 'nothing here was overwritten');
});

test('a deletion on one Mac removes the chat on the other; a busy chat is left alone', async () => {
  const stub = service(), a = mac('a3', stub), b = mac('b3', stub);
  a.chats.chats.set('c1', chat('c1', 'Old', 'x'));
  a.chats.chats.set('c2', chat('c2', 'Busy', 'y'));
  await a.sync.persist(0, 'c1');
  await a.sync.persist(0, 'c2');
  await b.sync.discover(0);
  a.sync.queueDelete(0, 'never-published');
  a.sync.queueDelete(0, 'c1');
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.ok(stub.records.get('c1').deletedAt);
  assert.equal(stub.records.has('never-published'), false, 'a chat never backed up sends no deletion');
  await b.sync.discover(0);
  assert.equal(b.chats.chats.has('c1'), false);

  a.chats.chats.get('c2').session.title = 'Busy, renamed';
  a.chats.chats.get('c2').session.updatedAt = '2026-11-13T12:00:01.000Z';
  await a.sync.persist(0, 'c2');
  b.chats.chats.get('c2').busy = true;
  await b.sync.discover(0);
  assert.equal(b.chats.chats.get('c2').session.title, 'Busy', 'a running chat is not replaced');
});

test('a restore that fails part way is put back, and that chat set aside until Sync now', async () => {
  const stub = service(), a = mac('a4', stub), b = mac('b4', stub);
  a.chats.chats.set('c1', chat('c1', 'New here', 'z'));
  await a.sync.persist(0, 'c1');
  b.chats.failNextRestore = true;
  await b.sync.discover(0);
  assert.equal(b.chats.chats.has('c1'), false, 'the half-made chat is removed');
  const downloads = () => stub.calls.filter(call => call.endsWith('/content')).length, before = downloads();
  await b.sync.discover(0);
  assert.deepEqual([downloads(), b.chats.chats.has('c1')], [before, false], 'set aside: not downloaded again');
  await b.sync.discover(0, true);
  assert.equal(b.chats.chats.get('c1').rows[0].msg.content, 'z', 'Sync now tries it again');
});

/** Writes `plain` as record `id`'s next revision, sealed as a Mac before 709 seals it (pictures inline, rows as its store had
 * them). */
function writeAs708(stub, id, plain) {
  const nonce = randomBytes(12), cipher = createCipheriv('aes-256-gcm', Buffer.alloc(32, 5), nonce);
  cipher.setAAD(Buffer.from(JSON.stringify(['aux.session.v1', 'u1', id, 1])));
  const ciphertext = Buffer.concat([cipher.update(JSON.stringify(plain)), cipher.final()]);
  const bytes = Buffer.from(JSON.stringify({version: 1, alg: 'aes-256-gcm', generation: 1, nonce: nonce.toString('base64'), ciphertext: ciphertext.toString('base64'), tag: cipher.getAuthTag().toString('base64')}));
  const blobId = randomUUID(), held = stub.records.get(id);
  stub.blobs.set(blobId, {intent: {name: 'encrypted-session.json', contentType: 'application/json'}, bytes});
  stub.keep({...held, revision: held.revision + 1, blobId, sha256: createHash('sha256').update(bytes).digest('hex'), size: bytes.length, deletedAt: null});
}
const watched = (name, stub, chats = store(), waiting = []) => ({chats, waiting, sync: createChatSync({store: chats, owner: () => ({identity: 'owner-u1-g1', userId: 'u1', generation: 1}),
  key: async () => Buffer.alloc(32, 5), request: stub.request, syncDir: () => path.join(root, name), log: () => {}, write: work => work(),
  progress: {chatRecords() {}, chatCounts() {}, chatChanges() {}, chatWaiting: (_account, _index, held) => waiting.push(held)}})});

test('one cloud chat this Mac can\'t read is set aside: the rest restore, deletions go, the cursor moves, and progress says so', async () => {
  const stub = service(), a = mac('a-aside', stub);
  stub.state.cursors = true;
  for (const id of ['c1', 'c2', 'c3', 'c4']) {
    a.chats.chats.set(id, chat(id, id, id));
    await a.sync.persist(0, id);
  }
  // c1's bytes are not what its record says (the integrity check refuses them).
  stub.blobs.get(stub.records.get('c1').blobId).bytes = Buffer.from('{"version":1}');
  const b = watched('b-aside', stub);
  await b.sync.discover(0);
  assert.deepEqual([...b.chats.chats.keys()].sort(), ['c2', 'c3', 'c4'], 'the others restore');
  assert.deepEqual(b.waiting.at(-1).setAside, ['c1']);
  const index = JSON.parse(readFileSync(path.join(root, 'b-aside', indexFileName('u1')), 'utf8'));
  assert.ok(index.cursor && index.setAside.c1, 'the cursor moved on, and the set-aside is kept');
  // A newer revision of it is tried at once.
  a.chats.chats.get('c1').session.title = 'c1, fixed';
  a.chats.chats.get('c1').session.updatedAt = '2026-11-13T12:00:01.000Z';
  await a.sync.persist(0, 'c1');
  await b.sync.discover(0);
  assert.deepEqual([b.chats.chats.get('c1')?.session.title, b.waiting.at(-1).setAside], ['c1, fixed', []]);
});

test('a set-aside chat whose retry fails to reach the service stays set aside, and restores on a later try (S-1)', async () => {
  const stub = service(), a = mac('a-retry', stub), b = mac('b-retry', stub);
  stub.state.cursors = true;
  for (const id of ['c1', 'c2']) {
    a.chats.chats.set(id, chat(id, id, id));
    await a.sync.persist(0, id);
  }
  b.chats.failNextRestore = true;
  await b.sync.discover(0);
  const blob = stub.records.get('c1').blobId;
  stub.fail.add(`GET /attachments/${blob}/content`);
  await assert.rejects(b.sync.discover(0, true));
  stub.fail.clear();
  b.chats.chats.get('c2').session.title = 'c2, renamed';
  b.chats.chats.get('c2').session.updatedAt = '2026-11-13T12:00:05.000Z';
  await b.sync.persist(0, 'c2');
  await mac('b-retry', stub, b.chats).sync.discover(0);
  assert.equal(b.chats.chats.get('c1')?.rows[0].msg.content, 'c1', 'the first pass after a start tries it again');
});

test('a backup from before 709 with a gap in its row offsets restores: the rows are numbered again here (S-3)', async () => {
  const stub = service(), a = mac('a-gap', stub), b = mac('b-gap', stub);
  a.chats.chats.set('c1', chat('c1', 'Gap', 'a'));
  await a.sync.persist(0, 'c1');
  writeAs708(stub, 'c1', {version: 1, session: {...chat('c1', 'Gap', 'a').session, updatedAt: '2026-11-13T12:00:02.000Z'},
    rows: [{id: '0', msg: {role: 'user', content: 'a', timestamp: 1}}, {id: '99', msg: {role: 'user', content: 'b', timestamp: 2}}], turns: []});
  await b.sync.discover(0);
  assert.deepEqual(b.chats.chats.get('c1').rows.map(row => row.msg.content), ['a', 'b']);
});

test('a tool picture is backed up once as the chat\'s attachment, named in the row, and comes back on another Mac (S-5)', async () => {
  const stub = service(), a = mac('a-pictures', stub), b = mac('b-pictures', stub);
  const picture = {type: 'image', data: Buffer.alloc(3000, 7).toString('base64'), mimeType: 'image/jpeg'};
  const rows = [{id: '0', msg: {role: 'user', content: 'Look.', timestamp: 1}}, {id: '1', msg: {role: 'toolResult', toolCallId: 't1', content: [{type: 'text', text: 'Shot'}, picture], timestamp: 2}}];
  a.chats.chats.set('c1', {...chat('c1', 'Screens', 'x'), rows});
  await a.sync.persist(0, 'c1');
  assert.equal([...stub.bindings.keys()].filter(key => key.startsWith('c1:attachments/sealed-')).length, 1, 'bound to the chat at its keyed token');
  const shot = [...stub.blobs.values()].find(blob => blob.intent.purpose === 'picture');
  assert.ok(shot && /^picture-[a-f0-9]{64}$/.test(shot.intent.name), 'as its own kind, which the file count leaves out');
  assert.deepEqual([shot.intent.contentType, shot.intent.name.includes(createHash('sha256').update(Buffer.from(picture.data, 'base64')).digest('hex')), shot.bytes.includes(Buffer.alloc(64, 7))],
    ['application/vnd.aux.sealed', false, false], 'sealed: neither its type, its hash nor its bytes are the service\'s to read');
  assert.ok(stub.blobs.get(stub.records.get('c1').blobId).bytes.length < 3000, 'the backup itself stays small');
  await b.sync.discover(0);
  assert.deepEqual(b.chats.chats.get('c1').rows[1].msg.content[1], picture, 'restored whole on the other Mac');
  b.chats.chats.get('c1').rows.push({id: '2', msg: {role: 'assistant', content: 'Seen.', timestamp: 3}});
  b.chats.chats.get('c1').session.updatedAt = '2026-11-13T12:00:01.000Z';
  const pictures = () => stub.calls.filter(call => call === 'POST /attachments/intents').length;
  const before = pictures();
  await b.sync.persist(0, 'c1');
  assert.equal(pictures(), before + 1, 'the picture is not uploaded again: only the backup is');
  await a.sync.discover(0);
  assert.deepEqual([a.chats.chats.get('c1').rows.length, a.chats.chats.get('c1').rows[1].msg.content[1]], [3, picture]);
  // A backup from a Mac before 709 carries the picture inline, and is taken as it is.
  writeAs708(stub, 'c1', {version: 1, session: {...chat('c1', 'Screens', 'x').session, updatedAt: '2026-11-13T12:00:09.000Z'}, rows, turns: []});
  await b.sync.discover(0);
  assert.deepEqual(b.chats.chats.get('c1').rows[1].msg.content[1], picture);
});

test('deleting a chat whose newer version from a 708 Mac has a tool picture keeps it as a copy, then deletes (S-2)', async () => {
  const stub = service(), a = mac('a-del-picture', stub), b = mac('b-del-picture', stub);
  a.chats.chats.set('c1', chat('c1', 'Shots', 'look'));
  await a.sync.persist(0, 'c1');
  await b.sync.discover(0);
  const base = chat('c1', 'Shots', 'look'), first = base.rows[0].msg;
  const tool = {role: 'toolResult', toolCallId: 't1', content: [{type: 'text', text: 'Shot'}, {type: 'image', data: 'A'.repeat(64), mimeType: 'image/png'}], timestamp: 2};
  writeAs708(stub, 'c1', {version: 1, session: {...base.session, updatedAt: '2026-11-13T12:00:09.000Z'}, rows: [{id: '0', msg: first}, {id: String(Buffer.byteLength(`${JSON.stringify(first)}\n`)), msg: tool}], turns: []});
  b.chats.chats.delete('c1');
  b.sync.queueDelete(0, 'c1');
  await new Promise(resolve => setTimeout(resolve, 50));
  await b.sync.discover(0);
  assert.ok(stub.records.get('c1').deletedAt, 'the deletion is sent');
  assert.equal([...stub.records.keys()].filter(id => id.startsWith('c1-conflict-')).length, 1, 'after its newer work was kept');
});

test('a deletion whose newer work elsewhere this Mac can\'t read is set aside, not downloaded each pass (S-10)', async () => {
  const stub = service(), a = mac('a-del-unreadable', stub), b = watched('b-del-unreadable', stub);
  a.chats.chats.set('c1', chat('c1', 'Old', 'x'));
  await a.sync.persist(0, 'c1');
  await b.sync.discover(0);
  writeAs708(stub, 'c1', {version: 1, session: {...chat('c1', 'Old', 'x').session, updatedAt: '2026-11-13T12:00:09.000Z'}, rows: [], turns: []});
  stub.blobs.get(stub.records.get('c1').blobId).bytes = Buffer.from('{}');
  b.chats.chats.delete('c1');
  b.sync.queueDelete(0, 'c1');
  await new Promise(resolve => setTimeout(resolve, 50));
  const downloads = () => stub.calls.filter(call => call.endsWith('/content')).length, before = downloads();
  await b.sync.discover(0);
  await b.sync.discover(0);
  assert.deepEqual([stub.records.get('c1').deletedAt, downloads(), b.waiting.at(-1).setAside], [null, before, ['c1']]);
});

test('a transcript over 50 MB still fits the exact envelope a 721 Mac reads', async () => {
  const stub = service(), a = mac('extended-legacy', stub);
  stub.state.largeBackups = false;
  const content = 'x'.repeat(50_000_001) + 'legacy-tail';
  a.chats.chats.set('c1', chat('c1', 'Extended legacy backup', content));
  await a.sync.persist(0, 'c1');
  const record = stub.records.get('c1');
  assert.equal(record.parts, undefined);
  assert.ok(record.size <= 100_000_000);
  assert.ok(!stub.calls.includes('GET /sync/sessions/formats/snapshot'));
  const envelope = JSON.parse(stub.blobs.get(record.blobId).bytes.toString('utf8'));
  const decipher = createDecipheriv('aes-256-gcm', Buffer.alloc(32, 5), Buffer.from(envelope.nonce, 'base64'))
    .setAAD(Buffer.from(JSON.stringify(['aux.session.v1', 'u1', 'c1', 1]))).setAuthTag(Buffer.from(envelope.tag, 'base64'));
  const decoded = JSON.parse(Buffer.concat([decipher.update(Buffer.from(envelope.ciphertext, 'base64')), decipher.final()]).toString('utf8'));
  assert.deepEqual([envelope.version, decoded.rows[0].msg.content.length, decoded.rows[0].msg.content.endsWith('legacy-tail')], [1, content.length, true]);
});

test('a backup is sealed piece by piece into the very bytes the whole-text seal wrote, at any size and in any script', () => {
  // The whole-text seal, as the oracle: the snapshot as one JSON text, its bytes, the ciphertext, then the envelope’s JSON.
  const whole = (snapshot, key, nonce, aad, generation) => {
    const cipher = createCipheriv('aes-256-gcm', key, nonce).setAAD(aad);
    const ciphertext = Buffer.concat([cipher.update(Buffer.from(JSON.stringify(snapshot))), cipher.final()]);
    return Buffer.from(JSON.stringify({version: 1, alg: 'aes-256-gcm', generation, nonce: nonce.toString('base64'), ciphertext: ciphertext.toString('base64'), tag: cipher.getAuthTag().toString('base64')}));
  };
  const texts = ['', 'a', 'ab', 'abc', 'Grüße, señor', '日本語のテキスト', '🦉🦉 astral', 'lone \ud800 surrogate', 'quotes " and \\ and \n newlines', 'x'.repeat(65_537)];
  const key = Buffer.alloc(32, 7), nonce = Buffer.alloc(12, 3), aad = Buffer.from(JSON.stringify(['aux.session.v1', 'u1', 'c1', 4]));
  for (let rows = 0; rows <= 40; rows += rows < 6 ? 1 : 17) {
    for (const [at, text] of texts.entries()) {
      const snapshot = {...chat('c1', `Chat ${at}`, text), version: 1, turns: [{turnId: 't1', filesChanged: ['a.ts']}]};
      snapshot.rows = Array.from({length: rows}, (_, row) => ({id: String(row), msg: {role: row % 2 ? 'assistant' : 'user', content: text.repeat(row % 3 + 1), timestamp: row}}));
      let plainBytes = 0;
      for (const piece of snapshotJson(snapshot)) plainBytes += Buffer.byteLength(piece);
      const sealed = sealedEnvelope(snapshotJson(snapshot), plainBytes, key, nonce, aad, 4);
      assert.ok(sealed.equals(whole(snapshot, key, nonce, aad, 4)), `${rows} rows of text ${at}`);
      assert.equal(sealed.length, legacyEnvelopeSize(plainBytes, 4));
    }
  }
  // A plaintext that isn't the size it was measured at is refused, never sealed short or long.
  assert.throws(() => sealedEnvelope(['{"a":1}'], 6, key, nonce, aad, 4), /changed while it was sealed/);
  assert.throws(() => sealedEnvelope(['{"a":1}'], 8, key, nonce, aad, 4), /changed while it was sealed/);
});

test('a backup is opened from its bytes piece by piece to the plaintext the whole-JSON open gave, and refused where it refused, in its words', () => {
  // The whole-JSON open, as the oracle: the envelope's bytes as one JSON text, its ciphertext decoded whole, then decrypted.
  const whole = (bytes, key, aad, generation) => {
    const envelope = JSON.parse(bytes.toString('utf8'));
    if (envelope.version !== 1 || envelope.alg !== 'aes-256-gcm' || envelope.generation !== generation || !/^[A-Za-z0-9+/]{16}$/.test(envelope.nonce ?? '')
      || !/^[A-Za-z0-9+/]{22}==$/.test(envelope.tag ?? '') || typeof envelope.ciphertext !== 'string') throw Error('Invalid encrypted session envelope.');
    const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(envelope.nonce, 'base64'));
    decipher.setAAD(aad);
    decipher.setAuthTag(Buffer.from(envelope.tag, 'base64'));
    return Buffer.concat([decipher.update(Buffer.from(envelope.ciphertext, 'base64')), decipher.final()]);
  };
  const outcome = open => { try { return {plain: open().toString('hex')}; } catch (error) { return {refused: error.message}; } };
  const key = Buffer.alloc(32, 7), nonce = Buffer.alloc(12, 3), aad = Buffer.from(JSON.stringify(['aux.session.v1', 'u1', 'c1', 4]));
  // Envelopes the whole-JSON open reads as the same fields, laid out otherwise, and ones it refuses.
  const field = (text, name) => JSON.parse(text)[name];
  const variants = {
    'as sealed': text => text,
    'keys in another order': text => JSON.stringify(Object.fromEntries(Object.entries(JSON.parse(text)).reverse())),
    'spaced out': text => JSON.stringify(JSON.parse(text), null, 1),
    'a trailing newline': text => `${text}\n`,
    'a byte-order mark': text => `\ufeff${text}`,
    'an escaped ciphertext character': text => text.replace('"ciphertext":"', '"ciphertext":"\\u0041').replace(/"ciphertext":"\\u0041./, '"ciphertext":"\\u0041'),
    'a space deep in the ciphertext': text => {
      const at = text.indexOf('"ciphertext":"') + 14 + Math.floor(field(text, 'ciphertext').length / 8) * 4;
      return `${text.slice(0, at)} AAA${text.slice(at)}`;
    },
    'URL-safe base64': text => text.replace(/"ciphertext":"[^"]*"/, match => match.replaceAll('+', '-').replaceAll('/', '_')),
    'no padding': text => text.replace(/=*","tag"/, '","tag"'),
    'padding in the middle': text => text.replace('"ciphertext":"', '"ciphertext":"AA=='),
    'a duplicate ciphertext before': text => `{"ciphertext":"AAAA",${text.slice(1)}`,
    'a duplicate ciphertext after': text => `${text.slice(0, -1)},"ciphertext":"AAAA"}`,
    'another generation': text => text.replace('"generation":4', '"generation":5'),
    'another generation and a raw control character': text => text.replace('"generation":4', '"generation":5').replace('"ciphertext":"', '"ciphertext":"\u0001'),
    'a changed tag': text => text.replace(/"tag":"./, match => `${match.slice(0, -1)}${field(text, 'tag')[0] === 'A' ? 'B' : 'A'}`),
    'a changed ciphertext': text => field(text, 'ciphertext').length < 4 ? text : text.replace(/"ciphertext":"./, match => `${match.slice(0, -1)}${field(text, 'ciphertext')[0] === 'A' ? 'B' : 'A'}`),
    'cut short': text => text.slice(0, -1),
    'a bad nonce': text => text.replace(/"nonce":"./, '"nonce":"!'),
  };
  const texts = ['', 'a', 'ab', 'abc', 'Grüße, señor', '日本語のテキスト', '🦉🦉 astral', 'quotes " and \\ and \n newlines', 'x'.repeat(65_537)];
  let opened = 0;
  for (const rows of [0, 1, 2, 3, 40]) {
    for (const [at, text] of texts.entries()) {
      const snapshot = {...chat('c1', `Chat ${at}`, text), version: 1, turns: []};
      snapshot.rows = Array.from({length: rows}, (_, row) => ({id: String(row), msg: {role: 'user', content: text.repeat(row % 3 + 1), timestamp: row}}));
      let plainBytes = 0;
      for (const piece of snapshotJson(snapshot)) plainBytes += Buffer.byteLength(piece);
      const sealed = sealedEnvelope(snapshotJson(snapshot), plainBytes, key, nonce, aad, 4).toString('utf8');
      for (const [name, vary] of Object.entries(variants)) {
        const bytes = Buffer.from(vary(sealed)), expected = outcome(() => whole(bytes, key, aad, 4));
        assert.deepEqual(outcome(() => openedEnvelope(bytes, key, aad, 4)), expected, `${name}, ${rows} rows of text ${at}`);
        if (expected.plain) opened++;
      }
      // Sealed for another chat, or under another key: refused alike.
      const bytes = Buffer.from(sealed), other = Buffer.from(JSON.stringify(['aux.session.v1', 'u1', 'c2', 4]));
      assert.deepEqual(outcome(() => openedEnvelope(bytes, key, other, 4)), outcome(() => whole(bytes, key, other, 4)));
      assert.deepEqual(outcome(() => openedEnvelope(bytes, Buffer.alloc(32, 8), aad, 4)), outcome(() => whole(bytes, Buffer.alloc(32, 8), aad, 4)));
      assert.equal(openedEnvelope(bytes, key, aad, 4).toString('utf8'), JSON.stringify(snapshot));
    }
  }
  assert.ok(opened > 100, 'most variants open');
});

test('large chat backups publish sealed parts, reuse the unchanged prefix and refuse a damaged part', async () => {
  const stub = service(), a = mac('large-parts-a', stub), b = mac('large-parts-b', stub);
  const local = chat('c1', 'Large chat', '');
  for (let n = 0; n < 6; n++) local.rows.push({id: String(n), msg: {role: 'assistant', timestamp: n + 2, content: 'é'.repeat(6_500_000) + '-private-' + n}});
  a.chats.chats.set('c1', local);
  await a.sync.persist(0, 'c1');
  const first = stub.records.get('c1');
  assert.equal(first.parts.length, 5);
  assert.ok(first.parts.every(id => stub.blobs.get(id).bytes.length <= 16 * 1024 * 1024 + 38));
  assert.ok([...stub.blobs.values()].every(blob => !blob.bytes.includes('private-') && !blob.intent.name.includes('Large chat')));
  const changed = {id: 'later', msg: {role: 'assistant', timestamp: 9, content: 'Untruncated final text.'}};
  local.rows.push(changed);
  await a.sync.persist(0, 'c1');
  const next = stub.records.get('c1');
  assert.deepEqual(next.parts.slice(0, -1), first.parts.slice(0, -1));
  assert.notEqual(next.parts.at(-1), first.parts.at(-1));
  assert.ok(stub.retired.has(first.parts.at(-1)));
  const part = stub.blobs.get(next.parts[1]).bytes;
  part[100] ^= 1;
  await b.sync.discover(0);
  assert.equal(b.chats.chats.has('c1'), false, 'a failed part must not leave a partial chat');
  part[100] ^= 1;
  await b.sync.discover(0, true);
  const rows = b.chats.chats.get('c1').rows;
  assert.equal(rows.length, local.rows.length);
  assert.equal(rows.at(-2).msg.content.endsWith('-private-5'), true);
  assert.equal(rows.at(-1).msg.content, changed.msg.content);
});

test('a chat beyond the old service body limit stays local until the service supports parts', async () => {
  const stub = service(), chats = store(), logs = [], waiting = [];
  stub.state.largeBackups = false;
  const sync = createChatSync({store: chats, owner: () => ({identity: 'owner-u1-g1', userId: 'u1', generation: 1}), key: async () => Buffer.alloc(32, 5),
    request: async (account, method, route, init) => route === '/sync/sessions/formats/snapshot' && !stub.state.largeBackups
      ? Response.json({code: 'HOSTED_PAUSED'}, {status: 503}) : stub.request(account, method, route, init),
    syncDir: () => path.join(root, 'a-large-chat'), log: message => logs.push(message), write: work => work(),
    progress: {chatRecords() {}, chatCounts() {}, chatWaiting: (_account, _index, held) => waiting.push(held.tooLarge)}});
  chats.chats.set('c1', {...chat('c1', 'Huge', 'x'), rows: [{id: '0', msg: {role: 'assistant', content: 'x'.repeat(75_000_001), timestamp: 1}}]});
  for (let attempt = 0; attempt < 3; attempt++) await sync.persist(0, 'c1');
  const reads = chats.calls.filter(call => call[0] === 'snapshot').length;
  assert.deepEqual([reads, stub.blobs.size, logs.filter(line => line.includes('not backed up')).length, waiting.at(-1)], [1, 0, 1, 1]);
  stub.state.largeBackups = true;
  await sync.persist(0, 'c1');
  assert.deepEqual([stub.records.has('c1'), waiting.at(-1)], [true, 0]);
});

test('a chat in a Project this Mac doesn\'t have restores in none and keeps the link, backed up with it, until the Project arrives', async () => {
  const stub = service(), a = mac('a-project', stub), b = mac('b-project', stub);
  a.chats.projects.add('p1');
  a.chats.chats.set('c1', {...chat('c1', 'In a Project', 'x'), session: {...chat('c1', 'In a Project', 'x').session, projectId: 'p1'}});
  await a.sync.persist(0, 'c1');
  await b.sync.discover(0);
  assert.equal(b.chats.chats.get('c1').session.projectId, null, 'restored, in no Project here');
  b.chats.chats.get('c1').rows.push({id: '1', msg: {role: 'assistant', content: 'More.', timestamp: 2}});
  await b.sync.persist(0, 'c1');
  await a.sync.discover(0);
  assert.deepEqual([a.chats.chats.get('c1').session.projectId, a.chats.chats.get('c1').rows.length], ['p1', 2], 'the other Mac keeps it in the Project');
  b.chats.projects.add('p1');
  await b.sync.relinkProjects(0);
  assert.equal(b.chats.chats.get('c1').session.projectId, 'p1', 'linked once the Project is here');
  const sent = uploads(stub);
  await b.sync.persist(0, 'c1');
  assert.equal(uploads(stub), sent, 'no change to send');
});

test('a Project deleted on one Mac makes no conflict copy of its chats on the other', async () => {
  const stub = service(), a = mac('a-delete-project', stub), b = mac('b-delete-project', stub);
  for (const side of [a, b]) side.chats.projects.add('p1');
  a.chats.chats.set('c1', {...chat('c1', 'Work', 'x'), session: {...chat('c1', 'Work', 'x').session, projectId: 'p1'}});
  await a.sync.persist(0, 'c1');
  await b.sync.discover(0);
  // A deletes the Project: its chat is archived and unlinked. B applies the deletion: unlinked by the table's rule.
  Object.assign(a.chats.chats.get('c1').session, {projectId: null, archivedAt: '2026-11-13T13:00:00.000Z'});
  a.chats.projects.delete('p1');
  await b.sync.holdProject(0, 'p1');
  b.chats.chats.get('c1').session.projectId = null;
  b.chats.projects.delete('p1');
  await b.sync.persist(0, 'c1');
  await a.sync.persist(0, 'c1');
  await b.sync.discover(0);
  assert.deepEqual([[...stub.records.keys()], b.chats.chats.get('c1').session.archivedAt], [['c1'], '2026-11-13T13:00:00.000Z']);
});

test('a chat of a Project deleted elsewhere is backed up in none after the person\'s next change; one not here yet keeps it (S-4)', async () => {
  const stub = service(), a = mac('a-gone-project', stub), b = mac('b-gone-project', stub);
  for (const side of [a, b]) side.chats.projects.add('p1');
  a.chats.chats.set('c1', {...chat('c1', 'Work', 'x'), session: {...chat('c1', 'Work', 'x').session, projectId: 'p1'}});
  await a.sync.persist(0, 'c1');
  await b.sync.discover(0);
  // A (a Mac before 709) deletes the Project and sends nothing of its chats; B applies the deletion.
  await b.sync.holdProject(0, 'p1');
  b.chats.chats.get('c1').session.projectId = null;
  b.chats.projects.delete('p1');
  const sent = uploads(stub);
  await b.sync.persist(0, 'c1');
  assert.equal(uploads(stub), sent, 'the unlinking alone is no change to send');
  b.chats.chats.get('c1').rows.push({id: '1', msg: {role: 'assistant', content: 'More.', timestamp: 2}});
  await b.sync.persist(0, 'c1');
  const c = mac('c-gone-project', stub);
  await c.sync.discover(0);
  assert.deepEqual([c.chats.chats.get('c1').session.projectId, c.chats.chats.get('c1').rows.length], [null, 2], 'no Mac is sent the deleted Project');
});

test('a chat too large to back up, against a newer version elsewhere, has that version restored beside it, and the cursor moves on (S-6)', async () => {
  const stub = service(), a = mac('a-large-newer', stub), b = watched('b-large-newer', stub);
  stub.state.cursors = true;
  stub.state.largeBackups = false;
  a.chats.chats.set('c1', chat('c1', 'Shared', 'x'));
  await a.sync.persist(0, 'c1');
  await b.sync.discover(0);
  a.chats.chats.get('c1').session.title = 'Shared, from A';
  a.chats.chats.get('c1').session.updatedAt = '2026-11-13T12:00:01.000Z';
  await a.sync.persist(0, 'c1');
  b.chats.chats.get('c1').rows.push({id: '1', msg: {role: 'assistant', content: 'x'.repeat(75_000_001), timestamp: 2}});
  await b.sync.discover(0);
  const beside = [...b.chats.chats.keys()].find(id => id.startsWith('c1-restored-'));
  assert.deepEqual([b.chats.chats.get(beside)?.session.title, b.waiting.at(-1).tooLarge], ['Shared, from A', 1]);
  const index = JSON.parse(readFileSync(path.join(root, 'b-large-newer', indexFileName('u1')), 'utf8'));
  assert.deepEqual([index.sessions[beside].cloudId, /^c1-conflict-/.test(index.sessions.c1.cloudId), !!index.cursor], ['c1', true, true]);
});

test('a chat other Macs would refuse is said as such, not as too large (S-7); an entry keeps the digest 708 reads (S-9)', async () => {
  const stub = service(), b = watched('b-unreadable-chat', stub);
  b.chats.chats.set('c1', {...chat('c1', 'Odd', 'x'), rows: [{id: '0', msg: {role: 'user', content: 'no time'}}]});
  await b.sync.persist(0, 'c1');
  assert.deepEqual([b.waiting.at(-1).tooLarge, b.waiting.at(-1).unreadable], [0, 1]);
  b.chats.chats.set('c2', chat('c2', 'Fine', 'x'));
  await b.sync.persist(0, 'c2');
  const {readAt: _read, wasActive: _active, ...session} = b.chats.chats.get('c2').session;
  const entry = JSON.parse(readFileSync(path.join(root, 'b-unreadable-chat', indexFileName('u1')), 'utf8')).sessions.c2;
  assert.equal(entry.contentDigest, createHash('sha256').update(JSON.stringify({version: 1, session, rows: b.chats.chats.get('c2').rows, turns: []})).digest('hex'));
});

test('each user of an account slot keeps its own chat index (S-11)', async () => {
  const stub = service(), chats = store();
  let user = 'u1';
  const sync = createChatSync({store: chats, owner: () => ({identity: `owner-${user}-g1`, userId: user, generation: 1}), key: async () => Buffer.alloc(32, 5),
    request: stub.request, syncDir: () => path.join(root, 'a-slot'), log: () => {}, write: work => work()});
  chats.chats.set('c1', chat('c1', 'Mine', 'x'));
  await sync.persist(0, 'c1');
  user = 'u2';
  await sync.discover(0);
  assert.equal(JSON.parse(readFileSync(path.join(root, 'a-slot', indexFileName('u1')), 'utf8')).sessions.c1.revision, 1, 'the first user\'s index is left as it was');
});

const picture = fill => ({type: 'image', data: Buffer.alloc(2000, fill).toString('base64'), mimeType: 'image/png'});
const withShots = (id, count, from = 1) => {
  const held = chat(id, 'Run', 'go');
  for (let step = from; step < from + count; step++) held.rows.push({id: '0', msg: {role: 'toolResult', toolCallId: `t${step}`, content: [{type: 'text', text: `Step ${step}`}, picture(step)], timestamp: step + 1}});
  return held;
};
/** The stub, refusing as the service does: a binding into a family whose records are all deleted (410), and picture intents
 * past `limit` (429), with `refuse` (a code) for every picture intent. */
function strict(stub, {limit = Infinity, refuse} = {}) {
  const window = {used: 0};
  const request = async (accountId, method, target, init) => {
    const url = new URL(target, 'https://api.getaux.co'), family = url.pathname.match(/^\/attachment-sessions\/([^/]+)\/files$/);
    if (method === 'PUT' && family) {
      const records = [...stub.records.values()].filter(record => record.id === decodeURIComponent(family[1]) || record.id.startsWith(`${decodeURIComponent(family[1])}-conflict-`));
      if (records.length && records.every(record => record.deletedAt)) return Response.json({error: {code: 'SESSION_BACKUP_DELETED', message: 'gone'}}, {status: 410});
    }
    if (method === 'POST' && url.pathname === '/attachments/intents' && JSON.parse(init.body).purpose === 'picture') {
      if (refuse === 'STORAGE_QUOTA') return Response.json({error: {code: refuse, message: 'full'}}, {status: 413});
      if (refuse) return Response.json({error: {code: refuse, message: 'no such purpose'}}, {status: 400});
      if (++window.used > limit) return Response.json({error: {code: 'RATE_LIMITED', message: 'Too many uploads started.'}}, {status: 429});
    }
    return stub.request(accountId, method, target, init);
  };
  return {request, window};
}
const on = (name, stub, request, chats = store(), waiting = []) => ({chats, waiting, sync: createChatSync({store: chats, owner: () => ({identity: 'owner-u1-g1', userId: 'u1', generation: 1}),
  key: async () => Buffer.alloc(32, 5), request, syncDir: () => path.join(root, name), log: () => {}, write: work => work(),
  progress: {chatRecords() {}, chatCounts() {}, chatChanges() {}, chatWaiting: (_account, _index, held) => waiting.push(held)}})});
const pictureIntents = stub => [...stub.blobs.values()].filter(blob => blob.intent.purpose === 'picture').length;

test('a chat with a new picture, deleted elsewhere first, goes as a copy in a family of its own and ends no discovery (V1)', async () => {
  const stub = service(), {request} = strict(stub), a = on('a-v1', stub, request), b = on('b-v1', stub, request);
  a.chats.chats.set('c1', withShots('c1', 1));
  await a.sync.persist(0, 'c1');
  await b.sync.discover(0);
  b.chats.chats.get('c1').rows.push({id: '0', msg: {role: 'toolResult', toolCallId: 't9', content: [{type: 'text', text: 'Shot 2'}, picture(9)], timestamp: 9}});
  b.chats.chats.get('c1').session.updatedAt = '2026-11-13T12:00:05.000Z';
  a.chats.chats.delete('c1');
  a.sync.queueDelete(0, 'c1');
  await new Promise(resolve => setTimeout(resolve, 50));
  a.chats.chats.set('c2', chat('c2', 'Next', 'later'));
  await a.sync.persist(0, 'c2');
  await b.sync.discover(0);
  const copy = [...stub.records.keys()].find(id => id.startsWith('c1-conflict-'));
  assert.ok(b.chats.chats.has('c2'), 'the discovery goes on');
  assert.ok(copy && [...stub.bindings.keys()].some(key => key.startsWith(`${copy}:attachments/sealed-`)), 'B\'s work is backed up, its pictures in its own family');
});

test('while the slot\'s index from before 709 is this user\'s it is written too, so a build before 709 finds it current (V2)', async () => {
  const stub = service(), directory = path.join(root, 'a-v2');
  mkdirSync(directory, {recursive: true});
  writeFileSync(path.join(directory, 'cloud-session-index-v1.json'), JSON.stringify({version: 1, userId: 'u1', generation: 1, sessions: {}, through: 0}));
  const a = mac('a-v2', stub);
  a.chats.chats.set('c1', chat('c1', 'One', 'one'));
  await a.sync.persist(0, 'c1');
  const legacy = JSON.parse(readFileSync(path.join(directory, 'cloud-session-index-v1.json'), 'utf8'));
  assert.deepEqual([legacy.sessions.c1?.revision, typeof legacy.sessions.c1?.contentDigest], [1, 'string']);
  assert.equal(existsSync(path.join(root, 'a-pictures', 'cloud-session-index-v1.json')), false, 'a home without one gets none');
});

test('a chat with more pictures than the rate allows is backed up at once, its pictures over later polls, each uploaded once (V3, V4)', async () => {
  const stub = service(), {request, window} = strict(stub, {limit: 3}), a = on('a-v3', stub, request);
  a.chats.chats.set('c1', withShots('c1', 5));
  await a.sync.persist(0, 'c1');
  assert.ok(stub.records.has('c1'), 'the transcript does not wait for its pictures');
  for (let poll = 0; poll < 3; poll++) {
    window.used = 0;
    await a.sync.retryUnsent(0);
  }
  assert.equal([...stub.bindings.keys()].filter(key => key.startsWith('c1:attachments/sealed-')).length, 5);
  assert.equal(pictureIntents(stub), 5, 'none uploaded twice');
  const b = on('b-v3', stub, stub.request);
  await b.sync.discover(0);
  assert.deepEqual(b.chats.chats.get('c1').rows.at(-1).msg.content[1], picture(5));
});

test('a full storage, or a service without the picture kind, holds the pictures back and not the backup; Settings says the first (V4)', async () => {
  const stub = service(), full = on('a-v4-full', stub, strict(stub, {refuse: 'STORAGE_QUOTA'}).request), old = on('a-v4-old', stub, strict(stub, {refuse: 'INVALID_INPUT'}).request);
  full.chats.chats.set('c1', withShots('c1', 1));
  old.chats.chats.set('c2', withShots('c2', 1));
  await full.sync.persist(0, 'c1');
  await old.sync.persist(0, 'c2');
  assert.ok(stub.records.has('c1') && stub.records.has('c2'));
  assert.deepEqual([full.waiting.at(-1)?.picturesFull, old.waiting.at(-1)?.picturesFull ?? 0], [1, 0]);
  const index = JSON.parse(readFileSync(path.join(root, 'a-v4-old', indexFileName('u1')), 'utf8'));
  assert.equal(index.sessions.c2.picturesOwed, true, 'owed, for a later poll');
});

test('a picture the service couldn\'t give at a restore is fetched on a later poll (V4, low)', async () => {
  const stub = service(), a = mac('a-missing', stub);
  a.chats.chats.set('c1', withShots('c1', 1));
  await a.sync.persist(0, 'c1');
  let failing = true;
  const request = async (accountId, method, target, init) => failing && method === 'GET' && target.includes('/attachment-sessions/') ? Response.json({error: {code: 'UNAVAILABLE', message: 'down'}}, {status: 503}) : stub.request(accountId, method, target, init);
  const b = on('b-missing', stub, request);
  await b.sync.discover(0);
  assert.equal(b.chats.chats.get('c1').rows.at(-1).msg.content[1].type, 'text', 'restored, the picture named');
  failing = false;
  await b.sync.retryUnsent(0);
  assert.deepEqual(b.chats.chats.get('c1').rows.at(-1).msg.content[1], picture(1));
});

test('a restore over a chat whose Project was deleted elsewhere keeps it marked so (S-4)', async () => {
  const stub = service(), a = mac('a-gone-again', stub), b = mac('b-gone-again', stub);
  for (const side of [a, b]) side.chats.projects.add('p1');
  a.chats.chats.set('c1', {...chat('c1', 'Work', 'x'), session: {...chat('c1', 'Work', 'x').session, projectId: 'p1'}});
  await a.sync.persist(0, 'c1');
  await b.sync.discover(0);
  await b.sync.holdProject(0, 'p1');
  b.chats.chats.get('c1').session.projectId = null;
  b.chats.projects.delete('p1');
  // A, not yet past the Project's deletion, changes the chat: B restores it, still in no Project.
  a.chats.chats.get('c1').session.title = 'Work, renamed';
  a.chats.chats.get('c1').session.updatedAt = '2026-11-13T12:00:03.000Z';
  await a.sync.persist(0, 'c1');
  await b.sync.discover(0);
  b.chats.chats.get('c1').rows.push({id: '1', msg: {role: 'assistant', content: 'More.', timestamp: 2}});
  await b.sync.persist(0, 'c1');
  const c = mac('c-gone-again', stub);
  await c.sync.discover(0);
  assert.equal(c.chats.chats.get('c1').session.projectId, null, 'B sends no Project it no longer has');
});

const addRow = (held, msg) => {
  const offset = held.rows.reduce((sum, {msg: m}) => sum + Buffer.byteLength(`${JSON.stringify(m)}\n`), 0);
  held.rows.push({id: String(offset), msg});
};

test('a picture fetched later is written only over the chat as it was read: a message sent during the download stays (V5)', async () => {
  const stub = service();
  let refuse = true, during;
  const a = on('a-v5', stub, async (accountId, method, target, init) => refuse && method === 'POST' && target === '/attachments/intents' && JSON.parse(init.body).purpose === 'picture'
    ? Response.json({error: {code: 'INVALID_INPUT', message: 'no such purpose'}}, {status: 400}) : stub.request(accountId, method, target, init));
  const c1 = chat('c1', 'Run', 'go');
  addRow(c1, {role: 'toolResult', toolCallId: 't1', content: [{type: 'text', text: 'Shot'}, picture(1)], timestamp: 2});
  a.chats.chats.set('c1', c1);
  await a.sync.persist(0, 'c1');
  const b = on('b-v5', stub, async (accountId, method, target, init) => {
    if (method === 'GET' && /^\/attachments\/[^/]+\/content$/.test(target) && during) [during] = [during(), undefined];
    return stub.request(accountId, method, target, init);
  });
  await b.sync.discover(0);
  refuse = false;
  await a.sync.retryUnsent(0);
  during = () => {
    addRow(b.chats.chats.get('c1'), {role: 'user', content: 'Typed while the picture downloaded', timestamp: 9});
    b.chats.chats.get('c1').session.updatedAt = '2026-11-13T12:00:09.000Z';
  };
  await b.sync.retryUnsent(0);
  const rows = () => b.chats.chats.get('c1').rows;
  assert.ok(rows().some(({msg}) => msg.content === 'Typed while the picture downloaded'), 'the message stays');
  assert.equal(rows().find(({msg}) => msg.role === 'toolResult').msg.content[1].type, 'text', 'the write waits for a later poll');
});

test('rolled forward after a build before 709 ran, the slot\'s index is read: nothing it synced is taken for changed here (V6)', async () => {
  const stub = service(), directory = path.join(root, 'a-v6');
  mkdirSync(directory, {recursive: true});
  writeFileSync(path.join(directory, 'cloud-session-index-v1.json'), JSON.stringify({version: 1, userId: 'u1', generation: 1, sessions: {}, through: 0}));
  const a = mac('a-v6', stub);
  a.chats.chats.set('c1', chat('c1', 'One', 'one'));
  await a.sync.persist(0, 'c1');
  // A build before 709 edits c1 here, publishes revision 2 and writes the slot's index alone.
  const legacy = JSON.parse(readFileSync(path.join(directory, 'cloud-session-index-v1.json'), 'utf8')), other = mac('b-v6', stub);
  await other.sync.discover(0);
  for (const held of [other.chats.chats.get('c1'), a.chats.chats.get('c1')]) Object.assign(held.session, {title: 'Edited before 709', updatedAt: '2026-11-13T12:00:03.000Z'});
  await other.sync.persist(0, 'c1');
  const second = JSON.parse(readFileSync(path.join(root, 'b-v6', indexFileName('u1')), 'utf8')).sessions.c1;
  writeFileSync(path.join(directory, 'cloud-session-index-v1.json'), JSON.stringify({...legacy, sessions: {c1: {cloudId: 'c1', revision: second.revision, contentDigest: second.contentDigest}}}));
  await mac('a-v6', stub, a.chats).sync.discover(0);
  assert.deepEqual([...stub.records.keys()], ['c1'], 'no conflict copy');
});

/** The stand-in as the service is for a chat family: a tombstone with no live member drops the family's bindings, and a binding
 * into a family whose every record is deleted answers 410. */
function familyService(stub) {
  const family = namespace => [...stub.records.values()].filter(record => record.id === namespace || record.origin === namespace);
  return async (accountId, method, target, init = {}) => {
    const url = new URL(target, 'https://api.getaux.co'), binding = url.pathname.match(/^\/attachment-sessions\/([^/]+)\/files$/);
    if (method === 'PUT' && binding) {
      const members = family(decodeURIComponent(binding[1]));
      if (members.length && members.every(record => record.deletedAt)) return Response.json({error: {code: 'SESSION_BACKUP_DELETED', message: 'gone'}}, {status: 410});
    }
    const answer = await stub.request(accountId, method, target, init), record = url.pathname.match(/^\/sync\/sessions\/([^/]+)$/);
    if (record && answer.ok && method === 'PUT') stub.records.get(decodeURIComponent(record[1])).origin = init.headers?.['X-Aux-Attachment-Session-Id'] ?? decodeURIComponent(record[1]);
    if (record && answer.ok && method === 'DELETE') {
      const id = decodeURIComponent(record[1]), origin = stub.records.get(id).origin ?? id;
      if (family(origin).every(member => member.deletedAt)) for (const key of [...stub.bindings.keys()]) if (key.startsWith(`${origin}:`)) stub.bindings.delete(key);
    }
    return answer;
  };
}

test('a chat deleted elsewhere and edited here before this Mac lists the deletion goes, on the 412, as a copy of its own with its pictures (V7)', async () => {
  const stub = service(), request = familyService(stub), a = on('a-v7', stub, request), b = on('b-v7', stub, request);
  const c1 = chat('c1', 'Run', 'go');
  addRow(c1, {role: 'toolResult', toolCallId: 't1', content: [{type: 'text', text: 'Shot'}, picture(4)], timestamp: 2});
  a.chats.chats.set('c1', c1);
  await a.sync.persist(0, 'c1');
  await b.sync.discover(0);
  a.chats.chats.delete('c1');
  a.sync.queueDelete(0, 'c1');
  await new Promise(resolve => setTimeout(resolve, 50));
  addRow(b.chats.chats.get('c1'), {role: 'user', content: 'One more thing', timestamp: 3});
  b.chats.chats.get('c1').session.updatedAt = '2026-11-13T12:00:04.000Z';
  await b.sync.persist(0, 'c1');
  const copy = [...stub.records.keys()].find(id => id.startsWith('c1-conflict-'));
  assert.equal(stub.records.get(copy).origin, copy, 'a family of its own');
  const c = on('c-v7', stub, request);
  await c.sync.discover(0);
  const restored = [...c.chats.chats.values()].find(held => held.session.title.includes('Run'));
  assert.deepEqual(restored.rows.find(({msg}) => msg.role === 'toolResult').msg.content[1], picture(4), 'the screenshot reaches the third Mac');
});

test('a conflict copy is chosen once: a try that fails after its pictures went is taken up under the same id and family (V7)', async () => {
  const stub = service(), request = familyService(stub), a = on('a-v7b', stub, request);
  let failPublish = 1;
  const b = on('b-v7b', stub, async (accountId, method, target, init) => {
    if (method === 'PUT' && /^\/sync\/sessions\/c1-conflict-/.test(target) && failPublish-- > 0) return Response.json({error: {code: 'UNAVAILABLE', message: 'down'}}, {status: 503});
    return request(accountId, method, target, init);
  });
  a.chats.chats.set('c1', withShots('c1', 1));
  await a.sync.persist(0, 'c1');
  await b.sync.discover(0);
  a.chats.chats.delete('c1');
  a.sync.queueDelete(0, 'c1');
  await new Promise(resolve => setTimeout(resolve, 50));
  addRow(b.chats.chats.get('c1'), {role: 'user', content: 'More', timestamp: 3});
  b.chats.chats.get('c1').session.updatedAt = '2026-11-13T12:00:04.000Z';
  await assert.rejects(b.sync.persist(0, 'c1'));
  await b.sync.persist(0, 'c1');
  const copies = [...stub.records.keys()].filter(id => id.startsWith('c1-conflict-')), families = new Set([...stub.bindings.keys()].map(key => key.split(':')[0]));
  assert.deepEqual([copies.length, families.has(copies[0]), [...families].filter(name => name.startsWith('c1-conflict-')).length], [1, true, 1], 'one copy, one family, no orphan');
});

for (const cursors of [true, false]) test(`a conflict copy whose upload's answer was lost is this Mac's own: later work goes over it (V8, ${cursors ? 'today\'s service' : '701\'s'})`, async () => {
  const stub = service();
  stub.state.cursors = cursors;
  let lose = true;
  const request = async (accountId, method, target, init) => {
    const answer = await stub.request(accountId, method, target, init);
    if (method === 'PUT' && /^\/sync\/sessions\/c1-conflict-/.test(target) && lose) [lose] = [false];
    else return answer;
    return Response.json({error: {code: 'UNAVAILABLE', message: 'timed out'}}, {status: 503});
  };
  const a = mac(`a-v8-${cursors}`, stub), b = on(`b-v8-${cursors}`, stub, request);
  a.chats.chats.set('c1', chat('c1', 'Plan', 'one'));
  await a.sync.persist(0, 'c1');
  await b.sync.discover(0);
  a.chats.chats.delete('c1');
  a.sync.queueDelete(0, 'c1');
  await new Promise(resolve => setTimeout(resolve, 50));
  const here = b.chats.chats.get('c1');
  addRow(here, {role: 'user', content: 'two', timestamp: 2});
  here.session.updatedAt = '2026-11-13T12:00:02.000Z';
  await assert.rejects(b.sync.persist(0, 'c1'));
  for (let turn = 3; turn < 6; turn++) {
    addRow(here, {role: 'user', content: `line ${turn}`, timestamp: turn});
    here.session.updatedAt = `2026-11-13T12:00:0${turn}.000Z`;
    await b.sync.persist(0, 'c1');
  }
  const copies = [...stub.records.keys()].filter(id => id.startsWith('c1-conflict-'));
  assert.deepEqual([copies.length, stub.records.get(copies[0]).revision], [1, 4], 'one copy, taken over each time');
  const c = mac(`c-v8-${cursors}`, stub);
  await c.sync.discover(0);
  assert.equal(c.chats.chats.get(copies[0]).rows.at(-1).msg.content, 'line 5');
});

test('a copy whose answer was lost and that another Mac then changed is that Mac\'s: this one goes as a further copy, nothing overwritten (V10)', async () => {
  const stub = service();
  stub.state.cursors = true;
  let lose = true;
  const request = async (accountId, method, target, init) => {
    const answer = await stub.request(accountId, method, target, init);
    if (method === 'PUT' && /^\/sync\/sessions\/c1-conflict-/.test(target) && lose) [lose] = [false];
    else return answer;
    return Response.json({error: {code: 'UNAVAILABLE', message: 'timed out'}}, {status: 503});
  };
  const a = mac('a-v10', stub), b = on('b-v10', stub, request), c = mac('c-v10', stub);
  a.chats.chats.set('c1', chat('c1', 'Plan', 'one'));
  await a.sync.persist(0, 'c1');
  await b.sync.discover(0);
  a.chats.chats.delete('c1');
  a.sync.queueDelete(0, 'c1');
  await new Promise(resolve => setTimeout(resolve, 50));
  const here = b.chats.chats.get('c1');
  addRow(here, {role: 'user', content: 'two, on B', timestamp: 2});
  here.session.updatedAt = '2026-11-13T12:00:02.000Z';
  await assert.rejects(b.sync.persist(0, 'c1'));
  const copy = [...stub.records.keys()].find(id => id.startsWith('c1-conflict-'));
  await c.sync.discover(0);
  addRow(c.chats.chats.get(copy), {role: 'user', content: 'three, written on C', timestamp: 3});
  c.chats.chats.get(copy).session.updatedAt = '2026-11-13T12:00:03.000Z';
  await c.sync.persist(0, copy);
  addRow(here, {role: 'user', content: 'four, on B', timestamp: 4});
  here.session.updatedAt = '2026-11-13T12:00:04.000Z';
  await b.sync.persist(0, 'c1');
  assert.equal(stub.records.get(copy).revision, 2, 'C\'s version stands');
  const copies = [...stub.records.keys()].filter(id => id.startsWith('c1-conflict-'));
  assert.equal(copies.length, 2, 'B\'s goes as a further copy');
  await c.sync.discover(0);
  assert.ok(c.chats.chats.get(copy).rows.some(({msg}) => msg.content === 'three, written on C'), 'and C keeps its line');
  assert.ok([...c.chats.chats.values()].some(held => held.rows.some(({msg}) => msg.content === 'four, on B')), 'with B\'s work beside it');
});

test('a crash between a rewrite and its checkpoint moves is put right at the next start; a move whose write never happened is dropped', async () => {
  const stub = service();
  let refuse = true;
  const a = on('a-moves', stub, async (accountId, method, target, init) => refuse && method === 'POST' && target === '/attachments/intents' && JSON.parse(init.body).purpose === 'picture'
    ? Response.json({error: {code: 'INVALID_INPUT', message: 'no such purpose'}}, {status: 400}) : stub.request(accountId, method, target, init));
  const c1 = chat('c1', 'Run', 'go');
  addRow(c1, {role: 'toolResult', toolCallId: 't1', content: [{type: 'text', text: 'Shot'}, picture(1)], timestamp: 2});
  addRow(c1, {role: 'user', content: 'Next', timestamp: 3});
  a.chats.chats.set('c1', c1);
  await a.sync.persist(0, 'c1');
  const b = on('b-moves', stub, stub.request);
  await b.sync.discover(0);
  refuse = false;
  await a.sync.retryUnsent(0);
  // The picture comes and the rows move; the daemon dies before the checkpoints follow.
  b.chats.holdMoves = new Promise(() => {});
  await b.sync.retryUnsent(0);
  const journals = () => readdirSync(path.join(root, 'b-moves')).filter(name => name.startsWith('cloud-moved-'));
  const [crashed] = b.chats.moves.splice(0);
  assert.deepEqual([journals().length, crashed[0], [...crashed[1].moved.values()].length > 0], [1, 'c1', true], 'journaled before the write');
  // A move journaled for a write that never landed (the chat doesn't hold that transcript) is dropped, not run.
  writeFileSync(path.join(root, 'b-moves', 'cloud-moved-000000000000000-000000-0000000000000000.json'), JSON.stringify({version: 1, identity: 'owner-u1-g1', id: 'c1', moved: [['5', '9']], present: ['0', '9'], length: 99, dropped: [], before: 0}));
  b.chats.holdMoves = undefined;
  const again = on('b-moves', stub, stub.request, b.chats);
  await again.sync.discover(0);
  assert.deepEqual(b.chats.moves.map(([id, moves]) => [id, [...moves.moved]]), [['c1', [...crashed[1].moved]]], 'the crashed move runs again, the stale one doesn\'t');
  assert.deepEqual(journals(), [], 'and each journal is done with');
});

test('replays of one journal at the same time run it once: one waits for the other, and finds it done', async () => {
  const stub = service();
  const a = on('a-twice', stub, stub.request);
  a.chats.chats.set('c1', chat('c1', 'Run', 'go'));
  await a.sync.persist(0, 'c1');
  const b = on('b-twice', stub, stub.request);
  await b.sync.discover(0);
  b.chats.moves.splice(0);
  const journal = path.join(root, 'b-twice', `cloud-moved-000000000000001-000001-${createHash('sha256').update('owner-u1-g1\0c1').digest('hex').slice(0, 16)}.json`);
  writeFileSync(journal, JSON.stringify({version: 1, identity: 'owner-u1-g1', id: 'c1', moved: [['0', '1']], present: ['1'], length: 1, dropped: [], before: 0, plan: [[5, '1']]}));
  // Two replays start together; the second is slow to read the chat, so the first is done before it would move.
  const snapshot = b.chats.snapshot;
  let reads = 0, open;
  const gate = new Promise(resolve => { open = resolve; });
  b.chats.snapshot = async (...args) => {
    if (++reads === 2) await gate;
    return snapshot.apply(b.chats, args);
  };
  const first = b.sync.settleMoves(0, 'c1'), second = b.sync.settleMoves(0, 'c1');
  assert.equal(await first, true);
  open();
  b.chats.snapshot = snapshot;
  assert.deepEqual(await Promise.all([second, b.sync.settleMoves(0, 'c1')]), [true, true]);
  assert.deepEqual(b.chats.moves.map(([id, moves]) => [id, moves.plan]), [['c1', [[5, '1']]]], 'moved once');
  assert.equal(existsSync(journal), false);
});

test('undoing a restore a crash cut short takes the checkpoints back with their messages, from where its moves put them', async () => {
  const stub = service(), a = mac('a-undo-moves', stub);
  const c1 = chat('c1', 'Run', 'go');
  addRow(c1, {role: 'user', content: 'Asked', timestamp: 2});
  a.chats.chats.set('c1', c1);
  await a.sync.persist(0, 'c1');
  const b = on('b-undo-moves', stub, stub.request);
  await b.sync.discover(0);
  const previous = structuredClone(b.chats.chats.get('c1').rows), asked = previous.find(({msg}) => msg.content === 'Asked').id;
  // A restore wrote a version with a row before the person's message, its moves ran, and the daemon died before recording it.
  const written = [{id: '0', msg: {role: 'user', content: 'Inserted elsewhere', timestamp: 1}}, ...previous];
  let offset = 0;
  b.chats.chats.get('c1').rows = written.map(({msg}) => ({id: String((offset += Buffer.byteLength(`${JSON.stringify(msg)}\n`)) - Buffer.byteLength(`${JSON.stringify(msg)}\n`)), msg}));
  const now = b.chats.chats.get('c1').rows.find(({msg}) => msg.content === 'Asked').id;
  writeFileSync(path.join(root, 'b-undo-moves', `cloud-restore-${createHash('sha256').update('owner-u1-g1\0c1').digest('hex')}.json`), JSON.stringify({version: 1, identity: 'owner-u1-g1', id: 'c1', existed: true,
    previousRows: previous, previousRowsDigest: 'x', targetDigest: 'x', targetBackup: 'not what the chat holds', entry: {cloudId: 'c1', revision: 1}}));
  const again = on('b-undo-moves', stub, stub.request, b.chats);
  await again.sync.discover(0);
  assert.equal(b.chats.chats.get('c1').rows.find(({msg}) => msg.content === 'Asked').id, asked, 'the rows are back');
  const [, moves] = b.chats.moves.find(([id]) => id === 'c1');
  assert.equal(moves.moved.get(now), asked, 'and the checkpoint goes back from where the restore moved it');
});

test('the minute poll gives every waiting chat its turn, and one that can\'t move waits longer each time (low)', async () => {
  const stub = service(), {request} = strict(stub, {refuse: 'STORAGE_QUOTA'}), a = on('a-rotate', stub, request);
  for (let n = 0; n < 60; n++) {
    a.chats.chats.set(`c${String(n).padStart(2, '0')}`, withShots(`c${String(n).padStart(2, '0')}`, 1, n + 1));
    await a.sync.persist(0, `c${String(n).padStart(2, '0')}`);
  }
  const reads = () => stub.calls.filter(call => call.startsWith('GET /attachment-sessions/')).length;
  let before = reads();
  await a.sync.retryUnsent(0);
  assert.equal(reads() - before, 50, 'fifty this poll');
  before = reads();
  await a.sync.retryUnsent(0);
  assert.equal(reads() - before, 10, 'the other ten next, the fifty waiting longer');
  before = reads();
  await a.sync.retryUnsent(0);
  assert.equal(reads() - before, 0, 'nothing asked again for nothing');
});

test('a chat deleted while Chats sync is off is deleted in the cloud once it is on again', async () => {
  const stub = service(), chats = store();
  let on = true;
  const owner = {identity: 'owner-u1-g1', userId: 'u1', generation: 1};
  const sync = createChatSync({store: chats, owner: () => on ? owner : null, pausedOwner: () => owner, key: async () => Buffer.alloc(32, 5),
    request: stub.request, syncDir: () => path.join(root, 'a-off'), log: () => {}, write: work => work()});
  chats.chats.set('c1', chat('c1', 'Old', 'x'));
  await sync.persist(0, 'c1');
  on = false;
  chats.chats.delete('c1');
  sync.queueDelete(0, 'c1');
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(stub.records.get('c1').deletedAt, null, 'nothing sent while off');
  on = true;
  await sync.discover(0);
  assert.ok(stub.records.get('c1').deletedAt, 'sent once on');
});

test('a cloud chat whose id a different local record already holds restores beside it', () => {
  const index = {identity: 'owner', sessions: {c1: {cloudId: 'other', revision: 1}}};
  assert.match(discoveredLocalId(index, {id: 'c1'}), /^c1-restored-[a-f0-9]{16}$/);
  assert.equal(discoveredLocalId(index, {id: 'other'}), 'c1');
  assert.equal(discoveredLocalId({identity: 'owner', sessions: {}}, {id: 'c9'}), 'c9');
});

test('an unchanged chat is not read or hashed again for a discovery-triggered backup', async () => {
  const stub = service(), a = mac('a10', stub);
  a.chats.chats.set('c1', chat('c1', 'Garden', 'Plant beans.'));
  await a.sync.persist(0, 'c1');
  const snapshots = a.chats.calls.filter(call => call[0] === 'snapshot').length;
  const uploads = stub.calls.filter(call => call === 'POST /attachments/intents').length;
  await a.sync.persist(0, 'c1');
  assert.equal(a.chats.calls.filter(call => call[0] === 'snapshot').length, snapshots, 'cheap row state answered before reading the transcript');
  assert.equal(stub.calls.filter(call => call === 'POST /attachments/intents').length, uploads, 'no second backup upload');
  // Nor after a restart: the next process's first discovery checks every chat, from the state the saved index holds.
  await mac('a10', stub, a.chats).sync.persist(0, 'c1');
  assert.equal(a.chats.calls.filter(call => call[0] === 'snapshot').length, snapshots, 'a launch reads no unchanged transcript');
  a.chats.chats.get('c1').rows.push({id: '1', msg: {role: 'assistant', content: 'Done.', timestamp: 2}});
  await a.sync.persist(0, 'c1');
  assert.equal(a.chats.calls.filter(call => call[0] === 'snapshot').length, snapshots + 1, 'a transcript revision change reads once more');
});

test('a chat changed while its backup upload is in flight is not stamped as already backed up', async () => {
  const stub = service(), chats = store();
  let holdPut, putEntered, held = false;
  const putStarted = new Promise(resolve => { putEntered = resolve; });
  const putRelease = new Promise(resolve => { holdPut = resolve; });
  const request = async (accountId, method, target, init) => {
    if (method === 'PUT' && target === '/sync/sessions/c1' && !held) {
      held = true;
      putEntered();
      await putRelease;
    }
    return stub.request(accountId, method, target, init);
  };
  const sync = createChatSync({
    store: chats, owner: () => ({identity: 'owner-u1-g1', userId: 'u1', generation: 1}), key: async () => Buffer.alloc(32, 5),
    request, syncDir: () => path.join(root, 'a-race'), log: () => {}, write: work => work(),
  });
  chats.chats.set('c1', chat('c1', 'Garden', 'Plant beans.'));
  const first = sync.persist(0, 'c1');
  await putStarted;
  // Mutate the chat while the first upload is still in flight (without touching updatedAt).
  chats.chats.get('c1').session.title = 'Garden, edited mid-upload';
  holdPut?.();
  await first;
  const revAfterFirst = stub.records.get('c1').revision;
  // The next persist must notice the mid-upload edit and upload revision 2 instead of skipping.
  await sync.persist(0, 'c1');
  assert.equal(stub.records.get('c1').revision, revAfterFirst + 1);
  const b = mac('b-race', stub);
  await b.sync.discover(0);
  assert.equal(b.chats.chats.get('c1').session.title, 'Garden, edited mid-upload');
});

test('a backup the service did not take is held, said once, and sent by the next retry (the agent sync\'s minute poll)', async t => {
  const stub = service(), logged = [];
  const chats = store();
  const sync = createChatSync({
    store: chats, owner: () => ({identity: 'owner-u1-g1', userId: 'u1', generation: 1}), key: async () => Buffer.alloc(32, 5),
    request: stub.request, syncDir: () => path.join(root, 'a9'), log: message => void logged.push(message), write: work => work(),
  });
  chats.chats.set('c1', chat('c1', 'Garden', 'Plant beans.'));
  const settle = async () => { for (let i = 0; i < 50; i++) await new Promise(resolve => setImmediate(resolve)); };
  t.mock.timers.enable({apis: ['setTimeout']});
  stub.fail.add('PUT /sync/sessions/c1');
  sync.queueBackup(0, 'c1');
  t.mock.timers.tick(5000);
  await settle();
  assert.ok(stub.calls.includes('PUT /sync/sessions/c1'), 'tried');
  assert.equal(stub.records.size, 0);
  sync.retryUnsent(0);
  t.mock.timers.tick(5000);
  await settle();
  assert.deepEqual(logged, ['[Aux cloud] Session backup pending; local history preserved'], 'said once while it keeps failing');
  // The network is back: the next retry sends it, and nothing is left to retry.
  stub.fail.delete('PUT /sync/sessions/c1');
  sync.retryUnsent(0);
  t.mock.timers.tick(5000);
  await settle();
  assert.deepEqual([...stub.records.keys()], ['c1']);
  const calls = stub.calls.length;
  sync.retryUnsent(0);
  t.mock.timers.tick(5000);
  await settle();
  assert.equal(stub.calls.length, calls, 'nothing left to send');
});

test('a backup waits for a coherent transcript when a chat changes while it is read', async () => {
  const stub = service(), a = mac('a-snapshot-race', stub);
  a.chats.chats.set('c1', chat('c1', 'Original', 'First message.'));
  const read = a.chats.snapshot;
  let changed = false;
  a.chats.snapshot = async (accountId, id) => {
    const snapshot = await read(accountId, id);
    if (!changed) a.chats.chats.get(id).session.title = 'Edited';
    changed = true;
    return snapshot;
  };
  await a.sync.persist(0, 'c1');
  assert.equal(stub.records.size, 0);
  await a.sync.persist(0, 'c1');
  const b = mac('b-snapshot-race', stub);
  await b.sync.discover(0);
  assert.equal(b.chats.chats.get('c1').session.title, 'Edited');
});

test('a turn that starts during restore validation keeps the local chat untouched', async () => {
  // The local turn starts while the restore fetches and checks the update, after discovery read the chat.
  let starting = false;
  const stub = service(), a = mac('a-restore-race', stub), b = mac('b-restore-race', {request: async (...args) => {
    if (starting && args[1] === 'GET' && args[2].endsWith('/content')) b.chats.chats.get('c1').busy = true;
    return stub.request(...args);
  }});
  a.chats.chats.set('c1', chat('c1', 'Original', 'First message.'));
  await a.sync.persist(0, 'c1');
  await b.sync.discover(0);
  a.chats.chats.get('c1').session.title = 'Remote edit';
  await a.sync.persist(0, 'c1');

  starting = true;
  await b.sync.discover(0);
  starting = false;
  assert.equal(b.chats.chats.get('c1').session.title, 'Original');
  assert.equal(b.chats.chats.get('c1').busy, true);
  b.chats.chats.get('c1').busy = false;
  await b.sync.discover(0);
  assert.equal(b.chats.chats.get('c1').session.title, 'Remote edit');
});

test('deleting a chat during its first backup tombstones the finished upload', async () => {
  const stub = service(), chats = store();
  const putStarted = Promise.withResolvers(), releasePut = Promise.withResolvers();
  const sync = createChatSync({
    store: chats, owner: () => ({identity: 'owner-u1-g1', userId: 'u1', generation: 1}), key: async () => Buffer.alloc(32, 5),
    syncDir: () => path.join(root, 'a-delete-race'), log: () => {}, write: work => work(),
    async request(accountId, method, target, init) {
      const response = await stub.request(accountId, method, target, init);
      if (method === 'PUT' && target === '/sync/sessions/c1') {
        putStarted.resolve();
        await releasePut.promise;
      }
      return response;
    },
  });
  chats.chats.set('c1', chat('c1', 'To delete', 'First message.'));
  const backup = sync.persist(0, 'c1');
  await putStarted.promise;
  chats.chats.delete('c1');
  sync.queueDelete(0, 'c1');
  releasePut.resolve();
  await backup;
  await sync.discover(0);
  assert.ok(stub.records.get('c1').deletedAt);
  assert.equal(chats.chats.has('c1'), false);
});

/** Appends a message as the transcript numbers its rows: by byte offset. */
const say = (held, content) => held.rows.push({id: String(held.rows.reduce((offset, row) => offset + Buffer.byteLength(`${JSON.stringify(row.msg)}\n`), 0)), msg: {role: 'user', content, timestamp: held.rows.length + 1}});
const settled = async () => { for (let i = 0; i < 50; i++) await new Promise(resolve => setImmediate(resolve)); };
const uploads = stub => stub.calls.filter(call => call === 'POST /attachments/intents').length;

test('marking a chat read sends nothing, and is no change here against its deletion elsewhere', async () => {
  const stub = service(), a = mac('a-read', stub), b = mac('b-read', stub);
  a.chats.chats.set('c1', chat('c1', 'Garden', 'Plant beans.'));
  await a.sync.persist(0, 'c1');
  await b.sync.discover(0);
  const sent = uploads(stub);
  Object.assign(b.chats.chats.get('c1').session, {readAt: '2026-11-13T13:00:00.000Z', wasActive: true});
  await b.sync.persist(0, 'c1');
  assert.equal(uploads(stub), sent, 'no transcript upload for a read');
  a.sync.queueDelete(0, 'c1');
  await settled();
  await b.sync.discover(0);
  assert.equal(b.chats.chats.has('c1'), false, 'the deletion elsewhere wins over a read here');
  assert.equal(uploads(stub), sent, 'nor kept and sent again');
});

test('an index entry from before 702 keeps an unchanged chat from being sent again', async () => {
  const stub = service(), a = mac('a-legacy', stub);
  a.chats.chats.set('c1', chat('c1', 'Garden', 'Plant beans.'));
  await a.sync.persist(0, 'c1');
  const file = path.join(root, 'a-legacy', indexFileName('u1')), saved = JSON.parse(readFileSync(file, 'utf8'));
  const {backupDigest: _new, localState: _state, ...entry} = saved.sessions.c1;
  const snapshot = await a.chats.snapshot(0, 'c1');
  saved.sessions.c1 = {...entry, localDigest: createHash('sha256').update(JSON.stringify({version: 1, ...snapshot})).digest('hex')};
  writeFileSync(file, JSON.stringify(saved));
  const restarted = mac('a-legacy', stub, a.chats);
  const sent = uploads(stub);
  await restarted.sync.persist(0, 'c1');
  assert.equal(uploads(stub), sent);
  const upgraded = JSON.parse(readFileSync(file, 'utf8')).sessions.c1;
  assert.deepEqual([typeof upgraded.backupDigest, upgraded.localDigest], ['string', undefined], 'the entry now holds the backup digest');
});

test('an entry from 702 to 708 keeps a chat with screenshots from being taken for changed here', async () => {
  const stub = service(), a = mac('a-708', stub), b = mac('b-708', stub);
  const rows = [{id: '0', msg: {role: 'toolResult', toolCallId: 't', content: [{type: 'image', data: 'B'.repeat(64), mimeType: 'image/png'}], timestamp: 1}}];
  a.chats.chats.set('c1', {...chat('c1', 'Shots', 'x'), rows});
  await a.sync.persist(0, 'c1');
  const file = path.join(root, 'a-708', indexFileName('u1')), saved = JSON.parse(readFileSync(file, 'utf8'));
  const {backupDigest: _new, ...entry} = saved.sessions.c1, {readAt: _read, wasActive: _active, ...session} = a.chats.chats.get('c1').session;
  saved.sessions.c1 = {...entry, contentDigest: createHash('sha256').update(JSON.stringify({version: 1, session, rows, turns: []})).digest('hex')};
  writeFileSync(file, JSON.stringify(saved));
  const restarted = mac('a-708', stub, a.chats);
  await b.sync.discover(0);
  b.chats.chats.get('c1').session.title = 'Shots, renamed';
  b.chats.chats.get('c1').session.updatedAt = '2026-11-13T12:00:01.000Z';
  await b.sync.persist(0, 'c1');
  await restarted.sync.discover(0);
  assert.deepEqual([[...stub.records.keys()], a.chats.chats.get('c1').session.title], [['c1'], 'Shots, renamed'], 'restored, no conflict copy');
});

test('a busy chat is backed up when it stops, or after five minutes of work', async t => {
  const stub = service(), a = mac('a-busy', stub);
  t.mock.timers.enable({apis: ['setTimeout', 'Date']});
  a.chats.chats.set('c1', {...chat('c1', 'Long run', 'Go.'), busy: true});
  const step = async ms => { t.mock.timers.tick(ms); await settled(); };
  for (let second = 0; second < 60; second += 6) {
    a.chats.chats.get('c1').rows.push({id: String(second + 1), msg: {role: 'assistant', content: `step ${second}`, timestamp: second + 2}});
    a.sync.queueBackup(0, 'c1');
    await step(6000);
  }
  assert.equal(stub.records.size, 0, 'no upload at each pause of a run');
  await step(250_000);
  assert.equal(stub.records.get('c1')?.revision, 1, 'sent once it has waited five minutes');
  a.chats.chats.get('c1').rows.push({id: '100', msg: {role: 'assistant', content: 'Done.', timestamp: 100}});
  a.chats.chats.get('c1').busy = false;
  a.sync.queueBackup(0, 'c1');
  await step(5000);
  assert.equal(stub.records.get('c1').revision, 2, 'and 5 s after it stops');
});

test('only the first discovery after a start, or after chat sync is switched on, checks every chat for a backup owed', async t => {
  const stub = service(), a = mac('a-sweep', stub);
  for (const id of ['c1', 'c2', 'c3']) {
    a.chats.chats.set(id, chat(id, id, id));
    await a.sync.persist(0, id);
  }
  const states = [], read = a.chats.syncState;
  a.chats.syncState = (accountId, id) => (states.push(id), read(accountId, id));
  const restarted = mac('a-sweep', stub, a.chats);
  t.mock.timers.enable({apis: ['setTimeout']});
  const checked = async () => {
    states.length = 0;
    await restarted.sync.discover(0);
    t.mock.timers.tick(5000);
    await settled();
    return states.filter((id, index) => states.indexOf(id) === index).sort();
  };
  assert.deepEqual(await checked(), ['c1', 'c2', 'c3'], 'after a start');
  assert.deepEqual(await checked(), [], 'not after every discovery');
  restarted.sync.sweepNext(0);
  assert.deepEqual(await checked(), ['c1', 'c2', 'c3'], 'after sync is switched on');
});

for (const answer of ['new', 'old']) test(`a full service (${answer === 'new' ? 'SESSION_LIMIT' : '701\'s 412'}) keeps new chats here, uploads nothing more, and takes them once there is room`, async t => {
  const stub = service(), chats = store(), limits = [];
  const sync = createChatSync({
    store: chats, owner: () => ({identity: 'owner-u1-g1', userId: 'u1', generation: 1}), key: async () => Buffer.alloc(32, 5), request: stub.request,
    syncDir: () => path.join(root, `a-full-${answer}`), log: () => {}, write: work => work(),
    progress: {chatRecords() {}, chatCounts() {}, chatChanges() {}, chatLimit: (_accountId, _index, refused) => limits.push(refused)},
  });
  // Today's service lists with a cursor, which says it counts only live chats.
  stub.state.cursors = answer === 'new';
  chats.chats.set('old', chat('old', 'Old', 'x'));
  await sync.persist(0, 'old');
  await sync.discover(0);
  stub.state.full = answer;
  chats.chats.set('c1', chat('c1', 'One', 'y'));
  await sync.persist(0, 'c1');
  const tried = uploads(stub);
  assert.equal(tried, 2, 'one upload refused: a 412 with no record there is 701\'s limit, with no conflict copy uploaded for it');
  assert.ok(answer === 'old' || stub.calls.every(call => !call.startsWith('PUT /sync/sessions/c1-conflict-')), 'no conflict copy for SESSION_LIMIT');
  assert.deepEqual([stub.records.has('c1'), limits.at(-1)], [false, 1], 'not backed up, and said');
  chats.chats.get('c1').session.title = 'One, edited';
  chats.chats.set('c2', chat('c2', 'Two', 'z'));
  await sync.persist(0, 'c1');
  await sync.persist(0, 'c2');
  assert.equal(uploads(stub), tried, 'no upload while the service is full');
  assert.equal(limits.at(-1), 2);

  t.mock.timers.enable({apis: ['setTimeout']});
  stub.state.full = null;
  if (answer === 'new') {
    // Today's service: a deletion frees a place.
    chats.chats.delete('old');
    sync.queueDelete(0, 'old');
  } else {
    // 701's counted tombstones too: room is when its listing holds fewer than it keeps.
    await sync.discover(0);
  }
  await settled();
  t.mock.timers.tick(5000);
  await settled();
  t.mock.timers.tick(5000);
  await settled();
  assert.deepEqual([stub.records.get('c1')?.revision, stub.records.get('c2')?.revision, limits.at(-1)], [1, 1, null], 'both taken once there is room');
});

test('a conflict copy carries one mark however often it is published; a chat restored beside another carries none', async () => {
  const stub = service(), a = mac('a-mark', stub), b = mac('b-mark', stub);
  a.chats.chats.set('c1', chat('c1', 'Plan', 'one'));
  await a.sync.persist(0, 'c1');
  await b.sync.discover(0);
  a.chats.chats.get('c1').session.title = 'Plan A';
  b.chats.chats.get('c1').session.title = 'Plan B';
  await a.sync.persist(0, 'c1');
  await b.sync.persist(0, 'c1');
  const copyId = [...stub.records.keys()].find(id => id.startsWith('c1-conflict-'));
  for (const text of ['two', 'three']) {
    say(b.chats.chats.get('c1'), text);
    await b.sync.persist(0, 'c1');
  }
  const c = mac('c-mark', stub);
  await c.sync.discover(0);
  assert.equal(stub.records.get(copyId).revision, 3);
  assert.equal(c.chats.chats.get(copyId).session.title, 'Plan B (conflict copy)');

  // A record whose id a local chat already syncs as another is restored beside it; publishing it adds no mark.
  const d = mac('d-mark', stub);
  d.chats.chats.set('c1', chat('c1', 'Mine', 'mine'));
  await d.sync.persist(0, 'c1');
  await d.sync.discover(0);
  const beside = [...d.chats.chats.keys()].find(id => id.startsWith('c1-restored-'));
  d.chats.chats.get(beside).session.title = 'Plan A, edited';
  await d.sync.persist(0, beside);
  await c.sync.discover(0);
  assert.equal(c.chats.chats.get('c1').session.title, 'Plan A, edited');

  // Marks an earlier build gathered come down to one, here and on the next publish.
  c.chats.chats.get(copyId).session.title = 'Plan B (conflict copy) (conflict copy) (conflict copy)';
  say(c.chats.chats.get(copyId), 'four');
  await c.sync.persist(0, copyId);
  // The Mac whose chat the copy is takes it back, and publishes it again: still one mark.
  await b.sync.discover(0);
  assert.equal(b.chats.chats.get('c1').session.title, 'Plan B (conflict copy)');
  say(b.chats.chats.get('c1'), 'five');
  await b.sync.persist(0, 'c1');
  const e = mac('e-mark', stub);
  await e.sync.discover(0);
  assert.equal(e.chats.chats.get(copyId).session.title, 'Plan B (conflict copy)');
});

test('a deletion of a chat the full service has no record of is done, not retried at every discovery', async () => {
  const stub = service(), a = mac('a-full-tombstone', stub);
  a.chats.chats.set('c1', chat('c1', 'One', 'x'));
  await a.sync.persist(0, 'c1');
  // Its record went (another Mac's cleanup) while this Mac still had a deletion of it to send.
  stub.records.delete('c1');
  stub.state.full = 'old';
  a.chats.chats.delete('c1');
  a.sync.queueDelete(0, 'c1');
  await settled();
  const calls = stub.calls.length;
  await a.sync.discover(0);
  assert.equal(stub.calls.length, calls + 1, 'one listing, no deletion sent again');
  assert.deepEqual(readdirSync(path.join(root, 'a-full-tombstone')).filter(name => name.startsWith('cloud-delete-')), [], 'its journal is gone');
});

/** A Mac whose writes count how often its index file was replaced, and can be made to fail one write (a crash there).
 * `indexSaveEvery`: restored chats between its index writes in a discovery (INDEX_SAVE_EVERY unless given). */
function counted(name, stub, chats = store(), request = stub.request, indexSaveEvery = undefined) {
  const file = path.join(root, name, indexFileName('u1')), inodeOf = () => { try { return statSync(file).ino; } catch { return undefined; } };
  const world = {indexWrites: 0, failNextWrite: false, last: inodeOf()};
  const sync = createChatSync({
    store: chats, owner: () => ({identity: 'owner-u1-g1', userId: 'u1', generation: 1}), key: async () => Buffer.alloc(32, 5), request,
    syncDir: () => path.join(root, name), log: () => {}, indexSaveEvery,
    write: work => {
      if (world.failNextWrite) { world.failNextWrite = false; throw Error('crash'); }
      const result = work(), inode = inodeOf();
      if (inode !== world.last) [world.indexWrites, world.last] = [world.indexWrites + 1, inode];
      return result;
    },
  });
  return {chats, sync, world, file};
}

test('a large restore writes the index a few times, and a crash part way loses no chat and restores none twice', async t => {
  // The index is also written every INDEX_SAVE_EVERY_MS; a slow machine would take that path, so time stands still here.
  t.mock.timers.enable({apis: ['Date'], now: Date.now()});
  // The product's 450 chats over three listing pages, its index written every 200 restored chats (INDEX_SAVE_EVERY) and a
  // crash at the 300th, at a tenth of the scale: pages of 20, a write every 20, 45 chats and a crash at the 30th. Each count
  // below is the same as at full scale; only the number of files each chat writes and reads is smaller.
  const every = 20, stub = service(), a = mac('a-large', stub), ids = Array.from({length: 45}, (_, n) => `c${String(n).padStart(3, '0')}`);
  stub.state.page = every;
  for (const id of ids) {
    a.chats.chats.set(id, chat(id, `Chat ${id}`, id));
    await a.sync.persist(0, id);
  }
  // The daemon dies at the 30th chat's download: what it kept in memory is gone.
  let downloads = 0;
  const dying = async (accountId, method, target, init) => {
    if (target.endsWith('/content') && ++downloads === 30) throw Error('crash');
    return stub.request(accountId, method, target, init);
  };
  const chats = store(), first = counted('b-large', stub, chats, dying, every);
  await assert.rejects(first.sync.discover(0), /crash/);
  assert.equal(first.world.indexWrites, 1, 'written once for 29 restored chats, not once for each');
  const journals = readdirSync(path.join(root, 'b-large'));
  assert.ok(journals.some(name => name.startsWith('cloud-restored-')) && !journals.some(name => name.startsWith('cloud-restore-')), 'recorded restores under their own name, which 701 never reads');
  const again = counted('b-large', stub, chats, undefined, every);
  await again.sync.discover(0);
  assert.ok(again.world.indexWrites <= 2, `${again.world.indexWrites} writes`);
  const restores = chats.calls.filter(call => call[0] === 'restore').map(call => call[1]);
  assert.deepEqual([restores.length, new Set(restores).size, chats.chats.size], [45, 45, 45], 'each chat restored once');
  assert.equal(stub.records.size, 45, 'no conflict copy');
  const saved = JSON.parse(readFileSync(again.file, 'utf8')).sessions;
  assert.ok(ids.every(id => saved[id]?.revision === 1 && typeof saved[id].backupDigest === 'string'));
  assert.deepEqual(readdirSync(path.join(root, 'b-large')).filter(name => name.startsWith('cloud-restore-')), [], 'every journal is done with');
});

test('a crash between a restore and its record is finished on the next start, without a conflict copy', async () => {
  const stub = service(), a = mac('a-between', stub);
  for (const id of ['c1', 'c2']) {
    a.chats.chats.set(id, chat(id, id, id));
    await a.sync.persist(0, id);
  }
  const chats = store(), first = counted('b-between', stub, chats), restore = chats.restore;
  chats.restore = (...args) => (restore.apply(chats, args), args[1].session.id === 'c2' && (first.world.failNextWrite = true));
  await assert.rejects(first.sync.discover(0), /crash/);
  chats.restore = restore;
  await counted('b-between', stub, chats).sync.discover(0);
  assert.deepEqual(chats.calls.filter(call => call[0] === 'restore').map(call => call[1]), ['c1', 'c2']);
  assert.equal(stub.records.size, 2);
});

test('with the service\'s cursor a discovery lists only what changed since; a chat it could not restore keeps the cursor', async () => {
  const stub = service(), a = mac('a-since', stub), b = mac('b-since', stub);
  stub.state.cursors = true;
  for (const id of ['c1', 'c2', 'c3']) {
    a.chats.chats.set(id, chat(id, `${id} one`, id));
    await a.sync.persist(0, id);
  }
  await b.sync.discover(0);
  const edit = async (id, title) => {
    a.chats.chats.get(id).session.title = title;
    await a.sync.persist(0, id);
  };
  await edit('c1', 'c1 two');
  await b.sync.discover(0);
  assert.equal(b.chats.chats.get('c1').session.title, 'c1 two');
  assert.deepEqual(stub.listings, ['', '?since=c3'], 'the second lists what changed since the first');
  b.chats.chats.get('c2').busy = true;
  await edit('c2', 'c2 two');
  await b.sync.discover(0);
  assert.equal(b.chats.chats.get('c2').session.title, 'c2 one', 'busy, so not restored');
  b.chats.chats.get('c2').busy = false;
  const restarted = mac('b-since', stub, b.chats);
  await restarted.sync.discover(0);
  assert.equal(b.chats.chats.get('c2').session.title, 'c2 two', 'listed again, as the cursor stayed');
  assert.deepEqual(stub.listings.slice(2), ['?since=c4', '?since=c4'], 'and kept across a restart');
});

test('a refused cursor, or a service that gives none, lists every chat', async () => {
  const stub = service(), a = mac('a-full-listing', stub), b = mac('b-full-listing', stub);
  stub.state.cursors = true;
  a.chats.chats.set('c1', chat('c1', 'one', 'x'));
  await a.sync.persist(0, 'c1');
  await b.sync.discover(0);
  stub.state.refuseSince = true;
  a.chats.chats.get('c1').session.title = 'two';
  await a.sync.persist(0, 'c1');
  await b.sync.discover(0);
  assert.equal(b.chats.chats.get('c1').session.title, 'two');
  assert.deepEqual(stub.listings, ['', '?since=c1', '']);
  // Rolled back to a service without cursors: one try with the old cursor, then full listings only.
  stub.state.refuseSince = false;
  stub.state.cursors = false;
  await b.sync.discover(0);
  await b.sync.discover(0);
  assert.deepEqual(stub.listings.slice(3), ['?since=c2', '', '']);
});

/** The reads gathered in their window are written. */
const readsWritten = async t => {
  t.mock.timers.tick(10_000);
  await settled();
};

test('on a service with the metadata slot a read reaches the other Mac, either way, without a transcript upload', async t => {
  t.mock.timers.enable({apis: ['setTimeout']});
  const stub = service(), a = mac('a-read-slot', stub), b = mac('b-read-slot', stub);
  stub.state.cursors = true;
  a.chats.chats.set('c1', chat('c1', 'Garden', 'Plant beans.'));
  await a.sync.persist(0, 'c1');
  await b.sync.discover(0);
  const sent = uploads(stub), slot = () => stub.calls.filter(call => call === 'PUT /sync/sessions/c1/meta').length;
  // Two reads in one window are one write.
  b.chats.chats.get('c1').session.readAt = '2026-11-13T12:30:00.000Z';
  await b.sync.persist(0, 'c1');
  b.chats.chats.get('c1').session.readAt = '2026-11-13T13:00:00.000Z';
  await b.sync.persist(0, 'c1');
  assert.equal(slot(), 0, 'gathered first');
  await readsWritten(t);
  await a.sync.discover(0);
  assert.equal(a.chats.chats.get('c1').session.readAt, '2026-11-13T13:00:00.000Z', 'read on B, read on A');
  a.chats.chats.get('c1').session.readAt = '2026-11-13T14:00:00.000Z';
  await a.sync.persist(0, 'c1');
  await readsWritten(t);
  await b.sync.discover(0);
  assert.equal(b.chats.chats.get('c1').session.readAt, '2026-11-13T14:00:00.000Z', 'and back');
  assert.deepEqual([uploads(stub), slot()], [sent, 2], 'two reads, two small writes, no backup');
  assert.equal(JSON.stringify([...stub.records.values()]).includes('2026-11-13T14'), false, 'sealed');
  // An earlier read time from the other Mac doesn't move this one back.
  b.chats.chats.get('c1').session.readAt = '2026-11-13T13:30:00.000Z';
  await b.sync.persist(0, 'c1');
  await readsWritten(t);
  assert.equal(slot(), 2);
});

test('a shorter listing pages by change position; a read that meets another Mac\'s is merged, the later winning', async t => {
  const stub = service(), a = mac('a-since-pages', stub), b = mac('b-since-pages', stub);
  // The service's pages hold 200; 20 here, so 25 changes are more than a page as 250 are there.
  Object.assign(stub.state, {cursors: true, page: 20});
  a.chats.chats.set('c0', chat('c0', 'first', 'x'));
  await a.sync.persist(0, 'c0');
  await b.sync.discover(0);
  for (let n = 1; n <= 25; n++) {
    a.chats.chats.set(`c${n}`, chat(`c${n}`, `chat ${n}`, 'y'));
    await a.sync.persist(0, `c${n}`);
  }
  await b.sync.discover(0);
  assert.deepEqual(stub.listings, ['', '?since=c1', '?since=c21']);
  stub.listings.length = 0;
  assert.equal(b.chats.chats.size, 26);

  await a.sync.discover(0);
  t.mock.timers.enable({apis: ['setTimeout']});
  a.chats.chats.get('c0').session.readAt = '2026-11-13T13:00:00.000Z';
  await a.sync.persist(0, 'c0');
  await readsWritten(t);
  // B read it later, before it heard of A's read: its write meets A's (412), reads the record back, and writes again.
  b.chats.chats.get('c0').session.readAt = '2026-11-13T14:00:00.000Z';
  await b.sync.persist(0, 'c0');
  await readsWritten(t);
  await readsWritten(t);
  assert.equal(stub.records.get('c0').metaRevision, 2);
  await a.sync.discover(0);
  assert.equal(a.chats.chats.get('c0').session.readAt, '2026-11-13T14:00:00.000Z');
});

test('on the first start with the metadata slot no read is written for chats the cloud already has; a later read is', async t => {
  const stub = service(), a = mac('a-upgrade', stub);
  stub.state.cursors = true;
  const ids = Array.from({length: 1000}, (_, n) => `u${n}`);
  for (const id of ids) {
    a.chats.chats.set(id, chat(id, id, id));
    await a.sync.persist(0, id);
  }
  // The index as a build before the slot wrote it: no read time recorded for any chat.
  const file = path.join(root, 'a-upgrade', indexFileName('u1')), saved = JSON.parse(readFileSync(file, 'utf8'));
  for (const entry of Object.values(saved.sessions)) delete entry.metaReadAt;
  writeFileSync(file, JSON.stringify(saved));
  t.mock.timers.enable({apis: ['setTimeout']});
  const upgraded = mac('a-upgrade', stub, a.chats), slot = () => stub.calls.filter(call => call.endsWith('/meta')).length;
  await upgraded.sync.discover(0);
  for (let i = 0; i < 3; i++) await readsWritten(t);
  assert.equal(slot(), 0, 'the start\'s check of every chat writes no read');
  a.chats.chats.get('u7').session.readAt = '2026-11-13T15:00:00.000Z';
  await upgraded.sync.persist(0, 'u7');
  await readsWritten(t);
  assert.equal(slot(), 1);
});

test('a read written after a backup uses the slot\'s revision, a busy chat waits for another\'s read, and an earlier generation\'s slot is written over', async t => {
  t.mock.timers.enable({apis: ['setTimeout']});
  const stub = service(), a = mac('a-slot-keep', stub), b = mac('b-slot-keep', stub);
  stub.state.cursors = true;
  a.chats.chats.set('c1', chat('c1', 'one', 'x'));
  await a.sync.persist(0, 'c1');
  await a.sync.discover(0);
  await b.sync.discover(0);
  a.chats.chats.get('c1').session.readAt = '2026-11-13T13:00:00.000Z';
  await a.sync.persist(0, 'c1');
  await readsWritten(t);
  say(a.chats.chats.get('c1'), 'more');
  await a.sync.persist(0, 'c1');
  a.chats.chats.get('c1').session.readAt = '2026-11-13T14:00:00.000Z';
  await a.sync.persist(0, 'c1');
  const gets = () => stub.calls.filter(call => call === 'GET /sync/sessions/c1').length, before = gets();
  await readsWritten(t);
  assert.deepEqual([stub.records.get('c1').metaRevision, gets() - before], [2, 0], 'kept across the backup: no 412 to read back');

  b.chats.chats.get('c1').busy = true;
  await b.sync.discover(0);
  assert.notEqual(b.chats.chats.get('c1').session.readAt, '2026-11-13T14:00:00.000Z', 'busy: not taken');
  b.chats.chats.get('c1').busy = false;
  stub.listings.length = 0;
  await b.sync.discover(0);
  assert.equal(b.chats.chats.get('c1').session.readAt, '2026-11-13T14:00:00.000Z', 'and taken once it is not');

  // A slot sealed under an earlier key generation: its revision is taken, and this Mac's read written over it.
  const old = {version: 1, alg: 'aes-256-gcm', generation: 0, nonce: 'A'.repeat(16), ciphertext: '', tag: `${'A'.repeat(22)}==`};
  stub.keep({...stub.records.get('c1'), meta: Buffer.from(JSON.stringify(old)).toString('base64'), metaRevision: 5});
  await b.sync.discover(0);
  await readsWritten(t);
  assert.equal(stub.records.get('c1').metaRevision, 6);
});

test('a stored position against a Worker that ignores it lists once in full; a failure keeps the position', async () => {
  const stub = service(), a = mac('a-old-worker', stub), b = mac('b-old-worker', stub);
  // The service's pages hold 200; 20 here, so 25 chats take more than a page as 250 do there.
  Object.assign(stub.state, {cursors: true, page: 20});
  for (let n = 0; n < 25; n++) {
    a.chats.chats.set(`c${n}`, chat(`c${n}`, `c${n}`, 'x'));
    await a.sync.persist(0, `c${n}`);
  }
  await b.sync.discover(0);
  stub.fail.add('GET /sync/sessions');
  await assert.rejects(b.sync.discover(0));
  stub.fail.delete('GET /sync/sessions');
  stub.listings.length = 0;
  await b.sync.discover(0);
  assert.deepEqual(stub.listings, ['?since=c25'], 'the position survived the failure');
  stub.state.cursors = false;
  stub.listings.length = 0;
  await b.sync.discover(0);
  assert.deepEqual([stub.listings.length, stub.listings[0], stub.listings[1], stub.listings[2].startsWith('?cursor=')], [3, '?since=c25', '', true], 'one page of the old answer, then the full listing');
});

test('at the bound on records no deletion is room; a full listing under it is', async t => {
  const stub = service(), chats = store(), limits = [];
  const sync = createChatSync({
    store: chats, owner: () => ({identity: 'owner-u1-g1', userId: 'u1', generation: 1}), key: async () => Buffer.alloc(32, 5), request: stub.request,
    syncDir: () => path.join(root, 'a-rows'), log: () => {}, write: work => work(),
    progress: {chatRecords() {}, chatCounts() {}, chatChanges() {}, chatLimit: (_accountId, _index, refused) => limits.push(refused)},
  });
  stub.state.cursors = true;
  chats.chats.set('old', chat('old', 'Old', 'x'));
  await sync.persist(0, 'old');
  await sync.discover(0);
  stub.state.full = 'rows';
  chats.chats.set('c1', chat('c1', 'One', 'y'));
  await sync.persist(0, 'c1');
  assert.equal(limits.at(-1), 1);
  t.mock.timers.enable({apis: ['setTimeout']});
  chats.chats.delete('old');
  sync.queueDelete(0, 'old');
  await settled();
  t.mock.timers.tick(5000);
  await settled();
  assert.deepEqual([stub.records.has('c1'), limits.at(-1)], [false, 1], 'a deletion frees no record');
  // Only a full listing counts every record (a shorter one can't): here, a Worker that no longer gives positions.
  stub.state.full = null;
  stub.state.cursors = false;
  await sync.discover(0);
  await settled();
  t.mock.timers.tick(5000);
  await settled();
  assert.deepEqual([stub.records.get('c1')?.revision, limits.at(-1)], [1, null], 'under the bound: taken');
});

test('a backup queued while a restore is under way waits for it, and the restore stands', async () => {
  const stub = service(), a = mac('a-under-way', stub), chats = store(), b = mac('b-under-way', stub, chats);
  a.chats.chats.set('c1', chat('c1', 'one', 'x'));
  await a.sync.persist(0, 'c1');
  await b.sync.discover(0);
  a.chats.chats.get('c1').session.title = 'two';
  await a.sync.persist(0, 'c1');
  const read = chats.snapshot;
  let queued;
  chats.snapshot = async (accountId, id) => {
    // The capture after the restore: a backup of the same chat is asked for meanwhile.
    if (chats.calls.filter(call => call[0] === 'restore').length === 2 && !queued) queued = b.sync.persist(0, 'c1');
    return read(accountId, id);
  };
  await b.sync.discover(0);
  await queued;
  assert.equal(chats.chats.get('c1').session.title, 'two');
  assert.equal(stub.records.get('c1').revision, 2, 'nothing older published over it');
});

test('prefetch overlaps delayed ciphertext GETs up to 6 concurrent while keeping sequential commit order, byCloud parent mapping, and isolated key zeroing', async () => {
  const stub = service(), a = mac('a-prefetch-40', stub);
  const ids = Array.from({length: 40}, (_, i) => `c${String(i).padStart(2, '0')}`);
  for (const [i, id] of ids.entries()) {
    const item = chat(id, `Chat ${id}`, `Body for ${id}`);
    if (i === 12) item.session.parentId = 'c05';
    a.chats.chats.set(id, item);
    await a.sync.persist(0, id);
  }
  // Pre-seed Mac B with a different cloud record holding local id 'c05' so 'c05' must restore beside it,
  // and 'c12' must map its parentId through byCloud to that '-restored-' local id.
  const bChats = store(), bDir = path.join(root, 'b-prefetch-40');
  mkdirSync(bDir, {recursive: true});
  writeFileSync(path.join(bDir, indexFileName('u1')), JSON.stringify({
    version: 1, userId: 'u1', generation: 1,
    sessions: {c05: {cloudId: 'c05-elsewhere', revision: 1}},
  }));
  bChats.chats.set('c05', chat('c05', 'Local c05', 'local'));

  let inFlight = 0, peak = 0, reads = 0;
  const issuedKeys = [];
  const delayed = async (accountId, method, target, init) => {
    const isContent = method === 'GET' && /^\/attachments\/[^/]+\/content$/.test(new URL(target, 'https://api.getaux.co').pathname);
    if (isContent) {
      reads++;
      inFlight++;
      if (inFlight > peak) peak = inFlight;
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    try {
      return await stub.request(accountId, method, target, init);
    } finally {
      if (isContent) inFlight--;
    }
  };
  const b = createChatSync({
    store: bChats,
    owner: () => ({identity: 'owner-u1-g1', userId: 'u1', generation: 1}),
    key: async () => {
      // Previous key must already be zeroed before another open() acquires a key.
      assert.ok(issuedKeys.every(buf => buf.every(byte => byte === 0)), 'keys never overlap concurrently');
      const fresh = Buffer.alloc(32, 5);
      issuedKeys.push(fresh);
      return fresh;
    },
    request: delayed, syncDir: () => bDir, log: () => {}, write: work => work(),
  });
  await b.discover(0);

  assert.equal(reads, 40);
  assert.equal(peak, 6, 'bounded to 6 concurrent GETs');
  assert.ok(issuedKeys.length === 40 && issuedKeys.every(buf => buf.every(byte => byte === 0)), 'every key zeroed in finally');
  const restoredIds = bChats.calls.filter(call => call[0] === 'restore').map(call => call[1]);
  const c05Local = restoredIds[5];
  assert.ok(c05Local.startsWith('c05-restored-'));
  const expectedOrder = ids.map(id => id === 'c05' ? c05Local : id);
  assert.deepEqual(restoredIds, expectedOrder, 'commits stay strictly in records order');
  for (const [i, id] of ids.entries()) {
    const localId = i === 5 ? c05Local : id;
    assert.equal(bChats.chats.get(localId)?.rows[0]?.msg?.content, `Body for ${id}`);
  }
  assert.equal(bChats.chats.get('c12')?.session.parentId, c05Local, 'byCloud maps child parentId to restored parent');
});

test('prefetch byte budget enforces 16 MiB cap while still fetching oversized envelopes', async () => {
  const stub = service(), a = mac('a-prefetch-budget', stub);
  // Three ~10.7 MiB sealed envelopes (8 MiB raw -> ~10.7 MiB base64 JSON) + one ~18.7 MiB envelope (> 16 MiB).
  const sizes = [8 * 1024 * 1024, 8 * 1024 * 1024, 8 * 1024 * 1024, 14 * 1024 * 1024];
  for (const [i, len] of sizes.entries()) {
    const id = `big${i}`;
    a.chats.chats.set(id, chat(id, `Big ${i}`, 'x'.repeat(len) + `-${i}`));
    await a.sync.persist(0, id);
  }
  assert.ok(stub.records.get('big0').size > 10 * 1024 * 1024);
  assert.ok(stub.records.get('big3').size > 16 * 1024 * 1024);

  let inFlight = 0, peak = 0, reads = 0;
  const bChats = store();
  const b = createChatSync({
    store: bChats, owner: () => ({identity: 'owner-u1-g1', userId: 'u1', generation: 1}), key: async () => Buffer.alloc(32, 5),
    request: async (accountId, method, target, init) => {
      const isContent = method === 'GET' && /^\/attachments\/[^/]+\/content$/.test(new URL(target, 'https://api.getaux.co').pathname);
      if (isContent) {
        reads++;
        inFlight++;
        if (inFlight > peak) peak = inFlight;
        await new Promise(resolve => setTimeout(resolve, 15));
      }
      try { return await stub.request(accountId, method, target, init); }
      finally { if (isContent) inFlight--; }
    },
    syncDir: () => path.join(root, 'b-prefetch-budget'), log: () => {}, write: work => work(),
  });
  await b.discover(0);
  assert.equal(reads, 4);
  assert.equal(peak, 1, '16 MiB byte cap prevents overlapping two 10+ MiB envelopes while still fetching >16 MiB item');
  for (let i = 0; i < 4; i++) assert.ok(bChats.chats.get(`big${i}`)?.rows[0]?.msg?.content.endsWith(`-${i}`));
});

test('prefetch aborts cleanly on sign-out, transport error, and drops skipped conflicts while keeping RecordRefused isolated', async () => {
  const stub = service(), a = mac('a-prefetch-abort', stub);
  for (let i = 0; i < 20; i++) {
    const id = `s${String(i).padStart(2, '0')}`;
    a.chats.chats.set(id, chat(id, id, `msg-${id}`));
    await a.sync.persist(0, id);
  }

  // 1) Sign-out mid-prefetch aborts in-flight GETs, stops launching new ones, and never commits post-sign-out chats.
  let signedIn = true, abortedSignals = 0, contentGets = 0;
  const bChats = store();
  const baseRestore = bChats.restore.bind(bChats);
  bChats.restore = (accountId, snapshot, opts) => {
    baseRestore(accountId, snapshot, opts);
    if (bChats.chats.size === 2) signedIn = false;
  };
  const b = createChatSync({
    store: bChats,
    owner: () => signedIn ? {identity: 'owner-u1-g1', userId: 'u1', generation: 1} : null,
    key: async () => Buffer.alloc(32, 5),
    request: async (accountId, method, target, init) => {
      const isContent = method === 'GET' && /^\/attachments\/[^/]+\/content$/.test(new URL(target, 'https://api.getaux.co').pathname);
      if (isContent) {
        contentGets++;
        if (init?.signal?.aborted) { abortedSignals++; throw init.signal.reason ?? new Error('aborted'); }
        await new Promise((resolve, reject) => {
          const timer = setTimeout(resolve, 25);
          init?.signal?.addEventListener('abort', () => {
            clearTimeout(timer);
            abortedSignals++;
            reject(init.signal.reason ?? new Error('aborted'));
          }, {once: true});
        });
      }
      return stub.request(accountId, method, target, init);
    },
    syncDir: () => path.join(root, 'b-prefetch-signout'), log: () => {}, write: work => work(),
  });
  await b.discover(0);
  assert.ok(abortedSignals > 0, 'in-flight prefetches aborted on sign-out');
  assert.ok(contentGets < 20, `stopped launching prefetches after sign-out (${contentGets}/20)`);
  assert.equal(bChats.chats.size, 2, 'nothing restored after sign-out');
  signedIn = true;
  bChats.restore = baseRestore;
  await b.discover(0);
  assert.equal(bChats.chats.size, 20, 're-sign-in finishes remaining chats cleanly');

  // 2) Transport 503 aborts remaining prefetches without unhandled rejections.
  const stubErr = service(), aErr = mac('a-prefetch-503', stubErr);
  for (let i = 0; i < 12; i++) {
    const id = `e${String(i).padStart(2, '0')}`;
    aErr.chats.chats.set(id, chat(id, id, id));
    await aErr.sync.persist(0, id);
  }
  const failBlob = stubErr.records.get('e02').blobId;
  let errAborts = 0;
  const bErr = createChatSync({
    store: store(), owner: () => ({identity: 'owner-u1-g1', userId: 'u1', generation: 1}), key: async () => Buffer.alloc(32, 5),
    request: async (accountId, method, target, init) => {
      const pathname = new URL(target, 'https://api.getaux.co').pathname;
      if (method === 'GET' && pathname === `/attachments/${failBlob}/content`) return Response.json({error: {code: 'UNAVAILABLE'}}, {status: 503});
      if (method === 'GET' && /^\/attachments\/[^/]+\/content$/.test(pathname)) {
        await new Promise((resolve, reject) => {
          const timer = setTimeout(resolve, 25);
          init?.signal?.addEventListener('abort', () => {
            clearTimeout(timer);
            errAborts++;
            reject(init.signal.reason ?? new Error('aborted'));
          }, {once: true});
        });
      }
      return stubErr.request(accountId, method, target, init);
    },
    syncDir: () => path.join(root, 'b-prefetch-503'), log: () => {}, write: work => work(),
  });
  await assert.rejects(bErr.discover(0), /Failed to recover encrypted session/);
  assert.ok(errAborts > 0, 'transport error aborts remaining prefetches');

  const stubMix = service(), aMix = mac('a-prefetch-mix', stubMix), bMix = mac('b-prefetch-mix', stubMix);
  for (const id of ['m0', 'm1']) {
    aMix.chats.chats.set(id, chat(id, `${id}-v1`, `${id}-v1`));
    await aMix.sync.persist(0, id);
  }
  await bMix.sync.discover(0);
  // Mac A updates m0, m1 and adds m2..m7; Mac B locally edits m1 (conflict) and m3's blob is corrupted (RecordRefused).
  for (const id of ['m0', 'm1']) {
    aMix.chats.chats.get(id).session.title = `${id}-remote`;
    aMix.chats.chats.get(id).session.updatedAt = '2026-11-13T12:00:05.000Z';
    await aMix.sync.persist(0, id);
  }
  for (let i = 2; i < 8; i++) {
    aMix.chats.chats.set(`m${i}`, chat(`m${i}`, `m${i}-new`, `m${i}-new`));
    await aMix.sync.persist(0, `m${i}`);
  }
  bMix.chats.chats.get('m1').session.title = 'm1-local';
  bMix.chats.chats.get('m1').session.updatedAt = '2026-11-13T12:00:06.000Z';
  stubMix.blobs.get(stubMix.records.get('m3').blobId).bytes = Buffer.from('corrupt');
  await bMix.sync.discover(0);
  assert.equal(bMix.chats.chats.get('m0').session.title, 'm0-remote');
  assert.equal(bMix.chats.chats.get('m1').session.title, 'm1-local', 'local conflict preserved and published as copy');
  assert.ok([...stubMix.records.keys()].some(id => id.startsWith('m1-conflict-')));
  assert.equal(bMix.chats.chats.has('m3'), false, 'corrupt record set aside');
  for (const i of [2, 4, 5, 6, 7]) assert.equal(bMix.chats.chats.get(`m${i}`)?.session.title, `m${i}-new`);
});

test('multipart v2 parts prefetch up to 4 concurrent in strict order, cancel on error, and withPictures fetches up to 4 concurrent', async () => {
  const stub = service(), key = Buffer.alloc(32, 5);
  const sha = bytes => createHash('sha256').update(bytes).digest('hex');
  const id = 'mp1', base = chat(id, 'Multipart', 'intro');
  const partEntries = [], partIds = [], expectedRows = [];
  for (let i = 0; i < 6; i++) {
    const row = {id: String(i), msg: {role: 'assistant', timestamp: i + 1, content: `part-${i}-` + 'p'.repeat(200_000)}};
    expectedRows.push(row);
    const plain = Buffer.from('R' + JSON.stringify(row) + '\n');
    const sealed = sealAttachment(key, {userId: 'u1', generation: 1, family: id, kind: 'snapshot', ident: `aux.session.v2.part:${i}`}, {}, plain);
    const partId = randomUUID();
    stub.blobs.set(partId, {intent: {name: `part-${sha(sealed)}`, contentType: 'application/vnd.aux.sealed'}, bytes: sealed});
    partIds.push(partId);
    partEntries.push({id: partId, size: sealed.length, sha256: sha(sealed), digest: sha(plain)});
  }
  const manifest = {version: 2, snapshot: {version: 1, session: base.session}, parts: partEntries};
  const nonce = randomBytes(12), cipher = createCipheriv('aes-256-gcm', key, nonce);
  cipher.setAAD(Buffer.from(JSON.stringify(['aux.session.v2.manifest', 'u1', id, 1])));
  const ct = Buffer.concat([cipher.update(JSON.stringify(manifest)), cipher.final()]);
  const manifestBytes = Buffer.from(JSON.stringify({version: 1, alg: 'aes-256-gcm', generation: 1, nonce: nonce.toString('base64'), ciphertext: ct.toString('base64'), tag: cipher.getAuthTag().toString('base64')}));
  const manifestId = randomUUID();
  stub.blobs.set(manifestId, {intent: {name: 'encrypted-session.json', contentType: 'application/json'}, bytes: manifestBytes});
  stub.keep({id, revision: 1, generation: 1, blobId: manifestId, sha256: sha(manifestBytes), size: manifestBytes.length, updatedAt: base.session.updatedAt, deletedAt: null, parts: partIds});

  const partSet = new Set(partIds);
  let inFlight = 0, peakParts = 0;
  const bChats = store();
  const b = createChatSync({
    store: bChats, owner: () => ({identity: 'owner-u1-g1', userId: 'u1', generation: 1}), key: async () => Buffer.alloc(32, 5),
    request: async (accountId, method, target, init) => {
      const m = new URL(target, 'https://api.getaux.co').pathname.match(/^\/attachments\/([^/]+)\/content$/);
      const isPart = method === 'GET' && m && partSet.has(m[1]);
      if (isPart) {
        inFlight++;
        if (inFlight > peakParts) peakParts = inFlight;
        await new Promise(resolve => setTimeout(resolve, 20));
      }
      try { return await stub.request(accountId, method, target, init); }
      finally { if (isPart) inFlight--; }
    },
    syncDir: () => path.join(root, 'b-mp-ok'), log: () => {}, write: work => work(),
  });
  await b.discover(0);
  assert.equal(peakParts, 4, 'multipart parts prefetch up to 4 concurrent');
  assert.deepEqual(bChats.chats.get(id)?.rows.map(r => r.msg.content.slice(0, 7)), ['part-0-', 'part-1-', 'part-2-', 'part-3-', 'part-4-', 'part-5-']);

  stub.blobs.get(partIds[0]).bytes[50] ^= 1;
  let partAborts = 0;
  const bBadChats = store();
  const bBad = createChatSync({
    store: bBadChats, owner: () => ({identity: 'owner-u1-g1', userId: 'u1', generation: 1}), key: async () => Buffer.alloc(32, 5),
    request: async (accountId, method, target, init) => {
      const m = new URL(target, 'https://api.getaux.co').pathname.match(/^\/attachments\/([^/]+)\/content$/);
      if (method === 'GET' && m && partSet.has(m[1]) && m[1] !== partIds[0]) {
        await new Promise((resolve, reject) => {
          const timer = setTimeout(resolve, 30);
          init?.signal?.addEventListener('abort', () => {
            clearTimeout(timer);
            partAborts++;
            reject(init.signal.reason ?? new Error('aborted'));
          }, {once: true});
        });
      }
      return stub.request(accountId, method, target, init);
    },
    syncDir: () => path.join(root, 'b-mp-bad'), log: () => {}, write: work => work(),
  });
  await bBad.discover(0);
  assert.equal(bBadChats.chats.has(id), false, 'damaged multipart chat is not committed');
  assert.ok(partAborts > 0, 'remaining multipart prefetches cancelled on error');

  // withPictures fetches up to 4 pictures concurrently and restores in exact order.
  const picStub = service(), aPic = mac('a-pics-8', picStub);
  const pics = Array.from({length: 8}, (_, i) => ({type: 'image', data: Buffer.alloc(2048, i + 10).toString('base64'), mimeType: 'image/jpeg'}));
  const picChat = chat('pchat', 'Pictures', 'look');
  for (const [i, pic] of pics.entries()) {
    addRow(picChat, {role: 'toolResult', toolCallId: `t${i}`, content: [{type: 'text', text: `Pic ${i}`}, pic], timestamp: i + 2});
  }
  aPic.chats.chats.set('pchat', picChat);
  await aPic.sync.persist(0, 'pchat');
  const sessionBlob = picStub.records.get('pchat').blobId;
  let picFlight = 0, peakPics = 0;
  const bPicChats = store();
  const bPic = createChatSync({
    store: bPicChats, owner: () => ({identity: 'owner-u1-g1', userId: 'u1', generation: 1}), key: async () => Buffer.alloc(32, 5),
    request: async (accountId, method, target, init) => {
      const m = new URL(target, 'https://api.getaux.co').pathname.match(/^\/attachments\/([^/]+)\/content$/);
      const isPic = method === 'GET' && m && m[1] !== sessionBlob;
      if (isPic) {
        picFlight++;
        if (picFlight > peakPics) peakPics = picFlight;
        await new Promise(resolve => setTimeout(resolve, 20));
      }
      try { return await picStub.request(accountId, method, target, init); }
      finally { if (isPic) picFlight--; }
    },
    syncDir: () => path.join(root, 'b-pics-8'), log: () => {}, write: work => work(),
  });
  await bPic.discover(0);
  assert.equal(peakPics, 4, 'withPictures fetches up to 4 remote pictures concurrently');
  const restoredPics = bPicChats.chats.get('pchat').rows.slice(1).map(row => row.msg.content[1]);
  assert.deepEqual(restoredPics, pics, 'all 8 pictures restored in exact order');
});

test('snapshotMeta post-restore digest matches full snapshot read, skips post-write re-read, and drops previousRows in done journal', async () => {
  const stub = service(), a = mac('a-meta-fast', stub), bPlain = mac('b-meta-plain', stub);
  const fastDir = path.join(root, 'b-meta-fast');
  const bFastChats = store();
  bFastChats.snapshotMeta = (_accountId, id) => {
    const held = bFastChats.chats.get(id);
    return held && !held.incognito ? structuredClone({session: held.session, turns: []}) : null;
  };
  const bFast = createChatSync({
    store: bFastChats, owner: () => ({identity: 'owner-u1-g1', userId: 'u1', generation: 1}), key: async () => Buffer.alloc(32, 5),
    request: stub.request, syncDir: () => fastDir, log: () => {}, write: work => work(), indexSaveEvery: 100,
  });

  // Initial chat with unicode, surrogate, inline tool picture, and held project.
  const pic = {type: 'image', data: Buffer.alloc(1024, 9).toString('base64'), mimeType: 'image/png'};
  const c = chat('m1', 'Grüße 🦉', 'initial \ud800 text');
  c.session.projectId = 'missing-proj';
  addRow(c, {role: 'toolResult', toolCallId: 't1', content: [{type: 'text', text: 'shot'}, pic], timestamp: 2});
  a.chats.chats.set('m1', c);
  await a.sync.persist(0, 'm1');

  await bPlain.sync.discover(0);
  bFastChats.calls.length = 0;
  await bFast.discover(0);

  // Fresh restore with snapshotMeta must NOT call snapshot() after restore().
  const restoreIdx = bFastChats.calls.findIndex(call => call[0] === 'restore');
  assert.ok(restoreIdx >= 0);
  assert.equal(bFastChats.calls.slice(restoreIdx + 1).some(call => call[0] === 'snapshot'), false, 'no post-restore transcript re-read');

  // Compare index entries bit-for-bit against the plain full-read path.
  const plainIndex1 = JSON.parse(readFileSync(path.join(root, 'b-meta-plain', indexFileName('u1')), 'utf8'));
  const fastIndex1 = JSON.parse(readFileSync(path.join(fastDir, indexFileName('u1')), 'utf8'));
  assert.deepEqual(fastIndex1.sessions.m1, plainIndex1.sessions.m1, 'fresh restore entry matches bit-for-bit');

  // Now update the chat on Mac A and overwrite on both Mac B instances, inspecting the done journal before index save.
  addRow(c, {role: 'assistant', content: 'follow-up 日本語', timestamp: 3});
  c.session.updatedAt = '2026-11-13T12:05:00.000Z';
  await a.sync.persist(0, 'm1');

  const origWrite = bFastChats.restore.bind(bFastChats);
  let journalDuringRestore = null;
  bFastChats.restore = (accountId, snapshot, options) => {
    const names = readdirSync(fastDir).filter(name => name.startsWith('cloud-restore-'));
    if (names.length) journalDuringRestore = JSON.parse(readFileSync(path.join(fastDir, names[0]), 'utf8'));
    return origWrite(accountId, snapshot, options);
  };
  await bPlain.sync.discover(0);
  bFastChats.calls.length = 0;
  await bFast.discover(0);

  assert.equal(journalDuringRestore?.previousRows?.length, 2, 'mid-restore journal keeps full previousRows on disk');
  const overwriteIdx = bFastChats.calls.findIndex(call => call[0] === 'restore');
  assert.equal(bFastChats.calls.slice(overwriteIdx + 1).some(call => call[0] === 'snapshot'), false, 'no post-overwrite transcript re-read');

  const plainIndex2 = JSON.parse(readFileSync(path.join(root, 'b-meta-plain', indexFileName('u1')), 'utf8'));
  const fastIndex2 = JSON.parse(readFileSync(path.join(fastDir, indexFileName('u1')), 'utf8'));
  assert.deepEqual(fastIndex2.sessions.m1, plainIndex2.sessions.m1, 'overwrite restore entry matches bit-for-bit');

  // Verify a recorded cloud-restored-* journal written before index save holds empty previousRows.
  const bFast2Dir = path.join(root, 'b-meta-fast2');
  const bFast2Chats = store();
  bFast2Chats.snapshotMeta = bFastChats.snapshotMeta;
  let capturedDone = null;
  const bFast2 = createChatSync({
    store: bFast2Chats, owner: () => ({identity: 'owner-u1-g1', userId: 'u1', generation: 1}), key: async () => Buffer.alloc(32, 5),
    request: stub.request, syncDir: () => bFast2Dir, log: () => {},
    write: work => {
      const result = work();
      for (const name of readdirSync(bFast2Dir).filter(file => file.startsWith('cloud-restored-'))) {
        capturedDone = JSON.parse(readFileSync(path.join(bFast2Dir, name), 'utf8'));
      }
      return result;
    },
  });
  await bFast2.discover(0);
  assert.ok(capturedDone?.done === true && Array.isArray(capturedDone.previousRows) && capturedDone.previousRows.length === 0, 'done journal drops previousRows');
});
