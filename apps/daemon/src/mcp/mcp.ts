import type {ChildProcess} from 'node:child_process';
import {EventEmitter} from 'node:events';
import {userInfo} from 'node:os';
import {PassThrough} from 'node:stream';
import type {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {UnauthorizedError, type OAuthClientProvider} from '@modelcontextprotocol/sdk/client/auth.js';
import {getDefaultEnvironment, StdioClientTransport, type StdioServerParameters} from '@modelcontextprotocol/sdk/client/stdio.js';
import {SSEClientTransport, SseError} from '@modelcontextprotocol/sdk/client/sse.js';
import {StreamableHTTPClientTransport, StreamableHTTPError} from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import {ErrorCode, McpError, type CallToolResult, type CreateMessageRequest, type CreateMessageResult, type ElicitRequest, type ElicitResult, type Prompt as McpPrompt, type Resource as McpResource, type ResourceTemplate as McpResourceTemplate, type Tool as McpTool} from '@modelcontextprotocol/sdk/types.js';
import {Type} from 'typebox';
import {LOGIN_PATH_ARGS, loginPathOf} from '../provider-cli/login-path.mjs';
import {holdsReference, SecretReferenceError} from '../secret-references.ts';
import {isSealed} from '../data/state-seal.ts';
import {accessOf} from '../engine/permissions.ts';
import {APP_TOO_LARGE, appResourceOf, makeAppReceipt, mcpVisibility} from './apps.ts';
import {createMcpBackoff, createMcpConnectionPool, createMcpSchemaCache, mcpConfigHash} from './resilience.ts';
import {isAllowedMcpUrl} from './url.ts';
export {createMcpBackoff, createMcpConnectionPool, createMcpSchemaCache, mcpConfigHash};

/** A server has two minutes to start (an `npx` or `uvx` server downloads itself on its first run) and a call 30 minutes
 * from the last progress it reports (a long query or build): Stop ends any call sooner. */
export const DEFAULT_STARTUP_TIMEOUT_MS = 120_000, DEFAULT_TOOL_TIMEOUT_MS = 30 * 60_000, MCP_TOOL_LIST_TOTAL_TIMEOUT_MS = 180_000,
  MCP_CONNECTION_TEST_TIMEOUT_MS = 10_000, OAUTH_FLOW_TTL_MS = 600_000;
export const MCP_TOOL_NAME_LIMIT = 64;

/** A server could not be reached or would not answer; the chat's tool result offers Settings. */
export class McpConnectionError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'McpConnectionError';
  }
}
/** A local server that failed to start, with what it printed before failing as the message. */
export class McpStdioConnectionError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'McpStdioConnectionError';
  }
}

export type McpServer =
  | {enabled: boolean; transport: 'stdio'; command: string; args?: string[]; env?: Record<string, string>}
  | {enabled: boolean; transport: 'streamable-http'; url: string; auth: {type: 'auto'; clientId?: string} | {type: 'none'} | {type: 'headers'; headers: Record<string, string>}};

export interface McpHost {
  /** Starts a local server's process (Aux's supervised launcher). It must be a child with piped stdin, stdout and stderr. */
  spawn?: (command: string, args: string[], options: {env: Record<string, string>; cwd?: string}) => ChildProcess;
  /** The login shell's PATH, which a local server named without a folder is started with (Aux's `userLoginPath`, a promise). */
  loginShellPath?: () => string | undefined | Promise<string | undefined>;
  /** The OAuth provider for a server with `auth: auto`, its tokens in the account's secret storage. */
  authProvider?: (accountId: number | undefined, serverName: string, server: McpServer) => OAuthClientProvider;
  /** Fetch for a remote server under the MCP transport's cancellation and deadlines. */
  fetch?: typeof fetch;
  /** An env or header value holding a 1Password reference, read as the server starts (secret-references.ts). */
  resolveSecret?: (value: string) => Promise<string>;
  /** Batch resolver for multiple env/header values holding 1Password references (single Touch ID prompt via `op inject`). */
  resolveSecrets?: (values: Record<string, string>) => Promise<Record<string, string>>;
}
const host: McpHost = {};

type Launch = (file: string, args: string[], options: {cwd: string; env: Record<string, string>; onStdout(chunk: Buffer): void; onStderr(chunk: Buffer): void; stdin?: 'ignore' | 'pipe'}) => {
  done: Promise<{exitCode: number | null; signal: string | null}>; kill(signal: 'SIGTERM' | 'SIGKILL'): void; stdin?: NodeJS.WritableStream};
/** A program started by the daemon's launcher, shaped as the child process the SDK's stdio transport drives: its three
 * streams, `spawn`, `error` and `close`, `exitCode` and `kill` (which signals the program's whole group). */
function launchedChild(launch: Launch, command: string, args: string[], {env, cwd}: {env: Record<string, string>; cwd?: string}): ChildProcess {
  const child = new EventEmitter() as EventEmitter & {stdin: NodeJS.WritableStream | null; stdout: PassThrough; stderr: PassThrough; exitCode: number | null; kill(signal?: NodeJS.Signals): boolean};
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.exitCode = null;
  try {
    const launched = launch(command, args, {cwd: cwd ?? '/', env, onStdout: chunk => child.stdout.write(chunk), onStderr: chunk => child.stderr.write(chunk), stdin: 'pipe'});
    child.stdin = launched.stdin ?? null;
    child.kill = signal => {
      launched.kill(signal === 'SIGKILL' ? 'SIGKILL' : 'SIGTERM');
      return true;
    };
    launched.done.then(({exitCode}) => {
      child.exitCode = exitCode ?? 1;
      child.stdout.end();
      child.stderr.end();
      child.emit('close', exitCode);
    }, error => child.emit('error', error));
    setImmediate(() => child.emit('spawn'));
  } catch (error) {
    child.stdin = null;
    child.kill = () => false;
    setImmediate(() => child.emit('error', error));
  }
  return child as unknown as ChildProcess;
}
/** The PATH the account's login shell gives (what Terminal would start with), asked through the launcher and read as
 * the CLI detector reads it (provider-cli/login-path.mjs: relative entries dropped, the rest kept); undefined when it
 * cannot be read within 8 s. */
