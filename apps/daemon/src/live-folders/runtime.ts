import {createHash, randomUUID} from 'node:crypto';
import {mkdir, readFile, rename, writeFile} from 'node:fs/promises';
import path from 'node:path';
import {cleanItems, defaultTitle, isUnread, mergeOperations, parseSource, sameSource, sourceLabel,
  type FeedSource, type LiveFolderList, type LiveFolderMark, type LiveFolderMarks, type LiveItem, type LiveOperation, type LivePreview, type LiveSource,
  type GitHubConnection} from '../../../shared/live-folder.ts';
import {orderedRows, type ExportEntry, type OrganizationExport} from '../../../shared/spaces-file.ts';
import {githubDriver} from './github.ts';
import {FetchError, type FetchResult, type SourceDriver, type Validators} from './source.ts';

/** Loads feed.ts (and linkedom) only when a feed Live Folder is actually fetched or discovered. */
const lazyFeedDriver: SourceDriver<FeedSource> = {
  kind: 'feed',
  everyMs: 15 * 60_000,
  fetch: async (source, context) => (await import('./feed.ts')).feedDriver.fetch(source, context),
};

export const LIVE_FOLDERS_FILE = 'live-folders.json';
/** The account's live folders on Drive, sealed like every Drive file; organization sync leaves `browser/` paths to their owners. */
export const LIVE_FOLDERS_DRIVE_PATH = 'browser/live-folders/v1/account.json';
/** How often due folders are looked for; a window coming forward checks the ones not checked in `staleMs`; the first wait after
 * a failed check, doubling to `longestBackoffMs`; the longest a source may ask to be left alone between checks; how long one
 * check may take; quiet after a change before the account's copy is written. */
export const LIVE_TIMING = {tickMs: 60_000, staleMs: 2 * 60_000, backoffMs: 5 * 60_000, longestBackoffMs: 6 * 3_600_000,
  longestEveryMs: 24 * 3_600_000, checkMs: 30_000, quietMs: 3000} as const;
/** The browser applies at most this many operations in one call (aux_organization_sync_api.cc). */
const BATCH = 512;
/** Items a preview shows. */
const PREVIEW_ITEMS = 20;

/** A change's time and the Mac that made it: the later wins, and of two at once the larger Mac id. */
type Stamp = {t: number; d: string};
/** A live folder as every Mac has it. `primed`: filled once, somewhere; what a first fill lists counts as read. `named`: the
 * folder has its name (given, or the source's own once known), so a fill never renames it. `read`: item key → the version
 * the person last opened. `released`: items the person took over (moved or removed), never put back. */
type Definition = {id: string; entryId: string; source: LiveSource; stamp: Stamp; deleted?: true; primed: boolean; named: boolean;
  read: Record<string, number>; released: string[]};
/** What only this Mac knows of a folder. `seen`: the entries the folder held after the last fill here; `placed`: this Mac has
 * had the folder in its sidebar (a fill or check found it there, or the browser applied its create), so its going is the
 * person removing it, where a folder never placed here (its create refused or still deferred) is not; `items`: what the
 * source last listed; `source`: the source that `items`, `validators` and the
 * failures came from (a folder whose source changed on another Mac starts over); `strangers`: items in the folder that no list
 * of this Mac's held (another Mac's newer list), each already checked for once. */
type Local = {checkedAt?: number; nextAt?: number | null; validators?: Validators; failures?: number;
  error?: {failure: string; message: string; at: number}; items?: LiveItem[]; seen?: string[]; placed?: true; source?: LiveSource; strangers?: string[]};
type Saved = {version: 1; device: string; folders: Definition[]; local: Record<string, Local>; drive?: string; off?: true};
const empty = (): Saved => ({version: 1, device: randomUUID(), folders: [], local: {}});

/** `REFUSED`: the browser didn't take a change to the sidebar; its reason is in the message. */
export class LiveFoldersError extends Error {
  readonly code: 'NOT_FOUND' | 'INVALID' | 'UNAVAILABLE' | 'REFUSED';
  constructor(code: LiveFoldersError['code'], message: string) {
    super(message);
    this.code = code;
  }
}

export type LiveFoldersDeps = {
  browser(accountId: number): {export(): Promise<unknown>; apply(params: object): Promise<unknown>};
  /** Runs `work` between Spaces sync's passes. */
  exclusive<R>(accountId: number, work: () => Promise<R>): Promise<R>;
  /** Tells organization sync the browser's Spaces changed from here. */
  organizationChanged(accountId: number): void;
  /** What Settings › Live folders and the sidebar show changed. */
  listChanged(accountId: number): void;
  controlRoot(accountId: number): string;
  write<R>(work: () => Promise<R>): Promise<R>;
  /** Runs `work` after `ms`; answers its cancel. */
  schedule(work: () => unknown, ms: number): () => void;
  accounts(): number[];
  fetch: typeof globalThis.fetch;
  /** A GitHub token for the account, or null; `interactive` may ask 1Password. */
  githubToken(accountId: number, interactive: boolean): Promise<string | null>;
  /** The account's copy on Drive, when Spaces sync runs for it: `read` answers its bytes and their hash (null when there is
   * none yet), `write` puts new bytes where the hash `expected` was (false: it changed meanwhile). */
  cloud: {enabled(accountId: number): boolean; read(accountId: number): Promise<{sha: string; bytes: Uint8Array} | null>;
    write(accountId: number, bytes: Uint8Array, expected: string | undefined): Promise<boolean>; sha(bytes: Uint8Array): string};
  drivers?: Partial<Record<LiveSource['kind'], SourceDriver>>;
  now?(): number;
  random?(): number;
  log(message: string, fields?: Record<string, unknown>): void;
};

