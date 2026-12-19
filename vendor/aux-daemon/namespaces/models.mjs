/** The `models` tRPC namespace: model listings and catalogs, credentials, custom providers,
 * routing, subscription usage, the provider CLI status, Aux's download name and tab productivity
 * requests, and the OAuth flow procedures as the release keeps them (Aux registers no sign-in
 * providers, so the flow manager has none to start). The registry's credential paths, flow
 * manager and request runners stay the supplied ones; its catalog side is models/catalog.mjs.
 * Aux changes: an API key is checked with its provider before it's saved (models/api-key-check.mjs), the
 * provider's own model list is read before routing is kept up, and a custom provider's literal key is also
 * stored as its credential (literalProviderKey below). A key may be a 1Password reference (`keyToCheck` reads it for
 * the check); the reference is stored, never its value. A key the Keychain did not take is held for the session, never
 * written plain: the procedure finishes on it and answers `AUX_SECRET_NOT_SAVED` (`holding` below). */
import {checkApiKey} from '../models/api-key-check.mjs';
import {z} from '../own-layer/packages/zod.mjs';
import {TRPCError} from '../own-layer/packages/trpc.mjs';

export const literalProviderKey = key => typeof key === 'string' && key.length > 0 && !key.startsWith('!') && !/^[A-Z_][A-Z0-9_]*$/.test(key);
export const customKeyId = providerId => `custom:${providerId}`;

