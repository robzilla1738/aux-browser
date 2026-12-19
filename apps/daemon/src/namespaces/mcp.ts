import {createHash} from 'node:crypto';
import os from 'node:os';
import {pathToFileURL} from 'node:url';
import {isDeepStrictEqual} from 'node:util';
import {TRPCError} from '@trpc/server';
import {z} from 'zod';
import {createMcpConnections, createMcpManager, createMcpNamespace, createProjectStore} from '../aux-modules.ts';
import type {Bindings} from '../bindings.ts';
import type {Daemon} from '../daemon.ts';
import {isSealed} from '../data/state-seal.ts';
import {NOT_SAVED_REASON} from '../errors.ts';
import {isProductLauncher} from '../launcher.ts';
import {mcpServerNameSchema} from '../schemas/bound.ts';
import type {Core} from '../trpc/core.ts';
import type {ProcedureRecord} from '../trpc/placeholders.ts';

export const NEEDS_BINDINGS = true;

import {daemonSecureStore} from '../secure-store.ts';
export {STAND_IN_SECRETS_FILE} from '../secure-store.ts';

type Connections = {finishMcpOAuthFlow(state: string, code: string | undefined, error: string | undefined): Promise<'connected' | 'cancelled' | 'failed'>};
let connections: Connections | undefined;

/** The OAuth redirect came back to `/mcp/oauth/callback`: `state` names the flow. A flow exists only once the namespace has run a connect. */
export function finishMcpOAuthFlow(state: string, code: string | undefined, error: string | undefined): Promise<'connected' | 'cancelled' | 'failed'> {
  if (!connections) return Promise.reject(new Error('The authorization session is invalid or expired.'));
  return connections.finishMcpOAuthFlow(state, code, error);
}

const secretsByDaemon = new WeakMap<Daemon, Promise<import('../mcp/oauth.ts').McpSecretStore>>();
export function mcpSecrets(daemon: Daemon): Promise<import('../mcp/oauth.ts').McpSecretStore> {
  let secrets = secretsByDaemon.get(daemon);
  if (!secrets) {
    secrets = Promise.all([import('../mcp/oauth.ts'), import('../secret-references.ts')]).then(([oauth, {forgetSecretReference}]) =>
      oauth.createMcpSecrets(daemonSecureStore(daemon), accountId => void daemon.data.accounts.requireAccount(accountId), value => void forgetSecretReference(daemon, value)));
    secretsByDaemon.set(daemon, secrets);
  }
  return secrets;
}

export const clearAccountMcpCredentials = async (daemon: Daemon, accountId: number): Promise<void> => (await mcpSecrets(daemon)).clearAccount(accountId);

/** Ends the account managers' servers and the pool's at quit, side by side. A manager's shutdown hands its pooled
 * connections back as it starts (the pool closes one when its last holder lets go), so the pool's shutdown, started after
 * them, closes only what something else still holds: each server is closed once, and a slow one costs its wait once. */
export const closeMcpServers = (managers: {shutdown(): Promise<void>}[], pool: {shutdown(): Promise<void>}): Promise<unknown> =>
  Promise.all([...managers.map(manager => manager.shutdown()), pool.shutdown()]);

const runtimes = new WeakMap<Daemon, ReturnType<typeof prepareRuntime>>();
export function mcpRuntime(daemon: Daemon, bindings: Bindings) {
  let runtime = runtimes.get(daemon);
  if (!runtime) runtimes.set(daemon, runtime = prepareRuntime(daemon, bindings));
  return runtime;
}

