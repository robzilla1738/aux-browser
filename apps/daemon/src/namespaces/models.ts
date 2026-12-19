// The `models` namespace (models.md): Aux's module (vendor/aux-daemon/namespaces/models.mjs) on Aux's own model manager
// (src/models/manager.ts): listings, credentials, custom providers and models, routing, the Settings inventory; with the
// provider-CLI procedures Aux's release adds to the router, on Aux's provider-CLI runtime
// (src/provider-cli/aux-daemon.mjs), and `refreshProvider` (4.7). The download-name and tab-organizing
// requests ask a model once (src/models/one-shot.ts).
import {existsSync} from 'node:fs';
import {rm} from 'node:fs/promises';
import path from 'node:path';
import {eq, sql} from 'drizzle-orm';
import {RoutineTable, SessionTable} from '../data/schema/state.ts';
import {TRPCError} from '@trpc/server';
import {z} from 'zod';
import type {Bindings} from '../bindings.ts';
import type {Daemon} from '../daemon.ts';
import type {Core} from '../trpc/core.ts';
import type {ProcedureRecord} from '../trpc/placeholders.ts';
import {cliStatus, createModelsNamespace} from '../aux-modules.ts';
import type {ModelManagers, PLAIN_KEYS} from '../models/manager.ts';
import {DaemonError, isSecretNotSaved} from '../errors.ts';
import {nativeBinding, nativeHostFunction} from '../native.ts';
import {chats, loadAgentServer} from './chat-stores.ts';
import {NO_PLAN, validateTidyPlan} from '../models/tidy-plan.ts';
import {HOSTED_PROVIDER, quickSelection} from '../models/quick-model.ts';
import {usagePricingFrom, type CliModel, type Described, type Pricing} from '../data/model-usage.ts';

export const NEEDS_BINDINGS = true;

type ProviderCli = {
  owns(id: string): boolean; decorateModels(list: unknown[]): any[]; decorateInventory(value: object, accountId: number, notify?: () => void): any;
  resolveModel(modelId: string, provider: string): Promise<any>;
  refresh?(options?: {force?: boolean; providerId?: string; maxAge?: number; light?: boolean}): Promise<unknown>;
  status(options?: {refresh?: boolean; providerId?: string}): Promise<{rows?: Record<string, unknown>}>; check(providerId: string): Promise<{row: unknown; changed: boolean}>;
  setTurnedOff(id: string, off: boolean): unknown; openTerminal(): Promise<unknown>;
  localAgents(): unknown; foundLocalAgents(): Promise<unknown>; registryAgents(options: {refresh?: boolean}): Promise<unknown>;
  claudeLogins(options: {refresh?: boolean}): Promise<unknown>; addClaudeLogin(): Promise<unknown>; removeClaudeLogin(id: string): Promise<unknown>; checkLocalAgent(command: string): Promise<unknown>;
  addLocalAgent(input: {name: string; command: string; env?: Record<string, string>; model?: string; fullAccessArgs?: string[]; noToolsArgs?: string[]; auth?: string; updateCommand?: string}): Promise<unknown>;
  updateLocalAgent(input: {id: string; name?: string; command?: string; env?: Record<string, string> | null; model?: string | null; fullAccessArgs?: string[] | null; noToolsArgs?: string[] | null; auth?: string | null; updateCommand?: string | null}): Promise<unknown>;
  poolStatus(): Promise<unknown>;
  recycleWarm(input?: {provider?: string; pid?: number; all?: boolean}): Promise<unknown>;
  codexLogins(options: {refresh?: boolean}): Promise<unknown>;
  addCodexLogin(name: string, home?: string, options?: {mode?: 'authOverlay' | 'isolated'}): {id: string; mode: 'authOverlay' | 'isolated'};
  setCodexLoginMode(id: string, mode: 'authOverlay' | 'isolated'): {id: string; mode: 'authOverlay' | 'isolated'};
  removeCodexLogin(id: string): unknown;
  removeLocalAgent(id: string): Promise<unknown>;
  setThreadOption(input: {sessionId: string; provider: string; modelId: string; generation: string; optionId: string; value: string}): Promise<unknown>;
  nativeSessions(input: {providerId: string; modelId: string; cwd: string; cursor?: string | undefined}): Promise<unknown>;
  forgetChats(sessionIds: string[]): Promise<boolean>;
  /** At start: the sessions read from disk whose chat is none of these go. */
  keepChats(sessionIds: string[]): Promise<boolean>;
  grants(): {sessionId: string}[]; revokeGrant(sessionId: string, id?: string): unknown; start(options: Record<string, unknown>): void; stop(): Promise<void>;
  /** A CLI selection's own fast model, else the selection as it is (entry-hooks.md B4a). */
  quickModel?<T extends object>(selection: T): T | undefined;
  handleMcp(request: Request): Promise<Response>;
  /** Each CLI turn's retry, limits, context and title as they change (vendor/aux-daemon/cli-status.mjs). */
  watchStatus(listener: (change: {sessionId: string; provider: string}) => void): () => void;
  /** Notify active and warm CLI MCP sessions that the available tool list changed. */
  notifyToolsChanged?(sessionId?: string): void;
  dropWarm?(sessionId?: string): void;
  localAgentFor?(modelId: string): {id: string; name: string; file: string; args: string[]} | undefined;
};
const made = new WeakMap<Daemon, Promise<ProviderCli>>();
export function providerCli(daemon: Daemon): Promise<ProviderCli> {
  let runtime = made.get(daemon);
  if (!runtime) {
    made.set(daemon, runtime = (async () => {
      const {createAuxProviderCli} = await import('../provider-cli/aux-daemon.mjs') as {createAuxProviderCli(options?: object): ProviderCli};
      const cli = createAuxProviderCli({log: daemon.logger, ...daemon.detectAgentClis ? {detect: daemon.detectAgentClis} : {}}), shared = path.join(daemon.config.controlHome, 'agent-shared');
      // Inside Aux the native host starts a child under its sandbox profile unless it is unconfined (Full access; AuxExecSpawnEnvelope.h).
      cli.start({runRoot: daemon.config.agentCliRunRoot, mcpOrigin: `http://127.0.0.1:${daemon.port}`, launcherSandbox: !!nativeBinding(), localAgentsFile: path.join(shared, 'local-agents.json'), sessionsFile: path.join(shared, 'provider-cli-sessions.json'),
        detectionFile: path.join(daemon.config.cacheHome, 'provider-cli-detection.json'), registryFile: path.join(daemon.config.cacheHome, 'acp-registry.json'),
        claudeLoginsFile: path.join(shared, 'claude-logins.json'), claudeLoginsRoot: path.join(daemon.config.agentCliHome, 'claude-logins'),
        codexLoginsFile: path.join(shared, 'codex-logins.json'), codexLoginsRoot: path.join(daemon.config.agentCliHome, 'codex-logins')});
      // A CLI turn's status is kept for its chat: `chats.cliStatus` reads it and the chat's sockets are sent it (agent-chat.ts).
      cli.watchStatus(change => void cliStatus.take(change));
      daemon.onStop('provider-cli', () => cli.stop());
      return cli;
    })());
  }
  return runtime;
}