/** Item key → version, with no prototype, so any key a source gives (`__proto__` too) is an entry of its own. */
const readMap = (entries: Iterable<readonly [string, number]> = []) => {
  const map = Object.create(null) as Record<string, number>;
  for (const [key, version] of entries) map[key] = version;
  return map;
};
/** A folder's own state on this Mac with what it held of its source forgotten: only where it is in the sidebar stays. */
const forgotten = (mine: Local | undefined): Local => ({...mine?.placed ? {placed: true} : {}, seen: mine?.seen ?? []});
/** This Mac's states as saved. One saved before `placed` has `here`, which a create set before the browser had answered, so
 * a create it refused read as placed; such a folder counts as placed only once a check or a fill found it in the sidebar. */
function localsOf(raw: unknown): Record<string, Local> {
  if (!raw || typeof raw !== 'object') return {};
  return Object.fromEntries(Object.entries(raw as Record<string, Local & {here?: boolean}>).filter(([, mine]) => mine && typeof mine === 'object')
    .map(([id, {here, ...mine}]) => [id, here && (mine.checkedAt !== undefined || mine.seen?.length) ? {...mine, placed: true as const} : mine]));
}

const digest = (text: string) => createHash('sha256').update(text).digest();
const tagOf = (folderEntryId: string) => digest(`aux.live-folder\0${folderEntryId}`).subarray(0, 4).toString('hex');
/** The entry of a folder's item: the same on every Mac (a UUID of version 8 whose first 8 digits name the folder), so two Macs
 * filling one folder fill it with the same entries, and a folder tells its own items from the person's. */
