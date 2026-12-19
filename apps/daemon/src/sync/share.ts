import {createHash} from 'node:crypto';
import {accessTokenWasRejected, type RequestAccessToken} from '../auth/cloud-account.ts';
import {SERVICE_API} from '../auth/service.ts';
import {serviceFetch} from '../auth/service-fetch.ts';
import {markSettledBrokerError} from '../boundary.ts';
import {DaemonError, STATUS, type ErrorCode} from '../errors.ts';

export const SHARE_TEXT = Object.freeze({
  incognito: 'Incognito sessions cannot be shared.',
  shareFailed: 'Failed to share session.',
  requestFailed: 'Aux API request failed.',
  attachmentFailed: 'Aux cloud attachment operation failed',
  tooLarge: 'Shared transcript exceeds 50 MB.',
  badIntent: 'Invalid cloud attachment intent.',
  badOrigin: 'Invalid private attachment upload origin.',
  commitFailed: 'Private attachment commit failed integrity verification.',
  accountChanged: 'Account changed during cloud transfer.',
  untitled: 'Untitled session',
});
declare const AUX_SERVICE_SHARE: string;
const SHARE_ORIGIN = typeof AUX_SERVICE_SHARE === 'string' ? AUX_SERVICE_SHARE : 'https://share.withaux.com';
export const shareUrl = (id: string) => `${SHARE_ORIGIN}/s/${id}`;
export const INLINE_LIMIT_BYTES = 3_500_000;
const TRANSCRIPT_LIMIT = 50_000_000, TEXT_LIMIT = 100_000, DETAILS_LIMIT = 100_000, IMAGE_LIMIT = 2_000_000, UPLOAD_TIMEOUT_MS = 120_000;

type Part = {type?: string; text?: string; data?: string; mimeType?: string; id?: string; name?: string; arguments?: unknown};
type Row = {role?: string; content?: string | Part[]; timestamp?: number; toolCallId?: string; details?: unknown; isError?: boolean};
type Tool = {name: string; input: unknown; output: string; details?: unknown; images: {data: string; mimeType: string}[]; isError: boolean};
type RunItem = {type: 'text'; content: string} | {type: 'tool'; tool: Tool};
export type SharedMessage = {role: 'user'; content: string; timestamp: number}
  | {role: 'assistant'; content: string; tools: Tool[]; runItems?: RunItem[]; timestamp: number; elapsedMs: number};

const parts = (content: Row['content']): Part[] => typeof content === 'string' ? [{type: 'text', text: content}] : Array.isArray(content) ? content : [];
const texts = (content: Row['content']) => parts(content).filter(part => part.type === 'text' && typeof part.text === 'string').map(part => part.text!);
const serialised = (value: unknown) => {
  try {
    return JSON.stringify(value);
  } catch {
    return undefined;
  }
};

/** What a share carries beyond the conversation's text. */
export type ShareOptions = {/** Each tool call's input, output, details and images too. */ tools?: boolean};

export function toSharedMessages(rows: readonly Row[], {tools: withTools = false}: ShareOptions = {}): SharedMessage[] {
  const results = new Map<string, Row>();
  for (const row of rows) if (row.role === 'toolResult' && row.toolCallId) results.set(row.toolCallId, row);
  const out: SharedMessage[] = [];
  let open: Extract<SharedMessage, {role: 'assistant'}> | undefined;
  for (const row of rows) {
    if (row.role === 'user') {
      const content = texts(row.content).join('\n\n').trim();
      open = undefined;
      if (content) out.push({role: 'user', content: content.slice(0, TEXT_LIMIT), timestamp: row.timestamp ?? 0});
      continue;
    }
    if (row.role !== 'assistant') continue;
    const text = texts(row.content).join('\n\n').replaceAll('<has_function_call>', '').replace(/<system-message>[\s\S]*?<\/system-message>/g, '').trim().slice(0, TEXT_LIMIT);
    const calls = parts(row.content).filter(part => part.type === 'toolCall'), found = calls.map(call => (call.id ? results.get(call.id) : undefined));
    const tools = withTools ? calls.map((call, index) => toolOf(call, found[index])) : [];
    // A reply that only called tools still opens its turn and counts toward how long it ran, with or without its tools.
    if (!text && !calls.length) continue;
    // How long the turn ran: to this reply or the latest of its tools' results.
    const at = row.timestamp ?? 0, latest = Math.max(at, ...found.map(result => result?.timestamp ?? 0));
    if (!open) {
      open = {role: 'assistant', content: '', tools: [], timestamp: at, elapsedMs: 0};
      out.push(open);
    }
    if (tools.length) {
      // With tools, the text before them moves into the run, and `content` holds only what comes after the last one.
      const runItems = open.runItems ??= [];
      if (open.content) runItems.push({type: 'text', content: open.content});
      if (text) runItems.push({type: 'text', content: text});
      for (const tool of tools) runItems.push({type: 'tool', tool});
      open.tools.push(...tools);
      open.content = '';
    } else if (text) open.content = open.content ? `${open.content}\n\n${text}` : text;
    open.elapsedMs = Math.max(open.elapsedMs, latest - open.timestamp);
  }
  return out.filter(entry => entry.role === 'user' || entry.content || entry.tools.length).map(entry => entry.role === 'user' ? entry : {role: 'assistant', content: entry.content, tools: entry.tools, ...entry.runItems ? {runItems: entry.runItems} : {},
    timestamp: entry.timestamp, elapsedMs: entry.elapsedMs});
}

