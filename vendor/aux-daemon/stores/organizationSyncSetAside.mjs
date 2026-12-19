
/** Native's RejectionMayPassLater codes, and the ones that end a call while the account, profile or order moves. */
const PASSES_LATER = new Set(['INBOX_NOT_READY', 'INBOX_READ_FAILED', 'INBOX_WRITE_FAILED', 'INBOX_ACCOUNT_MISMATCH',
  'DEFAULT_GROUP_NOT_LOADED', 'GROUP_NOT_LOADED', 'BOOKMARKS_NOT_LOADED', 'BOOKMARK_WRITE_FAILED', 'SHORTCUT_AUTHORITY_UNAVAILABLE',
  'ACCOUNT_CHANGED', 'STALE_BASE', 'BUSY', 'ISOLATION_CHANGE', 'MISSING_PREDECESSOR']);
const MODEL_PASSES_LATER = new Set(['STORAGE_REFUSED', 'STORAGE_FAILED', 'STORAGE_UNCERTAIN', 'OWNER_LOST', 'BUSY', 'STALE_REVISION']);
const passesLater = row => PASSES_LATER.has(row.code) || (row.code === 'MODEL_COMMIT_FAILED' && MODEL_PASSES_LATER.has(row.modelError));
export const SET_ASIDE_RETRY_MS = 6 * 60 * 60 * 1000;

const RECORD_KIND = {upsertEntry: 'entry', removeEntry: 'entry', upsertBookmark: 'bookmark', removeBookmark: 'bookmark'};
const OBJECT_OF = {upsertEntry: op => op.entryId, removeEntry: op => op.entryId, upsertBookmark: op => op.uuid, removeBookmark: op => op.uuid,
  upsertSpace: op => op.spaceId, removeSpace: op => op.spaceId, ensureGroup: op => op.groupKey, setBookmarkHome: op => op.groupKey};
const KIND_OF = {...RECORD_KIND, upsertSpace: 'space', removeSpace: 'space', ensureGroup: 'group', setBookmarkHome: 'bookmarkHome',
  setWindowStyle: 'windowStyle', setPopupShortcut: 'popupShortcut', setShortcuts: 'shortcuts'};
/** The object an op writes, as `kind:id` (`kind` alone for an account-wide setting). */
export const objectOf = op => OBJECT_OF[op.op] ? `${KIND_OF[op.op]}:${OBJECT_OF[op.op](op)}` : KIND_OF[op.op] ?? `op:${op.op}`;
const refusedPart = (op, row) => (op.op === 'upsertSpace' && row.code === 'INVALID_THEME' ? `spaceTheme:${op.spaceId}` : objectOf(op));
/** What an op needs native to hold already, each with the codes native answers when that one is missing
 * (aux_organization_sync_api.cc ApplyBookmarkOp and RemoteApply, organization_codec.cc TranslateOrganizationSyncOp, the
 * model's commit). A refusal names the missing object only by its code for that relation: a sibling whose predecessor was
 * refused but which is refused for anything but MISSING_PREDECESSOR is refused for itself. */
function needs(op) {
  const kind = RECORD_KIND[op.op], space = {key: `space:${op.spaceId}`, codes: ['GROUP_NOT_LOADED']};
  if (kind === 'entry') return [{key: `entry:${op.afterId}`, codes: ['MISSING_PREDECESSOR']},
    {key: `entry:${op.parentId}`, codes: ['MODEL_COMMIT_FAILED: INVALID']}, {...space, codes: ['INVALID_ENTRY', 'GROUP_NOT_LOADED']}];
  if (kind === 'bookmark') return [{key: `bookmark:${op.afterId}`, codes: ['MISSING_PREDECESSOR']},
    {key: `bookmark:${op.parentId}`, codes: ['INVALID_BOOKMARK_PARENT']}, space,
    // Into the bar, other or mobile root: only from the home, which a refused setBookmarkHome to this Space left elsewhere.
    ...op.root && op.root !== 'space' ? [{key: `homeOf:${op.spaceId}`, codes: ['BOOKMARK_HOME_MISMATCH']}] : []];
  if (op.op === 'upsertSpace') return [{key: `group:${op.groupKey}`, codes: ['GROUP_NOT_LOADED']}];
  if (op.op === 'setBookmarkHome') return [{key: `space:${op.spaceId}`, codes: ['GROUP_NOT_LOADED', 'BOOKMARK_GROUP_MISMATCH']},
    {key: `group:${op.groupKey}`, codes: ['GROUP_NOT_LOADED']}];
  if (op.op === 'removeSpace') return [{key: `space:${op.successorSpaceId}`, codes: ['LAST_SPACE']}];
  return [];
}