export function itemEntryId(folderEntryId: string, key: string) {
  const bytes = Buffer.concat([Buffer.from(tagOf(folderEntryId), 'hex'), digest(`aux.live-folder.item\0${folderEntryId}\0${key}`).subarray(4, 16)]);
  bytes[6] = (bytes[6]! & 0x0f) | 0x80;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
export const isItemOf = (folderEntryId: string, entryId: string) => entryId[14] === '8' && entryId.startsWith(tagOf(folderEntryId));

const later = (a: Stamp, b: Stamp) => a.t !== b.t ? a.t > b.t : a.d > b.d;
/** Two copies of the account's live folders as one: per folder, the later source or removal; of the copies with that source,
 * every read at its highest, every item taken over, and whether it was filled (a source the later one replaced takes its
 * own with it). */
export function mergeDefinitions(ours: readonly Definition[], theirs: readonly Definition[]): Definition[] {
  const copy = (row: Definition): Definition => ({...structuredClone(row), read: readMap(Object.entries(row.read))});
  const byId = new Map(ours.map(row => [row.id, copy(row)]));
  for (const row of theirs) {
    const mine = byId.get(row.id);
    if (!mine) { byId.set(row.id, copy(row)); continue; }
    const winner = later(row.stamp, mine.stamp) ? row : mine, both = sameSource(mine.source, row.source) ? [mine, row] : [winner];
    const read = readMap();
    for (const one of both) for (const [key, version] of Object.entries(one.read)) read[key] = Math.max(read[key] ?? -1, version);
    byId.set(row.id, {id: row.id, entryId: winner.entryId, source: winner.source, stamp: winner.stamp, ...winner.deleted ? {deleted: true as const} : {},
      primed: both.some(one => one.primed), named: mine.named || row.named, read, released: [...new Set(both.flatMap(one => one.released))].sort()});
  }
  return [...byId.values()].sort((a, b) => a.id.localeCompare(b.id));
}
/** A copy as read from a file, Drive's or this Mac's, keeping only rows that hold. */
function definitionsOf(value: unknown): Definition[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap(row => {
    try {
      const {id, entryId, stamp, deleted, primed, named, read, released} = row as Definition;
      if (typeof id !== 'string' || typeof entryId !== 'string' || typeof stamp?.t !== 'number' || typeof stamp.d !== 'string') return [];
      const reads = readMap(Object.entries(read ?? {}).filter(([, version]) => Number.isSafeInteger(version)));
      return [{id, entryId, source: parseSource((row as Definition).source), stamp: {t: stamp.t, d: stamp.d}, ...deleted ? {deleted: true as const} : {},
        primed: primed === true, named: named === true, read: reads, released: Array.isArray(released) ? released.filter(key => typeof key === 'string') : []}];
    } catch { return []; }
  });
}
/** `Aux.applyRemoteOrganization`'s answer: the export's new revision and what became of each operation. */
type Applied = {exportRevision: number; results: {index: number; status: 'applied' | 'unchanged' | 'deferred' | 'rejected'; code?: string; modelError?: string}[]};
const isStale = (error: unknown) => /\bSTALE_BASE\b/.test(String((error as {code?: string}).code ?? '') + String((error as Error)?.message ?? ''));
type Child = ExportEntry & {hasLiveTab?: boolean};
type Located = {spaceId: string; spaceName: string; pinned: boolean; folder: Child; children: Child[]; elsewhere: Set<string>};

export function createLiveFolders(deps: LiveFoldersDeps) {
  const now = deps.now ?? Date.now, random = deps.random ?? Math.random;
  const drivers: Record<LiveSource['kind'], SourceDriver> = {feed: lazyFeedDriver as SourceDriver, github: githubDriver as SourceDriver, ...deps.drivers};
  const file = (accountId: number) => path.join(deps.controlRoot(accountId), LIVE_FOLDERS_FILE);
  const queues = new Map<number, Promise<unknown>>(), passes = new Map<number, Promise<unknown>>(), syncs = new Map<number, Promise<unknown>>();
  const checking = new Set<string>(), quiet = new Map<number, () => void>(), settling = new Map<number, () => void>();
  let closed = false;

  async function read(accountId: number): Promise<Saved> {
    let text: string;
    try { text = await readFile(file(accountId), 'utf8'); } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return empty();
      throw error;
    }
    const saved = (() => { try { return JSON.parse(text) as Partial<Saved>; } catch { return undefined; } })();
    // Unreadable: started again. The account's copy on Drive still has the folders; only this Mac's schedule is lost.
    if (saved?.version !== 1 || typeof saved.device !== 'string') {
      deps.log(`${LIVE_FOLDERS_FILE} couldn’t be read; starting it again`, {accountId});
      return empty();
    }
    return {version: 1, device: saved.device, folders: definitionsOf(saved.folders), local: localsOf(saved.local),
      ...typeof saved.drive === 'string' ? {drive: saved.drive} : {}, ...saved.off === true ? {off: true as const} : {}};
  }
  /** One change at a time to the account's file; Settings and the sidebar are told when what they show changed. */
  function update<R = void>(accountId: number, change: (saved: Saved) => R): Promise<R> {
    const run = (queues.get(accountId) ?? Promise.resolve()).catch(() => {}).then(async () => {
      const saved = await read(accountId), before = JSON.stringify(saved), result = change(saved);
      if (JSON.stringify(saved) !== before) {
        const target = file(accountId), temporary = `${target}.${randomUUID()}.tmp`;
        await deps.write(async () => {
          await mkdir(path.dirname(target), {recursive: true});
          await writeFile(temporary, JSON.stringify(saved), {mode: 0o600});
          await rename(temporary, target);
        });
        deps.listChanged(accountId);
      }
      return result;
    });
    queues.set(accountId, run);
    return run;
  }
  /** One pass at a time for each account (checks, fills). */
  function serial<R>(accountId: number, work: () => Promise<R>): Promise<R> {
    const run = (passes.get(accountId) ?? Promise.resolve()).catch(() => {}).then(work);
    passes.set(accountId, run);
    return run;
  }
  const live = (saved: Saved) => saved.folders.filter(row => !row.deleted);
  const find = (saved: Saved, id: string) => {
    const row = live(saved).find(other => other.id === id);
    if (!row) throw new LiveFoldersError('NOT_FOUND', 'This live folder is no longer in the sidebar.');
    return row;
  };
  /** A change's stamp, always after the row's last, so a change made within one millisecond of the last still wins. */
  const stamp = (saved: Saved, row?: Definition): Stamp => ({t: Math.max(now(), (row?.stamp.t ?? 0) + 1), d: saved.device});
  const local = (saved: Saved, id: string) => saved.local[id] ??= {};

  // ---- the browser's sidebar ----

  const exported = async (accountId: number) => await deps.browser(accountId).export() as OrganizationExport;
  /** Where a folder is in the export: its Space, its entries, every other entry. Null when it isn't there (deleted, or archived
   * past Undo); `archived` while it is archived (closed, and Undo brings it back); `unknown` when a Space whose content the
   * browser hasn't loaded might hold it. */
  function locate(state: OrganizationExport, entryId: string): Located | null | 'unknown' | 'archived' {
    for (const space of state.spaces) {
      const entries = (space.entries ?? []) as Child[], folder = entries.find(entry => entry.entryId === entryId && entry.kind === 'folder');
      if (!folder) continue;
      const elsewhere = new Set(state.spaces.flatMap(other => (other.entries ?? []).filter(entry => entry.parentId !== entryId).map(entry => entry.entryId)));
      return {spaceId: space.spaceId, spaceName: space.name, pinned: folder.pinned, folder, children: entries.filter(entry => entry.parentId === entryId), elsewhere};
    }
    if (state.spaces.some(space => space.archivedFolders?.includes(entryId))) return 'archived';
    return state.groups.every(group => group.contentLoaded) ? null : 'unknown';
  }
  const isHere = (found: ReturnType<typeof locate>): found is Located => !!found && typeof found === 'object';
  /** Hands `ops` to the browser. It answers for each: applied (or already so), deferred (it lands once the Spaces it has to
   * check have loaded) or rejected. A rejection throws, naming the browser's reason, so nothing is taken as done that isn't;
   * answers whether any waits. */
  async function apply(accountId: number, ops: LiveOperation[], state: OrganizationExport): Promise<{deferred: boolean}> {
    const browser = deps.browser(accountId);
    let revision = state.exportRevision, deferred = false;
    for (let offset = 0, call = 0, operationId = randomUUID(); offset < ops.length; offset += BATCH) {
      const batch = ops.slice(offset, offset + BATCH);
      for (let attempt = 0; ; attempt++) {
        try {
          const reply = await browser.apply({baseExportRevision: revision, operationId: `${operationId}/${call++}`, ops: batch}) as Applied;
          revision = reply.exportRevision;
          const refused = reply.results.filter(result => result.status === 'rejected');
          if (refused.length) throw new LiveFoldersError('REFUSED', `The sidebar didn’t take the change (${[...new Set(refused.map(result => result.modelError ?? result.code ?? 'refused'))].join(', ')}).`);
          deferred ||= reply.results.some(result => result.status === 'deferred');
          break;
        } catch (error) {
          if (!isStale(error) || attempt === 3) throw error;
          revision = (await exported(accountId)).exportRevision;
        }
      }
    }
    return {deferred};
  }

  /** A folder gone from a sidebar that had it: the person removed it, on this Mac or another, and the live folder goes with it.
   * Answers whether it was that (else the folder was never placed here, and stays to be put in a Space). */
  async function removedHere(accountId: number, id: string, expectedEntryId?: string) {
    const removed = await update(accountId, saved => {
      const current = live(saved).find(other => other.id === id);
      if (!current || !saved.local[id]?.placed || (expectedEntryId && current.entryId !== expectedEntryId)) return false;
      Object.assign(current, {deleted: true, stamp: stamp(saved, current)});
      delete saved.local[id];
      return true;
    });
    if (removed) {
      deps.log('a live folder was removed from the sidebar; no longer updating it', {accountId, id});
      quietSync(accountId);
    }
    return removed;
  }
  /** Brings a folder in line with its source's last list, if it is in the sidebar: answers `filled`, `newer` (filled, and it
   * holds items from a newer list than this Mac's, not yet checked for), `missing` (removed from the sidebar here),
   * `archived`, `elsewhere` (not on this Mac, or in a Space the browser hasn't loaded) or `stopped`. `fetched`: the list is
   * one this Mac just fetched, so the items it doesn't hold have been checked for. */
  async function fill(accountId: number, id: string, {title, fetched = false}: {title?: string; fetched?: boolean} = {}):
    Promise<'filled' | 'newer' | 'missing' | 'archived' | 'elsewhere' | 'stopped'> {
    const saved = await read(accountId), row = live(saved).find(other => other.id === id), mine = saved.local[id];
    if (!row) return 'stopped';
    const merged = await deps.exclusive(accountId, async () => {
      const state = await exported(accountId), found = locate(state, row.entryId);
      if (!isHere(found)) return found;
      const items = mine?.items ?? [];
      const plan = mergeOperations({folder: {entryId: row.entryId, spaceId: found.spaceId, pinned: found.pinned}, children: found.children, elsewhere: found.elsewhere,
        items, released: new Set(row.released), present: new Set(mine?.seen ?? []), idOf: key => itemEntryId(row.entryId, key), ours: entryId => isItemOf(row.entryId, entryId)});
      const ops = [...plan.ops];
      // A folder not yet named takes the source's own name, once.
      if (!row.named && title) ops.unshift({op: 'upsertEntry', entryId: row.entryId, spaceId: found.spaceId, pinned: found.pinned, parentId: found.folder.parentId,
        afterId: found.folder.afterId, kind: 'folder', title, titleMode: 'manual', keepInSpace: found.folder.keepInSpace});
      if (ops.length) await apply(accountId, ops, state);
      // An item open in a tab has been seen.
      const open = new Set(found.children.filter(entry => entry.hasLiveTab).map(entry => entry.entryId));
      return {plan, open, named: !row.named && !!title, changed: ops.length > 0};
    });
    if (merged === 'unknown') return 'elsewhere';
    if (merged === 'archived') return 'archived';
    if (!merged) return await removedHere(accountId, id, row.entryId) ? 'missing' : 'elsewhere';
    const checked = new Set(mine?.strangers ?? []), newer = merged.plan.strangers.some(entryId => !checked.has(entryId));
    await update(accountId, saved => {
      const current = live(saved).find(other => other.id === id);
      // The source changed or the folder moved to a new entry meanwhile: this list was the old one's.
      if (!current || current.entryId !== row.entryId || !sameSource(current.source, row.source)) return;
      const here = local(saved, id), items = here.items ?? [];
      Object.assign(here, {placed: true, seen: [...merged.plan.listed.values()]});
      if (fetched) here.strangers = merged.plan.strangers;
      else here.strangers = (here.strangers ?? []).filter(entryId => merged.plan.strangers.includes(entryId));
      if (!here.strangers.length) delete here.strangers;
      current.released = [...new Set([...current.released, ...merged.plan.released])].sort();
      if (merged.named) current.named = true;
      // The first fill anywhere lists what the person already knows of; after it, only what is new is unread.
      const firsts = !current.primed;
      for (const item of items) if (firsts || merged.open.has(itemEntryId(current.entryId, item.key))) current.read[item.key] = Math.max(current.read[item.key] ?? -1, item.version ?? 0);
      if (items.length) current.primed = true;
      // What the source no longer lists is forgotten (the items it lists again come back as new).
      const listed = new Set(items.map(item => item.key));
      current.read = readMap(Object.entries(current.read).filter(([key]) => listed.has(key)));
      current.released = current.released.filter(key => listed.has(key));
    });
    if (merged.changed) deps.organizationChanged(accountId);
    quietSync(accountId);
    return newer ? 'newer' : 'filled';
  }

  // ---- checking sources ----

  /** The wait before the next check: the source's own (`freshMs`) when longer than the driver's, at most a day, give or take a
   * tenth so many folders don't check at once. */
  const nextWait = (driver: SourceDriver, freshMs = 0) => Math.min(Math.max(driver.everyMs, freshMs), LIVE_TIMING.longestEveryMs) * (0.9 + random() * 0.2);
  const failureOf = (error: unknown, signal: AbortSignal): FetchError =>
    error instanceof FetchError ? error : signal.aborted ? new FetchError('server', 'The source took too long to answer.') : new FetchError('server', `Aux couldn’t check this source: ${(error as Error)?.message ?? error}`);

  async function fetchSource(accountId: number, source: LiveSource, validators: Validators, interactive: boolean): Promise<FetchResult> {
    const signal = AbortSignal.timeout(LIVE_TIMING.checkMs);
    try {
      return await drivers[source.kind].fetch(source, {validators, signal, fetch: deps.fetch, interactive,
        githubToken: options => deps.githubToken(accountId, options.interactive)});
    } catch (error) { throw failureOf(error, signal); }
  }

  /** Checks one folder's source and fills the folder. A failure leaves the folder as it is and waits longer each time. */
  async function check(accountId: number, id: string, interactive: boolean) {
    const saved = await read(accountId), row = live(saved).find(other => other.id === id);
    if (!row) return;
    // A folder that isn't in this Mac's sidebar (its Space not loaded, or not here yet) waits: nothing would show what came.
    const where = await exported(accountId).then(state => locate(state, row.entryId), () => 'unknown' as const);
    if (!where && await removedHere(accountId, id, row.entryId)) return;
    // Archived, it waits for Undo.
    if (!isHere(where)) return;
    const mine = saved.local[id] ?? {}, key = `${accountId}:${id}`;
    checking.add(key);
    deps.listChanged(accountId);
    let result: FetchResult | FetchError;
    try {
      // A source that changed since the last check starts over: its validators and items were the old one's.
      const own = mine.items && sameSource(mine.source ?? row.source, row.source);
      result = await fetchSource(accountId, row.source, own ? mine.validators ?? {} : {}, interactive).catch(error => error as FetchError);
    } finally { checking.delete(key); }
    const driver = drivers[row.source.kind];
    const title = result instanceof FetchError || result.status !== 'ok' ? undefined : result.title;
    await update(accountId, saved => {
      const current = live(saved).find(other => other.id === id);
      if (!current || current.entryId !== row.entryId || !sameSource(current.source, row.source)) return;
      const here = local(saved, id);
      Object.assign(here, {placed: true, checkedAt: now(), source: row.source});
      if (result instanceof FetchError) {
        here.error = {failure: result.failure, message: result.message, at: now()};
        // Offline says nothing of the source: checked again as usual, and at once when the network is back.
        if (result.failure === 'offline') {
          here.nextAt = now() + Math.max(result.retryAfterMs ?? 0, nextWait(driver));
          return;
        }
        const failures = (here.failures ?? 0) + 1;
        here.failures = failures;
        // Gone for good: no more checks until the person checks again or changes the source.
        here.nextAt = result.failure === 'gone' ? null
          : now() + Math.max(result.retryAfterMs ?? 0, Math.min(LIVE_TIMING.backoffMs * 2 ** (failures - 1), LIVE_TIMING.longestBackoffMs));
        return;
      }
      delete here.error;
      here.failures = 0;
      // A source answered, so the network is back: the folders that couldn't reach theirs are due now.
      for (const [other, theirs] of Object.entries(saved.local)) if (other !== id && theirs.error?.failure === 'offline' && theirs.nextAt !== null) theirs.nextAt = now();
      here.nextAt = now() + nextWait(driver, result.freshMs);
      here.validators = {...result.etag ? {etag: result.etag} : {}, ...result.lastModified ? {lastModified: result.lastModified} : {}};
      if (result.status === 'ok') here.items = cleanItems(result.items);
      // A source that moved for good is followed there, on every Mac.
      if (result.movedTo && current.source.kind === 'feed' && result.movedTo !== current.source.url) {
        Object.assign(current, {source: {kind: 'feed', url: result.movedTo}, stamp: stamp(saved, current)});
        here.source = current.source;
      }
    });
    if (result instanceof FetchError) {
      deps.log('a live folder’s source couldn’t be checked', {accountId, id, failure: result.failure});
      return;
    }
    await fill(accountId, id, {...title ? {title} : {}, fetched: true});
  }

  /** Checks the account's live folders: the one named, those not checked in `staleMs` that aren't waiting out a failure
   * (`stale`), those due (`due`), or all. */
  function refresh(accountId: number, {id, stale = false, due = false, interactive = !due}: {id?: string; stale?: boolean; due?: boolean; interactive?: boolean} = {}) {
    return serial(accountId, async () => {
      const saved = await read(accountId);
      if (saved.off) return {checked: 0};
      if (id) find(saved, id);
      const at = now(), rows = live(saved).filter(row => {
        const mine = saved.local[row.id] ?? {};
        if (id) return row.id === id;
        if (stale) return at - (mine.checkedAt ?? 0) >= LIVE_TIMING.staleMs && (!mine.failures || mine.error?.failure === 'offline');
        if (due) return mine.nextAt !== null && at >= (mine.nextAt ?? 0);
        return true;
      });
      for (const row of rows) {
        if (closed || (await read(accountId)).off) break;
        await check(accountId, row.id, interactive).catch(error => deps.log('a live folder couldn’t be updated', {accountId, id: row.id, error: String((error as Error)?.message ?? error)}));
      }
      return {checked: rows.length};
    });
  }

  /** Fills each folder again from what its source last listed: after the sidebar changed (a folder arrived with Spaces sync,
   * an item was moved or removed). Fetches nothing. */
  function settle(accountId: number) {
    return serial(accountId, async () => {
      const saved = await read(accountId);
      if (saved.off) return;
      for (const row of live(saved)) {
        const mine = saved.local[row.id];
        // A folder this Mac hasn't checked yet is checked now that it may be here; one holding items of a newer list than this
        // Mac's (another Mac's) is checked for them.
        if (!mine?.checkedAt) await check(accountId, row.id, false).catch(() => {});
        else if (mine.items && await fill(accountId, row.id).catch(error => void deps.log('a live folder couldn’t be filled', {accountId, id: row.id, error: String((error as Error)?.message ?? error)})) === 'newer')
          await check(accountId, row.id, false).catch(() => {});
      }
    });
  }
  /** The sidebar changed: settles the account's live folders once it has been quiet a moment. */
  function organizationChanged(accountId: number) {
    if (closed) return;
    settling.get(accountId)?.();
    settling.set(accountId, deps.schedule(() => {
      settling.delete(accountId);
      return settle(accountId);
    }, LIVE_TIMING.quietMs));
  }

  // ---- the account's copy on Drive ----

  /** Merges this Mac's live folders with the account's copy and writes back what the copy lacks. */
  function sync(accountId: number): Promise<void> {
    const run = (syncs.get(accountId) ?? Promise.resolve()).catch(() => {}).then(async () => {
      if (!deps.cloud.enabled(accountId)) return;
      for (let attempt = 0; attempt < 4; attempt++) {
        const remote = await deps.cloud.read(accountId);
        // A copy that can't be read is as good as none: it is written again from this Mac's.
        const theirs = remote ? definitionsOf((() => {
          try { return (JSON.parse(Buffer.from(remote.bytes).toString('utf8')) as {folders?: unknown} | null)?.folders; } catch { return undefined; }
        })()) : [];
        const {bytes, arrived} = await update(accountId, saved => {
          const before = JSON.stringify(live(saved).map(row => [row.id, row.source])), was = new Map(live(saved).map(row => [row.id, row.source]));
          saved.folders = mergeDefinitions(saved.folders, theirs);
          // A source changed on another Mac: what this Mac held was the old one's, so the folder is checked afresh.
          for (const row of live(saved)) {
            const mine = saved.local[row.id], had = mine?.source ?? was.get(row.id);
            if (mine && had && !sameSource(had, row.source)) saved.local[row.id] = forgotten(mine);
          }
          if (remote) saved.drive = remote.sha;
          return {bytes: new TextEncoder().encode(JSON.stringify({version: 1, folders: saved.folders})), arrived: JSON.stringify(live(saved).map(row => [row.id, row.source])) !== before};
        });
        if (arrived) organizationChanged(accountId);
        if (remote && deps.cloud.sha(bytes) === remote.sha) return;
        if (await deps.cloud.write(accountId, bytes, remote?.sha)) {
          await update(accountId, saved => { saved.drive = deps.cloud.sha(bytes); });
          return;
        }
      }
      deps.log('the account’s live folders kept changing while they were written; trying again later', {accountId});
    });
    syncs.set(accountId, run);
    return run;
  }
  function quietSync(accountId: number) {
    if (!deps.cloud.enabled(accountId) || closed) return;
    quiet.get(accountId)?.();
    quiet.set(accountId, deps.schedule(() => {
      quiet.delete(accountId);
      return sync(accountId).catch(error => deps.log('the account’s live folders couldn’t be synced', {accountId, error: String((error as Error)?.message ?? error)}));
    }, LIVE_TIMING.quietMs));
  }

  // ---- what Settings and the browser ask ----

  async function preview(accountId: number, given: unknown): Promise<LivePreview> {
    const source = parseSource(given);
    let result: FetchResult;
    try { result = await fetchSource(accountId, source, {}, true); } catch (error) {
      throw new LiveFoldersError((error as FetchError).failure === 'offline' || (error as FetchError).failure === 'server' ? 'UNAVAILABLE' : 'INVALID', (error as Error).message);
    }
    const resolved: LiveSource = result.movedTo && source.kind === 'feed' ? {kind: 'feed', url: result.movedTo} : source;
    const items = result.status === 'ok' ? cleanItems(result.items).slice(0, PREVIEW_ITEMS) : [];
    return {source: resolved, title: (result.status === 'ok' ? result.title : undefined) || defaultTitle(resolved), items, feeds: result.status === 'ok' ? result.feeds ?? [] : []};
  }

  /** Puts folder `entryId` at the end of a Space's pinned items, named `title` (bringing it back if it is archived). Answers
   * whether it waits for the browser's other Spaces to load before it lands. */
  async function pin(accountId: number, spaceId: string, entryId: string, title: string) {
    return await deps.exclusive(accountId, async () => {
      const state = await exported(accountId), space = state.spaces.find(other => other.spaceId === spaceId);
      if (!space) throw new LiveFoldersError('NOT_FOUND', 'This Space is no longer in the sidebar.');
      if (!space.entries) throw new LiveFoldersError('UNAVAILABLE', 'Open this Space once, then add the live folder.');
      const pins = orderedRows(space.entries.filter(entry => entry.pinned && entry.parentId === null && entry.entryId !== entryId), entry => entry.afterId, entry => entry.entryId);
      const {deferred} = await apply(accountId, [{op: 'upsertEntry', entryId, spaceId, pinned: true, parentId: null, afterId: pins.at(-1)?.entryId ?? null, kind: 'folder',
        title, titleMode: 'manual', keepInSpace: true}], state);
      return deferred;
    });
  }

  /** A new live folder at the end of a Space's pinned items, named `title` or, once known, as its source names itself; it fills
   * at once. A folder the browser refuses is no live folder; one it defers is, and is here once it lands (`waiting`). */
  async function create(accountId: number, {spaceId, source: given, title}: {spaceId: string; source: unknown; title?: string}) {
    const source = parseSource(given), entryId = randomUUID(), id = randomUUID(), name = title?.trim();
    const waiting = await pin(accountId, spaceId, entryId, name || defaultTitle(source));
    await update(accountId, saved => {
      saved.folders.push({id, entryId, source, stamp: stamp(saved), primed: false, named: !!name, read: readMap(), released: []});
      saved.local[id] = waiting ? {} : {placed: true};
    });
    deps.organizationChanged(accountId);
    quietSync(accountId);
    void refresh(accountId, {id}).catch(() => {});
    return {id, entryId, waiting};
  }

  /** A live folder that isn't in this Mac's sidebar (never landed, archived, or in a Space not loaded here) put in a Space's
   * pinned items, by its own entry, so it keeps its links and what is read; it fills at once. */
  async function place(accountId: number, id: string, spaceId: string) {
    const row = find(await read(accountId), id);
    const state = await exported(accountId), found = locate(state, row.entryId);
    const waiting = await pin(accountId, spaceId, row.entryId, (isHere(found) && found.folder.title) || defaultTitle(row.source));
    if (!waiting) await update(accountId, saved => void (local(saved, id).placed = true));
    deps.organizationChanged(accountId);
    void refresh(accountId, {id}).catch(() => {});
    return {waiting};
  }

  /** A new source for a folder: its items are replaced by the new source's, at once. */
  async function edit(accountId: number, id: string, given: unknown) {
    const source = parseSource(given);
    const changed = await update(accountId, saved => {
      const row = find(saved, id);
      if (sameSource(row.source, source)) return false;
      Object.assign(row, {source, stamp: stamp(saved, row), primed: false, read: readMap(), released: []});
      saved.local[id] = forgotten(saved.local[id]);
      return true;
    });
    if (!changed) return;
    quietSync(accountId);
    await refresh(accountId, {id});
  }

  /** Stop Updating: the folder and its links stay, as an ordinary folder. */
  async function remove(accountId: number, id: string) {
    await update(accountId, saved => {
      const row = find(saved, id);
      Object.assign(row, {deleted: true, stamp: stamp(saved, row)});
      delete saved.local[id];
    });
    quietSync(accountId);
  }

  /** The person has seen these items (opened in a tab), or every item of folder `id`. */
  async function markRead(accountId: number, {entryIds, id}: {entryIds?: string[]; id?: string}) {
    const wanted = new Set(entryIds ?? []);
    const changed = await update(accountId, saved => {
      let any = false;
      for (const row of live(saved)) {
        if (id ? row.id !== id : !entryIds?.some(entryId => isItemOf(row.entryId, entryId))) continue;
        for (const item of saved.local[row.id]?.items ?? []) {
          if ((id || wanted.has(itemEntryId(row.entryId, item.key))) && isUnread(item, row.read)) {
            row.read[item.key] = item.version ?? 0;
            any = true;
          }
        }
      }
      return any;
    });
    if (changed) quietSync(accountId);
  }

  function stateOf(accountId: number, row: Definition, mine: Local | undefined): Pick<LiveFolderMark, 'state' | 'message' | 'checkedAt'> {
    const state = checking.has(`${accountId}:${row.id}`) ? 'checking' : mine?.error ? 'error' : mine?.items && mine.placed ? 'ready' : 'waiting';
    return {state, ...mine?.error ? {message: mine.error.message} : {}, ...mine?.checkedAt ? {checkedAt: mine.checkedAt} : {}};
  }
  /** The unread items a folder holds now (only those the last fill here put in it). */
  function unreadOf(row: Definition, mine: Local | undefined) {
    const inFolder = new Set(mine?.seen ?? []);
    return (mine?.items ?? []).map(item => ({item, entryId: itemEntryId(row.entryId, item.key)}))
      .filter(({item, entryId}) => inFolder.has(entryId) && isUnread(item, row.read)).map(({entryId}) => entryId);
  }

  /** What the sidebar marks: each live folder's state, and the entries of the items not yet seen. */
  async function marks(accountId: number): Promise<LiveFolderMarks> {
    const saved = await read(accountId), unread: string[] = [];
    if (saved.off) return {folders: [], unread};
    const folders = live(saved).map(row => {
      const mine = saved.local[row.id], items = unreadOf(row, mine);
      unread.push(...items);
      return {id: row.id, entryId: row.entryId, kind: row.source.kind, ...stateOf(accountId, row, mine), unread: items.length};
    });
    return {folders, unread};
  }

  /** Settings › Live folders. */
  async function list(accountId: number, github: GitHubConnection): Promise<LiveFolderList> {
    const [saved, state] = await Promise.all([read(accountId), exported(accountId).catch(() => undefined)]);
    const spaces = (state?.spaces ?? []).map(space => ({spaceId: space.spaceId, name: space.name}));
    const folders = live(saved).map(row => {
      const mine = saved.local[row.id], found = state ? locate(state, row.entryId) : null, at = isHere(found) ? found : undefined;
      return {id: row.id, entryId: row.entryId, spaceId: at?.spaceId ?? '', spaceName: at?.spaceName ?? '', title: at?.folder.title || defaultTitle(row.source),
        source: row.source, label: sourceLabel(row.source), ...stateOf(accountId, row, mine), ...typeof mine?.nextAt === 'number' ? {nextAt: mine.nextAt} : {},
        items: mine?.seen?.length ?? 0, unread: unreadOf(row, mine).length, present: !!at, ...found === 'archived' ? {archived: true} : {}};
    });
    return {folders, github, spaces};
  }

  /** Settings › Experiments' Live folders switch on this Mac. Off, no folder is checked or filled and the sidebar marks none:
   * each stays as it is, an ordinary folder. The account's copy on Drive still merges, so what other Macs changed is here when
   * it is on again; then the folders settle, and those due are checked at the next tick. */
  async function setSwitchedOn(accountId: number, on: boolean) {
    const switched = await update(accountId, saved => {
      if (!saved.off === on) return false;
      if (on) delete saved.off;
      else saved.off = true;
      return true;
    });
    if (switched && on) organizationChanged(accountId);
  }

  /** Remaps live folders whose sidebar folder moved to a new entry id (e.g. a Space changing sign-in groups). Runs inside the
   * caller's `organization.exclusive` lock so sync never observes a half-migrated folder, and replaces copied non-canonical
   * item entries with canonical `itemEntryId(newFolderId, key)` entries so unread and released state stay intact. */
  async function remapSpace(accountId: number, entryMap: Readonly<Record<string, string>>): Promise<number> {
    if (!Object.keys(entryMap).length) return 0;
    const remapped = await update(accountId, saved => {
      const moved: {id: string; oldFolderId: string; newFolderId: string}[] = [];
      for (const row of live(saved)) {
        const nextFolderId = entryMap[row.entryId];
        if (!nextFolderId || nextFolderId === row.entryId) continue;
        const oldFolderId = row.entryId;
        row.entryId = nextFolderId;
        row.stamp = stamp(saved, row);
        const mine = saved.local[row.id];
        if (mine) {
          // Wait until canonical item entries are placed in the new folder before populating `seen`, so an intervening fill
          // never interprets missing canonical ids as user-released removals.
          mine.seen = [];
          delete mine.strangers;
        }
        moved.push({id: row.id, oldFolderId, newFolderId: nextFolderId});
      }
      return moved;
    });
    if (!remapped.length) return 0;
    // Replace copied non-canonical live-item children with canonical `itemEntryId(newFolderId, key)` entries while keeping
    // any user-added tabs untouched.
    const state = await exported(accountId).catch(() => undefined);
    if (state) {
      const latest = await read(accountId);
      const ops: LiveOperation[] = [];
      const placedSeen = new Map<string, string[]>();
      for (const {id, oldFolderId, newFolderId} of remapped) {
        const row = live(latest).find(other => other.id === id);
        const found = locate(state, newFolderId);
        if (!row || !isHere(found)) continue;
        const copiedOldItems = new Set(Object.entries(entryMap)
          .filter(([oldId]) => isItemOf(oldFolderId, oldId))
          .map(([, newId]) => newId));
        for (const child of found.children) {
          if (child.kind === 'tab' && copiedOldItems.has(child.entryId)) {
            ops.push({op: 'removeEntry', entryId: child.entryId, action: 'archive'});
          }
        }
        const remainingChildren = found.children.filter(child => !copiedOldItems.has(child.entryId));
        const items = latest.local[id]?.items ?? [];
        const plan = mergeOperations({
          folder: {entryId: newFolderId, spaceId: found.spaceId, pinned: found.pinned},
          children: remainingChildren,
          elsewhere: found.elsewhere,
          items,
          released: new Set(row.released),
          present: new Set(),
          idOf: key => itemEntryId(newFolderId, key),
          ours: entryId => isItemOf(newFolderId, entryId),
        });
        ops.push(...plan.ops);
        placedSeen.set(id, [...plan.listed.values()]);
      }
      let applied = true;
      if (ops.length) {
        try {
          await apply(accountId, ops, state);
        } catch (error) {
          applied = false;
          deps.log('remapped live folder items could not be rewritten immediately', {accountId, error: String((error as Error)?.message ?? error)});
        }
      }
      if (applied && placedSeen.size) {
        await update(accountId, saved => {
          for (const [id, seen] of placedSeen) {
            const current = live(saved).find(other => other.id === id);
            if (!current) continue;
            const mine = local(saved, id);
            mine.placed = true;
            mine.seen = seen;
          }
        });
      }
    }
    quietSync(accountId);
    return remapped.length;
  }

  /** At start, and every `tickMs`: the account's copy merged, then each folder that is due checked. */
  async function tick() {
    for (const accountId of deps.accounts()) {
      if (closed) return;
      const saved = await read(accountId);
      if (saved.off || (!saved.folders.length && !deps.cloud.enabled(accountId))) continue;
      await refresh(accountId, {due: true}).catch(() => {});
    }
  }
  async function start() {
    for (const accountId of deps.accounts()) await sync(accountId).catch(error => deps.log('the account’s live folders couldn’t be synced', {accountId, error: String((error as Error)?.message ?? error)}));
    await tick();
  }
  const close = () => {
    closed = true;
    for (const cancel of [...quiet.values(), ...settling.values()]) cancel();
    quiet.clear();
    settling.clear();
  };
  return {preview, create, place, edit, remove, refresh, markRead, marks, list, organizationChanged, settle, sync, setSwitchedOn, remapSpace, tick, start, close, read};
}
export type LiveFolders = ReturnType<typeof createLiveFolders>;
