import assert from 'node:assert/strict';
import test from 'node:test';
import {FORMAT, secureCredentialBackend} from '../src/models/secure-credentials.mjs';

const fileStore = stored => ({stored, withLock(callback) {
  const {result, next} = callback(this.stored);
  if (next !== undefined) this.stored = next;
  return result;
}, async withLockAsync(callback) {
  const {result, next} = await callback(this.stored);
  if (next !== undefined) this.stored = next;
  return result;
}});
const keychain = (item = null) => ({item, reads: 0, warnings: [], read() { this.reads++; return this.item; }, write(json) { this.item = json; }, warn(text) { this.warnings.push(text); }});
const backend = (file, chain, clock = {at: 0}) => secureCredentialBackend(file, {read: () => chain.read(), write: json => chain.write(json), warn: text => chain.warn(text), now: () => clock.at});
const key = {openai: {type: 'api_key', key: 'sk-test'}};
const read = store => store.withLock(data => ({result: data}));

test('a plain file moves to the Keychain and keeps no secret', () => {
  const file = fileStore(key), chain = keychain();
  assert.deepEqual(read(backend(file, chain)), key);
  assert.deepEqual(file.stored, {format: FORMAT, revision: 1});
  assert.deepEqual(JSON.parse(chain.item), key);
});

test('a refused save leaves the plain file exactly as it was', () => {
  const file = fileStore(key), chain = {...keychain(), write() { throw Error('denied key'); }};
  assert.deepEqual(read(backend(file, chain)), key);
  assert.deepEqual(file.stored, key);
  assert.match(chain.warnings[0], /stay in credentials\.json.*denied key/);
});

test('a Keychain that returns something else counts as a failed save', () => {
  const file = fileStore(key), chain = {...keychain(), write() {}};
  read(backend(file, chain));
  assert.deepEqual(file.stored, key);
});

test('a saved change goes to the Keychain and moves the revision', async () => {
  const file = fileStore({format: FORMAT, revision: 1}), chain = keychain(JSON.stringify(key)), store = backend(file, chain);
  store.withLock(data => ({result: undefined, next: {...data, xai: {type: 'api_key', key: 'x'}}}));
  assert.equal(file.stored.revision, 2);
  assert.ok(JSON.parse(chain.item).xai);
  await store.withLockAsync(async data => ({result: undefined, next: {xai: data.xai}}));
  assert.equal(file.stored.revision, 3);
  assert.deepEqual(Object.keys(JSON.parse(chain.item)), ['xai']);
});

test('a marker reads the Keychain once per revision', () => {
  const chain = keychain(JSON.stringify(key)), store = backend(fileStore({format: FORMAT, revision: 4}), chain);
  read(store);
  read(store);
  assert.equal(chain.reads, 1);
});

test('an unreadable Keychain is an error and writes nothing', () => {
  const file = fileStore({format: FORMAT, revision: 2}), chain = {...keychain(), read() { throw Error('locked'); }};
  assert.throws(() => backend(file, chain).withLock(data => ({result: undefined, next: {...data}})), /locked/);
  assert.deepEqual(file.stored, {format: FORMAT, revision: 2});
});

test('a failed save over a marker is an error, not a quiet return to plain text', () => {
  const file = fileStore({format: FORMAT, revision: 2}), chain = {...keychain(JSON.stringify(key)), write() { throw Error('full'); }};
  assert.throws(() => backend(file, chain).withLock(data => ({result: undefined, next: {...data, xai: {type: 'api_key', key: 'x'}}})), error => error.appCode === 'AUX_SECRET_NOT_SAVED' && error.cause.message === 'full');
  assert.deepEqual(file.stored, {format: FORMAT, revision: 2});
});

// Encryption hardening A: a new or changed key is never written plain; it is held, used, and saved once the Keychain takes it.
test('a new key the Keychain refuses writes no secret, is held and used, and the next save that works keeps it', () => {
  const file = fileStore(key), before = JSON.stringify(key), clock = {at: 0};
  let refuse = true;
  const chain = keychain(), write = chain.write.bind(chain);
  chain.write = json => { if (refuse) throw Error('denied key'); write(json); };
  const store = backend(file, chain, clock), xai = {type: 'api_key', key: 'xai-new'};
  // The change itself throws, with its result, and the file is exactly as it was.
  assert.throws(() => store.withLock(data => ({result: 'done', next: {...data, xai}})), error => error.appCode === 'AUX_SECRET_NOT_SAVED' && !('result' in error)
    && !JSON.stringify({...error, message: error.message}).includes('sk-test') && !error.message.includes('xai-new'), 'the error carries no part of the change');
  assert.equal(JSON.stringify(file.stored), before);
  assert.ok(!JSON.stringify(file.stored).includes('xai-new'), 'no new secret bytes in the file');
  // Every read answers the held keys; offering them again too soon leaves everything as it is, without a refusal.
  assert.deepEqual(read(store), {...key, xai});
  assert.deepEqual(store.held(), {...key, xai});
  assert.deepEqual(store.withLock(data => ({result: Object.keys(data), next: data})), ['openai', 'xai'], 'a change that leaves the held keys alone is not refused');
  assert.equal(JSON.stringify(file.stored), before);
  // 30 s later a read offers them again; once the Keychain takes them the file is the marker and they are no longer held.
  refuse = false;
  clock.at += 30_000;
  assert.deepEqual(store.held(), undefined);
  assert.deepEqual(file.stored, {format: FORMAT, revision: 1});
  assert.deepEqual(JSON.parse(chain.item), {...key, xai});
  assert.deepEqual(read(store), {...key, xai});
});