async function loginShellPathWith(launch: Launch): Promise<string | undefined> {
  let shell: string | undefined;
  try {
    shell = userInfo().shell ?? undefined;
  } catch {}
  if (!shell?.startsWith('/')) return undefined;
  let printed = '';
  const launched = launch(shell, [...LOGIN_PATH_ARGS], {cwd: '/', env: {HOME: userInfo().homedir}, onStdout: chunk => { printed += chunk; }, onStderr: () => {}});
  const timer = setTimeout(() => launched.kill('SIGKILL'), 8_000);
  try {
    await launched.done;
  } finally {
    clearTimeout(timer);
  }
  return loginPathOf(printed) ?? undefined;
}
/** What the host supplies when the daemon starts programs through a launcher (Aux's supervised launcher in the product,
 * where a direct start is refused): local servers and the login shell's PATH both go through it. */
export const launcherHost = (launch: Launch): Pick<McpHost, 'spawn' | 'loginShellPath'> => ({
  spawn: (command, args, options) => launchedChild(launch, command, args, options),
  loginShellPath: launcherLoginPath(launch),
});

const loginPaths = new WeakMap<Launch, () => Promise<string | undefined>>();
function launcherLoginPath(launch: Launch): () => Promise<string | undefined> {
  let read = loginPaths.get(launch);
  if (!read) loginPaths.set(launch, read = shareLoginPath(() => loginShellPathWith(launch)));
  return read;
}

/** The login shell's PATH, served stale-while-revalidate: only the very first read is waited on (bounded by the read's own
 * kill), and after that a caller gets the last good PATH at once while a recheck runs behind it, every minute, or every
 * five seconds while the shell gives none. Concurrent callers share one login shell; a shell that fails or hangs never
 * holds a later caller, who gets the last good PATH or, with none yet, undefined (the caller's own PATH stands). */
function shareLoginPath(read: () => Promise<string | null | undefined>): () => Promise<string | undefined> {
  let known: string | undefined, first: Promise<void> | undefined, refreshing: Promise<void> | undefined, expiresAt = 0;
  const refresh = () => refreshing ??= Promise.resolve().then(read).then(path => {
    if (path) known = path;
    expiresAt = Date.now() + (path ? 60_000 : 5_000);
  }, () => { expiresAt = Date.now() + 5_000; }).finally(() => { refreshing = undefined; });
  return async () => {
    if (Date.now() >= expiresAt) {
      const running = refresh();
      first ??= running;
    }
    await first;
    return known;
  };
}

/** The provider-CLI layer's process rules (entry-hooks.md B2): a local server starts through its supervised launch,
 * with the login shell's PATH for commands resolved by name. */
export function processHost(supervisor: {launchMcp(command: string, args: string[], options: object): ChildProcess; userLoginPath(): Promise<string | null>}): Pick<McpHost, 'spawn' | 'loginShellPath'> {
  const loginShellPath = shareLoginPath(() => supervisor.userLoginPath());
  return {
    spawn: (command, args, options) => supervisor.launchMcp(command, args, {...options, stdio: ['pipe', 'pipe', 'pipe']}),
    loginShellPath,
  };
}
export function configureMcpHost(settings: McpHost): void {
  Object.assign(host, settings);
}

/** `mcp__<server>__<tool>`, characters a model provider refuses as `_`, cut to 64 with any suffix kept whole. */
export function getAgentToolName(server: string, tool: string, suffix = ''): string {
  const name = `mcp__${server}__${tool}`.replace(/[^A-Za-z0-9_-]/g, '_');
  return name.slice(0, MCP_TOOL_NAME_LIMIT - suffix.length) + suffix;
}

export type McpFailure = {type: 'authentication_required' | 'unreachable' | 'timeout' | 'invalid_server'; message: string};
export const MCP_FAILURE_MESSAGES = Object.freeze({authentication_required: 'This server requires authentication.', timeout: 'The connection timed out.',
  unreachable: 'The MCP server could not be reached.', invalid_server: 'The endpoint did not complete a valid MCP handshake.'});
const text = (error: unknown) => error instanceof Error ? error.message : String(error);
const KNOWN_CLASSES: readonly [new (...args: never[]) => Error, string][] = [[UnauthorizedError, 'UnauthorizedError'], [StreamableHTTPError, 'StreamableHTTPError'], [SseError, 'SseError'], [McpError, 'McpError'],
  [McpStdioConnectionError, 'McpStdioConnectionError'], [McpConnectionError, 'McpConnectionError']];