function toolOf(call: Part, result: Row | undefined): Tool {
  const input = serialised(call.arguments) === undefined ? {} : call.arguments ?? {};
  const output = texts(result?.content).join('\n\n').trim().slice(0, TEXT_LIMIT);
  const details = result && result.details !== undefined && (serialised(result.details)?.length ?? Infinity) <= DETAILS_LIMIT ? {details: result.details} : {};
  const images = parts(result?.content).filter(part => part.type === 'image' && typeof part.data === 'string' && part.data.length <= IMAGE_LIMIT)
    .map(part => ({data: part.data!, mimeType: part.mimeType ?? 'image/png'}));
  return {name: call.name ?? '', input, output, ...details, images, isError: result?.isError === true};
}

const sizeOf = (message: SharedMessage) => message.content.length + (message.role === 'assistant'
  ? message.tools.reduce((sum, tool) => sum + (serialised(tool.input)?.length ?? 0) + tool.output.length + (serialised(tool.details)?.length ?? 0) + tool.images.reduce((all, image) => all + image.data.length, 0), 0) : 0);
export function fitSharedMessages(messages: SharedMessage[]): SharedMessage[] {
  let total = messages.reduce((sum, message) => sum + sizeOf(message), 0);
  for (const message of messages) {
    if (total <= TRANSCRIPT_LIMIT) return messages;
    if (message.role !== 'assistant') continue;
    for (const tool of message.tools) {
      if (total <= TRANSCRIPT_LIMIT) break;
      total -= tool.images.reduce((all, image) => all + image.data.length, 0);
      tool.images = [];
    }
  }
  const kept = [...messages];
  while (total > TRANSCRIPT_LIMIT && kept.length) total -= sizeOf(kept.shift()!);
  return kept;
}

/** The tRPC code for an HTTP status. */
const codeOf = (status: number): ErrorCode => (Object.entries(STATUS).find(([code, value]) => value === status && !['PARSE_ERROR', 'CLIENT_CLOSED_REQUEST', 'PRECONDITION_REQUIRED'].includes(code))?.[0] as ErrorCode | undefined)
  ?? (status >= 500 ? 'INTERNAL_SERVER_ERROR' : 'BAD_REQUEST');

type Account = {id: number; incarnationId?: string; userId?: string | null; createdAt?: number};
export interface ShareDeps {
  /** The current bearer and its account-bound replacement. Rejects UNAUTHORIZED when it has no session. */
  accessToken(accountId: number): Promise<RequestAccessToken>;
  account(accountId: number): Account | undefined;
  chat(accountId: number, sessionId: string): {id: string; title?: string | null; incognito?: boolean | null} | undefined;
  /** The chat's stored messages. */
  messages(accountId: number, sessionId: string): Promise<Row[]>;
  /** The write boundary's `awaited`. */
  awaited<R>(work: () => Promise<R>): Promise<R>;
}

