/** Every status the browser's first-restore card accepts (`setFirstRestoreStatus` in aux_browser_preferences_api.cc
 * refuses any other). The card shows only the active ones: syncing, pending and error. */
export const FIRST_RESTORE_CARD_STATUSES = Object.freeze(['none', 'syncing', 'pending', 'paused', 'error', 'complete']);

/** Public native sync wire schemas, shared by daemon commands and protocol events. */
export function organizationSchemas(z) {
  const text = z.string(), id = text.min(1), nullableId = id.nullable();
  const revision = z.number().int().nonnegative();
  const windowStyle = z.enum(['standard', 'glass', 'capsule', 'standard-capsule', 'glass-capsule']);
  const entry = {entryId: id, spaceId: id, pinned: z.boolean(), parentId: nullableId, afterId: nullableId,
    kind: z.enum(['tab', 'folder']), title: text, titleMode: text, launchUrl: text.optional(), keepInSpace: z.boolean()};
  const bookmark = {uuid: id, spaceId: id, root: z.enum(['bar', 'other', 'mobile', 'space']),
    parentId: nullableId, afterId: nullableId, kind: z.enum(['url', 'folder']), title: text, url: text.optional()};
  const shortcuts = {overrides: z.record(text, text.nullable()), alwaysForAux: z.array(text)};
  const variants = {
    ensureGroup: {groupKey: id, isolated: z.literal(true)},
    upsertSpace: {spaceId: id, groupKey: id, name: text, icon: text, afterSpaceId: nullableId,
      theme: z.unknown(), mode: z.enum(['system', 'light', 'dark'])},
    removeSpace: {spaceId: id, successorSpaceId: nullableId}, upsertEntry: entry,
    removeEntry: {entryId: id, action: z.enum(['unkeep', 'archive'])}, upsertBookmark: bookmark,
    removeBookmark: {uuid: id}, setBookmarkHome: {groupKey: id, spaceId: id},
    setWindowStyle: {style: windowStyle},
    setPopupShortcut: {shortcut: text.nullable()}, setShortcuts: shortcuts,
  };
  const ops = z.discriminatedUnion('op', Object.entries(variants).map(([op, fields]) => z.object({op: z.literal(op), ...fields}).strict()));
  return {
    setFirstRestoreStatusRequestSchema: z.object({method: z.literal('Aux.setFirstRestoreStatus'),
      params: z.object({active: z.boolean(), status: z.enum(FIRST_RESTORE_CARD_STATUSES), error: text.max(512).optional()}).strict()}),
    setFirstRestoreStatusResponseSchema: z.object({ok: z.literal(true)}),
    getOrganizationSyncStateRequestSchema: z.object({method: z.literal('Aux.getOrganizationSyncState'),
      params: z.object({spaceIds: z.array(id).optional()}).strict()}),
    applyRemoteOrganizationRequestSchema: z.object({method: z.literal('Aux.applyRemoteOrganization'),
      params: z.object({baseExportRevision: revision, operationId: id, ops: z.array(ops).max(512), scope: z.enum(['sync', 'local']).optional()}).strict()}),
    getOrganizationSyncStateResponseSchema: z.object({exportRevision: revision, pendingOperations: revision.optional(),
      groups: z.array(z.object({groupKey: id, isolated: z.boolean(), contentLoaded: z.boolean(), resetId: id.optional()})),
      spaces: z.array(z.object({spaceId: id, groupKey: id, afterSpaceId: nullableId, name: text, icon: text,
        theme: z.unknown().optional(), mode: z.enum(['system', 'light', 'dark']).optional(), bookmarkHome: z.boolean().optional(),
        entries: z.array(z.object({...entry, spaceId: id.optional(), hasLiveTab: z.boolean()})).optional(),
        bookmarks: z.array(z.object({...bookmark, spaceId: id.optional()})).optional()})),
      deletedSpaces: z.array(z.object({spaceId: id, successorSpaceId: nullableId})),
      windowStyle, popupShortcut: text.nullable(), shortcuts: z.object(shortcuts)}),
    applyRemoteOrganizationResponseSchema: z.object({exportRevision: revision, results: z.array(z.object({
      index: revision, status: z.enum(['applied', 'unchanged', 'deferred', 'rejected']), code: text.optional()}))}),
    // Memory per Space (stores/memoryCuration.mjs): the Space a chat of this profile is in (`window`: the one its
    // front window shows; `only`: the profile's one Space), the profile's Spaces, and why the window gave none.
    memorySpaceRequestSchema: z.object({method: z.literal('Aux.memorySpace'), params: z.object({}).strict()}),
    // The agent's settings tool (apps/daemon/src/agent/settings-control.ts): one of Settings' browser calls, or a profile
    // storage key (shared/browser-settings.ts), which the worker checks against its own list.
    browserSettingRequestSchema: z.object({method: z.literal('Aux.browserSetting'), params: z.object({api: z.enum(['preferences', 'miniPopup', 'adblock', 'storage']),
      method: z.string().min(1).max(64).optional(), args: z.array(z.unknown()).max(8).optional(), key: z.string().min(1).max(128).optional(), value: z.unknown().optional()}).strict()}),
    memorySpaceResponseSchema: z.object({spaceId: id.nullable(), how: z.enum(['window', 'only', 'none']), name: text.optional(),
      spaces: z.array(z.object({id, name: text})).optional(), detail: text.optional()}),
    organizationSyncChangedSchema: z.object({method: z.literal('aux.organizationSyncChanged'),
      exportRevision: revision, spaceIds: z.array(id), accountWide: z.boolean(), origin: z.enum(['local', 'remote'])}),
  };
}
