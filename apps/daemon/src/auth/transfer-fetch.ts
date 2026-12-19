import {serviceFetch} from './service-fetch.ts';

export const TRANSFER_IDLE_MS = 30_000, TRANSFER_ANSWER_MS = 60_000;
/** An upload's commit: the service reads the object back and hashes it before it answers, so 20 s and a second more per MiB. */
export const commitTimeoutMs = (bytes: number) => 20_000 + Math.ceil(bytes / 1_048_576) * 1000;
/** How much of an upload is handed over at a time; each one taken is progress. */
const CHUNK = 64 * 1024;

export type WatchedInit = RequestInit & {
  /** It moves bytes: limited by stalls, not by its length. A byte or string body is sent as a measured stream. */
  transfer?: boolean;
  /** A control call's limit for the whole call. */
  timeoutMs: number;
  idleMs?: number;
  answerMs?: number;
};

/** `fetch` under the call's limit. A transfer's answer is handed on as a stream that keeps its watch until it ends. */
export async function watchedFetch(url: string, {transfer, timeoutMs, idleMs = TRANSFER_IDLE_MS, answerMs = TRANSFER_ANSWER_MS, ...init}: WatchedInit): Promise<Response> {
  if (!transfer) {
    const timeout = AbortSignal.timeout(timeoutMs);
    return serviceFetch(url, {...init, signal: init.signal ? AbortSignal.any([init.signal, timeout]) : timeout});
  }
  const stalled = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  const wait = (ms: number) => {
    clearTimeout(timer);
    timer = setTimeout(() => stalled.abort(new DOMException('The transfer stopped moving.', 'TimeoutError')), ms);
    timer.unref?.();
  };
  const moved = () => wait(idleMs);
  const done = () => clearTimeout(timer);
  const signal = init.signal ? AbortSignal.any([init.signal, stalled.signal]) : stalled.signal;
  const bytes = typeof init.body === 'string' ? Buffer.from(init.body) : init.body instanceof Uint8Array ? init.body : undefined;
  const headers = new Headers(init.headers);
  let body = init.body;
  if (bytes) {
    // The service checks the length it reserved, so the stream carries it.
    headers.set('content-length', String(bytes.byteLength));
    let at = 0;
    body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (at >= bytes.byteLength) {
          wait(answerMs);
          return controller.close();
        }
        controller.enqueue(bytes.subarray(at, at = Math.min(at + CHUNK, bytes.byteLength)));
        moved();
      },
    }, {highWaterMark: 0});
  }
  moved();
  let response: Response;
  try {
    response = await serviceFetch(url, {...init, headers, body, signal, ...bytes ? {duplex: 'half'} : {}} as RequestInit);
  } catch (error) {
    done();
    throw error;
  }
  if (!response.body) {
    done();
    return response;
  }
  moved();
  const watched = response.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      moved();
      controller.enqueue(chunk);
    },
    flush: done,
  }));
  return new Response(watched, {status: response.status, statusText: response.statusText, headers: response.headers});
}
