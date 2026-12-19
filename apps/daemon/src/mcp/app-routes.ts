import {randomUUID} from 'node:crypto';
import {TRPCError} from '@trpc/server';
import {z} from 'zod';
import {APP_DOCUMENT_BYTES, APP_HTML_TYPE, APP_RESULT_BYTES, appCsp, appResourceOf, mcpVisibility, publicAppResult, receiptOf} from './apps.ts';
import {accessOf, hasPermission, type EffectivePermission} from '../engine/permissions.ts';
import {effectivePermission} from '../engine/toolset.ts';
import {chats} from '../namespaces/chat-stores.ts';
import type {Bindings} from '../bindings.ts';
import type {Daemon} from '../daemon.ts';
import type {Core} from '../trpc/core.ts';
import type {mcpRuntime} from '../namespaces/mcp.ts';

export const appSelector = z.object({sessionId: z.string().min(1).max(128), toolCallId: z.string().min(1).max(512)});
export const appRead = appSelector.extend({uri: z.string().min(1).max(2048).regex(/^[a-z][a-z0-9+.-]*:[^\s]+$/i)});
export const appAction = appSelector.extend({name: z.string().min(1).max(256), arguments: z.record(z.string(), z.unknown())});
export const appDecision = z.object({sessionId: z.string().min(1).max(128), ticket: z.uuid(), allow: z.boolean()});
type Action = z.infer<typeof appAction>;

