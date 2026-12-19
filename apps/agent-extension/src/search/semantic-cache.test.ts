import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {test} from 'node:test';
import {createSemanticCache, semanticHash, type SemanticItem} from './semantic-cache.ts';
import {decodeSq8, encodeSq8} from './types.ts';

const wait = (ms = 15) => new Promise(resolve => setTimeout(resolve, ms));
const item = (key: string, title = key, kind = 'app'): SemanticItem => ({key, kind, title, subtitle: 'subtitle'});

class MemoryStore {
  rows = new Map<string, {hash: string; vectorSq8: string; scale: number; updatedAt: number}>();
  getAll() { return fakeRequest([...this.rows.values()]); }
  put(row: {hash: string; vectorSq8: string; scale: number; updatedAt: number}) { this.rows.set(row.hash, row); return fakeRequest(undefined); }
  delete(hash: string) { this.rows.delete(hash); return fakeRequest(undefined); }
}
function fakeRequest<T>(result: T): IDBRequest<T> {
  const request = {result, error: null, onsuccess: null, onerror: null} as IDBRequest<T>;
  queueMicrotask(() => request.onsuccess?.({target: request} as unknown as Event));
  return request;
}
function fakeIndexedDB() {
  const store = new MemoryStore();
  const db = {
    transaction() {
      return {objectStore: () => store};
    },
  } as unknown as IDBDatabase;
  const factory = {
    open() {
      const request = fakeRequest(db) as IDBOpenDBRequest;
      request.onupgradeneeded = null;
      return request;
    },
  } as unknown as IDBFactory;
  return {factory, store, opens: 0};
}

test('content hashing is sha256 of kind, title and subtitle', async () => {
  const expected = createHash('sha256').update('app\0Calculator\0Utilities').digest('hex');
  assert.equal(await semanticHash('app', 'Calculator', 'Utilities'), expected);
});

test('incognito never opens IndexedDB or calls embedBatch', async () => {
  let opened = false, calls = 0;
  const throwing = {open() { opened = true; throw new Error('opened'); }} as unknown as IDBFactory;
  const cache = createSemanticCache({incognito: true, indexedDB: throwing, daemon: {mutate: async () => (calls++, {})}});
  await cache.prime([item('a')]);
  await cache.scheduleEmbedBatch([item('a')]);
  await wait();
  assert.equal(opened, false);
  assert.equal(calls, 0);
  assert.equal(cache.scoreSemantic('', 0, [{...item('a'), hash: 'x'}]).size, 0);
});

test('static catalog vectors score synchronously by key', async () => {
  const vector = encodeSq8([1, 0, 0, 0]);
  const cache = createSemanticCache({
    indexedDB: undefined,
    catalog: [{id: 'aux-command:downloads', kind: 'command', text: 'Downloads', vectorSq8: vector.vectorSq8, scale: vector.scale}],
  });
  const row = item('aux-command:downloads', 'Downloads', 'aux-command');
  await cache.prime([row]);
  const scores = cache.scoreSemantic(vector.vectorSq8, vector.scale, [row]);
  assert.ok((scores.get(row.key) ?? 0) > 0.99);
});

test('catalog scores follow the current query and learned vectors take precedence', async () => {
  const {factory, store} = fakeIndexedDB();
  const catalogVector = {vectorSq8: 'AQ==', scale: 2};
  store.rows.set('learned', {hash: 'learned', vectorSq8: '/w==', scale: 3, updatedAt: 0});
  const cache = createSemanticCache({
    indexedDB: factory,
    catalog: [
      {id: 'shared', kind: 'app', text: 'Shared', ...catalogVector},
      {id: 'catalog-only', kind: 'app', text: 'Catalog only', ...catalogVector},
    ],
  });
  const primed = item('shared', 'Primed item');
  const learned = {...primed, hash: 'learned'};
  await cache.prime([primed]);

  assert.deepEqual([...cache.scoreSemantic('Aw==', 1, [primed, learned])], [
    ['shared', -9],
    ['catalog-only', 6],
  ]);
  assert.deepEqual([...cache.scoreSemantic('/g==', 1, [learned, primed])], [
    ['shared', -4],
    ['catalog-only', -4],
  ]);
});

test('one invalid saved vector is relearned without losing valid neighbors', async () => {
  const {factory, store} = fakeIndexedDB();
  const good = {...item('good'), hash: 'good'}, bad = {...item('bad'), hash: 'bad'};
  const vector = encodeSq8([1, 0]);
  store.rows.set('good', {...vector, hash: 'good', updatedAt: 1});
  store.rows.set('bad', {...vector, hash: 'bad', vectorSq8: 'x!', updatedAt: 1});
  const cache = createSemanticCache({
    indexedDB: factory, catalog: [], idle: work => work(),
    daemon: {mutate: async () => ({available: true, vectors: [vector]})},
  });
  await cache.prime([good, bad]);
  assert.deepEqual([...cache.scoreSemantic(vector.vectorSq8, vector.scale, [good, bad]).keys()], ['good']);
  await cache.scheduleEmbedBatch([good, bad]);
  await wait();
  assert.equal(store.rows.get('bad')?.vectorSq8, vector.vectorSq8);
});

