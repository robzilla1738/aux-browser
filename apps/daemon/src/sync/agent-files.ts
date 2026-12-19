import {diffArrays} from 'diff';
import {constants as bufferLimits} from 'node:buffer';
import {createHash} from 'node:crypto';
import {closeSync, constants, lstatSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync, type BigIntStats} from 'node:fs';
import {lstat, open, readdir, readFile} from 'node:fs/promises';
import path from 'node:path';
import {ACCOUNT_SEED_FILES} from '../agent/seeds.ts';
import {isExtendedDriveHead, MAX_FILE_BYTES, sha256Hex, type Drive, type DriveEntry} from './drive.ts';
import {projectFiles, PROJECT_FILE_PREFIX, type ProjectWorkspace} from './project-files.ts';
import {snapshotIds} from './projects.ts';
import {memoryProjection, SPACE_MEMORY_PREFIX, type MemorySpaces} from './memory-files.ts';
import {isStarterPage, isStarterUpgrade} from '../memory/starter-pages.ts';

export {MAX_FILE_BYTES};
export const MAX_ATTEMPTS = 5, MAX_MERGE_LINES = 20_000;
const CREDENTIALS = 'credentials.json';
const ACCOUNT_SEED_HASHES = new Map(Object.entries(ACCOUNT_SEED_FILES).map(([file, text]) => [file, sha256Hex(text)]));
const API_KEY_BASE = 'api-key-fingerprints-v1';
const SCOPED_MEMORY = 'scoped-memory-v1';
const LEGACY_PROJECT_FILES = 'legacy-project-files-v1';
const IO_CONCURRENCY = 8;
const READ_FLAGS = {flag: constants.O_RDONLY | constants.O_NOFOLLOW};
const missingFile = (error: unknown) => ['ENOENT', 'ENOTDIR', 'ELOOP'].includes((error as NodeJS.ErrnoException).code ?? '');
const fingerprint = (stat: BigIntStats) => [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':');

/** Wait for already-started file IO to settle before a CAS retry reopens the account's head. */
async function fileBatches<T>(items: Iterable<T>, work: (item: T) => Promise<boolean | void>): Promise<boolean> {
  const batch: T[] = [];
  const flush = async () => {
    const results = await Promise.allSettled(batch.splice(0).map(work));
    for (const result of results) if (result.status === 'rejected') throw result.reason;
    return results.every(result => result.status === 'fulfilled' && result.value !== false);
  };
  for (const item of items) {
    batch.push(item);
    if (batch.length === IO_CONCURRENCY && !await flush()) return false;
  }
  return !batch.length || await flush();
}

type LocalFile = {sha256: string; bytes?: Uint8Array; size?: number};
async function hashLocalFile(file: string): Promise<string> {
  const handle = await open(file, READ_FLAGS.flag);
  try {
    const digest = createHash('sha256');
    for await (const bytes of handle.createReadStream({autoClose: false})) digest.update(bytes);
    return digest.digest('hex');
  } finally { await handle.close(); }
}

function mergeFile(file: string, base: Uint8Array, local: Uint8Array, remote: Uint8Array): string | undefined {
  if (!file.endsWith('.md') || Math.max(base.byteLength, local.byteLength, remote.byteLength) > bufferLimits.MAX_STRING_LENGTH) return undefined;
  const asText = (bytes: Uint8Array) => Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('utf8');
  try { return mergeText(file, asText(base), asText(local), asText(remote)); }
  catch (error) {
    // V8 cannot build a text merge that exceeds the maximum string size. Preserve both versions in that case.
    if (!(error instanceof RangeError)) throw error;
    return undefined;
  }
}

const EPISODIC = /^memory\/episodic\/\d{4}-\d\d-\d\d\.md$/;

