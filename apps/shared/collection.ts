import type {ExportEntry, ExportSpace, OrganizationExport} from './spaces-file.ts';

export const COLLECTION_FORMAT = 'aux.collection';
export const COLLECTION_VERSION = 1;
/** The bounds of a document (§1.1), as the service enforces them. */
export const COLLECTION_LIMITS = {items: 5000, depth: 32, documentBytes: 2_000_000, title: 200, itemTitle: 1000, url: 8192, iconBytes: 64} as const;
/** A collection id: 18 random bytes, base64url. */
export const COLLECTION_ID = /^[A-Za-z0-9_-]{24}$/;
const KEY = /^[A-Za-z0-9_-]{1,64}$/;

export type CollectionKind = 'space' | 'folder' | 'tabs';
export type CollectionItem =
  | {type: 'link'; key: string; title: string; url: string}
  | {type: 'folder'; key: string; title: string; children: CollectionItem[]};
export type CollectionDocument = {format: typeof COLLECTION_FORMAT; version: typeof COLLECTION_VERSION; kind: CollectionKind; title: string; icon: string; pinned: CollectionItem[]; items: CollectionItem[]};

const utf8 = new TextEncoder();

/** `text` trimmed and cut to `max` characters, never inside a surrogate pair. */
function cut(text: string, max: number) {
  const trimmed = text.trim();
  if (trimmed.length <= max) return trimmed;
  const end = /[\uD800-\uDBFF]/.test(trimmed[max - 1]!) ? max - 1 : max;
  return trimmed.slice(0, end).trimEnd();
}

/** The address as a collection may hold it: `http:` or `https:`, with a host, no user name or password, at most 8,192
 * characters. Anything else (`chrome:`, `file:`, an extension page, a sign-in in the address) is left out. */
export function shareableUrl(value: string | undefined): string | undefined {
  if (!value || value.length > COLLECTION_LIMITS.url || !URL.canParse(value)) return undefined;
  const url = new URL(value);
  return (url.protocol === 'http:' || url.protocol === 'https:') && url.hostname && !url.username && !url.password ? value : undefined;
}

/** The collection id in `value`: an id, or a share page's address (`https://share.withaux.com/c/<id>`, any query). */
export function collectionIdOf(value: string): string | undefined {
  const text = value.trim();
  if (COLLECTION_ID.test(text)) return text;
  if (!URL.canParse(text)) return undefined;
  const url = new URL(text), id = /^\/c\/([A-Za-z0-9_-]{24})\/?$/.exec(url.pathname)?.[1];
  return url.protocol === 'https:' || url.protocol === 'http:' ? id : undefined;
}

/** Every item, depth first, pinned items first. */
export function* walk(document: Pick<CollectionDocument, 'pinned' | 'items'>): Generator<CollectionItem> {
  const stack = [...document.items].reverse().concat([...document.pinned].reverse());
  for (let item = stack.pop(); item; item = stack.pop()) {
    yield item;
    if (item.type === 'folder') stack.push(...[...item.children].reverse());
  }
}

/** How many links (not folders) the document holds. */
export const countLinks = (document: Pick<CollectionDocument, 'pinned' | 'items'>) => {
  let links = 0;
  for (const item of walk(document)) if (item.type === 'link') links++;
  return links;
};

/** Why a document can't be shared or used. */
export class CollectionError extends Error {
  readonly reason: 'not-found' | 'too-large' | 'invalid';
  constructor(reason: CollectionError['reason'], message: string) {
    super(message);
    this.reason = reason;
  }
}

