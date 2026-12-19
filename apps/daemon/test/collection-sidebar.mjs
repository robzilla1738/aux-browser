// A small model of the browser's sidebar for the Shared Collections tests: Spaces, and entries in ordered lists (one per
// Space, parent and pinned), changed by the organization operations the daemon sends (`upsertSpace`, `upsertEntry`,
// `removeEntry`) and read back as `Aux.getOrganizationSyncState` answers. An operation naming a missing predecessor or parent
// is refused, as the browser refuses it. A tab marked `open` is live (`hasLiveTab`): `unkeep` moves it to its Space's tabs.
export function sidebar(initial) {
  let revision = 1, made = 0;
  const spaces = [], entries = new Map(), lists = new Map(), archived = [], open = new Set();
  const listOf = (spaceId, parentId, pinned) => `${spaceId}|${parentId}|${pinned}`;
  const drop = entryId => {
    for (const list of lists.values()) {
      const at = list.indexOf(entryId);
      if (at >= 0) list.splice(at, 1);
    }
  };

  function apply(op) {
    if (op.op === 'upsertSpace') {
      const found = spaces.find(space => space.spaceId === op.spaceId), fields = {spaceId: op.spaceId, groupKey: op.groupKey, afterSpaceId: op.afterSpaceId, name: op.name, icon: op.icon, theme: op.theme, mode: op.mode};
      if (found) Object.assign(found, fields); else spaces.push(fields);
      return;
    }
    if (op.op === 'upsertEntry') {
      if (op.parentId && !entries.has(op.parentId)) throw Object.assign(Error('MISSING_PARENT'), {code: 'MISSING_PARENT'});
      const key = listOf(op.spaceId, op.parentId, op.pinned), list = lists.get(key) ?? [];
      if (op.afterId !== null && !list.includes(op.afterId) && op.afterId !== op.entryId) throw Object.assign(Error('MISSING_PREDECESSOR'), {code: 'MISSING_PREDECESSOR'});
      if (op.afterId === op.entryId) return; // Already after itself: nothing to move.
      drop(op.entryId);
      lists.set(key, list);
      list.splice(op.afterId === null ? 0 : list.indexOf(op.afterId) + 1, 0, op.entryId);
      entries.set(op.entryId, {entryId: op.entryId, spaceId: op.spaceId, kind: op.kind, pinned: op.pinned, parentId: op.parentId, title: op.title, titleMode: op.titleMode,
        ...op.launchUrl ? {launchUrl: op.launchUrl} : {}, keepInSpace: op.keepInSpace});
      return;
    }
    if (op.op === 'removeEntry') {
      const top = entries.get(op.entryId);
      if (!top) throw Object.assign(Error('MISSING_ENTRY'), {code: 'MISSING_ENTRY'});
      if (op.action === 'unkeep') {
        drop(op.entryId);
        const key = listOf(top.spaceId, null, false);
        lists.set(key, [op.entryId, ...lists.get(key) ?? []]);
        Object.assign(top, {parentId: null, pinned: false, keepInSpace: false});
        return;
      }
      archived.push(top.title);
      const stack = [op.entryId];
      for (let entryId = stack.pop(); entryId; entryId = stack.pop()) {
        drop(entryId);
        entries.delete(entryId);
        for (const child of entries.values()) if (child.parentId === entryId) stack.push(child.entryId);
      }
      return;
    }
    throw Error(`unknown operation ${op.op}`);
  }

  for (const [index, space] of initial.entries()) {
    apply({op: 'upsertSpace', spaceId: space.spaceId, groupKey: 'default', name: space.name, icon: space.icon ?? '', afterSpaceId: index ? initial[index - 1].spaceId : null, theme: null, mode: 'system'});
    let afterId = null;
    for (const title of space.tabs ?? []) {
      const entryId = `00000000-0000-4000-9000-${String(++made).padStart(12, '0')}`;
      apply({op: 'upsertEntry', entryId, spaceId: space.spaceId, pinned: false, parentId: null, afterId, kind: 'tab', title, titleMode: 'manual', launchUrl: `https://${title.toLowerCase()}.example/`, keepInSpace: true});
      afterId = entryId;
    }
  }

  const afterIdOf = entry => {
    const list = lists.get(listOf(entry.spaceId, entry.parentId, entry.pinned)), at = list.indexOf(entry.entryId);
    return at > 0 ? list[at - 1] : null;
  };
  const state = () => ({
    exportRevision: revision,
    groups: [{groupKey: 'default', isolated: false, contentLoaded: true}],
    spaces: spaces.map(space => ({...space, entries: [...entries.values()].filter(entry => entry.spaceId === space.spaceId)
      .map(({spaceId, ...entry}) => ({...entry, afterId: afterIdOf({spaceId, ...entry}), hasLiveTab: open.has(entry.entryId)}))})),
  });
  const tree = (spaceId, parentId, pinned) => (lists.get(listOf(spaceId, parentId, pinned)) ?? []).map(entryId => {
    const entry = entries.get(entryId);
    return entry.kind === 'folder' ? [entry.title, ...tree(spaceId, entryId, pinned)] : entry.title;
  });
  return {
    /** Applies operations one by one; a refused one throws. */
    apply(ops) {
      for (const op of ops) apply(op);
      revision++;
    },
    /** `Aux.applyRemoteOrganization`: refused for a stale base; each operation applied or rejected. */
    call({baseExportRevision, ops}) {
      if (baseExportRevision !== revision) throw Error('STALE_BASE: the browser’s Spaces changed');
      const results = ops.map((op, index) => {
        try { apply(op); return {index, status: 'applied'}; } catch (error) { return {index, status: 'rejected', code: error.code}; }
      });
      return {exportRevision: ++revision, results};
    },
    state,
    view: spaceId => ({name: spaces.find(space => space.spaceId === spaceId)?.name, pinned: tree(spaceId, null, true), tabs: tree(spaceId, null, false)}),
    archived: () => [...archived],
    /** Opens an entry's tab (`hasLiveTab`). */
    open: entryId => void open.add(entryId),
    spaces: () => spaces.map(space => space.spaceId),
  };
}
