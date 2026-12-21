/* See THIRD_PARTY.md for applicable source credits. */
import {realpathSync, statSync, watch} from 'node:fs';
import {appendFile, mkdir, readFile, realpath, rename, stat, writeFile} from 'node:fs/promises';
import path from 'node:path';
import {eachJsonLine, keptWhileUsed, pause, statOf} from './files.mjs';
import {ACP_TOOLS, FILE_READERS, acp, readerOf} from './readers/index.mjs';

const POSITIVE_EVENT_ID = /^[1-9][0-9]*$/;
const isPositiveId = value => typeof value === 'string' && POSITIVE_EVENT_ID.test(value);
const maxEventId = (a, b) => !isPositiveId(a) ? (isPositiveId(b) ? b : undefined) : !isPositiveId(b) ? a : (BigInt(b) > BigInt(a) ? b : a);
function parseCursor(raw) {
  if (!raw || typeof raw !== 'object' || !isPositiveId(raw.eventId)) return undefined;
  if (raw.deviceUuid !== null && raw.deviceUuid !== undefined && (typeof raw.deviceUuid !== 'string' || !raw.deviceUuid)) return undefined;
  return {eventId: raw.eventId, deviceUuid: raw.deviceUuid ?? null};
}
function nativeWatchFs() {
  try {
    const utilities = process._linkedBinding?.('aux_macos_utilities_builtin');
    return typeof utilities?.watchFs === 'function' ? utilities.watchFs.bind(utilities) : undefined;
  } catch {
    return undefined;
  }
}
const stripTrailingSlash = p => p.length > 1 && p.endsWith('/') ? p.slice(0, -1) : p;
const matchesCanonicalTarget = (eventPath, target) => target === '/' ? eventPath.startsWith('/') : eventPath === target || eventPath.startsWith(`${target}/`);

/** The catalog's file: JSON lines, `{version, folders}` first, then each store `{id, tool, store}` and each of its
 * entries `{store, entry}`, so a catalog of thousands of sessions is written and read a line at a time. An entry that
 * changed later is added at the end (a later line for a session stands over an earlier one), so a tool's write costs the
 * catalog a line, not the whole file; the file is written whole again once those lines outgrow it. */
const VERSION = 2;
const SETTLE_MS = 1500;
/** Transcripts read lately, kept for the reads that follow (a preview paged, then Continue) while they go on: up to this
 * many sessions', each its latest read, and none past a minute without a read. */
const KEPT_READS = 4, KEPT_READ_MS = 60_000;

export const TOOL_IDS = Object.freeze(['claude', 'codex', 't3', 'opencode', 'cursor', 'grok', 'droid', 'pi', 'muse', ...ACP_TOOLS]);
export const labelOf = tool => FILE_READERS.find(reader => reader.tool === tool)?.label ?? acp.labels[tool] ?? tool;
export const providerOf = tool => FILE_READERS.find(reader => reader.tool === tool)?.provider ?? acp.providers[tool];

/** The nearest repository root at or above `folder`, or null if none. `cache` deduplicates ancestor checks within a pass. */
async function repoAtOrAbove(folder, cache) {
  const existing = cache?.get(folder);
  if (existing) return existing;
  const resolve = (async () => {
    const git = path.join(folder, '.git'), found = await stat(git).catch(() => undefined);
    if (found?.isDirectory()) return {key: folder, root: folder};
    if (found?.isFile()) {
      const pointer = /^gitdir:\s*(.+)$/m.exec(await readFile(git, 'utf8').catch(() => ''))?.[1]?.trim();
      const gitDir = pointer && path.resolve(folder, pointer);
      const common = gitDir && (await readFile(path.join(gitDir, 'commondir'), 'utf8').catch(() => '')).trim();
      const main = common ? path.dirname(path.resolve(gitDir, common)) : undefined;
      return {key: main ? await realpath(main).catch(() => main) : folder, root: folder};
    }
    const parent = path.dirname(folder);
    return parent === folder ? null : repoAtOrAbove(parent, cache);
  })();
  cache?.set(folder, resolve);
  return resolve;
}

/** The folder a session's rows group under: the repository root of `cwd` by its real path, a worktree's being its main
 * repository's (`.git` file → `gitdir` → `commondir`); a folder that isn't a repository is itself; one gone is as given. */
export async function folderOf(cwd, repoCache) {
  if (!cwd || !path.isAbsolute(cwd)) return {key: cwd || '', root: cwd || ''};
  let real;
  try { real = await realpath(cwd); } catch { return {key: path.resolve(cwd), root: path.resolve(cwd)}; }
  return (await repoAtOrAbove(real, repoCache)) ?? {key: real, root: real};
}