/** Throws `too-large` past the bounds (§1.1); a real sidebar is far under them. */
function bounded(document: CollectionDocument): CollectionDocument {
  let items = 0, depth = 0;
  const levels: [CollectionItem[], number][] = [[document.pinned, 1], [document.items, 1]];
  for (let next = levels.pop(); next; next = levels.pop()) {
    const [list, level] = next;
    for (const item of list) {
      items++;
      if (item.type === 'folder') { depth = Math.max(depth, level); levels.push([item.children, level + 1]); }
    }
  }
  if (items > COLLECTION_LIMITS.items) throw new CollectionError('too-large', `A shared collection holds at most ${COLLECTION_LIMITS.items} links and folders.`);
  if (depth > COLLECTION_LIMITS.depth) throw new CollectionError('too-large', `Folders in a shared collection can be at most ${COLLECTION_LIMITS.depth} deep.`);
  if (utf8.encode(JSON.stringify(document)).length > COLLECTION_LIMITS.documentBytes) throw new CollectionError('too-large', 'A shared collection is at most 2 MB.');
  return document;
}

/** The document's icon: a Space's emoji or Aux glyph (`glyph:<key>`); none for the placeholder or one past 64 bytes. */
const iconOf = (icon: string | undefined) => icon && icon !== '◉' && utf8.encode(icon).length <= COLLECTION_LIMITS.iconBytes ? icon : '';

const DEFAULT_TITLE: Record<CollectionKind, string> = {space: 'Space', folder: 'Folder', tabs: 'Tabs'};
const titleOf = (title: string, kind: CollectionKind) => cut(title, COLLECTION_LIMITS.title) || DEFAULT_TITLE[kind];

/** Entries of one scope in sibling order: each one's `afterId` names the one before it; a broken chain keeps every entry. */
function ordered(rows: ExportEntry[]): ExportEntry[] {
  const after = new Map(rows.map(row => [row.afterId, row])), out: ExportEntry[] = [], seen = new Set<string>();
  for (let row = after.get(null); row && !seen.has(row.entryId); row = after.get(row.entryId)) {
    seen.add(row.entryId);
    out.push(row);
  }
  return [...out, ...rows.filter(row => !seen.has(row.entryId))];
}

/** The items below `parentId` among `entries` (one Space's), in the sidebar's order. A tab without a shareable address is
 * left out; a folder stays even when empty. */
function itemsOf(entries: ExportEntry[], parentId: string | null, pinned: boolean | undefined, keyOf: (entryId: string) => string): CollectionItem[] {
  const below = new Map<string | null, ExportEntry[]>();
  for (const entry of entries) below.set(entry.parentId, [...below.get(entry.parentId) ?? [], entry]);
  const level = (parent: string | null, top: boolean): CollectionItem[] => ordered((below.get(parent) ?? []).filter(entry => !top || pinned === undefined || entry.pinned === pinned)).flatMap((entry): CollectionItem[] => {
    const title = cut(entry.title, COLLECTION_LIMITS.itemTitle);
    if (entry.kind === 'folder') return [{type: 'folder', key: keyOf(entry.entryId), title, children: level(entry.entryId, false)}];
    const url = shareableUrl(entry.launchUrl);
    return url ? [{type: 'link', key: keyOf(entry.entryId), title, url}] : [];
  });
  return level(parentId, true);
}

export type ExportSource = {kind: 'space'; spaceId: string} | {kind: 'folder'; entryId: string};

/** The document for a Space or folder from the browser's organization export: a Space's pins, folders and the tabs kept in
 * it (what the export holds; loose tabs never are); a folder's contents. `keyOf(entryId)` gives each item its stable key.
 * Throws `not-found` when the source isn't in `state`, `too-large` past the bounds. */
