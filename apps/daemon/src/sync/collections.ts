import {createHash, randomBytes, randomUUID} from 'node:crypto';
import {mkdir, readFile, rename, writeFile} from 'node:fs/promises';
import path from 'node:path';
import {addOperations, COLLECTION_ID, collectionIdOf, CollectionError, countLinks, documentFromExport, documentFromTabs, locateTarget, mergeOperations, parseCollectionDocument,
  type CollectionDocument, type CollectionKind, type CollectionOperation, type ExportSource, type FollowTarget} from '../../../shared/collection.ts';
import type {ExportSpace, OrganizationExport} from '../../../shared/spaces-file.ts';

export const COLLECTIONS_FILE = 'collections.json';
/** Quiet after an organization change before republishing; the least time between two updates of one collection; how often a
 * following is checked; how long the service's list is trusted for the sidebar's marks. */
export const COLLECTION_TIMING = {quietMs: 3000, minUpdateMs: 10_000, checkMs: 30 * 60_000, focusCheckMs: 2 * 60_000, listMs: 10 * 60_000, retryMs: 60_000} as const;
/** The browser applies at most this many operations in one call (aux_organization_sync_api.cc). */
const BATCH = 512;

/** A collection the account shares, as `GET /collections` lists it. `fromHere`: this Mac shared it. `kept`: its source is
 * kept off the account, so the service takes its updates only from the Mac that shared it, `sharedByName`.
 * `followers`, `opens`, `recentOpens` (the last 7 days): its reach, which only its owner is told; absent from a service
 * older than them. */
export type SharedCollection = {id: string; sourceKey: string; kind: CollectionKind; title: string; icon: string; itemCount: number; revision: number; createdAt: string; updatedAt: string;
  fromHere: boolean; kept: boolean; sharedByName: string | null; followers?: number; opens?: number; recentOpens?: number};
/** A collection this Mac follows. `token`: made at random for this following alone, it is all the service is told when the
 * following checks in for the owner's follower count (`checkedInOn`, the UTC day it last did) and when it ends. */
export type Following = {
  id: string; collectionId: string; kind: CollectionKind; title: string; icon: string; target: FollowTarget;
  map: Record<string, string>; released: string[]; revision: number; etag?: string; updatedAt: string; checkedAt: number; stopped?: boolean;
  token?: string; checkedInOn?: string;
};
/** An update the service refused for good (too large, storage full, not valid): not sent again until its document or `kept`
 * changes, or, when storage was full, until a link stops. Settings › Shared says why. */
type Held = {hash: string; kept: boolean; storage: boolean; message: string};
type Saved = {version: 1; owner: string | null; listedAt: number; shared: SharedCollection[]; sent: Record<string, string>; held: Record<string, Held>; following: Following[]; remapped?: Record<string, string>};
const EMPTY: Saved = {version: 1, owner: null, listedAt: 0, shared: [], sent: {}, held: {}, following: []};

export type Refusal = 'signed-out' | 'not-found' | 'empty' | 'too-large' | 'limit' | 'unavailable';
export type ShareSource = ExportSource | {kind: 'tabs'; title: string; tabs: {title: string; url: string}[]};
/** `keptBy`: the link is kept up to date by another Mac (its name, when known), as a Space kept off the account there. */
export type ShareResult = {ok: true; id: string; url: string; title: string; kind: CollectionKind; itemCount: number; created: boolean; keptBy?: {name: string | null}}
  | {ok: false; reason: Refusal; message: string};
type Applied = {exportRevision: number; results: {index: number; status: string; code?: string}[]};
type ServiceFailure = {status?: number; code?: string; message?: string; details?: unknown};

/** Why `preview` or `add` couldn't use a collection. */
export class CollectionsError extends Error {
  readonly code: 'NOT_FOUND' | 'STOPPED' | 'INVALID' | 'UNAVAILABLE';
  constructor(code: CollectionsError['code'], message: string) {
    super(message);
    this.code = code;
  }
}

export const SHARE_TEXT = {
  'signed-out': 'Sign in to Aux to share.',
  'not-found': 'This is no longer in the sidebar.',
  empty: 'There are no links to share here yet.',
  unloaded: 'Open this Space once, then share it.',
  offline: 'Couldn’t reach Aux. Check your connection and try again.',
  changing: 'Couldn’t share right now. Try again in a moment.',
  invalid: 'Aux couldn’t take these changes.',
} as const;

export type CollectionsDeps = {
  shareOrigin: string;
  /** The signed-in cloud user, or null when the account isn't signed in. */
  owner(accountId: number): string | null;
  /** An authenticated call to the service; a refusal throws an error with `status` and `code`. */
  service<T>(accountId: number, method: string, path: string, body?: unknown): Promise<T>;
  /** The public document (`GET /collections/:id/document`), with `If-None-Match` when `etag` is given. */
  fetchDocument(id: string, etag?: string): Promise<{status: number; etag?: string; body?: unknown}>;
  /** A following checking in (`PUT`) or ending (`DELETE`) at `/collections/:id/followers`, its token in the body; answers the
   * status. */
  follower(id: string, token: string, method: 'PUT' | 'DELETE'): Promise<number>;
  browser(accountId: number): {export(): Promise<unknown>; apply(params: object): Promise<unknown>};
  /** The content of Spaces whose group the browser hasn't loaded, as Spaces sync last saw it. */
  lastSeen(accountId: number): Promise<ExportSpace[]>;
  /** Whether a Space is on the account (else kept on each of its Macs); null when Spaces sync doesn't run for the account. */
  spaces(accountId: number): Promise<((spaceId: string) => boolean) | null>;
  exclusive<R>(accountId: number, work: () => Promise<R>): Promise<R>;
  /** Tells organization sync the browser's Spaces changed from here. */
  changed(accountId: number): void;
  /** What Settings › Shared lists changed: a link made or stopped, here or as the service's list says, a hold, a following. */
  listChanged(accountId: number): void;
  controlRoot(accountId: number): string;
  write<R>(work: () => Promise<R>): Promise<R>;
  /** Runs `work` after `ms`; answers its cancel. */
  schedule(work: () => unknown, ms: number): () => void;
  accounts(): number[];
  now?(): number;
  log(message: string, fields?: Record<string, unknown>): void;
};

