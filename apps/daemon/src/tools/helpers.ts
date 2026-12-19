import {nanoid} from '../ids.ts';
import {isLongSleep, clampTimeout, LONG_SLEEP_SECONDS, DEFAULT_TIMEOUT_MS} from './shell.ts';

// --- webfetch -----------------------------------------------------------------------------------------------------

export const MAX_RESPONSE_BYTES = 5 * 1024 * 1024;
export const INLINE_TEXT_MIME_TYPES: ReadonlySet<string> = new Set(['text/html', 'text/plain']);
export const DEFAULT_HEADERS = Object.freeze({
  Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8,application/signed-exchange;v=b3;q=0.7',
  'Accept-Language': 'en-US,en;q=0.9',
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
});

/** The file name a `Content-Disposition` value gives (the extended `filename*` form first), or null. */
export function getContentDispositionFilename(value: string | null | undefined): string | null {
  if (!value) return null;
  const extended = value.match(/filename\*\s*=\s*([^']*)'[^']*'([^;]+)/i);
  if (extended) {
    try {
      return decodeURIComponent(extended[2]!.trim().replace(/^"|"$/g, ''));
    } catch {
      // A broken escape: try the plain form.
    }
  }
  const plain = value.match(/filename\s*=\s*(?:"((?:\\.|[^"\\])*)"|([^;]+))/i);
  const name = plain ? (plain[1]?.replace(/\\(.)/g, '$1') ?? plain[2]!.trim()) : '';
  return name || null;
}

/** A URL's last path segment, decoded, or null. */
export function getUrlFilename(url: string): string | null {
  try {
    const last = new URL(url).pathname.split('/').pop();
    return last ? decodeURIComponent(last) : null;
  } catch {
    return null;
  }
}

/** The MIME type of a `Content-Type` value, lower-cased; `application/octet-stream` when there is none. */
export const getMimeType = (value: string | null | undefined): string => value?.split(';')[0]!.trim().toLowerCase() || 'application/octet-stream';

/** A download's name made safe to write in the chat's folder: no folder parts, no control or reserved characters. */
export function sanitizeDownloadFilename(name: string | null | undefined): string {
  const base = (name ?? '').split(/[\\/]/).pop()!.replace(/[\u0000-\u001f\u007f<>:"|?*]/g, '_').replace(/^[.\s]+|[.\s]+$/g, '').slice(0, 200);
  return base || 'download';
}

type HeaderSource = {headers?: Record<string, string | string[] | undefined> | {get(name: string): string | null}};
/** One response header as a string (a repeated one joined), whichever kind of response it is. */
export function getHeader(response: HeaderSource, name: string): string | undefined {
  const headers = response.headers;
  if (!headers) return undefined;
  if (typeof (headers as {get?: unknown}).get === 'function') return (headers as {get(name: string): string | null}).get(name) ?? undefined;
  const value = (headers as Record<string, string | string[] | undefined>)[name.toLowerCase()];
  return Array.isArray(value) ? value.join(', ') : value;
}

/** A response's body, refused once it passes 5 MB. */
export async function readResponseBody(response: AsyncIterable<Uint8Array | string>): Promise<Uint8Array> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of response) {
    const bytes = typeof chunk === 'string' ? Buffer.from(chunk) : Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
    size += bytes.length;
    if (size > MAX_RESPONSE_BYTES) throw Error('Response too large (exceeds 5MB limit)');
    chunks.push(bytes);
  }
  return new Uint8Array(Buffer.concat(chunks));
}

/** Whether a page is an anti-bot interstitial rather than the page: a 403, 429 or 503 that carries a challenge's marks. */
export function isCloudflareChallenge(body: string, response: HeaderSource & {statusCode?: number; status?: number}): boolean {
  const status = response.statusCode ?? response.status ?? 200;
  if (![403, 429, 503].includes(status)) return false;
  const fromCloudflare = !!getHeader(response, 'cf-ray') || /cloudflare/i.test(getHeader(response, 'server') ?? '');
  return /<title>\s*Just a moment\.\.\.\s*<\/title>|challenge-platform|_cf_chl_opt|cf-browser-verification/i.test(body) && (fromCloudflare || /cf-chl/i.test(body));
}

/** Converted Markdown tidied: link titles dropped, links on the page's own origin made relative. */
export function normalizeDefuddleMarkdownOutput(markdown: string, url: string): string {
  let origin: string | undefined;
  try {
    origin = new URL(url).origin;
  } catch {
    origin = undefined;
  }
  return markdown.replace(/(!?\[[^\]]*\]\()(<[^>]*>|[^\s)]+)(?:\s+(?:"[^"]*"|'[^']*'|\([^)]*\)))?\)/g, (whole, open: string, target: string) => {
    const address = target.replace(/^<|>$/g, '');
    if (origin) {
      try {
        const resolved = new URL(address, url);
        if (resolved.origin === origin && /^https?:/.test(address)) return `${open}${resolved.pathname}${resolved.search}${resolved.hash})`;
      } catch {
        // Not an address: left as written.
      }
    }
    return `${open}${target})`;
  });
}

export interface CitationSource {
  id: string;
  url: string;
  title?: string;
  excerpt?: string;
}
/** A source the result cites, with a fresh id. */
export function generateCitationSource({url, title, excerpt}: {url: string; title?: string | undefined; excerpt?: string | undefined}): CitationSource {
  return {id: nanoid(), url, ...title ? {title} : {}, ...excerpt ? {excerpt} : {}};
}

/** websearch's result (6.2): each result with a source id, the JSON the model reads, and `details.sources`. */
export function buildWebSearchToolResult({session_id, results}: {session_id: string; results: {url: string; title?: string; publish_date?: string | null; excerpts?: string[]}[]}) {
  const cited = results.map(item => ({...item, source: generateCitationSource({url: item.url, title: item.title, excerpt: item.excerpts?.[0]})}));
  return {
    result: {session_id, results: cited.map(item => ({source_id: item.source.id, url: item.url, title: item.title ?? '', publish_date: item.publish_date ?? null, excerpts: item.excerpts ?? []}))},
    details: {sources: cited.map(item => ({...item.source, ...item.publish_date ? {date: item.publish_date} : {}}))},
  };
}

// `<chat task folder>/tmp`, and the same folder made if missing: tools/session-tmp.ts, which never follows a link there.
export {ensureSessionTmpDir, sessionTmpDir} from './session-tmp.ts';

/** A signal that fires after `timeoutMs` or with `parentSignal`; disposing it (or `using` it) clears the timer. */
export function timeoutScope({timeoutMs, parentSignal}: {timeoutMs: number; parentSignal?: AbortSignal | undefined}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new DOMException(`Timed out after ${Math.round(timeoutMs / 1000)}s`, 'TimeoutError')), timeoutMs);
  const follow = () => controller.abort(parentSignal!.reason);
  if (parentSignal?.aborted) follow();
  else parentSignal?.addEventListener('abort', follow, {once: true});
  const dispose = () => {
    clearTimeout(timer);
    parentSignal?.removeEventListener('abort', follow);
  };
  return {signal: controller.signal, dispose, [Symbol.dispose]: dispose};
}

