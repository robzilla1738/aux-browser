import {createHash, randomUUID} from 'node:crypto';
import {lookup} from 'node:dns/promises';
import {constants} from 'node:fs';
import {lstat, mkdir, open, readFile, realpath, stat} from 'node:fs/promises';
import {isIP} from 'node:net';
import path from 'node:path';
import {lazy} from '../lazy.ts';
import {isPrivateAddress} from '../lasso.ts';
import type {ChannelPlatform} from './helpers.ts';

/** What a platform's message carries for one file (3.1): `url` where the platform gives one, `fileId` on Telegram, whose
 * address is asked for with the bot token at download time and never kept. `voice` marks a voice note. */
export type InboundAttachment = {type?: string; name?: string; mimeType?: string; size?: number; url?: string; fileId?: string; voice?: boolean};
export type StoredAttachment = {id: string; type: 'file'; name: string; mimeType: string; path: string};
/** A file or image ready to upload back to Slack, Telegram, or Discord via `postFiles`. */
export type OutboundAttachment = {data: Buffer; filename: string; mimeType: string; path?: string | undefined};

/** Bounds on outbound channel uploads so one reply never exhausts platform quotas or daemon memory. */
export const OUTBOUND_ATTACHMENT_LIMITS = Object.freeze({maxFiles: 10, maxFileBytes: 25 * 1024 * 1024});

/** A file may be as large as one attached on the Mac (data/attachments.ts, 100 MiB), and every file of a message is taken.
 * A download has 30 s and a second more for each MiB it may hold (its declared size, else the per-file limit). */
export const ATTACHMENT_LIMITS = Object.freeze({fileBytes: 100 * 1024 * 1024, timeoutMs: 30_000, msPerMiB: 1000, redirects: 3});
export const downloadTimeout = (size?: number) => ATTACHMENT_LIMITS.timeoutMs + Math.ceil((size || ATTACHMENT_LIMITS.fileBytes) / (1024 * 1024)) * ATTACHMENT_LIMITS.msPerMiB;
export const ATTACHMENT_TEXT = Object.freeze({perFile: 'Attachment exceeds the per-file limit', refused: 'Attachment address is not one of the platform\'s file hosts',
  privateAddress: 'Attachment address resolves to a private address', redirects: 'Attachment download was redirected too many times', unavailable: 'This connection cannot download attachments'});
export const ATTACHMENT_HOSTS: Readonly<Record<ChannelPlatform, readonly string[]>> = Object.freeze({slack: ['files.slack.com', 'files-origin.slack.com'], telegram: ['api.telegram.org'],
  discord: ['cdn.discordapp.com', 'media.discordapp.net']});

type Resolve = (host: string) => Promise<string[]>;
const resolveHost: Resolve = async host => (await lookup(host, {all: true})).map(entry => entry.address);
// Each connection is checked where it is made, so a name that answers differently the second time cannot reach a private
// address (the lookup before the request is the early refusal; this is the one that holds).
const attachmentDispatcher = lazy('channel-attachment-http', async () => {
  const loaded = await import('undici') as typeof import('undici') & {default?: typeof import('undici')};
  const {Agent} = loaded.default ?? loaded;
  return new Agent({connect: {lookup: (hostname, options, callback) => {
    lookup(hostname, {...options as object, all: true}).then(found => {
      const entries = found as {address: string; family: number}[];
      if (!entries.length || entries.some(entry => isPrivateAddress(entry.address))) return callback(Object.assign(Error(ATTACHMENT_TEXT.privateAddress), {code: 'EACCES'}), '', 0);
      return (options as {all?: boolean}).all ? (callback as unknown as (error: null, list: typeof entries) => void)(null, entries) : callback(null, entries[0]!.address, entries[0]!.family);
    }, error => callback(error as NodeJS.ErrnoException, '', 0));
  }}});
});