/** Whether two entries are the same as the catalog's file keeps them: as JSON, where a key whose value is undefined is no
 * key and a number that isn't finite is null. */
function sameEntry(a, b) {
  if (a === b) return true;
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return typeof a === 'number' && typeof b === 'number' && !Number.isFinite(a) && !Number.isFinite(b);
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  const keys = Object.keys(a).filter(key => a[key] !== undefined);
  return keys.length === Object.keys(b).filter(key => b[key] !== undefined).length && keys.every(key => sameEntry(a[key], b[key]));
}

/** `entry`, holding one string where its title is its first prompt (as a Codex thread's often is) rather than two. */
function sharing(entry) {
  if (typeof entry.title === 'string' && entry.title === entry.firstPrompt) entry.title = entry.firstPrompt;
  return entry;
}

const matches = (row, words) => words.every(word => row.nativeId.toLowerCase().startsWith(word)
  || [row.title, row.firstPrompt, row.cwd, row.branch, row.label].some(field => typeof field === 'string' && field.toLowerCase().includes(word)));

/**
 * `ctx()` → the readers' context (`{home, env, runRoot, auxLogins}`); `agentOf(tool)` → an ACP agent's `{file, args, env,
 * auth}` while it is here; `cacheFile` the catalog's file in the daemon's cache home; `changed()` is told when rows change.
 */
/** A title as a list shows it: its first line with words in it. */
const lineOf = text => typeof text === 'string' ? text.split('\n').map(line => line.trim()).find(Boolean) ?? '' : '';

