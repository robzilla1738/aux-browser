/** The `sessions.tabs` tRPC namespace: the browser tabs a task holds. A loaded agent removes its
 * own tab so its browser state stays current; otherwise the stored tab is removed. The list leaves
 * out each tab's stored page snapshot: no screen reads it, and it is most of every refetch.
 * resolveByTarget also says what the sidebar's Agent Tabs group needs of a tab: `source` for a
 * computer-use surface, and `owned` for any tab the agent opened itself (a surface, or one from its
 * script tool), which nests there; a tab the user attached is borrowed and stays theirs.
 * lineage answers that for a window's agent-group tabs at once, with the chats they belong to and every
 * chat above them: all the native sidebar needs to group them, never the account's whole chat list. */
import {z} from '../own-layer/packages/zod.mjs';

const withoutSnapshot = tab => {
  if (tab?.data?.snapshot === undefined) return tab;
  const {snapshot, ...data} = tab.data;
  return {...tab, data};
};

export function create({accountProcedure, tabs: t}) {
  const resolve = (accountId, targetId) => {
    const resolved = t.resolveByTargetId(accountId, targetId);
    if (!resolved) return null;
    const tab = t.get(accountId, resolved.sessionTabId);
    return {...resolved, ...tab?.source === 'computer-use' && {source: 'computer-use'}, ...tab?.ownership === 'owned' && {owned: true}};
  };
  return {
    list: accountProcedure.input(z.object({sessionId: z.string()})).query(({ctx, input}) => t.list(ctx.accountId, input.sessionId, {includeChildSessions: true}).map(withoutSnapshot)),
    resolveByTarget: accountProcedure.input(z.object({targetId: z.string()})).query(({ctx, input}) => resolve(ctx.accountId, input.targetId)),
    lineage: accountProcedure.input(z.object({targetIds: z.array(z.string()).max(64)})).query(({ctx, input}) => {
      const targets = Object.fromEntries(input.targetIds.flatMap(targetId => {
        const resolved = resolve(ctx.accountId, targetId);
        return resolved ? [[targetId, resolved]] : [];
      }));
      return {targets, sessions: t.lineage(ctx.accountId, Object.values(targets).map(target => target.sessionId))};
    }),
    remove: accountProcedure.input(z.object({sessionId: z.string(), sessionTabId: z.string()})).mutation(({ctx, input}) => {
      const tab = t.get(ctx.accountId, input.sessionTabId);
      if (!tab || tab.sessionId !== input.sessionId) return;
      const browser = t.GlobalAgentSessionServer.getLoadedAgent(ctx.accountId, input.sessionId)?.browser;
      if (browser) browser.removeTab(input.sessionTabId);
      else t.remove(ctx.accountId, input.sessionTabId);
    }),
  };
}
