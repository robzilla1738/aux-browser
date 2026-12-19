// Paired-phone Space bookmarks sync (`remoteControl.bookmarks`): reads and edits the account's browser bookmarks per Space
// through the same organization bridge and exclusivity lock as Settings › Spaces (`namespaces/spaces.ts`), keeping canonical
// Chromium UUIDs and notifying Mac-to-Mac organization sync on every local write.
import {randomUUID} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import {z} from 'zod';
import {orderedRows, orderedSpaces, type BookmarkRoot, type ExportBookmark, type ExportSpace, type OrganizationExport} from '../../../shared/spaces-file.ts';
import type {SpaceChoices} from '../sync/space-sync-choices.ts';

export const BOOKMARKS_PROCEDURE = 'remoteControl.bookmarks';

/** Chromium limits (aux_organization_sync_api.cc): titles cut at a UTF-8 boundary, longer URLs refused. */
const MAX_TITLE_BYTES = 4096;
const MAX_URL_BYTES = 32768;
const MAX_DEPTH = 127;
const BATCH_SIZE = 512;
const ROOTS: readonly BookmarkRoot[] = ['bar', 'other', 'mobile', 'space'];

const UUID = z.string().regex(/^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/).transform(value => value.toLowerCase());
const ROOT = z.enum(['bar', 'other', 'mobile', 'space']);

const requestSchema = z.discriminatedUnion('action', [
  z.object({action: z.literal('list')}),
  z.object({
    action: z.literal('add'),
    spaceId: UUID,
    root: ROOT.optional(),
    parentId: UUID.nullable().optional(),
    kind: z.enum(['url', 'folder']).default('url'),
    title: z.string(),
    url: z.string().optional(),
    id: UUID.optional(),
  }),
  z.object({
    action: z.literal('update'),
    id: UUID,
    title: z.string().optional(),
    url: z.string().optional(),
  }),
  z.object({
    action: z.literal('remove'),
    id: UUID,
  }),
]);

export type RemoteBookmarkNode =
  | {id: string; kind: 'url'; root: BookmarkRoot; parentId: string | null; title: string; url: string}
  | {id: string; kind: 'folder'; root: BookmarkRoot; parentId: string | null; title: string; children: RemoteBookmarkNode[]};

export type RemoteBookmarkSpace = {
  id: string;
  name: string;
  icon: string;
  isolated: boolean;
  sync: boolean;
  complete: boolean;
  bookmarkHome: boolean;
  bookmarks: Partial<Record<BookmarkRoot, RemoteBookmarkNode[]>>;
};

export type RemoteBookmarksList = {
  exportRevision: number;
  spaces: RemoteBookmarkSpace[];
};

type ApplyResultRow = {index: number; status: 'applied' | 'unchanged' | 'deferred' | 'rejected'; code?: string};
type Applied = {exportRevision: number; results: ApplyResultRow[]};
type Settled = {
  registers: Record<string, {v: boolean; t: number}>;
  exported: SpaceChoices;
  lastExport: {groups?: OrganizationExport['groups']; spaces?: unknown[]} | null;
} | null;

export type RemoteBookmarksDeps = {
  exportState(accountId: number): Promise<OrganizationExport>;
  apply(accountId: number, params: {baseExportRevision: number; operationId: string; ops: Record<string, unknown>[]}): Promise<Applied>;
  exclusive<R>(accountId: number, action: () => Promise<R>): Promise<R>;
  settled(accountId: number): Promise<Settled>;
  readChoices(accountId: number): Promise<SpaceChoices>;
  changed(accountId: number, event: {origin: string}): void;
  newId?: () => string;
};

const utf8 = new TextEncoder();
const failed = (code: string, message: string) => Object.assign(new Error(message), {code});
const isStale = (error: unknown) => /\bSTALE_BASE\b/.test(`${String((error as {code?: string} | null)?.code ?? '')} ${String((error as Error | null)?.message ?? '')}`);
const isBrowserNotReady = (error: unknown) => (error as {code?: string} | null)?.code === 'BROWSER_NOT_READY';