export function documentFromExport(state: Pick<OrganizationExport, 'spaces'>, source: ExportSource, keyOf: (entryId: string) => string): CollectionDocument {
  if (source.kind === 'space') {
    const space = state.spaces.find(candidate => candidate.spaceId === source.spaceId);
    if (!space) throw new CollectionError('not-found', 'This Space is no longer here.');
    const entries = space.entries ?? [];
    return bounded({format: COLLECTION_FORMAT, version: COLLECTION_VERSION, kind: 'space', title: titleOf(space.name, 'space'), icon: iconOf(space.icon),
      pinned: itemsOf(entries, null, true, keyOf), items: itemsOf(entries, null, false, keyOf)});
  }
  for (const space of state.spaces) {
    const folder = space.entries?.find(entry => entry.entryId === source.entryId && entry.kind === 'folder');
    if (folder) return bounded({format: COLLECTION_FORMAT, version: COLLECTION_VERSION, kind: 'folder', title: titleOf(folder.title, 'folder'), icon: '',
      pinned: [], items: itemsOf(space.entries!, folder.entryId, undefined, keyOf)});
  }
  throw new CollectionError('not-found', 'This folder is no longer here.');
}

/** The document for a set of tabs, as they are now; tabs without a shareable address are left out. `keyOf(index)` gives each
 * its key. */
export function documentFromTabs(title: string, tabs: readonly {title: string; url: string}[], keyOf: (index: number) => string): CollectionDocument {
  const items = tabs.flatMap((tab, index): CollectionItem[] => {
    const url = shareableUrl(tab.url);
    return url ? [{type: 'link', key: keyOf(index), title: cut(tab.title, COLLECTION_LIMITS.itemTitle), url}] : [];
  });
  return bounded({format: COLLECTION_FORMAT, version: COLLECTION_VERSION, kind: 'tabs', title: titleOf(title, 'tabs'), icon: '', pinned: [], items});
}

/** A document from elsewhere (the service, a page), checked as the service checks one (§1.1) before Aux uses any of it.
 * Iterative, so a hostile one can't exhaust the stack. Throws `invalid` or `too-large`. */
export function parseCollectionDocument(value: unknown): CollectionDocument {
  const invalid = (why: string): never => { throw new CollectionError('invalid', `This shared collection can’t be read (${why}).`); };
  const record = (item: unknown): item is Record<string, unknown> => !!item && typeof item === 'object' && !Array.isArray(item);
  if (!record(value)) return invalid('not a collection');
  const {format, version, kind, title, icon, pinned, items} = value;
  if (format !== COLLECTION_FORMAT || version !== COLLECTION_VERSION) return invalid('an unknown format');
  if (kind !== 'space' && kind !== 'folder' && kind !== 'tabs') return invalid('an unknown kind');
  if (typeof title !== 'string' || !title.trim() || title.trim().length > COLLECTION_LIMITS.title) return invalid('its title');
  if (typeof icon !== 'string' || utf8.encode(icon).length > COLLECTION_LIMITS.iconBytes) return invalid('its icon');
  if (!Array.isArray(pinned) || !Array.isArray(items) || (kind !== 'space' && pinned.length)) return invalid('its items');
  const keys = new Set<string>();
  let count = 0;
  const copy = (list: unknown[], depth: number): CollectionItem[] => {
    const out: CollectionItem[] = [];
    // Children are copied level by level with an explicit queue, never by recursion on the raw value.
    const queue: {list: unknown[]; into: CollectionItem[]; depth: number}[] = [{list, into: out, depth}];
    for (let next = queue.shift(); next; next = queue.shift()) {
      for (const item of next.list) {
        if (++count > COLLECTION_LIMITS.items) throw new CollectionError('too-large', 'This shared collection is too large.');
        if (!record(item) || typeof item.key !== 'string' || !KEY.test(item.key) || keys.has(item.key)) return invalid('an item’s key');
        if (typeof item.title !== 'string' || item.title.length > COLLECTION_LIMITS.itemTitle) return invalid('an item’s title');
        keys.add(item.key);
        if (item.type === 'link') {
          const url = typeof item.url === 'string' ? shareableUrl(item.url) : undefined;
          if (!url) return invalid('an item’s address');
          next.into.push({type: 'link', key: item.key, title: item.title, url});
        } else if (item.type === 'folder' && Array.isArray(item.children)) {
          if (next.depth > COLLECTION_LIMITS.depth) throw new CollectionError('too-large', 'This shared collection’s folders are too deep.');
          const children: CollectionItem[] = [];
          next.into.push({type: 'folder', key: item.key, title: item.title, children});
          queue.push({list: item.children, into: children, depth: next.depth + 1});
        } else return invalid('an item’s type');
      }
    }
    return out;
  };
  const document: CollectionDocument = {format: COLLECTION_FORMAT, version: COLLECTION_VERSION, kind, title: title.trim(), icon, pinned: copy(pinned, 1), items: copy(items, 1)};
  return bounded(document);
}

