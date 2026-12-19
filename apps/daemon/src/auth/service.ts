
import {ServiceNotPinnedError} from '../../../../packages/service-channel/client.ts';
import {serviceFetch, serviceSealedFetch} from './service-fetch.ts';

declare const AUX_SERVICE_API: string;
export const SERVICE_API = typeof AUX_SERVICE_API === 'string' ? AUX_SERVICE_API : 'https://api.withaux.com';
export const REQUEST_TIMEOUT_MS = 20_000, SLOW_REQUEST_TIMEOUT_MS = 60_000;
const IDEMPOTENT = new Set(['GET', 'HEAD', 'PUT', 'DELETE']), RETRIES = 2;

/** A reply the service refused, or one that is not what was asked for (502, `AUX_API_INVALID_RESPONSE`). */
export class ServiceError extends Error {
  override name = 'ServiceError';
  readonly status: number;
  readonly code: string | undefined;
  readonly details: unknown;
  readonly body: unknown;
  constructor(status: number, message: string, code?: string, details?: unknown, body?: unknown) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
    this.body = body;
  }
}

/** A failure that may pass if asked again: no response, 408, 429 or a 5xx. */
export const isTransient = (error: unknown): boolean => !(error instanceof ServiceError) || error.status === 408 || error.status === 429 || error.status >= 500;

export interface RequestOptions {
  body?: unknown;
  /** Sent as `Authorization: Bearer <token>`. */
  token?: string;
  timeoutMs?: number;
  /** Ends the request (and its retries) early, as shutdown does. */
  signal?: AbortSignal | undefined;
  /** Carried only by the post-quantum service channel: to an address this build pins no root for, nothing is sent and the
   * request fails with `AUX_SERVICE_NOT_PINNED`. */
  sealed?: boolean;
}

export interface ServiceClient {
  request<T = unknown>(method: string, path: string, options?: RequestOptions): Promise<T>;
}

export function createServiceClient({baseUrl = SERVICE_API, sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms)), random = Math.random}:
  {baseUrl?: string; sleep?: (ms: number) => Promise<unknown>; random?: () => number} = {}): ServiceClient {
  async function once<T>(method: string, path: string, {body, token, timeoutMs = REQUEST_TIMEOUT_MS, signal, sealed}: RequestOptions): Promise<T> {
    const headers: Record<string, string> = {accept: 'application/json'};
    if (body !== undefined) headers['content-type'] = 'application/json';
    if (token) headers.authorization = `Bearer ${token}`;
    const response = await (sealed ? serviceSealedFetch : serviceFetch)(new URL(path, baseUrl), {method, headers, signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs), ...body === undefined ? {} : {body: JSON.stringify(body)}})
      .catch(error => { throw error instanceof ServiceNotPinnedError ? new ServiceError(0, error.message, 'AUX_SERVICE_NOT_PINNED') : error; });
    const text = await response.text();
    let json: unknown;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      if (response.ok) throw new ServiceError(502, 'The Aux service sent a reply that is not JSON.', 'AUX_API_INVALID_RESPONSE');
    }
    if (response.ok) return json as T;
    // Two shapes: `{error: <message>, code?}`, and the sync and recovery routes' `{error: {code, message}}`.
    const reply = (json && typeof json === 'object' ? json : {}) as {error?: unknown; message?: unknown; code?: unknown; details?: unknown};
    const nested = (reply.error && typeof reply.error === 'object' ? reply.error : {}) as {code?: unknown; message?: unknown};
    const message = typeof reply.error === 'string' ? reply.error : typeof nested.message === 'string' ? nested.message : typeof reply.message === 'string' ? reply.message : `The Aux service answered ${response.status}.`;
    const code = typeof reply.code === 'string' ? reply.code : typeof nested.code === 'string' ? nested.code : undefined;
    throw new ServiceError(response.status, message, code, reply.details, json);
  }
  return {
    async request(method, path, options = {}) {
      for (let attempt = 0; ; attempt++) {
        try {
          return await once(method, path, options);
        } catch (error) {
          if (!IDEMPOTENT.has(method) || attempt >= RETRIES || !isTransient(error) || options.signal?.aborted) throw error;
          await sleep(2000 * 2 ** attempt + random() * 3000);
        }
      }
    },
  };
}
