// MCP Apps receipts are written only when a configured tool has run. The renderer never supplies
// a server name, credentials, an arbitrary resource URI or the tool result it wants to open.
import {createHash} from 'node:crypto';
import type {CallToolResult, Tool} from '@modelcontextprotocol/sdk/types.js';
import {isPrivateHost} from './url.ts';

export const appClientOptions = {capabilities: {extensions: {'io.modelcontextprotocol/ui': {mimeTypes: ['text/html;profile=mcp-app']}}}};
export const APP_HTML_TYPE = 'text/html;profile=mcp-app';
/** What an MCP App may be given: a tool result (and the call's input) up to 16 MiB, and its page or a resource it reads up to
 * 32 MiB. A result over it is said, never dropped quietly (`APP_TOO_LARGE`). */
export const APP_RESULT_BYTES = 16 * 1024 * 1024;
export const APP_DOCUMENT_BYTES = 32 * 1024 * 1024;
export const APP_TOO_LARGE = `[Aux] This tool's app is not shown: its result is over the ${APP_RESULT_BYTES / (1024 * 1024)} MiB an app may be given. The result itself is above.`;
/** Normalizes an https origin (or wildcard subdomain), or an own-network http origin (localhost, loopback, private LAN,
 * Tailscale, `.local`, `.lan`, `.home.arpa`, `.internal`, single-label LAN host), parsed via `new URL()` and `mcp/url.ts`. */
function normalizeCspOrigin(entry: string): string | undefined {
  if (!entry || /[\s;,'"\x00-\x1f\x7f]/.test(entry)) return undefined;
  const match = /^(https?):\/\/(\*\.)?(.+)$/i.exec(entry);
  if (!match) return undefined;
  const scheme = match[1]!.toLowerCase(), wildcard = Boolean(match[2]), rest = match[3]!;
  if (!rest || /[*/?#@]/.test(rest)) return undefined;
  const url = URL.parse(`${scheme}://${rest}`);
  if (!url || !url.hostname || url.username || url.password || url.pathname !== '/' || url.search || url.hash) return undefined;
  if (wildcard && (url.hostname.startsWith('[') || /^\d+(?:\.\d+)*$/.test(url.hostname))) return undefined;
  if (scheme === 'http' && !isPrivateHost(wildcard ? `x.${url.hostname}` : url.hostname)) return undefined;
  return wildcard ? `${url.protocol}//*.${url.host}` : url.origin;
}
const CSP_MAX = 128;
/** The origins an MCP App's resource declares for its images, fonts and styles (`resourceDomains`) and its calls
 * (`connectDomains`), https origins or own-network http origins, at most 128 each; undefined when it declares none. */
export function appCsp(meta: unknown): {resourceDomains: string[]; connectDomains: string[]} | undefined {
  const csp = (meta as {ui?: {csp?: {resourceDomains?: unknown; connectDomains?: unknown}}} | undefined)?.ui?.csp;
  const list = (value: unknown) => [...new Set((Array.isArray(value) ? value : [])
    .map(entry => typeof entry === 'string' ? normalizeCspOrigin(entry) : undefined)
    .filter((origin): origin is string => origin !== undefined))].slice(0, CSP_MAX);
  const resourceDomains = list(csp?.resourceDomains), connectDomains = list(csp?.connectDomains);
  return resourceDomains.length || connectDomains.length ? {resourceDomains, connectDomains} : undefined;
}

function uiOf(tool: {_meta?: Tool['_meta']}) {
  const meta = tool._meta as {ui?: {resourceUri?: unknown; visibility?: unknown}; 'ui/resourceUri'?: unknown} | undefined;
  return {uri: meta?.ui?.resourceUri ?? meta?.['ui/resourceUri'], visibility: meta?.ui?.visibility};
}

export function appResourceOf(tool: {_meta?: Tool['_meta']}): string | undefined {
  const uri = uiOf(tool).uri;
  return typeof uri === 'string' && uri.length <= 2048 && /^ui:\/\/[^\s]+$/.test(uri) ? uri : undefined;
}

export function mcpVisibility(tool: {_meta?: Tool['_meta']}, side: 'model' | 'app'): boolean {
  const visibility = uiOf(tool).visibility;
  return visibility === undefined || (Array.isArray(visibility) && visibility.includes(side));
}

/** Keep the fields used to offer, authorize and run a tool. Invalid visibility stays hidden. */
export function inventoryTool({name, title, description, inputSchema, annotations, _meta}: Tool) {
  const source = {name, title, description, inputSchema, _meta};
  const resourceUri = appResourceOf(source);
  const visibility = uiOf(source).visibility;
  const ui = {...resourceUri ? {resourceUri} : {}, ...visibility === undefined ? {} : {
    visibility: (['model', 'app'] as const).filter(side => mcpVisibility(source, side)),
  }};
  const readOnlyHint = annotations?.readOnlyHint;
  return {name, title, description, inputSchema, ...typeof readOnlyHint === 'boolean' ? {annotations: {readOnlyHint}} : {},
    ...(Object.keys(ui).length ? {_meta: {ui}} : {})};
}

export type McpAppReceipt = {server: string; tool: string; title: string; resource: string; origin: string; result: ReturnType<typeof publicAppResult>};
export const originOf = (server: object) => createHash('sha256').update(JSON.stringify(server)).digest('hex');

export function publicAppResult(result: CallToolResult) {
  const visible = {isError: result.isError === true, content: (result.content ?? []).flatMap(part => part.type === 'text' ? [{type: 'text' as const, text: part.text}] : []),
    ...(result.structuredContent ? {structuredContent: result.structuredContent} : {})};
  return Buffer.byteLength(JSON.stringify(visible)) <= APP_RESULT_BYTES ? visible : undefined;
}

/** The app a tool's result opens, or `tooLarge` when it has one whose result is over what an app may be given. */
export function makeAppReceipt(server: string, tool: Tool, origin: string | undefined, result: CallToolResult): McpAppReceipt | 'tooLarge' | undefined {
  const resource = appResourceOf(tool);
  if (!resource || !origin || result.isError) return;
  const visible = publicAppResult(result);
  return visible ? {server, tool: tool.name, title: (tool.title ?? tool.name).slice(0, 128), resource, origin, result: visible} : 'tooLarge';
}

export function receiptOf(value: unknown): McpAppReceipt | undefined {
  const receipt = (value as {mcpApp?: Partial<McpAppReceipt>} | null)?.mcpApp;
  return receipt && typeof receipt.server === 'string' && typeof receipt.tool === 'string' && typeof receipt.title === 'string' &&
    typeof receipt.resource === 'string' && /^ui:\/\/[^\s]+$/.test(receipt.resource) && typeof receipt.origin === 'string' && receipt.result ? receipt as McpAppReceipt : undefined;
}