const KNOWN_NAMES = new Set(KNOWN_CLASSES.map(([, name]) => name));
const classOf = (error: unknown) => {
  for (const [known, name] of KNOWN_CLASSES) if (error instanceof known) return name;
  for (let proto = error && typeof error === 'object' ? Object.getPrototypeOf(error) : null; proto && proto !== Error.prototype; proto = Object.getPrototypeOf(proto)) {
    const name = (proto.constructor as {name?: string} | undefined)?.name;
    if (name && KNOWN_NAMES.has(name)) return name;
  }
  const own = (error as {name?: unknown} | null)?.name;
  return typeof own === 'string' && KNOWN_NAMES.has(own) ? own : undefined;
};

export function classifyMcpConnectionFailure(error: unknown): McpFailure {
  // A reference that could not be read says why in its own words, which may name a timeout or the network.
  if (error instanceof SecretReferenceError) return {type: 'invalid_server', message: error.message};
  const kind = classOf(error), status = (error as {code?: unknown} | null)?.code;
  if (kind === 'UnauthorizedError' || (kind === 'StreamableHTTPError' || kind === 'SseError') && (status === 401 || status === 403)) return {type: 'authentication_required', message: MCP_FAILURE_MESSAGES.authentication_required};
  const words = [text(error), error instanceof Error && error.cause !== undefined ? text(error.cause) : ''].join(' ').toLowerCase();
  if (/timeout|timed out|aborterror/.test(words)) return {type: 'timeout', message: MCP_FAILURE_MESSAGES.timeout};
  if (/fetch failed|econnrefused|enotfound|eai_again|network|socket/.test(words)) return {type: 'unreachable', message: MCP_FAILURE_MESSAGES.unreachable};
  if (kind === 'McpStdioConnectionError') return {type: 'invalid_server', message: text(error)};
  return {type: 'invalid_server', message: MCP_FAILURE_MESSAGES.invalid_server};
}

/** A local server started by the host's launcher instead of the SDK's own spawn; everything else is the SDK's. */
class LaunchedStdioTransport extends StdioClientTransport {
  readonly #params: StdioServerParameters;
  constructor(params: StdioServerParameters) {
    super(params);
    this.#params = params;
  }

