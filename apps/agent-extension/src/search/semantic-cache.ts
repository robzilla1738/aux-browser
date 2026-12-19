import {decodeSq8, dotSq8} from './types.ts';

export type SemanticItem = {key: string; kind: string; title: string; subtitle?: string; text?: string; hash?: string};
export type SemanticDaemon = {mutate(path: string, input: object): Promise<unknown>};
type StoredVector = {hash: string; contentHash?: string; spaceId?: string; vectorSq8: string; scale: number; updatedAt: number};
type CatalogEntry = {id: string; kind: string; text: string; vectorSq8: string; scale: number};
type DecodedVector = {bytes: Int8Array; scale: number; updatedAt: number};

const DATABASE = 'aux-launcher-vectors-v1';
const STORE = 'vectors';
const LIMIT = 3000;
const BATCH = 24;
// These rows are generated from the live query or contain excerpts from a user's memory.
const transientKinds = new Set(['aux-answer', 'aux-navigate', 'aux-ask-query', 'aux-context-action', 'memory']);

export const isCacheableResult = (kind: string): boolean => !transientKinds.has(kind);

export function clearSearchVectors(idb = globalThis.indexedDB): Promise<void> {
  if (!idb) return Promise.resolve();
  return requestPromise(idb.deleteDatabase(DATABASE)).then(() => undefined);
}
const RETRY_MS = 5000;

// SHA-256, small and deterministic, for pages where crypto.subtle is unavailable (notably plain-node tests).
function sha256Sync(text: string): string {
  const bytes = new TextEncoder().encode(text);
  const length = bytes.length, bitLength = length * 8;
  const paddedLength = (((length + 8) >> 6) + 1) << 6;
  const padded = new Uint8Array(paddedLength);
  padded.set(bytes);
  padded[length] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(paddedLength - 4, bitLength >>> 0);
  view.setUint32(paddedLength - 8, Math.floor(bitLength / 0x100000000));
  const k = [
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
  ];
  const h = [0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19];
  const w = new Uint32Array(64);
  const rotr = (value: number, bits: number) => (value >>> bits) | (value << (32 - bits));
  for (let block = 0; block < paddedLength; block += 64) {
    for (let at = 0; at < 16; at++) w[at] = view.getUint32(block + at * 4);
    for (let at = 16; at < 64; at++) {
      const s0 = rotr(w[at - 15]!, 7) ^ rotr(w[at - 15]!, 18) ^ (w[at - 15]! >>> 3);
      const s1 = rotr(w[at - 2]!, 17) ^ rotr(w[at - 2]!, 19) ^ (w[at - 2]! >>> 10);
      w[at] = (w[at - 16]! + s0 + w[at - 7]! + s1) >>> 0;
    }
    let [a, b, c, d, e, f, g, hh] = h;
    for (let at = 0; at < 64; at++) {
      const s1 = rotr(e!, 6) ^ rotr(e!, 11) ^ rotr(e!, 25);
      const ch = (e! & f!) ^ (~e! & g!);
      const temp1 = (hh! + s1 + ch + k[at]! + w[at]!) >>> 0;
      const s0 = rotr(a!, 2) ^ rotr(a!, 13) ^ rotr(a!, 22);
      const maj = (a! & b!) ^ (a! & c!) ^ (b! & c!);
      const temp2 = (s0 + maj) >>> 0;
      hh = g; g = f; f = e; e = (d! + temp1) >>> 0; d = c; c = b; b = a; a = (temp1 + temp2) >>> 0;
    }
    h[0] = (h[0]! + a!) >>> 0; h[1] = (h[1]! + b!) >>> 0; h[2] = (h[2]! + c!) >>> 0; h[3] = (h[3]! + d!) >>> 0;
    h[4] = (h[4]! + e!) >>> 0; h[5] = (h[5]! + f!) >>> 0; h[6] = (h[6]! + g!) >>> 0; h[7] = (h[7]! + hh!) >>> 0;
  }
  return h.map(value => value.toString(16).padStart(8, '0')).join('');
}

export async function semanticHash(kind: string, title: string, subtitle = ''): Promise<string> {
  const text = `${kind}\0${title}\0${subtitle}`;
  if (globalThis.crypto?.subtle) {
    const digest = await globalThis.crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
    return [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, '0')).join('');
  }
  return sha256Sync(text);
}

const requestPromise = <T>(request: IDBRequest<T>) => new Promise<T>((resolve, reject) => {
  request.onsuccess = () => resolve(request.result);
  request.onerror = () => reject(request.error ?? new Error('IndexedDB request failed'));
});