export function createCatalog({ctx, agentOf, cacheFile, changed = () => {}, log = {}, watchFs = nativeWatchFs()}) {
  const useWatchFs = typeof watchFs === 'function' ? watchFs : undefined;
  const cursorFile = `${cacheFile}.cursors.json`;
  /** Each store: `{id, tool, reader, store, entries: Map<nativeId, Entry>, error?}`. */
  const stores = new Map(), discoveryErrors = new Map();
  const folders = new Map(), reads = keptWhileUsed(KEPT_READ_MS), watchers = new Map(), pending = new Map(), afterScan = new Set();
  const savedCursors = new Map(), seenCursors = new Map();
  let scanning = null, scannedAt = 0, loaded = null, rows = [], byKey = new Map(), saving = Promise.resolve(), cursorSaving = Promise.resolve();
  let indexing = null, queuedIndex = null;
  /** The catalog's file as this run last wrote it whole (its bytes, the stores it holds; none yet, so a run's first save
   * is whole, whatever an earlier run added or left cut short) and the bytes of entries added to it since; and whether a
   * folder was found that it doesn't hold. */
  let written = {bytes: 0, stores: new Set(), added: 0}, foldersAdded = false;
  /** Rebuilds rows serially while coalescing concurrent triggers into one follow-up pass, so N stores finishing together
   * run at most two builds instead of N+1 while still guaranteeing every caller sees its store reflected on resolve. */
  const runIndex = () => {
    indexing = index().finally(() => {
      if (queuedIndex) {
        const next = queuedIndex;
        queuedIndex = null;
        runIndex().then(next.resolve, next.reject);
      } else {
        indexing = null;
      }
    });
    return indexing;
  };
  const reindex = () => {
    if (!indexing) return runIndex();
    return (queuedIndex ??= Promise.withResolvers()).promise;
  };

  async function loadCursors() {
    if (!useWatchFs) return;
    try {
      const parsed = JSON.parse(await readFile(cursorFile, 'utf8'));
      if (parsed?.version !== 1 || !parsed.stores || typeof parsed.stores !== 'object') return;
      for (const [id, raw] of Object.entries(parsed.stores)) {
        const cursor = parseCursor(raw);
        if (cursor) savedCursors.set(id, cursor);
      }
    } catch {}
  }
  const writeCursors = () => {
    const payload = JSON.stringify({version: 1, stores: Object.fromEntries(savedCursors)});
    return cursorSaving = cursorSaving.then(async () => {
      await mkdir(path.dirname(cursorFile), {recursive: true});
      const temporary = `${cursorFile}.${process.pid}.tmp`;
      await writeFile(temporary, payload, {mode: 0o600});
      await rename(temporary, cursorFile);
    }, async () => {
      await mkdir(path.dirname(cursorFile), {recursive: true});
      const temporary = `${cursorFile}.${process.pid}.tmp`;
      await writeFile(temporary, payload, {mode: 0o600});
      await rename(temporary, cursorFile);
    }).catch(() => {});
  };
  const commitCursor = (id, cursor) => {
    if (!useWatchFs || !cursor || !isPositiveId(cursor.eventId)) return Promise.resolve();
    const prev = savedCursors.get(id);
    if (prev && prev.deviceUuid === cursor.deviceUuid && BigInt(cursor.eventId) <= BigInt(prev.eventId)) return Promise.resolve();
    savedCursors.set(id, {...cursor});
    return writeCursors();
  };
  const currentCursorOf = id => {
    const seen = seenCursors.get(id);
    if (seen) return {...seen};
    const active = watchers.get(id);
    const eid = active?.handle?.currentEventId?.();
    return isPositiveId(eid) ? {eventId: eid, deviceUuid: active.handle.deviceUuid ?? null} : undefined;
  };

  async function load() {
    await loadCursors();
    if (!await statOf(cacheFile)) return;
    let current = false;
    await eachJsonLine(cacheFile, (record, index) => {
      if (index === 0) {
        current = record.version === VERSION;
        if (current) for (const [cwd, folder] of Object.entries(record.folders ?? {})) folders.set(cwd, folder);
        return current;
      }
      if (record.entry) return void stores.get(record.store)?.entries.set(record.entry.nativeId, sharing(record.entry));
      const reader = readerOf(record.tool);
      if (reader && record.store) stores.set(record.id, {id: record.id, tool: record.tool, reader, store: record.store, entries: new Map()});
    });
    if (current) await reindex();
  }
  async function save() {
    foldersAdded = false;
    const lines = [JSON.stringify({version: VERSION, folders: Object.fromEntries(folders)})], saved = new Set();
    for (const {id, tool, store, entries} of stores.values()) {
      saved.add(id);
      lines.push(JSON.stringify({id, tool, store}));
      for (const entry of entries.values()) {
        lines.push(JSON.stringify({store: id, entry}));
        await pause();
      }
    }
    await mkdir(path.dirname(cacheFile), {recursive: true});
    const temporary = `${cacheFile}.${process.pid}.tmp`, text = `${lines.join('\n')}\n`;
    await writeFile(temporary, text, {mode: 0o600});
    await rename(temporary, cacheFile);
    written = {bytes: Buffer.byteLength(text), stores: saved, added: 0};
  }
  /** `changed` (`[storeId, entry]`) added at the end of the catalog's file, where that stands for the catalog as it is: the
   * file holds their stores and every folder, and isn't outgrown by what was added; else the catalog written whole. */
  async function saveChanged(changed) {
    if (!changed || foldersAdded || !written.bytes || changed.some(([id]) => !written.stores.has(id))) return save();
    const text = changed.map(([store, entry]) => `${JSON.stringify({store, entry})}\n`).join(''), bytes = Buffer.byteLength(text), whole = written.bytes;
    if (written.added + bytes > whole) return save();
    // An append cut short leaves a line that isn't JSON, which a load skips: the save after one that failed is whole.
    written.bytes = 0;
    await appendFile(cacheFile, text, {mode: 0o600});
    Object.assign(written, {bytes: whole, added: written.added + bytes});
  }
  /** The catalog saved (`changed`: only these entries changed, else any of it), one save after another (they share the
   * file and a temporary one). */
  const persist = changed => (saving = saving.then(() => saveChanged(changed), () => saveChanged(changed)));

  /** One store's sessions read again from the tool's own index: `{changed, removed}`, the entries that are new or not as
   * they were (one listed as it was stays the object it was) and whether any session left. */
  async function listStore(held, agent) {
    const known = held.entries;
    if (held.reader === acp) agent ??= await agentOf(held.tool);
    const listed = held.reader === acp
      ? (agent ? await acp.list(held.tool, agent, ctx()) : [])
      : await held.reader.list(held.store, {...ctx(), known});
    const entries = new Map(), changed = [];
    for (const entry of listed) {
      const was = known.get(entry.nativeId), kept = was && sameEntry(was, entry) ? was : sharing(entry);
      if (kept !== was) changed.push(kept);
      entries.set(entry.nativeId, kept);
    }
    held.entries = entries;
    delete held.error;
    return {changed, removed: [...known.keys()].some(id => !entries.has(id))};
  }
  // Discovery can fail before a store exists. Retain the last good list for
  // that tool and let the others finish before reporting the scan as ready.
  function discoveryFailed(tool, error) {
    const reason = String(error?.message ?? error);
    discoveryErrors.set(tool, reason);
    log.warn?.('[native-sessions] discovery failed', tool, reason);
  }

  /** Every store of every tool, listed; a tool that fails keeps its last list and says why. Each store's sessions show as
   * soon as it is listed: a tool whose files are slow to open the first time doesn't hold the others back. */
  async function scanAll() {
    discoveryErrors.clear();
    const seen = new Set(), scanSnapshots = new Map();
    await Promise.all([...FILE_READERS.map(async reader => {
      let found;
      try { found = await reader.stores(ctx()); } catch (error) { return discoveryFailed(reader.tool, error); }
      await Promise.all(found.map(async store => {
        const id = `${reader.tool}:${store.id}`;
        seen.add(id);
        const held = stores.get(id) ?? {id, tool: reader.tool, reader, entries: new Map()};
        held.store = store;
        stores.set(id, held);
        const cursorSnap = useWatchFs && watchers.has(id) ? currentCursorOf(id) : undefined;
        try {
          await listStore(held);
          if (cursorSnap) scanSnapshots.set(id, cursorSnap);
        } catch (error) {
          held.error = String(error?.message ?? error);
          log.warn?.('[native-sessions] list failed', id, held.error);
        }
        await reindex();
        changed([id]);
      }));
    }), ...ACP_TOOLS.map(async tool => {
      const id = `${tool}:acp`;
      let agent;
      // The ACP agents are detected in one pass: its failure is said for those with sessions here, never for tools this
      // Mac may not have.
      try { agent = await agentOf(tool); } catch (error) {
        if (stores.has(id)) return discoveryFailed(tool, error);
        return log.warn?.('[native-sessions] discovery failed', tool, error?.message);
      }
      if (!agent) return;
      seen.add(id);
      const held = stores.get(id) ?? {id, tool, reader: acp, store: {id: 'acp', root: ''}, entries: new Map()};
      stores.set(id, held);
      try { await listStore(held, agent); } catch (error) { held.error = String(error?.message ?? error); }
      await reindex();
      changed([id]);
    })]);
    let pruned = false, cursorsChanged = false;
    for (const [id, held] of stores) if (!seen.has(id) && !discoveryErrors.has(held.tool)) {
      stores.delete(id);
      seenCursors.delete(id);
      if (savedCursors.delete(id)) cursorsChanged = true;
      pruned = true;
    }
    if (pruned || !seen.size) await reindex();
    scannedAt = Date.now();
    watchStores();
    let persisted = true;
    await persist().catch(error => {
      persisted = false;
      log.warn?.('[native-sessions] the catalog was not saved', error?.message);
    });
    if (useWatchFs && persisted) {
      for (const [id, snap] of scanSnapshots) {
        const prev = savedCursors.get(id);
        if (!prev || prev.deviceUuid !== snap.deviceUuid || BigInt(snap.eventId) > BigInt(prev.eventId)) {
          savedCursors.set(id, {...snap});
          cursorsChanged = true;
        }
      }
      if (cursorsChanged) await writeCursors();
    }
    changed();
  }

  /** The rows the catalog shows, from every store's entries. */
  async function index() {
    const claimed = new Set(), all = [];
    for (const held of stores.values()) for (const entry of held.entries.values()) {
      if (entry.via === 't3' && entry.points) claimed.add(`${entry.points.tool}:${entry.points.nativeId}`);
    }
    const missingCwds = new Set();
    for (const held of stores.values()) for (const entry of held.entries.values()) {
      if (!entry.aux && !entry.parentId && !folders.has(entry.cwd)) missingCwds.add(entry.cwd);
    }
    if (missingCwds.size) {
      const pendingCwds = [...missingCwds], repoCache = new Map();
      let cursor = 0;
      await Promise.all(Array.from({length: Math.min(8, pendingCwds.length)}, async () => {
        while (cursor < pendingCwds.length) {
          const cwd = pendingCwds[cursor++];
          folders.set(cwd, await folderOf(cwd, repoCache));
          foldersAdded = true;
        }
      }));
    }
    const next = new Map();
    for (const held of stores.values()) for (const entry of held.entries.values()) {
      await pause();
      if (entry.aux || entry.parentId) continue;
      const tool = entry.points?.tool ?? held.tool, nativeId = entry.points?.nativeId ?? entry.nativeId, key = `${tool}:${nativeId}`;
      /* See THIRD_PARTY.md for applicable source credits. */
      if (!entry.via && claimed.has(key)) continue;
      if (!entry.via && next.has(key)) continue;
      let folder = folders.get(entry.cwd);
      if (!folder) {
        folders.set(entry.cwd, folder = await folderOf(entry.cwd));
        foldersAdded = true;
      }
      next.set(key, rowOf(held, entry, {key, tool, nativeId, folder}));
    }
    all.push(...next.values());
    rows = all.sort((a, b) => b.lastActive - a.lastActive);
    byKey = next;
  }
  /** Each entry's row as last built, and what it was built from beside the entry, so a build of the rows after a tool's
   * write makes rows only for the entries that changed (one listed as it was is the same object). */
  const built = new WeakMap();
  function rowOf(held, entry, {key, tool, nativeId, folder}) {
    const last = built.get(entry);
    if (last?.held === held && last.login === held.store.login && last.folder === folder && last.key === key) return last.row;
    const row = {key, tool, nativeId, title: lineOf(entry.title) || lineOf(entry.firstPrompt) || labelOf(tool), ...entry.firstPrompt ? {firstPrompt: entry.firstPrompt} : {},
      cwd: entry.cwd ?? '', folderKey: folder.key, root: folder.root, ...entry.branch ? {branch: entry.branch} : {}, created: Math.round(entry.created ?? entry.lastActive ?? 0),
      lastActive: Math.round(entry.lastActive ?? entry.created ?? 0), turns: entry.turns ?? 0, ...entry.model ? {model: entry.model} : {}, ...entry.via ? {via: entry.via} : {},
      ...held.store.login ? {login: held.store.login} : {}, label: labelOf(tool), storeId: held.id,
      ...entry.via ? {threadId: entry.nativeId} : {}, ...held.tool === 't3' && !entry.points && entry.data?.tool ? {runsOn: entry.data.tool} : {}};
    built.set(entry, {row, held, login: held.store.login, folder, key});
    return row;
  }

  /** Resolves a store's watch targets into unique existing directories for FSEvents and canonical path matchers. */
  function resolveNativeTargets(targets) {
    const dirs = [], seenDirs = new Set(), matchers = [], seenMatchers = new Set();
    const addDir = dir => {
      try {
        const real = stripTrailingSlash(realpathSync(dir));
        if (!seenDirs.has(real)) { seenDirs.add(real); dirs.push(real); }
        return real;
      } catch {
        return undefined;
      }
    };
    const addMatcher = target => {
      const normalized = stripTrailingSlash(target);
      if (!seenMatchers.has(normalized)) { seenMatchers.add(normalized); matchers.push(normalized); }
    };
    for (const target of targets) {
      const info = statSync(target, {throwIfNoEntry: false});
      if (info?.isDirectory()) {
        const real = addDir(target);
        if (real) addMatcher(real);
        continue;
      }
      const parentReal = addDir(path.dirname(target));
      if (parentReal) addMatcher(path.join(parentReal, path.basename(target)));
      if (info?.isFile()) {
        try {
          const realFile = stripTrailingSlash(realpathSync(target));
          if (!seenMatchers.has(realFile)) {
            addDir(path.dirname(realFile));
            addMatcher(realFile);
          }
        } catch {}
      }
    }
    return {dirs, matchers};
  }

  function watchStoreNative(id, targets) {
    const {dirs, matchers} = resolveNativeTargets(targets);
    const targetsKey = targets.join('\0');
    if (!dirs.length) return {id, targetsKey, needsSettle: false, close() {}};
    const saved = savedCursors.get(id);
    let handle, stopped = false;
    try {
      handle = useWatchFs(dirs, {
        ...saved ? {sinceWhen: saved.eventId, ...saved.deviceUuid ? {expectedDeviceUuid: saved.deviceUuid} : {}} : {},
        latencyMs: 100, fileEvents: true, watchRoot: true, persistent: false,
      }, batch => {
        if (stopped) return;
        if (isPositiveId(batch.lastEventId)) {
          const nextId = maxEventId(seenCursors.get(id)?.eventId, batch.lastEventId) ?? batch.lastEventId;
          seenCursors.set(id, {eventId: nextId, deviceUuid: batch.deviceUuid ?? handle?.deviceUuid ?? null});
        }
        const relevant = batch.mustRescan || batch.events.some(ev =>
          ev.mustScanSubDirs || ev.rootChanged || matchers.some(target => matchesCanonicalTarget(ev.path, target)));
        if (relevant) settle(id);
      });
    } catch {
      return {id, targetsKey, needsSettle: true, close() {}};
    }
    const initialId = handle.currentEventId();
    if (isPositiveId(initialId)) {
      seenCursors.set(id, {eventId: maxEventId(seenCursors.get(id)?.eventId, initialId) ?? initialId, deviceUuid: handle.deviceUuid ?? null});
    }
    return {
      id, targetsKey, handle,
      needsSettle: !handle.resumed || handle.deviceUuidMismatch,
      close() {
        stopped = true;
        handle.stop();
      },
    };
  }

  /** Watches each store's paths; a change lists that store again once it settles. When dedicated native FSEvents
   * streams are available, each store owns its own resumable stream and adding or removing one never disrupts another.
   * On the fallback `fs.watch` path, libuv shares one FSEvents stream per thread and resets it from "now" whenever a
   * directory watch is added or closed, so every watched store catches up after watches change. */
  function watchStores() {
    if (useWatchFs) {
      const wanted = new Map();
      for (const held of stores.values()) {
        const targets = held.reader.watch?.(held.store) ?? [];
        if (targets.length) wanted.set(held.id, targets);
      }
      for (const [id, watcher] of watchers) {
        const targets = wanted.get(id);
        if (!targets || watcher.targetsKey !== targets.join('\0')) {
          watcher.close();
          watchers.delete(id);
          seenCursors.delete(id);
        }
      }
      for (const [id, targets] of wanted) {
        if (watchers.has(id)) continue;
        const watcher = watchStoreNative(id, targets);
        watchers.set(id, watcher);
        if (watcher.needsSettle) settle(id);
      }
      return;
    }
    const wanted = new Map();
    for (const held of stores.values()) for (const target of held.reader.watch?.(held.store) ?? []) wanted.set(`${held.id}\0${target}`, {held, target});
    let moved = false;
    for (const [key, watcher] of watchers) if (!wanted.has(key)) { watcher.close(); watchers.delete(key); moved = true; }
    for (const [key, {held, target}] of wanted) if (!watchers.has(key)) { watchers.set(key, watchTarget(held.id, target)); moved = true; }
    if (moved) catchUp();
  }
  /** Every watched store listed again once its watches have settled. */
  const catchUp = () => { for (const id of new Set([...watchers.values()].map(watcher => watcher.id))) settle(id); };

  /** A watch of a store's file or folder: of it, where a write shows (a database's WAL is written in place, which only a
   * watch of the file itself sees), and of the folder holding it, where its making, removal or replacement shows, so a
   * file made after the watch began (a tool that starts makes its WAL anew) is watched as it is now. */
  function watchTarget(id, target) {
    let own, armed;
    /** Watches the target as it is now; whether a watch was opened or closed. */
    const arm = () => {
      const ino = statSync(target, {throwIfNoEntry: false})?.ino;
      if (own && ino === armed) return false;
      const had = !!own;
      own?.close();
      [own, armed] = [undefined, ino];
      if (ino === undefined) return had;
      try {
        const watcher = watch(target, {recursive: true, persistent: false}, () => settle(id));
        watcher.on('error', () => { watcher.close(); if (own === watcher) own = undefined; });
        own = watcher;
      } catch {}
      return had || !!own;
    };
    const unfollow = onFolderEntry(target, () => { if (arm()) catchUp(); else settle(id); });
    arm();
    return {id, close() { own?.close(); unfollow(); }};
  }
  /** Each folder holding a watched target, watched once for all its targets: `{watcher, names: Map<name, Set<listener>>}`
   * (a directory watch more is the shared stream started anew). */
  const folderWatches = new Map();
  /** `listener` told of each change to the entry `target` names in its folder; returns what stops it. */
  function onFolderEntry(target, listener) {
    const folder = path.dirname(target), name = path.basename(target);
    let held = folderWatches.get(folder);
    if (!held) {
      folderWatches.set(folder, held = {names: new Map()});
      try {
        held.watcher = watch(folder, {persistent: false}, (_event, changed) => { for (const each of held.names.get(changed) ?? []) each(); });
        held.watcher.on('error', () => held.watcher.close());
      } catch {}
    }
    const listeners = held.names.get(name) ?? new Set();
    held.names.set(name, listeners.add(listener));
    return () => {
      listeners.delete(listener);
      if (!listeners.size) held.names.delete(name);
      if (held.names.size) return;
      held.watcher?.close();
      folderWatches.delete(folder);
    };
  }
  function settle(id) {
    clearTimeout(pending.get(id));
    pending.set(id, setTimeout(async () => {
      pending.delete(id);
      const held = stores.get(id);
      if (!held) return;
      // A scan lists each store once; one under way may have listed this one before the change, so it is listed after.
      if (scanning) return void afterScan.add(id);
      const cursorSnap = useWatchFs ? currentCursorOf(id) : undefined;
      const failed = held.error;
      let listed;
      try { listed = await listStore(held); } catch (error) { held.error = String(error?.message ?? error); }
      log.debug?.('[native-sessions] listed', id, listed ? {changed: listed.changed.length, removed: listed.removed} : {error: held.error});
      // A store listed as it was (a write that changed no session, as a tool's own bookkeeping) changes nothing here.
      if (listed && !listed.changed.length && !listed.removed) {
        if (cursorSnap) await commitCursor(id, cursorSnap);
        if (failed !== undefined) changed([id]);
        return;
      }
      if (listed) {
        await reindex();
        let persisted = true;
        await persist(listed.removed ? undefined : listed.changed.map(entry => [id, entry])).catch(() => { persisted = false; });
        if (persisted && cursorSnap) await commitCursor(id, cursorSnap);
      }
      changed([id], listed && !listed.removed ? new Set(listed.changed.map(entry => entry.nativeId)) : undefined);
    }, SETTLE_MS).unref?.());
  }

  /** The store and entry behind `key`: the native session itself where its tool's store has it (a T3 thread's too), else
   * the entry that lists it (a T3 thread whose native session isn't here). */
  function locate(key) {
    const row = byKey.get(key), at = key.indexOf(':'), tool = key.slice(0, at), nativeId = key.slice(at + 1);
    for (const held of stores.values()) {
      const entry = held.tool === tool && held.entries.get(nativeId);
      if (entry && !entry.via) return {held, entry, row};
    }
    const held = row && stores.get(row.storeId), entry = held?.entries.get(row.threadId ?? nativeId);
    return entry ? {held, entry, row} : undefined;
  }

  async function readEntry(held, entry) {
    if (held.reader === acp) {
      const agent = await agentOf(held.tool);
      if (!agent) throw Error(`${labelOf(held.tool)} is not available on this Mac.`);
      return acp.read(held.tool, entry, agent);
    }
    return held.reader.read(entry, held.store, ctx());
  }

  return {
    /** `{state, tools, rows}`: the catalog as it stands, and whether a scan is running. The first call (and `refresh`)
     * starts one; its end is told through `changed`. */
    async scan({refresh = false} = {}) {
      await this.ready();
      if (!scanning && (refresh || !scannedAt)) {
        scanning = scanAll().catch(error => log.warn?.('[native-sessions] scan failed', error?.message)).finally(() => {
          scanning = null;
          for (const id of afterScan) settle(id);
          afterScan.clear();
        });
      }
      return {state: scanning ? 'scanning' : 'ready', tools: this.tools(), rows};
    },
    /** The catalog as it was saved, loaded (the stores and entries a lookup needs), without a scan. */
    ready: () => (loaded ??= load().catch(error => log.warn?.('[native-sessions] the saved catalog was not read', error?.message))),
    /** Watches the stores the saved catalog holds, without a scan (Follow after a restart). */
    async watch() {
      await this.ready();
      watchStores();
    },
    /** Waits for the scan under way, if any. */
    settled: () => scanning ?? Promise.resolve(),
    /** Each tool with sessions here: how many, in how many folders, and why its list failed, if it did. */
    tools() {
      const summary = new Map();
      for (const [tool, reason] of discoveryErrors) {
        summary.set(tool, {tool, label: labelOf(tool), sessions: 0, folders: new Set(), error: {reason}});
      }
      for (const held of stores.values()) {
        const tool = held.tool, item = summary.get(tool) ?? {tool, label: labelOf(tool), sessions: 0, folders: new Set()};
        if (held.error) item.error = {reason: held.error};
        summary.set(tool, item);
      }
      for (const row of rows) {
        const item = summary.get(row.tool) ?? {tool: row.tool, label: labelOf(row.tool), sessions: 0, folders: new Set()};
        item.sessions++;
        item.folders.add(row.folderKey);
        summary.set(row.tool, item);
      }
      return TOOL_IDS.filter(tool => summary.has(tool)).map(tool => { const {folders: seen, ...item} = summary.get(tool); return {...item, folders: seen.size}; });
    },
    rows: () => rows,
    row: key => byKey.get(key),
    /** Rows matching a filter: a folder, a tool, words (every one in the title, first prompt, folder or branch, or the start of the session's id). */
    filter({folder, tool, query} = {}) {
      const words = (query ?? '').toLowerCase().split(/\s+/).filter(Boolean);
      return rows.filter(row => (!folder || row.folderKey === folder || row.cwd === folder) && (!tool || row.tool === tool) && (!words.length || matches(row, words)));
    },
    locate,
    /** The whole transcript of `key` as rows.mjs turns, `{turns, cwd, entry, store, reader, tool}`; a T3 thread whose
     * native session isn't here reads as T3 keeps it. */
    async read(key) {
      const found = locate(key);
      if (!found) throw Error('That session is no longer on this Mac.');
      // A session's read is kept as of its entry's `sig`: once that changes, the next read replaces it.
      const {held, entry} = found, session = `${held.id}\0${entry.nativeId}`, sig = entry.sig ?? entry;
      let kept = reads.get(session);
      if (kept?.sig !== sig) {
        kept = reads.set(session, {sig, read: readEntry(held, entry)});
        kept.read.catch(() => { if (reads.get(session) === kept) reads.delete(session); });
        for (const oldest of [...reads.keys()].slice(0, Math.max(0, reads.size - KEPT_READS))) reads.delete(oldest);
      }
      const {turns, cwd} = await kept.read;
      return {turns, cwd: cwd ?? entry.cwd, entry, store: held.store, reader: held.reader, tool: held.tool};
    },
    /** Whether the tool still holds `key`'s session: `{state: 'none'|'openElsewhere'|'running', holder?}`. `ours(pid)`:
     * whether a process holding it is Aux's own, which doesn't count. `lastWriteAt`: timestamp of Aux's last write. */
    async owner(key, {ours, lastWriteAt} = {}) {
      const found = locate(key);
      if (!found?.held.reader.owner || found.held.reader === acp) return {state: 'none'};
      try { return await found.held.reader.owner(found.entry, found.held.store, {...ctx(), ...ours ? {ours} : {}, ...lastWriteAt ? {lastWriteAt} : {}}); } catch { return {state: 'none'}; }
    },
    /** The command that continues `key` in its own tool, `{argv, env?, cwd}`; `fork` for the one that copies it. */
    command(key, {fork = false} = {}) {
      const found = locate(key);
      if (!found) return undefined;
      const {held, entry} = found;
      if (held.reader === acp) return acp.resume(held.tool, entry);
      return fork ? held.reader.fork?.(entry, held.store) : held.reader.resume(entry, held.store);
    },
    /** Setup items every reader finds (MCP servers across all 10 CLIs + T3, named logins, T3 projects, provider keys). */
    async setup() {
      const current = ctx();
      const readerItems = (await Promise.all(FILE_READERS.filter(reader => reader.setup).map(reader => reader.setup(current).then(items => items.map(item => ({...item, tool: reader.tool})))
        .catch(error => { log.warn?.('[native-sessions] setup failed', reader.tool, error?.message); return []; })))).flat();
      const seenIds = new Set(readerItems.map(item => item.id));
      const extraMcpItems = await import('../mcp/cli-sync.ts').then(async ({readAllCliMcpServers}) => {
        const scanned = await readAllCliMcpServers({env: current.env ?? process.env, home: current.home});
        const items = [];
        for (const cli of scanned) {
          for (const entry of cli.servers) {
            const id = `mcp:${cli.cliId}:${entry.name}`;
            if (seenIds.has(id)) continue;
            seenIds.add(id);
            if (entry.transport === 'stdio') {
              items.push({
                id,
                tool: cli.cliId,
                kind: 'mcpServer',
                label: entry.name,
                detail: entry.command,
                value: {
                  name: entry.name,
                  transport: 'stdio',
                  command: entry.command,
                  ...(entry.args?.length ? {args: entry.args} : {}),
                  ...(entry.env && Object.keys(entry.env).length ? {env: entry.env} : {}),
                },
              });
            } else if (entry.url) {
              const shown = URL.canParse(entry.url) ? `${new URL(entry.url).origin}${new URL(entry.url).pathname}` : entry.url;
              items.push({
                id,
                tool: cli.cliId,
                kind: 'mcpServer',
                label: entry.name,
                detail: shown,
                value: {
                  name: entry.name,
                  transport: 'http',
                  url: entry.url,
                  ...(entry.headers && Object.keys(entry.headers).length ? {headers: entry.headers} : {}),
                },
              });
            }
          }
        }
        return items;
      }).catch(error => { log.warn?.('[native-sessions] extra CLI MCP setup failed', error?.message); return []; });
      return [...readerItems, ...extraMcpItems];
    },
    stop() {
      for (const watcher of watchers.values()) watcher.close();
      watchers.clear();
      for (const timer of pending.values()) clearTimeout(timer);
      pending.clear();
      afterScan.clear();
    },
  };
}