function fitUtf8(value: string, maxBytes: number): string {
  if (value.length * 3 <= maxBytes) return value;
  const {read} = utf8.encodeInto(value, new Uint8Array(maxBytes));
  return read === value.length ? value : value.slice(0, read);
}

function validateUrl(raw: string | undefined): string {
  const trimmed = raw?.trim() ?? '';
  if (!trimmed) throw failed('BAD_REQUEST', 'A bookmark URL is required.');
  if (utf8.encode(trimmed).length > MAX_URL_BYTES) throw failed('BAD_REQUEST', 'That bookmark URL is too long.');
  try { new URL(trimmed); } catch { throw failed('BAD_REQUEST', 'That bookmark URL is not valid.'); }
  return trimmed;
}

function rejectionMessage(code?: string): string {
  switch (code) {
    case 'BOOKMARKS_NOT_LOADED': return 'Aux bookmarks are still loading on this Mac. Try again in a moment.';
    case 'BOOKMARK_HOME_MISMATCH': return 'That Space does not hold the Bookmarks Bar.';
    case 'BOOKMARK_ID_CONFLICT': return 'A different bookmark already uses that identifier.';
    case 'BOOKMARK_NOT_EMPTY': return 'That bookmark folder is not empty.';
    case 'INVALID_BOOKMARK_PARENT': return 'That bookmark folder is no longer available.';
    case 'INVALID_BOOKMARK_URL': return 'That bookmark URL is not valid.';
    case 'GROUP_NOT_LOADED': return 'Open that isolated Space on your Mac before changing its bookmarks.';
    default: return code ? `This Mac could not update bookmarks (${code}).` : 'This Mac could not update bookmarks.';
  }
}

function buildRootTree(rows: readonly ExportBookmark[], root: BookmarkRoot): RemoteBookmarkNode[] {
  const byId = new Map<string, ExportBookmark>();
  for (const row of rows) byId.set(row.uuid, row);
  const below = new Map<string | null, ExportBookmark[]>();
  const add = (parentId: string | null, row: ExportBookmark) => {
    let list = below.get(parentId);
    if (!list) below.set(parentId, list = []);
    list.push(row);
  };
  for (const row of rows) {
    const parent = row.parentId ? byId.get(row.parentId) : undefined;
    const effectiveParent = parent && parent.kind === 'folder' && parent.uuid !== row.uuid ? parent.uuid : null;
    add(effectiveParent, row);
  }
  const visited = new Set<string>();
  const level = (parentId: string | null, depth: number): RemoteBookmarkNode[] => {
    if (depth > MAX_DEPTH) return [];
    const siblings = orderedRows(below.get(parentId) ?? [], row => row.afterId, row => row.uuid);
    const out: RemoteBookmarkNode[] = [];
    for (const row of siblings) {
      if (visited.has(row.uuid)) continue;
      visited.add(row.uuid);
      if (row.kind === 'folder') {
        out.push({id: row.uuid, kind: 'folder', root, parentId, title: row.title, children: level(row.uuid, depth + 1)});
      } else {
        out.push({id: row.uuid, kind: 'url', root, parentId, title: row.title, url: row.url ?? ''});
      }
    }
    return out;
  };
  return level(null, 0);
}

function spaceIsBookmarkHome(space: ExportSpace): boolean {
  if (typeof space.bookmarkHome === 'boolean') return space.bookmarkHome;
  return (space.bookmarks ?? []).some(row => row.root === 'bar' || row.root === 'other' || row.root === 'mobile');
}

function findBookmark(state: OrganizationExport, id: string): {space: ExportSpace; bookmark: ExportBookmark} | null {
  for (const space of state.spaces) {
    const found = (space.bookmarks ?? []).find(row => row.uuid === id);
    if (found) return {space, bookmark: found};
  }
  return null;
}