async function prepareRuntime(daemon: Daemon, bindings: Bindings) {
  const [
    mcp, oauth, {Client}, {auth, UnauthorizedError}, {StdioClientTransport}, {SSEClientTransport}, {StreamableHTTPClientTransport},
    {McpError, ErrorCode, CallToolResultSchema, ListRootsRequestSchema, ElicitRequestSchema, CreateMessageRequestSchema, ToolListChangedNotificationSchema},
  ] = await Promise.all([
    import('../mcp/mcp.ts'),
    import('../mcp/oauth.ts'),
    import('@modelcontextprotocol/sdk/client/index.js'),
    import('@modelcontextprotocol/sdk/client/auth.js'),
    import('@modelcontextprotocol/sdk/client/stdio.js'),
    import('@modelcontextprotocol/sdk/client/sse.js'),
    import('@modelcontextprotocol/sdk/client/streamableHttp.js'),
    import('@modelcontextprotocol/sdk/types.js'),
  ]);
  const {settings} = bindings;
  const secrets = await mcpSecrets(daemon);
  const projects = createProjectStore(bindings);
  const serverOf = (accountId: number, name: string) => (settings(accountId).get('mcp') as {servers: Record<string, import('../mcp/mcp.ts').McpServer>}).servers[name];
  const references = await (await import('../secret-references.ts')).secretReferences(daemon);
  // A client secret may be a 1Password reference too, read as the sign-in or a token refresh asks for it.
  const McpOAuthProvider = oauth.mcpOAuthProviderClass(secrets, () => `http://127.0.0.1:${daemon.port}/mcp/oauth/callback`, value => references.resolveValue(value));
  // A chat's tools reach a remote server with `auth: auto` through the same provider and fetch.
  mcp.configureMcpHost({
    ...daemon.launcher && !isProductLauncher(daemon.launcher) ? mcp.launcherHost(daemon.launcher) : mcp.processHost((await import('../aux-modules.ts')).mcpProcess),
    authProvider: (accountId, serverName, server) => new McpOAuthProvider({accountId: accountId ?? 0, serverName, settings: server}),
    fetch: oauth.secureMcpFetch,
    // An env or header value may be a 1Password reference, batched through `op inject --cache=false` (1 Touch ID prompt).
    resolveSecret: value => references.resolveValue(value),
    resolveSecrets: values => references.resolveValues(values),
  });
  const {originOf, appClientOptions, inventoryTool} = await import('../mcp/apps.ts');
  const pathMod = await import('node:path');
  const schemaCache = mcp.createMcpSchemaCache(pathMod.default.join(daemon.config.controlHome, 'cache', 'mcp-schemas.db'));
  const backoff = mcp.createMcpBackoff();
  const pool = mcp.createMcpConnectionPool();
  type ToolContext = import('../mcp/mcp.ts').McpToolContext;
  type Server = import('../mcp/mcp.ts').McpServer;
  type Inventory = {appProtocol?: number; catalogVersion?: number; refreshedAt?: string; tools: import('@modelcontextprotocol/sdk/types.js').Tool[]};

  const notifyProviderCliToolsChanged = (sessionId?: string) => {
    void import('./models.ts')
      .then(modelsNs => modelsNs.providerCli(daemon))
      .then(cli => (cli as {notifyToolsChanged?(id?: string): void}).notifyToolsChanged?.(sessionId))
      .catch(() => {});
  };

  /** Active non-archived Project workspace roots for MCP `roots/list`. */
  const getRoots = (accountId: number | undefined) => {
    if (accountId === undefined) return [];
    const listed = projects.list(accountId) as Array<{id: string; name?: string; workspacePath?: string | null; additionalFolders?: string[] | null; archivedAt?: unknown}>;
    const seen = new Set<string>();
    const roots: Array<{uri: string; name?: string}> = [];
    const addRoot = (folder: string | null | undefined, name?: string) => {
      if (!folder || !pathMod.default.isAbsolute(folder)) return;
      const uri = pathToFileURL(folder).href;
      if (seen.has(uri)) return;
      seen.add(uri);
      roots.push(name ? {uri, name} : {uri});
    };
    for (const project of listed) {
      if (project.archivedAt) continue;
      addRoot(project.workspacePath, project.name || undefined);
      for (const extra of project.additionalFolders ?? []) addRoot(extra);
    }
    return roots;
  };

  /** Execute an MCP `sampling/createMessage` request via Aux's configured quick model. */
  const sampleMessage = async (
    accountId: number,
    params: import('@modelcontextprotocol/sdk/types.js').CreateMessageRequest['params'],
    signal?: AbortSignal,
  ): Promise<import('@modelcontextprotocol/sdk/types.js').CreateMessageResult> => {
    const [{quickModel, modelManagers}, {oneShot}] = await Promise.all([
      import('./models.ts'),
      import('../models/one-shot.ts'),
    ]);
    const selection = await quickModel(daemon, bindings, accountId);
    if (!selection) throw new McpError(ErrorCode.InternalError, 'No model is configured in Aux for MCP sampling.');
    const formatContent = (content: unknown): string => {
      if (Array.isArray(content)) return content.map(formatContent).filter(Boolean).join('\n');
      if (!content || typeof content !== 'object') return typeof content === 'string' ? content : '';
      const part = content as {type?: string; text?: string; mimeType?: string; resource?: {uri?: string; text?: string}};
      if (part.type === 'text') return part.text ?? '';
      if (part.type === 'resource') return part.resource?.text ?? `[Resource: ${part.resource?.uri ?? 'unknown'}]`;
      if (part.type === 'image') return `[Image: ${part.mimeType ?? 'image/*'}]`;
      if (part.type === 'audio') return `[Audio: ${part.mimeType ?? 'audio/*'}]`;
      return JSON.stringify(part);
    };
    const msgs = Array.isArray(params.messages) ? params.messages : [];
    const promptText = msgs.length === 1
      ? formatContent(msgs[0]?.content)
      : msgs.map(m => `${m.role === 'assistant' ? 'Assistant' : 'User'}: ${formatContent(m.content)}`).filter(Boolean).join('\n\n');
    const managers = await modelManagers(daemon, bindings);
    const maxTokens = Number.isFinite(params.maxTokens) ? Math.min(Math.max(1, Math.trunc(params.maxTokens)), 16_384) : 1024;
    const reply = await oneShot(managers(accountId) as never, selection as {provider: string; modelId: string}, {
      system: params.systemPrompt || 'Complete the MCP server sampling request accurately and concisely.',
      text: promptText,
      maxTokens,
      signal,
      cacheScope: `mcp-sampling:${accountId}`,
    });
    if (reply.stopReason === 'error') throw new McpError(ErrorCode.InternalError, reply.errorMessage || 'MCP sampling model request failed.');
    return {
      role: 'assistant',
      content: {type: 'text', text: reply.text},
      model: `${selection.provider}/${selection.modelId}`,
      stopReason: reply.stopReason === 'length' ? 'maxTokens' : 'endTurn',
    };
  };

  /** Handle server-pushed `notifications/tools/list_changed`: update saved inventory + schema cache + notify CLIs. */
  const onToolsChanged = async ({accountId, serverName, server, tools, instructions}: {
    accountId?: number;
    serverName: string;
    server: Server;
    tools: import('@modelcontextprotocol/sdk/types.js').Tool[];
    instructions?: string;
  }) => {
    if (accountId === undefined) return;
    await settings(accountId).setAsync('mcp', (saved: unknown) => {
      const current = saved as {servers: Record<string, Server>; inventories: Record<string, Inventory>};
      if (isDeepStrictEqual(current.servers[serverName], server)) {
        current.inventories[serverName] = {
          tools: tools.map(inventoryTool),
          refreshedAt: new Date().toISOString(),
          appProtocol: 1,
          catalogVersion: 1,
        };
      }
      return current;
    }).catch(() => undefined);
    if (instructions) {
      schemaCache.set({configHash: mcp.mcpConfigHash(serverName, server, accountId), serverName, tools, instructions});
    }
    notifyProviderCliToolsChanged();
  };

  const shared = {
    ...mcp, originOf, appClientOptions, inventoryTool,
    Client, StdioClientTransport, SSEClientTransport, StreamableHTTPClientTransport,
    McpError, ErrorCode, CallToolResultSchema, ListRootsRequestSchema, ElicitRequestSchema,
    CreateMessageRequestSchema, ToolListChangedNotificationSchema, UnauthorizedError,
    DAEMON_VERSION: daemon.config.version, schemaCache, backoff, pool,
    getRoots, onToolsChanged,
    onSample: (accountId: number | undefined, _serverName: string, params: import('@modelcontextprotocol/sdk/types.js').CreateMessageRequest['params']) =>
      sampleMessage(accountId ?? 0, params),
  };
  const McpManager = createMcpManager({mcpManager: shared});
  const made = createMcpConnections({mcpConnections: {
    ...shared, settings, isEqual: isDeepStrictEqual, McpManager, McpOAuthProvider, auth,
    secureMcpFetch: oauth.secureMcpFetch, secureOAuthFetch: oauth.secureOAuthFetch,
    clearMcpCodeVerifier: async (accountId: number, server: string) => secrets.clearCodeVerifier(accountId, server),
    clearMcpOAuthCredential: async (accountId: number, server: string) => secrets.clear(accountId, server),
  }});
  connections = made;
  const managers = new Map<number, {manager: InstanceType<typeof McpManager>; serversRef: Record<string, Server> | undefined}>();
  const emittedOrder = new Map<number, string[]>();
  const configured = (accountId: number) => settings(accountId).get('mcp') as {servers: Record<string, Server>; inventories: Record<string, Inventory>};
  /** The account's one manager, on its servers as Settings has them now: skips cloning and deep-comparing when
   * `settings(accountId).get('mcp').servers` is the same reference (updated immediately on `settings:changed` or reload). */
  const forAccount = (accountId: number) => {
    const currentServers = configured(accountId).servers, entry = managers.get(accountId);
    if (entry) {
      if (entry.serversRef !== currentServers) {
        entry.serversRef = currentServers;
        entry.manager.update(structuredClone(currentServers));
      }
      return entry.manager;
    }
    const made = new McpManager({servers: structuredClone(currentServers)}, {accountId});
    managers.set(accountId, {manager: made, serversRef: currentServers});
    return made;
  };
  // A change of servers in Settings reaches the account's manager at once, so the processes of servers that went or changed
  // (the last one too) end then, not at the next call; the others keep running. Warm CLIs also learn tools changed.
  daemon.bus.on('settings:changed', ({data}: {data?: {accountId?: number; key?: string}}) => {
    if (data?.key === 'mcp' && data.accountId !== undefined) {
      const entry = managers.get(data.accountId);
      if (entry) {
        entry.serversRef = undefined;
        forAccount(data.accountId);
      }
      notifyProviderCliToolsChanged();
    }
  });
  // Notify connected MCP servers when Project roots change.
  daemon.bus.on('project:updated', ({data}: {data?: {accountId?: number}}) => {
    if (data?.accountId !== undefined) {
      const entry = managers.get(data.accountId);
      if (entry) void entry.manager.notifyRootsChanged?.().catch(() => undefined);
    }
  });
  /** The account's servers as Settings has them now: an open chat's tools call through this, so they reach the current
   * manager, and a server disabled or deleted since is no longer called ("Unknown MCP server"). */
  const callerFor = (accountId: number): import('../mcp/mcp.ts').McpCaller => ({
    callTool: (serverName, name, input, signal, options) => forAccount(accountId).callTool(serverName, name, input, signal, options),
    appOrigin: serverName => forAccount(accountId).appOrigin(serverName),
    sample: (params, signal) => sampleMessage(accountId, params, signal),
  });
  daemon.onStop('mcp-apps', async () => {
    await closeMcpServers([...managers.values()].map(({manager}) => manager), pool);
    managers.clear();
    schemaCache.close();
  });
  const currentInventories = (inventories: Record<string, Inventory>) => Object.fromEntries(Object.entries(inventories).filter(([, inventory]) => inventory.appProtocol === 1));
  const refreshing = new Map<number, Map<string, Promise<unknown>>>();
  const sortedEnabledServers = (servers: Record<string, Server>) =>
    Object.keys(servers).filter(name => servers[name]?.enabled).sort((a, b) => a < b ? -1 : a > b ? 1 : 0);
  const currentCatalog = (inventory?: Inventory) => inventory?.appProtocol === 1 && inventory.catalogVersion === 1;
  const cachedInstructionsOf = (accountId: number, serverName: string, server: Server): string | undefined => {
    const cached = schemaCache.get(mcp.mcpConfigHash(serverName, server, accountId));
    const text = cached?.instructions?.trim();
    return text || undefined;
  };
  const excludedServers = (accountId: number, chat?: {projectId?: string | null; runtimeConfig?: {mcpOff?: unknown; [key: string]: unknown} | null}) => {
    const own = chat?.runtimeConfig?.mcpOff;
    const project = chat?.projectId ? (settings(accountId).get('projectMcpOff') as Record<string, string[]> | undefined)?.[chat.projectId] : undefined;
    return new Set(Array.isArray(own) ? own as string[] : project ?? []);
  };
  const toolsOfServer = (accountId: number, serverName: string, server: Server, current: Record<string, Inventory>) => {
    const saved = Object.hasOwn(current, serverName) ? current[serverName]!.tools : undefined;
    if (saved) return saved;
    const cached = schemaCache.get(mcp.mcpConfigHash(serverName, server, accountId));
    return cached?.tools ?? [];
  };
  const instructions = (accountId: number, chat?: {projectId?: string | null; runtimeConfig?: {mcpOff?: unknown; [key: string]: unknown} | null}): string => {
    const excluded = excludedServers(accountId, chat);
    const {servers} = configured(accountId);
    const sections: string[] = [];
    for (const name of sortedEnabledServers(servers)) {
      if (excluded.has(name)) continue;
      const text = cachedInstructionsOf(accountId, name, servers[name]!);
      if (text) sections.push(`### ${name}\n${text}`);
    }
    return sections.length ? `## MCP server instructions\n\n${sections.join('\n\n')}` : '';
  };
  return {mcp, settings, made, McpManager, secrets, serverOf, configured, forAccount, references, schemaCache, backoff, pool, notifyProviderCliToolsChanged,
    instructions,
    instructionsKey(accountId: number, chat?: {projectId?: string | null; runtimeConfig?: {mcpOff?: unknown; [key: string]: unknown} | null}) {
      const text = instructions(accountId, chat);
      return text ? createHash('sha256').update(text).digest('hex').slice(0, 16) : '';
    },
    configurationKey(accountId: number) {
      const {servers, inventories} = configured(accountId);
      return JSON.stringify(sortedEnabledServers(servers).map(name => {
        const inventory = inventories[name];
        const hash = mcp.mcpConfigHash(name, servers[name]!, accountId);
        // Revisit a failed cold discovery on this chat's first turn after the retry delay.
        const ready = currentCatalog(inventory) || backoff.check(hash).allowed;
        const instr = schemaCache.get(hash)?.instructions;
        const instrHash = instr ? createHash('sha256').update(instr).digest('hex').slice(0, 12) : null;
        return [name, inventory?.refreshedAt, inventory?.catalogVersion, inventory?.appProtocol, ready, instrHash];
      }));
    },
    async prepare(accountId: number, chat?: {projectId?: string | null; runtimeConfig?: {mcpOff?: unknown; [key: string]: unknown} | null}) {
      const excluded = excludedServers(accountId, chat);
      const {inventories, servers} = configured(accountId);
      const inFlight = refreshing.get(accountId) ?? new Map<string, Promise<unknown>>();
      const outdated = sortedEnabledServers(servers).filter(name => !excluded.has(name) && !currentCatalog(inventories[name]));
      if (!outdated.length) return;
      const waiting = [];
      for (const name of outdated) {
        const hash = mcp.mcpConfigHash(name, servers[name]!, accountId);
        if (!backoff.check(hash).allowed) continue;
        refreshing.set(accountId, inFlight);
        const cached = schemaCache.get(hash);
        const existing = inFlight.get(hash);
        const inspection = existing ?? made.inspectMcpConnection(accountId, name, {force: false}).finally(() => {
          inFlight.delete(hash);
          if (!inFlight.size) refreshing.delete(accountId);
        });
        inFlight.set(hash, inspection);
        // An application-ready inventory or fresh SQLite schema cache can serve immediately while refreshing in background.
        if (inventories[name]?.appProtocol === 1 || cached) void inspection.catch(() => undefined);
        else waiting.push(inspection);
      }
      await Promise.allSettled(waiting);
    },
    actionTool(accountId: number, server: string, name: string) {
      const {inventories, servers} = configured(accountId), current = currentInventories(inventories);
      const listed = sortedEnabledServers(servers).flatMap(serverName =>
        toolsOfServer(accountId, serverName, servers[serverName]!, current).map(tool => ({serverName, tool})));
      return mcp.nameMcpTools(mcp.sortMcpListedTools(listed)).find(entry => entry.serverName === server && entry.tool.name === name);
    },
    /** The agent tools of the saved inventories (or SQLite schema cache), deterministically sorted by `(serverName, toolName)`
     * with newly added tools appended at the tail for prompt-cache stability. */
    tools(accountId: number, context: ToolContext) {
      const {inventories, servers} = configured(accountId), current = currentInventories(inventories);
      const instructionsByServer = new Map<string, string>();
      const listed = sortedEnabledServers(servers).flatMap(serverName => {
        const instr = cachedInstructionsOf(accountId, serverName, servers[serverName]!);
        if (instr) instructionsByServer.set(serverName, instr);
        return toolsOfServer(accountId, serverName, servers[serverName]!, current).map(tool => ({serverName, tool}));
      });
      const ordered = mcp.sortMcpListedTools(listed, emittedOrder.get(accountId));
      const built = mcp.createMcpAgentTools(callerFor(accountId), ordered, context).map(tool => {
        const instr = instructionsByServer.get(tool.mcpServer);
        return instr ? {...tool, mcpInstructions: instr} : tool;
      });
      const seen = emittedOrder.get(accountId) ?? [];
      const seenSet = new Set(seen);
      for (const tool of built) if (!seenSet.has(tool.name)) { seenSet.add(tool.name); seen.push(tool.name); }
      emittedOrder.set(accountId, seen);
      return built;
    }};
}