// ---- adding and following (§3.2) ----

export type CollectionOperation = Record<string, unknown> & {op: string};
/** What a following remembers between updates: each item's key → the entry it is here, and the keys the person took over
 * (moved out of the target or removed), which are never put back. */
export type FollowState = {map: Record<string, string>; released: string[]};
/** Where a followed collection lives: a Space of its own, or a folder in a Space. */
export type FollowTarget = {kind: 'space'; spaceId: string} | {kind: 'folder'; spaceId: string; entryId: string};

const linkFields = (item: Extract<CollectionItem, {type: 'link'}>) => ({title: item.title, titleMode: item.title ? 'manual' : 'automatic', launchUrl: item.url});
const sameUrl = (a: string | undefined, b: string) => {
  if (a === b) return true;
  return !!a && URL.canParse(a) && URL.canParse(b) && new URL(a).href === new URL(b).href;
};

/** The entries below `rootId` (every entry of the Space when null), the root not included. */
function scopeOf(entries: ExportEntry[], rootId: string | null): ExportEntry[] {
  if (rootId === null) return entries;
  const below = new Map<string | null, ExportEntry[]>();
  for (const entry of entries) below.set(entry.parentId, [...below.get(entry.parentId) ?? [], entry]);
  const out: ExportEntry[] = [], stack = [...below.get(rootId) ?? []];
  for (let entry = stack.pop(); entry; entry = stack.pop()) {
    out.push(entry);
    stack.push(...below.get(entry.entryId) ?? []);
  }
  return out;
}

/** The indexes (into `values`) of a longest strictly increasing run of `values`. */
function longestRising(values: number[]): Set<number> {
  const tails: number[] = [], back = new Array<number>(values.length).fill(-1);
  values.forEach((value, index) => {
    let low = 0, high = tails.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if (values[tails[middle]!]! < value) low = middle + 1; else high = middle;
    }
    if (low > 0) back[index] = tails[low - 1]!;
    tails[low] = index;
  });
  const out = new Set<number>();
  for (let index = tails.at(-1) ?? -1; index >= 0; index = back[index]!) out.add(index);
  return out;
}

/** The operations that bring the target in line with `document`, and the following's next state. Known items are updated in
 * place; of the collection's items already in a list, the most that are already in order stay put, and only the rest move
 * (each just after the item before it), so the person's own items between them stay where they are. New items are added;
 * ones gone from the document are archived (restorable), except a folder still holding the person's own items, which stays
 * theirs. An item the person moved out of the target or removed is
 * released: never put back, nor anything inside it. What the person added in the target is left alone. Parents come before
 * their children, each item after the one before it, as the browser applies them; archiving comes last.
 *
 * `entries` are the target Space's entries now (none for a target just made); `root` is the folder the collection fills, or
 * null for a whole Space, where pinned items go to the pins and the rest to the tabs. */
