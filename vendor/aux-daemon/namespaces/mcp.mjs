/** The `mcp` tRPC namespace: the account's MCP servers. A server that needs a connection check or
 * sign-in before use is saved disabled and enabled only once it connects. The MCP manager,
 * connections and OAuth secrets stay the supplied ones. */
/** A server's env values and request header values are its secrets (tokens, API keys). Pages get the names with
 * blank values, so no page holds them; a save or a test that sends a name back blank keeps the stored value
 * (review XSA-9). A value can't be set to empty from the page as a result. A value holding a 1Password reference is no
 * secret (the daemon reads it as the server starts), so it is shown as typed. */
import {TRPCError} from '../own-layer/packages/trpc.mjs';
import {reasonLine} from '../mcp/connections.mjs';
import {z} from '../own-layer/packages/zod.mjs';
import {holdsReference} from '../secret-reference.mjs';

const SECRET_FIELDS = [['env'], ['auth', 'headers']];
const fieldOf = (server, [first, second]) => second ? server?.[first]?.[second] : server?.[first];
function referenceValues(server) {
  const values = [];
  if (!server || typeof server !== 'object') return values;
  for (const path of SECRET_FIELDS) {
    const entries = fieldOf(server, path);
    if (!entries || typeof entries !== 'object') continue;
    for (const value of Object.values(entries)) if (holdsReference(value)) values.push(value);
  }
  return values;
}
export function hiddenServer(server) {
  let copy = server;
  for (const path of SECRET_FIELDS) {
    const values = fieldOf(server, path);
    if (!values || typeof values !== 'object') continue;
    const blank = Object.fromEntries(Object.entries(values).map(([key, value]) => [key, holdsReference(value) ? value : '']));
    copy = path.length === 1 ? {...copy, [path[0]]: blank} : {...copy, [path[0]]: {...copy[path[0]], [path[1]]: blank}};
  }
  return copy;
}
/** Settings as a page may see them: every MCP server's secrets hidden. */
export function hiddenSettings(settings) {
  const servers = settings?.mcp?.servers;
  if (!servers) return settings;
  return {...settings, mcp: {...settings.mcp, servers: Object.fromEntries(Object.entries(servers).map(([name, server]) => [name, hiddenServer(server)]))}};
}
/** The server a page sent, with each blank value it sent back taken from the stored server. */
export function keptSecrets(server, stored) {
  let merged = server;
  for (const path of SECRET_FIELDS) {
    const values = fieldOf(server, path), before = fieldOf(stored, path);
    if (!values || !before) continue;
    const kept = Object.fromEntries(Object.entries(values).map(([key, value]) => [key, value === '' && typeof before[key] === 'string' ? before[key] : value]));
    merged = path.length === 1 ? {...merged, [path[0]]: kept} : {...merged, [path[0]]: {...merged[path[0]], [path[1]]: kept}};
  }
  return merged;
}

/** Why a server can't be turned on, in a line a person reads (`reasonLine`). */
export function notConnected(name, message) {
  const reason = reasonLine(message);
  return reason ? `'${name}' didn’t connect: ${reason}` : `Could not load tools from '${name}'.`;
}