export async function create(core: Core, daemon: Daemon, bindings: Bindings): Promise<ProcedureRecord> {
  const runtime = await mcpRuntime(daemon, bindings), {mcp, settings, made, McpManager, secrets, serverOf, references} = runtime;
  const serverNameSchema = mcpServerNameSchema;
  const record = createMcpNamespace({accountProcedure: core.accountProcedure, mcp: {
    ...made, settings, McpManager, isEqual: isDeepStrictEqual, serverNameSchema, serverSettingsSchema: bindings.schema('mcpServerSettingsSchema'),
    serverInput: z.object({name: serverNameSchema}), testTimeoutMs: mcp.MCP_CONNECTION_TEST_TIMEOUT_MS,
    forgetSecret: (value: string) => references.forget(value),
    logger: daemon.logger,
    // A server whose new secrets the seal could not take is saved without them, and the reply says so (data/settings-seal.ts).
    heldSecrets: bindings.heldSettingsSecrets, notSavedReason: NOT_SAVED_REASON,
    // Called once the server is saved, so its settings give the identity the secret belongs to.
    setMcpClientSecret: async (accountId: number, server: string, secret: string) => secrets.setClientSecret(accountId, server, serverOf(accountId, server)!, secret),
  }}) as ProcedureRecord;
  record.app = (await import('../mcp/app-routes.ts')).mcpAppRoutes(core, daemon, bindings, runtime) as never;
  // ── Per-Project MCP servers: begin ──
  // Which of the person's servers a Project's chats get: every enabled one unless the Project leaves it out (`projectMcpOff`).
  // A chat may choose its own (`runtimeConfig.mcpOff`, set with sessions.update); a Project's change reaches its chats at their
  // next turn (agent-server.ts `toolConfigurationKey`).
  const projects = createProjectStore(bindings);
  const cliSync = await import('../mcp/cli-sync.ts');
  const cliIdSchema = z.enum(['claude', 'codex', 'cursor', 'opencode', 'gemini', 'grok', 'droid', 'antigravity', 'muse', 'pi', 't3']);
  const knownCliIds = new Set<string>(cliSync.CLI_MCP_TARGETS.map(target => target.cliId));
  const projectInput = z.object({projectId: z.string().min(1).max(256)});
  const projectOf = (accountId: number, projectId: string) => {
    const project = projects.get(accountId, projectId) as {archivedAt?: unknown} | undefined;
    if (!project || project.archivedAt) throw new TRPCError({code: 'NOT_FOUND', message: 'Project not found.'});
  };
  /** The account's enabled servers, each on or off for the Project. */
  const projectServers = (accountId: number, projectId: string) => {
    const {servers} = runtime.configured(accountId), off = new Set(((settings(accountId).get('projectMcpOff') ?? {}) as Record<string, string[]>)[projectId] ?? []);
    return {servers: Object.keys(servers).filter(name => servers[name]?.enabled).sort().map(name => ({name, on: !off.has(name)}))};
  };
  record.projectServers = core.accountProcedure.input(projectInput).query(({ctx, input}) => (projectOf(ctx.accountId, input.projectId), projectServers(ctx.accountId, input.projectId))) as never;
  record.setProjectServers = core.accountProcedure.input(projectInput.extend({off: z.array(serverNameSchema).max(500)})).mutation(async ({ctx, input}) => {
    projectOf(ctx.accountId, input.projectId);
    const off = [...new Set(input.off)].sort();
    await settings(ctx.accountId).setAsync('projectMcpOff', (saved: unknown) => {
      const {[input.projectId]: _previous, ...others} = (saved ?? {}) as Record<string, string[]>;
      return off.length ? {...others, [input.projectId]: off} : others;
    });
    void daemon.bus.emit('project:updated', {accountId: ctx.accountId, projectId: input.projectId});
    runtime.notifyProviderCliToolsChanged();
    return projectServers(ctx.accountId, input.projectId);
  }) as never;
  /** A chat's servers: its own choice (`own`), else its Project's. Both direct models and local agent CLIs receive
   * Aux-configured MCP servers (`reaches: true`), and CLI chats flag servers also configured natively in that CLI. */
  const chatServers = async (accountId: number, chat: {projectId?: string | null; provider?: string; mcpOff?: string[] | null}) => {
    const {cliIdOf} = await import('../provider-cli/aux-daemon.mjs') as {cliIdOf(provider: unknown): string | undefined};
    const cliId = cliIdOf(chat.provider) ?? null;
    const own = chat.mcpOff, projectOff = chat.projectId ? ((settings(accountId).get('projectMcpOff') ?? {}) as Record<string, string[]>)[chat.projectId] ?? [] : [];
    const off = new Set(Array.isArray(own) ? own : projectOff), {servers} = runtime.configured(accountId);
    let duplicateSources = new Map<string, import('../mcp/cli-sync.ts').CliDuplicateSource[]>();
    let duplicates: import('../mcp/cli-sync.ts').CliDuplicateSummary[] = [];
    if (cliId && knownCliIds.has(cliId)) {
      const cliResults = await cliSync.readAllCliMcpServers({env: process.env, home: os.homedir(), cliIds: [cliId]}).catch(() => []);
      const detected = cliSync.detectCliDuplicates(servers, cliResults);
      duplicateSources = detected.byAuxName;
      duplicates = detected.duplicates;
    }
    return {
      reaches: true,
      own: Array.isArray(own),
      inProject: !!chat.projectId,
      cliId,
      servers: Object.keys(servers).filter(name => servers[name]?.enabled).sort().map(name => {
        const sources = duplicateSources.get(name);
        return {name, on: !off.has(name), ...(sources?.length ? {duplicateInCli: true, cliSources: sources} : {})};
      }),
      duplicates,
    };
  };
  record.chatServers = core.accountProcedure.input(z.object({sessionId: z.string().min(1).max(256)})).query(async ({ctx, input}) => {
    const {chats} = await import('./chat-stores.ts');
    const chat = chats(daemon, bindings).get(ctx.accountId, input.sessionId) as {projectId?: string | null; model?: {provider?: string} | null; runtimeConfig?: {mcpOff?: string[] | null} | null} | undefined;
    if (!chat) throw new TRPCError({code: 'NOT_FOUND', message: 'Chat not found.'});
    return chatServers(ctx.accountId, {projectId: chat.projectId ?? null, ...(chat.model?.provider ? {provider: chat.model.provider} : {}), mcpOff: chat.runtimeConfig?.mcpOff ?? null});
  }) as never;
  record.setChatServers = core.accountProcedure.input(z.object({
    sessionId: z.string().min(1).max(256),
    off: z.array(serverNameSchema).max(500).nullable(),
  })).mutation(async ({ctx, input}) => {
    const {chats} = await import('./chat-stores.ts');
    const store = chats(daemon, bindings);
    const chat = store.get(ctx.accountId, input.sessionId) as {projectId?: string | null; model?: {provider?: string} | null; runtimeConfig?: Record<string, unknown> | null} | undefined;
    if (!chat) throw new TRPCError({code: 'NOT_FOUND', message: 'Chat not found.'});
    const nextOff = input.off === null ? null : [...new Set(input.off)].sort();
    const nextRuntimeConfig = {...(chat.runtimeConfig ?? {}), mcpOff: nextOff};
    store.update(ctx.accountId, input.sessionId, {runtimeConfig: nextRuntimeConfig});
    runtime.notifyProviderCliToolsChanged(input.sessionId);
    return chatServers(ctx.accountId, {projectId: chat.projectId ?? null, ...(chat.model?.provider ? {provider: chat.model.provider} : {}), mcpOff: nextOff});
  }) as never;
  /** A chat not made yet, as its composer stands: in `projectId` (if any), on `provider`'s model. Its own choice is the
   * composer's until the chat is made with it (`runtimeConfig.mcpOff`), so this answers what the Project gives it. */
  record.newChatServers = core.accountProcedure.input(z.object({projectId: z.string().min(1).max(256).optional(), provider: z.string().min(1).max(256).optional()})).query(({ctx, input}) =>
    chatServers(ctx.accountId, {projectId: input.projectId ?? null, ...(input.provider ? {provider: input.provider} : {})})) as never;
  // ── Per-Project MCP servers: end ──

  // ── MCP Resources & Prompts ──
  const sessionExcludedServers = async (accountId: number, sessionId: string | undefined): Promise<Set<string> | undefined> => {
    if (!sessionId) return undefined;
    const {chats} = await import('./chat-stores.ts');
    const chat = chats(daemon, bindings).get(accountId, sessionId) as {projectId?: string | null; runtimeConfig?: {mcpOff?: unknown} | null} | undefined;
    if (!chat) throw new TRPCError({code: 'NOT_FOUND', message: 'Chat not found.'});
    const own = chat.runtimeConfig?.mcpOff;
    const project = chat.projectId ? ((settings(accountId).get('projectMcpOff') ?? {}) as Record<string, string[]>)[chat.projectId] ?? [] : [];
    return new Set(Array.isArray(own) ? own as string[] : project);
  };
  const optionalServerScope = z.object({
    server: serverNameSchema.optional(),
    sessionId: z.string().min(1).max(256).optional(),
  });
  record.listResources = core.accountProcedure.input(optionalServerScope).query(async ({ctx, input}) => {
    const exclude = input.server ? undefined : await sessionExcludedServers(ctx.accountId, input.sessionId);
    return runtime.forAccount(ctx.accountId).listResources(input.server, {exclude});
  }) as never;
  record.listResourceTemplates = core.accountProcedure.input(optionalServerScope).query(async ({ctx, input}) => {
    const exclude = input.server ? undefined : await sessionExcludedServers(ctx.accountId, input.sessionId);
    return runtime.forAccount(ctx.accountId).listResourceTemplates(input.server, {exclude});
  }) as never;
  record.readResource = core.accountProcedure.input(z.object({
    server: serverNameSchema,
    uri: z.string().min(1).max(8192),
    sessionId: z.string().min(1).max(256).optional(),
  })).query(async ({ctx, input}) => {
    const result = await runtime.forAccount(ctx.accountId).readResource(input.server, input.uri) as {contents?: Array<{uri: string; mimeType?: string; text?: string; blob?: string}>};
    return {server: input.server, uri: input.uri, contents: result?.contents ?? []};
  }) as never;
  record.listPrompts = core.accountProcedure.input(optionalServerScope).query(async ({ctx, input}) => {
    const exclude = input.server ? undefined : await sessionExcludedServers(ctx.accountId, input.sessionId);
    return runtime.forAccount(ctx.accountId).listPrompts(input.server, {exclude});
  }) as never;
  const promptContentText = (content: unknown): string => {
    if (!content || typeof content !== 'object') return typeof content === 'string' ? content : '';
    const part = content as {type?: string; text?: string; uri?: string; name?: string; mimeType?: string; resource?: {uri?: string; text?: string; mimeType?: string}};
    if (part.type === 'text') return part.text ?? '';
    if (part.type === 'resource') return part.resource?.text ?? `[Resource: ${part.resource?.uri ?? 'unknown'}]`;
    if (part.type === 'resource_link') return `[Resource link: ${part.name || part.uri || 'resource'}${part.uri ? ` (${part.uri})` : ''}]`;
    if (part.type === 'image') return `[Image: ${part.mimeType ?? 'image/*'}]`;
    if (part.type === 'audio') return `[Audio: ${part.mimeType ?? 'audio/*'}]`;
    return '';
  };
  record.getPrompt = core.accountProcedure.input(z.object({
    server: serverNameSchema,
    name: serverNameSchema,
    arguments: z.record(z.string(), z.string()).optional(),
    sessionId: z.string().min(1).max(256).optional(),
  })).query(async ({ctx, input}) => {
    const result = await runtime.forAccount(ctx.accountId).getPrompt(input.server, input.name, input.arguments) as {
      description?: string;
      messages?: Array<{role: string; content: unknown}>;
    };
    const messages = Array.isArray(result?.messages) ? result.messages : [];
    const text = messages.map(m => promptContentText(m.content)).filter(Boolean).join('\n\n');
    return {
      server: input.server,
      name: input.name,
      ...(result?.description ? {description: result.description} : {}),
      messages,
      text,
    };
  }) as never;

  // ── Bidirectional 10-CLI MCP Discovery & Sync ──
  record.discoverCliServers = core.accountProcedure.input(z.object({
    cliIds: z.array(cliIdSchema).max(20).optional(),
  })).query(async ({ctx, input}) => {
    const {servers: auxMap} = runtime.configured(ctx.accountId);
    const scanned = await cliSync.readAllCliMcpServers({env: process.env, home: os.homedir(), ...(input.cliIds ? {cliIds: input.cliIds} : {})});
    let discoveredCount = 0, newCount = 0, syncedCount = 0, conflictCount = 0;
    const clis: import('../mcp/cli-sync.ts').CliMcpDiscoveryEntry[] = scanned.map(cli => {
      const redacted = cli.servers.map(server => {
        const pub = cliSync.redactDiscoveredServer(server, auxMap);
        discoveredCount++;
        if (pub.status === 'new') newCount++;
        else if (pub.status === 'synced') syncedCount++;
        else conflictCount++;
        return pub;
      });
      return {
        cliId: cli.cliId,
        label: cli.label,
        installed: cli.installed,
        writable: cli.writable,
        configPath: cli.configPath,
        format: cli.format,
        ...(cli.error ? {error: cli.error} : {}),
        servers: redacted,
      };
    });
    const {duplicates} = cliSync.detectCliDuplicates(auxMap, scanned);
    const auxServers = Object.entries(auxMap).sort(([a], [b]) => a.localeCompare(b)).map(([name, server]) => ({
      name,
      enabled: server.enabled,
      transport: server.transport,
      ...(server.transport === 'stdio' ? {
        command: server.command,
        args: server.args ?? [],
        envKeys: Object.keys(server.env ?? {}).sort(),
        headerKeys: [] as string[],
      } : {
        url: server.url,
        envKeys: [] as string[],
        headerKeys: server.auth.type === 'headers' ? Object.keys(server.auth.headers ?? {}).sort() : [],
      }),
    }));
    return {
      clis,
      auxServers,
      summary: {
        installedCliCount: clis.filter(c => c.installed).length,
        discoveredCount,
        newCount,
        syncedCount,
        conflictCount,
        duplicateCount: duplicates.length,
      },
    };
  }) as never;

  record.syncCliServers = core.accountProcedure.input(z.object({
    direction: z.enum(['import', 'export', 'both']),
    cliIds: z.array(cliIdSchema).max(20).optional(),
    serverNames: z.array(z.string().min(1).max(128)).max(500).optional(),
    items: z.array(z.object({cliId: cliIdSchema, serverName: z.string().min(1).max(128)})).max(500).optional(),
    onConflict: z.enum(['skip', 'overwrite']).default('skip'),
    enableImported: z.boolean().default(true),
  })).mutation(async ({ctx, input}) => {
    const scanned = await cliSync.readAllCliMcpServers({env: process.env, home: os.homedir(), ...(input.cliIds ? {cliIds: input.cliIds} : {})});
    const wantedNames = input.serverNames?.length ? new Set(input.serverNames) : null;
    const wantedItems = input.items?.length ? new Set(input.items.map(i => `${i.cliId}:${i.serverName}`)) : null;
    const imported: Array<{cliId: string; serverName: string; auxName: string}> = [];
    const exported: Array<{cliId: string; serverName: string; configPath: string}> = [];
    const skipped: Array<{cliId: string; serverName: string; reason: string}> = [];
    const conflicts: Array<{cliId: string; serverName: string; auxName: string; reason: string}> = [];
    const failed: Array<{cliId: string; serverName?: string; reason: string}> = [];

    if (input.direction === 'import' || input.direction === 'both') {
      const currentAux = {...runtime.configured(ctx.accountId).servers};
      const toSave = new Map<string, {server: import('../mcp/mcp.ts').McpServer; cliId: string; serverName: string}>();
      for (const cli of scanned) {
        if (cli.error) { failed.push({cliId: cli.cliId, reason: cli.error}); continue; }
        for (const entry of cli.servers) {
          if (wantedItems && !wantedItems.has(`${cli.cliId}:${entry.name}`) && !wantedItems.has(`${cli.cliId}:${entry.normalizedName}`)) continue;
          if (wantedNames && !wantedNames.has(entry.name) && !wantedNames.has(entry.normalizedName)) continue;
          const auxName = entry.normalizedName;
          const existing = toSave.get(auxName)?.server ?? currentAux[auxName];
          if (existing) {
            if (cliSync.serversEquivalent(entry, existing)) {
              skipped.push({cliId: cli.cliId, serverName: entry.name, reason: 'Already synced in Aux.'});
              continue;
            }
            if (input.onConflict === 'skip') {
              conflicts.push({
                cliId: cli.cliId,
                serverName: entry.name,
                auxName,
                reason: existing.transport !== entry.transport
                  ? `Transport differs (${existing.transport} vs ${entry.transport}).`
                  : entry.transport === 'stdio' ? 'Command or arguments differ from Aux.' : 'Endpoint URL differs from Aux.',
              });
              continue;
            }
          }
          const converted = cliSync.discoveredToAuxServer(entry, input.enableImported);
          toSave.set(auxName, {server: converted, cliId: cli.cliId, serverName: entry.name});
          currentAux[auxName] = converted;
        }
      }
      if (toSave.size) {
        await settings(ctx.accountId).setAsync('mcp', (saved: unknown) => {
          const mcpState = saved as {servers: Record<string, import('../mcp/mcp.ts').McpServer>; inventories: Record<string, unknown>};
          for (const [auxName, {server}] of toSave) {
            mcpState.servers[auxName] = server;
            delete mcpState.inventories[auxName];
          }
          return mcpState;
        });
        for (const [auxName, {cliId, serverName}] of toSave) {
          made.forgetMcpConnectionStatus(ctx.accountId, auxName);
          imported.push({cliId, serverName, auxName});
        }
        runtime.notifyProviderCliToolsChanged();
      }
    }

    if (input.direction === 'export' || input.direction === 'both') {
      const auxMap = runtime.configured(ctx.accountId).servers;
      const exportable = Object.entries(auxMap)
        .filter(([name, server]) => server.enabled && (!wantedNames || wantedNames.has(name)))
        .sort(([a], [b]) => a.localeCompare(b));
      const explicitTargets = !!input.cliIds?.length;
      const exportTargets = scanned.filter(cli => cli.writable && (explicitTargets || cli.installed));
      for (const cli of exportTargets) {
        if (cli.error) { failed.push({cliId: cli.cliId, reason: cli.error}); continue; }
        const existingByName = new Map(cli.servers.map(s => [s.name, s]));
        for (const [auxName, auxServer] of exportable) {
          if (wantedItems && !wantedItems.has(`${cli.cliId}:${auxName}`)) continue;
          // Never export sealed ciphertext values into an external CLI config file.
          const hasUnopenedSeal = auxServer.transport === 'stdio'
            ? Object.values(auxServer.env ?? {}).some(v => isSealed(v))
            : auxServer.auth.type === 'headers' && Object.values(auxServer.auth.headers ?? {}).some(v => isSealed(v));
          if (hasUnopenedSeal) {
            failed.push({cliId: cli.cliId, serverName: auxName, reason: 'Saved secrets for this server could not be unsealed on this Mac.'});
            continue;
          }
          const existing = existingByName.get(auxName) ?? cli.servers.find(s => cliSync.serversEquivalent(s, auxServer));
          if (existing) {
            if (cliSync.serversEquivalent(existing, auxServer)) {
              skipped.push({cliId: cli.cliId, serverName: auxName, reason: `Already configured in ${cli.label}.`});
              continue;
            }
            if (input.onConflict === 'skip') {
              conflicts.push({
                cliId: cli.cliId,
                serverName: existing.name,
                auxName,
                reason: `${cli.label} already defines '${existing.name}' with a different configuration.`,
              });
              continue;
            }
          }
          try {
            await cliSync.writeServerToCli(cli.target, cli.file, auxName, auxServer);
            exported.push({cliId: cli.cliId, serverName: auxName, configPath: cli.configPath});
          } catch (error) {
            failed.push({cliId: cli.cliId, serverName: auxName, reason: error instanceof Error ? error.message : String(error)});
          }
        }
      }
    }

    return {imported, exported, skipped, conflicts, failed};
  }) as never;
  const {milestoneHubOf} = await import('../mcp/milestone-hub.ts');
  const milestoneKinds = z.enum([
    'session.started', 'session.completed', 'session.needs_input', 'session.errored', 'session.aborted',
    'verify.completed', 'moa.completed', 'subagent.completed', 'drain.requested', 'drain.ready', 'drain.cancelled',
  ]);
  record.milestonesPoll = core.accountProcedure.input(z.object({
    cursor: z.number().int().nonnegative().optional(),
    sessionId: z.string().min(1).max(128).optional(),
    kinds: z.array(milestoneKinds).max(20).optional(),
    limit: z.number().int().min(1).max(200).optional(),
    waitMs: z.number().int().min(0).max(30_000).optional(),
  })).query(({ctx, input}) => milestoneHubOf(daemon).poll({
    accountId: ctx.accountId,
    ...(input.cursor !== undefined ? {cursor: input.cursor} : {}),
    ...(input.sessionId ? {sessionId: input.sessionId} : {}),
    ...(input.kinds ? {kinds: input.kinds} : {}),
    ...(input.limit !== undefined ? {limit: input.limit} : {}),
    ...(input.waitMs !== undefined ? {waitMs: input.waitMs} : {}),
  })) as never;
  record.milestonesLatestCursor = core.accountProcedure.query(({ctx}) => ({
    latestCursor: milestoneHubOf(daemon).latestCursor(ctx.accountId),
  })) as never;
  return record;
}