test('a change that only removes from a plain file is written plain, as it adds no secret', () => {
  const two = {...key, xai: {type: 'api_key', key: 'x'}}, file = fileStore(two), chain = {...keychain(), write() { throw Error('denied key'); }};
  backend(file, chain).withLock(data => ({result: undefined, next: {openai: data.openai}}));
  assert.deepEqual(file.stored, key);
});

test('an item that is gone reads empty and says so', () => {
  const chain = keychain();
  assert.deepEqual(read(backend(fileStore({format: FORMAT, revision: 2}), chain)), {});
  assert.match(chain.warnings[0], /no longer in the Keychain/);
});

test('a change of a key\'s check only, on a plain file the Keychain refuses, adds no secret: written plain, not refused', () => {
  const file = fileStore(key), chain = {...keychain(), write() { throw Error('denied key'); }};
  backend(file, chain).withLock(data => ({result: undefined, next: {openai: {...data.openai, verification: 'verified'}}}));
  assert.deepEqual(file.stored, {openai: {type: 'api_key', key: 'sk-test', verification: 'verified'}});
});

test('while a key is held, removing another is still written to a plain file, and not refused', () => {
  const two = {...key, xai: {type: 'api_key', key: 'x'}}, file = fileStore(two), chain = {...keychain(), write() { throw Error('denied key'); }}, store = backend(file, chain);
  assert.throws(() => store.withLock(data => ({result: undefined, next: {...data, groq: {type: 'api_key', key: 'gsk-new'}}})), {appCode: 'AUX_SECRET_NOT_SAVED'});
  store.withLock(data => ({result: undefined, next: (({xai: _gone, ...rest}) => rest)(data)}));
  assert.deepEqual(file.stored, key, 'the removed key is gone from the file; the held one never reached it');
  assert.deepEqual(Object.keys(read(store)).sort(), ['groq', 'openai']);
  // A restart (a new backend over the same file) has the removal, and none of the held key.
  assert.deepEqual(read(backend(file, {...keychain(), write() { throw Error('denied key'); }})), key);
});

test('over a marker, a removal the Keychain refuses is kept in the marker, holds after a restart, and goes with the next save', () => {
  const two = {...key, xai: {type: 'api_key', key: 'x'}}, file = fileStore({format: FORMAT, revision: 3}), chain = keychain(JSON.stringify(two)), write = chain.write.bind(chain);
  let refuse = true;
  chain.write = json => { if (refuse) throw Error('full'); write(json); };
  backend(file, chain).withLock(data => ({result: undefined, next: {openai: data.openai}}));
  assert.deepEqual(file.stored, {format: FORMAT, revision: 3, removed: ['xai']});
  assert.deepEqual(read(backend(file, chain)), key, 'a restart reads the item less the removal');
  refuse = false;
  backend(file, chain).withLock(data => ({result: undefined, next: {...data, groq: {type: 'api_key', key: 'g'}}}));
  assert.deepEqual(file.stored, {format: FORMAT, revision: 4});
  assert.deepEqual(JSON.parse(chain.item), {...key, groq: {type: 'api_key', key: 'g'}});
});

test('a held change gives way to a newer save another process made', () => {
  const file = fileStore({format: FORMAT, revision: 1}), chain = keychain(JSON.stringify(key)), write = chain.write.bind(chain), store = backend(file, chain);
  chain.write = () => { throw Error('full'); };
  assert.throws(() => store.withLock(data => ({result: undefined, next: {...data, xai: {type: 'api_key', key: 'x'}}})), {appCode: 'AUX_SECRET_NOT_SAVED'});
  // Another daemon of the home saves revision 2 meanwhile.
  write(JSON.stringify({...key, groq: {type: 'api_key', key: 'g'}}));
  file.stored = {format: FORMAT, revision: 2};
  assert.deepEqual(Object.keys(read(store)).sort(), ['groq', 'openai'], 'its keys, not the held ones over them');
  assert.equal(store.held(), undefined);
});
