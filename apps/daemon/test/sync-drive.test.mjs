import assert from 'node:assert/strict';
import {createCipheriv, createHash, randomBytes} from 'node:crypto';
import {test} from 'node:test';

const {createDrive, tokenGeneration, sha256Hex} = await import(new URL('../src/sync/drive.ts', import.meta.url).href);
const {OPAQUE_PATH, sealDrivePath, sealDriveHash} = await import(new URL('../src/sync/sync-crypto.ts', import.meta.url).href);

/** The service's Drive rows by their name there. `format` 3 is the opaque-only service (a plain PUT refused), 2 the one
 * before it. `fail` makes the named call throw once (an interrupted run). */
function service({format = 3} = {}) {
  const rows = new Map(), calls = [];
  let revision = 0;
  const stub = {rows, calls, format, fail: undefined};
  const etag = () => `"${revision}"`;
  stub.request = async (_accountId, method, target, {headers = {}, body} = {}) => {
    const url = new URL(target, 'https://api.invalid'), name = url.searchParams.get('path');
    calls.push([method, url.pathname, name]);
    if (stub.fail && stub.fail(method, name)) {
      stub.fail = undefined;
      throw Error('interrupted');
    }
    if (['X-Aux-If-Match', 'X-Aux-If-None-Match'].some(header => header in headers) && !['PUT', 'DELETE'].includes(method)) return Response.json({error: 'Ambiguous conditional request.'}, {status: 400});
    if (url.pathname === '/drive/head') {
      if (!revision) return new Response('{}', {status: 404});
      if (headers['If-None-Match'] === etag()) return new Response(null, {status: 304});
      return Response.json({formatVersion: stub.format, files: [...rows.values()].map(({entry}) => entry)}, {headers: {etag: etag()}});
    }
    const held = rows.get(name);
    if (method === 'GET') return held ? new Response(held.object) : new Response('{}', {status: 404});
    if (method === 'PUT') {
      if (stub.format === 3 && !OPAQUE_PATH.test(name)) return Response.json({error: {code: 'ENCRYPTED_SYNC_REQUIRED'}}, {status: 403});
      const match = headers['X-Aux-If-Match'], first = headers['X-Aux-If-None-Match'] === '*';
      if ((first && held) || (match && `"${held?.entry.sha256}"` !== match)) return new Response('{}', {status: 412});
      const {entry, object} = JSON.parse(body);
      assert.equal(entry.path, name, 'the body names the row it is sent to');
      rows.set(name, {entry, object: Buffer.from(object, 'base64')});
      revision++;
      return Response.json({sha256: entry.sha256});
    }
    if (method === 'DELETE') {
      if (`"${held?.entry.sha256}"` !== headers['X-Aux-If-Match']) return new Response('{}', {status: 412});
      rows.delete(name);
      revision++;
      return Response.json({deleted: true});
    }
  };
  stub.plant = (path, text, {userId = 'u1', generation = 2} = {}) => {
    const plain = Buffer.from(text), nonce = randomBytes(12), cipher = createCipheriv('aes-256-gcm', KEY, nonce).setAAD(Buffer.from(JSON.stringify(['aux.agent-file.v1', userId, path, generation])));
    const ciphertext = Buffer.concat([cipher.update(plain), cipher.final()]);
    const object = Buffer.from(JSON.stringify({version: 1, alg: 'aes-256-gcm', nonce: nonce.toString('base64'), ciphertext: ciphertext.toString('base64'), tag: cipher.getAuthTag().toString('base64')}));
    rows.set(path, {entry: {path, sha256: sha256Hex(plain), size: plain.length, objectSha256: sha256Hex(object), objectSize: object.length, encryption: 'aes-256-gcm', generation}, object});
    revision++;
  };
  return stub;
}

const KEY = Buffer.alloc(32, 7), CONTEXT = {userId: 'u1', generation: 2};
const text = value => new TextEncoder().encode(value);
const decode = bytes => new TextDecoder().decode(bytes);
function drive({identity = () => ({userId: 'u1', generation: 2}), key = async () => Buffer.from(KEY), stub = service()} = {}) {
  return {stub, drive: createDrive({request: stub.request, identity, key})};
}