export interface FetchOptions {
  /** The most bytes the answer may hold; more, declared or real, fails. */
  limit: number;
  /** Slack's bot token, sent as the request's authorization. */
  token?: string | undefined;
  signal?: AbortSignal | undefined;
  fetcher?: typeof fetch | undefined;
  resolve?: Resolve | undefined;
}
/** One file's bytes from a platform's file host, fetched safely (3.3 step 7). */
export async function fetchPlatformFile(platform: ChannelPlatform, href: string, {limit, token, signal, fetcher = fetch, resolve = resolveHost}: FetchOptions): Promise<Buffer> {
  let target: URL;
  try { target = new URL(href); } catch { throw new Error(ATTACHMENT_TEXT.refused); }
  for (let redirects = 0; ; redirects++) {
    const host = target.hostname.toLowerCase();
    if (target.protocol !== 'https:' || target.username || target.password || !ATTACHMENT_HOSTS[platform].includes(host)) throw new Error(ATTACHMENT_TEXT.refused);
    const addresses = isIP(host) ? [host] : await resolve(host).catch(() => []);
    if (!addresses.length || addresses.some(isPrivateAddress)) throw new Error(ATTACHMENT_TEXT.privateAddress);
    let response: Response;
    try {
      response = await fetcher(target, {redirect: 'manual', signal, dispatcher: await attachmentDispatcher(), ...token ? {headers: {authorization: `Bearer ${token}`}} : {}} as RequestInit);
    } catch (error) {
      // The cause's own text may hold the address.
      throw new Error(signal?.aborted ? 'Attachment download timed out' : `Attachment download failed (${(error as {cause?: {code?: string}; code?: string}).cause?.code ?? (error as {code?: string}).code ?? 'network error'})`);
    }
    const location = response.status >= 300 && response.status < 400 ? response.headers.get('location') : null;
    if (location) {
      await response.body?.cancel();
      if (redirects >= ATTACHMENT_LIMITS.redirects) throw new Error(ATTACHMENT_TEXT.redirects);
      target = new URL(location, target);
      continue;
    }
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(`Attachment download failed (HTTP ${response.status})`);
    }
    if (Number(response.headers.get('content-length') ?? 0) > limit) {
      await response.body?.cancel();
      throw new Error(ATTACHMENT_TEXT.perFile);
    }
    const chunks: Uint8Array[] = [];
    let size = 0;
    for await (const chunk of (response.body ?? []) as AsyncIterable<Uint8Array>) {
      size += chunk.byteLength;
      if (size > limit) throw new Error(ATTACHMENT_TEXT.perFile);
      chunks.push(chunk);
    }
    return Buffer.concat(chunks);
  }
}

/** A Telegram file's bytes: its path asked for with the bot token (`getFile`), then the file itself, both on Telegram's API host. */
export async function fetchTelegramFile(botToken: string, fileId: string, options: FetchOptions): Promise<Buffer> {
  const asked = await fetchPlatformFile('telegram', `https://api.telegram.org/bot${botToken}/getFile?file_id=${encodeURIComponent(fileId)}`, {...options, limit: 65_536});
  const answer = (() => { try { return JSON.parse(asked.toString('utf8')) as {ok?: boolean; result?: {file_path?: string; file_size?: number}}; } catch { return {}; } })();
  const filePath = answer.ok ? answer.result?.file_path : undefined;
  if (!filePath || filePath.split('/').some(part => !part || part === '.' || part === '..')) throw new Error('Attachment download failed (Telegram gave no file)');
  if ((answer.result?.file_size ?? 0) > options.limit) throw new Error(ATTACHMENT_TEXT.perFile);
  return fetchPlatformFile('telegram', `https://api.telegram.org/file/bot${botToken}/${filePath.split('/').map(encodeURIComponent).join('/')}`, options);
}

/** A file's name in the chat's folder (3.3 step 7): letters, digits, `.`, `_` and `-` kept, at most 120 characters, else `file.bin`. */
export const storedName = (given: string | undefined): string => {
  const name = path.basename((given ?? '').replace(/\\/g, '/')).replace(/[^A-Za-z0-9._-]/g, '').slice(0, 120);
  return /[A-Za-z0-9]/.test(name) ? name : 'file.bin';
};

/**
 * A message's files, downloaded into `<folder>/attachments/` as `<uuid>-<name>` (3.3 step 7). `download` is the
 * connection's (its platform's hosts and token). `awaited` is the write boundary. A file over the limit, a failed download
 * or a folder that is not a plain directory fails the whole message; nothing is handed on then.
 */
