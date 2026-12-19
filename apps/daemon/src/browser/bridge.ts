
export const BRIDGE_CONNECTION_REPLACED_MESSAGE = 'replaced by newer connection';
export const BROWSER_BINDING_REQUIRED_MESSAGE = 'This task is not bound to a browser profile. Open it in Aux browser and try again.';
/** What an extension from before `Aux.resolveBindingWindow` answers; seeing it selects the older way of asking. */
export const RESOLVE_BINDING_UNSUPPORTED_MESSAGE = 'Unsupported command: Aux.resolveBindingWindow';
/** A socket holding more than this unsent is closed when a send asks for backpressure. */
export const BACKPRESSURE_LIMIT_BYTES = 1024 * 1024;

/** A CLI chat that cannot be bound to a browser window; `reason` says why (bridge/binding.mjs words it). Not `code`: the error
 * reaches the CLI as a plain internal error with no app code, as today's (procedure-runs.json, "the CLI and its REPL sessions"). */
export class CliBrowserBindingError extends Error {
  readonly reason: string;
  constructor(reason: string, message?: string) {
    super(message ?? reason);
    this.name = 'CliBrowserBindingError';
    this.reason = reason;
  }
}

/** A WebSocket message (text, ArrayBuffer, a typed array or a list of buffers) as JSON. */
export function parseWsData(data: unknown): unknown {
  if (typeof data === 'string') return JSON.parse(data);
  if (Array.isArray(data)) return JSON.parse(Buffer.concat(data.map(part => Buffer.from(part as Uint8Array))).toString('utf8'));
  if (data instanceof ArrayBuffer) return JSON.parse(Buffer.from(data).toString('utf8'));
  if (ArrayBuffer.isView(data)) return JSON.parse(Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString('utf8'));
  throw new TypeError('A WebSocket message that is not text or bytes');
}

type Socket = {send(data: string): void; close(code?: number, reason?: string): void; readyState?: number; bufferedAmount?: number};
const OPEN = 1;
/** Closes a socket; an error closing it is no one's concern. */
export function safeWebsocketClose(socket: Socket | undefined, code: number | undefined, reason: string | undefined): void {
  try {
    socket?.close(code, reason);
  } catch {
    // Already closing or closed.
  }
}
/** Sends `message` as JSON; false instead of a throw. With `backpressure`, a socket holding more than 1 MB unsent is
 * closed (1013, try again later) and the message is not sent. */
export function safeWebsocketSend(socket: Socket | undefined, message: unknown, options: {backpressure?: boolean} | undefined): boolean {
  if (!socket || (socket.readyState !== undefined && socket.readyState !== OPEN)) return false;
  if (options?.backpressure && (socket.bufferedAmount ?? 0) > BACKPRESSURE_LIMIT_BYTES) {
    safeWebsocketClose(socket, 1013, 'backpressure');
    return false;
  }
  try {
    socket.send(JSON.stringify(message));
    return true;
  } catch {
    return false;
  }
}

export interface BrowserWindow {
  id: number;
  type?: string;
  focused?: boolean;
  incognito?: boolean;
  tabs?: unknown[];
}
export type WindowChoice = {status: 'ok'; windowId: number} | {status: 'no-normal-window' | 'tabs-without-normal-window'; tabCount: number}
  | {status: 'ambiguous-windows'; candidateWindowIds: number[]};

/** The window a chat binds to: a normal, non-incognito window, the last focused one first, then the focused one, then
 * the only one. None: there are tabs elsewhere, or there is nothing. Several and none focused: ambiguous. */
export function selectBindingWindow({windows, lastFocusedWindowId = null, tabCount = 0}: {windows: readonly BrowserWindow[]; lastFocusedWindowId?: number | null; tabCount?: number}): WindowChoice {
  const normal = windows.filter(window => (window.type ?? 'normal') === 'normal' && !window.incognito);
  if (!normal.length) return {status: tabCount > 0 ? 'tabs-without-normal-window' : 'no-normal-window', tabCount};
  const chosen = normal.find(window => window.id === lastFocusedWindowId) ?? normal.find(window => window.focused) ?? (normal.length === 1 ? normal[0] : undefined);
  return chosen ? {status: 'ok', windowId: chosen.id} : {status: 'ambiguous-windows', candidateWindowIds: normal.map(window => window.id)};
}

import {fromRecorded} from '../schemas/bound.ts';
import recordedBridge from './bridge-schemas.json' with {type: 'json'};
import {z as zod, type z} from 'zod';
import {isAllowedExtensionMv3ApiMethod} from './extension-api.ts';