export function create({accountProcedure, models: m}) {
  const request = {requestId: z.string().uuid(), profileId: z.string().min(1).max(256)};
  const registry = accountId => m.models(accountId);
  /** A key change the Keychain did not save (`isSecretNotSaved`, encryption hardening A) still holds for this session:
   * the steps after it run on it, and the reply then says it was not saved. */
  const holding = () => {
    let notSaved;
    return {
      run: async work => {
        try {
          await work();
        } catch (error) {
          if (!m.isSecretNotSaved?.(error)) throw error;
          notSaved ??= error;
        }
      },
      settle() {
        if (notSaved) throw notSaved;
      },
    };
  };
  /** Runs a change on the account's models, then keeps routing pointed at models that exist. */
  const thenReroute = change => async ({ctx, input}) => {
    const models = registry(ctx.accountId), held = holding();
    await held.run(() => change(models, input));
    await models.rewriteRoutingSelectionsToAvailableModels();
    held.settle();
  };
  const modelIds = z.array(z.string().min(1));
  /** 2d00c697a stored a custom provider's key under the bare provider id. Move it to `custom:<id>` only when it
   * provably came from the custom provider: never a built-in id, and the same literal key as that provider's
   * own config. Anything else stays where it is. */
  const adoptLegacyCustomKey = async (models, providerId) => {
    if (m.reservedCustomProviderIds.has(providerId)) return;
    const bare = models.credentials.get(providerId), key = models.getModelsJsonProvider(providerId)?.apiKey;
    if (bare?.type !== 'api_key' || !literalProviderKey(key) || bare.key !== key) return;
    if (!models.credentials.get(customKeyId(providerId))) await models.credentials.setAsync(customKeyId(providerId), {type: 'api_key', key});
    await models.credentials.removeAsync(providerId);
  };
  const setCredential = async ({ctx, input}) => {
    if (m.isUnsupportedProviderId(input.providerId)) throw new TRPCError({code: 'BAD_REQUEST', message: `Provider is not supported: ${input.providerId}`});
    // The check sends the key itself; a 1Password reference is read for it, and the reference is what is stored.
    const check = await checkApiKey(input.providerId, await m.keyToCheck(input.credential));
    if (check.state === 'rejected') {
      if (input.credential.type === 'api_key') m.forgetSecret?.(input.credential.key);
      throw new TRPCError({code: 'BAD_REQUEST', message: check.message});
    }
    const models = registry(ctx.accountId), held = holding();
    const previous = models.credentials.get(input.providerId);
    await held.run(() => models.credentials.setAsync(input.providerId, input.credential.type === 'api_key' && check.state !== 'unchecked' ? {...input.credential, verification: check.state} : input.credential));
    if (previous?.type === 'api_key' && (input.credential.type !== 'api_key' || previous.key !== input.credential.key)) m.forgetSecret?.(previous.key);
    if (input.providerId === 'openrouter' && !models.listOpenRouterModelIds().length) await models.setOpenRouterModelIds(['openrouter/auto']);
    if (input.providerId === 'commandcode') {
      try {
        await models.refreshCommandCodeModels(true);
      } catch (error) {
        if (!(error instanceof m.CommandCodeModelsError)) throw error;
        throw new TRPCError({code: error.status === 401 ? 'UNAUTHORIZED' : error.status === 403 ? 'FORBIDDEN' : 'BAD_REQUEST', message: error.message});
      }
    }
    // A first key's default model is chosen from the provider's list as it is now, not from the built-in one alone.
    if (input.providerId !== 'commandcode') await models.readProviderModels(input.providerId);
    await models.rewriteRoutingSelectionsToAvailableModels();
    held.settle();
  };
  const subscriptionUsage = async ({ctx, input}) => {
    const state = () => registry(ctx.accountId).credentials.getState(input.providerId);
    try {
      const usage = await registry(ctx.accountId).getSubscriptionUsage(input.providerId);
      return {providerId: input.providerId, usage, state: state()};
    } catch (error) {
      m.logger.warn('[models] Failed to fetch subscription usage', {accountId: ctx.accountId, providerId: input.providerId, error});
      return {providerId: input.providerId, usage: null, state: state()};
    }
  };
  /** OAuth failures are reported before they reach the caller. */
  const reported = (stage, run) => async ({ctx, input}) => {
    try {
      return await run(ctx, input);
    } catch (error) {
      m.captureOAuthFailure(ctx.accountId, {providerId: input.providerId, stage, error});
      throw error;
    }
  };
  const repairWhenCompleted = async (accountId, flow) => {
    if (flow.status === 'completed') await m.repairRoutingSelectionsAfterOAuth(accountId, flow.providerId);
    return flow;
  };
  return {
    // The page title, address and excerpt come from Settings › General's download names (agent/download-names.mjs).
    downloadNameProposal: accountProcedure.input(z.object({...request, filename: z.string().min(1).max(400), mime: z.string().max(200), sourceHost: z.string().max(253),
      pageTitle: z.string().max(300).optional(), url: z.string().max(2048).optional(), excerpt: z.string().max(2000).optional()}))
      .mutation(({ctx, input}) => m.runDownloadNameRequest(ctx.accountId, input, ctx.account)),
    downloadNameCancel: accountProcedure.input(z.object(request)).mutation(({ctx, input}) => m.cancelDownloadNameRequest(ctx.accountId, input, ctx.account)),
    productivityPlan: accountProcedure.input(z.object({...request,
      tabs: z.array(z.object({id: z.string().min(1).max(64), title: z.string().max(512), origin: z.string().max(2048)})).min(2).max(128), customPrompt: z.string().max(2000).optional()}))
      .mutation(({ctx, input}) => m.runProductivityRequest(ctx.accountId, input, ctx.account)),
    productivityCancel: accountProcedure.input(z.object(request)).mutation(({ctx, input}) => m.cancelProductivityRequest(ctx.accountId, input, ctx.account)),
    listSupported: accountProcedure.query(async ({ctx}) => await registry(ctx.accountId).listSupportedAsync()),
    listAvailable: accountProcedure.query(async ({ctx}) => await registry(ctx.accountId).listAvailable()),
    listAvailableImages: accountProcedure.query(async ({ctx}) => await registry(ctx.accountId).listAvailableImageModels()),
    listCredentials: accountProcedure.query(async ({ctx}) => await m.listCredentialItems(registry(ctx.accountId))),
    listSettingsInventory: accountProcedure.query(async ({ctx}) => await registry(ctx.accountId).listSettingsInventory()),
    listOpenRouterModelIds: accountProcedure.query(({ctx}) => registry(ctx.accountId).listOpenRouterModelIds()),
    getCredentialStatus: accountProcedure.input(z.object({providerId: z.string().min(1)})).query(({ctx, input}) => {
      const credentials = registry(ctx.accountId).credentials;
      return {exists: credentials.hasAuth(input.providerId), type: credentials.get(input.providerId)?.type ?? null};
    }),
    addCustom: accountProcedure.input(m.customModelSchema).mutation(thenReroute((models, input) => models.addCustomModel(input))),
    removeCustom: accountProcedure.input(z.object({modelId: z.string().min(1)})).mutation(thenReroute((models, input) => models.removeCustomModel(input.modelId))),
    discoverCustomProviderModels: accountProcedure.input(m.discoveryInputSchema).query(async ({input}) => await m.discoverLocalProviderModels(input)),
    setCustomProvidersConfig: accountProcedure.input(m.customProvidersConfigSchema).mutation(thenReroute(async (models, input) => {
      const held = holding();
      const entries = Object.entries(input.providers);
      const replaceId = typeof input.replaceProviderId === 'string' && input.replaceProviderId.length > 0 ? input.replaceProviderId : undefined;
      const allowOverwrite = input.allowOverwrite !== false;
      const clearApiKey = input.clearApiKey === true;
      const replacingOther = Boolean(replaceId && !Object.hasOwn(input.providers, replaceId));
      if (replacingOther && entries.length !== 1) {
        throw new TRPCError({code: 'BAD_REQUEST', message: 'Renaming a custom provider requires exactly one provider in the configuration.'});
      }
      const isRename = replacingOther && entries.length === 1;
      for (const [providerId] of entries) {
        if (providerId === replaceId) continue;
        if ((!allowOverwrite || isRename) && models.getModelsJsonProvider(providerId)) {
          throw new TRPCError({code: 'CONFLICT', message: `A custom provider named “${providerId}” already exists. Use another id or edit it instead.`});
        }
      }
      let oldProvider;
      let oldSynced;
      if (replaceId) {
        await held.run(() => adoptLegacyCustomKey(models, replaceId));
        oldProvider = models.getModelsJsonProvider(replaceId);
        oldSynced = models.credentials.get(customKeyId(replaceId));
      }
      for (const [providerId, config] of entries) {
        await held.run(() => adoptLegacyCustomKey(models, providerId));
        const prior = providerId === replaceId || isRename ? oldProvider : models.getModelsJsonProvider(providerId);
        const synced = models.credentials.get(customKeyId(providerId)) ?? (isRename ? oldSynced : undefined);
        const secretBase = clearApiKey && config.apiKey === undefined && prior ? {...prior, apiKey: undefined} : prior;
        let provider = m.preserveExistingCustomProviderSecrets(config, secretBase);
        // Configured here without a key of its own: the key synced from another Mac is this provider's (unless explicitly cleared).
        if (!clearApiKey && provider.apiKey === undefined && synced?.type === 'api_key') provider = {...provider, apiKey: synced.key};
        await held.run(() => models.setModelsJsonProvider(providerId, provider));
        if (literalProviderKey(provider.apiKey)) {
          await held.run(() => models.credentials.setAsync(customKeyId(providerId), {type: 'api_key', key: provider.apiKey}));
        } else if (clearApiKey && config.apiKey === undefined) {
          const stored = models.credentials.get(customKeyId(providerId));
          if (stored?.type === 'api_key' && prior?.apiKey === stored.key) {
            await held.run(() => models.credentials.removeAsync(customKeyId(providerId)));
            m.forgetSecret?.(stored.key);
          }
        }
      }
      if (isRename) {
        const [newId] = entries[0];
        const moved = models.getModelsJsonProvider(newId);
        await m.renameCustomProviderReferences?.(models, replaceId, newId);
        await held.run(() => models.removeModelsJsonProvider(replaceId, moved));
        if (literalProviderKey(oldProvider?.apiKey) && oldSynced?.type === 'api_key' && oldSynced.key === oldProvider.apiKey) {
          await held.run(() => models.credentials.removeAsync(customKeyId(replaceId)));
          if (!moved?.apiKey || moved.apiKey !== oldSynced.key) m.forgetSecret?.(oldSynced.key);
        }
      }
      held.settle();
    })),
    getCustomProviderConfig: accountProcedure.input(z.object({providerId: m.uiManagedCustomProviderIdSchema})).query(({ctx, input}) => {
      const config = registry(ctx.accountId).getModelsJsonProvider(input.providerId);
      return {providerConfig: config ? m.redactCustomProviderConfigForUi(m.customProviderConfigSchema.parse(config)) : null};
    }),
    removeCustomProviderConfig: accountProcedure.input(z.object({providerId: z.string().min(1)})).mutation(thenReroute(async (models, input) => {
      const held = holding();
      await held.run(() => adoptLegacyCustomKey(models, input.providerId));
      const key = models.getModelsJsonProvider(input.providerId)?.apiKey, stored = models.credentials.get(customKeyId(input.providerId));
      await held.run(() => models.removeModelsJsonProvider(input.providerId));
      if (literalProviderKey(key) && stored?.type === 'api_key' && stored.key === key) {
        await held.run(() => models.credentials.removeAsync(customKeyId(input.providerId)));
        m.forgetSecret?.(stored.key);
      }
      held.settle();
    })),
    listAuxModelIds: accountProcedure.query(async ({ctx}) => await registry(ctx.accountId).listAuxModelIds()),
    searchAuxModels: accountProcedure.input(z.object({query: z.string()})).query(async ({ctx, input}) => await registry(ctx.accountId).searchAuxModels(input.query)),
    setAuxModelIds: accountProcedure.input(z.object({modelIds: modelIds.min(1)})).mutation(async ({ctx, input}) => await registry(ctx.accountId).setAuxModelIds(input.modelIds)),
    listAiGatewayModelIds: accountProcedure.input(z.object({providerId: m.aiGatewayProviderIdSchema})).query(({ctx, input}) => registry(ctx.accountId).listAiGatewayModelIds(input.providerId)),
    searchAiGatewayModels: accountProcedure.input(z.object({providerId: m.aiGatewayProviderIdSchema, query: z.string()}))
      .query(async ({ctx, input}) => await registry(ctx.accountId).searchAiGatewayModels(input.providerId, input.query)),
    setAiGatewayModelIds: accountProcedure.input(z.object({providerId: m.aiGatewayProviderIdSchema, modelIds}))
      .mutation(async ({ctx, input}) => await registry(ctx.accountId).setAiGatewayModelIds(input.providerId, input.modelIds)),
    searchOpenRouterModels: accountProcedure.input(z.object({query: z.string()})).query(async ({ctx, input}) => await registry(ctx.accountId).searchOpenRouterModels(input.query)),
    setOpenRouterModelIds: accountProcedure.input(z.object({modelIds})).mutation(async ({ctx, input}) => {
      await registry(ctx.accountId).setOpenRouterModelIds(input.modelIds);
    }),
    ensureRoutingSelectionsAvailable: accountProcedure.mutation(async ({ctx}) => await registry(ctx.accountId).rewriteRoutingSelectionsToAvailableModels()),
    setCredential: accountProcedure.input(m.setCredentialInputSchema).mutation(setCredential),
    removeCredential: accountProcedure.input(z.object({providerId: z.string().min(1)})).mutation(async ({ctx, input}) => {
      const models = registry(ctx.accountId);
      const previous = models.credentials.get(input.providerId);
      if (m.providerCli.owns(input.providerId)) {
        m.providerCli.setTurnedOff(input.providerId, true);
        if (previous?.type === 'api_key') m.forgetSecret?.(previous.key);
        const providerKey = models.getModelsJsonProvider?.(input.providerId)?.apiKey;
        if (typeof providerKey === 'string') m.forgetSecret?.(providerKey);
        try { await models.rewriteRoutingSelectionsToAvailableModels(); } catch (error) { m.logger.warn?.('[models] disconnect: chats keep their model', error); }
        return;
      }
      await models.removeCredential(input.providerId);
      if (previous?.type === 'api_key') m.forgetSecret?.(previous.key);
      await models.rewriteRoutingSelectionsToAvailableModels();
    }),
    getSubscriptionUsage: accountProcedure.input(z.object({providerId: z.enum(['aux', 'claude-code', 'kimi-code', 'openai-codex', 'xai-grok-oauth'])})).query(subscriptionUsage),
    listOAuthProviders: accountProcedure.query(({ctx}) => m.oauthFlowManager(ctx.accountId).listProviders()),
    oauthAuthorize: accountProcedure.input(z.object({providerId: z.string().min(1), redirectUri: z.url().optional(), kimiRegion: z.enum(['global', 'mainland-cn']).optional()}))
      .mutation(reported('authorize', (ctx, input) => m.oauthFlowManager(ctx.accountId).authorize(input.providerId, input.redirectUri, input.kimiRegion))),
    oauthCallback: accountProcedure.input(z.object({flowId: z.string().min(1), providerId: z.string().min(1).optional(), code: z.string().optional()}))
      .mutation(reported('callback', async (ctx, input) => repairWhenCompleted(ctx.accountId, await m.oauthFlowManager(ctx.accountId).callback(input.flowId, input.code)))),
    oauthStatus: accountProcedure.input(z.object({flowId: z.string().min(1), providerId: z.string().min(1).optional(), focusWindow: z.boolean().optional()})).mutation(async ({ctx, input}) => {
      if (input.focusWindow) await m.oauthFlowManager(ctx.accountId).focusWindow(input.flowId);
      return repairWhenCompleted(ctx.accountId, m.oauthFlowManager(ctx.accountId).status(input.flowId));
    }),
    oauthCancel: accountProcedure.input(z.object({flowId: z.string().min(1)})).mutation(({ctx, input}) => m.oauthFlowManager(ctx.accountId).cancel(input.flowId)),
    providerCliStatus: accountProcedure.query(() => m.providerCli.status()),
    providerCliRefresh: accountProcedure.mutation(() => m.providerCli.status({refresh: true})),
  };
}