export type Row = {path: string; sha256: string; size?: number; deferred?: boolean; binding?: string};
export interface DriveState {
  meta(): {etag: string | null; liveSet: Row[]};
  saveMeta(meta: {etag: string | null; liveSet: Row[]}): void;
  mergeBase(path: string): {sha256: string; bytes: Uint8Array} | undefined;
  setMergeBase(path: string, sha256: string, bytes: Uint8Array): void;
  deleteMergeBase(path: string): void;
  addConflict(path: string, remoteSha256: string, localBytes: Uint8Array): void;
  conflicts(): {path: string; remoteSha256: string; createdAt: number}[];
  conflict(path: string): {remoteSha256: string; localBytes: Uint8Array} | undefined;
  removeConflict(path: string): void;
  /** The ids of a record collection synced last time, as stored (`entity_snapshot`, JSON; Projects: 4.1a). */
  snapshot(kind: string): string | undefined;
  saveSnapshot(kind: string, ids: string[]): void;
}
export type ApiKeys = Record<string, {type: 'api_key'; key: string; [field: string]: unknown}>;
export type AgentFilesDeps = {
  /** The write boundary's `sync`: every file the pass writes or removes in the task home goes through it. */
  write?: <R>(work: () => R) => R;
  drive: Pick<Drive, 'head' | 'download' | 'upload' | 'remove'> & Partial<Pick<Drive, 'maxFileBytes'>>;
  state(accountId: number): DriveState;
  taskRoot(accountId: number): string;
  projectWorkspaces?(accountId: number): readonly ProjectWorkspace[];
  memorySpaces?(accountId: number): MemorySpaces;
  /** isSyncEnabled: a signed-in active cloud account with `experimental.sync` on. */
  enabled(accountId: number): boolean;
  flags(accountId: number): {syncMemory?: boolean; syncApiKeys?: boolean};
  /** The credential store's API-key entries, and importing synced ones into it. */
  credentials: {apiKeys(accountId: number): ApiKeys | Promise<ApiKeys>; replace(accountId: number, keys: ApiKeys): void | Promise<void>};
  /** The agent pass found remote data or none (progress, first restore). */
  remoteData?(accountId: number, present: boolean): void;
};

export const isBrowserPath = (file: string) => file === 'browser' || file.startsWith('browser/');
export const isDeviceLocal = (file: string) => /^memory\/episodic\/context-awareness-/.test(file);

/** The three-way merge of 4.1: dated episodic pages append; other UTF-8 Markdown merges by lines, overlapping changes only
 * when both made the identical replacement. Undefined when it cannot be merged. */
export function mergeText(file: string, base: string, local: string, remote: string): string | undefined {
  if (EPISODIC.test(file) && local.startsWith(base) && remote.startsWith(base)) return base + remote.slice(base.length) + local.slice(base.length);
  if (!file.endsWith('.md')) return undefined;
  const lines = (text: string) => text.split(/(?<=\n)/);
  const [b, l, r] = [lines(base), lines(local), lines(remote)];
  if (Math.max(b.length, l.length, r.length) > MAX_MERGE_LINES) return undefined;
  type Hunk = {start: number; end: number; lines: string[]};
  const hunks = (side: string[]) => {
    const found: Hunk[] = [];
    let at = 0, open: Hunk | undefined;
    for (const part of diffArrays(b, side)) {
      if (!part.added && !part.removed) {
        if (open) found.push(open), open = undefined;
        at += part.count ?? part.value.length;
        continue;
      }
      open ??= {start: at, end: at, lines: []};
      if (part.removed) at = open.end = open.end + (part.count ?? part.value.length);
      else open.lines.push(...part.value);
    }
    if (open) found.push(open);
    return found;
  };
  const all = [...hunks(l), ...hunks(r)].sort((x, y) => x.start - y.start || x.end - y.end);
  const merged: Hunk[] = [];
  for (const hunk of all) {
    const last = merged.at(-1);
    const same = last && last.start === hunk.start && last.end === hunk.end && last.lines.join('') === hunk.lines.join('');
    if (same) continue;
    if (last && (hunk.start < last.end || (hunk.start === last.start && (hunk.start === hunk.end || last.start === last.end)))) return undefined;
    merged.push(hunk);
  }
  let out = '', at = 0;
  for (const hunk of merged) {
    out += b.slice(at, hunk.start).join('') + hunk.lines.join('');
    at = hunk.end;
  }
  return out + b.slice(at).join('');
}

const isApiKey = (value: unknown): value is ApiKeys[string] => {
  if (!value || typeof value !== 'object') return false;
  const {type, key} = value as {type?: unknown; key?: unknown};
  return type === 'api_key' && typeof key === 'string' && key.length > 0;
};