test('uncached items are batched once, embedded, persisted and scored', async () => {
  const {factory, store} = fakeIndexedDB();
  const vector = encodeSq8([1, 0, 0, 0]);
  const batches: string[][] = [];
  const cache = createSemanticCache({
    indexedDB: factory,
    catalog: [],
    idle: work => work(),
    daemon: {async mutate(path, input) {
      assert.equal(path, 'launcher.embedBatch');
      const texts = (input as {texts: string[]}).texts;
      batches.push(texts);
      return {available: true, vectors: texts.map(() => vector)};
    }},
  });
  const rows = [item('one'), item('two')];
  await cache.scheduleEmbedBatch(rows);
  await cache.scheduleEmbedBatch(rows);
  await wait();
  assert.equal(batches.length, 1);
  assert.equal(batches[0]!.length, 2);
  assert.equal(store.rows.size, 2);
  const scores = cache.scoreSemantic(vector.vectorSq8, vector.scale, rows);
  assert.equal(scores.size, 2);
  assert.ok([...scores.values()].every(score => score > 0.99));
});

test('learned vectors stay within their Space and never persist the typed query', async () => {
  const {factory} = fakeIndexedDB();
  const vector = encodeSq8([1, 0, 0, 0]);
  const requests: string[][] = [];
  const alpha = createSemanticCache({indexedDB: factory, spaceId: 'alpha', catalog: [], idle: work => work(),
    daemon: {async mutate(_path, input) {
      const texts = (input as {texts: string[]}).texts;
      requests.push(texts);
      return {available: true, vectors: texts.map(() => vector)};
    }},
  });
  const result = item('bookmark', 'Project notes', 'bookmark');
  const typed = item('aux-navigate', 'unsent text', 'aux-navigate');
  await alpha.scheduleEmbedBatch([typed, result]);
  await wait();
  assert.deepEqual(requests, [['Project notes subtitle']]);
  assert.ok(alpha.scoreSemantic(vector.vectorSq8, vector.scale, [result]).has(result.key));

  const beta = createSemanticCache({indexedDB: factory, spaceId: 'beta', catalog: []});
  await beta.prime([result]);
  assert.equal(beta.scoreSemantic(vector.vectorSq8, vector.scale, [result]).size, 0);
});

test('unavailable helper backs off without dropping queued work', async () => {
  const vector = encodeSq8([1, 0]);
  let calls = 0, at = 1000;
  const cache = createSemanticCache({
    indexedDB: undefined,
    catalog: [],
    now: () => at,
    idle: work => work(),
    daemon: {async mutate() {
      calls++;
      return calls === 1 ? {available: false, vectors: []} : {available: true, vectors: [vector]};
    }},
  });
  const row = item('one');
  await cache.scheduleEmbedBatch([row]);
  await wait();
  assert.equal(calls, 1);
  at += 6000;
  await cache.scheduleEmbedBatch([row]);
  await wait();
  assert.equal(calls, 2);
});

test('persistent cache evicts least recently used rows beyond three thousand', async () => {
  const {factory, store} = fakeIndexedDB();
  const vector = encodeSq8([1]);
  for (let index = 0; index < 3000; index++) store.rows.set('old' + index, {hash: 'old' + index, vectorSq8: vector.vectorSq8, scale: vector.scale, updatedAt: index});
  const cache = createSemanticCache({indexedDB: factory, catalog: [], idle: work => work(), daemon: {async mutate() { return {available: true, vectors: [vector]}; }}});
  await cache.scheduleEmbedBatch([item('new')]);
  await wait(30);
  assert.equal(store.rows.size, 3000);
  assert.equal(store.rows.has('old0'), false);
});

test('encodeSq8 and decodeSq8 preserve signed int8 values across the full -128..127 range', () => {
  const {vectorSq8} = encodeSq8([-1, -0.5, 0, 0.5, 1]);
  assert.deepEqual([...decodeSq8(vectorSq8)], [-127, -63, 0, 64, 127]);
  const allSigned = Int8Array.from({length: 256}, (_, i) => i - 128);
  const b64 = Buffer.from(allSigned.buffer).toString('base64');
  assert.deepEqual([...decodeSq8(b64)], [...allSigned]);
});
