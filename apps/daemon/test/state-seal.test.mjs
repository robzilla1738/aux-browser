// Secrets in Aux's state files sealed under the Keychain-held device key (src/data/state-seal.ts, settings-seal.ts): the
// statekey migration of a settings.json from before, a hand edit of a server (it keeps its secrets), a home whose key is
// not there (a new secret is held, never written plain), and the plain seal outside Aux. A Full access chat's commands
// have no sandbox profile, so these values must not depend on one.
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {after, test} from 'node:test';

const load = name => import(new URL(`../src/data/${name}`, import.meta.url).href);
const {createStateSeal, isSealed, PLAIN_STATE, StateSealUnavailableError} = await load('state-seal.ts'), {settingsSecrets, HELD_RETRY_MS} = await load('settings-seal.ts'), {FileJsonStoreBackend} = await load('json-file.ts');
const home = mkdtempSync(path.join(tmpdir(), 'aux-state-seal-'));
after(() => rmSync(home, {recursive: true, force: true}));
const quiet = {warn() {}};
const deviceKey = randomBytes(32), keyOf = bytes => () => Buffer.from(bytes);

/** settings.json as bindings.ts keeps it, through the same `settingsSecrets`: opened when read (live held values put back),
 * sealed when written (a value the seal cannot take is held, and the file keeps what it has in that place). */
const onDisk = file => { try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return undefined; } };
const clock = {at: 0}, kept = new Map();
let sink = [];
const secretsFor = seal => {
  if (!kept.has(seal)) kept.set(seal, settingsSecrets(seal, {unopened: where => sink.push(where), warn() {}, onDisk, now: () => clock.at}));
  return kept.get(seal);
};
const store = (file, seal, unopened = []) => {
  const {parse, encode} = secretsFor(seal).options(file);
  return new FileJsonStoreBackend(file, {}, {parse: text => { sink = unopened; return parse(text); }, encode});
};
const heldIn = (seal, file) => secretsFor(seal).held(file);
const settings = (command = '/usr/local/bin/linear-mcp') => ({theme: 'dark', mcp: {servers: {
  linear: {enabled: true, transport: 'stdio', command, args: ['--stdio'], env: {LINEAR_API_KEY: 'lin_api_secret', HTTP_PROXY: 'op://Dev/Proxy/url'}},
  docs: {enabled: true, transport: 'streamable-http', url: 'https://mcp.example.com/', auth: {type: 'headers', headers: {Authorization: 'Bearer docs-secret'}}},
}}});

test('a value seals for its place and opens only there, under its key', () => {
  const seal = createStateSeal(keyOf(deviceKey), quiet), sealed = seal.seal('secret', 'here');
  assert.ok(isSealed(sealed) && !sealed.includes('secret'));
  assert.equal(seal.seal('secret', 'here'), sealed, 'an unchanged value seals to the text it had');
  assert.equal(seal.open(sealed, 'here'), 'secret');
  assert.equal(seal.open(sealed, 'elsewhere'), undefined, 'moved');
  assert.equal(createStateSeal(keyOf(randomBytes(32)), quiet).open(sealed, 'here'), undefined, 'another key');
  const payloadStart = sealed.lastIndexOf(':') + 1;
  const edited = Buffer.from(sealed.slice(payloadStart), 'base64url');
  edited[edited.length - 1] ^= 1;
  assert.equal(seal.open(sealed.slice(0, payloadStart) + edited.toString('base64url'), 'here'), undefined, 'edited');
  // No key inside Aux (the Keychain refused): a value is never sealed to its plain text.
  const none = createStateSeal(() => { throw new Error('locked'); }, quiet);
  assert.throws(() => none.seal('secret', 'here'), StateSealUnavailableError);
  assert.equal(createStateSeal(() => undefined, quiet).open(sealed, 'here'), undefined);
  assert.throws(() => createStateSeal(() => undefined, quiet).seal('secret', 'here'), StateSealUnavailableError, 'a source with no key is no key');
  // Outside Aux the caller says there is none, and values stay as they are.
  const plain = createStateSeal(PLAIN_STATE, quiet);
  assert.deepEqual([plain.seal('secret', 'here'), plain.open(sealed, 'here')], ['secret', undefined]);
});

