import {randomUUID} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import {TRPCError} from '@trpc/server';
import {z} from 'zod';
import {countsOfExport, importOperations, orderedSpaces, parseSpacesFile, spacesBookmarksHtml, spacesFile, SPACES_FILE_EXTENSION, SpacesFileError,
  type ExportSpace, type OrganizationExport} from '../../../shared/spaces-file.ts';
import type {Bindings} from '../bindings.ts';
import type {Daemon} from '../daemon.ts';
import type {Core} from '../trpc/core.ts';
import type {ProcedureRecord} from '../trpc/placeholders.ts';
import type {SpaceChoices} from '../sync/space-sync-choices.ts';
import {organizationSync, spaceSyncChoices} from './sync.ts';

export const NEEDS_BINDINGS = true;
const SPACE_ID = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
/** The browser applies at most this many operations in one call (aux_organization_sync_api.cc). */
const BATCH = 512;
type Applied = {exportRevision: number; results: {index: number; status: 'applied' | 'unchanged' | 'deferred' | 'rejected'; code?: string}[]};
const isStale = (error: unknown) => /\bSTALE_BASE\b/.test(String((error as {code?: string}).code ?? '') + (error as Error).message);

/** The Spaces in the browser's order: each one's `afterSpaceId` names the Space before it. */
function inOrder(spaces: ExportSpace[]): ExportSpace[] {
  const next = new Map(spaces.map(space => [space.afterSpaceId, space])), out: ExportSpace[] = [], seen = new Set<ExportSpace>();
  for (let space = next.get(null); space && !seen.has(space); space = next.get(space.spaceId)) {
    seen.add(space);
    out.push(space);
  }
  return [...out, ...spaces.filter(space => !seen.has(space))];
}

