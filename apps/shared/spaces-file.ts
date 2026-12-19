
export const SPACES_FILE_FORMAT = 'aux.spaces';
export const SPACES_FILE_VERSION = 1;
export const SPACES_FILE_EXTENSION = '.auxspaces';

/** What the browser holds, at most (aux_organization_sync_api.cc): longer names and titles are cut at a character
 * boundary, and a longer link is left out. */
const NATIVE_BYTES = {name: 1024, icon: 256, title: 4096, url: 32768};
/** The most folders an item sits in (organization_model.h kMaxDepth counts the item too; sync's MAX_ENTRY_DEPTH). */
const MAX_DEPTH = 127;

export type TitleMode = 'manual' | 'automatic';
export type SpaceItem =
  | {type: 'tab'; title: string; titleMode: TitleMode; url: string; keep: boolean}
  | {type: 'folder'; title: string; keep: boolean; children: SpaceItem[]};
export type Bookmark = {type: 'url'; title: string; url: string} | {type: 'folder'; title: string; children: Bookmark[]};
export type BookmarkRoot = 'bar' | 'other' | 'mobile' | 'space';
export type FileSpace = {
  /** The Space's id where it was exported: an import tells a Space already on this Mac by it. */
  id: string;
  name: string;
  icon: string;
  /** Whether the Space keeps its own sign-ins and site data. */
  isolated: boolean;
  theme: Record<string, unknown> | null;
  mode: 'system' | 'light' | 'dark';
  /** Whether it synced with the account. */
  sync: boolean;
  pinned: SpaceItem[];
  tabs: SpaceItem[];
  /** The bookmarks bar, Other and Mobile for the Space that holds them; `space` for the Space's own. */
  bookmarks: Partial<Record<BookmarkRoot, Bookmark[]>>;
  /** False when the Space's pins, tabs and bookmarks were not loaded on the exporting Mac: the file has its name only. */
  complete: boolean;
};
export type SpacesFile = {format: typeof SPACES_FILE_FORMAT; version: typeof SPACES_FILE_VERSION; exportedAt: string; app: {name: 'Aux'; version: string}; spaces: FileSpace[]};

/** The browser's organization export, as `Aux.getOrganizationSyncState` answers it. */
export type ExportEntry = {entryId: string; kind: 'tab' | 'folder'; pinned: boolean; parentId: string | null; afterId: string | null; title: string; titleMode: TitleMode; launchUrl?: string; keepInSpace: boolean};
export type ExportBookmark = {uuid: string; kind: 'url' | 'folder'; root: BookmarkRoot; parentId: string | null; afterId: string | null; title: string; url?: string};
export type ExportSpace = {spaceId: string; groupKey: string; afterSpaceId: string | null; name: string; icon: string; theme?: Record<string, unknown> | null; mode?: string; bookmarkHome?: boolean; entries?: ExportEntry[]; bookmarks?: ExportBookmark[];
  /** The Space's archived folders by entry id (Undo brings them back; never synced): a live folder there waits instead of ending. */
  archivedFolders?: string[]};
export type OrganizationExport = {exportRevision: number; groups: {groupKey: string; isolated: boolean; contentLoaded: boolean}[]; spaces: ExportSpace[]};

/** Rows of one scope in sibling order: each row's `afterId` names the row before it. */
export function orderedRows<T>(rows: readonly T[], afterOf: (row: T) => string | null, idOf: (row: T) => string): T[] {
  if (rows.length < 2) return rows.slice();
  const seen = new Set<string>();
  let previous: string | null = null;
  for (const row of rows) {
    const id = idOf(row);
    if (afterOf(row) !== previous || seen.has(id)) break;
    seen.add(id);
    previous = id;
  }
  if (seen.size === rows.length) return rows.slice();

  seen.clear();
  const after = new Map<string | null, T>();
  for (const row of rows) after.set(afterOf(row), row);
  const out: T[] = [];
  for (let row = after.get(null); row && !seen.has(idOf(row)); row = after.get(idOf(row))) {
    seen.add(idOf(row));
    out.push(row);
  }
  // A broken chain keeps the unplaced rows in their original export order.
  if (out.length < rows.length) {
    for (const row of rows) if (!seen.has(idOf(row))) out.push(row);
  }
  return out;
}
const ordered = <T extends {afterId: string | null}>(rows: readonly T[], idOf: (row: T) => string): T[] => orderedRows(rows, row => row.afterId, idOf);
/** Spaces in the browser's order, exactly as a Spaces file orders them. */
export const orderedSpaces = (spaces: readonly ExportSpace[]): ExportSpace[] => orderedRows(spaces, space => space.afterSpaceId, space => space.spaceId);