export async function saveAttachments(folder: string, offered: readonly InboundAttachment[], download: (attachment: InboundAttachment, options: {limit: number; signal: AbortSignal}) => Promise<Buffer>,
  awaited: <T>(write: () => Promise<T>) => Promise<T>): Promise<StoredAttachment[]> {
  const saved: StoredAttachment[] = [], directory = path.join(folder, 'attachments');
  if (offered.some(attachment => (attachment.size ?? 0) > ATTACHMENT_LIMITS.fileBytes)) throw new Error(ATTACHMENT_TEXT.perFile);
  for (const attachment of offered) {
    const bytes = await download(attachment, {limit: ATTACHMENT_LIMITS.fileBytes, signal: AbortSignal.timeout(downloadTimeout(attachment.size))});
    if (bytes.byteLength > ATTACHMENT_LIMITS.fileBytes) throw new Error(ATTACHMENT_TEXT.perFile);
    const id = randomUUID(), name = `${id}-${storedName(attachment.name)}`;
    await awaited(async () => {
      await mkdir(directory, {recursive: true});
      // A plain directory of the chat's own, and a new file in it: a link planted there is never followed.
      if (!(await lstat(directory)).isDirectory()) throw new Error('The chat\'s attachments folder is not a folder');
      const file = await open(path.join(directory, name), constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
      try { await file.writeFile(bytes); } finally { await file.close(); }
    });
    saved.push({id, type: 'file', name: storedName(attachment.name), mimeType: attachment.mimeType ?? 'application/octet-stream', path: `./attachments/${name}`});
  }
  return saved;
}

const MIME_BY_EXT: Readonly<Record<string, string>> = Object.freeze({
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.svg': 'image/svg+xml',
  '.pdf': 'application/pdf', '.txt': 'text/plain', '.md': 'text/markdown', '.csv': 'text/csv', '.json': 'application/json',
  '.html': 'text/html', '.htm': 'text/html', '.xml': 'application/xml', '.yaml': 'application/yaml', '.yml': 'application/yaml',
  '.diff': 'text/x-diff', '.patch': 'text/x-patch', '.log': 'text/plain', '.ts': 'text/plain', '.tsx': 'text/plain',
  '.js': 'text/javascript', '.mjs': 'text/javascript', '.py': 'text/x-python', '.sh': 'text/x-shellscript',
  '.zip': 'application/zip', '.tar': 'application/x-tar', '.gz': 'application/gzip',
  '.ogg': 'audio/ogg', '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.mp4': 'video/mp4',
});
const EXT_BY_MIME: Readonly<Record<string, string>> = Object.freeze({
  'image/png': '.png', 'image/jpeg': '.jpg', 'image/gif': '.gif', 'image/webp': '.webp', 'image/svg+xml': '.svg', 'application/pdf': '.pdf',
});

export function mimeTypeForFilename(filename: string): string {
  return MIME_BY_EXT[path.extname(filename).toLowerCase()] ?? 'application/octet-stream';
}

const isWithinRoot = (candidate: string, root: string) => candidate === root || candidate.startsWith(root + path.sep);

async function readContainedFile(candidate: string, roots: readonly string[]): Promise<{real: string; data: Buffer; filename: string; mimeType: string} | null> {
  const real = await realpath(candidate).catch(() => null);
  if (!real || (roots.length > 0 && !roots.some(root => isWithinRoot(real, root)))) return null;
  const info = await stat(real).catch(() => null);
  if (!info?.isFile() || info.size <= 0 || info.size > OUTBOUND_ATTACHMENT_LIMITS.maxFileBytes) return null;
  const data = await readFile(real).catch(() => null);
  if (!data || data.byteLength > OUTBOUND_ATTACHMENT_LIMITS.maxFileBytes) return null;
  const filename = storedName(path.basename(real));
  return {real, data, filename, mimeType: mimeTypeForFilename(filename)};
}

/** Markdown links/images pointing to local chat artifacts (`attachments/...`, `artifacts/...`, `tmp/...`). */
export const LOCAL_ARTIFACT_LINK_RE = /!?\[([^\]]*)\]\(((?:\.\/)?(?:attachments|artifacts|tmp)\/[^)\s]+)\)/g;

/**
 * Collects files and inline images produced during a channel run so `postFiles` can upload them alongside the final reply:
 * - Markdown links/images in `replyText` resolving strictly inside `baseFolder` (`attachments/`, `artifacts/`, `tmp/`).
 * - Tool-result inline image blocks (`{type: 'image', data, mimeType}`) such as browser screenshots.
 * - Tool-result artifact paths inside `baseFolder`.
 */
