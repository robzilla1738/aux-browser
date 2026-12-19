// What the live folder drivers share about HTTP: who Aux says it is, reaching a source, reading its answer, and what a
// failed answer means for the folder (gone, signed out, asked to wait) in words Settings shows as they are.
import {BUILD_VERSION} from '../config.ts';
import {FetchError, type FetchContext} from './source.ts';

export const USER_AGENT = `Aux/${BUILD_VERSION} (live folders; +https://withaux.com)`;
/** A runaway guard, not a limit on real sources: no feed or search page comes near 10 MB. */
export const MAX_BODY = 10 * 1024 * 1024;

export type Reach = Pick<FetchContext, 'fetch' | 'signal'>;

/** Why `url` couldn't be reached: offline, unless the fetch was called off, which goes on as it is. */
const unreachable = (reach: Reach, url: string, error: unknown) =>
  reach.signal.aborted ? error : new FetchError('offline', `Aux couldn’t reach ${new URL(url).host}.`);

/** Lets go of an answer's body unread. Not awaited: a teed body's cancel settles only when its other branch lets go too. */
export const discard = (response: Response) => void response.body?.cancel().catch(() => {});

/** One GET of `url`. */
export async function send(reach: Reach, url: string, headers: Record<string, string>, redirect: RequestRedirect = 'follow'): Promise<Response> {
  try {
    return await reach.fetch(url, {headers, redirect, signal: reach.signal});
  } catch (error) {
    throw unreachable(reach, url, error);
  }
}

/** `response`'s body, read as it streams; past MAX_BODY it stops with `tooLarge`. */
export async function readBody(response: Response, reach: Reach, url: string, tooLarge: string): Promise<Uint8Array> {
  if (Number(response.headers.get('content-length')) > MAX_BODY) {
    discard(response);
    throw new FetchError('invalid', tooLarge);
  }
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for await (const chunk of response.body ?? []) {
      if ((size += chunk.byteLength) > MAX_BODY) throw new FetchError('invalid', tooLarge);
      chunks.push(chunk);
    }
  } catch (error) {
    throw error instanceof FetchError ? error : unreachable(reach, url, error);
  }
  return Buffer.concat(chunks);
}

/** A Retry-After header (seconds, or an HTTP date) in milliseconds from `now`. */
export function retryAfter(value: string | null, now = Date.now()): number | undefined {
  if (!value?.trim()) return undefined;
  const ms = /^\d+$/.test(value.trim()) ? Number(value.trim()) * 1000 : Date.parse(value) - now;
  return Number.isFinite(ms) ? Math.max(0, ms) : undefined;
}

/** How long an answer says it stays fresh: Cache-Control max-age, else Expires less Date; nothing when it says not to keep it. */
export function freshFor(headers: Headers): number | undefined {
  const control = new Map((headers.get('cache-control') ?? '').split(',').map(part => {
    const [name = '', value = ''] = part.split('=', 2);
    return [name.trim().toLowerCase(), value.trim().replace(/^"|"$/g, '')];
  }));
  if (control.has('no-cache') || control.has('no-store')) return undefined;
  const ms = control.has('max-age') ? Number(control.get('max-age')) * 1000
    : Date.parse(headers.get('expires') ?? '') - (Date.parse(headers.get('date') ?? '') || Date.now());
  return Number.isFinite(ms) && ms > 0 ? ms : undefined;
}

/** What an answer that isn't 2xx (and isn't a redirect or 304) means for the folder. */
export function statusError(response: Response, url: string): FetchError {
  discard(response);
  const host = new URL(url).host, {status} = response, wait = retryAfter(response.headers.get('retry-after'));
  if (status === 404) return new FetchError('not-found', `${host} has nothing at this address (404).`);
  if (status === 410) return new FetchError('gone', `${host} says this address is gone for good (410).`);
  if (status === 401 || status === 403) return new FetchError('auth', `${host} asks for a sign-in (${status}).`);
  if (status === 429 || (status === 503 && wait !== undefined)) return new FetchError('rate-limited', `${host} asked Aux to check less often.`, wait);
  if (status >= 500) return new FetchError('server', `${host} had a problem (${status}).`);
  return new FetchError('invalid', `${host} answered with an error (${status}).`);
}