export function create({accountProcedure, mcp: m}) {
  const serverInput = m.serverInput;
  const all = accountId => hiddenSettings(m.settings(accountId).getAll());
  return {
    testConnection: accountProcedure.input(z.object({name: m.serverNameSchema, server: m.serverSettingsSchema})).mutation(async ({ctx, input}) => {
      // A test of a saved server sends its secrets blank: they come from the server saved under that name.
      const servers = m.settings(ctx.accountId).get('mcp').servers;
      const stored = Object.hasOwn(servers, input.name) ? servers[input.name] : undefined;
      const manager = new m.McpManager({servers: {[input.name]: {...keptSecrets(input.server, stored), enabled: true}}}, {accountId: ctx.accountId, startupTimeoutMs: m.testTimeoutMs});
      try {
        await manager.testConnection(input.name);
        return {status: 'connected'};
      } finally {
        await manager.shutdown();
      }
    }),
    saveServer: accountProcedure.input(z.object({previousName: m.serverNameSchema.optional(), name: m.serverNameSchema, server: m.serverSettingsSchema, clientSecret: z.string().max(1e4).optional()}))
      .mutation(async ({ctx, input}) => {
        const store = m.settings(ctx.accountId), previousName = input.previousName ?? input.name, servers = store.get('mcp').servers;
        const previous = Object.hasOwn(servers, previousName) ? servers[previousName] : undefined;
        const overwritten = previousName !== input.name && Object.hasOwn(servers, input.name) ? servers[input.name] : undefined;
        const server = keptSecrets(input.server, previous);
        const changed = !!previous && (previousName !== input.name || !m.isEqual(previous, server));
        const needsCheck = server.enabled && (server.transport !== 'streamable-http' || server.auth.type !== 'auto');
        const saved = needsCheck ? {...server, enabled: false} : server;
        let {settings} = await store.setAsync('mcp', mcp => {
          if (changed) {
            delete mcp.inventories[previousName];
            delete mcp.inventories[input.name];
          }
          if (input.previousName && input.previousName !== input.name) delete mcp.servers[input.previousName];
          mcp.servers[input.name] = saved;
          return mcp;
        });
        const kept = new Set(referenceValues(server));
        for (const value of [...referenceValues(previous), ...referenceValues(overwritten)]) if (!kept.has(value)) m.forgetSecret?.(value);
        let credentialError, connection;
        try {
          if (changed) {
            await m.disconnectMcpServer(ctx.accountId, previousName);
            m.forgetMcpConnectionStatus(ctx.accountId, previousName);
          }
          m.forgetMcpConnectionStatus(ctx.accountId, input.name);
          if (input.clientSecret !== undefined && server.transport === 'streamable-http' && server.auth.type === 'auto')
            await m.setMcpClientSecret(ctx.accountId, input.name, input.clientSecret);
        } catch {
          credentialError = 'Saved the server. OAuth credentials still need updating.';
        }
        // The connection check is no credential step: a check that fails says why, as the connection.
        if (needsCheck && !credentialError) {
          try {
            connection = await m.inspectMcpConnection(ctx.accountId, input.name);
          } catch (error) {
            connection = {status: 'invalid_server', message: error instanceof Error ? error.message : 'The server could not be checked.'};
          }
          settings = connection.status === 'connected' ? (await store.setAsync('mcp', mcp => {
            const server = mcp.servers[input.name];
            if (server && m.isEqual(server, saved)) server.enabled = true;
            return mcp;
          })).settings : store.getAll();
        }
        // Secrets the seal could not take (encryption hardening A) were not saved: the server was, and the reply says so.
        const unsaved = m.heldSecrets?.(ctx.accountId).includes(input.name) ? `Saved the server, but not its secret values: ${m.notSavedReason}` : undefined;
        return {settings: hiddenSettings(settings), credentialError: [unsaved, credentialError].filter(Boolean).join(' ') || undefined, connection};
      }),
    deleteServer: accountProcedure.input(serverInput).mutation(async ({ctx, input}) => {
      const store = m.settings(ctx.accountId), servers = store.get('mcp').servers;
      const previous = Object.hasOwn(servers, input.name) ? servers[input.name] : undefined;
      const {settings} = await store.setAsync('mcp', mcp => {
        delete mcp.servers[input.name];
        delete mcp.inventories[input.name];
        return mcp;
      });
      for (const value of referenceValues(previous)) m.forgetSecret?.(value);
      let credentialError;
      try {
        await m.disconnectMcpServer(ctx.accountId, input.name);
        m.forgetMcpConnectionStatus(ctx.accountId, input.name);
      } catch {
        credentialError = 'Deleted the server. Its OAuth credentials still need removal.';
      }
      return {settings: hiddenSettings(settings), credentialError};
    }),
    setEnabled: accountProcedure.input(serverInput.extend({enabled: z.boolean()})).mutation(async ({ctx, input}) => {
      const store = m.settings(ctx.accountId), mcp = store.get('mcp');
      if (!Object.hasOwn(mcp.servers, input.name)) throw new TRPCError({code: 'NOT_FOUND', message: `Unknown MCP server '${input.name}'.`});
      if (!input.enabled) await m.cancelMcpConnection(ctx.accountId, input.name);
      m.forgetMcpConnectionStatus(ctx.accountId, input.name);
      if (input.enabled && !Object.hasOwn(mcp.inventories, input.name)) {
        const connection = await m.inspectMcpConnection(ctx.accountId, input.name);
        if (connection.status !== 'connected' && connection.authStatus !== 'required') {
          // The whole of what the server wrote is the cause, for the log; the row shows it too (connection.details).
          const said = connection.details ?? connection.message, cause = said ? Error(said) : undefined;
          // The person sees the first line; the whole stderr goes to the log for diagnosis.
          m.logger?.warn(`[mcp] '${input.name}' didn’t connect`, {error: connection.details ?? connection.message});
          throw new TRPCError({code: 'PRECONDITION_FAILED', message: notConnected(input.name, connection.message), ...cause ? {cause} : {}});
        }
      }
      return hiddenSettings((await store.setAsync('mcp', current => {
        if (!Object.hasOwn(current.servers, input.name)) throw new TRPCError({code: 'NOT_FOUND', message: `Unknown MCP server '${input.name}'.`});
        const server = current.servers[input.name];
        server.enabled = input.enabled;
        return current;
      })).settings);
    }),
    connect: accountProcedure.input(serverInput).mutation(async ({ctx, input}) => ({connection: await m.connectMcpServer(ctx.accountId, input.name), settings: all(ctx.accountId)})),
    connectionStatus: accountProcedure.input(serverInput).query(({ctx, input}) => m.getMcpConnectionStatus(ctx.accountId, input.name)),
    cancel: accountProcedure.input(serverInput).mutation(async ({ctx, input}) => ({connection: await m.cancelMcpConnection(ctx.accountId, input.name), settings: all(ctx.accountId)})),
    refreshTools: accountProcedure.input(serverInput).mutation(async ({ctx, input}) => ({connection: await m.inspectMcpConnection(ctx.accountId, input.name), settings: all(ctx.accountId)})),
  };
}