const apiKeysOf = (value: unknown): ApiKeys => Object.fromEntries(Object.entries(value && typeof value === 'object' ? value : {})
  .filter(([, entry]) => isApiKey(entry))
  .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) as ApiKeys;

function decodeKeys(bytes: Uint8Array): ApiKeys {
  try {
    const value: unknown = JSON.parse(Buffer.from(bytes).toString('utf8'));
    // A missing provider in a valid snapshot represents a deletion. Malformed records must never become omissions.
    if (value && typeof value === 'object' && !Array.isArray(value) && Object.values(value).every(isApiKey)) return apiKeysOf(value);
  } catch {}
  throw Error('Synced API keys could not be read.');
}

const keyDigest = (entry: ApiKeys[string] | undefined) => entry && sha256Hex(JSON.stringify(Object.entries(entry).sort(([a], [b]) => a.localeCompare(b))));
const saveKeyBase = (state: DriveState, keys: ApiKeys) => state.saveSnapshot(API_KEY_BASE,
  Object.entries(keys).map(([id, entry]) => JSON.stringify([id, keyDigest(entry)])));

function readKeyBase(state: DriveState): Map<string, string> {
  try {
    const entries: unknown = JSON.parse(state.snapshot(API_KEY_BASE) ?? '[]');
    if (Array.isArray(entries)) return new Map(entries.flatMap(text => {
      const pair: unknown = typeof text === 'string' ? JSON.parse(text) : null;
      return Array.isArray(pair) && typeof pair[0] === 'string' && typeof pair[1] === 'string' ? [[pair[0], pair[1]]] : [];
    }));
  } catch {}
  return new Map();
}

/** Merge at provider granularity. A known deletion wins over another device's stale or concurrent entry. */
function mergeKeys(local: ApiKeys, remote: ApiKeys, base: Map<string, string>): ApiKeys {
  const selected = new Map<string, ApiKeys[string]>();
  for (const id of new Set([...Object.keys(local), ...Object.keys(remote)])) {
    const before = base.get(id), here = Object.hasOwn(local, id) ? local[id] : undefined;
    const there = Object.hasOwn(remote, id) ? remote[id] : undefined;
    if (before && (!here || !there)) continue;
    const entry = before && keyDigest(there) === before ? here : there ?? here;
    if (entry) selected.set(id, entry);
  }
  return apiKeysOf(Object.fromEntries(selected));
}

