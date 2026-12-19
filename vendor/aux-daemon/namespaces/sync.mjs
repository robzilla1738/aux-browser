/** The `sync` tRPC namespace: cloud sync of the agent files and their conflicts. The sync engine
 * stays the supplied one. */
import {z} from '../own-layer/packages/zod.mjs';

export function create({accountProcedure, sync: y, organizationSync}) {
  return {
    status: accountProcedure.query(({ctx}) => {
      const meta = y.loadAgentFileSyncMeta(ctx.accountId), conflicts = y.listAgentFileConflicts(ctx.accountId);
      return {enabled: y.isSyncEnabled(ctx.accountId), etag: meta.etag, conflictCount: conflicts.length, conflicts};
    }),
    overview: accountProcedure.query(async ({ctx}) => {
      const organization = await organizationSync.status(ctx.accountId), progress = y.progress(ctx.accountId);
      const oversizedAgentFiles = y.oversizedAgentFiles(ctx.accountId);
      return {enabled: y.isSyncEnabled(ctx.accountId), organization, progress,
        ...oversizedAgentFiles.length ? {oversizedAgentFiles, agentFileLimit: y.agentFileLimit?.(ctx.accountId)} : {},
        firstRestore: y.firstRestore(ctx.accountId, organization, progress)};
    }),
    trigger: accountProcedure.mutation(({ctx}) => y.trigger(ctx.accountId)),
    removeSyncedApiKeys: accountProcedure.mutation(({ctx}) => y.removeSyncedApiKeys(ctx.accountId)),
    resolveConflict: accountProcedure.input(z.object({path: z.string().min(1), choice: z.enum(['local', 'remote', 'edited']), content: z.string().optional()}))
      .mutation(async ({ctx, input}) => {
        await y.resolveAgentFileConflict(ctx.accountId, input.path, input.choice, input.content);
        return {ok: true};
      }),
  };
}