function addBelow<T extends {parentId: string | null}>(below: Map<string | null, T[]>, row: T) {
  let list = below.get(row.parentId);
  if (!list) below.set(row.parentId, list = []);
  list.push(row);
}

function tree<T extends {parentId: string | null; afterId: string | null}, I>(rows: T[], idOf: (row: T) => string, make: (row: T, children: () => I[]) => I): I[] {
  const below = new Map<string | null, T[]>();
  for (const row of rows) addBelow(below, row);
  const level = (parentId: string | null): I[] => ordered(below.get(parentId) ?? [], idOf).map(row => make(row, () => level(idOf(row))));
  return level(null);
}

const entryTree = (rows: ExportEntry[]): SpaceItem[] => tree(rows, row => row.entryId, (row, children): SpaceItem => row.kind === 'folder'
  ? {type: 'folder', title: row.title, keep: row.keepInSpace, children: children()}
  : {type: 'tab', title: row.title, titleMode: row.titleMode, url: row.launchUrl ?? '', keep: row.keepInSpace});
const bookmarkTree = (rows: ExportBookmark[]): Bookmark[] => tree(rows, row => row.uuid, (row, children): Bookmark => row.kind === 'folder'
  ? {type: 'folder', title: row.title, children: children()} : {type: 'url', title: row.title, url: row.url ?? ''});

/** The file for `spaceIds` (every Space when empty), in the browser's order. `sync(id)` is whether the Space syncs. */
export function spacesFile(state: OrganizationExport, {spaceIds, sync, now, appVersion}: {spaceIds: readonly string[]; sync(spaceId: string): boolean; now: Date; appVersion: string}): SpacesFile {
  const isolated = new Set(state.groups.filter(group => group.isolated).map(group => group.groupKey));
  const chosen = new Set(spaceIds);
  const spaces = orderedSpaces(state.spaces)
    .filter(space => !chosen.size || chosen.has(space.spaceId))
    .map((space): FileSpace => {
      const complete = Array.isArray(space.entries) && Array.isArray(space.bookmarks);
      const entries = space.entries ?? [], marks = space.bookmarks ?? [];
      const roots = (['bar', 'other', 'mobile', 'space'] as const).map(root => [root, bookmarkTree(marks.filter(row => row.root === root))] as const).filter(([, rows]) => rows.length);
      return {id: space.spaceId, name: space.name, icon: space.icon, isolated: isolated.has(space.groupKey), theme: space.theme ?? null,
        mode: space.mode === 'light' || space.mode === 'dark' ? space.mode : 'system', sync: sync(space.spaceId),
        pinned: entryTree(entries.filter(row => row.pinned)), tabs: entryTree(entries.filter(row => !row.pinned)),
        bookmarks: Object.fromEntries(roots), complete};
    });
  return {format: SPACES_FILE_FORMAT, version: SPACES_FILE_VERSION, exportedAt: now.toISOString(), app: {name: 'Aux', version: appVersion}, spaces};
}

// ---- reading a file ----

export class SpacesFileError extends Error {
  /** Set when the message calls a Space with no name by its number (“Space 2”), so a page can say that in the reader's
   * words while a Space really named so keeps its name. */
  unnamedSpace?: number;
}
const fail = (message: string): never => { throw new SpacesFileError(message); };
const isObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const text = (value: unknown, what: string) => typeof value === 'string' ? value : fail(`${what} isn’t text.`);

/** `folders`: how many folders the list's items sit in. */
function items(value: unknown, where: string, folders: number): SpaceItem[] {
  if (!Array.isArray(value)) return fail(`The pins or tabs of “${where}” aren’t a list.`);
  if (value.length && folders > MAX_DEPTH) return fail(`“${where}” has pins or tabs in more than ${MAX_DEPTH} nested folders.`);
  return value.map((item: unknown): SpaceItem => {
    if (!isObject(item)) return fail(`A pin or tab in “${where}” isn’t readable.`);
    const title = text(item.title, `A title in “${where}”`), keep = item.keep !== false;
    if (item.type === 'folder') return {type: 'folder', title, keep, children: items(item.children, where, folders + 1)};
    if (item.type !== 'tab') return fail(`“${where}” has an item that is neither a tab nor a folder.`);
    return {type: 'tab', title, titleMode: item.titleMode === 'automatic' ? 'automatic' : 'manual', url: text(item.url, `A link in “${where}”`), keep};
  });
}

