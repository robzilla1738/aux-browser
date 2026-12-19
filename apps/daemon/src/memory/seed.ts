import {createHash, randomUUID} from 'node:crypto';
import {constants} from 'node:fs';
import {lstat, mkdir, open, readFile, rename, rm, rmdir, stat} from 'node:fs/promises';
import path from 'node:path';

export const SEED_FORMAT = 'aux.bundled-memory-seed.v2', RESULT_FORMAT = 'aux.memory-seed.result.v2';
const KINDS = ['models', 'memory-runtimes'] as const, DESCRIPTORS = {models: 'model.json', 'memory-runtimes': 'runtime.json'} as const;
const MAX_FILE = 512 * 1024 * 1024, MAX_TOTAL = 1024 * 1024 * 1024, DIGEST = /^[0-9a-f]{64}$/, UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const STREAM_CHUNK_BYTES = 512 * 1024, VERIFY_CONCURRENCY = 3, COPY_CONCURRENCY = 2, SYNC_BATCH_LIMIT = 32;

type FilePin = {path: string; type: 'file'; mode: 384 | 448; size: number; sha256: string};
type DirectoryPin = {path: string; type: 'directory'; mode: 448};
type Pin = FilePin | DirectoryPin;
export interface SeedGroup {kind: typeof KINDS[number]; key: string; generation: string; sourcePrefix: string; descriptor: string; files: Pin[]}
export interface SeedRecord {format: string; catalogSha256: string; target: string; groups: SeedGroup[]; entries: Pin[]}
export interface SeedResult {format: typeof RESULT_FORMAT; published: string[]; retained: string[]; authorityGranted: false}

const unsafe = (message: string) => Object.assign(new Error(message), {code: 'AUX_MEMORY_UNSAFE'});
const integrity = (message: string) => Object.assign(new Error(message), {code: 'AUX_MEMORY_INTEGRITY'});
/** A relative path with no `.`/`..` segment and no leading slash. */
const relativePath = (value: unknown) => typeof value === 'string' && value !== '' && !path.isAbsolute(value) && value.split('/').every(part => part !== '' && part !== '.' && part !== '..');

/** The record has exactly the shape the seed reads, or nothing is done ("Exact versioned memory seed required"). */
export function checkRecord(record: unknown): SeedRecord {
  const exact = () => unsafe('Exact versioned memory seed required');
  const keys = (value: unknown, names: readonly string[]) => !!value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).join() === names.join();
  const pin = (value: unknown): value is Pin => keys(value, ['path', 'type', 'mode', 'size', 'sha256'])
    ? relativePath((value as FilePin).path) && (value as FilePin).type === 'file' && [384, 448].includes((value as FilePin).mode) && Number.isSafeInteger((value as FilePin).size)
      && (value as FilePin).size >= 0 && DIGEST.test((value as FilePin).sha256)
    : keys(value, ['path', 'type', 'mode']) && relativePath((value as DirectoryPin).path) && (value as DirectoryPin).type === 'directory' && (value as DirectoryPin).mode === 448;
  if (!keys(record, ['format', 'catalogSha256', 'target', 'groups', 'entries'])) throw exact();
  const {format, catalogSha256, target, groups, entries} = record as SeedRecord;
  if (format !== SEED_FORMAT || !DIGEST.test(catalogSha256) || target !== 'darwin-arm64' || !Array.isArray(groups) || groups.length !== KINDS.length || !Array.isArray(entries) || !entries.every(pin)) throw exact();
  groups.forEach((group, index) => {
    if (!keys(group, ['kind', 'key', 'generation', 'sourcePrefix', 'descriptor', 'files']) || group.kind !== KINDS[index] || !DIGEST.test(group.key) || !UUID.test(group.generation)
      || group.sourcePrefix !== `${group.kind}/${group.key}/${group.generation}` || group.descriptor !== DESCRIPTORS[group.kind] || !Array.isArray(group.files)
      || group.files.length < 2 || group.files.length > 256 || !group.files.every(pin) || !group.files.some(file => file.path === group.descriptor && file.type === 'file')) throw exact();
  });
  return record as SeedRecord;
}

/** Each folder from `root` down to `target` is a real folder no one else can write. */
async function safeFolders(root: string, target: string, verified?: Set<string>) {
  let at = root;
  for (const part of ['', ...path.relative(root, target).split(path.sep).filter(Boolean)]) {
    at = part ? path.join(at, part) : at;
    if (verified?.has(at)) continue;
    const found = await lstat(at);
    if (found.isSymbolicLink() || !found.isDirectory()) throw unsafe(`Not a folder: ${at}`);
    if (found.mode & 0o022) throw unsafe(`Folder writable by others: ${at}`);
    verified?.add(at);
  }
}