test('a settings.json from before is sealed on first open: the secrets only, and read back as typed', () => {
  const file = path.join(home, 'migrate.json'), seal = createStateSeal(keyOf(deviceKey), quiet);
  writeFileSync(file, JSON.stringify(settings(), null, 2));
  store(file, seal).withLock(raw => ({result: undefined, next: raw}));
  const text = readFileSync(file, 'utf8'), disk = JSON.parse(text);
  assert.ok(!text.includes('lin_api_secret') && !text.includes('docs-secret'), 'no secret left in the file');
  assert.ok(isSealed(disk.mcp.servers.linear.env.LINEAR_API_KEY) && isSealed(disk.mcp.servers.docs.auth.headers.Authorization));
  assert.equal(disk.mcp.servers.linear.env.HTTP_PROXY, 'op://Dev/Proxy/url', 'a 1Password reference is no secret');
  assert.equal(disk.theme, 'dark');
  // Every reader above the file sees the values as typed; a write of the same settings leaves the same file.
  assert.deepEqual(store(file, seal).read(), settings());
  store(file, seal).withLock(raw => ({result: undefined, next: raw}));
  assert.equal(readFileSync(file, 'utf8'), text);
  // A later start (a new seal over the same Keychain key) opens them too.
  assert.deepEqual(store(file, createStateSeal(keyOf(deviceKey), quiet)).read(), settings());
});

test('a hand edit of a server (its command, its address, its name) keeps its secrets, as before they were sealed', () => {
  const file = path.join(home, 'edited.json'), seal = createStateSeal(keyOf(deviceKey), quiet);
  writeFileSync(file, JSON.stringify(settings(), null, 2));
  store(file, seal).withLock(raw => ({result: undefined, next: raw}));
  const disk = JSON.parse(readFileSync(file, 'utf8'));
  disk.mcp.servers.linear.command = '/opt/homebrew/bin/linear-mcp';
  disk.mcp.servers.docs.url = 'https://docs-mcp.example/v2';
  disk.mcp.servers.renamed = disk.mcp.servers.linear;
  delete disk.mcp.servers.linear;
  writeFileSync(file, JSON.stringify(disk, null, 2));
  const unopened = [], read = store(file, createStateSeal(keyOf(deviceKey), quiet), unopened).read();
  assert.equal(read.mcp.servers.renamed.env.LINEAR_API_KEY, settings().mcp.servers.linear.env.LINEAR_API_KEY);
  assert.equal(read.mcp.servers.docs.auth.headers.Authorization, settings().mcp.servers.docs.auth.headers.Authorization);
  assert.deepEqual(unopened, []);
});

test('with no key a file from before stays as it is, plain or sealed, and nothing is lost', () => {
  const file = path.join(home, 'nokey.json'), plain = JSON.stringify(settings(), null, 2), none = createStateSeal(() => undefined, quiet);
  writeFileSync(file, plain);
  store(file, none).withLock(raw => ({result: undefined, next: raw}));
  assert.equal(readFileSync(file, 'utf8'), plain);
  assert.deepEqual(heldIn(none, file), [], 'a plain value from before is not a new one');
});

