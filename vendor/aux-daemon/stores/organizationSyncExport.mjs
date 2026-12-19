/** Stamp a full native export against the last accepted export. Unloaded content is unknown,
 * not empty. Clocks and ordering stay in the daemon; native state contains neither. */
import {isDeepStrictEqual} from 'node:util';
import {keyBetween, register, windowStyleRegister} from './organizationSyncMerge.mjs';

// Keep a longest increasing run of existing keys; allocate keys only around that run.
function orderedKeys(ids, existing) {
  const tails = [], previous = new Map();
  for (const id of ids) {
    const key = existing(id);
    if (!key) continue;
    let lo = 0, hi = tails.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (existing(tails[mid]) < key) lo = mid + 1;
      else hi = mid;
    }
    previous.set(id, lo ? tails[lo - 1] : null);
    tails[lo] = id;
  }
  const keep = new Set();
  for (let id = tails.at(-1); id != null; id = previous.get(id)) keep.add(id);
  const rightKeys = new Array(ids.length);
  let right = null;
  for (let i = ids.length - 1; i >= 0; i--) {
    rightKeys[i] = right;
    if (keep.has(ids[i])) right = existing(ids[i]);
  }
  const keys = new Map();
  let left = null;
  for (let i = 0; i < ids.length; i++) {
    const id = ids[i];
    const key = keep.has(id) ? existing(id) : keyBetween(left, rightKeys[i]);
    keys.set(id, key);
    left = key;
  }
  return keys;
}

const index = (rows, key) => new Map((rows ?? []).map(row => [row[key], row]));
const scope = (spaceId, row, kind) => JSON.stringify([spaceId, kind === 'entries' ? row.pinned : row.root, row.parentId]);