/** Rules today's command schemas have that JSON Schema cannot show (fixtures/aux-daemon/bridge.json `parses`): two
 * strings trimmed before they are checked, `Aux.callExtensionMV3Api` only for the allow-listed methods (section 6), and
 * `Aux.routeBrowserLink` refusing keys it does not name (the others drop them; both print alike in JSON Schema). */
const TRIMMED: Record<string, readonly string[]> = {'Aux.ownsTarget': ['targetId'], 'Aux.searchHistory': ['query']};
const ROUTE_LINK_KEYS = new Set(['operation', 'url', 'profile', 'space']);
/** The raw command, before its schema drops anything: the keys `Aux.routeBrowserLink` refuses, and the trims. */
function commandRules(command: unknown, context?: {addIssue(issue: {code: 'custom'; message: string; path?: PropertyKey[]}): void}, at: PropertyKey[] = []): unknown {
  const {method, params} = (command ?? {}) as {method?: unknown; params?: unknown};
  if (method === 'Aux.routeBrowserLink' && params && typeof params === 'object')
    for (const key of Object.keys(params).filter(name => !ROUTE_LINK_KEYS.has(name))) context?.addIssue({code: 'custom', path: [...at, 'params', key], message: `Unrecognized key: "${key}"`});
  if (typeof method !== 'string' || !params || typeof params !== 'object' || !TRIMMED[method]) return command;
  const trimmed: Record<string, unknown> = {...params as Record<string, unknown>};
  for (const key of TRIMMED[method]!) if (typeof trimmed[key] === 'string') trimmed[key] = (trimmed[key] as string).trim();
  return {...command as object, params: trimmed};
}
const allowedApi = (command: unknown, context: z.RefinementCtx) => {
  const {method, params} = (command ?? {}) as {method?: unknown; params?: {method?: unknown}};
  if (method === 'Aux.callExtensionMV3Api' && typeof params?.method === 'string' && !isAllowedExtensionMv3ApiMethod(params.method))
    context.addIssue({code: 'custom', path: ['params', 'method'], message: `${params.method} is not an allowed extension API method`});
};
const COMMAND_SCHEMAS = new Set(['extensionRequestSchema', 'requestSchema', 'ownsTargetRequestSchema', 'searchHistoryRequestSchema', 'callExtensionMv3ApiRequestSchema', 'routeBrowserLinkRequestSchema']);
function withRules(name: string, schema: z.ZodType): z.ZodType {
  if (COMMAND_SCHEMAS.has(name)) return zod.preprocess((value, context) => commandRules(value, context), schema).superRefine(allowedApi);
  if (name === 'commandRequestSchema' || name === 'runCommandMessageSchema') {
    const field = 'command';
    return zod.preprocess((value, context) => value && typeof value === 'object' && field in value ? {...value, [field]: commandRules((value as Record<string, unknown>)[field], context, [field])} : value, schema)
      .superRefine((value, context) => allowedApi((value as Record<string, unknown> | undefined)?.[field], context));
  }
  return schema;
}
const built = (group: Record<string, unknown>) => {
  const made = new Map<string, z.ZodType>();
  return new Proxy({} as Record<string, z.ZodType>, {
    get: (_target, name) => typeof name !== 'string' || !(name in group) ? undefined : made.get(name) ?? made.set(name, withRules(name, fromRecorded(group[name]))).get(name),
    has: (_target, name) => typeof name === 'string' && name in group,
    ownKeys: () => Object.keys(group),
    getOwnPropertyDescriptor: (_target, name) => typeof name === 'string' && name in group ? {enumerable: true, configurable: true} : undefined,
  });
};
/** The bridge protocol's messages (register, run a command, its reply, ping), each built on first use. */
export const protocol = built(recordedBridge.protocol);
/** Each command's request and response, and `requestSchema` (any command), each built on first use. */
export const commands = built(recordedBridge.commands);

