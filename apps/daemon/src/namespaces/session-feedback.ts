import {createHash, randomUUID} from 'node:crypto';
import type {FetchInit} from '../auth/cloud-account.ts';
import {commitTimeoutMs} from '../auth/transfer-fetch.ts';

export const FEEDBACK_TEXT = Object.freeze({
  needsCloud: 'Feedback needs an Aux cloud account. You can email hello@withaux.com instead.',
  privateChat: 'Session feedback is unavailable for private or ephemeral sessions.',
  chatChanged: 'The original feedback session changed.',
  accountChanged: 'Account changed during cloud transfer.',
  tooLarge: 'Session feedback exceeds the 8 MiB private report limit.',
  tooLargeBlob: 'Cloud attachment exceeds 100 MiB.',
  badIntent: 'Invalid cloud attachment intent.',
  badOrigin: 'Invalid private attachment upload origin.',
  commitFailed: 'Private attachment commit failed integrity verification.',
  notConfirmed: 'Private feedback receipt was not confirmed; no delivery is claimed.',
});
export const REPORT_LIMIT_BYTES = 8 * 1024 * 1024, UPLOAD_TIMEOUT_MS = 120_000;
const BLOB_LIMIT_BYTES = 100 * 1024 * 1024, CONTENT_TYPE = 'application/json';

type Account = {id: number; incarnationId?: string; userId?: string | null; createdAt?: number};
type Chat = {id: string; createdAt?: unknown; incognito?: boolean | null; ephemeral?: boolean | null};
export type FeedbackDeps = {
  account(accountId: number): Account | undefined;
  /** A signed-in cloud account with a user id and a session. */
  signedIn(accountId: number): boolean;
  chat(accountId: number, sessionId: string): Chat | undefined;
  /** The chat's messages (all), message rows, turns and tabs. */
  contents(accountId: number, chat: Chat): Promise<{messages: unknown[]; messageRows: unknown[]; runs: unknown[]; tabs: unknown[]}>;
  /** An authenticated JSON call to the service. */
  json<T>(accountId: number, method: string, route: string, body?: unknown): Promise<T>;
  /** An authenticated raw call to the service (its own object-upload route, and the commit, which waits on the service). */
  request(accountId: number, method: string, route: string, init: FetchInit): Promise<Response>;
  /** A plain request, with no session, for a Vercel Blob address. */
  fetch(url: string, init: RequestInit): Promise<Response>;
  /** The write boundary's `awaited`. */
  awaited<R>(work: () => Promise<R>): Promise<R>;
  version: string;
  now?(): number;
};

const timeOf = (value: unknown) => value instanceof Date ? value.getTime() : value;
const isPrivate = (chat: Chat) => chat.incognito === true || chat.ephemeral === true;

/** Where the bytes may go: the service's own object route for this intent, or a Vercel Blob address (never with the session). */
export function uploadTarget(href: string, id: string): 'service' | 'blob' {
  const url = new URL(href);
  if (url.protocol !== 'https:' || url.username || url.password) throw Error(FEEDBACK_TEXT.badOrigin);
  if (!url.search && !url.hash && url.pathname === `/api/v1/attachments/${id}/object-upload`) return 'service';
  const host = url.hostname.toLowerCase();
  if (host === 'blob.vercel-storage.com' || host.endsWith('.blob.vercel-storage.com') || (url.origin === 'https://vercel.com' && url.pathname === '/api/blob/')) return 'blob';
  throw Error(FEEDBACK_TEXT.badOrigin);
}

export function sessionFeedback(deps: FeedbackDeps) {
  const now = deps.now ?? Date.now;
  return async (accountId: number, sessionId: string, comment: string | undefined) => {
    const account = deps.account(accountId);
    if (!account || !deps.signedIn(accountId) || !account.userId) throw Error(FEEDBACK_TEXT.needsCloud);
    const chat = deps.chat(accountId, sessionId);
    if (!chat) throw Error('Session not found');
    if (isPrivate(chat)) throw Error(FEEDBACK_TEXT.privateChat);
    const stamp = JSON.stringify([account.id, account.incarnationId, account.userId, account.createdAt]), created = timeOf(chat.createdAt);
    const check = () => {
      const current = deps.account(accountId);
      if (!current || !deps.signedIn(accountId) || JSON.stringify([current.id, current.incarnationId, current.userId, current.createdAt]) !== stamp) throw Error(FEEDBACK_TEXT.accountChanged);
      const same = deps.chat(accountId, sessionId);
      if (!same || timeOf(same.createdAt) !== created || isPrivate(same)) throw Error(FEEDBACK_TEXT.chatChanged);
    };
    return deps.awaited(async () => {
      const sessionDump = {version: 2, exportedAt: new Date(now()).toISOString(), accountId, session: chat, ...await deps.contents(accountId, chat)};
      const report = {format: 'aux.session-feedback.v1', auxComponentVersion: deps.version, submittedAt: new Date(now()).toISOString(), ...comment === undefined ? {} : {comment}, sessionId, sessionDump};
      const bytes = Buffer.from(JSON.stringify(report));
      if (bytes.length > REPORT_LIMIT_BYTES) throw Error(FEEDBACK_TEXT.tooLarge);
      if (bytes.length > BLOB_LIMIT_BYTES) throw Error(FEEDBACK_TEXT.tooLargeBlob);
      const name = `session-feedback-${randomUUID()}.json`, sha256 = createHash('sha256').update(bytes).digest('hex');
      check();
      const intent = await deps.json<{id?: string}>(accountId, 'POST', '/attachments/intents', {name, contentType: CONTENT_TYPE, size: bytes.length, sha256, purpose: 'feedback'});
      const id = intent?.id ?? '';
      if (!/^[a-f0-9-]{36}$/.test(id)) throw Error(FEEDBACK_TEXT.badIntent);
      check();
      const target = await deps.json<{url: string}>(accountId, 'POST', `/attachments/${id}/upload-url`);
      const where = uploadTarget(target.url, id);
      check();
      const init = {method: 'PUT', headers: {'content-type': CONTENT_TYPE}, body: bytes, signal: AbortSignal.timeout(UPLOAD_TIMEOUT_MS)};
      const sent = where === 'service' ? await deps.request(accountId, 'PUT', `/attachments/${id}/object-upload`, init) : await deps.fetch(target.url, {...init, redirect: 'error'});
      if (!sent.ok) throw Error(`Private attachment upload failed (${sent.status}).`);
      check();
      // The service reads the report back and hashes it before it answers: a limit sized to it (transfer-fetch.ts).
      const committing = await deps.request(accountId, 'POST', `/attachments/${id}/commit`, {method: 'POST', timeoutMs: commitTimeoutMs(bytes.length)});
      if (!committing.ok) throw Error(`Private attachment commit failed (${committing.status}).`);
      const receipt = await committing.json() as {id?: string; sha256?: string; size?: number; state?: string; purpose?: string; name?: string; contentType?: string; contentUrl?: string};
      if (receipt?.id !== id || receipt.sha256 !== sha256 || receipt.size !== bytes.length) throw Error(FEEDBACK_TEXT.commitFailed);
      if (receipt.state !== 'ready' || receipt.purpose !== 'feedback' || receipt.name !== name || receipt.contentType !== CONTENT_TYPE || receipt.contentUrl !== `/attachments/${id}/content`) throw Error(FEEDBACK_TEXT.notConfirmed);
      return {ok: true as const};
    });
  };
}