  override async start(): Promise<void> {
    // The SDK's fields, read as its start() reads them (pinned at 1.32.1).
    const self = this as unknown as {_process: ChildProcess | undefined; _readBuffer: {append(chunk: Buffer): void}; _stderrStream: NodeJS.WritableStream | null; processReadBuffer(): void};
    if (self._process) throw Error('The stdio transport is already running. Client.connect() starts it for you.');
    const child = host.spawn!(this.#params.command, this.#params.args ?? [], {env: this.#params.env ?? {}, ...this.#params.cwd ? {cwd: this.#params.cwd} : {}});
    self._process = child;
    await new Promise<void>((resolve, reject) => {
      child.on('error', error => {
        reject(error);
        this.onerror?.(error);
      });
      child.on('spawn', resolve);
      child.on('close', () => {
        self._process = undefined;
        this.onclose?.();
      });
      child.stdin?.on('error', error => this.onerror?.(error));
      child.stdout?.on('data', (chunk: Buffer) => {
        try {
          self._readBuffer.append(chunk);
          self.processReadBuffer();
        } catch (error) {
          this.onerror?.(error as Error);
          this.close().catch(() => {});
        }
      });
      child.stdout?.on('error', error => this.onerror?.(error));
      if (self._stderrStream && child.stderr) child.stderr.pipe(self._stderrStream);
    });
  }
}

/** Each value with its 1Password reference read in its place (a stored value holds the reference, never the secret). A value
 * still sealed did not open (data/settings-seal.ts: sealed under another Mac's key, or damaged): never sent. */
async function resolved(values: Record<string, string>): Promise<Record<string, string>> {
  const unopened = Object.keys(values).find(key => isSealed(values[key]));
  if (unopened) throw new McpConnectionError(`The saved value of ${unopened} couldn’t be read on this Mac. Enter it again in Settings › MCP.`);
  const refs = Object.values(values).filter(holdsReference);
  if (!refs.length) return values;
  if (refs.length >= 2 && host.resolveSecrets) return host.resolveSecrets(values);
  if (!host.resolveSecret) throw new McpConnectionError('A 1Password reference can only be read inside Aux.');
  return Object.fromEntries(await Promise.all(Object.entries(values).map(async ([key, value]) => [key, holdsReference(value) ? await host.resolveSecret!(value) : value] as const)));
}

/** Whether a Streamable HTTP connect failure (HTTP 404 or 405) should fall back to legacy SSE transport. */
export function isStreamableHttpFallbackError(error: unknown): boolean {
  const kind = classOf(error);
  const status = (error as {code?: unknown} | null)?.code;
  if (kind === 'StreamableHTTPError' && (status === 404 || status === 405)) return true;
  if (error instanceof Error && /\b(?:404|405)\b/.test(error.message) && /streamable|method not allowed|not found/i.test(error.message)) return true;
  return false;
}

/** The transport for a server's settings: a local process speaking over stdio (its stderr piped, so what it prints
 * before failing is kept), or streamable HTTP (or legacy SSE fallback on 404/405) with its authentication. A remote
 * server is HTTPS, or HTTP on this Mac or the person's own network (`isAllowedMcpUrl`).
 * Env and header values holding a 1Password reference are read now, as the server starts.
 * Note: keep the default parameter `options = {}` so `createTransport.length === 3` (S212 contract). */
export async function createTransport(
  name: string,
  server: McpServer,
  accountId: number | undefined,
  options: {legacySse?: boolean} = {},
): Promise<StdioClientTransport | StreamableHTTPClientTransport | SSEClientTransport> {
  if (server.transport === 'stdio') {
    // As today's: a command named without a folder is looked up on the login shell's PATH, awaited before each start;
    // a command given as a path keeps the environment it is given.
    const path = server.command.includes('/') ? undefined : await host.loginShellPath?.();
    const params: StdioServerParameters = {command: server.command, args: server.args ?? [], env: {...getDefaultEnvironment(), ...path ? {PATH: path} : {}, ...await resolved(server.env ?? {})}, stderr: 'pipe'};
    return host.spawn ? new LaunchedStdioTransport(params) : new StdioClientTransport(params);
  }
  const url = new URL(server.url);
  if (!isAllowedMcpUrl(url)) throw new McpConnectionError(`MCP server '${name}' must use HTTPS, or HTTP on this Mac or your own network.`);
  const fetchFn = host.fetch ? {fetch: host.fetch} : {};
  if (options.legacySse) {
    if (server.auth.type === 'headers') {
      const headers = await resolved(server.auth.headers);
      const baseFetch = host.fetch ?? globalThis.fetch;
      return new SSEClientTransport(url, {
        requestInit: {headers},
        eventSourceInit: {fetch: (input, init) => baseFetch(input as never, {...init, headers: {...Object.fromEntries(new Headers(init?.headers).entries()), ...headers}})},
        ...fetchFn,
      });
    }
    if (server.auth.type === 'none') return new SSEClientTransport(url, fetchFn);
    if (!host.authProvider) throw new McpConnectionError(`MCP server '${name}' signs in with OAuth, which needs Aux's secret storage.`);
    if (!name) throw new McpConnectionError('An MCP server needs a non-empty name.');
    return new SSEClientTransport(url, {authProvider: host.authProvider(accountId, name, server), ...fetchFn});
  }
  if (server.auth.type === 'headers') return new StreamableHTTPClientTransport(url, {requestInit: {headers: await resolved(server.auth.headers)}, ...fetchFn});
  if (server.auth.type === 'none') return new StreamableHTTPClientTransport(url, fetchFn);
  if (!host.authProvider) throw new McpConnectionError(`MCP server '${name}' signs in with OAuth, which needs Aux's secret storage.`);
  if (!name) throw new McpConnectionError('An MCP server needs a non-empty name.');
  return new StreamableHTTPClientTransport(url, {authProvider: host.authProvider(accountId, name, server), ...fetchFn});
}

const isMethodNotFound = (error: unknown) =>
  classOf(error) === 'McpError' && (error as {code?: unknown}).code === ErrorCode.MethodNotFound;

/** A new page is progress. A repeated cursor means the server cannot finish the list. */
export async function listAllMcpTools(client: Pick<Client, 'listTools'>, timeout: number): Promise<McpTool[]> {
  const tools: McpTool[] = [], seen = new Set<string>();
  let cursor: string | undefined;
  for (;;) {
    const listed = await client.listTools(cursor === undefined ? undefined : {cursor}, {timeout});
    for (const tool of listed.tools) tools.push(tool);
    cursor = listed.nextCursor;
    if (cursor === undefined) return tools;
    if (seen.has(cursor)) throw new McpError(ErrorCode.InvalidRequest, 'The server repeated a cursor while listing its tools.');
    seen.add(cursor);
  }
}

export async function listAllMcpResources(client: Pick<Client, 'listResources' | 'getServerCapabilities'>, timeout: number): Promise<McpResource[]> {
  const caps = typeof client.getServerCapabilities === 'function' ? client.getServerCapabilities() : undefined;
  if (caps && !caps.resources) return [];
  const resources: McpResource[] = [], seen = new Set<string>();
  let cursor: string | undefined;
  for (;;) {
    let listed;
    try {
      listed = await client.listResources(cursor === undefined ? undefined : {cursor}, {timeout});
    } catch (error) {
      if (isMethodNotFound(error)) return resources;
      throw error;
    }
    for (const resource of listed.resources ?? []) resources.push(resource);
    cursor = listed.nextCursor;
    if (cursor === undefined) return resources;
    if (seen.has(cursor)) throw new McpError(ErrorCode.InvalidRequest, 'The server repeated a cursor while listing its resources.');
    seen.add(cursor);
  }
}

export async function listAllMcpResourceTemplates(client: Pick<Client, 'listResourceTemplates' | 'getServerCapabilities'>, timeout: number): Promise<McpResourceTemplate[]> {
  const caps = typeof client.getServerCapabilities === 'function' ? client.getServerCapabilities() : undefined;
  if (caps && !caps.resources) return [];
  const templates: McpResourceTemplate[] = [], seen = new Set<string>();
  let cursor: string | undefined;
  for (;;) {
    let listed;
    try {
      listed = await client.listResourceTemplates(cursor === undefined ? undefined : {cursor}, {timeout});
    } catch (error) {
      if (isMethodNotFound(error)) return templates;
      throw error;
    }
    for (const template of listed.resourceTemplates ?? []) templates.push(template);
    cursor = listed.nextCursor;
    if (cursor === undefined) return templates;
    if (seen.has(cursor)) throw new McpError(ErrorCode.InvalidRequest, 'The server repeated a cursor while listing its resource templates.');
    seen.add(cursor);
  }
}

export async function listAllMcpPrompts(client: Pick<Client, 'listPrompts' | 'getServerCapabilities'>, timeout: number): Promise<McpPrompt[]> {
  const caps = typeof client.getServerCapabilities === 'function' ? client.getServerCapabilities() : undefined;
  if (caps && !caps.prompts) return [];
  const prompts: McpPrompt[] = [], seen = new Set<string>();
  let cursor: string | undefined;
  for (;;) {
    let listed;
    try {
      listed = await client.listPrompts(cursor === undefined ? undefined : {cursor}, {timeout});
    } catch (error) {
      if (isMethodNotFound(error)) return prompts;
      throw error;
    }
    for (const prompt of listed.prompts ?? []) prompts.push(prompt);
    cursor = listed.nextCursor;
    if (cursor === undefined) return prompts;
    if (seen.has(cursor)) throw new McpError(ErrorCode.InvalidRequest, 'The server repeated a cursor while listing its prompts.');
    seen.add(cursor);
  }
}

export type AgentContent = {type: 'text'; text: string} | {type: 'image'; data: string; mimeType: string};

const approxBase64Bytes = (data: string | undefined) => {
  if (!data) return 0;
  const trimmed = data.trim().replace(/=+$/, '');
  return Math.floor((trimmed.length * 3) / 4);
};

/** Keep the tool's parts (text, image, audio, embedded resource, resource_link) and any structured data for the engine's shared result budget. */
export async function mcpResultToAgentContent(result: CallToolResult | {toolResult: unknown}): Promise<AgentContent[]> {
  if ('toolResult' in result) return [{type: 'text', text: JSON.stringify(result.toolResult)}];
  const parts = (result.content ?? []).map((part): AgentContent => {
    if (part.type === 'text') return {type: 'text', text: part.text};
    if (part.type === 'image') return {type: 'image', data: part.data, mimeType: part.mimeType};
    if (part.type === 'audio') {
      const mime = (part as {mimeType?: string}).mimeType || 'audio/unknown';
      const bytes = approxBase64Bytes((part as {data?: string}).data);
      return {type: 'text', text: `[Audio: ${mime}, ${bytes} bytes]`};
    }
    if (part.type === 'resource') {
      const res = (part as {resource?: {uri?: string; mimeType?: string; text?: string; blob?: string}}).resource;
      const uri = res?.uri ?? 'unknown';
      const mime = res?.mimeType;
      if (typeof res?.text === 'string') {
        return {type: 'text', text: `[Resource: ${uri}${mime ? ` (${mime})` : ''}]\n${res.text}`};
      }
      if (typeof res?.blob === 'string') {
        if (mime?.startsWith('image/')) return {type: 'image', data: res.blob, mimeType: mime};
        return {type: 'text', text: `[Resource: ${uri} (${mime || 'application/octet-stream'}, ${approxBase64Bytes(res.blob)} bytes)]`};
      }
      return {type: 'text', text: `[Resource: ${uri}]`};
    }
    if (part.type === 'resource_link') {
      const link = part as {uri?: string; name?: string; title?: string; description?: string; mimeType?: string};
      const label = link.title || link.name || link.uri || 'resource';
      const uri = link.uri ?? '';
      const meta = [link.mimeType, link.description].filter(Boolean).join(' — ');
      return {type: 'text', text: `[Resource link: ${label}${uri && uri !== label ? ` (${uri})` : ''}${meta ? ` · ${meta}` : ''}]`};
    }
    return {type: 'text', text: JSON.stringify(part)};
  });
  if (result.structuredContent !== undefined) {
    const data = JSON.stringify(result.structuredContent);
    if (!parts.some(part => part.type === 'text' && part.text === data)) parts.push({type: 'text', text: data});
  }
  return parts;
}

/** Recursively unescape `\_` in JSON Schema `pattern` fields (some MCP servers escape `_` which model providers reject). */
export function unescapeSchemaPatterns(node: unknown, seen = new WeakSet<object>()): void {
  if (!node || typeof node !== 'object') return;
  if (seen.has(node)) return;
  seen.add(node);
  if (Array.isArray(node)) {
    for (const item of node) unescapeSchemaPatterns(item, seen);
    return;
  }
  const obj = node as Record<string, unknown>;
  if (typeof obj.pattern === 'string') {
    obj.pattern = obj.pattern.replace(/\\\\|\\_/g, match => match === '\\_' ? '_' : match);
  }
  for (const mapKey of ['properties', 'patternProperties', '$defs', 'definitions', 'dependentSchemas']) {
    const map = obj[mapKey];
    if (map && typeof map === 'object' && !Array.isArray(map)) {
      for (const child of Object.values(map as Record<string, unknown>)) unescapeSchemaPatterns(child, seen);
    }
  }
  for (const singleKey of ['items', 'additionalProperties', 'not', 'if', 'then', 'else', 'contains', 'propertyNames']) {
    if (obj[singleKey] && typeof obj[singleKey] === 'object') unescapeSchemaPatterns(obj[singleKey], seen);
  }
  for (const listKey of ['anyOf', 'oneOf', 'allOf', 'prefixItems']) {
    if (Array.isArray(obj[listKey])) {
      for (const child of obj[listKey] as unknown[]) unescapeSchemaPatterns(child, seen);
    }
  }
}

export interface McpProgressNotification {
  progress?: number;
  total?: number;
  message?: string;
}

export interface McpElicitationQuestion {
  key: string;
  header: string;
  question: string;
  options: Array<{label: string; description?: string}>;
  multiple?: boolean;
  secret?: boolean;
  schemaType?: string;
  enumValues?: unknown[];
  required?: boolean;
}

/** Convert an MCP `elicitation/create` request into Aux `ask-user-question` card questions. */
export function mcpElicitationToQuestions(server: string, params: ElicitRequest['params']): {
  mode: 'form' | 'url';
  questions: McpElicitationQuestion[];
  mcpElicitation: {server: string; mode: 'form' | 'url'; message?: string; url?: string};
} {
  const mode: 'form' | 'url' = (params as {mode?: string}).mode === 'url' ? 'url' : 'form';
  const message = typeof params.message === 'string' ? params.message : '';
  if (mode === 'url') {
    const url = typeof (params as {url?: unknown}).url === 'string' ? (params as {url: string}).url : '';
    const elicitationId = typeof (params as {elicitationId?: unknown}).elicitationId === 'string' ? (params as {elicitationId: string}).elicitationId : undefined;
    return {
      mode: 'url',
      questions: [{
        key: '__url__',
        header: server.slice(0, 30),
        question: [message || `${server} needs you to complete a step in your browser.`, url].filter(Boolean).join('\n\n'),
        options: [{label: 'Continue', description: 'I completed this step'}, {label: 'Decline', description: 'Cancel this request'}],
      }],
      mcpElicitation: {server, mode: 'url', ...(message ? {message} : {}), ...(url ? {url} : {}), ...(elicitationId ? {elicitationId} : {})},
    };
  }
  const schema = (params as {requestedSchema?: {properties?: Record<string, Record<string, unknown>>; required?: string[]}}).requestedSchema;
  const required = new Set(Array.isArray(schema?.required) ? schema.required : []);
  const entries = Object.entries(schema?.properties ?? {});
  const questions: McpElicitationQuestion[] = entries.map(([key, prop]) => {
    const title = typeof prop?.title === 'string' && prop.title ? prop.title : key;
    const desc = typeof prop?.description === 'string' ? prop.description : '';
    const schemaType = typeof prop?.type === 'string' ? prop.type : 'string';
    const rawEnum = Array.isArray(prop?.enum) ? prop.enum
      : Array.isArray((prop?.items as {enum?: unknown[]} | undefined)?.enum) ? (prop.items as {enum: unknown[]}).enum
      : Array.isArray(prop?.oneOf) ? (prop.oneOf as Array<{const?: unknown; title?: string}>).map(o => o?.const).filter(v => v !== undefined)
      : undefined;
    const enumNames = Array.isArray(prop?.enumNames) ? prop.enumNames as string[]
      : Array.isArray(prop?.oneOf) ? (prop.oneOf as Array<{title?: string; const?: unknown}>).map(o => String(o?.title ?? o?.const ?? ''))
      : undefined;
    let options: Array<{label: string; description?: string}> = [];
    if (schemaType === 'boolean') {
      options = [{label: 'Yes'}, {label: 'No'}];
    } else if (rawEnum?.length) {
      options = rawEnum.map((val, i) => ({label: enumNames?.[i] ?? String(val)}));
    }
    const promptText = [message && entries.length === 1 ? message : '', title, desc].filter(Boolean).join(' — ');
    return {
      key,
      header: title.slice(0, 30),
      question: promptText || key,
      options,
      ...(schemaType === 'array' ? {multiple: true} : {}),
      ...(prop?.format === 'password' || prop?.writeOnly === true ? {secret: true} : {}),
      schemaType,
      ...(rawEnum ? {enumValues: rawEnum} : {}),
      required: required.has(key),
    };
  });
  if (!questions.length) {
    questions.push({
      key: '__confirm__',
      header: server.slice(0, 30),
      question: message || `${server} requested confirmation.`,
      options: [{label: 'Accept'}, {label: 'Decline'}],
    });
  }
  return {
    mode: 'form',
    questions,
    mcpElicitation: {server, mode: 'form', ...(message ? {message} : {})},
  };
}

/** Convert Aux `ask-user-question` card answers back into an MCP `ElicitResult`. */
export function mcpElicitationAnswersToResult(
  mode: 'form' | 'url',
  questions: readonly McpElicitationQuestion[],
  response: {answers?: Array<{answer?: string; selectedIndices?: number[]}>; cancelled?: boolean; declined?: boolean} | undefined,
): ElicitResult {
  if (!response || response.cancelled) return {action: 'cancel'};
  if (response.declined || !Array.isArray(response.answers)) return {action: 'decline'};
  if (mode === 'url') {
    const first = response.answers[0];
    const picked = first?.selectedIndices?.[0];
    const textVal = String(first?.answer ?? '').trim().toLowerCase();
    if (picked === 1 || textVal === 'decline' || textVal === 'no' || textVal === 'cancel') return {action: 'decline'};
    return {action: 'accept'};
  }
  if (questions.length === 1 && questions[0]!.key === '__confirm__') {
    const first = response.answers[0];
    const picked = first?.selectedIndices?.[0];
    const textVal = String(first?.answer ?? '').trim().toLowerCase();
    if (picked === 1 || textVal === 'decline' || textVal === 'no') return {action: 'decline'};
    return {action: 'accept', content: {}};
  }
  const content: Record<string, string | number | boolean | string[]> = {};
  for (let i = 0; i < questions.length; i++) {
    const q = questions[i]!;
    const ans = response.answers[i];
    const raw = String(ans?.answer ?? '').trim();
    if (!raw && !q.required) continue;
    if (q.schemaType === 'boolean') {
      const picked = ans?.selectedIndices?.[0];
      content[q.key] = picked !== undefined ? picked === 0 : /^(?:yes|true|1|y)$/i.test(raw);
    } else if (q.schemaType === 'integer' || q.schemaType === 'number') {
      const num = Number(raw);
      content[q.key] = Number.isFinite(num) ? (q.schemaType === 'integer' ? Math.trunc(num) : num) : 0;
    } else if (q.schemaType === 'array') {
      if (ans?.selectedIndices?.length && q.enumValues?.length) {
        content[q.key] = ans.selectedIndices.map(idx => String(q.enumValues![idx] ?? q.options[idx]?.label ?? '')).filter(Boolean);
      } else {
        content[q.key] = raw ? raw.split(',').map(s => s.trim()).filter(Boolean) : [];
      }
    } else if (q.enumValues?.length && ans?.selectedIndices?.length) {
      const val = q.enumValues[ans.selectedIndices[0]!];
      content[q.key] = typeof val === 'number' || typeof val === 'boolean' ? val : String(val ?? raw);
    } else {
      content[q.key] = raw;
    }
  }
  return {action: 'accept', content};
}

export interface McpCallOptions {
  onProgress?: (progress: McpProgressNotification) => void;
  onElicit?: (params: ElicitRequest['params']) => Promise<ElicitResult>;
  onSample?: (params: CreateMessageRequest['params']) => Promise<CreateMessageResult>;
}

export interface McpCaller {
  callTool(serverName: string, name: string, input: unknown, signal?: AbortSignal, options?: McpCallOptions): Promise<CallToolResult>;
  appOrigin?(serverName: string): string | undefined;
  sample?(params: CreateMessageRequest['params'], signal?: AbortSignal): Promise<CreateMessageResult>;
}
/** The chat the tools belong to, as Aux's toolsets pass it: its access mode, Ask first, the person's own rules, and the
 * approval / elicitation suspension. */
export interface McpToolContext {
  session: {permissionMode?: string | null; runtimeConfig?: {finalConfirm?: boolean} | null; toolState?: unknown};
  /** Whether the chat runs with nobody to ask (a routine, a channel): Ask first does not apply. */
  headless?: boolean;
  /** Whether a rule of the person's own allows the call: an allow or approved rule of the account's or the chat's permission,
   * never a mode's default. Without `args` it says whether the tool is offered. Not given, nothing is allowed. */
  allowed?: (tool: string, args?: unknown) => boolean;
  suspend?: (
    kind: 'approval',
    toolCallId: string,
    request: {scope: {type: 'tool'; tool: string; args: unknown}},
  ) => Promise<{verdict?: string}>;
  /** Suspends the turn with an `ask-user-question` card (used for MCP `elicitation/create`). */
  askQuestion?: (
    toolCallId: string,
    request: {questions: unknown[]; mcpElicitation?: Record<string, unknown>},
  ) => Promise<{answers?: Array<{answer?: string; selectedIndices?: number[]}>; cancelled?: boolean; declined?: boolean}>;
}
type ListedMcpTool = {serverName: string; tool: McpTool};
const mcpCodepointCompare = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;

/** Deterministically sorts listed MCP tools by `(serverName, tool.name)`. When `previousOrder` (previously emitted
 * agent tool names) is provided, existing tools keep their exact positions and newly added tools append at the tail. */
export function sortMcpListedTools(listed: readonly ListedMcpTool[], previousOrder?: readonly string[]): ListedMcpTool[] {
  const sorted = [...listed].sort((a, b) => mcpCodepointCompare(a.serverName, b.serverName) || mcpCodepointCompare(a.tool.name, b.tool.name));
  if (!previousOrder?.length) return sorted;
  const named = nameMcpTools(sorted);
  const rank = new Map(previousOrder.map((name, index) => [name, index]));
  named.sort((a, b) => {
    const ra = rank.get(a.name), rb = rank.get(b.name);
    if (ra !== undefined && rb !== undefined) return ra - rb;
    if (ra !== undefined) return -1;
    if (rb !== undefined) return 1;
    return mcpCodepointCompare(a.serverName, b.serverName) || mcpCodepointCompare(a.tool.name, b.tool.name);
  });
  return named.map(({serverName, tool}) => ({serverName, tool}));
}

export function nameMcpTools(listed: ListedMcpTool[]) {
  const taken = new Set<string>();
  return listed.map(entry => {
    const {serverName, tool} = entry;
    let name = getAgentToolName(serverName, tool.name);
    for (let suffix = 2; taken.has(name); suffix++) name = getAgentToolName(serverName, tool.name, `_${suffix}`);
    taken.add(name);
    return {...entry, name};
  });
}

/** A call that failed because the server couldn't be reached or started, or refused Aux's credentials: what Settings mends.
 * An error the server answered with is the tool's own, and so is a server that dropped the call (it starts again on the next
 * one); a server's own JSON-RPC -32000 is the same number as the SDK's "Connection closed", so the code can't tell them apart. */
const isConnectionFailure = (error: unknown) => ['McpConnectionError', 'McpStdioConnectionError', 'UnauthorizedError'].includes(classOf(error) ?? '');

/** Agent tools from cached tool descriptions, one per `{serverName, tool}`, named by `getAgentToolName` and numbered
 * when two would collide. The person added the server, so its `readOnlyHint` is taken at its word: a read-only tool works in
 * a Read only (or planning) chat and runs without a card under Ask first. Any other tool in a read-only chat needs a rule of
 * the person's own, checked again on each call, and under Ask first it asks. */
export function createMcpAgentTools(...[manager, listed = [], context]: [manager: McpCaller, listed?: ListedMcpTool[], context?: McpToolContext]) {
  const readOnly = (tool: McpTool) => (tool as {annotations?: {readOnlyHint?: unknown}}).annotations?.readOnlyHint === true;
  const blocked = (name: string, tool: McpTool, args?: unknown) => !!context && !readOnly(tool) && accessOf(context.session) === 'read-only' && !context.allowed?.(name, args);
  const asksFirst = () => !!context && !context.headless && context.session.runtimeConfig?.finalConfirm === true;
  return nameMcpTools(listed).filter(({tool, name}) => mcpVisibility(tool, 'model') && !blocked(name, tool)).map(({serverName, tool, name}) => {
    const schema = structuredClone(tool.inputSchema);
    // Some servers escape `_` in regex patterns (including nested objects/arrays/unions), which model providers refuse.
    unescapeSchemaPatterns(schema);
    const failed = (message: string, details: Record<string, unknown> = {}) => ({content: [{type: 'text' as const, text: message}], details, isError: true});
    return {
      name, mcpAppResource: appResourceOf(tool), label: `${serverName}: ${tool.title ?? tool.name}`, description: tool.description ?? `MCP tool '${tool.name}' from server '${serverName}'.`,
      mcpServer: serverName, parameters: Type.Unsafe(schema), executionMode: readOnly(tool) ? 'parallel' as const : 'sequential' as const,
      async execute(
        id: string,
        input: unknown,
        signal?: AbortSignal,
        onUpdate?: (partial: {content: AgentContent[]; details: Record<string, unknown>}) => void,
      ) {
        if (blocked(name, tool, input)) return failed(`This chat is read-only, and no rule of the user's allows ${name}.`);
        // Under Ask first the tool asks with the exact call; with no way to ask, it does not run.
        if (asksFirst() && !readOnly(tool) && (await context!.suspend?.('approval', id, {scope: {type: 'tool', tool: name, args: input}}))?.verdict !== 'allow')
          return failed('The user did not allow this tool call.');
        const callOptions: McpCallOptions = {
          onProgress: progress => {
            if (!onUpdate) return;
            const msg = typeof progress?.message === 'string' && progress.message ? progress.message : undefined;
            onUpdate({
              content: [],
              details: {
                mcpProgress: {
                  ...(Number.isFinite(progress?.progress) ? {progress: progress.progress} : {}),
                  ...(Number.isFinite(progress?.total) ? {total: progress.total} : {}),
                  ...(msg ? {message: msg} : {}),
                },
                ...(msg ? {outputDelta: `${msg}\n`} : {}),
              },
            });
          },
          onElicit: async params => {
            if (context?.headless || (!context?.askQuestion && !context?.suspend)) return {action: 'decline'};
            const {mode, questions, mcpElicitation} = mcpElicitationToQuestions(serverName, params);
            const cardQuestions = questions.map(({header, question, options, multiple, secret}) => ({
              header, question, options, ...(multiple ? {multiple} : {}), ...(secret ? {secret} : {}),
            }));
            const payload = {questions: cardQuestions, mcpElicitation};
            let reply;
            if (context.askQuestion) {
              reply = await context.askQuestion(id, payload);
            } else {
              // Compatible with toolset.ts passthrough for non-approval suspensions (`kind === 'ask-user-question'`).
              reply = await (context.suspend as unknown as (kind: string, toolCallId: string, req: unknown) => Promise<
                {answers?: Array<{answer?: string; selectedIndices?: number[]}>; cancelled?: boolean; declined?: boolean} | undefined
              >)('ask-user-question', id, payload);
            }
            return mcpElicitationAnswersToResult(mode, questions, reply);
          },
          onSample: async params => {
            if (!manager.sample) throw new McpError(ErrorCode.MethodNotFound, 'MCP sampling is not configured.');
            const access = context ? accessOf(context.session) : 'guard';
            if (access === 'read-only') throw new McpError(ErrorCode.InvalidRequest, 'MCP sampling is disabled in read-only mode.');
            const sampleTool = getAgentToolName(serverName, 'sampling');
            if (access !== 'full-access' && !context?.allowed?.(sampleTool, params)) {
              if (context?.headless || !context?.suspend) {
                throw new McpError(ErrorCode.InvalidRequest, 'MCP sampling requires approval outside full-access mode.');
              }
              const verdict = await context.suspend('approval', id, {
                scope: {
                  type: 'tool',
                  tool: sampleTool,
                  args: {
                    server: serverName,
                    messagesCount: Array.isArray(params.messages) ? params.messages.length : 0,
                    maxTokens: params.maxTokens,
                    ...(params.systemPrompt ? {systemPrompt: params.systemPrompt.slice(0, 300)} : {}),
                  },
                },
              });
              if (verdict?.verdict !== 'allow') throw new McpError(ErrorCode.InvalidRequest, 'The user declined MCP sampling.');
            }
            return manager.sample(params, signal);
          },
        };
        try {
          const result = await manager.callTool(serverName, tool.name, input, signal, callOptions);
          const app = makeAppReceipt(serverName, tool, manager.appOrigin?.(serverName), result), content = await mcpResultToAgentContent(result);
          if (app === 'tooLarge') return {content: [...content, {type: 'text', text: APP_TOO_LARGE}], details: {}, isError: false};
          return {content, details: app ? {mcpApp: app} : {}, isError: result.isError === true};
        } catch (error) {
          if (signal?.aborted) throw error;
          return failed(text(error), {openSettings: isConnectionFailure(error)});
        }
      },
    };
  });
}