export function mergeOperations({document, spaceId, root, entries, state, newId}: {
  document: CollectionDocument; spaceId: string; root: {entryId: string; pinned: boolean} | null; entries: ExportEntry[]; state: FollowState; newId(): string;
}): {ops: CollectionOperation[]; state: FollowState} {
  const scope = scopeOf(entries, root?.entryId ?? null), here = new Map(scope.map(entry => [entry.entryId, entry]));
  const released = new Set(state.released);
  for (const [key, entryId] of Object.entries(state.map)) if (!here.has(entryId)) released.add(key);
  const listOf = (parentId: string | null, pinned: boolean) => `${parentId}|${pinned}`;

  // 1. Where each item goes: its entry (known, else new), its list, in the document's order, parents first.
  type Placed = {item: CollectionItem; entryId: string; known: ExportEntry | undefined; parentId: string | null; pinned: boolean; list: string};
  const placed: Placed[] = [], map: Record<string, string> = {}, theirs = new Set<string>();
  // Inside a released folder everything is the person's too, wherever it is now.
  const release = (item: CollectionItem) => {
    for (const inner of walk({pinned: [], items: [item]})) {
      released.add(inner.key);
      if (state.map[inner.key]) theirs.add(state.map[inner.key]!);
    }
  };
  const assign = (items: CollectionItem[], parentId: string | null, pinned: boolean) => {
    for (const item of items) {
      if (released.has(item.key)) { release(item); continue; }
      const found = here.get(state.map[item.key] ?? ''), known = found?.kind === (item.type === 'link' ? 'tab' : 'folder') ? found : undefined;
      const entryId = known?.entryId ?? newId();
      map[item.key] = entryId;
      placed.push({item, entryId, known, parentId, pinned, list: listOf(parentId, pinned)});
      if (item.type === 'folder') assign(item.children, entryId, pinned);
    }
  };
  if (root) assign([...document.pinned, ...document.items], root.entryId, root.pinned);
  else {
    assign(document.pinned, null, true);
    assign(document.items, null, false);
  }

  // 2. In each list, the known items already in it that stay where they are.
  const position = new Map<string, number>(), lists = new Map<string, ExportEntry[]>();
  for (const entry of scope) lists.set(listOf(entry.parentId, entry.pinned), [...lists.get(listOf(entry.parentId, entry.pinned)) ?? [], entry]);
  for (const list of lists.values()) ordered(list).forEach((entry, index) => position.set(entry.entryId, index));
  const stays = new Set<string>(), byList = new Map<string, Placed[]>();
  for (const row of placed) if (row.known && listOf(row.known.parentId, row.known.pinned) === row.list) byList.set(row.list, [...byList.get(row.list) ?? [], row]);
  for (const rows of byList.values()) for (const index of longestRising(rows.map(row => position.get(row.entryId)!))) stays.add(rows[index]!.entryId);

  // 3. The operations: a move or a new item goes after the item before it; one that stays is only updated, where it is.
  const ops: CollectionOperation[] = [], previous = new Map<string, string | null>(), mapped = new Set(Object.values(map));
  const moves = (entryId: string) => mapped.has(entryId) && !stays.has(entryId);
  for (const {item, entryId, known, parentId, pinned, list} of placed) {
    const before = previous.get(list) ?? null, kind = item.type === 'link' ? 'tab' : 'folder';
    previous.set(list, entryId);
    const fields = item.type === 'link' ? linkFields(item) : {title: item.title, titleMode: 'manual'};
    if (known && stays.has(entryId)) {
      const same = item.type === 'folder' ? known.title === item.title : sameUrl(known.launchUrl, item.url) && (item.title ? known.title === item.title : known.titleMode === 'automatic');
      if (same) continue;
      // Kept after what is before it now, unless that one moves in this merge.
      const after = known.afterId && !moves(known.afterId) ? known.afterId : before;
      ops.push({op: 'upsertEntry', entryId, spaceId, pinned, parentId, afterId: after, kind, ...fields, keepInSpace: true});
      continue;
    }
    ops.push({op: 'upsertEntry', entryId, spaceId, pinned, parentId, afterId: before, kind, ...fields, keepInSpace: true});
  }

  // Gone from the document: archived, each once (inside an archived folder it goes with the folder). A gone folder that still
  // holds the person's own items stays, as theirs, with them in it; only the collection's items in it are archived.
  const mirrored = Object.values(state.map).filter(entryId => here.has(entryId));
  const gone = new Set(mirrored.filter(entryId => !mapped.has(entryId) && !theirs.has(entryId)));
  const children = new Map<string, ExportEntry[]>();
  for (const entry of scope) if (entry.parentId) children.set(entry.parentId, [...children.get(entry.parentId) ?? [], entry]);
  // An item the collection still has moves out above, taking what is inside it along, so it holds nothing here.
  const holdsTheirs = (entryId: string): boolean => (children.get(entryId) ?? []).some(child => !mapped.has(child.entryId) && (!gone.has(child.entryId) || holdsTheirs(child.entryId)));
  const archived = new Set([...gone].filter(entryId => !holdsTheirs(entryId)));
  for (const entryId of archived) if (!archived.has(here.get(entryId)!.parentId ?? '')) ops.push({op: 'removeEntry', entryId, action: 'archive'});
  const keys = new Set([...walk(document)].map(item => item.key));
  return {ops, state: {map, released: [...released].filter(key => keys.has(key)).sort()}};
}