/** `folders`: how many folders the list's bookmarks sit in once imported (the bar, Other and Mobile go in one more). */
function bookmarks(value: unknown, where: string, folders: number): Bookmark[] {
  if (!Array.isArray(value)) return fail(`The bookmarks of “${where}” aren’t a list.`);
  if (value.length && folders > MAX_DEPTH) return fail(`“${where}” has bookmarks in more than ${MAX_DEPTH} nested folders once imported (the bookmarks bar, Other Bookmarks and Mobile Bookmarks each go in a folder of their own).`);
  return value.map((item: unknown): Bookmark => {
    if (!isObject(item)) return fail(`A bookmark in “${where}” isn’t readable.`);
    const title = text(item.title, `A bookmark title in “${where}”`);
    if (item.type === 'folder') return {type: 'folder', title, children: bookmarks(item.children, where, folders + 1)};
    if (item.type !== 'url') return fail(`“${where}” has a bookmark that is neither a link nor a folder.`);
    return {type: 'url', title, url: text(item.url, `A bookmark link in “${where}”`)};
  });
}

/** The Spaces a file holds, checked throughout; a file that isn't one says why in words. */
export function parseSpacesFile(source: string): SpacesFile {
  let file: unknown;
  try { file = JSON.parse(source); } catch { return fail('This isn’t a Spaces file: it isn’t JSON.'); }
  if (!isObject(file) || file.format !== SPACES_FILE_FORMAT) return fail('This isn’t a Spaces file exported from Aux.');
  if (typeof file.version === 'number' && file.version > SPACES_FILE_VERSION) return fail('This Spaces file was made by a newer Aux. Update Aux to import it.');
  if (file.version !== SPACES_FILE_VERSION) return fail('This Spaces file’s version isn’t one Aux knows.');
  if (!Array.isArray(file.spaces) || !file.spaces.length) return fail('This Spaces file holds no Spaces.');
  const spaces = file.spaces.map((space: unknown, index): FileSpace => {
    if (!isObject(space)) return fail(`Space ${index + 1} in this file isn’t readable.`);
    const name = text(space.name, `The name of Space ${index + 1}`);
    const where = name || `Space ${index + 1}`;
    try { return readSpace(space, name, where); } catch (error) {
      if (!name && error instanceof SpacesFileError) error.unnamedSpace = index + 1;
      throw error;
    }
  });
  return {format: SPACES_FILE_FORMAT, version: SPACES_FILE_VERSION, exportedAt: typeof file.exportedAt === 'string' ? file.exportedAt : '',
    app: {name: 'Aux', version: isObject(file.app) && typeof file.app.version === 'string' ? file.app.version : ''}, spaces};
}

/** One Space of a file, its name read already; `where` is how a message names it. */
function readSpace(space: Record<string, unknown>, name: string, where: string): FileSpace {
  if (space.theme !== null && space.theme !== undefined && !isObject(space.theme)) return fail(`The theme of “${where}” isn’t readable.`);
  if (space.bookmarks !== undefined && !isObject(space.bookmarks)) return fail(`The bookmarks of “${where}” aren’t readable.`);
  const marks = (space.bookmarks ?? {}) as Record<string, unknown>;
  return {
    id: typeof space.id === 'string' ? space.id : '', name, icon: typeof space.icon === 'string' ? space.icon : '',
    isolated: space.isolated === true, theme: (space.theme as Record<string, unknown> | null | undefined) ?? null,
    mode: space.mode === 'light' || space.mode === 'dark' ? space.mode : 'system', sync: space.sync !== false,
    pinned: items(space.pinned ?? [], where, 0), tabs: items(space.tabs ?? [], where, 0),
    // The bar, Other and Mobile are imported each in a folder of the Space's own bookmarks (importOperations).
    bookmarks: Object.fromEntries((['bar', 'other', 'mobile', 'space'] as const).filter(root => marks[root] !== undefined).map(root => [root, bookmarks(marks[root], where, root === 'space' ? 0 : 1)])),
    complete: space.complete !== false,
  };
}

/** How much a Space holds, as a review lists it. */
export function countsOf(space: FileSpace): {pins: number; tabs: number; bookmarks: number} {
  const count = (list: readonly (SpaceItem | Bookmark)[]): number => list.reduce((sum, item) => sum + (item.type === 'folder' ? count(item.children) : 1), 0);
  return {pins: count(space.pinned), tabs: count(space.tabs), bookmarks: Object.values(space.bookmarks).reduce((sum, list) => sum + count(list ?? []), 0)};
}

const entryIdOf = (row: ExportEntry) => row.entryId;
const isEntryFolder = (row: ExportEntry) => row.kind === 'folder';
const bookmarkIdOf = (row: ExportBookmark) => row.uuid;
const isBookmarkFolder = (row: ExportBookmark) => row.kind === 'folder';

