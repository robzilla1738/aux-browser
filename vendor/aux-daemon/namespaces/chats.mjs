/* See THIRD_PARTY.md for applicable source credits. */
import {cliStatus} from '../cli-status.mjs';
import {macViews} from '../computer/mac.mjs';
import {createLimitRecovery} from '../limit-recovery.mjs';
import {REWIND_TIMEOUT_MS} from '../stores/rewind.mjs';
import {z} from '../own-layer/packages/zod.mjs';
import {TRPCError, isTRPCError} from '../own-layer/packages/trpc.mjs';

export function create({accountProcedure, chats: c}) {
  const limits = createLimitRecovery(c);
  const forks = new Map();
  /** A store or worker refusal reaches the page as a bad request with its words. */
  const refused = async work => {
    try {
      return await work();
    } catch (error) {
      if (isTRPCError(error)) throw error;
      throw new TRPCError({code: 'BAD_REQUEST', message: error instanceof Error ? error.message : String(error)});
    }
  };
  const chat = accountProcedure.input(z.object({sessionId: z.string().min(1)})).use(async ({ctx, input, next}) => {
    const session = c.SessionStore.get(ctx.accountId, input.sessionId);
    if (!session) throw new TRPCError({code: 'NOT_FOUND', message: 'Chat not found.'});
    return next({ctx: {...ctx, session}});
  });
  const atMessage = chat.input(z.object({messageId: z.string().min(1)}));
  return {
    search: accountProcedure.input(z.object({q: z.string().min(1).max(500), limit: z.number().int().min(1).max(200).optional(), archived: z.enum(['include', 'exclude']).optional()}))
      .query(({ctx, input}) => {
        const matches = c.RecentSessionsStore.searchChats(ctx.accountId, input.q, {limit: input.limit ?? 50, visible: ctx.chatSpace?.includes, archived: input.archived === 'include'});
        if (!matches.length) return {chats: []};
        const rows = c.SessionStore.listSearchHeaders
          ? c.SessionStore.listSearchHeaders(ctx.accountId, matches.map(match => match.sessionId), input.archived === 'include')
          : c.SessionStore.listPreviewItems(ctx.accountId, {parent: 'root', archived: input.archived === 'include' ? 'include' : 'exclude', ephemeral: 'exclude', routines: 'include',
            sessionIds: matches.map(match => match.sessionId), compact: true});
        const items = new Map(rows.map(item => [item.id, item]));
        return {chats: matches.flatMap(({sessionId, match}) => {
          const session = items.get(sessionId);
          return session ? [{sessionId, title: session.title, projectId: (ctx.chatSpace ? ctx.chatSpace.present(session) : session).projectId ?? null, updatedAt: session.updatedAt, match}] : [];
        })};
      }),
    rewind: atMessage.input(z.object({files: z.boolean().optional()})).mutation(({ctx, input}) => refused(() => {
      if (c.GlobalAgentSessionServer.isRunning(ctx.accountId, ctx.session.id)) throw Error('This chat is working. Stop it before you rewind.');
      return c.SessionStore.stageRewind(ctx.accountId, ctx.session.id, input.messageId, {files: input.files === true});
    })),
    undoRewind: chat.mutation(({ctx}) => c.SessionStore.undoRewind(ctx.accountId, ctx.session.id)),
    rewindState: chat.query(({ctx}) => c.SessionStore.rewindState(ctx.accountId, ctx.session.id)),
    fork: atMessage.mutation(({ctx, input}) => refused(async () => {
      const key = `${ctx.accountId}:${ctx.session.id}`;
      if (forks.has(key)) throw Error('This chat is already being forked.');
      let timer;
      const forking = Promise.race([c.SessionStore.fork(ctx.accountId, {sessionId: ctx.session.id, messageId: input.messageId}),
        new Promise((_, reject) => { timer = setTimeout(() => reject(Error('Forking took too long.')), REWIND_TIMEOUT_MS); timer.unref?.(); })]);
      forks.set(key, forking);
      try {
        return await forking;
      } finally {
        clearTimeout(timer);
        forks.delete(key);
      }
    })),
    limit: chat.query(({ctx}) => limits.limit(ctx.accountId, ctx.session.id)),
    resumeAtReset: chat.mutation(({ctx}) => refused(() => limits.resumeAtReset(ctx.accountId, ctx.session.id))),
    cancelResume: chat.mutation(({ctx}) => limits.cancelResume(ctx.accountId, ctx.session.id)),
    cliStatus: chat.query(({ctx}) => cliStatus.get(ctx.session.id)),
    macView: chat.input(z.object({expanded: z.boolean().optional(), since: z.number().int().min(0).optional()})).query(({ctx, input}) => macViews.read(ctx.accountId, ctx.session.id, {expanded: input.expanded, since: input.since ?? 0})),
    macShow: chat.mutation(({ctx}) => macViews.show(ctx.accountId, ctx.session.id)),
    macAccess: accountProcedure.input(z.object({setup: z.boolean().optional()})).query(({ctx, input}) => c.macAccess(ctx.accountId, {setup: input.setup === true})),
    macAllow: accountProcedure.input(z.object({permission: z.enum(['accessibility', 'screenRecording']).optional(), setup: z.boolean().optional()}))
      .mutation(({ctx, input}) => c.macAccess(ctx.accountId, input.permission ? {request: input.permission, setup: input.setup === true} : {show: true})),
  };
}