/** The operations that add `document` to the sidebar, and the following's first state: as a new Space after `afterSpaceId`
 * (pins as pins, everything else as tabs kept in the Space), or as one folder at the top of a Space's tabs, its pinned items
 * first. */
export function addOperations(document: CollectionDocument, destination: {kind: 'space'; afterSpaceId: string | null} | {kind: 'folder'; spaceId: string}, newId: () => string): {ops: CollectionOperation[]; target: FollowTarget; state: FollowState} {
  if (destination.kind === 'space') {
    const spaceId = newId();
    const merged = mergeOperations({document, spaceId, root: null, entries: [], state: {map: {}, released: []}, newId});
    return {ops: [{op: 'upsertSpace', spaceId, groupKey: 'default', name: document.title, icon: document.icon, afterSpaceId: destination.afterSpaceId, theme: null, mode: 'system'}, ...merged.ops],
      target: {kind: 'space', spaceId}, state: merged.state};
  }
  const {spaceId} = destination, entryId = newId();
  const merged = mergeOperations({document, spaceId, root: {entryId, pinned: false}, entries: [], state: {map: {}, released: []}, newId});
  return {ops: [{op: 'upsertEntry', entryId, spaceId, pinned: false, parentId: null, afterId: null, kind: 'folder', title: document.title, titleMode: 'manual', keepInSpace: true}, ...merged.ops],
    target: {kind: 'folder', spaceId, entryId}, state: merged.state};
}

/** Where the target is in `state` now: its Space's entries and, for a folder, the folder (which may have moved to another
 * Space). Undefined when the person removed it; `unloaded` when its Space's content isn't loaded. */
export function locateTarget(state: OrganizationExport, target: FollowTarget): {space: ExportSpace; entries: ExportEntry[]; root: {entryId: string; pinned: boolean; title: string} | null} | 'unloaded' | undefined {
  const loaded = new Set(state.groups.filter(group => group.contentLoaded).map(group => group.groupKey));
  if (target.kind === 'space') {
    const space = state.spaces.find(candidate => candidate.spaceId === target.spaceId);
    if (!space) return undefined;
    return loaded.has(space.groupKey) ? {space, entries: space.entries ?? [], root: null} : 'unloaded';
  }
  let unloaded = false;
  for (const space of state.spaces) {
    if (!loaded.has(space.groupKey)) { unloaded = true; continue; }
    const folder = space.entries?.find(entry => entry.entryId === target.entryId && entry.kind === 'folder');
    if (folder) return {space, entries: space.entries!, root: {entryId: folder.entryId, pinned: folder.pinned, title: folder.title}};
  }
  return unloaded ? 'unloaded' : undefined;
}
