/** The MCP manager: one client per enabled server, opened on first use and dropped when its
 * connection fails. Supports deterministic `(serverName, toolName)` ordering, SQLite schema caching
 * keyed by canonical config hash (30d TTL), exponential cold-start backoff (2s->2048s), and
 * ref-counted cross-workspace connection pooling. */
import {isDeepStrictEqual} from 'node:util';

const STDERR_TAIL = 2e3;
const cmp = (a, b) => a < b ? -1 : a > b ? 1 : 0;
/** Shared per-Client active tool-call stack so pooled clients dispatch elicitation/sampling back to the calling turn. */
const activeCallsByClient = new WeakMap();

// A single stdio read can contain multiple progress records and the final
// response. The SDK dispatches notifications in a microtask but retires their
// token synchronously on response. Give each record its turn in wire order,
// including a close directly after the last response.
function orderStdioMessages(transport) {
  const receive = transport.onmessage?.bind(transport);
  if (!receive) return;
  const close = transport.onclose?.bind(transport);
  let pending = Promise.resolve();
  const enqueue = deliver => {
    pending = pending.then(deliver).catch(error => transport.onerror?.(error));
  };
  transport.onmessage = (message, extra) => enqueue(() => receive(message, extra));
  transport.onclose = () => enqueue(() => close?.());
}