async function keychainItems(daemon: Daemon) {
  const binding = process.platform === 'darwin' ? nativeBinding() : undefined;
  // manager.ts's PLAIN_KEYS; that module loads with the first manager, not with this namespace.
  if (!binding) return 'plain' as typeof PLAIN_KEYS;
  const {nativeSecureStore} = await import('../secure-store.ts');
  const store = nativeSecureStore((command, json) => nativeHostFunction<(command: string, json: string) => string>(binding, 'run')(command, json));
  return (accountId: number, item: 'credentials' | 'models') => {
    const key = `aux.${item}_${accountId}`;
    return {read: () => store.read(key) ?? null, write: (json: string) => { daemon.data.accounts.requireAccount(accountId); store.save(key, json); }, warn: (text: string) => daemon.logger.warn(`[credentials] ${text}`)};
  };
}

/** The models.dev descriptions' cache file; the file of the format before it goes. */
function publicMetadataCache(daemon: Daemon) {
  void rm(path.join(daemon.config.cacheHome, 'models-dev-v1.json'), {force: true}).catch(() => {});
  return path.join(daemon.config.cacheHome, 'models-dev-v2.json');
}

const described = new WeakMap<Daemon, Promise<Described>>();
/** The pricing for a report: models.dev's list (read once) and the CLIs' model lists as they are now. */
async function usagePricing(daemon: Daemon): Promise<Pricing> {
  const [{modelsDevId, createModelsDevCatalog}, {cliIdOf}] = await Promise.all([import('../../../../vendor/aux-daemon/models/models-dev.mjs'), import('../provider-cli/aux-daemon.mjs')]);
  let read = described.get(daemon);
  if (!read) described.set(daemon, read = createModelsDevCatalog({file: publicMetadataCache(daemon)}).read() as Promise<Described>);
  const cliModels = await providerCli(daemon).then(cli => cli.decorateModels([]) as CliModel[], () => []);
  return usagePricingFrom({described: await read, modelsDevId, cliOf: cliIdOf, cliModels});
}

/** The account's quick model (models/quick-model.ts) on this daemon's settings, model manager and agent CLIs. */
export async function quickModel(daemon: Daemon, bindings: Bindings, accountId: number, options?: Parameters<typeof quickSelection>[3]) {
  const [models, cli] = await Promise.all([modelManagers(daemon, bindings), providerCli(daemon).catch(() => undefined)]);
  return quickSelection(bindings.settings(accountId), models(accountId), selection => cli?.quickModel?.(selection), options);
}

const managers = new WeakMap<Daemon, Promise<ModelManagers>>();
/** Every account's model manager (`models(accountId)`), made with the first that is asked for; the static catalog loads with it. */
export function modelManagers(daemon: Daemon, bindings: Bindings): Promise<ModelManagers> {
  let made = managers.get(daemon);
  if (!made) {
    managers.set(daemon, made = import('../models/manager.ts').then(async ({createModelManagers}) => createModelManagers({
      modelsJsonPath: daemon.data.paths.modelsJson, credentialsJsonPath: daemon.data.paths.credentialsJson, settings: bindings.settings, providerCli: () => providerCli(daemon),
      // v2: the descriptions gained each model's release date and status and the ids that are not chat models. A v1 file would
      // be kept for good by its ETag, so it is left behind (publicMetadataCache below removes it).
      publicMetadataCachePath: publicMetadataCache(daemon),
      credentialsChanged: accountId => bindings.notifyAgentFileChange(accountId, 'scan'),
      inventoryChanged: accountId => void daemon.bus.emit('models:inventory-changed', {accountId}),
      projectUpdated: (accountId, projectId) => void daemon.bus.emit('project:updated', {accountId, projectId}),
      write: work => daemon.boundary.sync(work), writeAsync: work => daemon.boundary.awaited(work), noteUntracked: () => daemon.boundary.noteUntracked(),
      runCommand: async command => (await import('../launch.ts')).capture(daemon, '/bin/sh', ['-c', command], {timeoutMs: 10_000}), logger: daemon.logger,
      keychain: await keychainItems(daemon), references: await (await import('../secret-references.ts')).secretReferences(daemon),
    })));
  }
  return made;
}