type BufferPair = [Buffer, Buffer];
const allocBuffers = (bytes: number): BufferPair => [Buffer.allocUnsafe(bytes), Buffer.allocUnsafe(bytes)];
const readChunk = (handle: FileHandle, buffer: Buffer, size: number) => {
  const req = handle.read(buffer, 0, size, null);
  req.catch(() => {});
  return req;
};

/** A pinned file verified in fixed-size chunks on one open FD (never reading whole multi-MB payloads into RAM),
 * overlapping the next read with SHA-256 hashing while keeping exact FD-bound TOCTOU and pin invariants. */
async function verifyPinned(file: string, pin: FilePin, bundledMode: number = pin.mode, check: () => void = () => {}, buffers?: BufferPair): Promise<number> {
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW).catch(error => {
    throw error.code === 'ELOOP' ? unsafe(`A link where a file is pinned: ${file}`) : error;
  });
  let pendingRead: Promise<{bytesRead: number}> | undefined;
  try {
    const before = await handle.stat();
    if (!before.isFile() || before.nlink !== 1 || before.mode & 0o022) throw unsafe(`Unsafe file: ${file}`);
    if (before.size > MAX_FILE) throw integrity(`Over 512 MiB: ${file}`);
    const mode = before.mode & 0o7777;
    if (before.size !== pin.size || (mode !== pin.mode && mode !== bundledMode)) {
      throw integrity(`Size or mode differs from its pin: ${file}`);
    }
    const hash = createHash('sha256');
    let [cur, next] = buffers ?? allocBuffers(Math.min(STREAM_CHUNK_BYTES, Math.max(1, before.size + 1)));
    const readSize = Math.min(cur.length, STREAM_CHUNK_BYTES);
    pendingRead = readChunk(handle, cur, readSize);
    let total = 0;
    for (;;) {
      check();
      const {bytesRead} = await pendingRead;
      pendingRead = undefined;
      if (!bytesRead) break;
      total += bytesRead;
      if (total > before.size) throw unsafe(`Changed while read: ${file}`);
      pendingRead = readChunk(handle, next, readSize);
      hash.update(cur.subarray(0, bytesRead));
      [cur, next] = [next, cur];
    }
    const after = await handle.stat();
    if (after.size !== before.size || after.mtimeMs !== before.mtimeMs || total !== before.size) throw unsafe(`Changed while read: ${file}`);
    if (hash.digest('hex') !== pin.sha256) throw integrity(`Hash differs from its pin: ${file}`);
    return total;
  } finally {
    if (pendingRead) await pendingRead.catch(() => {});
    await handle.close();
  }
}
function verifyBundled(file: string, pin: FilePin, check: () => void = () => {}, buffers?: BufferPair) {
  // Assembly makes the signed seed readable for every user. Frozen source inputs still use the private pin modes.
  return verifyPinned(file, pin, pin.mode === 0o700 ? 0o755 : 0o644, check, buffers);
}

/** Runs `work` over `files` largest-first with bounded concurrency and reusable double buffers; `check()` aborts win
 * over per-file failures so shutdown stops every worker immediately without falling through. */
async function runFilePool(files: FilePin[], concurrency: number, check: () => void,
  work: (pin: FilePin, buffers: BufferPair, check: () => void) => Promise<void>) {
  if (!files.length) return;
  files.sort((a, b) => b.size - a.size);
  let cursor = 0, failed: unknown, aborted = false, abortError: unknown;
  const workerCheck = () => {
    if (aborted) throw abortError;
    try {
      check();
    } catch (error) {
      aborted = true;
      abortError = error;
      throw error;
    }
    if (failed) throw failed;
  };
  await Promise.all(Array.from({length: Math.min(concurrency, files.length)}, async () => {
    const buffers = allocBuffers(STREAM_CHUNK_BYTES);
    while (!failed && !aborted && cursor < files.length) {
      const pin = files[cursor++]!;
      try {
        workerCheck();
        await work(pin, buffers, workerCheck);
      } catch (error) {
        failed ??= error;
        return;
      }
    }
  }));
  if (aborted) throw abortError;
  if (failed) throw failed;
}

/** Whether `generation` under `groupHome` holds every pinned file, matching, verified with bounded concurrency
 * and fixed-size streaming buffers (never allocating whole-file Buffers into daemon RSS). */