export async function create(core: Core, daemon: Daemon, bindings: Bindings): Promise<ProcedureRecord> {
  const [organization, choices] = await Promise.all([organizationSync(daemon, bindings), spaceSyncChoices(daemon)]);

  /** Whether each Space syncs: a choice made here that sync has not taken yet, else the account's, else syncing. */
  const syncsFrom = (made: SpaceChoices, settled: Awaited<ReturnType<typeof organization.settled>>) => (spaceId: string) => {
    const mine = made[spaceId], account = settled?.registers[spaceId];
    if (mine && !isDeepStrictEqual(mine, settled?.exported[spaceId])) return mine.sync;
    return account ? account.v : mine?.sync ?? true;
  };

  /** The browser's Spaces (filling unloaded groups from the last sync pass) and their sync decisions, reading `settled` once. */
  const loadSpaces = async (accountId: number) => {
    const [state, made, settled] = await Promise.all([
      organization.browser(accountId).export() as Promise<OrganizationExport>,
      choices.read(accountId),
      organization.settled(accountId),
    ]);
    const previous = settled?.lastExport?.spaces as ExportSpace[] | undefined;
    if (!previous?.length) return {state, syncs: syncsFrom(made, settled)};
    const loaded = new Set(state.groups.filter(group => group.contentLoaded).map(group => group.groupKey));
    const before = new Map(previous.map(space => [space.spaceId, space]));
    const merged = {...state, spaces: state.spaces.map(space => loaded.has(space.groupKey) || !before.has(space.spaceId) ? space : {...before.get(space.spaceId), ...space})};
    return {state: merged, syncs: syncsFrom(made, settled)};
  };

  const procedure = core.accountProcedure;
  return {
    list: procedure.query(async ({ctx}) => {
      const {state, syncs} = await loadSpaces(ctx.accountId);
      const isolated = new Set(state.groups.filter(group => group.isolated).map(group => group.groupKey));
      return {
        syncing: organization.syncsSpaces(ctx.accountId),
        spaces: orderedSpaces(state.spaces).map(space => ({spaceId: space.spaceId, groupKey: space.groupKey, name: space.name, icon: space.icon, isolated: isolated.has(space.groupKey), sync: syncs(space.spaceId),
          complete: Array.isArray(space.entries) && Array.isArray(space.bookmarks), ...countsOfExport(space)})),
      };
    }),
    setSync: procedure.input(z.object({spaceId: SPACE_ID, sync: z.boolean()})).mutation(async ({ctx, input}) => {
      await choices.set(ctx.accountId, {[input.spaceId]: input.sync});
      organization.changed(ctx.accountId, {origin: 'local'});
      return {spaceId: input.spaceId, sync: input.sync};
    }),
    export: procedure.input(z.object({spaceIds: z.array(SPACE_ID), format: z.enum(['spaces', 'bookmarks'])})).mutation(async ({ctx, input}) => {
      const {state, syncs} = await loadSpaces(ctx.accountId);
      const missing = input.spaceIds.filter(id => !state.spaces.some(space => space.spaceId === id));
      if (missing.length) throw new TRPCError({code: 'NOT_FOUND', message: 'A Space to export is no longer in the browser.'});
      const file = spacesFile(state, {spaceIds: input.spaceIds, sync: syncs, now: new Date(), appVersion: daemon.config.version});
      const named = file.spaces.length === 1 ? file.spaces[0]!.name.replace(/[\\/:*?"<>|\u0000-\u001f]/g, '').trim() || 'Space' : 'Aux Spaces';
      return input.format === 'spaces'
        ? {fileName: `${named}${SPACES_FILE_EXTENSION}`, mimeType: 'application/json', text: `${JSON.stringify(file, null, 1)}\n`}
        : {fileName: `${named} bookmarks.html`, mimeType: 'text/html', text: spacesBookmarksHtml(file)};
    }),
    import: procedure.input(z.object({text: z.string(), indexes: z.array(z.number().int().min(0)).min(1)})).mutation(async ({ctx, input}) => {
      let file;
      try { file = parseSpacesFile(input.text); } catch (error) {
        throw new TRPCError({code: 'BAD_REQUEST', message: error instanceof SpacesFileError ? error.message : 'This Spaces file can’t be read.'});
      }
      const browser = organization.browser(ctx.accountId);
      // Between sync passes: no pass sees an imported Space before the choice that keeps it here is recorded.
      const {plan, deferred, refused} = await organization.exclusive(ctx.accountId, async () => {
        let state = await browser.export() as OrganizationExport;
        const plan = importOperations(file, [...new Set(input.indexes)].sort((a, b) => a - b), {afterSpaceId: inOrder(state.spaces).at(-1)?.spaceId ?? null, newId: randomUUID});
        let deferred = 0;
        const refused: string[] = [];
        try {
          for (let offset = 0, call = 0, operationId = randomUUID(); offset < plan.ops.length; offset += BATCH) {
            const ops = plan.ops.slice(offset, offset + BATCH);
            // Each operation is an upsert by its own new id, so a call the browser refused for a stale base is sent again as is.
            for (let attempt = 0; ; attempt++) {
              try {
                const reply = await browser.apply({baseExportRevision: state.exportRevision, operationId: `${operationId}/${call++}`, ops}) as Applied;
                state = {...state, exportRevision: reply.exportRevision};
                deferred += reply.results.filter(row => row.status === 'deferred').length;
                for (const row of reply.results) if (row.status === 'rejected') refused.push(`${ops[row.index]!.op}: ${row.code ?? 'refused'}`);
                break;
              } catch (error) {
                if (!isStale(error) || attempt === 3) throw error;
                state = await browser.export() as OrganizationExport;
              }
            }
          }
        } finally {
          // A Space kept on the Mac it came from is kept here too: each the browser now has, even when the import stopped
          // part way. When the browser can't say which it has, every one: sync drops the choices of Spaces that never came.
          const kept = plan.spaces.filter(space => !space.sync).map(space => space.spaceId);
          if (kept.length) {
            const here = await (browser.export() as Promise<OrganizationExport>).then(state => new Set(state.spaces.map(space => space.spaceId)), () => null);
            const made = Object.fromEntries(kept.filter(id => !here || here.has(id)).map(id => [id, false]));
            if (Object.keys(made).length) await choices.set(ctx.accountId, made);
          }
        }
        return {plan, deferred, refused};
      });
      if (refused.length) daemon.logger.warn('[Spaces] the browser refused part of an import', {refused: refused.slice(0, 20), count: refused.length});
      // What the browser applied from here is a local change for sync, which then takes the new Spaces up as any other.
      organization.changed(ctx.accountId, {origin: 'local'});
      return {spaces: plan.spaces.map(({spaceId, name, sync}) => ({spaceId, name, sync})), deferred, refused: refused.length, linksLeftOut: plan.linksLeftOut};
    }),
    remapSpace: procedure.input(z.object({
      fromSpaceId: SPACE_ID,
      toSpaceId: SPACE_ID,
      entryMap: z.record(SPACE_ID, SPACE_ID).optional(),
    })).mutation(async ({ctx, input}) => {
      const {fromSpaceId, toSpaceId} = input;
      const entryMap = input.entryMap ?? {};
      if (fromSpaceId === toSpaceId) return {ok: true as const, remappedChats: 0, remappedLiveFolders: 0, remappedCollections: 0, remappedMemory: false};
      const result = await organization.exclusive(ctx.accountId, async () => {
        // 1. Carry over the Space's sync choice (e.g. "On this Mac only") before any sync pass observes `toSpaceId`.
        const [made, settled] = await Promise.all([choices.read(ctx.accountId), organization.settled(ctx.accountId)]);
        const fromSync = syncsFrom(made, settled)(fromSpaceId);
        if (!fromSync || made[fromSpaceId] !== undefined) {
          await choices.set(ctx.accountId, {[toSpaceId]: fromSync});
        }
        // 2. Agent memory ownership (`.dream-state.json` under `aux.spaces`) + existing chats' `toolState.memory.space`.
        const [{memoryCuration}, {chats}, {liveFolders}, {collections}] = await Promise.all([
          import('../memory/curation.ts'),
          import('./chat-stores.ts'),
          import('./live-folders.ts'),
          import('./collections.ts'),
        ]);
        const curation = await memoryCuration(daemon, bindings);
        const remappedMemory = await curation.remapSpace(ctx.accountId, fromSpaceId, toSpaceId);
        (await import('../chat-space.ts')).remapChatSpace(daemon, ctx.accountId, fromSpaceId, toSpaceId);
        const rows = bindings.stateDb(ctx.accountId).$client
          .prepare("SELECT id FROM sessions WHERE json_extract(tool_state, '$.memory.space') = ? OR json_extract(browser_binding, '$.spaceId') = ?")
          .all(fromSpaceId, fromSpaceId) as {id: string}[];
        let remappedChats = 0;
        if (rows.length) {
          const store = chats(daemon, bindings);
          for (const {id} of rows) {
            const session = store.get(ctx.accountId, id);
            const toolState = session?.toolState as Record<string, unknown> | undefined;
            const memory = toolState?.memory as Record<string, unknown> | undefined;
            if (!session) continue;
            const browser = session.browserBinding as {spaceId?: string} | undefined;
            store.update(ctx.accountId, id, {
              ...memory?.space === fromSpaceId ? {toolState: {...toolState, memory: {...memory, space: toSpaceId}}} : {},
              ...browser?.spaceId === fromSpaceId ? {browserBinding: {...browser, spaceId: toSpaceId}} : {},
            });
            remappedChats++;
          }
        }
        // 3. Live folders whose sidebar folder moved to a new entry id.
        const {runtime: live} = await liveFolders(daemon, bindings);
        const remappedLiveFolders = await live.remapSpace(ctx.accountId, entryMap);
        // 4. Shared collections (both shared source keys and followed targets/maps).
        const shared = await collections(daemon, bindings);
        const remappedCollections = await shared.remapSpace(ctx.accountId, fromSpaceId, toSpaceId, entryMap);
        return {ok: true as const, remappedChats, remappedLiveFolders, remappedCollections, remappedMemory};
      });
      organization.changed(ctx.accountId, {origin: 'local'});
      return result;
    }),
  } as unknown as ProcedureRecord;
}