const startUpkeep = new WeakMap<Daemon, Promise<void>>(), forcedUpkeep = new WeakSet<Daemon>();
function needsStartupRoutingUpkeep(daemon: Daemon, bindings: Bindings, cli: ProviderCli): boolean {
  if (cli.decorateModels([]).length > 0) return true;
  for (const {id} of daemon.data.accounts.getAll().accounts) {
    const settings = bindings.settings(id);
    const current = settings.get('defaultModel') as {provider?: string} | null | undefined;
    if (current?.provider && current.provider !== HOSTED_PROVIDER) return true;
    const categories = settings.get('modelCategories') as Record<string, unknown> | null | undefined;
    if (categories && Object.keys(categories).length > 0) return true;
    if (settings.get('codeWritingModel')) return true;
    if ((settings.get('contextAwareness') as {summaryModel?: unknown} | undefined)?.summaryModel) return true;
    const policies = settings.get('projectModelPolicies') as Record<string, {preferred?: unknown}> | null | undefined;
    if (policies && Object.values(policies).some(policy => !!policy?.preferred)) return true;
    if (existsSync(daemon.data.paths.credentialsJson(id)) || existsSync(daemon.data.paths.modelsJson(id))) return true;
  }
  return false;
}
export function upkeepRoutingAtStart(daemon: Daemon, bindings: Bindings, {force = false}: {force?: boolean} = {}): Promise<void> {
  if (force) forcedUpkeep.add(daemon);
  const existing = startUpkeep.get(daemon);
  if (existing) return existing;
  let run: Promise<void> | undefined;
  run = (async () => {
    const cli = await providerCli(daemon);
    if (!force && !forcedUpkeep.has(daemon) && !needsStartupRoutingUpkeep(daemon, bindings, cli)) {
      if (startUpkeep.get(daemon) === run) startUpkeep.delete(daemon);
      return;
    }
    const models = await modelManagers(daemon, bindings);
    for (const {id} of daemon.data.accounts.getAll().accounts)
      await models(id).rewriteRoutingSelectionsToAvailableModels().catch(error => daemon.logger.warn('[Models] Routing upkeep at start failed', {accountId: id, error}));
  })().catch(error => daemon.logger.warn('[Models] Routing upkeep at start failed', {error}));
  startUpkeep.set(daemon, run);
  return run;
}

const ACCOUNT_CHANGED = 'The originating profile account changed. Start the request again.';
const OWN_PROVIDER = 'Choose your own provider in Settings > Models to use Tidy Tabs.';
const OWN_PROVIDER_NAME = 'Choose your own provider in Settings > Models to suggest a name.';
const SHUTTING_DOWN = 'Aux is shutting down.', shutdownError = () => Object.assign(new Error(SHUTTING_DOWN), {code: 'AUX_BACKGROUND_ADMISSION_CLOSED'}), NAME_TIMED_OUT = 'Filename suggestion timed out.', NAME_CANCELLED = 'File review closed.';
const PLAN_RUNNING = 'A tab organization request is already running for this profile.', PLAN_TIMED_OUT = 'Tab organization timed out.';
// Shown when the model's reply can't be used.
const NO_NAME = 'The model did not suggest a name. Try again.';
const PLAN_LIMIT = 32_768, PLAN_TOKENS = 2_048, NAME_TOKENS = 256, NAME_MS = 30_000, PLAN_MS = 60_000;
type Selection = {provider: string; modelId: string};
type Waiting = {key: string; profileId: string; controller: AbortController; cancelled?: string};

function oneShotRequests(daemon: Daemon, bindings: Bindings, models: ModelManagers) {
  const plans = new Map<string, {requestId: string; controller: AbortController}>(), names = new Map<number, {tail: Promise<unknown>; entries: Map<string, Waiting>}>();
  let closing = false;
  daemon.onStop('productivity', () => {
    closing = true;
    for (const {controller} of plans.values()) controller.abort(shutdownError());
    for (const queue of names.values()) for (const entry of queue.entries.values()) entry.controller.abort(shutdownError());
  });
  const bound = (accountId: number, profileId: string) => {
    if (daemon.data.accounts.getAll().profileAccountBindings[profileId]?.accountId !== accountId) throw Error(ACCOUNT_CHANGED);
  };
  /** The quick model for both (entry-hooks.md B6): `quickModel(modelCategories.fast ?? defaultModel)`; refused in `words`
   * only when the account can use no model at all. */
  const quick = async (accountId: number, words: string) => {
    const selection = await quickModel(daemon, bindings, accountId);
    if (!selection) throw new DaemonError('PRECONDITION_FAILED', words, {appCode: 'AUX_NO_OWN_PROVIDER'});
    return selection as Selection;
  };
  const ask = async (selection: Selection, system: string, text: string, signal: AbortSignal, maxTokens: number, accountId: number, cacheScope: string) => {
    const {oneShot} = await import('../models/one-shot.ts');
    return oneShot(models(accountId) as never, selection, {system, text, signal, maxTokens, cacheScope});
  };
  /** A limit from now, aborting the request's own controller with its words; answers the clear. */
  const limit = (controller: AbortController, ms: number, words: string) => {
    const timer = setTimeout(() => controller.abort(new Error(words)), ms);
    timer.unref?.();
    return () => clearTimeout(timer);
  };
  /** The request's abort, in its own words (a cancel, a limit, shutdown). */
  const reason = (signal: AbortSignal, fallback: string) => signal.reason instanceof Error ? signal.reason : new Error(fallback);

  return {
    /** A tab plan: one at a time per profile, 60 s. */
    plan: async (accountId: number, input: {requestId: string; profileId: string; tabs: {id: string; title: string; origin: string}[]; customPrompt?: string}) => {
      if (closing) throw shutdownError();
      bound(accountId, input.profileId);
      const key = `${accountId}:${input.profileId}`;
      if (plans.has(key)) throw Error(PLAN_RUNNING);
      const controller = new AbortController(), clear = limit(controller, PLAN_MS, PLAN_TIMED_OUT);
      plans.set(key, {requestId: input.requestId, controller});
      try {
        const selection = await quick(accountId, OWN_PROVIDER);
        const prompts = await import('../prompts/index.ts');
        const reply = await ask(selection, prompts.TAB_ORGANIZING, JSON.stringify({tabs: input.tabs, ...input.customPrompt?.trim() ? {customPrompt: input.customPrompt.trim()} : {}}),
          controller.signal, PLAN_TOKENS, accountId, `tidy-tabs:${accountId}:${input.profileId}`)
          .catch(error => { throw controller.signal.aborted ? reason(controller.signal, PLAN_TIMED_OUT) : error; });
        if (controller.signal.aborted) throw reason(controller.signal, PLAN_TIMED_OUT);
        if (['error', 'aborted', 'length'].includes(reply.stopReason) || reply.text.length > PLAN_LIMIT) throw Error(NO_PLAN);
        bound(accountId, input.profileId);
        return validateTidyPlan(reply.text, input.tabs);
      } finally {
        clear();
        if (plans.get(key)?.controller === controller) plans.delete(key);
      }
    },
    cancelPlan: (accountId: number, input: {requestId: string; profileId: string}) => {
      const plan = plans.get(`${accountId}:${input.profileId}`);
      if (plan?.requestId === input.requestId) plan.controller.abort(new Error('The request was cancelled.'));
      return {success: true};
    },
    /** A download's name: one at a time per account, each waiting for the one ahead; its 30 s starts with its turn. */
    name: async (accountId: number, input: {requestId: string; profileId: string; filename: string; mime: string; sourceHost: string; pageTitle?: string; url?: string; excerpt?: string}) => {
      if (closing) throw shutdownError();
      bound(accountId, input.profileId);
      const queue = names.get(accountId) ?? names.set(accountId, {tail: Promise.resolve(), entries: new Map()}).get(accountId)!;
      const entry: Waiting = {key: `${input.requestId}:${input.profileId}`, profileId: input.profileId, controller: new AbortController()};
      queue.entries.set(entry.key, entry);
      const turn = queue.tail.then(async () => {
        const {signal} = entry.controller;
        // Taken out while waiting (a cancel, shutdown): no model call.
        if (signal.aborted) throw reason(signal, NAME_CANCELLED);
        const clear = limit(entry.controller, NAME_MS, NAME_TIMED_OUT);
        try {
          const selection = await quick(accountId, OWN_PROVIDER_NAME);
          const prompts = await import('../prompts/index.ts'), {filename, mime, sourceHost, pageTitle, url, excerpt} = input;
          const reply = await ask(selection, prompts.DOWNLOAD_NAME, JSON.stringify({filename, mime, sourceHost, ...pageTitle ? {pageTitle} : {}, ...url ? {url} : {}, ...excerpt ? {excerpt} : {}}),
            signal, NAME_TOKENS, accountId, `download-name:${accountId}:${input.profileId}`).catch(error => { throw signal.aborted ? reason(signal, NAME_TIMED_OUT) : error; });
          if (signal.aborted) throw reason(signal, NAME_TIMED_OUT);
          const stem = reply.text.trim().split('\n')[0]!.trim();
          if (['error', 'aborted', 'length'].includes(reply.stopReason) || !stem) throw Error(NO_NAME);
          bound(accountId, input.profileId);
          return {stem};
        } finally {
          clear();
        }
      });
      queue.tail = turn.catch(() => undefined);
      try {
        return await turn;
      } finally {
        if (queue.entries.get(entry.key) === entry) queue.entries.delete(entry.key);
      }
    },
    /** `downloadNameCancel`: the same request and profile, on an account that hasn't changed. */
    cancelName: (accountId: number, input: {requestId: string; profileId: string}) => {
      // Answered as success either way (recorded); it only cancels for the profile's own account.
      if (daemon.data.accounts.getAll().profileAccountBindings[input.profileId]?.accountId === accountId)
        names.get(accountId)?.entries.get(`${input.requestId}:${input.profileId}`)?.controller.abort(new Error(NAME_CANCELLED));
      return {success: true};
    },
  };
}