function countedLeaves<T extends {parentId: string | null; afterId: string | null}>(below: Map<string | null, T[]>, idOf: (row: T) => string, isFolder: (row: T) => boolean, parentId: string | null = null): number {
  const rows = below.get(parentId);
  if (!rows) return 0;
  if (rows.length === 1) {
    const row = rows[0]!;
    return isFolder(row) ? countedLeaves(below, idOf, isFolder, idOf(row)) : 1;
  }
  // When sibling IDs are distinct, `ordered()` is a permutation and order does not change the leaf count.
  const seen = new Set<string>();
  let count = 0;
  for (const row of rows) {
    const id = idOf(row);
    if (seen.has(id)) {
      count = 0;
      for (const item of ordered(rows, idOf)) count += isFolder(item) ? countedLeaves(below, idOf, isFolder, idOf(item)) : 1;
      return count;
    }
    seen.add(id);
    count += isFolder(row) ? countedLeaves(below, idOf, isFolder, idOf(row)) : 1;
  }
  return count;
}

/** How much a browser-exported Space holds, exactly as `countsOf` counts its file tree, without building the tree. */
export function countsOfExport(space: ExportSpace): {pins: number; tabs: number; bookmarks: number} {
  let pins = 0, tabs = 0, bookmarks = 0;
  if (space.entries?.length) {
    const pinned = new Map<string | null, ExportEntry[]>(), regular = new Map<string | null, ExportEntry[]>();
    for (const row of space.entries) addBelow(row.pinned ? pinned : regular, row);
    pins = countedLeaves(pinned, entryIdOf, isEntryFolder);
    tabs = countedLeaves(regular, entryIdOf, isEntryFolder);
  }
  if (space.bookmarks?.length) {
    const marks: Record<BookmarkRoot, Map<string | null, ExportBookmark[]>> = {bar: new Map(), other: new Map(), mobile: new Map(), space: new Map()};
    for (const row of space.bookmarks) {
      if (Object.hasOwn(marks, row.root)) addBelow(marks[row.root], row);
    }
    bookmarks = countedLeaves(marks.bar, bookmarkIdOf, isBookmarkFolder)
      + countedLeaves(marks.other, bookmarkIdOf, isBookmarkFolder)
      + countedLeaves(marks.mobile, bookmarkIdOf, isBookmarkFolder)
      + countedLeaves(marks.space, bookmarkIdOf, isBookmarkFolder);
  }
  return {pins, tabs, bookmarks};
}

// ---- importing ----

const utf8 = new TextEncoder();
/** `value` cut to at most `bytes` UTF-8 bytes, at a character boundary (as sync's fitText). */
function fit(value: string, bytes: number): string {
  if (value.length * 3 <= bytes) return value;
  const {read} = utf8.encodeInto(value, new Uint8Array(bytes));
  return read === value.length ? value : value.slice(0, read);
}

export type ImportOperation = Record<string, unknown> & {op: string};
export type ImportPlan = {ops: ImportOperation[]; spaces: {index: number; spaceId: string; name: string; sync: boolean}[]; linksLeftOut: number};

const HOME_FOLDERS: Record<Exclude<BookmarkRoot, 'space'>, string> = {bar: 'Bookmarks Bar', other: 'Other Bookmarks', mobile: 'Mobile Bookmarks'};

/** The organization operations that add the file's Spaces at `indexes` as new Spaces, after `afterSpaceId`, in the
 * file's order: each with new ids (`newId`), an isolated one in a new group of its own, its pins and tabs, and its
 * bookmarks in the Space's own bookmarks (a home Space's bar, Other and Mobile each as a folder there). Parents come
 * before their children, each after its sibling, as the browser applies them. */