// --- bash ---------------------------------------------------------------------------------------------------------

export const STATUS_STDOUT = Object.freeze({bytes: 16_384, lines: 400}), STATUS_STDERR = Object.freeze({bytes: 8192, lines: 200});
/** The refusal for a command that is just a long sleep (5.1 rule 1), with the caller's guidance; undefined otherwise. */
export function blockedSleepReason(command: string, guidance: string): string | undefined {
  return isLongSleep(command) ? `A sleep of ${LONG_SLEEP_SECONDS} seconds or more is not run. ${guidance}`.trim() : undefined;
}
/** A requested timeout clamped to 1 s … 10 min, `fallback` when there is none. */
export const resolveTimeoutMs = (requested: number | undefined, fallback = DEFAULT_TIMEOUT_MS): number => clampTimeout(requested, fallback);

// --- edit_file ----------------------------------------------------------------------------------------------------

/** CRLF when the text's first line break is CRLF, else LF. */
export const detectLineEnding = (text: string): '\r\n' | '\n' => {
  const at = text.indexOf('\n');
  return at > 0 && text[at - 1] === '\r' ? '\r\n' : '\n';
};
export const normalizeToLF = (text: string): string => text.replace(/\r\n?/g, '\n');
export const restoreLineEndings = (text: string, ending: string): string => ending === '\r\n' ? text.replace(/\n/g, '\r\n') : text;
export const stripBom = (text: string): {bom: string; text: string} => text.startsWith('\uFEFF') ? {bom: '\uFEFF', text: text.slice(1)} : {bom: '', text};
const diffBody = (diff: string) => diff.split('\n').filter(line => !line.startsWith('+++') && !line.startsWith('---') && !line.startsWith('Index:') && !/^=+$/.test(line));
/** Added and removed lines of a unified diff, not counting its file header. */
export function countChangedDiffLines(diff: string): {linesAdded: number; linesDeleted: number} {
  const body = diffBody(diff);
  return {linesAdded: body.filter(line => line.startsWith('+')).length, linesDeleted: body.filter(line => line.startsWith('-')).length};
}
/** The new file's line number of a unified diff's first change, or undefined when it has none. */
export function getFirstChangedLine(diff: string): number | undefined {
  let line: number | undefined;
  for (const text of diffBody(diff)) {
    const hunk = text.match(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
    if (hunk) {
      line = Number(hunk[1]);
      continue;
    }
    if (line === undefined) continue;
    if (text.startsWith('+') || text.startsWith('-')) return line;
    if (text.startsWith(' ')) line++;
  }
  return undefined;
}

// --- read_file on a skill ------------------------------------------------------------------------------------------

/** One `key: value` of a skill file's front matter, from its first lines; quotes removed. */
export function parseSkillFrontmatterValue(head: string, key: string): string | undefined {
  const lines = head.split(/\r?\n/);
  if (lines[0]?.trim() !== '---') return undefined;
  for (const line of lines.slice(1)) {
    if (line.trim() === '---') break;
    const found = line.match(/^([\w-]+)\s*:\s*(.*?)\s*$/);
    if (found?.[1] === key) return found[2]!.replace(/^(["'])(.*)\1$/, '$2') || undefined;
  }
  return undefined;
}

// --- automations --------------------------------------------------------------------------------------------------

const UNITS: Record<string, number> = {s: 1000, sec: 1000, secs: 1000, second: 1000, seconds: 1000, m: 60_000, min: 60_000, mins: 60_000, minute: 60_000, minutes: 60_000,
  h: 3_600_000, hr: 3_600_000, hrs: 3_600_000, hour: 3_600_000, hours: 3_600_000, d: 86_400_000, day: 86_400_000, days: 86_400_000};
/** `1 run` / `2 runs`. */
export const plural = (count: number, word: string): string => `${count} ${word}${count === 1 ? '' : 's'}`;
/** A duration of number-and-unit parts (`30m`, `1h30m`, `2 hours 15 minutes`) in milliseconds, or undefined. */
export function parseInterval(value: string): number | undefined {
  const text = value.trim().toLowerCase();
  if (!text) return undefined;
  let total = 0, rest = text;
  for (const part of text.matchAll(/(\d+(?:\.\d+)?)\s*([a-z]+)/g)) {
    const unit = UNITS[part[2]!];
    if (!unit) return undefined;
    total += Number(part[1]) * unit;
    rest = rest.replace(part[0], '');
  }
  return rest.replace(/[\s,]|and/g, '') || !total ? undefined : Math.round(total);
}
/** A duration as its largest parts: `30s`, `5m`, `2h`, `1h 30m`, `7d`. */
export function formatInterval(ms: number): string {
  const parts: string[] = [];
  let left = Math.round(ms / 1000);
  for (const [unit, size] of [['d', 86_400], ['h', 3600], ['m', 60], ['s', 1]] as const) {
    if (left >= size) {
      parts.push(`${Math.floor(left / size)}${unit}`);
      left %= size;
    }
  }
  return parts.join(' ') || '0s';
}
/** A time of day as the person reads it here, `3:05 PM`. */
export const formatClock = (at: Date | number): string => new Date(at).toLocaleTimeString('en-US', {hour: 'numeric', minute: '2-digit'});