async function openDatabase(idb: IDBFactory): Promise<IDBDatabase> {
  const request = idb.open(DATABASE, 1);
  request.onupgradeneeded = () => request.result.createObjectStore(STORE, {keyPath: 'hash'});
  return requestPromise(request);
}

export function createSemanticCache({daemon, incognito = false, spaceId = 'default', indexedDB: idb = globalThis.indexedDB, catalog, now = Date.now, idle, onReset}: {
  daemon?: SemanticDaemon | undefined;
  incognito?: boolean;
  spaceId?: string;
  indexedDB?: IDBFactory | undefined;
  catalog?: readonly CatalogEntry[];
  now?: () => number;
  idle?: (work: () => void) => void;
  onReset?: () => void;
}) {
  const vectors = new Map<string, DecodedVector>();
  const staticIds = new Map<string, string>();
  const hashes = new Map<string, Promise<string>>();
  const queued = new Map<string, SemanticItem>();
  const inFlight = new Set<string>();
  let database: Promise<IDBDatabase | undefined> | undefined;
  let loaded: Promise<void> | undefined;
  let staticReady: Promise<void> | undefined;
  let unavailableUntil = 0;
  let epoch = 0;
  let closed = false;
  let scheduled = false;

  function invalidate() {
    epoch++;
    vectors.clear();
    staticIds.clear();
    hashes.clear();
    queued.clear();
    inFlight.clear();
    loaded = undefined;
    staticReady = undefined;
    unavailableUntil = 0;
  }

  const hashOf = (item: SemanticItem) => {
    if (item.hash) return Promise.resolve(item.hash);
    const key = `${item.kind}\0${item.title}\0${item.subtitle ?? ''}`;
    let found = hashes.get(key);
    if (!found) hashes.set(key, found = semanticHash(item.kind, item.title, item.subtitle ?? ''));
    return found;
  };

  const open = () => {
    if (incognito || closed || !idb) return Promise.resolve(undefined);
    database ??= openDatabase(idb).then(db => {
      db.onversionchange = () => {
        db.close();
        database = undefined;
        invalidate();
        if (!closed) onReset?.();
      };
      if (!closed) return db;
      db.close();
      return undefined;
    }).catch(() => undefined);
    return database;
  };

  const schedule = (work: () => void) => {
    if (scheduled || closed) return;
    scheduled = true;
    if (idle) idle(work);
    else setTimeout(work, 0);
  };

  async function loadStatic() {
    staticReady ??= (async () => {
      const started = epoch;
      const entries = catalog ?? ((await import('./static-catalog.gen.json', {with: {type: 'json'}})).default as {entries: CatalogEntry[]}).entries;
      for (const entry of entries) {
        const hash = await semanticHash(entry.kind, entry.text, '');
        if (epoch !== started) return;
        vectors.set(hash, {bytes: decodeSq8(entry.vectorSq8), scale: entry.scale, updatedAt: 0});
        staticIds.set(entry.id, hash);
      }
    })();
    return staticReady;
  }

  async function loadPersistent() {
    if (incognito) return;
    loaded ??= (async () => {
      const started = epoch;
      const db = await open();
      if (!db || epoch !== started) return;
      const transaction = db.transaction(STORE, 'readonly');
      const rows = await requestPromise(transaction.objectStore(STORE).getAll() as IDBRequest<StoredVector[]>).catch(() => [] as StoredVector[]);
      if (epoch !== started) return;
      for (const row of rows) {
        if ((row.spaceId ?? 'default') !== spaceId || !Number.isFinite(row.scale) || typeof row.vectorSq8 !== 'string') continue;
        // A malformed cached embedding is a miss. Leave its hash available
        // for the next batch to regenerate alongside newly discovered rows.
        try {
          const bytes = decodeSq8(row.vectorSq8);
          if (bytes.length) vectors.set(row.contentHash ?? row.hash, {bytes, scale: row.scale, updatedAt: row.updatedAt});
        } catch (error) {
          if (!(error instanceof SyntaxError || error instanceof DOMException)) throw error;
        }
      }
    })();
    return loaded;
  }

  async function prime(items: readonly SemanticItem[]) {
    if (incognito || closed) return;
    const started = epoch;
    await Promise.all([loadStatic(), loadPersistent()]);
    await Promise.all(items.filter(item => isCacheableResult(item.kind)).map(async item => {
      item.hash = await hashOf(item);
      if (epoch !== started) return;
      const staticHash = staticIds.get(item.key);
      if (staticHash && !vectors.has(item.hash)) vectors.set(item.hash, vectors.get(staticHash)!);
    }));
  }

  async function persist(rows: {hash: string; vectorSq8: string; scale: number}[], started: number) {
    const db = await open();
    if (epoch !== started) return;
    const at = now();
    for (const row of rows) vectors.set(row.hash, {bytes: decodeSq8(row.vectorSq8), scale: row.scale, updatedAt: at});
    if (!db) return;
    const transaction = db.transaction(STORE, 'readwrite');
    const store = transaction.objectStore(STORE);
    for (const row of rows) store.put({hash: spaceId === 'default' ? row.hash : JSON.stringify([spaceId, row.hash]), contentHash: row.hash, spaceId, vectorSq8: row.vectorSq8, scale: row.scale, updatedAt: at} satisfies StoredVector);
    const all = await requestPromise(store.getAll() as IDBRequest<StoredVector[]>).catch(() => [] as StoredVector[]);
    if (all.length > LIMIT) {
      const excess = all.sort((a, b) => a.updatedAt - b.updatedAt).slice(0, all.length - LIMIT);
      for (const row of excess) {
        store.delete(row.hash);
        if ((row.spaceId ?? 'default') === spaceId) vectors.delete(row.contentHash ?? row.hash);
      }
    }
  }

  async function flush() {
    scheduled = false;
    if (incognito || closed || !daemon || inFlight.size || now() < unavailableUntil || !queued.size) return;
    const started = epoch;
    const batch = [...queued.entries()].slice(0, BATCH);
    for (const [hash] of batch) inFlight.add(hash);
    const items = batch.map(([, item]) => item);
    const texts = items.map(item => item.text ?? [item.title, item.subtitle].filter(Boolean).join(' ')).map(text => text.slice(0, 1800));
    try {
      const reply = await daemon.mutate('launcher.embedBatch', {texts}) as {available?: boolean; vectors?: {vectorSq8: string; scale: number}[]};
      if (epoch !== started) return;
      if (!reply.available || !Array.isArray(reply.vectors) || reply.vectors.length !== items.length) {
        unavailableUntil = now() + RETRY_MS;
        return;
      }
      const rows = batch.map(([hash, item], index) => ({item, hash, ...reply.vectors![index]!}));
      await persist(rows, started);
      if (epoch !== started) return;
      for (const [hash] of batch) queued.delete(hash);
    } catch {
      if (epoch === started) unavailableUntil = now() + RETRY_MS;
    } finally {
      if (epoch === started) {
        for (const [hash] of batch) inFlight.delete(hash);
        if (queued.size && now() >= unavailableUntil) schedule(() => void flush());
      }
    }
  }

  return {
    prime,
    async scheduleEmbedBatch(items: readonly SemanticItem[]) {
      if (incognito || closed || !daemon) return;
      const started = epoch;
      await Promise.all([loadStatic(), loadPersistent()]);
      for (const item of items) {
        if (!isCacheableResult(item.kind)) continue;
        const hash = await hashOf(item);
        if (epoch !== started) return;
        item.hash = hash;
        if (!vectors.has(hash) && !inFlight.has(hash)) queued.set(hash, item);
      }
      if (queued.size && now() >= unavailableUntil) schedule(() => void flush());
    },
    scoreSemantic(queryVectorSq8: string, queryScale: number, items: readonly SemanticItem[]): ReadonlyMap<string, number> {
      const query = decodeSq8(queryVectorSq8);
      // A primed item can repeat a catalog row or override it with a learned
      // vector. Resolve those keys before doing any dot products.
      const candidates = new Map<string, DecodedVector>();
      for (const [key, hash] of staticIds) {
        candidates.set(key, vectors.get(hash)!);
      }
      for (const item of items) {
        const vector = (item.hash ? vectors.get(item.hash) : undefined) ?? vectors.get(staticIds.get(item.key) ?? '');
        if (vector) candidates.set(item.key, vector);
      }
      const scores = new Map<string, number>();
      for (const [key, vector] of candidates) {
        scores.set(key, dotSq8(query, queryScale, vector.bytes, vector.scale));
      }
      return scores;
    },
    vectorCount: () => vectors.size,
    close() {
      closed = true;
      invalidate();
      void database?.then(db => db?.close());
    },
  };
}

export type SemanticCache = ReturnType<typeof createSemanticCache>;