test('with no key a new or changed secret is never written: the file keeps what it had, the value is held and used, and a later write seals it', () => {
  const file = path.join(home, 'held.json');
  let available = false;
  const seal = createStateSeal(() => { if (!available) throw new Error('locked'); return Buffer.from(deviceKey); }, quiet);
  // A home whose settings.json was sealed while the key was there.
  writeFileSync(file, JSON.stringify(settings(), null, 2));
  available = true;
  store(file, seal).withLock(raw => ({result: undefined, next: raw}));
  const sealedText = readFileSync(file, 'utf8');
  available = false;
  const later = createStateSeal(() => { if (!available) throw new Error('locked'); return Buffer.from(deviceKey); }, quiet);
  // A start whose key is not there reads the sealed values as they are; then a changed key, a new server with its own and
  // an unrelated change, in one write.
  const next = store(file, later).read();
  assert.ok(isSealed(next.mcp.servers.docs.auth.headers.Authorization));
  next.theme = 'light';
  next.mcp.servers.linear.env.LINEAR_API_KEY = 'lin_api_changed';
  next.mcp.servers.notion = {enabled: true, transport: 'stdio', command: 'notion-mcp', env: {NOTION_TOKEN: 'ntn_new_secret'}};
  store(file, later).withLock(() => ({result: undefined, next}));
  const text = readFileSync(file, 'utf8'), disk = JSON.parse(text);
  assert.ok(!text.includes('lin_api_changed') && !text.includes('ntn_new_secret') && !text.includes('lin_api_secret') && !text.includes('docs-secret'), 'no secret in the file in the clear');
  assert.equal(disk.theme, 'light', 'the rest of the write is kept');
  assert.equal(disk.mcp.servers.linear.env.LINEAR_API_KEY, JSON.parse(sealedText).mcp.servers.linear.env.LINEAR_API_KEY, 'a changed value keeps what the file held');
  assert.deepEqual(disk.mcp.servers.notion.env, {}, 'a new one is left out');
  assert.deepEqual(heldIn(later, file).map(([place]) => place.join('.')).sort(), ['mcp.servers.linear.env.LINEAR_API_KEY', 'mcp.servers.notion.env.NOTION_TOKEN']);
  // Every read until it is sealed answers the values as typed; an unrelated write keeps them held, not lost.
  const read = store(file, later).read();
  assert.deepEqual([read.mcp.servers.linear.env.LINEAR_API_KEY, read.mcp.servers.notion.env.NOTION_TOKEN], ['lin_api_changed', 'ntn_new_secret']);
  store(file, later).withLock(raw => ({result: undefined, next: {...raw, theme: 'dark'}}));
  assert.ok(!readFileSync(file, 'utf8').includes('ntn_new_secret'));
  assert.equal(store(file, later).read().mcp.servers.notion.env.NOTION_TOKEN, 'ntn_new_secret');
  // The key is back: the next write seals them, and a new start reads them from the file alone.
  available = true;
  store(file, later).withLock(raw => ({result: undefined, next: raw}));
  const final = readFileSync(file, 'utf8');
  assert.ok(!final.includes('lin_api_changed') && !final.includes('ntn_new_secret') && isSealed(JSON.parse(final).mcp.servers.notion.env.NOTION_TOKEN));
  assert.deepEqual(heldIn(later, file), []);
  const restarted = store(file, createStateSeal(keyOf(deviceKey), quiet)).read();
  assert.deepEqual([restarted.mcp.servers.linear.env.LINEAR_API_KEY, restarted.mcp.servers.notion.env.NOTION_TOKEN, restarted.theme], ['lin_api_changed', 'ntn_new_secret', 'dark']);
});

test('outside Aux the plain seal, chosen by name, writes values as they are', () => {
  const file = path.join(home, 'plain.json'), plain = createStateSeal(PLAIN_STATE, quiet);
  store(file, plain).withLock(() => ({result: undefined, next: settings()}));
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), settings());
  assert.deepEqual(heldIn(plain, file), []);
});

test('a held value is offered again by a read 30 s after a refusal, and one whose place another process changed gives way to the file', () => {
  const file = path.join(home, 'retry.json');
  let available = false;
  const seal = createStateSeal(() => { if (!available) throw new Error('locked'); return Buffer.from(deviceKey); }, quiet), secrets = secretsFor(seal);
  clock.at = 1_000;
  store(file, seal).withLock(() => ({result: undefined, next: settings()}));
  assert.equal(heldIn(seal, file).length, 2);
  assert.equal(secrets.due(file), false, 'not before 30 s');
  clock.at += HELD_RETRY_MS;
  assert.equal(secrets.due(file), true);
  assert.equal(secrets.due(file), false, 'once per 30 s');
  // What bindings.ts does when due: the file written again with what is held; with the key back, that seals it.
  available = true;
  store(file, seal).withLock(raw => ({result: undefined, next: raw}));
  assert.deepEqual(heldIn(seal, file), []);
  assert.ok(isSealed(JSON.parse(readFileSync(file, 'utf8')).mcp.servers.linear.env.LINEAR_API_KEY));

  // Another process (or a hand edit) writes a value in a held place: the file's value stands, and the held one is dropped.
  const other = path.join(home, 'other.json'), keyless = createStateSeal(() => undefined, quiet);
  store(other, keyless).withLock(() => ({result: undefined, next: settings()}));
  assert.equal(heldIn(keyless, other).length, 2);
  const disk = JSON.parse(readFileSync(other, 'utf8'));
  disk.mcp.servers.linear.env.LINEAR_API_KEY = 'typed-by-hand';
  writeFileSync(other, JSON.stringify(disk, null, 2));
  const read = store(other, keyless).read();
  assert.equal(read.mcp.servers.linear.env.LINEAR_API_KEY, 'typed-by-hand');
  assert.equal(read.mcp.servers.docs.auth.headers.Authorization, 'Bearer docs-secret', 'a place the file did not change keeps its held value');
  assert.deepEqual(heldIn(keyless, other).map(([place]) => place.at(-1)), ['Authorization']);
});