test('a file is sealed under an opaque name and hash token, listed by its real path and plaintext hash, and opened again', async () => {
  const {stub, drive: d} = drive();
  assert.equal(await d.head(0), null, 'no Drive yet');
  assert.equal(await d.upload(0, 'memory/MEMORY.md', text('# Memory\n')), true);
  assert.equal(await d.upload(0, 'memory/MEMORY.md', text('# Memory\n')), false, 'a new file over an existing one is a 412');
  const [name] = stub.rows.keys(), row = stub.rows.get(name);
  assert.equal(name, sealDrivePath(KEY, CONTEXT, 'memory/MEMORY.md'));
  assert.equal(row.entry.sha256, sealDriveHash(KEY, sha256Hex(text('# Memory\n'))));
  assert.ok(![name, JSON.stringify(row.entry), row.object.toString()].some(value => value.includes('Memory') || value.includes(sha256Hex(text('# Memory\n')))), 'no name, plaintext or plaintext hash reaches the service');
  const head = await d.head(0);
  assert.deepEqual(head.files.map(entry => [entry.path, entry.sha256, entry.generation]), [['memory/MEMORY.md', sha256Hex(text('# Memory\n')), 2]]);
  assert.equal(await d.head(0, head.etag), 'not-modified');
  assert.equal(decode(await d.download(0, 'memory/MEMORY.md')), '# Memory\n');
  assert.equal(await d.upload(0, 'memory/MEMORY.md', text('# Memory, again\n'), 'f'.repeat(64)), false, 'a stale hash is a 412');
  assert.equal(await d.upload(0, 'memory/MEMORY.md', text('# Memory, again\n'), sha256Hex(text('# Memory\n'))), true);
  assert.equal(await d.remove(0, 'memory/MEMORY.md', sha256Hex(text('# Memory\n'))), false);
  assert.equal(await d.remove(0, 'memory/MEMORY.md', sha256Hex(text('# Memory, again\n'))), true);
  assert.equal(stub.rows.size, 0);
});