export function mcpAppRoutes(core: Core, daemon: Daemon, bindings: Bindings, runtime: Awaited<ReturnType<typeof mcpRuntime>>) {
  const store = chats(daemon, bindings);
  const pending = new Map<string, {accountId: number; request: Action; origin: string; expires: number}>();
  const client = (kind: string | undefined) => {
    if (kind !== 'chromium' && kind !== 'agent-manager-extension') throw new TRPCError({code: 'FORBIDDEN', message: 'Open this app from the desktop chat.'});
  };
  const refusal = () => new TRPCError({code: 'NOT_FOUND', message: 'This MCP app is no longer available from its original server.'});

  async function bound(accountId: number, {sessionId, toolCallId}: z.infer<typeof appSelector>) {
    const chat = store.get(accountId, sessionId) as (Parameters<typeof effectivePermission>[0] & {parentId?: string}) | undefined;
    if (!chat || chat.parentId) throw refusal();
    const rows = await store.listAllMessageRows(accountId, sessionId) as {msg: {role?: string; toolCallId?: string; content?: unknown; details?: unknown}}[];
    const result = rows.findLast(row => row.msg.role === 'toolResult' && row.msg.toolCallId === toolCallId);
    const receipt = receiptOf(result?.msg.details);
    if (!receipt) throw refusal();
    const {servers, inventories} = runtime.configured(accountId);
    const configured = Object.hasOwn(servers, receipt.server) && servers[receipt.server];
    if (!configured || !configured.enabled) throw refusal();
    const inventory = Object.hasOwn(inventories, receipt.server) ? inventories[receipt.server] : undefined;
    const tools = inventory?.appProtocol === 1 ? inventory.tools : [];
    const tool = tools.find(candidate => candidate.name === receipt.tool && appResourceOf(candidate) === receipt.resource && mcpVisibility(candidate, 'model'));
    const manager = runtime.forAccount(accountId);
    if (!tool || manager.appOrigin(receipt.server) !== receipt.origin) throw refusal();
    return {chat, manager, receipt, tool, rows};
  }

  function actionAllowed(accountId: number, active: Awaited<ReturnType<typeof bound>>, request: Action) {
    const {chat, receipt} = active;
    const action = runtime.actionTool(accountId, receipt.server, request.name);
    if (!action || !mcpVisibility(action.tool, 'app')) {
      throw new TRPCError({code: 'FORBIDDEN', message: 'The app can only call tools its own server offers to apps.'});
    }
    const input = request.arguments;
    if (Buffer.byteLength(JSON.stringify(input)) > APP_RESULT_BYTES) throw new TRPCError({code: 'PAYLOAD_TOO_LARGE', message: 'This MCP action is too large.'});
    const host = {controlHome: daemon.config.controlHome, taskHome: daemon.config.taskHome, accountRoot: daemon.data.paths.accountTaskRoot(accountId),
      accountPermission: bindings.settings(accountId).get('permission') as never};
    const effective = effectivePermission(chat, host);
    const readOnly = accessOf(chat) === 'read-only';
    const permission: EffectivePermission = readOnly ? {...effective, rules: {...effective.rules, default: 'deny'}} : effective;
    const verdict = hasPermission(permission, {type: 'tool', tool: action.name, args: input});
    if (verdict === 'deny' || (readOnly && verdict !== 'allow')) {
      throw new TRPCError({code: 'FORBIDDEN', message: 'This chat’s access settings do not allow that MCP action.'});
    }
  }

  return {
    open: core.accountProcedure.input(appSelector).query(async ({ctx, input}) => {
      client(ctx.clientKind);
      const {manager, receipt, tool, rows} = await bound(ctx.accountId, input);
      const args = rows.flatMap(({msg}) => msg.role === 'assistant' && Array.isArray(msg.content) ? msg.content : [])
        .findLast(item => item?.type === 'toolCall' && item.id === input.toolCallId)?.arguments;
      const toolInput = args && typeof args === 'object' && Buffer.byteLength(JSON.stringify(args)) <= APP_RESULT_BYTES ? args as Record<string, unknown> : {};
      const resource = await manager.readResource(receipt.server, receipt.resource).catch(() => { throw refusal(); });
      const document = resource.contents.find((entry: {uri: string; mimeType?: string}) => entry.uri === receipt.resource && entry.mimeType?.replace(/\s/g, '').toLowerCase() === APP_HTML_TYPE);
      const html = document?.text ?? (document?.blob && Buffer.from(document.blob, 'base64').toString('utf8'));
      if (!html || Buffer.byteLength(html) > APP_DOCUMENT_BYTES) throw refusal();
      // The resource's own declared origins (MCP Apps `_meta.ui.csp`): a client adds exactly these https origins to the
      // app's policy, for its images, fonts and calls. Anything that isn't a plain https origin is left out.
      const csp = appCsp((document as {_meta?: unknown} | undefined)?._meta);
      return {server: receipt.server, title: receipt.title, resource: receipt.resource, html, input: toolInput, result: receipt.result,
        tool: {name: tool.name, inputSchema: tool.inputSchema}, ...csp ? {csp} : {}};
    }),
    read: core.accountProcedure.input(appRead).query(async ({ctx, input}) => {
      client(ctx.clientKind);
      const {manager, receipt} = await bound(ctx.accountId, input);
      const response = await manager.readResource(receipt.server, input.uri).catch(() => { throw refusal(); });
      const resource = response.contents.find((entry: {uri: string}) => entry.uri === input.uri);
      if (!resource) throw refusal();
      const {uri, mimeType, text, blob} = resource;
      const contents = text !== undefined ? {uri, mimeType, text} : {uri, mimeType, blob};
      if (Buffer.byteLength(JSON.stringify(contents)) > APP_DOCUMENT_BYTES) throw new TRPCError({code: 'PAYLOAD_TOO_LARGE', message: 'This MCP resource is too large.'});
      return {contents: [contents]};
    }),
    prepare: core.accountProcedure.input(appAction).mutation(async ({ctx, input}) => {
      client(ctx.clientKind);
      const active = await bound(ctx.accountId, input);
      actionAllowed(ctx.accountId, active, input);
      const now = Date.now();
      for (const [key, value] of pending) if (value.expires <= now) pending.delete(key);
      if (pending.size >= 128) throw new TRPCError({code: 'TOO_MANY_REQUESTS', message: 'Too many MCP actions are waiting for approval.'});
      const ticket = randomUUID();
      pending.set(ticket, {accountId: ctx.accountId, request: input, origin: active.receipt.origin, expires: now + 120_000});
      return {ticket, server: active.receipt.server, name: input.name, arguments: input.arguments};
    }),
    decide: core.accountProcedure.input(appDecision).mutation(async ({ctx, input}) => {
      client(ctx.clientKind);
      const action = pending.get(input.ticket);
      if (!action || action.accountId !== ctx.accountId || action.request.sessionId !== input.sessionId || action.expires <= Date.now()) throw refusal();
      pending.delete(input.ticket);
      if (!input.allow) return {denied: true};
      const active = await bound(ctx.accountId, action.request);
      if (active.receipt.origin !== action.origin) throw refusal();
      actionAllowed(ctx.accountId, active, action.request);
      const result = await active.manager.callTool(active.receipt.server, action.request.name, action.request.arguments).catch(() => {
        throw new TRPCError({code: 'BAD_GATEWAY', message: 'The MCP server did not complete the approved action.'});
      });
      return publicAppResult(result) ?? {isError: true, content: [{type: 'text', text: 'The MCP response was too large.'}]};
    }),
  };
}