export function bridgeCommands(z: typeof import('zod').z, organization: Record<string, unknown>, recorded: Record<string, unknown> = commands): Record<string, unknown> {
  const agentCursorRequestSchema = z.object({
    method: z.literal('Aux.agentCursor'),
    params: z.object({
      targetId: z.string().min(1),
      kind: z.enum(['move', 'press', 'release', 'click', 'focus', 'type', 'scroll', 'navigate', 'hide', 'suspend', 'resume']),
      x: z.number().finite().optional(),
      y: z.number().finite().optional(),
      button: z.enum(['left', 'right', 'middle']).optional(),
      clickCount: z.number().int().min(1).optional(),
      buttons: z.number().int().min(0).optional(),
      deltaX: z.number().finite().optional(),
      deltaY: z.number().finite().optional(),
      animate: z.boolean().optional(),
    }),
  });
  const audioBrainSeekRequestSchema = z.object({
    method: z.literal('Aux.audioBrainSeek'),
    params: z.object({
      tabId: z.number().int(),
      seconds: z.number().finite(),
      play: z.boolean().optional(),
    }),
  });
  const groupTitle = z.string().trim().min(1).max(64).optional();
  const resolveBindingWindowRequestSchema = z.object({
    method: z.literal('Aux.resolveBindingWindow'),
    params: z.object({spaceId: z.string().min(1).optional(), preferredWindowId: z.number().int().optional()}),
  });
  const listTabsRequestSchema = z.object({
    method: z.literal('Aux.listTabs'),
    params: z.object({
      accountId: z.number().int().nonnegative().optional(),
      groupWindowId: z.number().int().nonnegative().optional(),
      extensionId: z.string().regex(/^[a-p]{32}$/).optional(),
      includeFolders: z.boolean().optional(),
      liveSelection: z.boolean().optional(),
    }),
  });
  const createAgentTabRequestSchema = z.object({
    method: z.literal('Aux.createAgentTab'),
    params: z.object({
      url: z.string().trim().min(1),
      anchorTargetId: z.string().trim().min(1).optional(),
      groupTitle,
    }),
  });
  const ensureTabInAiTabsGroupRequestSchema = z.object({
    method: z.literal('Aux.ensureTabInAiTabsGroup'),
    params: z.object({
      targetId: z.string().trim().min(1),
      groupTitle,
    }),
  });
  const clearAiTabsGroupRequestSchema = z.object({
    method: z.literal('Aux.clearAiTabsGroup'),
    params: z.object({
      keepTargetIds: z.array(z.string().trim().min(1)).optional(),
      groupTitle,
    }),
  });
  const replacements = {resolveBindingWindowRequestSchema, listTabsRequestSchema, createAgentTabRequestSchema, ensureTabInAiTabsGroupRequestSchema, clearAiTabsGroupRequestSchema};
  const extra: Record<string, unknown> = {...organization, agentCursorRequestSchema, audioBrainSeekRequestSchema, ...replacements};
  const prioritized = Object.values(replacements) as import('zod').ZodTypeAny[];
  const own = ['setFirstRestoreStatusRequestSchema', 'getOrganizationSyncStateRequestSchema', 'applyRemoteOrganizationRequestSchema', 'memorySpaceRequestSchema', 'browserSettingRequestSchema', 'agentCursorRequestSchema', 'audioBrainSeekRequestSchema']
    .map(name => extra[name] as import('zod').ZodTypeAny);
  const widened = new Map<string, unknown>();
  const widen = (name: string) => widened.get(name) ?? widened.set(name, z.union([...prioritized, recorded[name] as import('zod').ZodTypeAny, ...own])).get(name);
  return new Proxy({}, {get: (_target, name) => typeof name !== 'string' ? undefined
    : name === 'extensionRequestSchema' || name === 'requestSchema' ? widen(name) : extra[name] ?? recorded[name]});
}

/** Password filling is not offered (plan decision 7; cutover G7): these commands are refused at once, never sent. */
export const NOT_OFFERED_COMMANDS: ReadonlySet<string> = new Set(['Aux.applePasswords.capabilities', 'Aux.applePasswords.getOtps', 'Aux.applePasswords.getPasswords', 'Aux.applePasswords.listLogins',
  'Aux.applePasswords.requestAuth', 'Aux.applePasswords.saveLogin', 'Aux.applePasswords.verifyAuth', 'Aux.clearPasswordManagerGeneratedPasswordRefs', 'Aux.createPasswordManagerGeneratedPasswordRef',
  'Aux.fillPasswordManagerGeneratedPasswordRef', 'Aux.performPasswordManagerAutofill', 'Aux.resolvePasswordManagerGeneratedPasswordRefs']);
export const NOT_OFFERED_MESSAGE = 'Password filling is not offered in Aux.';
/** A command that is not offered, by name or as any `Aux.applePasswords.*` method. */
export const isNotOfferedCommand = (method: string): boolean => NOT_OFFERED_COMMANDS.has(method) || method.startsWith('Aux.applePasswords.');
/** Throws the refusal for a command that is not offered; returns otherwise. The bridge calls it before sending. */
export function refuseNotOffered(command: {method: string}): void {
  if (isNotOfferedCommand(command.method)) throw Object.assign(new Error(NOT_OFFERED_MESSAGE), {code: 'NOT_OFFERED', method: command.method});
}