export async function collectOutboundArtifacts(
  replyText: string,
  rows: readonly unknown[],
  baseFolder: string,
): Promise<{files: OutboundAttachment[]; uploadedRefs: Set<string>}> {
  const baseReal = baseFolder ? await realpath(baseFolder).catch(() => null) : null;
  const files: OutboundAttachment[] = [], uploadedRefs = new Set<string>(), seenPaths = new Set<string>(), seenHashes = new Set<string>();
  const addFile = (entry: OutboundAttachment, dedupePath?: string) => {
    if (files.length >= OUTBOUND_ATTACHMENT_LIMITS.maxFiles) return false;
    if (dedupePath && seenPaths.has(dedupePath)) return true;
    const hash = createHash('sha256').update(entry.data).digest('hex');
    if (seenHashes.has(hash)) return true;
    if (dedupePath) seenPaths.add(dedupePath);
    seenHashes.add(hash);
    files.push(entry);
    return true;
  };
  // 1. Markdown links/images inside replyText pointing to chat-local artifact folders.
  if (baseReal && replyText) {
    LOCAL_ARTIFACT_LINK_RE.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = LOCAL_ARTIFACT_LINK_RE.exec(replyText)) !== null) {
      const rawRef = match[2]!;
      let decoded = rawRef;
      try { decoded = decodeURIComponent(rawRef); } catch { /* keep raw */ }
      if (decoded.split('/').some(part => part === '..')) continue;
      const loaded = await readContainedFile(path.resolve(baseReal, decoded), [baseReal]);
      if (!loaded) continue;
      if (addFile({data: loaded.data, filename: loaded.filename, mimeType: loaded.mimeType, path: loaded.real}, loaded.real)) {
        uploadedRefs.add(rawRef);
      }
    }
  }
  // 2. Inline images & saved artifact paths from tool results produced during this run.
  let inlineIndex = 0;
  for (const row of rows) {
    const msg = (row && typeof row === 'object' && 'msg' in row ? (row as {msg?: unknown}).msg : row) as {
      role?: string; toolName?: string; content?: unknown; details?: Record<string, unknown>;
    } | undefined;
    if (!msg || msg.role !== 'toolResult') continue;
    if (Array.isArray(msg.content)) {
      for (const block of msg.content) {
        if (!block || typeof block !== 'object') continue;
        const image = block as {type?: string; data?: string; mimeType?: string};
        if (image.type !== 'image' || typeof image.data !== 'string' || !image.data.length) continue;
        const data = Buffer.from(image.data, 'base64');
        if (!data.byteLength || data.byteLength > OUTBOUND_ATTACHMENT_LIMITS.maxFileBytes) continue;
        const mimeType = typeof image.mimeType === 'string' && image.mimeType.startsWith('image/') ? image.mimeType : 'image/png';
        const ext = EXT_BY_MIME[mimeType] ?? '.png';
        const prefix = msg.toolName && /screen|browser|canvas/i.test(msg.toolName) ? 'screenshot' : 'image';
        addFile({data, filename: `${prefix}-${++inlineIndex}${ext}`, mimeType});
      }
    }
    if (baseReal && msg.details && typeof msg.details === 'object') {
      const candidates: string[] = [];
      for (const field of ['savedPath', 'artifactPath'] as const) {
        if (typeof msg.details[field] === 'string') candidates.push(msg.details[field] as string);
      }
      for (const listField of ['artifacts', 'files'] as const) {
        const list = msg.details[listField];
        if (!Array.isArray(list)) continue;
        for (const item of list) {
          if (typeof item === 'string') candidates.push(item);
          else if (item && typeof item === 'object' && typeof (item as {path?: unknown}).path === 'string') candidates.push((item as {path: string}).path);
        }
      }
      for (const candidate of candidates) {
        const resolved = path.isAbsolute(candidate) ? candidate : path.resolve(baseReal, candidate);
        const loaded = await readContainedFile(resolved, [baseReal]);
        if (loaded) addFile({data: loaded.data, filename: loaded.filename, mimeType: loaded.mimeType, path: loaded.real}, loaded.real);
      }
    }
  }
  return {files, uploadedRefs};
}

/** Loads explicit local file paths (used by routine-to-channel and heartbeat deliveries). */
export async function loadOutboundFilesFromPaths(paths: readonly string[], allowedRoots?: readonly string[]): Promise<OutboundAttachment[]> {
  const roots = allowedRoots ? (await Promise.all(allowedRoots.map(root => realpath(root).catch(() => null)))).filter((root): root is string => !!root) : [];
  const files: OutboundAttachment[] = [], seen = new Set<string>();
  for (const candidate of paths) {
    if (files.length >= OUTBOUND_ATTACHMENT_LIMITS.maxFiles) break;
    const loaded = await readContainedFile(candidate, roots);
    if (!loaded || seen.has(loaded.real)) continue;
    seen.add(loaded.real);
    files.push({data: loaded.data, filename: loaded.filename, mimeType: loaded.mimeType, path: loaded.real});
  }
  return files;
}