/** The newest clock anywhere in the object's records: an edit of it from any Mac moves this. Null once it is gone. */
export function revisionOf(state, key) {
  const at = key.indexOf(':'), kind = at < 0 ? key : key.slice(0, at), id = key.slice(at + 1), account = state.account;
  const sources = {entry: [state.entries[id]], bookmark: [state.bookmarks[id]], space: [state.spaces[id], account.spaces?.[id]],
    spaceTheme: [state.spaces[id]?.theme, state.spaces[id]?.mode], group: [account.groups?.[id]],
    bookmarkHome: [account.bookmarkHome?.[id]], windowStyle: [account.windowStyle], popupShortcut: [account.popupShortcut],
    shortcuts: [account.shortcuts]}[kind] ?? [];
  let newest = null;
  const walk = value => {
    if (!value || typeof value !== 'object') return;
    if (Number.isSafeInteger(value.t) && typeof value.d === 'string' &&
        (!newest || value.t > newest.t || (value.t === newest.t && value.d > newest.d))) newest = {t: value.t, d: value.d};
    Object.values(value).forEach(walk);
  };
  sources.forEach(walk);
  return newest && `${newest.t}:${newest.d}`;
}

export function planningState(state, aside, shown) {
  const keys = Object.keys(aside);
  if (!keys.length) return {state, excluded: new Set()};
  const held = new Map((shown.spaces ?? []).map(space => [space.spaceId, space]));
  const excluded = new Set(Object.entries(state.spaces).filter(([id, space]) => !held.has(id) &&
    (aside[`space:${id}`] || aside[`group:${space.groupKey}`])).map(([id]) => id));
  const waitingHomes = new Set(keys.filter(key => key.startsWith('bookmarkHome:'))
    .map(key => state.account.bookmarkHome?.[key.slice('bookmarkHome:'.length)]?.v).filter(id => id && !held.get(id)?.bookmarkHome));
  const spaces = {...state.spaces};
  for (const key of keys.filter(each => each.startsWith('spaceTheme:'))) {
    const id = key.slice('spaceTheme:'.length), shownSpace = held.get(id);
    if (spaces[id]) spaces[id] = {...spaces[id], theme: shownSpace?.theme ? {v: shownSpace.theme} : undefined, mode: {v: shownSpace?.mode ?? 'system'}};
  }
  const keep = (records, kind) => {
    const kept = new Map();
    const isKept = id => {
      if (kept.has(id)) return kept.get(id);
      kept.set(id, true);
      const pos = records[id]?.pos?.v, parent = pos?.parentId;
      const value = !aside[`${kind}:${id}`] && !excluded.has(pos?.spaceId) && !(kind === 'bookmark' && pos?.root !== 'space' && waitingHomes.has(pos?.spaceId)) &&
        !(parent && records[parent] && !isKept(parent));
      kept.set(id, value);
      return value;
    };
    return Object.fromEntries(Object.entries(records).filter(([id]) => isKept(id)));
  };
  return {state: {...state, spaces, entries: keep(state.entries, 'entry'), bookmarks: keep(state.bookmarks, 'bookmark')}, excluded};
}
export const isSent = (op, aside, excluded) => !aside[objectOf(op)] && !excluded.has(op.spaceId) && !excluded.has(op.successorSpaceId);

export function readRefusals(ops, results, refused) {
  const setAside = [];
  let later = null;
  for (const row of results) {
    if (row.status !== 'rejected') continue;
    const op = ops[row.index] ?? {op: 'operation'};
    const code = [row.code ?? 'no code', row.modelError].filter(Boolean).join(': ');
    const cause = needs(op).find(need => refused.has(need.key) && (need.codes.includes(row.code) || need.codes.includes(code)))?.key;
    const kind = cause ? refused.get(cause) : passesLater(row) ? 'later' : 'aside';
    const part = refusedPart(op, row);
    // A refused theme leaves the Space and its content in place: nothing after it waits on it.
    if (!part.startsWith('spaceTheme:')) refused.set(objectOf(op), kind);
    if (op.op === 'setBookmarkHome') refused.set(`homeOf:${op.spaceId}`, kind);
    if (kind === 'later') later ??= {op, code};
    else if (!cause) setAside.push({key: part, op, code});
  }
  return {setAside, later};
}

export const withSetAside = (state, aside) => {
  const {setAside: _, ...rest} = state;
  return Object.keys(aside).length ? {...rest, setAside: aside} : rest;
};