export function create({mcpManager: m}) {
  return class McpManager {
    #servers;
    #clients = new Map();
    #poolLeases = new Map();
    #leaseByClient = new WeakMap();
    #startupTimeoutMs;
    #toolTimeoutMs;
    #accountId;
    #schemaCache;
    #backoff;
    #pool;
    #getRoots;
    #onToolsChanged;
    #onSample;
    #closed = false;

    constructor({servers}, {startupTimeoutMs, toolTimeoutMs, accountId, schemaCache, backoff, pool, getRoots, onToolsChanged, onSample} = {}) {
      this.#servers = new Map(Object.entries(servers).filter(([, server]) => server.enabled).sort(([a], [b]) => cmp(a, b)));
      this.#startupTimeoutMs = startupTimeoutMs ?? m.DEFAULT_STARTUP_TIMEOUT_MS;
      this.#toolTimeoutMs = toolTimeoutMs ?? m.DEFAULT_TOOL_TIMEOUT_MS;
      this.#accountId = accountId;
      this.#schemaCache = schemaCache ?? m.schemaCache;
      this.#backoff = backoff ?? m.backoff;
      this.#pool = pool ?? m.pool;
      this.#getRoots = getRoots ?? m.getRoots;
      this.#onToolsChanged = onToolsChanged ?? m.onToolsChanged;
      this.#onSample = onSample ?? m.onSample;
    }

    #configHash(name, server) {
      if (typeof m.mcpConfigHash === 'function') return m.mcpConfigHash(name, server, this.#accountId);
      const oauthScope = server.transport === 'streamable-http' && server.auth?.type === 'auto' ? `acct:${this.#accountId ?? 0}` : 'shared';
      return `${oauthScope}:${name}:${JSON.stringify(server)}`;
    }

    /** The servers as Settings has them now: one that went, was switched off or whose settings changed loses its client
     * (its process ends when the last ref leaves the pool, and the next call connects again); the others keep theirs. */
    update(servers) {
      const next = new Map(Object.entries(servers).filter(([, server]) => server.enabled).sort(([a], [b]) => cmp(a, b)));
      for (const [name, server] of this.#servers) {
        if (!isDeepStrictEqual(server, next.get(name))) {
          this.#backoff?.reset(this.#configHash(name, server));
          this.#close(name);
        }
      }
      this.#servers = next;
    }

    #close(name) {
      const client = this.#clients.get(name);
      const lease = this.#poolLeases.get(name);
      this.#clients.delete(name);
      this.#poolLeases.delete(name);
      if (lease) void lease.release().catch(() => undefined);
      else void client?.then(open => open.close()).catch(() => undefined);
    }

    async #listServer(serverName, server, {force = false} = {}) {
      const hash = this.#configHash(serverName, server);
      if (!force && this.#backoff) {
        const check = this.#backoff.check(hash);
        if (!check.allowed) {
          const cached = this.#schemaCache?.get(hash);
          if (cached?.tools?.length) {
            const sorted = [...cached.tools].sort((a, b) => cmp(a.name, b.name));
            return {serverName, tools: sorted.map(tool => ({serverName, tool})), instructions: cached.instructions, failure: null, fromCache: true};
          }
          return {serverName, tools: null, failure: {type: 'unreachable', message: `MCP server '${serverName}' is backing off after ${check.attempts} failed start(s) (retry in ${Math.ceil(check.retryAfterMs / 1000)}s): ${check.lastError}`}};
        }
      }
      let connecting, connected = false;
      try {
        connecting = this.#client(serverName, server, {force});
        const client = await connecting;
        connected = true;
        const tools = (await m.listAllMcpTools(client, m.MCP_TOOL_LIST_TOTAL_TIMEOUT_MS)).sort((a, b) => cmp(a.name, b.name));
        const instructions = typeof client.getInstructions === 'function' ? client.getInstructions() : undefined;
        this.#backoff?.recordSuccess(hash);
        this.#schemaCache?.set({configHash: hash, serverName, tools, ...(instructions ? {instructions} : {})});
        return {serverName, tools: tools.map(tool => ({serverName, tool})), ...(instructions ? {instructions} : {}), failure: null};
      } catch (error) {
        // `#client()` already records connect-phase failures; only record here if listing failed after connect.
        if (connected) this.#backoff?.recordFailure(hash, error);
        await this.#evict(serverName, server, connecting);
        return {serverName, tools: null, failure: m.classifyMcpConnectionFailure(error)};
      }
    }

    /** The client a call used is dropped, when it is still the server's: a newer one (made after the server's settings changed)
     * stays. */
    #forget(name, connecting) {
      if (this.#clients.get(name) === connecting) {
        this.#clients.delete(name);
        this.#poolLeases.delete(name);
      }
    }

    async #evict(name, server, connecting) {
      // Only evict the lease owned by `connecting` itself; never touch a newer healthy replacement client!
      const isCurrent = this.#clients.get(name) === connecting;
      const ownLease = connecting ? this.#leaseByClient.get(connecting) : undefined;
      if (isCurrent) this.#forget(name, connecting);
      if (ownLease && typeof ownLease.evict === 'function') {
        await ownLease.evict().catch(() => undefined);
      } else if (this.#pool && ownLease?.promise) {
        await this.#pool.evict(this.#configHash(name, server), ownLease.promise).catch(() => undefined);
      } else if (ownLease) {
        await ownLease.release().catch(() => undefined);
      } else if (isCurrent) {
        await connecting?.then(client => client.close()).catch(() => undefined);
      }
    }

    async listTools({force = false} = {}) {
      if (this.#closed) throw Error('MCP manager is closed.');
      const ordered = [...this.#servers].sort(([a], [b]) => cmp(a, b));
      const listed = await Promise.all(ordered.map(([name, server]) => this.#listServer(name, server, {force})));
      const tools = listed.flatMap(({tools}) => tools ?? []).sort((a, b) => cmp(a.serverName, b.serverName) || cmp(a.tool.name, b.tool.name));
      const instructions = Object.fromEntries(listed.flatMap(({serverName, instructions}) => instructions ? [[serverName, instructions]] : []));
      return {tools, failures: Object.fromEntries(listed.flatMap(({serverName, failure}) => failure ? [[serverName, failure]] : [])), ...(Object.keys(instructions).length ? {instructions} : {})};
    }

    #server(name) {
      const server = this.#servers.get(name);
      if (!server) throw Error(`Unknown MCP server '${name}'`);
      return server;
    }

    appOrigin(name) { return m.originOf?.(this.#server(name)); }

    #selectedServers(serverName, exclude) {
      if (serverName) return [[serverName, this.#server(serverName)]];
      return [...this.#servers].filter(([name]) => !exclude?.has(name)).sort(([a], [b]) => cmp(a, b));
    }

    async listResources(serverName, {exclude} = {}) {
      if (this.#closed) throw Error('MCP manager is closed.');
      const targets = this.#selectedServers(serverName, exclude);
      const settled = await Promise.all(targets.map(async ([name, server]) => {
        try {
          const client = await this.#client(name, server);
          const items = typeof m.listAllMcpResources === 'function'
            ? await m.listAllMcpResources(client, m.MCP_TOOL_LIST_TOTAL_TIMEOUT_MS)
            : (await client.listResources(undefined, {timeout: m.MCP_TOOL_LIST_TOTAL_TIMEOUT_MS})).resources ?? [];
          return {name, items: items.map(item => ({server: name, uri: item.uri, name: item.name, ...(item.title ? {title: item.title} : {}),
            ...(item.description ? {description: item.description} : {}), ...(item.mimeType ? {mimeType: item.mimeType} : {}),
            ...(Number.isFinite(item.size) ? {size: item.size} : {})})), failure: null};
        } catch (error) {
          return {name, items: [], failure: m.classifyMcpConnectionFailure(error)};
        }
      }));
      return {
        resources: settled.flatMap(entry => entry.items),
        failures: Object.fromEntries(settled.flatMap(({name, failure}) => failure ? [[name, failure]] : [])),
      };
    }

    async listResourceTemplates(serverName, {exclude} = {}) {
      if (this.#closed) throw Error('MCP manager is closed.');
      const targets = this.#selectedServers(serverName, exclude);
      const settled = await Promise.all(targets.map(async ([name, server]) => {
        try {
          const client = await this.#client(name, server);
          const items = typeof m.listAllMcpResourceTemplates === 'function'
            ? await m.listAllMcpResourceTemplates(client, m.MCP_TOOL_LIST_TOTAL_TIMEOUT_MS)
            : (await client.listResourceTemplates(undefined, {timeout: m.MCP_TOOL_LIST_TOTAL_TIMEOUT_MS})).resourceTemplates ?? [];
          return {name, items: items.map(item => ({server: name, uriTemplate: item.uriTemplate, name: item.name, ...(item.title ? {title: item.title} : {}),
            ...(item.description ? {description: item.description} : {}), ...(item.mimeType ? {mimeType: item.mimeType} : {})})), failure: null};
        } catch (error) {
          return {name, items: [], failure: m.classifyMcpConnectionFailure(error)};
        }
      }));
      return {
        templates: settled.flatMap(entry => entry.items),
        failures: Object.fromEntries(settled.flatMap(({name, failure}) => failure ? [[name, failure]] : [])),
      };
    }

    async readResource(name, uri) {
      return (await this.#client(name, this.#server(name))).readResource({uri}, {timeout: this.#toolTimeoutMs});
    }

    async listPrompts(serverName, {exclude} = {}) {
      if (this.#closed) throw Error('MCP manager is closed.');
      const targets = this.#selectedServers(serverName, exclude);
      const settled = await Promise.all(targets.map(async ([name, server]) => {
        try {
          const client = await this.#client(name, server);
          const items = typeof m.listAllMcpPrompts === 'function'
            ? await m.listAllMcpPrompts(client, m.MCP_TOOL_LIST_TOTAL_TIMEOUT_MS)
            : (await client.listPrompts(undefined, {timeout: m.MCP_TOOL_LIST_TOTAL_TIMEOUT_MS})).prompts ?? [];
          return {name, items: items.map(item => ({server: name, name: item.name, ...(item.title ? {title: item.title} : {}),
            ...(item.description ? {description: item.description} : {}), ...(Array.isArray(item.arguments) ? {arguments: item.arguments} : {})})), failure: null};
        } catch (error) {
          return {name, items: [], failure: m.classifyMcpConnectionFailure(error)};
        }
      }));
      return {
        prompts: settled.flatMap(entry => entry.items),
        failures: Object.fromEntries(settled.flatMap(({name, failure}) => failure ? [[name, failure]] : [])),
      };
    }

    async getPrompt(name, promptName, args) {
      return (await this.#client(name, this.#server(name))).getPrompt(
        {name: promptName, ...(args && Object.keys(args).length ? {arguments: args} : {})},
        {timeout: this.#toolTimeoutMs},
      );
    }

    async notifyRootsChanged() {
      const clients = await Promise.all([...this.#clients.values()].map(promise => promise.catch(() => undefined)));
      await Promise.all(clients.filter(Boolean).map(client =>
        typeof client.sendRootsListChanged === 'function' ? client.sendRootsListChanged().catch(() => undefined) : undefined));
    }

    async testConnection(name) {
      const server = this.#server(name);
      this.#backoff?.reset(this.#configHash(name, server));
      await this.#client(name, server, {force: true});
    }

    async callTool(serverName, name, input, signal, options = {}) {
      const server = this.#server(serverName);
      let connecting, client;
      try {
        connecting = this.#client(serverName, server);
        client = await connecting;
      } catch (error) {
        throw new m.McpConnectionError(error instanceof Error ? error.message : String(error), {cause: error});
      }
      let stack = activeCallsByClient.get(client);
      if (!stack) activeCallsByClient.set(client, stack = []);
      const active = {onElicit: options?.onElicit, onSample: options?.onSample};
      stack.push(active);
      try {
        // A server that reports progress keeps its call alive and forwards updates to the tool card.
        return await client.request({method: 'tools/call', params: {name, arguments: input}}, m.CallToolResultSchema, {
          signal,
          timeout: this.#toolTimeoutMs,
          resetTimeoutOnProgress: true,
          onprogress: progress => { try { options?.onProgress?.(progress); } catch {} },
        });
      } catch (error) {
        if (!signal?.aborted && (!(error instanceof m.McpError) || error.code === m.ErrorCode.ConnectionClosed)) {
          await this.#evict(serverName, server, connecting);
        }
        if (error instanceof m.McpError || signal?.aborted) throw error;
        throw new m.McpConnectionError(error instanceof Error ? error.message : String(error), {cause: error});
      } finally {
        const idx = stack.lastIndexOf(active);
        if (idx >= 0) stack.splice(idx, 1);
        if (!stack.length && activeCallsByClient.get(client) === stack) activeCallsByClient.delete(client);
      }
    }

    async shutdown() {
      const entries = [...this.#clients.entries()];
      const leases = new Map(this.#poolLeases);
      this.#closed = true;
      this.#clients.clear();
      this.#poolLeases.clear();
      await Promise.all(entries.map(([name, client]) => {
        const lease = leases.get(name);
        return lease ? lease.release().catch(() => undefined) : client.then(open => open.close()).catch(() => undefined);
      }));
    }

    #createClient(name, server) {
      const baseCaps = m.appClientOptions?.capabilities ?? {};
      const capabilities = {
        ...baseCaps,
        roots: {listChanged: true},
        elicitation: {form: {}, url: {}},
        sampling: {},
      };
      const client = new m.Client({name: 'aux-browser', version: m.DAEMON_VERSION}, {...m.appClientOptions, capabilities});
      if (m.ListRootsRequestSchema && typeof client.setRequestHandler === 'function') {
        client.setRequestHandler(m.ListRootsRequestSchema, async () => {
          const roots = await Promise.resolve(this.#getRoots?.(this.#accountId) ?? []).catch(() => []);
          return {roots: Array.isArray(roots) ? roots : []};
        });
      }
      if (m.ElicitRequestSchema && typeof client.setRequestHandler === 'function') {
        client.setRequestHandler(m.ElicitRequestSchema, async request => {
          const stack = activeCallsByClient.get(client);
          const active = stack?.findLast(entry => typeof entry.onElicit === 'function');
          if (!active) return {action: 'decline'};
          return active.onElicit(request.params);
        });
      }
      if (m.CreateMessageRequestSchema && typeof client.setRequestHandler === 'function') {
        client.setRequestHandler(m.CreateMessageRequestSchema, async request => {
          const stack = activeCallsByClient.get(client);
          const active = stack?.findLast(entry => typeof entry.onSample === 'function');
          if (active) return active.onSample(request.params);
          if (typeof this.#onSample === 'function') return this.#onSample(this.#accountId, name, request.params);
          throw new m.McpError(m.ErrorCode.MethodNotFound, 'MCP sampling is not available outside an active chat turn.');
        });
      }
      if (m.ToolListChangedNotificationSchema && typeof client.setNotificationHandler === 'function') {
        client.setNotificationHandler(m.ToolListChangedNotificationSchema, async () => {
          try {
            const tools = (await m.listAllMcpTools(client, m.MCP_TOOL_LIST_TOTAL_TIMEOUT_MS)).sort((a, b) => cmp(a.name, b.name));
            const instructions = typeof client.getInstructions === 'function' ? client.getInstructions() : undefined;
            const hash = this.#configHash(name, server);
            this.#schemaCache?.set({configHash: hash, serverName: name, tools, ...(instructions ? {instructions} : {})});
            await this.#onToolsChanged?.({accountId: this.#accountId, serverName: name, server, tools, instructions});
          } catch {}
        });
      }
      return client;
    }

    async #connectFresh(name, server) {
      const transport = await m.createTransport(name, server, this.#accountId);
      let stderr = '';
      if (transport instanceof m.StdioClientTransport) transport.stderr?.on('data', chunk => { stderr = `${stderr}${String(chunk)}`.slice(-STDERR_TAIL); });
      const client = this.#createClient(name, server);
      try {
        await client.connect(transport, {timeout: this.#startupTimeoutMs});
        if (transport instanceof m.StdioClientTransport) orderStdioMessages(transport);
        return client;
      } catch (error) {
        await transport.close().catch(() => {});
        // Fall back to legacy SSEClientTransport when a remote server returns HTTP 404 or 405 to Streamable HTTP.
        if (server.transport === 'streamable-http' && m.isStreamableHttpFallbackError?.(error)) {
          const sseTransport = await m.createTransport(name, server, this.#accountId, {legacySse: true});
          const sseClient = this.#createClient(name, server);
          try {
            await sseClient.connect(sseTransport, {timeout: this.#startupTimeoutMs});
            return sseClient;
          } catch (sseError) {
            await sseTransport.close().catch(() => {});
            throw sseError;
          }
        }
        if (transport instanceof m.StdioClientTransport) throw new m.McpStdioConnectionError(stderr.trim() || (error instanceof Error ? error.message : String(error)), {cause: error});
        throw error;
      }
    }

    #client(name, server, {force = false} = {}) {
      if (this.#closed) throw Error('MCP manager is closed.');
      const existing = this.#clients.get(name);
      if (existing) return existing;
      const hash = this.#configHash(name, server);
      if (!force && this.#backoff) {
        const check = this.#backoff.check(hash);
        if (!check.allowed) {
          return Promise.reject(new m.McpConnectionError(`MCP server '${name}' is in cold-start backoff (${check.attempts} failures, retry in ${Math.ceil(check.retryAfterMs / 1000)}s): ${check.lastError}`));
        }
      }
      let connecting;
      if (this.#pool) {
        const onPoolClose = () => {
          if (this.#clients.get(name) === connecting) {
            this.#clients.delete(name);
            this.#poolLeases.delete(name);
          }
        };
        const lease = this.#pool.acquire(hash, () => this.#connectFresh(name, server), onPoolClose);
        this.#poolLeases.set(name, lease);
        connecting = lease.promise.then(client => {
          this.#backoff?.recordSuccess(hash);
          return client;
        }, error => {
          this.#backoff?.recordFailure(hash, error);
          this.#forget(name, connecting);
          void lease.release().catch(() => undefined);
          throw error;
        });
        this.#leaseByClient.set(connecting, lease);
      } else {
        connecting = this.#connectFresh(name, server).then(client => {
          this.#backoff?.recordSuccess(hash);
          client.onclose = () => {
            if (this.#clients.get(name) === connecting) this.#clients.delete(name);
          };
          return client;
        }, error => {
          this.#backoff?.recordFailure(hash, error);
          this.#forget(name, connecting);
          throw error;
        });
      }
      this.#clients.set(name, connecting);
      return connecting;
    }
  };
}