const keyOf = (sourceKey: string, entryId: string) => createHash('sha256').update(`${sourceKey}:${entryId}`).digest('hex').slice(0, 20);
const hashOf = (document: CollectionDocument) => createHash('sha256').update(JSON.stringify(document)).digest('hex');
/** The state as Settings › Shared reads it: without when the service was last asked, what was last sent, or when a following was
 * last checked and its ETag, none of which it shows. Reading the list asks the service again, so those change on every read. */
const listedOf = ({owner, shared, held, following}: Saved) =>
  JSON.stringify([owner, shared, held, following.map(({checkedAt: _checked, etag: _etag, ...row}) => row)]);
const isStale = (error: unknown) => /\bSTALE_BASE\b/.test(String((error as {code?: string}).code ?? '') + String((error as Error)?.message ?? ''));
const failure = (error: unknown) => (error && typeof error === 'object' ? error : {}) as ServiceFailure;
const sourceOf = (sourceKey: string): ExportSource | undefined => {
  const [kind, id] = [sourceKey.slice(0, sourceKey.indexOf(':')), sourceKey.slice(sourceKey.indexOf(':') + 1)];
  return kind === 'space' ? {kind, spaceId: id} : kind === 'folder' ? {kind, entryId: id} : undefined;
};
/** The last Space in the browser's order (each one's `afterSpaceId` names the Space before it; unplaced ones go last). */
const lastSpaceId = (spaces: ExportSpace[]) => {
  const next = new Map(spaces.map(space => [space.afterSpaceId, space])), seen = new Set<string>();
  let last: string | null = null;
  for (let space = next.get(null); space && !seen.has(space.spaceId); space = next.get(space.spaceId)) seen.add(last = space.spaceId);
  return spaces.filter(space => !seen.has(space.spaceId)).at(-1)?.spaceId ?? last;
};

