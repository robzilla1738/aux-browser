import {lookup} from 'node:dns/promises';
import {closeSync, createWriteStream} from 'node:fs';
import {stat} from 'node:fs/promises';
import {isIP} from 'node:net';
import {Readable} from 'node:stream';
import {pipeline} from 'node:stream/promises';
import {Type} from 'typebox';
import {BUILD_PORTS} from '../config.ts';
import {htmlToReadableMarkdown} from '../html-markdown.ts';
import {text, type Tool} from './common.ts';
import {isLocalAddress, siteOf} from './websearch.ts';
import {openNewSessionTmpFile} from './session-tmp.ts';
import {DEFAULT_HEADERS, generateCitationSource, getContentDispositionFilename, getMimeType, getUrlFilename, INLINE_TEXT_MIME_TYPES,
  isCloudflareChallenge, MAX_RESPONSE_BYTES, normalizeDefuddleMarkdownOutput, sanitizeDownloadFilename, timeoutScope} from './helpers.ts';

const MAX_REDIRECTS = 20, REDDIT_HOSTS = ['reddit.com', 'www.reddit.com', 'sh.reddit.com'];
/** How much of a body too big to read inline (past 5 MB, saved to a file) the result shows. */
const HEAD_BYTES = 64 * 1024;
const NO_COOKIES = 'This chat sends no cookies: it has no browser here, or an unpaired channel sender started it.';
const citation = (id: string) => `<webfetch-citation source_id="${id}" />`;
const MARKDOWN_MIME_TYPES: ReadonlySet<string> = new Set(['text/markdown', 'text/x-markdown']);
/** Headers `webfetch` sends: prefers Markdown twins when a site negotiates them, while `download` keeps `DEFAULT_HEADERS`. */
export const WEBFETCH_HEADERS = Object.freeze({
  ...DEFAULT_HEADERS,
  Accept: 'text/markdown, text/x-markdown;q=0.95, text/html;q=0.9, application/xhtml+xml;q=0.9, application/xml;q=0.8, */*;q=0.7',
});
/** A Markdown page's title from top-level YAML frontmatter `title:` or its first ATX `# ` heading. */
function markdownTitle(markdown: string): string | undefined {
  const lines = markdown.replace(/^\uFEFF/, '').split(/\r?\n/);
  let index = 0;
  if (lines[0]?.trim() === '---' && /^[\w.-]+\s*:/.test(lines[1] ?? '')) {
    let end = -1;
    for (let i = 1; i < lines.length; i++) {
      const trimmed = lines[i]!.trim();
      if (trimmed === '---' || trimmed === '...') { end = i; break; }
    }
    if (end > 0) {
      for (let i = 1; i < end; i++) {
        const match = lines[i]!.match(/^title\s*:\s*(.*?)\s*$/i);
        if (!match) continue;
        const raw = match[1]!;
        const value = raw.length >= 2 && raw[0] === '"' && raw.at(-1) === '"'
          ? raw.slice(1, -1).replace(/\\(["\\])/g, '$1')
          : raw.length >= 2 && raw[0] === "'" && raw.at(-1) === "'"
            ? raw.slice(1, -1).replace(/''/g, "'")
            : raw;
        if (value.trim()) return value.trim();
      }
      index = end + 1;
    }
  }
  let fence: string | undefined;
  for (let i = index; i < lines.length; i++) {
    const line = lines[i]!;
    const toggle = line.match(/^\s{0,3}(`{3,}|~{3,})/);
    if (toggle) {
      if (!fence) fence = toggle[1]![0]!.repeat(toggle[1]!.length);
      else if (line.trim().startsWith(fence) && line.trim().replaceAll(fence[0]!, '') === '') fence = undefined;
      continue;
    }
    if (fence) continue;
    const heading = line.match(/^\s{0,3}#\s+(.+?)(?:\s+#+\s*)?$/);
    if (heading?.[1]) return heading[1].trim();
  }
  return undefined;
}
/** Query parameters that only track a click (DM-5): they tell the model nothing and a link works without them. */
const TRACKING = /^(?:utm_[a-z_]+|fbclid|gclid|dclid|gbraid|wbraid|msclkid|yclid|igshid|mc_cid|mc_eid|_hsenc|_hsmi|mkt_tok|vero_id)$/i;
/** A link or image address in the page's Markdown without its tracking parameters; anything else as written. */
export function withoutTracking(markdown: string): string {
  return markdown.replace(/(!?\[[^\]]*\]\()([^\s)]+)/g, (whole, open: string, target: string) => {
    const query = target.indexOf('?');
    if (query < 0) return whole;
    const hash = target.indexOf('#', query), search = target.slice(query + 1, hash < 0 ? undefined : hash);
    const name = (pair: string) => { const raw = pair.split('=')[0]!; try { return decodeURIComponent(raw); } catch { return raw; } };
    const kept = search.split('&').filter(pair => pair && !TRACKING.test(name(pair)));
    if (kept.length === search.split('&').filter(Boolean).length) return whole;
    return `${open}${target.slice(0, query)}${kept.length ? `?${kept.join('&')}` : ''}${hash < 0 ? '' : target.slice(hash)}`;
  });
}

export interface WebFetchContext {
  /** The chat's task folder: downloads go to its `tmp`. */
  taskDir: string;
  /** The write boundary's `sync` and `outputStream`, for the download; run as they are when not given (tests). */
  write?: <R>(work: () => R) => R;
  stream?: <S extends {end(): unknown; once(event: 'close' | 'error', listener: (error?: unknown) => void): unknown}>(open: () => S) => S;
  /** The chat's gate for a redirect's address; throws to refuse. The first address passed the gate before the call. */
  permitUrl(url: string): void | Promise<void>;
  /** The profile's cookies for this address (https, or http on the person's own network), the one being fetched now (`crossSite`: reached by a redirect from another
   * site); throws when the chat may not read it signed in. */
  cookiesFor?(url: string, hop: {crossSite: boolean; toolCallId: string; signal?: AbortSignal}): Promise<string>;
  /** The daemon's active local port, for its static channel setup guides. */
  daemonPort?: number | undefined;
  /** Which addresses are this Mac's or its network's, and the addresses behind a name: websearch's check and the system's
   * lookup when not given (tests, which read their own local server). */
  local?(url: URL): boolean;
  lookup?(hostname: string): Promise<{address: string; family: number}[]>;
  /** An address on this Mac or its network (loopback, private, `.local`, Tailscale): resolves when the chat may read it
   * (Read only and Full access read it; Auto asks once per host), throws to refuse. Without it no such address is read. */
  permitLocal?(url: URL, hop: {toolCallId: string; signal?: AbortSignal}): Promise<void>;
  /** The page as the chat's own browser renders it, in a background agent tab: for a site whose bot check a plain fetch
   * can't pass. Absent in a chat with no browser. `shown`: a check that still needs a person was brought to the front. */
  readInBrowser?(url: string, signal?: AbortSignal): Promise<{url: string; html: string; challenge: boolean; shown?: boolean}>;
}

const LOCAL = 'AUX_LOCAL_ADDRESS';
const refused = (host: string) => Object.assign(new Error(`webfetch does not read addresses on this Mac or its local network from this chat (${host}).`), {code: LOCAL});
const bare = (host: string) => host.replace(/^\[|\]$/g, '').replace(/\.$/, '').toLowerCase();
/** The daemon's public, static channel setup guides: the one Aux port webfetch may read. The exact IPv4 loopback literal is
 * required, so no DNS answer can widen this beyond the machine the agent already runs on. */
export const isDaemonHelpAddress = (url: URL, daemonPort = BUILD_PORTS.daemon): boolean =>
  url.protocol === 'http:' && !url.username && !url.password && url.hostname === '127.0.0.1' && url.port === String(daemonPort) && !url.search && !url.hash && /^\/help\/channels-[a-z0-9-]+\.md$/.test(url.pathname);
/** One fetch's admissions: the hosts it was let read on this Mac's network. */
type Admitted = {local: Set<string>};

/** The pool webfetch connects through. Each connection's addresses are checked as it is made: a local one only for a host
 * this fetch admitted as local.
 * It is given to the daemon's fetch, which is this same undici's (http-client.ts): a runtime's built-in fetch speaks only to
 * a pool of the undici it carries (Node 24's refuses this one: `invalid onRequestStart method`). */
async function checkedConnections(context: WebFetchContext, admitted: () => Admitted | undefined) {
  // undici is CommonJS: bundled, its exports arrive as the module's default. Loaded with the first fetch, not the daemon.
  const loaded = await import('undici') as typeof import('undici') & {default?: typeof import('undici')}, {Agent} = loaded.default ?? loaded;
  const local = context.local ?? isLocalAddress;
  const isLocal = (address: string) => {
    try {
      return local(new URL(`http://${isIP(address) === 6 ? `[${address}]` : address}/`));
    } catch {
      return true;
    }
  };
  return new Agent({allowH2: false, connect: {lookup: (hostname, options, callback) => {
    (context.lookup?.(hostname) ?? lookup(hostname, {...options as object, all: true}) as Promise<{address: string; family: number}[]>).then(found => {
      const host = bare(hostname), allowed = admitted();
      const refusedEntry = found.find(entry => isLocal(entry.address) && !allowed?.local.has(host));
      if (!found.length || refusedEntry) return callback(refused(hostname), '', 0);
      return (options as {all?: boolean}).all ? (callback as unknown as (error: null, list: typeof found) => void)(null, found) : callback(null, found[0]!.address, found[0]!.family);
    }, error => callback(error as NodeJS.ErrnoException, '', 0));
  }}});
}

/** Decides one hop before it is fetched: admitted as local through `permitLocal` when its text or its name's answer is on
 * this Mac's network, and otherwise public. */
async function admitHop(context: WebFetchContext, target: URL, admitted: Admitted, hop: {toolCallId: string; signal?: AbortSignal}) {
  const host = bare(target.hostname), local = context.local ?? isLocalAddress;
  let addresses: string[] = [host];
  if (!isIP(host)) {
    const found = await (context.lookup?.(host) ?? lookup(host, {all: true})).catch(() => undefined);
    // A name that doesn't resolve here is left to the fetch, which fails on it; its text alone decides.
    if (found?.length) addresses = [host, ...found.map(entry => entry.address)];
  }
  const isLocal = (address: string) => {
    try {
      return local(new URL(`${target.protocol}//${isIP(address) === 6 ? `[${address}]` : address}${target.port ? `:${target.port}` : ''}/`));
    } catch {
      return true;
    }
  };
  if (!addresses.some(isLocal) || admitted.local.has(host)) return;
  if (!context.permitLocal) throw refused(target.host);
  await context.permitLocal(target, hop);
  admitted.local.add(host);
}

// Only retry a GET when the socket failed before response headers arrived. Redirects, TLS failures,
// HTTP errors, permission decisions and partial bodies are never replayed here.
const TRANSIENT = new Set(['UND_ERR_SOCKET', 'ECONNRESET', 'EPIPE', 'EAI_AGAIN']);
async function readHeaders(target: URL, init: RequestInit) {
  for (let attempt = 0; ; attempt++) {
    init.signal?.throwIfAborted();
    try {
      return await fetch(target, init);
    } catch (error) {
      init.signal?.throwIfAborted();
      const cause = error instanceof Error ? error.cause as NodeJS.ErrnoException | undefined : undefined;
      if (cause?.code === LOCAL) throw cause;
      if (!cause?.code) throw error;
      if (!attempt && TRANSIENT.has(cause.code)) continue;
      throw new Error(`Could not reach ${target.host} (${cause.code}).`, {cause: error});
    }
  }
}

async function fetchChecked(context: WebFetchContext, url: URL, init: RequestInit, connections: () => Promise<unknown>, admitted: Admitted, hop: {toolCallId: string; signal?: AbortSignal},
  cookiesFor?: (url: string, crossSite: boolean) => Promise<string>, plain?: Set<string>): Promise<Response> {
  let target = url;
  const sites = new Set<string>();
  for (let redirects = 0; ; redirects++) {
    const daemonHelp = isDaemonHelpAddress(target, context.daemonPort);
    if (!daemonHelp) await admitHop(context, target, admitted, hop);
    if (redirects || cookiesFor) await context.permitUrl(target.href);
    init.signal?.throwIfAborted();
    const headers = new Headers(init.headers), site = siteOf(target);
    // Over https, or plain http to a host on the person's own network this fetch admitted (a signed-in local app, a NAS):
    // a plain hop to the public web goes without them, and the result says so (N4).
    if (cookiesFor && (target.protocol === 'https:' || admitted.local.has(bare(target.hostname)))) {
      const cookie = await cookiesFor(target.href, [...sites].some(earlier => earlier !== site));
      if (cookie) headers.set('cookie', cookie);
    } else if (cookiesFor) plain?.add(target.host);
    sites.add(site);
    init.signal?.throwIfAborted();
    const response = await readHeaders(target, {...init, headers, redirect: 'manual', ...daemonHelp ? {} : {dispatcher: await connections()}} as RequestInit);
    const location = response.status >= 300 && response.status < 400 ? response.headers.get('location') : null;
    if (!location) return response;
    await response.body?.cancel();
    if (redirects >= MAX_REDIRECTS) throw new Error('Too many redirects');
    target = new URL(location, target);
    if (target.protocol !== 'http:' && target.protocol !== 'https:') throw new Error('URL must start with http:// or https://');
  }
}

/** The body as text up to 5 MB; past that the whole body is saved to the chat's `tmp` and `saved` names the file. */
async function readCapped(context: WebFetchContext, response: Response, url: string): Promise<{body: string; saved?: {file: string; size: number}}> {
  const chunks: Uint8Array[] = [], iterator = ((response.body ?? []) as AsyncIterable<Uint8Array>)[Symbol.asyncIterator]();
  let size = 0;
  for (let next = await iterator.next(); !next.done; next = await iterator.next()) {
    size += next.value.byteLength;
    chunks.push(next.value);
    if (size <= MAX_RESPONSE_BYTES) continue;
    // Too big to read inline: what came so far and the rest go to a file, and the model reads it from there.
    const name = sanitizeDownloadFilename(getUrlFilename(response.url || url) || 'page');
    const {file, fd} = (context.write ?? (work => work()))(() => openNewSessionTmpFile(context.taskDir, name.includes('.') ? name : `${name}.txt`));
    async function* rest() {
      yield* chunks;
      for (let more = await iterator.next(); !more.done; more = await iterator.next()) yield more.value;
    }
    let stream: ReturnType<typeof createWriteStream> | undefined;
    try {
      stream = (context.stream ?? (open => open()))(() => createWriteStream(file, {fd}));
      await pipeline(Readable.from(rest()), stream);
    } catch (error) {
      if (!stream) {
        try { closeSync(fd); } catch { /* already closed */ }
      }
      throw error;
    }
    const saved = {file, size: (await stat(file)).size};
    return {body: Buffer.concat(chunks).subarray(0, HEAD_BYTES).toString('utf8'), saved};
  }
  return {body: Buffer.concat(chunks).toString('utf8')};
}

/** What a fetched response gives the model: a page or plain text as text, anything else downloaded to the chat's `tmp`. */
async function pageResult(context: WebFetchContext, response: Response, url: string, includeImages: boolean, plain: Set<string>, signal?: AbortSignal) {
  const statusLine = [plain.size ? `[Aux] Sent without the user’s cookies to ${[...plain].join(', ')}: they go only over https, or to a host on your own network.` : '',
    response.status < 200 || response.status >= 300 ? `HTTP ${response.status} ${response.statusText ?? ''}` : ''].filter(Boolean).join('\n');
  const contentType = response.headers.get('content-type')?.toLowerCase() ?? '', mime = getMimeType(contentType), disposition = response.headers.get('content-disposition');
  const isMarkdown = MARKDOWN_MIME_TYPES.has(mime);
  // Anything that is not a page, Markdown, or plain text is saved, and the model is told where.
  if (/^attachment(?:\s*;|$)/i.test(disposition ?? '') || (!INLINE_TEXT_MIME_TYPES.has(mime) && !isMarkdown)) {
    const name = sanitizeDownloadFilename(getContentDispositionFilename(disposition) ?? getUrlFilename(response.url || url));
    // A new file, never one a command of the chat's put under the name: a second download of a name is `name-2`.
    const {file, fd} = (context.write ?? (work => work()))(() => openNewSessionTmpFile(context.taskDir, name));
    let stream: ReturnType<typeof createWriteStream> | undefined;
    try {
      if (response.body) {
        stream = (context.stream ?? (open => open()))(() => createWriteStream(file, {fd}));
        await pipeline(Readable.fromWeb(response.body as never), stream);
      } else {
        closeSync(fd);
      }
    } catch (error) {
      if (!stream) {
        try { closeSync(fd); } catch { /* already closed */ }
      }
      throw error;
    }
    const {size} = await stat(file), source = generateCitationSource({url, title: name});
    return text(`${citation(source.id)}\n${statusLine}\nDownloaded to: ${file}\nMIME type: ${mime}\nFile size: ${size} bytes`, {sources: [source], title: name});
  }
  const {body, saved} = await readCapped(context, response, url);
  if (saved) {
    const source = generateCitationSource({url});
    return text(`${citation(source.id)}\n${statusLine}\nThis response is ${saved.size} bytes, too long to read here: the whole of it is saved to ${saved.file} (${mime || 'text'}). Read it from there with read_file or rg. Its first ${HEAD_BYTES / 1024} KB:\n\n${body}`, {sources: [source], saved: saved.file});
  }
  if (isMarkdown) {
    const title = markdownTitle(body);
    const source = generateCitationSource({url, title});
    return text(`${citation(source.id)}\n${statusLine}\n${withoutTracking(body)}`, {sources: [source], ...title ? {title} : {}});
  }
  if (!contentType.includes('text/html')) {
    const source = generateCitationSource({url});
    return text(`${citation(source.id)}\n${statusLine}\n${body}`, {sources: [source]});
  }
  let html = body, read = url, status = statusLine;
  if (isCloudflareChallenge(body, response)) {
    if (!context.readInBrowser) throw new Error('This site checks for a person before showing the page, and this chat has no browser to read it in. Open it in a tab instead.');
    const rendered = await context.readInBrowser(url, signal);
    if (rendered.challenge) throw new Error(rendered.shown
      ? `${new URL(url).host} wants a person to pass its check; it is open in front of the user now. Ask them to complete it, then read the page again.`
      : `${new URL(url).host} wants a person to pass its check before it shows the page. Ask the user to open it and pass the check (computer_handoff), then read it again.`);
    html = rendered.html;
    read = rendered.url || url;
    status = '[Aux] Read in the browser: this site checks plain fetches for a person.';
  }
  const page = await htmlToReadableMarkdown({html, url: read, options: {removeImages: !includeImages} as never});
  const source = generateCitationSource({url, title: page.title, excerpt: page.description});
  return text(`${citation(source.id)}\n${status}\n${withoutTracking(normalizeDefuddleMarkdownOutput(page.content, url))}`, {sources: [source], title: page.title, faviconUrl: page.favicon});
}

/** A transport shared by readable fetches and downloads. Admissions stay live until the caller consumes the body. */
export function createWebRequester(context: WebFetchContext) {
  let pool: Promise<{close(): Promise<void>}> | undefined;
  const calls = new Set<Admitted>();
  const union = (): Admitted => ({local: new Set([...calls].flatMap(call => [...call.local]))});
  const connections = () => pool ??= checkedConnections(context, union) as Promise<{close(): Promise<void>}>;
  return {
    async request<T>(target: URL, hop: {toolCallId: string; signal?: AbortSignal | undefined; useCookies?: boolean | undefined; headers?: HeadersInit | undefined},
      consume: (response: Response, plain: Set<string>) => Promise<T>): Promise<T> {
      if (target.protocol !== 'http:' && target.protocol !== 'https:') throw new Error('URL must start with http:// or https://');
      const cookiesFor = context.cookiesFor;
      if (hop.useCookies && !cookiesFor) throw new Error(NO_COOKIES);
      const admitted: Admitted = {local: new Set()}, plain = new Set<string>();
      const location = {toolCallId: hop.toolCallId, ...hop.signal ? {signal: hop.signal} : {}};
      calls.add(admitted);
      try {
        const response = await fetchChecked(context, target, {method: 'GET', headers: hop.headers ?? DEFAULT_HEADERS, signal: hop.signal ?? null}, connections, admitted, location,
          hop.useCookies && cookiesFor ? (url, crossSite) => cookiesFor(url, {...location, crossSite}) : undefined, plain);
        try {
          return await consume(response, plain);
        } finally {
          if (!response.bodyUsed) await response.body?.cancel();
        }
      } finally {
        calls.delete(admitted);
      }
    },
    async close() {
      const open = pool;
      pool = undefined;
      await (await open?.catch(() => undefined))?.close().catch(() => undefined);
    },
  };
}

export function createWebFetchTool(context: WebFetchContext, description = ''): Tool<{url: string; timeout?: number; include_images?: boolean; useCookies?: boolean}> & {close(): Promise<void>} {
  const requester = createWebRequester(context);
  return {
    name: 'webfetch', label: 'webfetch', description,
    parameters: Type.Object({url: Type.String(), timeout: Type.Optional(Type.Number()), include_images: Type.Optional(Type.Boolean()), useCookies: Type.Optional(Type.Boolean())}),
    async execute(toolCallId, {url, timeout, include_images: includeImages, useCookies}, signal) {
      if (!url.startsWith('http://') && !url.startsWith('https://')) throw new Error('URL must start with http:// or https://');
      // The owner can stop a read at any time. Only start an Aux deadline if the caller asked
      // for one. Node treats a timeout outside the signed 32-bit range as one millisecond.
      const ms = (timeout ?? 0) * 1_000;
      using scope = ms > 0 && ms <= 2_147_483_647 ? timeoutScope({timeoutMs: ms, parentSignal: signal}) : undefined;
      const target = new URL(url);
      if (REDDIT_HOSTS.includes(target.hostname)) target.hostname = 'old.reddit.com';
      // Keep the timeout and parent cancellation attached through the asynchronous read.
      const hop = {toolCallId, signal: scope?.signal ?? signal, useCookies};
      const read = (response: Response, plain: Set<string>) =>
        // The browser's read waits on the page, not the fetch's timeout: only the chat's stop ends it.
        pageResult(context, response, url, !!includeImages, plain, signal);
      const negotiated = await requester.request(target, {...hop, headers: WEBFETCH_HEADERS}, (response, plain) =>
        response.status === 406 ? Promise.resolve(undefined) : read(response, plain));
      if (negotiated) return negotiated;
      return await requester.request(target, {...hop, headers: DEFAULT_HEADERS}, read);
    },
    close: requester.close,
  };
}