/** Thrown by Command Code's catalog fetch (models.mjs maps its status to the procedure's error). */
class CommandCodeModelsError extends Error {
  override name = 'CommandCodeModelsError';
  readonly status: number;
  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

export async function create(core: Core, daemon: Daemon, bindings: Bindings): Promise<ProcedureRecord> {
  const {accountProcedure} = core, store = chats(daemon, bindings), cli = () => providerCli(daemon);
  const server = () => loadAgentServer(daemon, bindings);
  const [models, manager, {secretReferences, holdsReference}] = await Promise.all([modelManagers(daemon, bindings), import('../models/manager.ts'), import('../secret-references.ts')]);
  const references = await secretReferences(daemon);
  /** A key the person typed, as its check sends it: a 1Password reference read now, whatever was read before (5.4). A
   * reference that can't be read refuses the save in its own words, beside the field. */
  const typedKey = async (key: string) => {
    try {
      return await references.resolveValue(key, {fresh: true});
    } catch (error) {
      throw new TRPCError({code: 'BAD_REQUEST', message: (error as Error).message});
    }
  };
  const rules = await import('../models/rules.ts'), schema = bindings.schema, runtime = await cli(), oneShot = oneShotRequests(daemon, bindings, models);
  // Before the first answer, so no page is told a default that start-up upkeep is about to move.
  await upkeepRoutingAtStart(daemon, bindings, {force: true});
  const record = createModelsNamespace({accountProcedure, models: {
    models, logger: daemon.logger, providerCli: runtime, CommandCodeModelsError, isUnsupportedProviderId: rules.isUnsupportedProviderId, isSecretNotSaved,
    reservedCustomProviderIds: new Set(RESERVED_CUSTOM_PROVIDER_IDS), listCredentialItems: manager.listCredentialItems,
    customModelSchema: schema('customModelSchema'), discoveryInputSchema: schema('customProviderModelDiscoveryInputSchema'), discoverLocalProviderModels: manager.discoverLocalProviderModels,
    customProvidersConfigSchema: (schema('customProvidersConfigSchema') as z.ZodObject<{providers: z.ZodType<Record<string, unknown>>}>)
      .extend({
        allowOverwrite: z.boolean().optional(),
        replaceProviderId: z.string().min(1).optional(),
        clearApiKey: z.boolean().optional(),
      })
      .superRefine(({providers, replaceProviderId}, context) => {
        // Saved under such an id it would never be listed: models.json keeps a built-in provider's adjustments there (5.2).
        for (const id of Object.keys(providers)) if (manager.isReservedProviderId(id) || runtime.owns(id) || RESERVED_CUSTOM_PROVIDER_IDS.includes(id))
          context.addIssue({code: 'custom', path: ['providers', id], message: `“${id}” is a built-in provider. Use another id.`});
        if (replaceProviderId && !Object.hasOwn(providers, replaceProviderId) && Object.keys(providers).length !== 1)
          context.addIssue({code: 'custom', path: ['providers'], message: 'Renaming a custom provider requires exactly one provider in the configuration.'});
      }), customProviderConfigSchema: schema('customProviderConfigSchema'),
    uiManagedCustomProviderIdSchema: schema('uiManagedCustomProviderIdSchema'),
    aiGatewayProviderIdSchema: (schema('aiGatewayProviderIdSchema') as z.ZodString).refine(rules.isAiGatewayProvider, 'Provider is not an AI Gateway provider.'),
    setCredentialInputSchema: schema('setCredentialInputSchema'),
    keyToCheck: async (credential: {type: string; key?: string}) => credential.type === 'api_key' && credential.key && holdsReference(credential.key) ? {...credential, key: await typedKey(credential.key)} : credential,
    forgetSecret: (value: string) => references.forget(value),
    preserveExistingCustomProviderSecrets: manager.preserveExistingCustomProviderSecrets, redactCustomProviderConfigForUi: manager.redactCustomProviderConfigForUi,
    renameCustomProviderReferences: async (accountModels: {accountId: number; renameCustomProviderReferences(oldId: string, newId: string): Promise<void>}, oldId: string, newId: string) => {
      await accountModels.renameCustomProviderReferences(oldId, newId);
      const db = bindings.stateDb(accountModels.accountId);
      daemon.boundary.sync(() => {
        const sessionRows = db.select({id: SessionTable.id, model: SessionTable.model}).from(SessionTable)
          .where(sql`json_extract(${SessionTable.model}, '$.provider') = ${oldId}`).all();
        for (const row of sessionRows) {
          if (row.model && typeof row.model === 'object' && (row.model as {provider?: string}).provider === oldId) {
            db.update(SessionTable).set({model: {...(row.model as Record<string, unknown>), provider: newId} as typeof row.model}).where(eq(SessionTable.id, row.id)).run();
          }
        }
        const routineRows = db.select({id: RoutineTable.id, sessionConfig: RoutineTable.sessionConfig}).from(RoutineTable)
          .where(sql`json_extract(${RoutineTable.sessionConfig}, '$.model.provider') = ${oldId}`).all();
        for (const row of routineRows) {
          const config = row.sessionConfig as {model?: {provider?: string; [key: string]: unknown}; [key: string]: unknown} | null;
          if (config?.model?.provider === oldId) {
            db.update(RoutineTable).set({sessionConfig: {...config, model: {...config.model, provider: newId}} as typeof row.sessionConfig}).where(eq(RoutineTable.id, row.id)).run();
          }
        }
      });
    },
    oauthFlowManager: () => manager.oauthFlows, captureOAuthFailure: () => {},
    repairRoutingSelectionsAfterOAuth: async (accountId: number) => models(accountId).rewriteRoutingSelectionsToAvailableModels(),
    runProductivityRequest: oneShot.plan, cancelProductivityRequest: oneShot.cancelPlan, runDownloadNameRequest: oneShot.name, cancelDownloadNameRequest: oneShot.cancelName,
  }}) as ProcedureRecord;
  const sessionId = z.string().min(1).max(128);
  return {...record,
    checkLocalProviderModels: accountProcedure.input(z.object({preset: z.enum(['ollama', 'lm-studio']), baseUrl: z.url(), providerId: z.string().min(1).max(128).optional(), apiKey: z.string().min(1).max(8192).optional()}))
      .mutation(async ({ctx, input}) => {
        const registry = models(ctx.accountId);
        const saved = input.providerId ? registry.getModelsJsonProvider(input.providerId) : undefined;
        const sameEndpoint = saved?.baseUrl && new URL(saved.baseUrl).href === new URL(input.baseUrl).href;
        const sameDriver = (saved?.driver ?? input.providerId) === input.preset;
        const apiKey = input.apiKey ? await typedKey(input.apiKey) : input.providerId && sameDriver && sameEndpoint ? await registry.getApiKeyForProvider(input.providerId) : undefined;
        return manager.discoverLocalProviderModels({...input, apiKey});
      }),
    providerCliStatus: accountProcedure.query(async () => (await cli()).status()),
    usageReport: accountProcedure.input(z.object({days: z.union([z.literal(7), z.literal(30), z.literal(90), z.literal(92)]), projectId: z.string().min(1).max(128).nullable().optional()}))
      .query(async ({ctx, input}) => {
        const [{modelUsageReport}, {ARCHIVE_RETENTION_DAYS, createUsageArchive, hasUsageArchive}, {createUsageConfigStore, withPriceOverrides}] = await Promise.all([
          import('../data/model-usage.ts'),
          import('../data/usage-archive.ts'),
          import('../models/usage-config.ts'),
        ]);
        const now = Date.now();
        const accountRoot = daemon.data.paths.accountRoot(ctx.accountId);
        const config = createUsageConfigStore(daemon.data.paths.accountRoot).get(ctx.accountId);
        const basePricing = await usagePricing(daemon);
        const pricing = config.priceOverrides.length ? withPriceOverrides(basePricing, config.priceOverrides) : basePricing;
        let archived: ReturnType<ReturnType<typeof createUsageArchive>['aggregate']> | undefined;
        if (hasUsageArchive(accountRoot)) {
          const archive = createUsageArchive({accountRoot});
          try {
            archived = archive.aggregate(input.days, now);
          } catch {
            // Never fail usageReport if the local CLI archive is temporarily locked.
          } finally {
            archive.close();
          }
        }
        return modelUsageReport(bindings.stateDb(ctx.accountId), {
          ...input,
          now,
          statuses: cliStatus.recent(),
          pricing,
          ...(archived ? {
            archivedGroups: archived.groups,
            archiveRetentionDays: ARCHIVE_RETENTION_DAYS,
            archivedEventsCount: archived.archivedEventsCount,
            sourcesBreakdown: archived.sourcesBreakdown,
          } : {archiveRetentionDays: ARCHIVE_RETENTION_DAYS}),
        } as Parameters<typeof modelUsageReport>[1]);
      }),
    quotaSummary: accountProcedure.input(z.object({refresh: z.boolean().optional()}))
      .query(async ({ctx, input}) => {
        const [{USAGE_PROVIDERS, subscriptionUsage}, {readAgyUsage}, {createUsageConfigStore}, {fetchCustomQuotaSource}] = await Promise.all([
          import('../models/subscription-usage.ts'),
          import('../models/agy-usage.ts'),
          import('../models/usage-config.ts'),
          import('../models/custom-quota.ts'),
        ]);
        const config = createUsageConfigStore(daemon.data.paths.accountRoot).get(ctx.accountId);
        const registry = models(ctx.accountId);
        const providerIds = Object.keys(USAGE_PROVIDERS) as (keyof typeof USAGE_PROVIDERS)[];
        const [subscriptions, agy, customSources] = await Promise.all([
          Promise.all(providerIds.map(async providerId => {
            const cred = registry.credentials.get(providerId) as Parameters<typeof subscriptionUsage>[1];
            try {
              const data = await subscriptionUsage(providerId, cred);
              if (!data) return null;
              return {providerId, label: USAGE_PROVIDERS[providerId].label, ...data};
            } catch (error) {
              return {providerId, label: USAGE_PROVIDERS[providerId].label, windows: [], error: error instanceof Error ? error.message : String(error)};
            }
          })).then(list => list.filter((item): item is NonNullable<typeof item> => item !== null)),
          readAgyUsage({forceRefresh: input?.refresh === true, ...(daemon.launcher ? {launcher: daemon.launcher} : {})}),
          Promise.all(config.customQuotaSources.filter(src => src.enabled).map(src => fetchCustomQuotaSource(src))),
        ]);
        return {observedAt: new Date().toISOString(), subscriptions, agy, customSources};
      }),
    redeemQuotaCredit: accountProcedure.input(z.object({providerId: z.string().min(1).max(64)}))
      .mutation(async ({ctx, input}) => {
        daemon.boundary.assertOwner();
        const {redeemSubscriptionCredit} = await import('../models/subscription-usage.ts');
        const cred = models(ctx.accountId).credentials.get(input.providerId) as Parameters<typeof redeemSubscriptionCredit>[1];
        return redeemSubscriptionCredit(input.providerId, cred);
      }),
    getUsageConfig: accountProcedure.query(async ({ctx}) => {
      const {createUsageConfigStore} = await import('../models/usage-config.ts');
      return createUsageConfigStore(daemon.data.paths.accountRoot).get(ctx.accountId);
    }),
    setUsageConfig: accountProcedure.input(z.object({
      customQuotaSources: z.array(z.object({
        id: z.string().min(1).max(64),
        name: z.string().min(1).max(120),
        url: z.string().min(1).max(2048),
        method: z.enum(['GET', 'POST']).optional(),
        headers: z.record(z.string(), z.string()).optional(),
        authHeaderName: z.string().max(128).optional(),
        authToken: z.string().max(4096).optional(),
        usedPercentPath: z.string().max(256).optional(),
        remainingPercentPath: z.string().max(256).optional(),
        resetsAtPath: z.string().max(256).optional(),
        labelPath: z.string().max(256).optional(),
        unit: z.enum(['percent', 'fraction']).optional(),
        enabled: z.boolean(),
      })).max(24).optional(),
      priceOverrides: z.array(z.object({
        provider: z.string().min(1).max(128),
        modelId: z.string().min(1).max(256),
        input: z.number().min(0),
        output: z.number().min(0),
        cacheRead: z.number().min(0).optional(),
        cacheWrite: z.number().min(0).optional(),
      })).max(128).optional(),
      modelAliases: z.array(z.object({
        alias: z.string().min(1).max(64),
        provider: z.string().min(1).max(128),
        modelId: z.string().min(1).max(256),
        label: z.string().max(128).optional(),
      })).max(128).optional(),
    })).mutation(async ({ctx, input}) => {
      daemon.boundary.assertOwner();
      const {createUsageConfigStore} = await import('../models/usage-config.ts');
      const usageConfigStore = createUsageConfigStore(daemon.data.paths.accountRoot);
      const existing = usageConfigStore.get(ctx.accountId);
      return daemon.boundary.sync(() => usageConfigStore.set(ctx.accountId, {
        customQuotaSources: (input.customQuotaSources ?? existing.customQuotaSources) as never,
        priceOverrides: (input.priceOverrides ?? existing.priceOverrides) as never,
        modelAliases: (input.modelAliases ?? existing.modelAliases) as never,
      }));
    }),
    testCustomQuotaSource: accountProcedure.input(z.object({
      id: z.string().min(1).max(64).optional(),
      name: z.string().min(1).max(120),
      url: z.string().min(1).max(2048),
      method: z.enum(['GET', 'POST']).optional(),
      headers: z.record(z.string(), z.string()).optional(),
      authHeaderName: z.string().max(128).optional(),
      authToken: z.string().max(4096).optional(),
      usedPercentPath: z.string().max(256).optional(),
      remainingPercentPath: z.string().max(256).optional(),
      resetsAtPath: z.string().max(256).optional(),
      labelPath: z.string().max(256).optional(),
      unit: z.enum(['percent', 'fraction']).optional(),
      enabled: z.boolean().optional(),
    })).mutation(async ({input}) => {
      const {fetchCustomQuotaSource} = await import('../models/custom-quota.ts');
      return fetchCustomQuotaSource({
        id: input.id ?? 'test',
        name: input.name,
        url: input.url,
        enabled: true,
        ...(input.method ? {method: input.method} : {}),
        ...(input.headers ? {headers: input.headers} : {}),
        ...(input.authHeaderName ? {authHeaderName: input.authHeaderName} : {}),
        ...(input.authToken ? {authToken: input.authToken} : {}),
        ...(input.usedPercentPath ? {usedPercentPath: input.usedPercentPath} : {}),
        ...(input.remainingPercentPath ? {remainingPercentPath: input.remainingPercentPath} : {}),
        ...(input.resetsAtPath ? {resetsAtPath: input.resetsAtPath} : {}),
        ...(input.labelPath ? {labelPath: input.labelPath} : {}),
        ...(input.unit ? {unit: input.unit} : {}),
      });
    }),
    syncUsageArchive: accountProcedure.mutation(async ({ctx}) => {
      daemon.boundary.assertOwner();
      const {createUsageArchive} = await import('../data/usage-archive.ts');
      const archive = createUsageArchive({accountRoot: daemon.data.paths.accountRoot(ctx.accountId)});
      try {
        return daemon.boundary.sync(() => archive.sync());
      } finally {
        archive.close();
      }
    }),
    // A CLI turned on or found again may be the account's first usable provider: routing upkeep follows, as after a key.
    providerCliTurnOn: accountProcedure.input(z.object({providerId: z.string().min(1).max(64)})).mutation(async ({ctx, input}) => {
      const result = (await cli()).setTurnedOff(input.providerId, false);
      await models(ctx.accountId).rewriteRoutingSelectionsToAvailableModels();
      return result;
    }),
    // Off in Aux, as Settings' Disconnect does, without forgetting anything: the CLI keeps its own sign-in, and a key saved
    // for it stays (setup's Connect a model turns off the agents not ticked; removeCredential would also drop a saved key).
    providerCliTurnOff: accountProcedure.input(z.object({providerId: z.string().min(1).max(64)})).mutation(async ({ctx, input}) => {
      const result = (await cli()).setTurnedOff(input.providerId, true);
      await models(ctx.accountId).rewriteRoutingSelectionsToAvailableModels();
      return result;
    }),
    providerCliRefresh: accountProcedure.mutation(async ({ctx}) => {
      const status = await (await cli()).status({refresh: true});
      await models(ctx.accountId).rewriteRoutingSelectionsToAvailableModels();
      return status;
    }),
    providerCliOpenTerminal: accountProcedure.mutation(async () => (await cli()).openTerminal()),
    providerCliCheck: accountProcedure.input(z.object({providerId: z.string().min(1).max(128)})).mutation(async ({ctx, input}) => {
      const provider = await cli();
      if (!provider.owns(input.providerId)) throw new TRPCError({code: 'NOT_FOUND', message: 'Unknown CLI provider.'});
      const {row, changed} = await provider.check(input.providerId);
      if (changed) await models(ctx.accountId).rewriteRoutingSelectionsToAvailableModels();
      return {checkedAt: Date.now(), row};
    }),
    providerCliAgents: accountProcedure.query(async () => (await cli()).localAgents()),
    providerCliFoundAgents: accountProcedure.query(async () => (await cli()).foundLocalAgents()),
    providerCliClaudeLogins: accountProcedure.input(z.object({refresh: z.boolean().optional()})).query(async ({input}) => (await cli()).claudeLogins({refresh: input.refresh === true})),
    providerCliAddClaudeLogin: accountProcedure.mutation(async () => (await cli()).addClaudeLogin()),
    providerCliRemoveClaudeLogin: accountProcedure.input(z.object({id: z.string().min(1).max(64)})).mutation(async ({input}) => (await cli()).removeClaudeLogin(input.id)),
    providerCliCodexLogins: accountProcedure.input(z.object({refresh: z.boolean().optional()})).query(async ({input}) => (await cli()).codexLogins({refresh: input.refresh === true})),
    providerCliAddCodexLogin: accountProcedure.input(z.object({name: z.string().min(1).max(64), home: z.string().min(1).max(4096).optional(), mode: z.enum(['authOverlay', 'isolated']).optional()}))
      .mutation(async ({input}) => (await cli()).addCodexLogin(input.name, input.home, input.mode ? {mode: input.mode} : undefined)),
    providerCliSetCodexLoginMode: accountProcedure.input(z.object({id: z.string().min(1).max(64), mode: z.enum(['authOverlay', 'isolated'])}))
      .mutation(async ({input}) => (await cli()).setCodexLoginMode(input.id, input.mode)),
    providerCliRemoveCodexLogin: accountProcedure.input(z.object({id: z.string().min(1).max(64)})).mutation(async ({ctx, input}) => {
      const result = (await cli()).removeCodexLogin(input.id);
      await models(ctx.accountId).rewriteRoutingSelectionsToAvailableModels();
      return result;
    }),
    providerCliRegistry: accountProcedure.input(z.object({refresh: z.boolean().optional()})).query(async ({input}) => (await cli()).registryAgents({refresh: input.refresh === true})),
    providerCliNativeSessions: accountProcedure.input(z.object({providerId: z.string().min(1).max(128), modelId: z.string().min(1).max(512), cwd: z.string().min(1).max(4096), cursor: z.string().max(2048).optional()}))
      .query(async ({input}) => (await cli()).nativeSessions(input)),
    providerCliCheckAgent: accountProcedure.input(z.object({command: z.string().max(2048)})).mutation(async ({input}) => (await cli()).checkLocalAgent(input.command)),
    providerCliAddAgent: accountProcedure.input(z.object({
      name: z.string().max(64),
      command: z.string().max(2048),
      env: z.record(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,127}$/), z.string().max(4096)).optional(),
      model: z.string().min(1).max(256).optional(),
      fullAccessArgs: z.array(z.string().max(1024)).max(64).optional(),
      noToolsArgs: z.array(z.string().max(1024)).max(64).optional(),
      auth: z.string().min(1).max(128).optional(),
      updateCommand: z.string().min(1).max(512).optional(),
    })).mutation(async ({input}) => (await cli()).addLocalAgent({
      name: input.name,
      command: input.command,
      ...(input.env ? {env: input.env} : {}),
      ...(input.model ? {model: input.model} : {}),
      ...(input.fullAccessArgs ? {fullAccessArgs: input.fullAccessArgs} : {}),
      ...(input.noToolsArgs ? {noToolsArgs: input.noToolsArgs} : {}),
      ...(input.auth ? {auth: input.auth} : {}),
      ...(input.updateCommand ? {updateCommand: input.updateCommand} : {}),
    })),
    providerCliUpdateAgent: accountProcedure.input(z.object({
      id: z.string().min(1).max(64),
      name: z.string().max(64).optional(),
      command: z.string().max(2048).optional(),
      env: z.record(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,127}$/), z.string().max(4096)).nullable().optional(),
      model: z.string().min(1).max(256).nullable().optional(),
      fullAccessArgs: z.array(z.string().max(1024)).max(64).nullable().optional(),
      noToolsArgs: z.array(z.string().max(1024)).max(64).nullable().optional(),
      auth: z.string().min(1).max(128).nullable().optional(),
      updateCommand: z.string().min(1).max(512).nullable().optional(),
    })).mutation(async ({input}) => (await cli()).updateLocalAgent({
      id: input.id,
      ...(input.name !== undefined ? {name: input.name} : {}),
      ...(input.command !== undefined ? {command: input.command} : {}),
      ...(input.env !== undefined ? {env: input.env} : {}),
      ...(input.model !== undefined ? {model: input.model} : {}),
      ...(input.fullAccessArgs !== undefined ? {fullAccessArgs: input.fullAccessArgs} : {}),
      ...(input.noToolsArgs !== undefined ? {noToolsArgs: input.noToolsArgs} : {}),
      ...(input.auth !== undefined ? {auth: input.auth} : {}),
      ...(input.updateCommand !== undefined ? {updateCommand: input.updateCommand} : {}),
    })),
    providerCliPoolStatus: accountProcedure.query(async () => (await cli()).poolStatus()),
    providerCliRecycleWarm: accountProcedure.input(z.object({
      provider: z.string().min(1).max(128).optional(),
      pid: z.number().int().positive().optional(),
      all: z.boolean().optional(),
    })).mutation(async ({input}) => (await cli()).recycleWarm({
      ...(input.provider !== undefined ? {provider: input.provider} : {}),
      ...(input.pid !== undefined ? {pid: input.pid} : {}),
      ...(input.all !== undefined ? {all: input.all} : {}),
    })),
    providerCliRemoveAgent: accountProcedure.input(z.object({id: z.string().min(1).max(64)})).mutation(async ({ctx, input}) => {
      const result = await (await cli()).removeLocalAgent(input.id);
      await models(ctx.accountId).rewriteRoutingSelectionsToAvailableModels();
      return result;
    }),
    providerCliPlan: accountProcedure.input(z.object({sessionId})).query(async ({ctx, input}) => (await server()).plan(ctx.accountId, input.sessionId)),
    providerCliSetPlan: accountProcedure.input(z.object({sessionId, on: z.boolean(), build: z.object({
      id: z.uuid(), replyAt: z.number().int().nonnegative(), prompt: z.string().min(1).max(512),
    }).optional()})).mutation(async ({ctx, input}) => {
      if (!store.get(ctx.accountId, input.sessionId)) throw new TRPCError({code: 'NOT_FOUND', message: 'Session not found'});
      const agent = await server();
      if (!input.build) return agent.setPlan(ctx.accountId, input.sessionId, input.on);
      if (input.on) throw new TRPCError({code: 'BAD_REQUEST', message: 'A build approval exits Plan Mode.'});
      return agent.buildPlan(ctx.accountId, input.sessionId, input.build);
    }),
    providerCliSetThreadOption: accountProcedure.input(z.object({sessionId, generation: z.uuid(), optionId: z.string().min(1).max(256), value: z.string().max(4096)}))
      .mutation(async ({ctx, input}) => {
        const chat = store.get(ctx.accountId, input.sessionId) as {model?: {provider?: string; modelId?: string}} | undefined;
        if (!chat) throw new TRPCError({code: 'NOT_FOUND', message: 'Session not found'});
        if (!chat.model?.provider || !chat.model.modelId) throw new TRPCError({code: 'CONFLICT', message: 'This chat has no provider model.'});
        try { return await (await cli()).setThreadOption({...input, provider: chat.model.provider, modelId: chat.model.modelId}); }
        catch (error) { throw new TRPCError({code: 'CONFLICT', message: error instanceof Error ? error.message : 'The provider did not accept this choice.'}); }
      }),
    providerCliGrants: accountProcedure.query(async ({ctx}) => (await cli()).grants().flatMap(grant => {
      const session = store.get(ctx.accountId, grant.sessionId);
      return session ? [{...grant, title: (session.title as string | undefined) ?? null}] : [];
    })),
    providerCliRevokeGrant: accountProcedure.input(z.object({sessionId, id: z.string().regex(/^[0-9a-f]{16}$/).optional()}))
      .mutation(async ({ctx, input}) => store.get(ctx.accountId, input.sessionId) ? (await cli()).revokeGrant(input.sessionId, input.id) : {revoked: 0}),
    refreshProvider: accountProcedure.input(z.object({providerId: z.string().min(1).max(128)})).mutation(async ({ctx, input}) => {
      const provider = await cli();
      if (provider.owns(input.providerId)) {
        const {rows} = await provider.status({refresh: true, providerId: input.providerId});
        await models(ctx.accountId).rewriteRoutingSelectionsToAvailableModels();
        return {checkedAt: Date.now(), row: rows?.[input.providerId]};
      }
      await models(ctx.accountId).refreshProvider(input.providerId);
      return {checkedAt: Date.now()};
    }),
  } as unknown as ProcedureRecord;
}

/** Ids a custom provider may not take (bindings.json, `reservedCustomProviderIds`): the built-in and product ones. */
const RESERVED_CUSTOM_PROVIDER_IDS = ['aux', 'chatgpt', 'claude-code', 'anthropic', 'openai', 'openai-codex', 'meta', 'meta-muse', 'xai-grok-oauth', 'kimi-code', 'openrouter', 'opencode',
  'opencode-go', 'vercel-ai-gateway', 'cloudflare-ai-gateway', 'deepseek', 'commandcode', 'minimax', 'moonshotai', 'kimi-coding', 'zai', 'google', 'github-copilot', 'xai', 'xiaomi',
  'xiaomi-token-plan-cn', 'xiaomi-token-plan-ams', 'xiaomi-token-plan-sgp', 'custom-json'];