async function matches(groupHome: string, generation: string, group: SeedGroup, check: () => void): Promise<boolean> {
  let aborted = false, abortError: unknown;
  const guardedCheck = () => {
    if (aborted) throw abortError;
    try {
      check();
    } catch (error) {
      aborted = true;
      abortError = error;
      throw error;
    }
  };
  try {
    const files: FilePin[] = [];
    for (const pin of group.files) {
      guardedCheck();
      const at = path.join(groupHome, generation, pin.path);
      if (pin.type === 'directory') {
        const found = await lstat(at);
        if (found.isSymbolicLink() || !found.isDirectory()) return false;
      } else files.push(pin);
    }
    await runFilePool(files, VERIFY_CONCURRENCY, guardedCheck, async (pin, buffers, workerCheck) => {
      await verifyPinned(path.join(groupHome, generation, pin.path), pin, pin.mode, workerCheck, buffers);
    });
    return true;
  } catch {
    if (aborted) throw abortError;
    return false;
  }
}

async function syncFolder(folder: string) {
  const handle = await open(folder, constants.O_RDONLY);
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

/** Writes `data` to a new file (create-exclusive, no-follow) with `mode`, synced. */
async function writeNew(file: string, data: Buffer | string, mode: number) {
  const handle = await open(file, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, mode);
  try {
    await handle.writeFile(data);
    await handle.chmod(mode);
    await handle.sync();
  } finally {
    await handle.close();
  }
}

type FileHandle = Awaited<ReturnType<typeof open>>;

async function writeAll(target: FileHandle, buffer: Buffer, length: number, targetFile: string) {
  for (let written = 0; written < length;) {
    const part = await target.write(buffer, written, length - written);
    if (!part.bytesWritten) throw unsafe(`Could not write: ${targetFile}`);
    written += part.bytesWritten;
  }
}

/** Copies a pinned source file into staging while hashing the same bytes: double-buffered fixed-size streaming
 * overlaps the next source read with SHA-256 hashing and the staged write. When `pendingSync` is supplied, the
 * open target FD is returned there so the caller can flush all staged files in one batched `fsync` pass before
 * closing and syncing folders. Throws before publication if the source is unsafe or differs from its pin. */
async function copyPinned(sourceFile: string, targetFile: string, pin: FilePin, bundledMode: number = pin.mode, check: () => void = () => {},
  buffers?: BufferPair, pendingSync?: FileHandle[]): Promise<string> {
  const source = await open(sourceFile, constants.O_RDONLY | constants.O_NOFOLLOW).catch(error => {
    throw error.code === 'ELOOP' ? unsafe(`A link where a file is pinned: ${sourceFile}`) : error;
  });
  let target: FileHandle | undefined, pendingRead: Promise<{bytesRead: number}> | undefined, pendingWrite: Promise<void> | undefined;
  try {
    const before = await source.stat();
    if (!before.isFile() || before.nlink !== 1 || before.mode & 0o022) throw unsafe(`Unsafe file: ${sourceFile}`);
    if (before.size > MAX_FILE) throw integrity(`Over 512 MiB: ${sourceFile}`);
    const mode = before.mode & 0o7777;
    if (before.size !== pin.size || (mode !== pin.mode && mode !== bundledMode)) throw integrity(`Size or mode differs from its pin: ${sourceFile}`);
    target = await open(targetFile, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, pin.mode);
    const hash = createHash('sha256');
    let [cur, next] = buffers ?? allocBuffers(Math.min(STREAM_CHUNK_BYTES, Math.max(1, before.size + 1)));
    const readSize = Math.min(cur.length, STREAM_CHUNK_BYTES);
    pendingRead = readChunk(source, cur, readSize);
    let total = 0;
    for (;;) {
      check();
      const {bytesRead} = await pendingRead;
      pendingRead = undefined;
      if (!bytesRead) break;
      total += bytesRead;
      if (total > before.size) throw unsafe(`Changed while read: ${sourceFile}`);
      pendingRead = readChunk(source, next, readSize);
      pendingWrite = writeAll(target, cur, bytesRead, targetFile);
      pendingWrite.catch(() => {});
      hash.update(cur.subarray(0, bytesRead));
      await pendingWrite;
      pendingWrite = undefined;
      [cur, next] = [next, cur];
    }
    const after = await source.stat();
    if (after.size !== before.size || after.mtimeMs !== before.mtimeMs || total !== before.size) throw unsafe(`Changed while read: ${sourceFile}`);
    const digest = hash.digest('hex');
    if (digest !== pin.sha256) throw integrity(`Hash differs from its pin: ${sourceFile}`);
    await target.chmod(pin.mode);
    if (pendingSync) {
      pendingSync.push(target);
      target = undefined;
    } else {
      await target.sync();
    }
    return digest;
  } finally {
    if (pendingRead) await pendingRead.catch(() => {});
    if (pendingWrite) await pendingWrite.catch(() => {});
    await target?.close().catch(() => {});
    await source.close();
  }
}

async function flushPendingSync(handles: FileHandle[]) {
  if (!handles.length) return;
  const batch = handles.splice(0);
  let firstError: unknown;
  try {
    const settled = await Promise.allSettled(batch.map(handle => handle.sync()));
    const rejected = settled.find((item): item is PromiseRejectedResult => item.status === 'rejected');
    if (rejected) firstError = rejected.reason;
  } finally {
    await Promise.all(batch.map(handle => handle.close().catch(() => {})));
  }
  if (firstError !== undefined) throw firstError;
}

/** The home and the whole source checked against the record before anything is written. */
async function checkSource(source: string, home: string, given: unknown, check: () => void) {
  const record = checkRecord(given);

  // The home: a real folder, this user's, 0700.
  check();
  const ownHome = await stat(home);
  if (!ownHome.isDirectory() || (await lstat(home)).isSymbolicLink() || ownHome.uid !== process.getuid?.() || (ownHome.mode & 0o777) !== 0o700) throw unsafe(`Unsafe memory home: ${home}`);

  // 1. The whole source against the record before anything is written: the catalog, the distribution's entries, then
  // each group's files (descriptor hash = the group's key).
  const verifiedSourceFolders = new Set<string>();
  await safeFolders(source, source, verifiedSourceFolders);
  let total = 0;
  const catalogPin = record.entries.find((entry): entry is FilePin => entry.path === 'memory-catalog.json' && entry.type === 'file');
  if (!catalogPin || catalogPin.sha256 !== record.catalogSha256) throw integrity('Bundled catalog differs');
  const entryBuffers = allocBuffers(64 * 1024);
  for (const entry of record.entries) {
    check();
    const at = path.join(source, entry.path);
    await safeFolders(source, entry.type === 'directory' ? at : path.dirname(at), verifiedSourceFolders);
    if (entry.type === 'file') {
      const size = await verifyBundled(at, entry, check, entryBuffers).catch(error => {
        throw entry === catalogPin && error.code === 'AUX_MEMORY_INTEGRITY' ? integrity('Bundled catalog differs') : error;
      });
      total += size;
    }
  }
  // Group contents are checked as they stream into staging. Their pinned sizes are still part of the total budget here,
  // so an impossible record is refused before staging starts.
  for (const group of record.groups) {
    const root = path.join(source, group.sourcePrefix);
    for (const pin of group.files) {
      check();
      const at = path.join(root, pin.path);
      await safeFolders(source, pin.type === 'directory' ? at : path.dirname(at), verifiedSourceFolders);
      if (pin.type === 'file' && (total += pin.size) > MAX_TOTAL) throw integrity('Over 1 GiB in all');
    }
  }

  return record;
}

export async function seedBundledMemory({source, home, record: given, check = () => {}}: {source: string; home: string; record: unknown; check?: () => void}): Promise<SeedResult> {
  if (!path.isAbsolute(source) || !path.isAbsolute(home)) throw unsafe('Fixed disjoint memory source/native home required');
  const inside = (a: string, b: string) => { const relative = path.relative(a, b); return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative)); };
  if (inside(source, home) || inside(home, source)) throw unsafe('Fixed disjoint memory source/native home required');
  // Everything up to the first write: a refusal here has written nothing (`nothingWritten`), so the caller may treat it as
  // a known end rather than work of unknown outcome. Catalog and entry files are fully checked here; group payloads are
  // checked while they stream into staging below.
  const record = await checkSource(source, home, given, check).catch(error => {
    throw Object.assign(error as Error, {nothingWritten: true});
  });

  // 2. Each group: keep a matching CURRENT generation, or stage and validate a new one. The payload is read once: the
  // bytes copied into private staging are the bytes hashed against the record. No staged generation is published until
  // every group that needs one has passed those checks.
  const published: string[] = [], retained: string[] = [];
  type Staged = {group: SeedGroup; groupHome: string; generation: string; staging: string; pointer: string; groupExisted: boolean; kindExisted: boolean; installed?: boolean};
  const staged: Staged[] = [];
  const clearStaged = async (items: Staged[]) => {
    let complete = true;
    for (const item of items) {
      await rm(item.staging, {recursive: true, force: true}).catch(() => { complete = false; });
      await rm(item.pointer, {force: true}).catch(() => { complete = false; });
      if (item.installed) await rm(path.join(item.groupHome, item.generation), {recursive: true, force: true}).catch(() => { complete = false; });
      if (!item.groupExisted) await rmdir(item.groupHome).catch(() => {});
      if (!item.kindExisted) await rmdir(path.dirname(item.groupHome)).catch(() => {});
    }
    return complete;
  };
  try {
    for (const group of record.groups) {
      check();
      const groupHome = path.join(home, group.kind, group.key), kindHome = path.dirname(groupHome);
      const kindExisted = await lstat(kindHome).then(() => true, () => false), groupExisted = await lstat(groupHome).then(() => true, () => false);
      if (groupExisted) {
        await safeFolders(home, groupHome);
        const current = (await readFile(path.join(groupHome, 'CURRENT'), 'utf8').catch(() => '')).trim();
        if (UUID.test(current) && await matches(groupHome, current, group, check)) {
          retained.push(group.kind);
          continue;
        }
      }
      const generation = randomUUID(), staging = path.join(groupHome, `.staging-${generation}`), pointer = path.join(groupHome, `.CURRENT-${generation}`);
      const item: Staged = {group, groupHome, generation, staging, pointer, groupExisted, kindExisted};
      if (kindExisted) await safeFolders(home, kindHome);
      staged.push(item);
      await mkdir(groupHome, {recursive: true, mode: 0o700});
      await safeFolders(home, groupHome);
      await mkdir(staging, {mode: 0o700});
      const digests = new Map<string, string>(), pendingSync: FileHandle[] = [];
      try {
        const files: FilePin[] = [];
        for (const pin of group.files) {
          check();
          if (pin.type === 'directory') await mkdir(path.join(staging, pin.path), {mode: 0o700});
          else files.push(pin);
        }
        await runFilePool(files, COPY_CONCURRENCY, check, async (pin, buffers, workerCheck) => {
          const at = path.join(staging, pin.path);
          const digest = await copyPinned(path.join(source, group.sourcePrefix, pin.path), at, pin, pin.mode === 0o700 ? 0o755 : 0o644, workerCheck, buffers, pendingSync);
          digests.set(pin.path, digest);
          if (pendingSync.length >= SYNC_BATCH_LIMIT) await flushPendingSync(pendingSync);
        });
        check();
        await flushPendingSync(pendingSync);
      } finally {
        await Promise.all(pendingSync.splice(0).map(handle => handle.close().catch(() => {})));
      }
      // The descriptor's content hashes to the group key; because the staged bytes are the hashed bytes, this is checked
      // before anything is published without a second read.
      const descriptor = group.files.find(file => file.path === group.descriptor && file.type === 'file');
      if (!descriptor || digests.get(descriptor.path) !== group.key) {
        throw integrity(`The descriptor is not its group's key: ${group.sourcePrefix}/${group.descriptor}`);
      }
      // Folders deepest first, so each one's entries are durable before its parent is.
      for (const pin of [...group.files].filter(file => file.type === 'directory').sort((a, b) => b.path.length - a.path.length)) await syncFolder(path.join(staging, pin.path));
      await syncFolder(staging);
    }
  } catch (error) {
    if (await clearStaged(staged)) throw Object.assign(error as Error, {nothingWritten: true});
    throw error;
  }

  // 3. Publish each checked generation by rename, then the CURRENT pointer by rename.
  let publishedCount = 0;
  try {
    for (const item of staged) {
      const {group, groupHome, generation, staging, pointer} = item;
      check();
      await rename(staging, path.join(groupHome, generation));
      item.installed = true;
      await syncFolder(groupHome);
      await writeNew(pointer, generation, 0o600);
      check();
      await rename(pointer, path.join(groupHome, 'CURRENT'));
      publishedCount++;
      await syncFolder(groupHome);
      published.push(group.kind);
    }
  } finally {
    if (publishedCount < staged.length) await clearStaged(staged.slice(publishedCount));
  }
  return {format: RESULT_FORMAT, published, retained, authorityGranted: false};
}

/** Where the seeded runtime and model are: the helper program and the model folder the memory index starts with. */
export async function seededHelper(home: string, record: SeedRecord): Promise<{executable: string; modelDir: string}> {
  const generation = async (group: SeedGroup) => {
    const groupHome = path.join(home, group.kind, group.key);
    return path.join(groupHome, (await readFile(path.join(groupHome, 'CURRENT'), 'utf8')).trim());
  };
  const [models, runtimes] = record.groups;
  const runtime = JSON.parse((await readFile(path.join(await generation(runtimes!), 'runtime.json'), 'utf8'))) as {executable?: string};
  return {executable: path.join(await generation(runtimes!), runtime.executable ?? 'aux-memory'), modelDir: await generation(models!)};
}