export function createCollections(deps: CollectionsDeps) {
  const now = deps.now ?? Date.now, file = (accountId: number) => path.join(deps.controlRoot(accountId), COLLECTIONS_FILE);
  const url = (id: string) => `${deps.shareOrigin}/c/${id}`;
  const queues = new Map<number, Promise<unknown>>(), passes = new Map<number, Promise<unknown>>();
  const quiet = new Map<number, () => void>(), sentAt = new Map<string, number>();
  // Each account's organization changes, counted, and the count when Spaces sync last settled: equal when this Mac's Spaces
  // hold the account's as a pass read them, with nothing changed since.
  const changes = new Map<number, number>(), settled = new Map<number, number>();
  // The Spaces the last settled pass couldn't read (`all`: the account file): not the account's latest here until one does.
  const unreadBy = new Map<number, 'all' | ReadonlySet<string>>();

  async function read(accountId: number): Promise<Saved> {
    let text: string;
    try { text = await readFile(file(accountId), 'utf8'); } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return structuredClone(EMPTY);
      throw error;
    }
    const saved = (() => { try { return JSON.parse(text) as Partial<Saved>; } catch { return undefined; } })();
    // Unreadable: started again. The service still lists what is shared; only followings made here are lost, their items stay.
    if (saved?.version !== 1 || !Array.isArray(saved.shared) || !Array.isArray(saved.following)) {
      deps.log(`${COLLECTIONS_FILE} couldn’t be read; starting it again`, {accountId});
      return structuredClone(EMPTY);
    }
    return {...structuredClone(EMPTY), ...saved} as Saved;
  }
  /** Changes the state with `change`, one change at a time for each account, and says when what Settings › Shared lists changed. */
  function update<R = void>(accountId: number, change: (saved: Saved) => R): Promise<R> {
    const run = (queues.get(accountId) ?? Promise.resolve()).catch(() => {}).then(async () => {
      const saved = await read(accountId), before = JSON.stringify(saved), listed = listedOf(saved), result = change(saved);
      if (JSON.stringify(saved) !== before) {
        const target = file(accountId), temporary = `${target}.${randomUUID()}.tmp`;
        await deps.write(async () => {
          await mkdir(path.dirname(target), {recursive: true});
          await writeFile(temporary, JSON.stringify(saved), {mode: 0o600});
          await rename(temporary, target);
        });
        if (listedOf(saved) !== listed) deps.listChanged(accountId);
      }
      return result;
    });
    queues.set(accountId, run);
    return run;
  }
  /** One pass at a time for each account (publishing, following). */
  function serial<R>(accountId: number, work: () => Promise<R>): Promise<R> {
    const run = (passes.get(accountId) ?? Promise.resolve()).catch(() => {}).then(work);
    passes.set(accountId, run);
    return run;
  }

  /** The account's shared collections from the service; its list replaces the one kept, and what was sent for a collection
   * no longer live is forgotten. Signed out: none. */
  async function relist(accountId: number): Promise<SharedCollection[]> {
    const owner = deps.owner(accountId);
    if (!owner) return update(accountId, saved => { Object.assign(saved, {owner: null, shared: [], sent: {}, held: {}, listedAt: 0}); return []; });
    const {collections} = await deps.service<{collections: SharedCollection[]}>(accountId, 'GET', '/collections');
    const freed = await update(accountId, saved => {
      // A link gone or changed elsewhere (stopped, or written from another Mac) may have freed storage.
      const listed = new Map(collections.map(row => [row.id, row.revision]));
      const mine = saved.owner === owner, moved = mine && saved.shared.some(row => listed.get(row.id) !== row.revision);
      if (!mine) Object.assign(saved, {sent: {}, held: {}, remapped: undefined});
      const resolveKey = (sourceKey: string) => {
        let current = sourceKey;
        const seen = new Set<string>();
        while (saved.remapped?.[current] && !seen.has(current)) {
          seen.add(current);
          current = saved.remapped[current]!;
        }
        return current;
      };
      const applied = collections.map(row => {
        const nextKey = resolveKey(row.sourceKey);
        return nextKey === row.sourceKey ? row : {...row, sourceKey: nextKey};
      });
      Object.assign(saved, {owner, shared: applied, listedAt: now()});
      return forget(saved, moved);
    });
    if (freed) void republish(accountId);
    return (await read(accountId)).shared;
  }
  /** Drops what was sent or held for a source no longer shared; with `freed` (a link stopped or written, which may have
   * freed storage), the holds for full storage too, so their changes go again, once. Answers whether any did. */
  function forget(saved: Saved, freed: boolean) {
    const sources = new Set(saved.shared.map(row => row.sourceKey));
    saved.sent = Object.fromEntries(Object.entries(saved.sent).filter(([sourceKey]) => sources.has(sourceKey)));
    const before = Object.keys(saved.held).length;
    saved.held = Object.fromEntries(Object.entries(saved.held).filter(([sourceKey, hold]) => sources.has(sourceKey) && !(freed && hold.storage)));
    if (saved.remapped) {
      const kept = Object.fromEntries(Object.entries(saved.remapped).filter(([, target]) => {
        let current = target;
        const seen = new Set<string>();
        while (saved.remapped?.[current] && !seen.has(current)) {
          seen.add(current);
          current = saved.remapped[current]!;
        }
        return sources.has(current);
      }));
      if (Object.keys(kept).length) saved.remapped = kept;
      else delete saved.remapped;
    }
    return freed && Object.keys(saved.held).length < before;
  }
  /** The kept list when it is the signed-in user's, else none. */
  const sharedOf = (saved: Saved, accountId: number) => saved.owner !== null && saved.owner === deps.owner(accountId) ? saved.shared : [];

  async function exported(accountId: number) {
    return await deps.browser(accountId).export() as OrganizationExport;
  }
  /** The export with each Space whose group isn't loaded given what Spaces sync last saw of it (`unloaded` when nothing). */
  async function readable(accountId: number): Promise<{state: OrganizationExport; unloaded: Set<string>}> {
    const [state, seen] = await Promise.all([exported(accountId), deps.lastSeen(accountId)]);
    const loaded = new Set(state.groups.filter(group => group.contentLoaded).map(group => group.groupKey)), before = new Map(seen.map(space => [space.spaceId, space]));
    const unloaded = new Set<string>();
    const spaces = state.spaces.map(space => {
      if (loaded.has(space.groupKey)) return space;
      const last = before.get(space.spaceId);
      if (last?.entries) return {...space, entries: last.entries};
      unloaded.add(space.spaceId);
      return space;
    });
    return {state: {...state, spaces}, unloaded};
  }

  const refuse = (reason: Refusal, message: string = SHARE_TEXT[reason as keyof typeof SHARE_TEXT]): ShareResult => ({ok: false, reason, message});
  /** A service refusal or a lost connection, as a share's answer. */
  const refusalOf = (error: unknown): ShareResult => {
    const {status, code, message} = failure(error);
    if (status === 401 || code === 'AUX_SIGN_IN_REQUIRED') return refuse('signed-out');
    if (status === 413) return refuse('too-large', message);
    if (status === 409 || status === 429) return refuse('limit', message);
    if (status === 403 && message) return refuse('unavailable', message);
    return refuse('unavailable', SHARE_TEXT.offline);
  };

  type Written = {id: string; revision: number; created: boolean; createdAt: string; updatedAt: string};
  /** Keeps what the service wrote as the account's row for the source, and what was sent for it. */
  async function written(accountId: number, sourceKey: string, document: CollectionDocument, reply: Written, fromHere: boolean, kept: boolean) {
    sentAt.set(reply.id, now());
    const row: SharedCollection = {id: reply.id, sourceKey, kind: document.kind, title: document.title, icon: document.icon, itemCount: countLinks(document), revision: reply.revision,
      createdAt: reply.createdAt, updatedAt: reply.updatedAt, fromHere, kept, sharedByName: null};
    const freed = await update(accountId, saved => {
      const owner = deps.owner(accountId);
      if (saved.owner !== owner) Object.assign(saved, {owner, shared: [], sent: {}, held: {}, listedAt: 0});
      saved.shared = [row, ...saved.shared.filter(other => other.id !== row.id && other.sourceKey !== sourceKey)];
      if (document.kind !== 'tabs') saved.sent[sourceKey] = hashOf(document);
      delete saved.held[sourceKey];
      return forget(saved, true);
    });
    if (freed) void republish(accountId);
    return row;
  }
  /** Share: the one way a link is made (or a live one given this document, from this Mac, kept or not as it is here). */
  async function publish(accountId: number, sourceKey: string, document: CollectionDocument, kept: boolean) {
    const reply = await deps.service<Written>(accountId, 'POST', '/collections', {sourceKey, document, kept});
    return {...await written(accountId, sourceKey, document, reply, true, kept), created: reply.created};
  }
  /** A live collection's new document, by id, and whether its source is kept here. The service refuses one stopped, taken
   * down or quarantined, and one kept by another Mac (or kept here but shared from another Mac); it never makes a link. */
  async function send(accountId: number, row: SharedCollection, document: CollectionDocument, kept: boolean) {
    const reply = await deps.service<Written>(accountId, 'PUT', `/collections/${encodeURIComponent(row.id)}`, {document, kept});
    await written(accountId, row.sourceKey, document, reply, row.fromHere, kept);
  }
  /** Whether the Space holding `source` is kept off the account on this Mac. Choices that can't be read, or Spaces sync off,
   * count every Space as kept: then only the Mac that shared it may update the link. */
  async function keptHere(accountId: number, spaceId: string | undefined) {
    const onAccount = await deps.spaces(accountId).catch(() => null);
    return !spaceId || !onAccount?.(spaceId);
  }

  /** A live link, as Share answers it: to copy, and who keeps it up to date when another Mac does. */
  const linked = (row: SharedCollection): ShareResult => ({ok: true, id: row.id, url: url(row.id), title: row.title, kind: row.kind, itemCount: row.itemCount, created: false,
    ...row.kept && !row.fromHere ? {keptBy: {name: row.sharedByName}} : {}});

  /** Shares a Space, folder or set of tabs (§3.1): its link, copied by the caller. A Space or folder that already has a live
   * link, from any of the account's Macs, answers that link and writes nothing: Share never takes a link over (§5). */
  async function share(accountId: number, source: ShareSource): Promise<ShareResult> {
    if (!deps.owner(accountId)) return refuse('signed-out');
    const sourceKey = source.kind === 'tabs' ? `tabs:${randomUUID()}` : source.kind === 'space' ? `space:${source.spaceId}` : `folder:${source.entryId}`;
    let document: CollectionDocument, spaceId: string | undefined;
    if (source.kind !== 'tabs') {
      // The service's list, read now: a list this Mac kept may not have heard of a link another Mac made.
      let listed: SharedCollection[];
      try { listed = await relist(accountId); } catch (error) {
        deps.log('the shared links couldn’t be read to share', {accountId, status: failure(error).status, code: failure(error).code});
        return refusalOf(error);
      }
      const live = listed.find(row => row.sourceKey === sourceKey);
      if (live) return linked(live);
    }
    try {
      if (source.kind === 'tabs') {
        document = documentFromTabs(source.title, source.tabs, index => keyOf(sourceKey, String(index)));
      } else {
        const {state, unloaded} = await readable(accountId);
        if (source.kind === 'space' && unloaded.has(source.spaceId)) return refuse('unavailable', SHARE_TEXT.unloaded);
        try {
          document = documentFromExport(state, source, entryId => keyOf(sourceKey, entryId));
          spaceId = source.kind === 'space' ? source.spaceId : state.spaces.find(space => space.entries?.some(entry => entry.entryId === source.entryId))?.spaceId;
        } catch (error) {
          // A folder may be in a Space whose content this Mac hasn't seen.
          if (error instanceof CollectionError && error.reason === 'not-found' && unloaded.size) return refuse('unavailable', SHARE_TEXT.unloaded);
          throw error;
        }
      }
    } catch (error) {
      if (error instanceof CollectionError) return error.reason === 'not-found' ? refuse('not-found') : refuse('too-large', error.message);
      deps.log('the browser’s Spaces couldn’t be read to share', {accountId, error: String(error)});
      return refuse('unavailable', SHARE_TEXT.offline);
    }
    if (!countLinks(document)) return refuse('empty');
    // Tabs are a snapshot no Mac updates.
    const kept = source.kind !== 'tabs' && await keptHere(accountId, spaceId);
    for (let attempt = 0; ; attempt++) {
      try {
        const row = await publish(accountId, sourceKey, document, kept);
        return {ok: true, id: row.id, url: url(row.id), title: row.title, kind: row.kind, itemCount: row.itemCount, created: row.created};
      } catch (error) {
        const {status, code, details} = failure(error);
        // Shared from another Mac since the list was read: its link, as the service answered it.
        const id = (details as {id?: unknown} | undefined)?.id;
        if (code === 'COLLECTION_EXISTS' && typeof id === 'string' && COLLECTION_ID.test(id)) {
          const listed = await relist(accountId).catch(() => undefined);
          const live = listed?.find(row => row.id === id);
          if (live) return linked(live);
          // An unread list can't say otherwise: the link the service named.
          if (!listed) return {ok: true, id, url: url(id), title: document.title, kind: document.kind, itemCount: countLinks(document), created: false};
          // Stopped in between: the source has no link now, so Share makes one, once. Raced again: try again later.
          if (!attempt) continue;
          deps.log('a share raced another Mac twice', {accountId});
          return refuse('unavailable', SHARE_TEXT.changing);
        }
        deps.log('a share was refused', {accountId, status, code});
        return refusalOf(error);
      }
    }
  }

  /** Stops sharing: the link stops working for everyone. One already gone counts as stopped. */
  async function stop(accountId: number, id: string): Promise<{ok: true} | {ok: false; reason: Refusal; message: string}> {
    if (!deps.owner(accountId)) return {ok: false, reason: 'signed-out', message: SHARE_TEXT['signed-out']};
    try {
      await deps.service(accountId, 'DELETE', `/collections/${encodeURIComponent(id)}`);
    } catch (error) {
      if (failure(error).status !== 404) {
        const refusal = refusalOf(error) as Extract<ShareResult, {ok: false}>;
        return {ok: false, reason: refusal.reason, message: refusal.message};
      }
    }
    const freed = await update(accountId, saved => {
      saved.shared = saved.shared.filter(row => row.id !== id);
      return forget(saved, true);
    });
    sentAt.delete(id);
    if (freed) void republish(accountId);
    return {ok: true};
  }

  // ---- republishing (§3.1) ----

  /** After an organization change: republish once the sidebar has been quiet for a moment. */
  function organizationChanged(accountId: number) {
    changes.set(accountId, (changes.get(accountId) ?? 0) + 1);
    quiet.get(accountId)?.();
    quiet.set(accountId, deps.schedule(() => {
      quiet.delete(accountId);
      return republish(accountId);
    }, COLLECTION_TIMING.quietMs));
  }
  /** Spaces sync settled a pass: this Mac's Spaces hold the account's as it read them, except those it couldn't read
   * (`unread`, organization.ts). Republishes what that changed. */
  function spacesSettled(accountId: number, unread: 'all' | ReadonlySet<string>) {
    settled.set(accountId, changes.get(accountId) ?? 0);
    unreadBy.set(accountId, unread);
    return republish(accountId);
  }
  /** Sends each live Space or folder collection whose document, or whether it is kept, changed since it was last sent, by id.
   * Only a copy that is the link's source is sent: a Space (or a folder in one) kept off the account by the Mac that shared
   * it, since each Mac keeps its own copy; one on the account once Spaces sync has settled with nothing changed since, so a
   * Mac never sends a copy from before the account's latest. A link another Mac keeps is that Mac's alone. A source not here,
   * or in a Space whose content isn't loaded, is left as it was; an update refused for good waits for a change (`Held`). */
  function republish(accountId: number): Promise<void> {
    return serial(accountId, async () => {
      if (!deps.owner(accountId)) return;
      const saved = await read(accountId), live = sharedOf(saved, accountId).filter(row => row.kind !== 'tabs');
      if (!live.length) return;
      let state: OrganizationExport;
      try { state = await exported(accountId); } catch { return; }
      // Choices that can't be read count every Space as kept: sent only from the Mac that shared it.
      const onAccount = await deps.spaces(accountId).catch(() => null);
      const unread = unreadBy.get(accountId) ?? 'all';
      // A Space on the account is the account's latest here once a pass settled with nothing changed since and read its file.
      const current = (spaceId: string) => settled.has(accountId) && settled.get(accountId) === (changes.get(accountId) ?? 0) && unread !== 'all' && !unread.has(spaceId);
      const loaded = new Set(state.groups.filter(group => group.contentLoaded).map(group => group.groupKey));
      const visible = {spaces: state.spaces.filter(space => loaded.has(space.groupKey))};
      const spaceOf = (source: ExportSource) => source.kind === 'space' ? source.spaceId : visible.spaces.find(space => space.entries?.some(entry => entry.entryId === source.entryId))?.spaceId;
      let later = 0;
      for (const row of live) {
        const source = sourceOf(row.sourceKey), spaceId = source && spaceOf(source);
        if (!source || !spaceId) continue;
        const kept = !onAccount?.(spaceId);
        if (row.kept && !row.fromHere) continue;
        if (kept ? !row.fromHere : !current(spaceId)) continue;
        let document: CollectionDocument;
        try { document = documentFromExport(visible, source, entryId => keyOf(row.sourceKey, entryId)); } catch { continue; }
        const hash = hashOf(document), hold = saved.held[row.sourceKey];
        if (saved.sent[row.sourceKey] === hash && row.kept === kept) continue;
        if (hold?.hash === hash && hold.kept === kept) continue;
        const wait = (sentAt.get(row.id) ?? 0) + COLLECTION_TIMING.minUpdateMs - now();
        if (wait > 0) { later = Math.max(later, wait); continue; }
        try {
          await send(accountId, row, document, kept);
        } catch (error) {
          const {status, code, message} = failure(error);
          deps.log('a shared collection couldn’t be updated', {accountId, id: row.id, status, code});
          // Stopped, taken down or quarantined: never shared again from here. The row goes, and the service's list says what is live.
          if (status === 403 || status === 404 || status === 410) {
            await update(accountId, latest => {
              latest.shared = latest.shared.filter(other => other.id !== row.id);
              delete latest.sent[row.sourceKey];
            });
            sentAt.delete(row.id);
            await relist(accountId).catch(() => {});
          } else if (code === 'COLLECTION_SHARED_ELSEWHERE') await relist(accountId).catch(() => {});
          // Refused for good: the same update would be again.
          else if (status === 400 || status === 413 || code === 'COLLECTION_LIMIT_REACHED') {
            const storage = code === 'COLLECTION_LIMIT_REACHED';
            await update(accountId, latest => { latest.held[row.sourceKey] = {hash, kept, storage, message: status === 400 || !message ? SHARE_TEXT.invalid : message}; });
          } else later = Math.max(later, COLLECTION_TIMING.retryMs);
        }
      }
      if (later) quiet.set(accountId, deps.schedule(() => { quiet.delete(accountId); return republish(accountId); }, later));
    });
  }

  // ---- adding and following (§3.2) ----

  /** The public document, checked. */
  async function fetchCollection(id: string, etag?: string): Promise<{status: 304} | {status: 200; etag?: string; revision: number; updatedAt: string; document: CollectionDocument}> {
    let answer;
    try { answer = await deps.fetchDocument(id, etag); } catch { throw new CollectionsError('UNAVAILABLE', SHARE_TEXT.offline); }
    if (answer.status === 304) return {status: 304};
    if (answer.status === 404) throw new CollectionsError('NOT_FOUND', 'This shared link doesn’t exist.');
    if (answer.status === 410) throw new CollectionsError('STOPPED', 'This collection is no longer shared.');
    if (answer.status !== 200) throw new CollectionsError('UNAVAILABLE', SHARE_TEXT.offline);
    const body = (answer.body ?? {}) as {revision?: unknown; updatedAt?: unknown; document?: unknown};
    try {
      const document = parseCollectionDocument(body.document);
      return {status: 200, ...answer.etag ? {etag: answer.etag} : {}, revision: Number(body.revision) || 0, updatedAt: typeof body.updatedAt === 'string' ? body.updatedAt : new Date(now()).toISOString(), document};
    } catch (error) {
      throw new CollectionsError('INVALID', (error as Error).message);
    }
  }
  const idOf = (value: string) => {
    const id = collectionIdOf(value);
    if (!id) throw new CollectionsError('NOT_FOUND', 'This isn’t a shared collection link.');
    return id;
  };

  /** A collection's document, for the Add dialog. */
  async function preview(accountId: number, value: string) {
    const id = idOf(value), found = await fetchCollection(id) as Extract<Awaited<ReturnType<typeof fetchCollection>>, {status: 200}>;
    const following = (await read(accountId)).following.find(row => row.collectionId === id && !row.stopped);
    return {id, url: url(id), revision: found.revision, updatedAt: found.updatedAt, document: found.document, itemCount: countLinks(found.document), following: following?.id ?? null};
  }

  /** Applies `ops` in the browser's batches; a batch refused for a stale base is sent again (each operation is an upsert or
   * removal by id). Answers how many the browser refused. */
  async function apply(accountId: number, ops: CollectionOperation[], state: OrganizationExport) {
    const browser = deps.browser(accountId);
    let revision = state.exportRevision, refused = 0;
    for (let offset = 0, call = 0, operationId = randomUUID(); offset < ops.length; offset += BATCH) {
      const batch = ops.slice(offset, offset + BATCH);
      for (let attempt = 0; ; attempt++) {
        try {
          const reply = await browser.apply({baseExportRevision: revision, operationId: `${operationId}/${call++}`, ops: batch}) as Applied;
          revision = reply.exportRevision;
          refused += reply.results.filter(row => row.status === 'rejected').length;
          break;
        } catch (error) {
          if (!isStale(error) || attempt === 3) throw error;
          revision = (await exported(accountId)).exportRevision;
        }
      }
    }
    if (refused) deps.log('the browser refused part of a shared collection', {accountId, refused});
    return refused;
  }

  /** Adds a collection to the sidebar as a new Space after the last one, or as a folder at the top of a Space's tabs; with
   * `follow`, it keeps following the owner's changes. */
  async function add(accountId: number, value: string, destination: {kind: 'space'} | {kind: 'folder'; spaceId: string}, follow: boolean) {
    const id = idOf(value), found = await fetchCollection(id) as Extract<Awaited<ReturnType<typeof fetchCollection>>, {status: 200}>;
    const made = await deps.exclusive(accountId, async () => {
      const state = await exported(accountId);
      if (destination.kind === 'folder') {
        const space = state.spaces.find(candidate => candidate.spaceId === destination.spaceId);
        if (!space) throw new CollectionsError('NOT_FOUND', 'That Space is no longer here.');
        if (!state.groups.some(group => group.groupKey === space.groupKey && group.contentLoaded)) throw new CollectionsError('UNAVAILABLE', SHARE_TEXT.unloaded);
      }
      const plan = addOperations(found.document, destination.kind === 'space' ? {kind: 'space', afterSpaceId: lastSpaceId(state.spaces)} : destination, randomUUID);
      await apply(accountId, plan.ops, state);
      return plan;
    });
    deps.changed(accountId);
    let followingId: string | undefined;
    if (follow) {
      followingId = randomUUID();
      const row: Following = {id: followingId, collectionId: id, kind: found.document.kind, title: found.document.title, icon: found.document.icon, target: made.target,
        ...made.state, revision: found.revision, ...found.etag ? {etag: found.etag} : {}, updatedAt: found.updatedAt, checkedAt: now(), token: newToken()};
      await update(accountId, saved => { saved.following.push(row); });
      await checkIn(accountId, row);
    }
    return {spaceId: made.target.spaceId, ...made.target.kind === 'folder' ? {entryId: made.target.entryId} : {}, ...followingId ? {followingId} : {}};
  }

  /** Stops following: the items stay, as the person's own. */
  async function unfollow(accountId: number, id: string) {
    void leave(await update(accountId, saved => {
      const ended = saved.following.filter(row => row.id === id);
      saved.following = saved.following.filter(row => row.id !== id);
      return ended;
    }));
    return {ok: true as const};
  }

  const newToken = () => randomBytes(32).toString('base64url');
  /** What each following last told the service, by following id: its check-ins and its leaving go one at a time, in order,
   * so a Stop Following during a check-in is never overtaken by it. */
  const told = new Map<string, Promise<unknown>>();
  function tell(id: string, work: () => Promise<unknown>) {
    const run = (told.get(id) ?? Promise.resolve()).then(work).catch(() => {});
    told.set(id, run);
    void run.then(() => { if (told.get(id) === run) told.delete(id); });
    return run;
  }
  /** Tells the service this following is still here, at most once a UTC day, so its owner's count of followers holds it
   * (§3.2). Only the following's own random token is sent: nothing of the person, their account or this Mac. Read again in
   * turn, so a following that ended meanwhile isn't told about. A failure, or a refusal for now (429), is tried again at the
   * next check; a link at its cap of followers (409) is asked again tomorrow. A following made before the token was has one
   * made now. */
  function checkIn(accountId: number, row: Following) {
    return tell(row.id, async () => {
      const today = new Date(now()).toISOString().slice(0, 10);
      const current = (await read(accountId)).following.find(other => other.id === row.id);
      if (!current || current.stopped || current.checkedInOn === today) return;
      const token = current.token ?? newToken();
      if (!current.token) await update(accountId, saved => { for (const other of saved.following) if (other.id === row.id) other.token ??= token; });
      const status = await deps.follower(row.collectionId, token, 'PUT').catch(() => 0);
      if (status >= 200 && status < 300 || status === 409) await update(accountId, saved => { for (const other of saved.following) if (other.id === row.id) other.checkedInOn = today; });
    });
  }
  /** Followings that ended here, already taken out of the state: each is taken off its owner's count now, not when it would go
   * quiet, after any check-in of it still under way. One the service doesn't hear about stops being counted after 30 days. */
  function leave(rows: Following[]) {
    return Promise.all(rows.filter(row => row.token && !row.stopped).map(row => tell(row.id, () => deps.follower(row.collectionId, row.token!, 'DELETE'))));
  }

  /** The rename of the target when the person kept the name (and icon) it was given. */
  function renameOps(row: Following, document: CollectionDocument, located: Exclude<ReturnType<typeof locateTarget>, 'unloaded' | undefined>): CollectionOperation[] {
    const {space, root, entries} = located;
    if (!root) {
      const name = space.name === row.title ? document.title : space.name, icon = space.icon === row.icon ? document.icon : space.icon;
      return name === space.name && icon === space.icon ? [] : [{op: 'upsertSpace', spaceId: space.spaceId, groupKey: space.groupKey, name, icon, afterSpaceId: space.afterSpaceId, theme: space.theme ?? null, mode: space.mode ?? 'system'}];
    }
    const folder = entries.find(entry => entry.entryId === root.entryId)!;
    if (folder.title !== row.title || document.title === row.title) return [];
    return [{op: 'upsertEntry', entryId: folder.entryId, spaceId: space.spaceId, pinned: folder.pinned, parentId: folder.parentId, afterId: folder.afterId, kind: 'folder', title: document.title, titleMode: 'manual', keepInSpace: folder.keepInSpace}];
  }

  /** Checks one following and merges a newer revision. Answers whether the sidebar changed. */
  async function check(accountId: number, row: Following): Promise<boolean> {
    let found;
    try {
      found = await fetchCollection(row.collectionId, row.etag);
    } catch (error) {
      if (error instanceof CollectionsError && (error.code === 'STOPPED' || error.code === 'NOT_FOUND')) {
        await update(accountId, saved => { for (const other of saved.following) if (other.id === row.id) Object.assign(other, {stopped: true, checkedAt: now()}); });
      } else deps.log('a followed collection couldn’t be checked', {accountId, id: row.id, error: String((error as Error)?.message ?? error)});
      return false;
    }
    // Still shared, so still followed: counted for its owner today.
    await checkIn(accountId, row);
    const checked = {checkedAt: now(), ...found.status === 200 && found.etag ? {etag: found.etag} : {}};
    if (found.status === 304 || found.revision === row.revision) {
      await update(accountId, saved => { for (const other of saved.following) if (other.id === row.id) Object.assign(other, checked); });
      return false;
    }
    const {document} = found;
    const merged = await deps.exclusive(accountId, async () => {
      const state = await exported(accountId), located = locateTarget(state, row.target);
      if (located === 'unloaded') return 'later' as const;
      if (!located) return 'gone' as const;
      const next = mergeOperations({document, spaceId: located.space.spaceId, root: located.root ? {entryId: located.root.entryId, pinned: located.root.pinned} : null,
        entries: located.entries, state: {map: row.map, released: row.released}, newId: randomUUID});
      const ops = [...renameOps(row, document, located), ...next.ops];
      if (ops.length) await apply(accountId, ops, state);
      const target: FollowTarget = row.target.kind === 'folder' ? {...row.target, spaceId: located.space.spaceId} : row.target;
      return {state: next.state, target, changed: ops.length > 0};
    });
    if (merged === 'later') return false;
    await update(accountId, saved => {
      if (merged === 'gone') { saved.following = saved.following.filter(other => other.id !== row.id); return; }
      for (const other of saved.following) if (other.id === row.id)
        Object.assign(other, {...checked, ...merged.state, target: merged.target, revision: found.revision, title: document.title, icon: document.icon, kind: document.kind, updatedAt: found.updatedAt});
    });
    if (merged === 'gone') {
      deps.log('a followed collection’s Space or folder was removed; no longer following it', {accountId, id: row.id});
      void leave([row]);
      return false;
    }
    return merged.changed;
  }

  /** Checks the account's followings: the ones named, else each not checked in `olderThan`. Answers how many changed. */
  function refresh(accountId: number, {ids, olderThan = 0}: {ids?: string[]; olderThan?: number} = {}): Promise<{updated: number}> {
    return serial(accountId, async () => {
      const all = (await read(accountId)).following;
      if (!all.some(row => !row.stopped)) return {updated: 0};
      // A following whose Space or folder the person removed ends here, changed or not.
      const state = await exported(accountId).catch(() => undefined);
      const removed = state ? new Set(all.filter(row => locateTarget(state, row.target) === undefined).map(row => row.id)) : new Set<string>();
      if (removed.size) {
        await update(accountId, saved => { saved.following = saved.following.filter(row => !removed.has(row.id)); });
        void leave(all.filter(row => removed.has(row.id)));
        deps.log('followed collections whose Space or folder was removed are no longer followed', {accountId, count: removed.size});
      }
      const rows = all.filter(row => !removed.has(row.id) && !row.stopped && (ids ? ids.includes(row.id) : now() - row.checkedAt >= olderThan));
      let updated = 0;
      for (const row of rows) if (await check(accountId, row).catch(error => { deps.log('a followed collection couldn’t be updated', {accountId, id: row.id, error: String(error)}); return false; })) updated++;
      if (updated) deps.changed(accountId);
      return {updated};
    });
  }

  // ---- what Settings and the sidebar show ----

  /** What the sidebar marks: the Spaces and folders shared from this account, and the ones this Mac follows. Never waits on
   * the service; a list older than a few minutes is read again behind it. */
  async function marks(accountId: number) {
    const saved = await read(accountId), shared = sharedOf(saved, accountId);
    if (deps.owner(accountId) && now() - saved.listedAt >= COLLECTION_TIMING.listMs) void relist(accountId).catch(() => {});
    return {
      shared: shared.flatMap(row => {
        const source = sourceOf(row.sourceKey);
        return source ? [{kind: source.kind, sourceId: source.kind === 'space' ? source.spaceId : source.entryId, id: row.id, url: url(row.id)}] : [];
      }),
      following: saved.following.filter(row => !row.stopped).map(row => ({kind: row.target.kind, targetId: row.target.kind === 'space' ? row.target.spaceId : row.target.entryId, id: row.id, url: url(row.collectionId), title: row.title})),
    };
  }

  /** Settings › Shared: what the account shares (from the service when it answers) and what this Mac follows. */
  async function list(accountId: number) {
    const signedIn = !!deps.owner(accountId);
    let shared = signedIn ? await relist(accountId).catch(() => undefined) : [];
    const saved = await read(accountId);
    shared ??= sharedOf(saved, accountId);
    const state = await readable(accountId).then(found => found.state, () => undefined);
    const here = (row: SharedCollection) => {
      const source = sourceOf(row.sourceKey);
      if (!source || !state) return null;
      try { documentFromExport(state, source, () => 'k'); return true; } catch { return false; }
    };
    const where = (target: FollowTarget) => state?.spaces.find(space => space.spaceId === target.spaceId)?.name ?? null;
    return {
      signedIn,
      // `held`: why this Mac's latest changes weren't taken, until they change.
      shared: shared.map(row => ({id: row.id, url: url(row.id), kind: row.kind, title: row.title, icon: row.icon, itemCount: row.itemCount, updatedAt: row.updatedAt, live: row.kind !== 'tabs', sourceHere: here(row),
        held: saved.held[row.sourceKey]?.message ?? null, keptBy: row.kept && !row.fromHere ? {name: row.sharedByName ?? null} : null,
        // The link's reach, as the service last counted it; null from a service that doesn't count.
        followers: row.followers ?? null, opens: row.opens ?? null, recentOpens: row.recentOpens ?? null})),
      following: saved.following.map(row => ({id: row.id, collectionId: row.collectionId, url: url(row.collectionId), title: row.title, icon: row.icon, kind: row.kind,
        target: {kind: row.target.kind, spaceName: where(row.target)}, updatedAt: row.updatedAt, state: row.stopped ? 'stopped' as const : 'following' as const})),
    };
  }

  /** Remaps active shared collections and followings when a Space moves to a new id / entry ids. */
  async function remapSpace(accountId: number, fromSpaceId: string, toSpaceId: string, entryMap: Readonly<Record<string, string>>): Promise<number> {
    if (!fromSpaceId || !toSpaceId || fromSpaceId === toSpaceId) return 0;
    const remapKey = (sourceKey: string) => {
      if (sourceKey === `space:${fromSpaceId}`) return `space:${toSpaceId}`;
      if (sourceKey.startsWith('folder:')) {
        const nextEntry = entryMap[sourceKey.slice('folder:'.length)];
        if (nextEntry) return `folder:${nextEntry}`;
      }
      return undefined;
    };
    const remappedCount = await update(accountId, saved => {
      let count = 0;
      for (const row of saved.shared) {
        const nextKey = remapKey(row.sourceKey);
        if (!nextKey || nextKey === row.sourceKey) continue;
        const oldKey = row.sourceKey;
        row.sourceKey = nextKey;
        saved.remapped = {...saved.remapped, [oldKey]: nextKey};
        if (Object.hasOwn(saved.sent, oldKey)) {
          saved.sent[nextKey] = saved.sent[oldKey]!;
          delete saved.sent[oldKey];
        }
        if (Object.hasOwn(saved.held, oldKey)) {
          saved.held[nextKey] = saved.held[oldKey]!;
          delete saved.held[oldKey];
        }
        count++;
      }
      for (const row of saved.following) {
        let touched = false;
        if (row.target.kind === 'space' && row.target.spaceId === fromSpaceId) {
          row.target = {kind: 'space', spaceId: toSpaceId};
          touched = true;
        } else if (row.target.kind === 'folder' && (row.target.spaceId === fromSpaceId || entryMap[row.target.entryId])) {
          row.target = {
            kind: 'folder',
            spaceId: row.target.spaceId === fromSpaceId ? toSpaceId : row.target.spaceId,
            entryId: entryMap[row.target.entryId] ?? row.target.entryId,
          };
          touched = true;
        }
        if (touched) {
          row.map = Object.fromEntries(Object.entries(row.map).map(([itemKey, entryId]) => [itemKey, entryMap[entryId] ?? entryId]));
          count++;
        }
      }
      return count;
    });
    return remappedCount;
  }

  /** At start: the service's list for each signed-in account, then each following not checked lately. */
  async function start() {
    for (const accountId of deps.accounts()) {
      if (deps.owner(accountId)) await relist(accountId).catch(error => deps.log('the shared collections couldn’t be listed', {accountId, error: String((error as Error)?.message ?? error)}));
      await refresh(accountId, {olderThan: COLLECTION_TIMING.checkMs}).catch(() => {});
    }
  }

  const close = () => { for (const cancel of quiet.values()) cancel(); quiet.clear(); };
  return {share, stop, marks, list, preview, add, unfollow, refresh, organizationChanged, spacesSettled, republish, remapSpace, start, close, read};
}
export type Collections = ReturnType<typeof createCollections>;