export function stampOrganizationExport(base, before, current, clock) {
  const state = structuredClone(base);
  const oldSpaces = index(before?.spaces, 'spaceId');
  const spaces = index(current.spaces, 'spaceId');
  const loaded = new Set(current.groups.filter(group => group.contentLoaded).map(group => group.groupKey));
  const stamp = (record, field, value, oldValue, fresh = false) => {
    if (!fresh && isDeepStrictEqual(value, oldValue)) return false;
    record[field] = register(value, clock);
    return true;
  };
  for (const group of current.groups) {
    if (group.isolated && !state.account.groups[group.groupKey])
      state.account.groups[group.groupKey] = {isolated: true, created: {...clock}};
  }
  const spaceIds = current.spaces.map(space => space.spaceId);
  const spaceKeys = orderedKeys(spaceIds, id => state.spaces[id]?.order?.v);
  if (!before) {
    let last = Object.entries(state.spaces)
      .filter(([id]) => !spaces.has(id) && state.account.spaces[id]?.alive?.v !== false)
      .map(([, space]) => space.order?.v).filter(Boolean).sort().at(-1) ?? null;
    if (last !== null) {
      for (const id of spaceIds) {
        last = keyBetween(last, null);
        spaceKeys.set(id, last);
      }
    }
  }
  for (const space of current.spaces) {
    const id = space.spaceId, old = oldSpaces.get(id), fresh = !old;
    const record = state.spaces[id] ??= {groupKey: space.groupKey, created: {...clock}};
    if (record.groupKey !== space.groupKey) throw Object.assign(Error('A synced Space cannot change its isolation group'), {code: 'SPACE_GROUP_CHANGED'});
    for (const field of ['name', 'icon']) stamp(record, field, space[field], old?.[field], fresh);
    if (fresh || space.afterSpaceId !== old.afterSpaceId)
      stamp(record, 'order', spaceKeys.get(id), record.order?.v);
    if (!loaded.has(space.groupKey)) continue;
    for (const field of ['theme', 'mode']) {
      if (Object.hasOwn(space, field)) stamp(record, field, space[field], old?.[field], fresh);
    }
    if (space.bookmarkHome && (fresh || !old.bookmarkHome))
      stamp(state.account.bookmarkHome, space.groupKey, id, state.account.bookmarkHome[space.groupKey]?.v);
  }
  const deletions = index(current.deletedSpaces, 'spaceId');
  const holders = index([...current.spaces, ...current.rootSlots ?? []], 'spaceId');
  for (const [id] of oldSpaces) {
    if (spaces.has(id)) continue;
    state.account.spaces[id] = {alive: {...register(false, clock), deletedAtMs: clock.t,
      successorSpaceId: deletions.get(id)?.successorSpaceId ?? null}};
  }

  for (const kind of ['entries', 'bookmarks']) {
    const idKey = kind === 'entries' ? 'entryId' : 'uuid';
    const records = state[kind], oldRows = new Map(), rows = new Map(), scopes = new Map();
    // A group's roots, while none of its Spaces syncs, are held at its roots id (`rootSlots`, bookmarks only).
    for (const space of [...before?.spaces ?? [], ...before?.rootSlots ?? []]) {
      for (const row of space[kind] ?? []) oldRows.set(row[idKey], {...row, spaceId: space.spaceId});
    }
    for (const space of holders.values()) {
      if (!loaded.has(space.groupKey) || !Array.isArray(space[kind])) continue;
      for (const row of space[kind]) {
        const id = row[idKey], value = {...row, spaceId: space.spaceId};
        rows.set(id, value);
        const key = scope(space.spaceId, row, kind);
        if (!scopes.has(key)) scopes.set(key, []);
        scopes.get(key).push(id);
      }
    }
    const keys = new Map();
    for (const [key, ids] of scopes) {
      for (const [id, value] of orderedKeys(ids, id => {
        const position = records[id]?.pos?.v;
        // A tagged folder shown on the home bar keeps its own child order. Anchor insertions
        // to those keys even though native exports the whole subtree with root 'bar'.
        if (kind === 'bookmarks' && position?.root === 'space' && position.parentId &&
            holders.get(position.spaceId)?.bookmarkHome && rows.get(id).root === 'bar' &&
            scope(position.spaceId, {...position, root: 'bar'}, kind) === key) return position.key;
        return position && scope(position.spaceId, position, kind) === key ? position.key : null;
      })) keys.set(id, value);
    }
    for (const [id, row] of rows) {
      const old = oldRows.get(id), fresh = !old;
      const record = records[id] ??= {kind: row.kind, created: {...clock}};
      if (record.kind !== row.kind) throw Error('A synced object cannot change its kind');
      let changed = fresh;
      if (fresh || scope(row.spaceId, row, kind) !== scope(old.spaceId, old, kind) || row.afterId !== old.afterId) {
        const position = {spaceId: row.spaceId, parentId: row.parentId, key: keys.get(id),
          ...(kind === 'entries' ? {pinned: row.pinned} : {root: row.root})};
        changed = stamp(record, 'pos', position, record.pos?.v) || changed;
      }
      if (kind === 'entries') {
        // Page-title notifications are not user edits. Mode changes and user renames are.
        if (fresh || row.titleMode !== 'automatic' || row.titleMode !== old.titleMode)
          changed = stamp(record, 'title', {title: row.title, mode: row.titleMode},
            old && {title: old.title, mode: old.titleMode}, fresh) || changed;
        changed = stamp(record, 'keep', row.keepInSpace, old?.keepInSpace, fresh) || changed;
        if (row.kind === 'tab') changed = stamp(record, 'url', row.launchUrl, old?.launchUrl, fresh) || changed;
      } else {
        changed = stamp(record, 'title', row.title, old?.title, fresh) || changed;
        if (row.kind === 'url') changed = stamp(record, 'url', row.url, old?.url, fresh) || changed;
      }
      if (changed) record.alive = register(true, clock);
    }
    for (const [id, old] of oldRows) {
      if (rows.has(id)) continue;
      const space = holders.get(old.spaceId);
      if (!space || !loaded.has(space.groupKey) || !Array.isArray(space[kind])) continue;
      if (records[id]) records[id].alive = {...register(false, clock), deletedAtMs: clock.t};
    }
  }
  if (Object.hasOwn(current, 'windowStyle') && current.windowStyle !== before?.windowStyle) {
    const style = windowStyleRegister(current.windowStyle, clock);
    // Keep the synced register while resolving a legacy Capsule preference locally.
    const migratingLegacyCapsule = before?.windowStyle === 'capsule' && style.capsuleFrame;
    if (!migratingLegacyCapsule) state.account.windowStyle = style;
  }
  if (Object.hasOwn(current, 'popupShortcut')) stamp(state.account, 'popupShortcut', current.popupShortcut, before?.popupShortcut, !before);
  if (current.shortcuts) {
    const old = before?.shortcuts?.overrides ?? {}, overrides = current.shortcuts.overrides ?? {};
    for (const command of new Set([...Object.keys(old), ...Object.keys(overrides)]))
      stamp(state.account.shortcuts.overrides, command, overrides[command] ?? null, old[command] ?? null, !before);
    stamp(state.account.shortcuts, 'alwaysForAux', current.shortcuts.alwaysForAux ?? [], before?.shortcuts?.alwaysForAux, !before);
  }
  if (Array.isArray(current.themePresets)) {
    const oldMap = new Map((before?.themePresets ?? []).map(p => [p.id, {name: p.name, tokens: p.tokens}]));
    const curMap = new Map(current.themePresets.map(p => [p.id, {name: p.name, tokens: p.tokens}]));
    const ids = new Set([...oldMap.keys(), ...curMap.keys()]);
    if (ids.size) {
      state.account.themePresets ??= {};
      for (const id of ids)
        stamp(state.account.themePresets, id, curMap.get(id) ?? null, oldMap.get(id) ?? null, !before);
    }
  }
  return state;
}

/** The person's per-Space sync choices on this Mac (`current.spaceSync`: Space id → {sync, setAt}, from the daemon's
 * choices file) become the account's `spaceSync` registers in `state`, which is the merge of this Mac's record and the
 * remote files: every Mac's choices so far, so a choice that differs from them is stamped and wins as the latest. A choice
 * changed since the last accepted export is an edit; with no accepted export yet (a first pass), a choice made after the
 * account's register was written. A Space that syncs again is also brought back to life in the account, over any deletion
 * a Mac made while it was kept (an older build can): it is here, and the person asked for it to sync. `spaces` is the ids
 * of the Spaces this Mac shows. Called by the sync pass after its merge, not by the export stamp. */
export function stampSpaceSync(state, before, current, spaces, clock) {
  for (const [id, choice] of Object.entries(current.spaceSync ?? {})) {
    const known = state.account.spaceSync?.[id];
    const edited = before ? !isDeepStrictEqual(choice, before.spaceSync?.[id]) : !known || choice.setAt > known.t;
    if (!edited || known?.v === choice.sync) continue;
    // A kept Space's liveness never reached this Mac's base (keepLocal), so whether another Mac deleted it is unknown here:
    // the Space is alive at this pass's clock either way.
    if (choice.sync && known?.v === false && spaces.has(id)) state.account.spaces[id] = {alive: register(true, clock)};
    (state.account.spaceSync ??= {})[id] = register(choice.sync, clock);
  }
}