export function createAgentFiles(deps: AgentFilesDeps) {
  const oversizedByAccount = new Map<number, string[]>();
  const digestsByAccount = new Map<number, Map<string, {stamp: string; sha256: string; size: number}>>();
  const scopes = new Map<number, string>(), admitted = deps.write ?? (work => work());
  const flags = (accountId: number) => deps.flags(accountId);
  const maxFileBytes = (accountId: number) => deps.drive.maxFileBytes?.(accountId) ?? MAX_FILE_BYTES;
  const allowed = (accountId: number, file: string) => deps.enabled(accountId) && (file === CREDENTIALS ? flags(accountId).syncApiKeys !== false : flags(accountId).syncMemory !== false);
  const locationsOf = (accountId: number) => ({
    projects: deps.projectWorkspaces && projectFiles(deps.projectWorkspaces(accountId), deps.taskRoot(accountId)),
    memory: deps.memorySpaces && memoryProjection(deps.taskRoot(accountId), deps.memorySpaces(accountId)),
  });
  const scopeOf = (accountId: number, {projects, memory} = locationsOf(accountId)) => JSON.stringify([
    deps.enabled(accountId), flags(accountId).syncMemory !== false, flags(accountId).syncApiKeys !== false,
    projects && [...projects].map(([file, owner]) => [file, owner.binding]).sort(), memory?.stamp,
  ]);
  const carried = (file: string, {projects, memory}: ReturnType<typeof locationsOf>) => {
    if (isBrowserPath(file)) return file.startsWith(PROJECT_FILE_PREFIX) || file.startsWith(SPACE_MEMORY_PREFIX);
    if (projects && file.startsWith('projects/')) return false;
    return memory && file.startsWith('memory/') ? memory.legacy(file) : !isDeviceLocal(file);
  };
  const mapped = (file: string, {projects, memory}: ReturnType<typeof locationsOf>) => file.startsWith(PROJECT_FILE_PREFIX)
    ? projects?.get(file) : file.startsWith(SPACE_MEMORY_PREFIX) ? memory?.location(file) : undefined;
  const inFolder = (accountId: number, file: string, locations: ReturnType<typeof locationsOf>) => isBrowserPath(file)
    ? mapped(file, locations)?.path : path.join(deps.taskRoot(accountId), ...file.split('/'));
  const memoryRelativePath = (file: string) => file.startsWith(SPACE_MEMORY_PREFIX)
    ? `memory/${file.slice(SPACE_MEMORY_PREFIX.length).split('/').slice(1).join('/')}` : file;
  const isStarterFile = (file: string, hash: string) => ACCOUNT_SEED_HASHES.get(file) === hash || isStarterPage(memoryRelativePath(file), hash);

  // An unavailable owner or unsuitable local file must not look like a deletion.
  const skipped = (accountId: number, file: string, locations = locationsOf(accountId)) => {
    if (file === CREDENTIALS) return false;
    const target = inFolder(accountId, file, locations);
    if (!target) return true;
    const stat = lstatSync(target, {throwIfNoEntry: false});
    return !!stat && (!stat.isFile() || stat.size > maxFileBytes(accountId));
  };

  function digests(accountId: number) {
    let entries = digestsByAccount.get(accountId);
    if (!entries) digestsByAccount.set(accountId, entries = new Map());
    return entries;
  }

  const credentialFile = async (accountId: number, known: boolean) => {
    if (!allowed(accountId, CREDENTIALS)) return undefined;
    const keys = apiKeysOf(await deps.credentials.apiKeys(accountId));
    if (!known && !Object.keys(keys).length) return undefined;
    const bytes = Buffer.from(JSON.stringify(keys));
    return {sha256: sha256Hex(bytes), bytes};
  };

  const currentFile = (accountId: number, file: string, locations: ReturnType<typeof locationsOf>, withBytes = false): LocalFile | undefined => {
    const target = inFolder(accountId, file, locations);
    if (!target) return undefined;
    const stat = lstatSync(target, {bigint: true, throwIfNoEntry: false});
    if (!stat?.isFile() || stat.size > maxFileBytes(accountId)) return undefined;
    const stamp = fingerprint(stat), cache = digests(accountId), known = cache.get(target);
    if (!withBytes && known?.stamp === stamp) return known;
    try {
      const bytes = readFileSync(target, READ_FLAGS), sha256 = sha256Hex(bytes);
      cache.set(target, {stamp, sha256, size: bytes.length});
      return {sha256, bytes, size: bytes.length};
    } catch (error) {
      if (!missingFile(error)) throw error;
      return undefined;
    }
  };

  /** Inspect files asynchronously. Keep only the identity, modification times and digest between passes. */
  async function scan(accountId: number, knownCredentials: boolean, locations = locationsOf(accountId), hasScopedMemory = false) {
    const root = deps.taskRoot(accountId), found = new Map<string, LocalFile>(), files = new Set<string>();
    const oversized: string[] = [], cache = digests(accountId), scanned = new Set<string>();
    const entriesAt = (relative: string) => readdir(path.join(root, relative), {withFileTypes: true}).catch(error => {
      if (missingFile(error)) return [];
      throw error;
    });
    const walk = async (relative: string, keyOf: (file: string) => string | undefined) => {
      for (const entry of await entriesAt(relative)) {
        if (entry.name.startsWith('.')) continue;
        const file = `${relative}/${entry.name}`;
        if (entry.isDirectory()) await walk(file, keyOf);
        else if (entry.isFile()) {
          const key = keyOf(file);
          if (key) files.add(key);
        }
      }
    };
    if (allowed(accountId, 'AGENTS.md')) {
      for (const file of ['AGENTS.md', 'SOUL.md']) files.add(file);
      await walk('skills/user', file => file);
      for (const folder of ['agents', 'commands']) await walk(folder, file => file.endsWith('.md') ? file : undefined);
      await walk('memory', file => {
        const key = locations.memory ? locations.memory.wirePath(file) : file;
        if (key?.endsWith('.md') && !(hasScopedMemory && locations.memory?.legacy(key))) return key;
      });
      const {projects} = locations;
      if (projects) for (const file of projects.keys()) files.add(file);
      else for (const project of await entriesAt('projects')) {
        if (project.isDirectory() && !project.name.startsWith('.')) for (const name of ['AGENTS.md', 'MEMORY.md']) files.add(`projects/${project.name}/${name}`);
      }
    }
    await fileBatches(files, async file => {
      if (!allowed(accountId, file) || isDeviceLocal(file)) return;
      const target = inFolder(accountId, file, locations);
      if (!target) return;
      try {
        const stat = await lstat(target, {bigint: true});
        if (!stat.isFile()) return;
        if (stat.size > maxFileBytes(accountId)) { oversized.push(file); return; }
        scanned.add(target);
        const stamp = fingerprint(stat), known = cache.get(target);
        if (known?.stamp === stamp) { found.set(file, known); return; }
        const size = Number(stat.size);
        const bytes = size <= MAX_FILE_BYTES ? await readFile(target, READ_FLAGS) : undefined;
        const sha256 = bytes ? sha256Hex(bytes) : await hashLocalFile(target);
        cache.set(target, {stamp, sha256, size});
        found.set(file, {sha256, size, ...bytes ? {bytes} : {}});
      } catch (error) {
        if (!missingFile(error)) throw error;
      }
    });
    for (const target of cache.keys()) if (!scanned.has(target)) cache.delete(target);
    const credentials = await credentialFile(accountId, knownCredentials);
    if (credentials) found.set(CREDENTIALS, credentials);
    oversizedByAccount.set(accountId, oversized.sort());
    return found;
  }

  const write = (accountId: number, file: string, bytes: Uint8Array, locations = locationsOf(accountId)) => {
    const target = inFolder(accountId, file, locations);
    if (!target || (isBrowserPath(file) && skipped(accountId, file, locations)))
      throw Error('The synced file is unavailable.');
    admitted(() => {
      if (!file.startsWith(PROJECT_FILE_PREFIX)) mkdirSync(path.dirname(target), {recursive: true});
      if (!isBrowserPath(file)) writeFileSync(target, bytes);
      else {
        const fd = openSync(target, constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | constants.O_NOFOLLOW);
        try { writeFileSync(fd, bytes); } finally { closeSync(fd); }
      }
    });
  };
  const setBase = (state: DriveState, file: string, sha256: string, bytes: Uint8Array) =>
    file === CREDENTIALS ? saveKeyBase(state, decodeKeys(bytes)) : state.setMergeBase(file, sha256, bytes);

  async function pull(accountId: number, state: DriveState, head: {etag: string; files: DriveEntry[]}, published = new Map<string, string>()) {
    const locations = locationsOf(accountId), scope = scopeOf(accountId, locations);
    const meta = state.meta(), previous = meta.liveSet;
    if (isExtendedDriveHead(meta.etag) && !isExtendedDriveHead(head.etag)) throw Error('The extended Drive is unavailable at this service version.');
    const bindingOf = (file: string) => mapped(file, locations)?.binding;
    const lastSeen = new Map(previous.filter(row => row.binding === bindingOf(row.path)).map(row => [row.path, row]));
    const hadScopedMemory = !!state.snapshot(SCOPED_MEMORY);
    const hasScopedMemory = hadScopedMemory || head.files.some(entry => entry.path.startsWith(SPACE_MEMORY_PREFIX));
    const carries = (file: string) => carried(file, locations) && !(hasScopedMemory && locations.memory?.legacy(file));
    const files = new Map(head.files.filter(entry => carries(entry.path) && allowed(accountId, entry.path))
      .map(entry => [entry.path, entry]));
    const baseFor = (file: string) => {
      const binding = bindingOf(file);
      return !binding || lastSeen.has(file) || published.get(file) === binding ? state.mergeBase(file) : undefined;
    };
    const deferred = new Set<string>();
    const fetched = new Map<string, Uint8Array>();
    const credentials = await credentialFile(accountId, lastSeen.has(CREDENTIALS));
    if (!await fileBatches(files, async ([file, entry]) => {
      const seen = lastSeen.get(file);
      if (!seen?.deferred && seen?.sha256 === entry.sha256) {
        if (file === CREDENTIALS && credentials && !state.snapshot(API_KEY_BASE)) fetched.set(file, credentials.bytes);
        return;
      }
      const base = baseFor(file);
      if (skipped(accountId, file, locations)) { deferred.add(file); return; }
      if (scopeOf(accountId) !== scope) return false;
      fetched.set(file, base?.sha256 === entry.sha256 ? base.bytes : await deps.drive.download(accountId, file));
    })) return false;
    const legacyFiles = new Map<string, Uint8Array>();
    const seenProjects = new Set(snapshotIds(state.snapshot(LEGACY_PROJECT_FILES)));
    let addedProject = false;
    if (allowed(accountId, 'AGENTS.md') && locations.projects?.size) {
      const legacyHead = new Set(head.files.map(entry => entry.path));
      for (const [file, {legacy}] of locations.projects) {
        if (seenProjects.has(file)) continue;
        if (!files.has(file)) {
          if (!legacy || !legacyHead.has(legacy) || skipped(accountId, file, locations)) continue;
          if (!currentFile(accountId, file, locations)) legacyFiles.set(file, await deps.drive.download(accountId, legacy));
        }
        seenProjects.add(file);
        addedProject = true;
      }
    }
    if (scopeOf(accountId) !== scope) return false;
    // Recheck only the files being applied, immediately before writing. Edits that land while the objects download still merge.
    for (const [file, bytes] of legacyFiles) if (!currentFile(accountId, file, locations) && !skipped(accountId, file, locations)) write(accountId, file, bytes, locations);
    for (const [file, remote] of fetched) {
      if (file === CREDENTIALS) {
        const localKeys = apiKeysOf(await deps.credentials.apiKeys(accountId)), remoteKeys = decodeKeys(remote);
        const next = mergeKeys(localKeys, remoteKeys, readKeyBase(state));
        if (JSON.stringify(next) !== JSON.stringify(localKeys)) await deps.credentials.replace(accountId, next);
        saveKeyBase(state, remoteKeys);
        continue;
      }
      const previous = lastSeen.get(file), base = baseFor(file);
      const local = currentFile(accountId, file, locations), seen = base?.sha256 ?? (previous?.deferred ? undefined : previous?.sha256), entry = files.get(file)!;
      if (!local && skipped(accountId, file, locations)) {
        deferred.add(file);
        continue;
      }
      // An unrelated remote edit must not recreate a file that this Mac removed.
      if (!local && seen === entry.sha256) continue;
      // The account's copy wins over an untouched starter file. Upgrade an older starter memory page to the current text.
      if (isStarterUpgrade(memoryRelativePath(file), local?.sha256, entry.sha256)) {
        setBase(state, file, entry.sha256, remote);
        continue;
      }
      const changedHere = local && local.sha256 !== seen && local.sha256 !== entry.sha256 && !isStarterFile(file, local.sha256);
      if (!changedHere) {
        if (local?.sha256 !== entry.sha256) write(accountId, file, remote, locations);
        setBase(state, file, entry.sha256, remote);
        continue;
      }
      const localBytes = local.bytes ?? currentFile(accountId, file, locations, true)?.bytes;
      if (!localBytes) {
        deferred.add(file);
        continue;
      }
      const merged = base && mergeFile(memoryRelativePath(file), base.bytes, localBytes, remote);
      if (merged !== undefined) write(accountId, file, Buffer.from(merged), locations);
      else {
        state.addConflict(file, entry.sha256, localBytes);
        write(accountId, file, remote, locations);
      }
      setBase(state, file, entry.sha256, remote);
    }
    // Deleted on the Drive since this Mac last saw it: deleted here (never the keys).
    for (const {path: file, sha256} of lastSeen.values()) {
      if (files.has(file) || !allowed(accountId, file) || !carries(file)) continue;
      if (file === CREDENTIALS) { saveKeyBase(state, {}); continue; }
      const target = inFolder(accountId, file, locations);
      if (target && currentFile(accountId, file, locations)?.sha256 === (state.mergeBase(file)?.sha256 ?? sha256)) admitted(() => rmSync(target, {force: true}));
      state.deleteMergeBase(file);
    }
    if (addedProject) state.saveSnapshot(LEGACY_PROJECT_FILES, [...seenProjects].sort());
    if (hasScopedMemory && !hadScopedMemory) state.saveSnapshot(SCOPED_MEMORY, []);
    const paused = previous.filter(row => !allowed(accountId, row.path));
    state.saveMeta({etag: head.etag, liveSet: [...paused, ...Array.from(files.values(), ({path, sha256, size}): Row => {
      const binding = bindingOf(path);
      return {path, sha256, size, ...binding ? {binding} : {}, ...deferred.has(path) ? {deferred: true} : {}};
    })]});
    return true;
  }

  /** Step 9: local changes pushed with the hash last seen. A 412 restarts reconciliation. */
  async function push(accountId: number, state: DriveState, firstPublish: boolean, scope: string, published: Map<string, string>): Promise<'changed' | 'unchanged' | 'retry'> {
    const locations = locationsOf(accountId);
    if (scopeOf(accountId, locations) !== scope) return 'unchanged';
    const lastSeen = new Map(state.meta().liveSet.map(row => [row.path, row]));
    const local = await scan(accountId, lastSeen.has(CREDENTIALS), locations, !!state.snapshot(SCOPED_MEMORY));
    const inserts = [...local].filter(([file, entry]) => {
      const seen = lastSeen.get(file);
      return !seen?.deferred && (firstPublish || seen?.sha256 !== entry.sha256);
    });
    let changed = false;
    const upload = async ([file, entry]: [string, LocalFile]) => {
      const target = entry.bytes ? undefined : inFolder(accountId, file, locations);
      const bytes = entry.bytes ?? (target && await readFile(target, READ_FLAGS).catch(error => {
        if (!missingFile(error)) throw error;
      }));
      if (!bytes) return;
      const sha256 = entry.bytes ? entry.sha256 : sha256Hex(bytes);
      if (sha256 === lastSeen.get(file)?.sha256 && !firstPublish || bytes.length > maxFileBytes(accountId)) return;
      if (scopeOf(accountId) !== scope) return false;
      if (!(await deps.drive.upload(accountId, file, bytes, firstPublish ? undefined : lastSeen.get(file)?.sha256))) return false;
      const binding = mapped(file, locations)?.binding;
      if (binding) published.set(file, binding);
      setBase(state, file, sha256, bytes);
      changed = true;
    };
    const regular = inserts.filter(([, entry]) => (entry.size ?? 0) <= MAX_FILE_BYTES);
    const large = inserts.filter(([, entry]) => (entry.size ?? 0) > MAX_FILE_BYTES);
    if (!await fileBatches(regular, upload)) return scopeOf(accountId) === scope ? 'retry' : 'unchanged';
    // Part transfers within a large file are already concurrent. Keep one such file's bytes in memory at a time.
    for (const entry of large) if (await upload(entry) === false) return scopeOf(accountId) === scope ? 'retry' : 'unchanged';
    const removals = [...lastSeen.values()].filter(({path: file, deferred}) => !deferred && !local.has(file) && file !== CREDENTIALS
      && allowed(accountId, file) && carried(file, locations) && mapped(file, locations)?.binding === lastSeen.get(file)?.binding);
    const removed = await fileBatches(removals, async ({path: file, sha256}) => {
      if (skipped(accountId, file, locations) || currentFile(accountId, file, locations)) return;
      if (scopeOf(accountId) !== scope || !await deps.drive.remove(accountId, file, sha256)) return false;
      state.deleteMergeBase(file);
      changed = true;
    });
    if (!removed) return scopeOf(accountId) === scope ? 'retry' : 'unchanged';
    return changed ? 'changed' : 'unchanged';
  }

  /** One pass for the account (4.1), retried on a 412 up to MAX_ATTEMPTS. */
  async function pass(accountId: number, {push: pushing = true}: {push?: boolean} = {}): Promise<void> {
    for (let attempt = 0; ; attempt++) {
      if (!deps.enabled(accountId)) return;
      if (attempt >= MAX_ATTEMPTS) throw Error('Agent sync retry limit reached.');
      if (!allowed(accountId, 'AGENTS.md') && !allowed(accountId, CREDENTIALS)) return;
      const locations = locationsOf(accountId), state = deps.state(accountId), scope = scopeOf(accountId, locations), meta = state.meta();
      for (const {path: file} of state.conflicts()) {
        const held = state.conflict(file);
        if (held && isStarterFile(file, sha256Hex(held.localBytes))) state.removeConflict(file);
      }
      const shouldResume = meta.liveSet.some(row => carried(row.path, locations) && allowed(accountId, row.path)
        && (row.deferred || row.binding !== mapped(row.path, locations)?.binding) && !skipped(accountId, row.path, locations));
      const head = await deps.drive.head(accountId, !shouldResume && scopes.get(accountId) === scope && meta.etag ? meta.etag : undefined);
      // A category paused or resumed while the head was read: this pass's scope is gone, so nothing of it is applied or
      // remembered; the change's own pass reads the whole head for the new scope.
      if (scopeOf(accountId) !== scope) return;
      const published = new Map<string, string>();
      if (head === null) {
        deps.remoteData?.(accountId, false);
        if (!pushing) return;
        if (await push(accountId, state, true, scope, published) === 'retry') continue;
      } else {
        if (head !== 'not-modified') {
          deps.remoteData?.(accountId, head.files.some(entry => carried(entry.path, locations) && allowed(accountId, entry.path)));
          if (shouldResume || head.etag !== meta.etag || scopes.get(accountId) !== scope) {
            if (!(await pull(accountId, state, head))) return;
          }
        }
        scopes.set(accountId, scope);
        if (!pushing) return;
        const written = await push(accountId, state, false, scope, published);
        if (written === 'retry') continue;
        if (written === 'unchanged') return;
      }
      // Fetch the head again and record what the push made.
      const after = await deps.drive.head(accountId);
      if (scopeOf(accountId) !== scope) return;
      if (after && after !== 'not-modified' && !(await pull(accountId, state, after, published))) return;
      scopes.set(accountId, scope);
      return;
    }
  }

  return {
    pass, maxFileBytes,
    /** A pass without pushing (`pullAgentFiles`). */
    pull: (accountId: number) => pass(accountId, {push: false}),
    oversized: (accountId: number) => allowed(accountId, 'AGENTS.md') ? oversizedByAccount.get(accountId) ?? [] : [],
    conflicts: (accountId: number) => deps.state(accountId).conflicts().length,
    /** "Remove synced API keys" once the switch is off: the Drive's copy deleted at the hash the head has, the local
     * baseline dropped so turning the switch on again uploads it as new. */
    async removeSyncedApiKeys(accountId: number) {
      if (!deps.enabled(accountId)) throw Error('Sign in to remove synced API keys.');
      if (flags(accountId).syncApiKeys !== false) throw Error('Turn off Sync API keys first.');
      const head = await deps.drive.head(accountId);
      if (head === null || head === 'not-modified') return {removed: false};
      const entry = head.files.find(file => file.path === CREDENTIALS);
      if (entry && !(await deps.drive.remove(accountId, CREDENTIALS, entry.sha256))) throw Error('Your synced API keys changed on another device. Try again.');
      const state = deps.state(accountId), meta = state.meta();
      state.saveMeta({...meta, liveSet: meta.liveSet.filter(row => row.path !== CREDENTIALS)});
      state.deleteMergeBase(CREDENTIALS);
      saveKeyBase(state, {});
      return {removed: !!entry};
    },
    /** The user's choice for a conflict (Settings): this Mac's copy, the Drive's (already in place), or text they edited.
     * The next pass pushes what was chosen. */
    resolveConflict(accountId: number, file: string, choice: 'local' | 'remote' | 'edited', content?: string) {
      const state = deps.state(accountId), held = state.conflict(file);
      if (!held) throw Object.assign(Error('This conflict was already resolved.'), {code: 'NOT_FOUND'});
      if (choice === 'local') write(accountId, file, held.localBytes);
      else if (choice === 'edited') {
        if (typeof content !== 'string') throw Object.assign(Error('The edited text is missing.'), {code: 'BAD_REQUEST'});
        write(accountId, file, Buffer.from(content));
      }
      state.removeConflict(file);
    },
  };
}