test('a head of another generation, a tampered object, a bad path and a changed account are refused', async () => {
  let identity = {userId: 'u1', generation: 2};
  const {stub, drive: d} = drive({identity: () => identity});
  await d.upload(0, 'AGENTS.md', text('rules'));
  await d.head(0);
  const held = stub.rows.get(sealDrivePath(KEY, CONTEXT, 'AGENTS.md'));
  held.object = Buffer.from(held.object.toString().replace(/"tag":"[^"]+"/, '"tag":"AAAAAAAAAAAAAAAAAAAAAA=="'));
  await assert.rejects(d.download(0, 'AGENTS.md'), /integrity check failed/);
  held.entry = {...held.entry, generation: 1};
  await assert.rejects(d.head(0), /Invalid encrypted Drive metadata/);
  await assert.rejects(d.upload(0, '../outside', new Uint8Array(1)), /Invalid encrypted sync path/);
  identity = {userId: 'u2', generation: 2};
  await assert.rejects(d.download(0, 'AGENTS.md'), /Refresh the Drive head/, 'another user\'s cache is not reused');
});

test('an opaque name this key does not open fails the head, so nothing reads it as a deletion; a format the Mac does not know is refused', async () => {
  const {stub, drive: d} = drive();
  await d.upload(0, 'AGENTS.md', text('rules'));
  const other = sealDrivePath(randomBytes(32), CONTEXT, 'SOUL.md');
  stub.rows.set(other, {entry: {...stub.rows.get(sealDrivePath(KEY, CONTEXT, 'AGENTS.md')).entry, path: other}, object: Buffer.alloc(0)});
  await assert.rejects(d.head(0), /Invalid encrypted Drive metadata/);
  stub.rows.delete(other);
  assert.deepEqual((await d.head(0)).files.map(entry => entry.path), ['AGENTS.md']);
  stub.format = 4;
  await assert.rejects(d.head(0), /Unsupported agent sync format/);
});

test('no sync key on this Mac: nothing is sealed or opened, and a head of plain rows alone still reads', async () => {
  const {stub, drive: d} = drive({key: async () => { throw Error('Recover the account sync key before syncing files.'); }});
  await assert.rejects(d.upload(0, 'AGENTS.md', new Uint8Array(1)), /Recover the account sync key/);
  stub.plant('AGENTS.md', 'rules');
  assert.deepEqual((await d.head(0)).files.map(entry => entry.path), ['AGENTS.md']);
  stub.rows.set(sealDrivePath(KEY, CONTEXT, 'SOUL.md'), {entry: {...stub.rows.get('AGENTS.md').entry, path: sealDrivePath(KEY, CONTEXT, 'SOUL.md')}, object: Buffer.alloc(0)});
  await assert.rejects(d.head(0), /Recover the account sync key/, 'an opaque row needs the key');
});

test('legacy plain rows are read as they are; a rewrite goes opaque and its plain row is removed on the opaque-only service', async () => {
  const {stub, drive: d} = drive();
  stub.plant('memory/USER.md', '# me\n');
  stub.plant('AGENTS.md', 'rules');
  const head = await d.head(0);
  assert.deepEqual(head.files.map(entry => [entry.path, entry.sha256]), [['AGENTS.md', sha256Hex(text('rules'))], ['memory/USER.md', sha256Hex(text('# me\n'))]]);
  assert.equal(decode(await d.download(0, 'memory/USER.md')), '# me\n');
  assert.equal(await d.upload(0, 'memory/USER.md', text('# me, now\n'), 'f'.repeat(64)), false, 'the legacy row\'s hash is still the precondition');
  assert.equal(await d.upload(0, 'memory/USER.md', text('# me, now\n'), sha256Hex(text('# me\n'))), true);
  assert.deepEqual([...stub.rows.keys()].sort(), ['AGENTS.md', sealDrivePath(KEY, CONTEXT, 'memory/USER.md')].sort(), 'the plain row is gone');
  assert.equal(await d.remove(0, 'AGENTS.md', sha256Hex(text('rules'))), true, 'a legacy row is removed by its plaintext hash');
  assert.deepEqual([...stub.rows.keys()], [sealDrivePath(KEY, CONTEXT, 'memory/USER.md')]);
});

test('on the service before opaque-only (format 2) a rewritten plain row stays as a shadow: the opaque row is the file, and a delete removes both, shadow first', async () => {
  const stub = service({format: 2}), {drive: d} = drive({stub});
  stub.plant('memory/USER.md', '# me\n');
  await d.head(0);
  assert.equal(await d.upload(0, 'memory/USER.md', text('# me, now\n'), sha256Hex(text('# me\n'))), true);
  assert.equal(stub.rows.size, 2, 'the plain row is kept while a 717 Mac may still read it');
  const head = await d.head(0);
  assert.deepEqual(head.files.map(entry => [entry.path, entry.sha256]), [['memory/USER.md', sha256Hex(text('# me, now\n'))]], 'the opaque row wins');
  assert.equal(decode(await d.download(0, 'memory/USER.md')), '# me, now\n');
  assert.equal(await d.migrate(0), 0, 'no migration before the opaque-only service');
  assert.equal(stub.rows.size, 2);
  stub.calls.length = 0;
  assert.equal(await d.remove(0, 'memory/USER.md', sha256Hex(text('# me, now\n'))), true);
  assert.deepEqual(stub.calls.map(([method, , name]) => [method, name]), [['DELETE', 'memory/USER.md'], ['DELETE', sealDrivePath(KEY, CONTEXT, 'memory/USER.md')]]);
  assert.equal(stub.rows.size, 0);
});

test('migration moves plain rows to opaque names in bounded batches, never removing one before its copy is confirmed', async () => {
  const {stub, drive: d} = drive();
  for (const index of [1, 2, 3]) stub.plant(`memory/note-${index}.md`, `note ${index}\n`);
  await d.head(0);
  assert.equal(await d.migrate(0, 2), 1, 'one left for the next pass');
  await d.head(0);
  assert.equal(await d.migrate(0, 2), 0);
  assert.deepEqual([...stub.rows.keys()].sort(), [1, 2, 3].map(index => sealDrivePath(KEY, CONTEXT, `memory/note-${index}.md`)).sort());
  const head = await d.head(0);
  for (const index of [1, 2, 3]) assert.equal(decode(await d.download(0, `memory/note-${index}.md`)), `note ${index}\n`);
  assert.deepEqual(head.files.map(entry => entry.sha256), [1, 2, 3].map(index => sha256Hex(text(`note ${index}\n`))), 'callers see the same hashes as before');
});

test('an interrupted migration leaves the plain row until the opaque one is there; the next pass finishes with nothing lost', async () => {
  const {stub, drive: d} = drive();
  stub.plant('AGENTS.md', 'rules');
  await d.head(0);
  stub.fail = (method, name) => method === 'DELETE' && name === 'AGENTS.md';
  await assert.rejects(d.migrate(0), /interrupted/);
  assert.equal(stub.rows.size, 2, 'the opaque copy is written, the plain row still there');
  assert.deepEqual((await d.head(0)).files.map(entry => entry.path), ['AGENTS.md'], 'one file, the opaque row');
  assert.equal(await d.migrate(0), 0);
  assert.deepEqual([...stub.rows.keys()], [sealDrivePath(KEY, CONTEXT, 'AGENTS.md')]);
  await d.head(0);
  assert.equal(decode(await d.download(0, 'AGENTS.md')), 'rules');

  stub.plant('SOUL.md', 'soul');
  await d.head(0);
  stub.fail = (method, name) => method === 'PUT';
  await assert.rejects(d.migrate(0), /interrupted/);
  assert.ok(stub.rows.has('SOUL.md'), 'no copy, so the plain row stays');
  await d.head(0);
  assert.equal(await d.migrate(0), 0);
  await d.head(0);
  assert.equal(decode(await d.download(0, 'SOUL.md')), 'soul');
});

test('a plain row that does not open is skipped and left, others move, and it is not fetched again each pass; a full Drive leaves its rows', async () => {
  const {stub, drive: d} = drive();
  stub.plant('AGENTS.md', 'rules');
  stub.plant('SOUL.md', 'soul');
  stub.rows.get('AGENTS.md').object = Buffer.from('{"version":1}');
  stub.rows.get('AGENTS.md').entry.objectSha256 = createHash('sha256').update(stub.rows.get('AGENTS.md').object).digest('hex');
  stub.rows.get('AGENTS.md').entry.objectSize = stub.rows.get('AGENTS.md').object.length;
  await d.head(0);
  assert.equal(await d.migrate(0), 0, 'the bad row is not counted, so no pass is queued for it');
  assert.ok(stub.rows.has('AGENTS.md') && stub.rows.has(sealDrivePath(KEY, CONTEXT, 'SOUL.md')) && !stub.rows.has('SOUL.md'), 'the bad row stays, the good one moved');
  stub.calls.length = 0;
  await d.head(0);
  await d.migrate(0);
  assert.equal(stub.calls.filter(([method, , name]) => method === 'GET' && name === 'AGENTS.md').length, 0, 'not fetched again this soon');

  // A plain row whose download keeps failing is skipped like one that does not open; the rest of the batch moves.
  const flaky = service(), get = flaky.request;
  flaky.plant('a.md', 'a');
  flaky.plant('b.md', 'b');
  flaky.request = async (accountId, method, target, init) => method === 'GET' && target.includes('path=a.md') ? new Response('{}', {status: 500}) : get(accountId, method, target, init);
  const mover = drive({stub: flaky}).drive;
  await mover.head(0);
  assert.equal(await mover.migrate(0), 0);
  assert.deepEqual([flaky.rows.has('a.md'), flaky.rows.has('b.md'), flaky.rows.has(sealDrivePath(KEY, CONTEXT, 'b.md'))], [true, false, true]);

  const stuffed = service(), put = stuffed.request;
  stuffed.plant('memory/a.md', 'a');
  stuffed.plant('memory/b.md', 'b');
  stuffed.request = async (accountId, method, target, init) => method === 'PUT' ? Response.json({error: {code: 'DRIVE_QUOTA_EXCEEDED'}}, {status: 413}) : put(accountId, method, target, init);
  const full = drive({stub: stuffed}).drive;
  await full.head(0);
  assert.equal(await full.migrate(0), 0);
  assert.deepEqual([...stuffed.rows.keys()].sort(), ['memory/a.md', 'memory/b.md'], 'nothing deleted without its copy');
  assert.equal(stuffed.calls.filter(([method, path]) => method === 'GET' && path === '/drive/files').length, 1, 'one refused copy, then no more downloads this pass');
});

test('two Macs migrating at once: one copy, one removal, the file intact', async () => {
  const stub = service(), a = drive({stub}).drive, b = drive({stub}).drive;
  stub.plant('memory/USER.md', '# me\n');
  await Promise.all([a.head(0), b.head(0)]);
  await Promise.all([a.migrate(0), b.migrate(0)]);
  assert.deepEqual([...stub.rows.keys()], [sealDrivePath(KEY, CONTEXT, 'memory/USER.md')]);
  for (const mac of [a, b]) {
    await mac.head(0);
    assert.equal(decode(await mac.download(0, 'memory/USER.md')), '# me\n');
  }
  assert.equal(await a.migrate(0), 0, 'nothing left: idempotent');
});

test('the access token\'s sync generation', () => {
  const token = payload => `x.${Buffer.from(JSON.stringify(payload)).toString('base64url')}.y`;
  assert.deepEqual([tokenGeneration(token({sg: 4})), tokenGeneration(token({})), tokenGeneration('nonsense'), tokenGeneration(undefined)], [4, undefined, undefined, undefined]);
});

test('only the service’s DRIVE_QUOTA_EXCEEDED says storage is full; a per-request 413 names the file', async () => {
  for (const [code, expected] of [['DRIVE_QUOTA_EXCEEDED', /agent storage is full/], ['PAYLOAD_TOO_LARGE', /AGENTS\.md is too large for one agent sync upload/]]) {
    const d = createDrive({request: async () => Response.json({error: {code, message: 'x'}}, {status: 413}), identity: () => ({userId: 'u1', generation: 2}), key: async () => Buffer.from(KEY)});
    await assert.rejects(d.upload(0, 'AGENTS.md', text('rules')), error => expected.test(error.message) && error.code === code);
  }
});

test('a multipart request rejected by the edge names the failed part and releases its reservation', async () => {
  const calls = [];
  const d = createDrive({
    identity: () => CONTEXT,
    key: async () => Buffer.from(KEY),
    async request(_accountId, method, target, init) {
      const url = new URL(target, 'https://api.invalid');
      if (method === 'GET') return new Response(null, {status: 404, headers: {
        'x-aux-drive-object-limit': String(1024 ** 3), 'x-aux-drive-part-bytes': String(4 * 1024 ** 2),
      }});
      const part = url.searchParams.get('part');
      calls.push([method, part, init?.headers?.['X-Aux-If-None-Match']]);
      if (part !== null) return new Response('Request body too large', {status: 413});
      return new Response(null, {status: 200});
    },
  });
  assert.equal(await d.head(0), null);
  await assert.rejects(d.upload(0, 'AGENTS.md', Buffer.alloc(2 * 1024 ** 2 + 1)), {
    code: 'PAYLOAD_TOO_LARGE', message: 'Part 1 of AGENTS.md is too large for one agent sync request (2097185 bytes).',
  });
  assert.deepEqual(calls, [['PUT', null, '*'], ['PUT', '0', undefined], ['DELETE', null, undefined]]);
});
