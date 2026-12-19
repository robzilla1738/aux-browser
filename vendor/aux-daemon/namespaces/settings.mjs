/** The `settings` tRPC namespace: account settings, the agent's profile and its `aux ask` chat (Aux's
 * agent layer), the agent context files, and the completion sound. The settings store, the agent
 * module and its entry helpers, and the side effects of particular keys stay the supplied ones. */
import {readFileSync} from 'node:fs';
import path from 'node:path';
import {hiddenSettings, keptSecrets} from './mcp.mjs';
import {z} from '../own-layer/packages/zod.mjs';
import {TRPCError} from '../own-layer/packages/trpc.mjs';

export function create({accountProcedure, settings: s}) {
  const accountSettings = accountId => s.settings(accountId);
  /** A page sees MCP servers with their secrets hidden (namespaces/mcp.mjs): every reply carrying settings leaves through here. */
  const hidden = result => (result?.settings ? {...result, settings: hiddenSettings(result.settings)} : result);

  /** A page that writes MCP settings back sends their secrets blank: each keeps its stored value. */
  const withKeptSecrets = (key, value, stored) => key !== 'mcp' || !value?.servers ? value : {...value, servers: Object.fromEntries(Object.entries(value.servers)
    .map(([name, server]) => [name, keptSecrets(server, stored?.servers?.[name])]))};

  const refused = (key, error) => new TRPCError({code: 'BAD_REQUEST', message: `Invalid ${key} setting: ${error.issues.map(issue => issue.message).join('; ')}`, cause: error});
  /** A patch over the key's value as stored when the write holds the lock: the fields it names replace theirs, the rest
   * stay, and the result is checked as a whole `set` of it would be. Only a key whose value is an object takes one. */
  const patched = (key, stored, patch) => {
    if (stored != null && (typeof stored !== 'object' || Array.isArray(stored)))
      throw new TRPCError({code: 'BAD_REQUEST', message: `The ${key} setting is not an object; set its whole value.`});
    const checked = s.setInputSchema.safeParse({key, value: {...stored, ...patch}});
    if (!checked.success) throw refused(key, checked.error);
    return checked.data.value;
  };
  /** The value a write would leave, checked by the store's own schema too (the input schema leaves `experimental` and
   * `lasso` open), before anything reaches the service: a bad value is refused, never a failed write after a sync change. */
  const checkFirst = (accountId, input) => {
    const store = accountSettings(accountId);
    const value = input.patch ? patched(input.key, store.get(input.key), input.patch) : input.value;
    const checked = store.check(input.key, value);
    if (!checked.success) throw refused(input.key, checked.error);
  };

  /** One write under the key's lock: a whole value, or a patch merged with what is stored at that moment. The store
   * announces it (`settings:changed`). */
  const write = async (accountId, {key, value, patch}) => {
    const result = await accountSettings(accountId).setAsync(key, stored => withKeptSecrets(key, patch ? patched(key, stored, patch) : value, stored));
    // MCP secrets the seal could not take (encryption hardening A) are held, not saved: the reply says so.
    const held = key === 'mcp' ? s.heldSecrets?.(accountId) ?? [] : [];
    if (held.length) result.warnings.push(`The secret values of ${held.join(', ')} were not saved: ${s.notSavedReason}`);
    return result;
  };

  /** Keys whose change reaches beyond the store: cloud sync, Context Awareness, routines, the sidebar. A patch reaches
   * them only through the fields it names: one that leaves out `sync` never turns sync on or off. */
  const set = async ({ctx, input}) => {
    const {accountId, account} = ctx;
    const {key} = input;
    // A write that cannot apply is refused before anything reaches the service; a patch is merged again under the lock.
    checkFirst(accountId, input);
    // What the write asks of a field: a whole value says every field (a missing one is its default), a patch only its own.
    const asks = field => !input.patch || Object.hasOwn(input.patch, field);
    const requested = field => (input.patch ?? input.value)?.[field];
    if (key === 'experimental' && asks('sync')) {
      const current = accountSettings(accountId).get('experimental');
      if (requested('sync') !== current.sync && account.mode === 'cloud' && account.authStatus === 'active' && account.userId != null) {
        // Pausing must stop this Mac before waiting for the service. A failed
        // account-wide update can be retried without resuming local uploads.
        if (!requested('sync')) {
          const result = await write(accountId, input);
          await s.putRemoteUserSettings(accountId, {sync: false});
          return result;
        }
        await s.putRemoteUserSettings(accountId, {sync: requested('sync')});
      }
    }
    if (key === 'contextAwareness' && requested('enabled')) {
      if (!s.isContextAwarenessSupported()) throw new TRPCError({code: 'BAD_REQUEST', message: 'Context Awareness is not available on this platform.'});
      if (!s.accountHasAllowedPlan(account, s.contextAwarenessPlans) && !await s.isAccountExperimentalEligible(accountId))
        throw new TRPCError({code: 'PAYMENT_REQUIRED', message: 'Context Awareness requires the Max plan.'});
    }
    if (key === 'timezone' && account.mode === 'cloud' && accountSettings(accountId).get('experimental').syncSettings !== false)
      await s.putRemoteUserSettings(accountId, {timezone: input.value});
    const result = await write(accountId, input);
    if (key === 'contextAwareness') await s.reconcileContextAwareness(accountId);
    if (key === 'timezone') s.refreshRoutineTimezone(accountId);
    if (key === 'sidebarRecentChatLimit') s.RecentSessionsStore.loadCache(accountId);
    return result;
  };

  return {
    get: accountProcedure.input(z.object({key: z.string()})).query(async ({ctx, input}) => input.key === 'mcp'
      ? hiddenSettings({mcp: accountSettings(ctx.accountId).get('mcp')}).mcp : accountSettings(ctx.accountId).get(input.key)),
    getAll: accountProcedure.query(async ({ctx}) => hiddenSettings(accountSettings(ctx.accountId).getAll())),
    set: accountProcedure.input(s.setInputSchema).mutation(async options => hidden(await set(options))),
    patch: accountProcedure.input(z.object({key: z.string().min(1).max(64), patch: z.record(z.string(), z.unknown())})).mutation(async options => hidden(await set(options))),
    removeMacApp: accountProcedure.input(z.object({bundleId: z.string().min(1).max(255)}))
      .mutation(async ({ctx, input}) => hidden(await s.macApprovals.remove(ctx.accountId, input.bundleId))),
    agentGet: accountProcedure.query(({ctx}) => s.auxAgentView(ctx.accountId)),
    agentUpdate: accountProcedure.input(z.object({setupCompleted: z.boolean().optional(), cookieBanners: z.string().max(16).optional(), replyStyle: z.string().max(16).optional()})).mutation(async ({ctx, input}) => {
      s.auxAgent.update(ctx.accountId, input);
      await s.auxAgentApply(ctx.accountId);
      return s.auxAgentView(ctx.accountId);
    }),
    agentAvatar: accountProcedure.input(z.object({revision: z.string().max(64)})).query(({ctx}) => ({dataUrl: s.auxAgent.avatarDataUrl(ctx.accountId)})),
    agentSetAvatar: accountProcedure.input(z.object({dataUrl: z.string().max(11e5)})).mutation(({ctx, input}) => {
      try {
        s.auxAgent.setAvatar(ctx.accountId, input.dataUrl);
      } catch (error) {
        throw new TRPCError({code: 'BAD_REQUEST', message: error.message});
      }
      return s.auxAgentView(ctx.accountId);
    }),
    agentClearAvatar: accountProcedure.mutation(({ctx}) => {
      s.auxAgent.clearAvatar(ctx.accountId);
      return s.auxAgentView(ctx.accountId);
    }),
    agentSetHome: accountProcedure.input(z.object({sessionId: z.string().min(1)})).mutation(async ({ctx, input}) => {
      const view = s.auxAgentView(ctx.accountId);
      if (view.homeSessionId) return view;
      const session = s.SessionStore.get(ctx.accountId, input.sessionId);
      if (!session || session.parentId || !s.auxAgentUsable(session)) throw new TRPCError({code: 'BAD_REQUEST', message: 'This chat cannot be the agent home.'});
      s.auxAgent.setAskChat(ctx.accountId, session.id);
      await s.auxAgentApply(ctx.accountId);
      return s.auxAgentView(ctx.accountId);
    }),
    readContextFile: accountProcedure.input(z.object({fileName: s.contextFileSchema})).query(({ctx, input}) => {
      try {
        return {content: readFileSync(path.join(s.getAccountTaskRoot(ctx.accountId), input.fileName), 'utf-8')};
      } catch {
        return {content: ''};
      }
    }),
    writeContextFile: accountProcedure.input(z.object({fileName: s.contextFileSchema, content: z.string()})).mutation(({ctx, input}) => {
      s.auxAgentWriteContext(ctx.accountId, input.fileName, input.content);
      return {success: true};
    }),
    getCompletionSound: accountProcedure.query(({ctx}) => s.readCompletionSound(ctx.accountId, accountSettings(ctx.accountId).get('completionSound'))),
    setCompletionSound: accountProcedure.input(z.object({fileName: z.string().min(1).max(255), mimeType: z.string().min(1), data: z.string().min(1)})).mutation(async ({ctx, input}) => {
      try {
        const written = s.writeCompletionSound(ctx.accountId, input);
        return hidden(await accountSettings(ctx.accountId).setAsync('completionSound', sound => ({...sound, customFileName: written.fileName})));
      } catch (error) {
        throw new TRPCError({code: 'BAD_REQUEST', message: error instanceof Error ? error.message : 'Failed to save completion sound.'});
      }
    }),
    resetCompletionSound: accountProcedure.mutation(async ({ctx}) => {
      s.deleteCompletionSound(ctx.accountId);
      return hidden(await accountSettings(ctx.accountId).setAsync('completionSound', sound => ({enabled: sound.enabled})));
    }),
  };
}
