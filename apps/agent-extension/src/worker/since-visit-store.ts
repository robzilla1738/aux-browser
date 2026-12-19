
/** `at` is when the reading was taken, in milliseconds since the epoch. */
export type SnapshotEntry = {key: string; host: string; at: number};

/** The storage underneath; IndexedDB in the worker, a Map in tests. */
export type SnapshotBackend = {
  entries(): Promise<SnapshotEntry[]>;
  read(key: string): Promise<Uint32Array | undefined>;
  write(entry: SnapshotEntry, data: Uint32Array): Promise<void>;
  remove(keys: string[]): Promise<void>;
};

export type Snapshots = {
  read(url: string): Promise<Uint32Array | undefined>;
  write(url: string, data: Uint32Array): Promise<void>;
  forget(urls: string[]): Promise<void>;
  /** Forgets a site's readings. */
  forgetHost(host: string): Promise<void>;
  /** Forgets the readings of every site but these. */
  keepHosts(hosts: string[]): Promise<void>;
  /** Forgets the readings taken from `begin` up to (not including) `end`, only of the pages in `urls` when given. */
  forgetTaken(range: {begin: number; end: number; urls?: string[]}): Promise<void>;
  clear(): Promise<void>;
};

/** Query parameters that only say where a visit came from; the same page with or without them is one page. */
const TRACKING = /^(?:utm_\w+|fbclid|gclid|dclid|gbraid|wbraid|msclkid|mc_cid|mc_eid|igshid|yclid|_ga|_gl|ref_src|ref_url|_reload)$/i;

/** One key per page: http(s) only, without its fragment or tracking parameters. */
export function snapshotKey(url: string): string | null {
  const parsed = URL.parse(url);
  if (!parsed || (parsed.protocol !== 'https:' && parsed.protocol !== 'http:')) return null;
  parsed.hash = '';
  for (const name of [...parsed.searchParams.keys()]) if (TRACKING.test(name)) parsed.searchParams.delete(name);
  parsed.searchParams.sort();
  return parsed.href;
}

export function createSnapshots(backend: SnapshotBackend, {now = Date.now}: {now?: () => number} = {}): Snapshots {
  let index: Promise<Map<string, SnapshotEntry>> | null = null;
  const entries = () => (index ??= backend.entries().then(list => new Map(list.map(entry => [entry.key, entry])), () => new Map()));
  const drop = async (keys: string[]) => {
    if (keys.length === 0) return;
    const all = await entries();
    for (const key of keys) all.delete(key);
    await backend.remove(keys);
  };
  return {
    async read(url) {
      const key = snapshotKey(url);
      if (!key || !(await entries()).has(key)) return undefined;
      return backend.read(key);
    },
    async write(url, data) {
      const key = snapshotKey(url);
      if (!key) return;
      const entry = {key, host: new URL(key).hostname, at: now()};
      const all = await entries();
      all.set(key, entry);
      await backend.write(entry, data);
    },
    async forget(urls) {
      const all = await entries();
      await drop(urls.map(snapshotKey).filter((key): key is string => key !== null && all.has(key)));
    },
    async forgetHost(host) {
      await drop([...(await entries()).values()].filter(entry => entry.host === host).map(entry => entry.key));
    },
    async keepHosts(hosts) {
      const kept = new Set(hosts);
      await drop([...(await entries()).values()].filter(entry => !kept.has(entry.host)).map(entry => entry.key));
    },
    async forgetTaken({begin, end, urls}) {
      const pages = urls && new Set(urls.map(snapshotKey));
      const all = await entries();
      await drop([...all.values()].filter(entry => entry.at >= begin && entry.at < end && (!pages || pages.has(entry.key))).map(entry => entry.key));
    },
    async clear() {
      await drop([...(await entries()).keys()]);
    },
  };
}

const DATABASE = 'aux-since-visit-v1';
const ENTRIES = 'entries';
const PAGES = 'pages';

const done = <T>(request: IDBRequest<T>) =>
  new Promise<T>((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('IndexedDB request failed'));
  });
const committed = (transaction: IDBTransaction) =>
  new Promise<void>((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onerror = transaction.onabort = () => reject(transaction.error ?? new Error('IndexedDB transaction failed'));
  });

/** The worker's backend: two stores, a small one listing pages and one holding their fingerprints. */
export function indexedDbBackend(idb: IDBFactory): SnapshotBackend {
  let opened: Promise<IDBDatabase> | null = null;
  const database = () => {
    if (opened) return opened;
    const request = idb.open(DATABASE, 1);
    request.onupgradeneeded = () => {
      request.result.createObjectStore(ENTRIES, {keyPath: 'key'});
      request.result.createObjectStore(PAGES);
    };
    opened = done(request);
    opened.catch(() => (opened = null));
    return opened;
  };
  return {
    async entries() {
      const db = await database();
      return done(db.transaction(ENTRIES, 'readonly').objectStore(ENTRIES).getAll() as IDBRequest<SnapshotEntry[]>);
    },
    async read(key) {
      const db = await database();
      const buffer = (await done(db.transaction(PAGES, 'readonly').objectStore(PAGES).get(key))) as ArrayBuffer | undefined;
      return buffer ? new Uint32Array(buffer) : undefined;
    },
    async write(entry, data) {
      const db = await database();
      const transaction = db.transaction([ENTRIES, PAGES], 'readwrite');
      transaction.objectStore(ENTRIES).put(entry);
      transaction.objectStore(PAGES).put(data.slice().buffer, entry.key);
      await committed(transaction);
    },
    async remove(keys) {
      const db = await database();
      const transaction = db.transaction([ENTRIES, PAGES], 'readwrite');
      for (const key of keys) {
        transaction.objectStore(ENTRIES).delete(key);
        transaction.objectStore(PAGES).delete(key);
      }
      await committed(transaction);
    },
  };
}