export function sessionSharing(deps: ShareDeps) {
  /** One request to the service, sent once: with the session when there is one (a stale token refreshed once), else without. */
  async function send(accountId: number, method: string, path: string, init: {body?: string | Buffer; contentType?: string; timeoutMs?: number} = {}): Promise<Response> {
    const access = await deps.accessToken(accountId).catch(error => {
      if ((error as {code?: string}).code === 'UNAUTHORIZED') return undefined;
      throw error;
    });
    const go = (bearer: string | undefined) => serviceFetch(`${SERVICE_API}${path}`, {method, headers: {accept: 'application/json', ...init.contentType ? {'content-type': init.contentType} : {},
      ...bearer ? {authorization: `Bearer ${bearer}`} : {}}, ...init.body === undefined ? {} : {body: typeof init.body === 'string' ? init.body : new Uint8Array(init.body)}, ...init.timeoutMs ? {signal: AbortSignal.timeout(init.timeoutMs)} : {}});
    const answer = await go(access?.token);
    if (!access || !await accessTokenWasRejected(answer)) return answer;
    await answer.body?.cancel();
    return go(await access.replaceRejected());
  }
  /** The answer as JSON, or the error: a 401 in the service's words, anything else in `words`. */
  async function json<T>(answer: Response, words: string): Promise<T> {
    const body = await answer.json().catch(() => null) as unknown;
    if (answer.ok) return body as T;
    const reply = (body && typeof body === 'object' ? body : {}) as {error?: unknown};
    const said = typeof reply.error === 'string' ? reply.error : typeof (reply.error as {message?: unknown} | undefined)?.message === 'string' ? (reply.error as {message: string}).message : undefined;
    throw new DaemonError(codeOf(answer.status), answer.status === 401 && said ? said : words);
  }
  const link = (share: {id: string; tools?: boolean} | null) => share && {id: share.id, url: shareUrl(share.id), ...typeof share.tools === 'boolean' ? {tools: share.tools} : {}};

  /** The large path (the private upload, purpose `share`): intent, upload URL, the bytes to the service's own route, commit. */
  async function upload(accountId: number, bytes: Buffer): Promise<{id: string}> {
    if (bytes.length > TRANSCRIPT_LIMIT) throw new Error(SHARE_TEXT.tooLarge);
    const account = deps.account(accountId), stamp = JSON.stringify([account?.id, account?.incarnationId, account?.userId, account?.createdAt]);
    const check = () => {
      const now = deps.account(accountId);
      if (JSON.stringify([now?.id, now?.incarnationId, now?.userId, now?.createdAt]) !== stamp) throw new Error(SHARE_TEXT.accountChanged);
    };
    const call = async <T>(path: string, body?: unknown) => {
      const answer = await json<T>(await send(accountId, 'POST', path, body === undefined ? {} : {body: JSON.stringify(body), contentType: 'application/json'}), SHARE_TEXT.attachmentFailed);
      check();
      return answer;
    };
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    const intent = await call<{id?: string}>('/attachments/intents', {name: 'shared-session.json', contentType: 'application/json', size: bytes.length, sha256, purpose: 'share'});
    const id = intent?.id ?? '';
    if (!/^[a-f0-9-]{36}$/.test(id)) throw new Error(SHARE_TEXT.badIntent);
    const target = await call<{url?: string}>(`/attachments/${id}/upload-url`);
    const url = new URL(target?.url ?? 'about:blank');
    if (url.href !== `${SERVICE_API}/api/v1/attachments/${id}/object-upload`) throw new Error(SHARE_TEXT.badOrigin);
    const sent = await send(accountId, 'PUT', `/attachments/${id}/object-upload`, {body: bytes, contentType: 'application/json', timeoutMs: UPLOAD_TIMEOUT_MS});
    if (!sent.ok) throw new Error(`Private attachment upload failed (${sent.status}).`);
    check();
    const committed = await call<{id?: string; sha256?: string; size?: number; share?: {id: string}}>(`/attachments/${id}/commit`);
    if (committed?.id !== id || committed.sha256 !== sha256 || committed.size !== bytes.length || !committed.share) throw new Error(SHARE_TEXT.commitFailed);
    return committed.share;
  }

  return {
    async getSharedSessionLink(accountId: number, sessionId: string) {
      return link(await json<{id: string; tools?: boolean} | null>(await send(accountId, 'GET', `/shared-sessions/source/${encodeURIComponent(sessionId)}`), SHARE_TEXT.requestFailed));
    },
    async unpublishSharedSession(accountId: number, sessionId: string) {
      await json(await send(accountId, 'DELETE', `/shared-sessions/source/${encodeURIComponent(sessionId)}`), SHARE_TEXT.requestFailed);
      return {ok: true as const};
    },
    async publishSharedSession(accountId: number, sessionId: string, options: ShareOptions = {}) {
      const chat = deps.chat(accountId, sessionId);
      if (!chat) throw new DaemonError('NOT_FOUND', 'Session not found');
      if (chat.incognito) throw new DaemonError('BAD_REQUEST', SHARE_TEXT.incognito);
      return deps.awaited(async () => {
        const messages = fitSharedMessages(toSharedMessages(await deps.messages(accountId, sessionId), options));
        const body = JSON.stringify({sourceSessionId: chat.id, title: chat.title?.trim() || SHARE_TEXT.untitled, messages}), bytes = Buffer.from(body);
        try {
          if (bytes.length > INLINE_LIMIT_BYTES) return link(await upload(accountId, bytes))!;
          return link(await json<{id: string}>(await send(accountId, 'POST', '/shared-sessions', {body, contentType: 'application/json'}), SHARE_TEXT.shareFailed))!;
        } catch (error) {
          // Keep the network operation tracked until it ends. Its result cannot leave a native write undrained.
          throw markSettledBrokerError(error instanceof Error ? error : new Error(String(error)));
        }
      });
    },
  };
}