function collectSubtreePostOrder(rows: readonly ExportBookmark[], rootId: string): string[] {
  const childrenByParent = new Map<string, ExportBookmark[]>();
  for (const row of rows) {
    if (!row.parentId) continue;
    let list = childrenByParent.get(row.parentId);
    if (!list) childrenByParent.set(row.parentId, list = []);
    list.push(row);
  }
  const out: string[] = [];
  const visited = new Set<string>();
  const visit = (id: string, depth: number) => {
    if (visited.has(id) || depth > MAX_DEPTH) return;
    visited.add(id);
    for (const child of orderedRows(childrenByParent.get(id) ?? [], row => row.afterId, row => row.uuid)) {
      visit(child.uuid, depth + 1);
    }
    out.push(id);
  };
  visit(rootId, 0);
  return out;
}

export function createRemoteBookmarks(deps: RemoteBookmarksDeps) {
  const newId = deps.newId ?? randomUUID;

  const exported = async (accountId: number, {allowSettledFallback}: {allowSettledFallback: boolean}): Promise<OrganizationExport> => {
    const settledPromise = deps.settled(accountId);
    let state: OrganizationExport;
    try {
      state = await deps.exportState(accountId);
    } catch (error) {
      const settled = await settledPromise;
      const savedSpaces = (settled?.lastExport?.spaces ?? []) as ExportSpace[];
      if (allowSettledFallback && isBrowserNotReady(error) && savedSpaces.length > 0) {
        return {exportRevision: 0, groups: settled?.lastExport?.groups ?? [], spaces: savedSpaces};
      }
      throw error;
    }
    const settled = await settledPromise;
    const loaded = new Set(state.groups.filter(group => group.contentLoaded).map(group => group.groupKey));
    const before = new Map(((settled?.lastExport?.spaces ?? []) as ExportSpace[]).map(space => [space.spaceId, space]));
    return {
      ...state,
      spaces: state.spaces.map(space => loaded.has(space.groupKey) || !before.has(space.spaceId) ? space : {...before.get(space.spaceId), ...space}),
    };
  };

  const syncsOf = async (accountId: number) => {
    const [made, settled] = await Promise.all([deps.readChoices(accountId), deps.settled(accountId)]);
    return (spaceId: string) => {
      const mine = made[spaceId], account = settled?.registers[spaceId];
      if (mine && !isDeepStrictEqual(mine, settled?.exported[spaceId])) return mine.sync;
      return account ? account.v : mine?.sync ?? true;
    };
  };

  async function list(accountId: number): Promise<RemoteBookmarksList> {
    const [state, syncs] = await Promise.all([exported(accountId, {allowSettledFallback: true}), syncsOf(accountId)]);
    const isolated = new Set(state.groups.filter(group => group.isolated).map(group => group.groupKey));
    const spaces = orderedSpaces(state.spaces).map((space): RemoteBookmarkSpace => {
      const marks = space.bookmarks ?? [];
      const byRoot: Partial<Record<BookmarkRoot, RemoteBookmarkNode[]>> = {};
      for (const root of ROOTS) {
        const tree = buildRootTree(marks.filter(row => row.root === root), root);
        if (tree.length > 0) byRoot[root] = tree;
      }
      return {
        id: space.spaceId,
        name: space.name,
        icon: space.icon,
        isolated: isolated.has(space.groupKey),
        sync: syncs(space.spaceId),
        complete: Array.isArray(space.bookmarks),
        bookmarkHome: spaceIsBookmarkHome(space),
        bookmarks: byRoot,
      };
    });
    return {exportRevision: state.exportRevision, spaces};
  }

  async function add(accountId: number, data: Extract<z.infer<typeof requestSchema>, {action: 'add'}>) {
    const url = data.kind === 'url' ? validateUrl(data.url) : undefined;
    const title = fitUtf8(data.title, MAX_TITLE_BYTES);
    const uuid = data.id ?? newId();

    const applied = await deps.exclusive(accountId, async () => {
      for (let attempt = 0; ; attempt++) {
        const state = await exported(accountId, {allowSettledFallback: false});
        const space = state.spaces.find(candidate => candidate.spaceId === data.spaceId);
        if (!space) throw failed('NOT_FOUND', 'That Space is no longer in Aux.');

        const existing = (space.bookmarks ?? []).find(row => row.uuid === uuid);
        if (existing) {
          return {exportRevision: state.exportRevision, id: uuid, spaceId: space.spaceId, root: existing.root, parentId: existing.parentId, deferred: false, changed: false};
        }

        const isHome = spaceIsBookmarkHome(space);
        let root: BookmarkRoot;
        let parentId: string | null = null;
        if (data.parentId != null) {
          const parent = (space.bookmarks ?? []).find(row => row.uuid === data.parentId);
          if (!parent) throw failed('NOT_FOUND', 'That bookmark folder is no longer in Aux.');
          if (parent.kind !== 'folder') throw failed('BAD_REQUEST', 'Bookmarks can only be added inside a folder.');
          if (data.root && data.root !== parent.root) throw failed('BAD_REQUEST', 'That folder belongs to a different bookmark root.');
          root = parent.root;
          parentId = parent.uuid;
        } else {
          root = data.root ?? (isHome ? 'bar' : 'space');
          if (!isHome && root !== 'space') throw failed('BAD_REQUEST', 'Only the home Space holds Bookmarks Bar, Other Bookmarks, and Mobile Bookmarks.');
          if (isHome && root === 'space') throw failed('BAD_REQUEST', 'The home Space stores bookmarks in Bookmarks Bar, Other Bookmarks, or Mobile Bookmarks.');
        }

        const siblings = orderedRows((space.bookmarks ?? []).filter(row => row.root === root && row.parentId === parentId), row => row.afterId, row => row.uuid);
        const afterId = siblings.at(-1)?.uuid ?? null;
        const op: Record<string, unknown> = {
          op: 'upsertBookmark',
          uuid,
          spaceId: space.spaceId,
          root,
          parentId,
          afterId,
          kind: data.kind,
          title,
          ...(url !== undefined ? {url} : {}),
        };
        try {
          const reply = await deps.apply(accountId, {baseExportRevision: state.exportRevision, operationId: newId(), ops: [op]});
          const row = reply.results[0];
          if (row?.status === 'rejected') throw failed(row.code ?? 'BOOKMARK_WRITE_FAILED', rejectionMessage(row.code));
          return {exportRevision: reply.exportRevision, id: uuid, spaceId: space.spaceId, root, parentId, deferred: row?.status === 'deferred', changed: true};
        } catch (error) {
          if (!isStale(error) || attempt === 3) throw error;
        }
      }
    });

    if (applied.changed) deps.changed(accountId, {origin: 'local'});
    return {
      exportRevision: applied.exportRevision,
      id: applied.id,
      spaceId: applied.spaceId,
      root: applied.root,
      parentId: applied.parentId,
      deferred: applied.deferred,
    };
  }

  async function update(accountId: number, data: Extract<z.infer<typeof requestSchema>, {action: 'update'}>) {
    if (data.title === undefined && data.url === undefined) {
      throw failed('BAD_REQUEST', 'Provide a title or URL to update.');
    }
    const nextUrlInput = data.url !== undefined ? validateUrl(data.url) : undefined;
    const nextTitleInput = data.title !== undefined ? fitUtf8(data.title, MAX_TITLE_BYTES) : undefined;

    const applied = await deps.exclusive(accountId, async () => {
      for (let attempt = 0; ; attempt++) {
        const state = await exported(accountId, {allowSettledFallback: false});
        const found = findBookmark(state, data.id);
        if (!found) throw failed('NOT_FOUND', 'That bookmark is no longer in Aux.');
        const {space, bookmark} = found;
        if (bookmark.kind === 'folder' && nextUrlInput !== undefined) {
          throw failed('BAD_REQUEST', 'Bookmark folders do not have a URL.');
        }

        const siblings = orderedRows(
          (space.bookmarks ?? []).filter(row => row.root === bookmark.root && row.parentId === bookmark.parentId),
          row => row.afterId,
          row => row.uuid,
        );
        const index = siblings.findIndex(row => row.uuid === bookmark.uuid);
        const afterId = index > 0 ? siblings[index - 1]!.uuid : null;
        const url = bookmark.kind === 'url' ? (nextUrlInput ?? bookmark.url) : undefined;
        if (bookmark.kind === 'url' && !url) throw failed('BAD_REQUEST', 'A bookmark URL is required.');
        const op: Record<string, unknown> = {
          op: 'upsertBookmark',
          uuid: bookmark.uuid,
          spaceId: space.spaceId,
          root: bookmark.root,
          parentId: bookmark.parentId,
          afterId,
          kind: bookmark.kind,
          title: nextTitleInput ?? bookmark.title,
          ...(url !== undefined ? {url} : {}),
        };
        try {
          const reply = await deps.apply(accountId, {baseExportRevision: state.exportRevision, operationId: newId(), ops: [op]});
          const row = reply.results[0];
          if (row?.status === 'rejected') throw failed(row.code ?? 'BOOKMARK_WRITE_FAILED', rejectionMessage(row.code));
          return {exportRevision: reply.exportRevision, id: bookmark.uuid, spaceId: space.spaceId, deferred: row?.status === 'deferred'};
        } catch (error) {
          if (!isStale(error) || attempt === 3) throw error;
        }
      }
    });

    deps.changed(accountId, {origin: 'local'});
    return applied;
  }

  async function remove(accountId: number, data: Extract<z.infer<typeof requestSchema>, {action: 'remove'}>) {
    const applied = await deps.exclusive(accountId, async () => {
      let totalRemoved = 0;
      let anyDeferred = false;
      for (let attempt = 0; ; attempt++) {
        const state = await exported(accountId, {allowSettledFallback: false});
        const found = findBookmark(state, data.id);
        if (!found) {
          return {exportRevision: state.exportRevision, id: data.id, removed: totalRemoved > 0, removedCount: totalRemoved, deferred: anyDeferred};
        }
        const ids = collectSubtreePostOrder(found.space.bookmarks ?? [], found.bookmark.uuid);
        const ops = ids.map(uuid => ({op: 'removeBookmark', uuid}));
        let revision = state.exportRevision;
        let stale = false;
        const operationId = newId();
        for (let offset = 0, batch = 0; offset < ops.length; offset += BATCH_SIZE, batch++) {
          const slice = ops.slice(offset, offset + BATCH_SIZE);
          try {
            const reply = await deps.apply(accountId, {baseExportRevision: revision, operationId: `${operationId}/${batch}`, ops: slice});
            revision = reply.exportRevision;
            for (const row of reply.results) {
              if (row.status === 'rejected') throw failed(row.code ?? 'BOOKMARK_WRITE_FAILED', rejectionMessage(row.code));
              if (row.status === 'deferred') anyDeferred = true;
              if (row.status === 'applied' || row.status === 'deferred') totalRemoved++;
            }
          } catch (error) {
            if (!isStale(error) || attempt === 3) throw error;
            stale = true;
            break;
          }
        }
        if (!stale) {
          return {exportRevision: revision, id: data.id, removed: totalRemoved > 0, removedCount: totalRemoved, deferred: anyDeferred};
        }
      }
    });

    if (applied.removed) deps.changed(accountId, {origin: 'local'});
    return applied;
  }

  return {
    async call(accountId: number, input: unknown) {
      const parsed = requestSchema.safeParse(input);
      if (!parsed.success) throw failed('BAD_REQUEST', 'Invalid bookmarks request.');
      switch (parsed.data.action) {
        case 'list': return list(accountId);
        case 'add': return add(accountId, parsed.data);
        case 'update': return update(accountId, parsed.data);
        case 'remove': return remove(accountId, parsed.data);
      }
    },
  };
}