export function importOperations(file: SpacesFile, indexes: readonly number[], {afterSpaceId, newId}: {afterSpaceId: string | null; newId(): string}): ImportPlan {
  const ops: ImportOperation[] = [], spaces: ImportPlan['spaces'] = [];
  let previous = afterSpaceId, linksLeftOut = 0;
  const url = (value: string) => value && (value.length * 3 <= NATIVE_BYTES.url || utf8.encode(value).length <= NATIVE_BYTES.url) ? value : (linksLeftOut++, undefined);
  for (const index of indexes) {
    const space = file.spaces[index];
    if (!space) continue;
    const spaceId = newId(), groupKey = space.isolated ? newId() : 'default';
    if (space.isolated) ops.push({op: 'ensureGroup', groupKey, isolated: true});
    ops.push({op: 'upsertSpace', spaceId, groupKey, name: fit(space.name, NATIVE_BYTES.name), icon: fit(space.icon, NATIVE_BYTES.icon), afterSpaceId: previous, theme: space.theme, mode: space.mode});
    const addItems = (list: SpaceItem[], pinned: boolean, parentId: string | null) => {
      let afterId: string | null = null;
      for (const item of list) {
        const link = item.type === 'tab' ? url(item.url) : undefined;
        if (item.type === 'tab' && link === undefined) continue;
        const entryId = newId();
        ops.push({op: 'upsertEntry', entryId, spaceId, pinned, parentId, afterId, kind: item.type, title: fit(item.title, NATIVE_BYTES.title),
          titleMode: item.type === 'tab' ? item.titleMode : 'manual', ...item.type === 'tab' ? {launchUrl: link} : {}, keepInSpace: item.keep});
        afterId = entryId;
        if (item.type === 'folder') addItems(item.children, pinned, entryId);
      }
    };
    addItems(space.pinned, true, null);
    addItems(space.tabs, false, null);
    // The first Space in a new isolated group is its home. Native shows only plain roots
    // there, while an additional Space in the default group owns a tagged folder.
    const bookmarkRoot = space.isolated ? 'bar' : 'space';
    if (space.isolated && Object.values(space.bookmarks).some(list => list?.length))
      ops.push({op: 'setBookmarkHome', groupKey, spaceId});
    const addBookmarks = (list: Bookmark[], parentId: string | null, after: string | null = null) => {
      let afterId = after;
      for (const item of list) {
        const link = item.type === 'url' ? url(item.url) : undefined;
        if (item.type === 'url' && link === undefined) continue;
        const uuid = newId();
        ops.push({op: 'upsertBookmark', uuid, spaceId, root: bookmarkRoot, parentId, afterId, kind: item.type, title: fit(item.title, NATIVE_BYTES.title), ...item.type === 'url' ? {url: link} : {}});
        afterId = uuid;
        if (item.type === 'folder') addBookmarks(item.children, uuid);
      }
      return afterId;
    };
    let last = addBookmarks(space.bookmarks.space ?? [], null);
    for (const root of ['bar', 'other', 'mobile'] as const) {
      if (!space.bookmarks[root]?.length) continue;
      last = addBookmarks([{type: 'folder', title: HOME_FOLDERS[root], children: space.bookmarks[root]}], null, last);
    }
    spaces.push({index, spaceId, name: space.name, sync: space.sync});
    previous = spaceId;
  }
  return {ops, spaces, linksLeftOut};
}

// ---- the bookmarks file ----

const escape = (value: string) => value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** The Spaces as a Netscape bookmarks file, which every browser imports: a folder for each Space, holding Pinned, Tabs and
 * its bookmarks (the bar, Other and Mobile each in a folder of its own). */
export function spacesBookmarksHtml(file: SpacesFile): string {
  const lines: string[] = [];
  const folder = (title: string, indent: string, body: () => void) => {
    lines.push(`${indent}<DT><H3>${escape(title)}</H3>`, `${indent}<DL><p>`);
    body();
    lines.push(`${indent}</DL><p>`);
  };
  const list = (entries: readonly (SpaceItem | Bookmark)[], indent: string) => {
    for (const item of entries) {
      if (item.type === 'folder') folder(item.title, indent, () => list(item.children, `${indent}    `));
      else lines.push(`${indent}<DT><A HREF="${escape(item.url)}">${escape(item.title || item.url)}</A>`);
    }
  };
  const section = (title: string, entries: readonly (SpaceItem | Bookmark)[] | undefined, indent: string) => {
    if (entries?.length) folder(title, indent, () => list(entries, `${indent}    `));
  };
  for (const space of file.spaces) {
    folder(space.name || 'Space', '    ', () => {
      section('Pinned', space.pinned, '        ');
      section('Tabs', space.tabs, '        ');
      list(space.bookmarks.space ?? [], '        ');
      for (const root of ['bar', 'other', 'mobile'] as const) section(HOME_FOLDERS[root], space.bookmarks[root], '        ');
    });
  }
  return ['<!DOCTYPE NETSCAPE-Bookmark-file-1>', '<!-- This is an automatically generated file. It will be read and overwritten. DO NOT EDIT! -->',
    '<META HTTP-EQUIV="Content-Type" CONTENT="text/html; charset=UTF-8">', '<TITLE>Bookmarks</TITLE>', '<H1>Bookmarks</H1>', '<DL><p>', ...lines, '</DL><p>', ''].join('\n');
}
