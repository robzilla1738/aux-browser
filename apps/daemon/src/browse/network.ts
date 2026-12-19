// A page's requests, response bodies, WebSocket/SSE frames, request mocking (`Fetch.enable`),
// network/CPU throttling, and device/media/color-scheme emulation from its DevTools session.
// Requests come from the Network domain Aux enables on agent tabs, the newest 100,000 kept;
// a stop with a path saves a HAR 1.2 file with every header and cookie as the browser sent and got them.

export interface NetworkPage {
  targetId: string;
  sessionId: string;
  closed?: boolean;
  parked?: boolean;
  url?(): string;
  ensureAttached?(): Promise<void>;
  hasSession?(sessionId: string): boolean;
  send(method: string, params?: Record<string, unknown>): Promise<unknown>;
  sendInSession?(sessionId: string, method: string, params?: Record<string, unknown>): Promise<unknown>;
}
export type CdpEvent = {method: string; params: unknown; sessionId?: string};
export interface NetworkEntry {requestId: string; method: string; url: string; type: string; status: number; mimeType: string; size: number; ms: number; failed?: string}

export interface WebSocketFrame {
  direction: 'sent' | 'received';
  opcode: number;
  data: string;
  time: number;
}
export interface WebSocketEntry {
  requestId: string;
  url: string;
  closed: boolean;
  frames: WebSocketFrame[];
}
export interface SseEventEntry {
  requestId: string;
  url: string;
  eventName: string;
  eventId: string;
  data: string;
  time: number;
}

export interface NetworkMockRule {
  id?: string | undefined;
  urlPattern: string;
  method?: string | undefined;
  resourceType?: string | undefined;
  status?: number | undefined;
  headers?: Record<string, string> | undefined;
  body?: string | undefined;
  contentType?: string | undefined;
  fail?: 'Failed' | 'Aborted' | 'TimedOut' | 'AccessDenied' | 'ConnectionClosed' | 'ConnectionReset' | 'ConnectionRefused' | 'ConnectionAborted' | 'ConnectionFailed' | 'NameNotResolved' | 'InternetDisconnected' | 'AddressUnreachable' | 'BlockedByClient' | 'BlockedByResponse' | undefined;
  delayMs?: number | undefined;
  times?: number | undefined;
}

export interface ActiveMockRule extends Omit<NetworkMockRule, 'id'> {
  id: string;
  remaining?: number | undefined;
  hits: number;
}

export type ThrottlePreset = 'offline' | 'slow-3g' | 'fast-3g' | '4g' | 'none';
export interface NetworkThrottleOptions {
  preset?: ThrottlePreset | undefined;
  offline?: boolean | undefined;
  latencyMs?: number | undefined;
  downloadThroughput?: number | undefined;
  uploadThroughput?: number | undefined;
  cpuRate?: number | undefined;
}

export type DevicePreset = 'iphone-15' | 'pixel-8' | 'ipad' | 'desktop' | 'reset';
export interface BrowserEmulationOptions {
  device?: DevicePreset | undefined;
  width?: number | undefined;
  height?: number | undefined;
  deviceScaleFactor?: number | undefined;
  mobile?: boolean | undefined;
  userAgent?: string | undefined;
  colorScheme?: 'light' | 'dark' | 'no-preference' | undefined;
  reducedMotion?: 'reduce' | 'no-preference' | undefined;
  media?: 'screen' | 'print' | '' | undefined;
}

const LIMIT = 100_000;
const MAX_WEBSOCKETS = 500;
const MAX_WS_FRAMES = 500;
const MAX_SSE_EVENTS = 1_000;
const MAX_FRAME_PREVIEW_CHARS = 32_768;
/** Crash-guard caps for eagerly cached response bodies while capturing (5 MiB per response, 64 MiB per capture). */
const MAX_CACHED_BODY_BYTES = 5 * 1024 * 1024, MAX_CACHED_TOTAL_BYTES = 64 * 1024 * 1024, HAR_BODY_WAIT_MS = 5000;
const EAGER_TYPES = new Set(['XHR', 'Fetch', 'Document', 'EventSource']);
const TEXT_MIME = /json|graphql|text\/|xml|javascript|ecmascript|x-www-form-urlencoded|svg/i;
export const OFF = 'Network capture is off for this page. Call network.start(page) first.';

const THROTTLE_PRESETS: Readonly<Record<ThrottlePreset, {offline: boolean; latencyMs: number; downloadThroughput: number; uploadThroughput: number; cpuRate?: number}>> = {
  offline: {offline: true, latencyMs: 0, downloadThroughput: 0, uploadThroughput: 0},
  'slow-3g': {offline: false, latencyMs: 400, downloadThroughput: 50_000, uploadThroughput: 50_000},
  'fast-3g': {offline: false, latencyMs: 150, downloadThroughput: 187_500, uploadThroughput: 93_750},
  '4g': {offline: false, latencyMs: 40, downloadThroughput: 500_000, uploadThroughput: 250_000},
  none: {offline: false, latencyMs: 0, downloadThroughput: -1, uploadThroughput: -1, cpuRate: 1},
};

const DEVICE_PRESETS: Readonly<Record<Exclude<DevicePreset, 'reset'>, {width: number; height: number; deviceScaleFactor: number; mobile: boolean; userAgent?: string}>> = {
  'iphone-15': {
    width: 393,
    height: 852,
    deviceScaleFactor: 3,
    mobile: true,
    userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1',
  },
  'pixel-8': {
    width: 412,
    height: 915,
    deviceScaleFactor: 2.625,
    mobile: true,
    userAgent: 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36',
  },
  ipad: {
    width: 820,
    height: 1180,
    deviceScaleFactor: 2,
    mobile: true,
    userAgent: 'Mozilla/5.0 (iPad; CPU OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1',
  },
  desktop: {
    width: 1440,
    height: 900,
    deviceScaleFactor: 2,
    mobile: false,
  },
};

type ResponseBody = {body: string; base64Encoded: boolean};
type Request = {id: string; sessionId: string; method: string; url: string; type: string; started: number; wallTime: number; requestHeaders: Record<string, string>; postData?: string; status: number;
  statusText: string; mimeType: string; protocol: string; responseHeaders: Record<string, string>; size: number; ended?: number; failed?: string;
  finished?: boolean; responseBody?: ResponseBody; bodyPromise?: Promise<ResponseBody | undefined>} & Wire;
/** The headers as they went on the wire (DevTools' ExtraInfo events, the browser's own `Cookie` among them): the HAR's when known. */
type Wire = {wireRequestHeaders?: Record<string, string>; wireResponseHeaders?: Record<string, string>};

const headerList = (headers: Record<string, string>) => Object.entries(headers).map(([name, value]) => ({name, value: String(value)}));
const header = (headers: Record<string, string>, name: string) => Object.entries(headers).find(([key]) => key.toLowerCase() === name)?.[1];
const pair = (text: string) => {
  const at = text.indexOf('=');
  return at < 0 ? {name: text.trim(), value: ''} : {name: text.slice(0, at).trim(), value: text.slice(at + 1).trim()};
};
/** A request's `Cookie` header as HAR cookies. */
const requestCookies = (headers: Record<string, string>) => (header(headers, 'cookie') ?? '').split(';').filter(part => part.trim()).map(pair);
/** A response's `Set-Cookie` lines (DevTools joins several with a line break) as HAR cookies, with their attributes. */
const responseCookies = (headers: Record<string, string>) => (header(headers, 'set-cookie') ?? '').split('\n').filter(line => line.trim()).map(line => {
  const [first = '', ...attributes] = line.split(';'), cookie: Record<string, unknown> = pair(first);
  for (const attribute of attributes.map(pair)) {
    const key = attribute.name.toLowerCase();
    if (key === 'path' || key === 'domain') cookie[key] = attribute.value;
    else if (key === 'expires' && !Number.isNaN(Date.parse(attribute.value))) cookie.expires = new Date(attribute.value).toISOString();
    else if (key === 'httponly') cookie.httpOnly = true;
    else if (key === 'secure') cookie.secure = true;
  }
  return cookie;
});

function matchUrlPattern(pattern: string, url: string): boolean {
  if (pattern === '*' || pattern === '**') return true;
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.');
  return new RegExp(`^${escaped}$`).test(url);
}

const normalizeEventTime = (raw: unknown): number => {
  const num = Number(raw);
  if (!Number.isFinite(num) || num <= 0) return Date.now();
  return num < 1e11 ? Math.round(num * 1000) : Math.round(num);
};

/** The HAR 1.2 log of a capture (creator Aux), every header and cookie kept. */
export function harOf(requests: readonly Request[]) {
  return {log: {version: '1.2', creator: {name: 'Aux', version: '1'}, pages: [], entries: requests.map(request => {
    const sent = request.wireRequestHeaders ?? request.requestHeaders, got = request.wireResponseHeaders ?? request.responseHeaders;
    const time = Math.max(0, ((request.ended ?? request.started) - request.started) * 1000);
    const query = (() => {
      try {
        return [...new URL(request.url).searchParams].map(([name, value]) => ({name, value}));
      } catch {
        return [];
      }
    })();
    return {startedDateTime: new Date(request.wallTime * 1000).toISOString(), time,
      request: {method: request.method, url: request.url, httpVersion: request.protocol || 'HTTP/1.1', cookies: requestCookies(sent), headers: headerList(sent), queryString: query,
        ...request.postData === undefined ? {} : {postData: {mimeType: header(sent, 'content-type') ?? '', text: request.postData}},
        headersSize: -1, bodySize: request.postData === undefined ? 0 : Buffer.byteLength(request.postData)},
      response: {status: request.status, statusText: request.statusText, httpVersion: request.protocol || 'HTTP/1.1', cookies: responseCookies(got), headers: headerList(got),
        content: {size: request.size, mimeType: request.mimeType,
          ...request.responseBody === undefined ? {} : {text: request.responseBody.body, ...request.responseBody.base64Encoded ? {encoding: 'base64'} : {}}},
        redirectURL: '', headersSize: -1, bodySize: request.size},
      cache: {}, timings: {send: 0, wait: time, receive: 0}, ...request.failed ? {_error: request.failed} : {}};
  })}};
}

const networkActive = new WeakMap<object, (targetId: string) => boolean>();
/** Host-only check for whether network capture is active on `targetId` (keeps guest API unchanged). */
export const isNetworkActive = (network: object, targetId: string): boolean => networkActive.get(network)?.(targetId) ?? false;

/** The REPL's `network` global over the client's events. */
export function createNetwork({currentPage, subscribe, save, onFailedRequest}: {
  currentPage(): NetworkPage | null;
  subscribe(listener: (event: CdpEvent) => void): () => void;
  save?: (path: string, bytes: Uint8Array) => Promise<unknown>;
  onFailedRequest?: ((targetId: string, entry: NetworkEntry) => void) | undefined;
}) {
  // `early`: wire headers whose request's own event has not come yet (an ExtraInfo event may come first).
  type Capture = {
    page: NetworkPage;
    sessionId: string;
    requests: Map<string, Request>;
    early: Map<string, Wire>;
    websockets: Map<string, WebSocketEntry>;
    sse: SseEventEntry[];
    mocks: ActiveMockRule[];
    fetchEnabled: boolean;
    cachedBytes: number;
  };
  const captures = new Map<string, Capture>();
  let unsubscribe: (() => void) | undefined;
  let mockSeq = 0;

  const pageOf = (page?: NetworkPage | null) => {
    const found = page ?? currentPage();
    if (!found) throw new Error('No page is attached. Use attachBrowserTab(targetId) or openTab(url).');
    return found;
  };
  const shouldCacheBody = (request: Request) => !request.failed
    && request.status !== 204 && request.status !== 304 && request.method !== 'HEAD' && request.method !== 'OPTIONS'
    && request.size <= MAX_CACHED_BODY_BYTES
    && (EAGER_TYPES.has(request.type) || TEXT_MIME.test(request.mimeType));

  const sendOnSession = (capture: Capture, sessionId: string | undefined, method: string, params: Record<string, unknown>) =>
    sessionId && sessionId !== capture.sessionId && typeof capture.page.sendInSession === 'function'
      ? capture.page.sendInSession(sessionId, method, params)
      : capture.page.send(method, params);

  const readBodyFromBrowser = async (capture: Capture, request: Request): Promise<ResponseBody> => {
    const raw = await sendOnSession(capture, request.sessionId, 'Network.getResponseBody', {requestId: request.id});
    const got = raw as Partial<ResponseBody> | null | undefined;
    return {body: String(got?.body ?? ''), base64Encoded: Boolean(got?.base64Encoded)};
  };
  const cacheBody = (capture: Capture, request: Request) => {
    if (request.responseBody !== undefined || request.bodyPromise || typeof capture.page.send !== 'function') return request.bodyPromise;
    if (capture.cachedBytes >= MAX_CACHED_TOTAL_BYTES) return undefined;
    const promise = (async () => {
      if (capture.page.closed || capture.page.sessionId !== capture.sessionId) return undefined;
      const got = await readBodyFromBrowser(capture, request);
      const length = Buffer.byteLength(got.body);
      if (length <= MAX_CACHED_BODY_BYTES && capture.cachedBytes + length <= MAX_CACHED_TOTAL_BYTES) {
        request.responseBody = got;
        capture.cachedBytes += length;
      }
      return got;
    })().catch(() => undefined);
    request.bodyPromise = promise;
    return promise;
  };

  const handleFetchPaused = (capture: Capture, sessionId: string | undefined, params: Record<string, unknown>) => {
    const requestId = String(params.requestId ?? '');
    if (!requestId) return;
    const req = (params.request ?? {}) as {url?: string; method?: string};
    const url = String(req.url ?? '');
    const method = String(req.method ?? 'GET').toUpperCase();
    const resourceType = typeof params.resourceType === 'string' ? params.resourceType : undefined;

    const matchIndex = capture.mocks.findIndex(rule => {
      if (rule.remaining !== undefined && rule.remaining <= 0) return false;
      if (rule.method && rule.method.toUpperCase() !== method) return false;
      if (rule.resourceType && resourceType && rule.resourceType.toLowerCase() !== resourceType.toLowerCase()) return false;
      return matchUrlPattern(rule.urlPattern, url);
    });

    if (matchIndex === -1) {
      void sendOnSession(capture, sessionId, 'Fetch.continueRequest', {requestId}).catch(() => undefined);
      return;
    }

    const rule = capture.mocks[matchIndex]!;
    rule.hits++;
    if (rule.remaining !== undefined) {
      rule.remaining--;
      if (rule.remaining <= 0) capture.mocks.splice(matchIndex, 1);
    }

    const fulfill = async () => {
      if (rule.delayMs && rule.delayMs > 0) {
        await new Promise(resolve => setTimeout(resolve, Math.min(rule.delayMs!, 60_000)));
      }
      if (rule.fail) {
        await sendOnSession(capture, sessionId, 'Fetch.failRequest', {requestId, errorReason: rule.fail});
        return;
      }
      const headersObj: Record<string, string> = {...(rule.headers ?? {})};
      if (rule.contentType && !Object.keys(headersObj).some(k => k.toLowerCase() === 'content-type')) {
        headersObj['content-type'] = rule.contentType;
      }
      const responseHeaders = Object.entries(headersObj).map(([name, value]) => ({name, value: String(value)}));
      const body = rule.body !== undefined ? Buffer.from(rule.body, 'utf8').toString('base64') : '';
      await sendOnSession(capture, sessionId, 'Fetch.fulfillRequest', {
        requestId,
        responseCode: rule.status ?? 200,
        responseHeaders,
        body,
      });
    };
    void fulfill().catch(() => {
      void sendOnSession(capture, sessionId, 'Fetch.continueRequest', {requestId}).catch(() => undefined);
    });
  };

  const entryOf = (request: Request): NetworkEntry => ({
    requestId: request.id,
    method: request.method,
    url: request.url,
    type: request.type,
    status: request.status,
    mimeType: request.mimeType,
    size: request.size,
    ms: Math.round(Math.max(0, ((request.ended ?? request.started) - request.started) * 1000)),
    ...request.failed ? {failed: request.failed} : {},
  });

  const listen = () => {
    unsubscribe ??= subscribe(({method, params, sessionId}) => {
      const capture = [...captures.values()].find(item => (item.sessionId ? item.sessionId === sessionId : sessionId !== undefined && item.page.sessionId === sessionId)
        || (sessionId !== undefined && item.page.hasSession?.(sessionId) === true));
      if (!capture) return;
      if (!capture.sessionId && sessionId && capture.page.sessionId === sessionId) capture.sessionId = sessionId;
      const event = (params ?? {}) as Record<string, never>;
      const detached = method === 'Target.detachedFromTarget' && sessionId === capture.sessionId &&
        ((params as {sessionId?: string}).sessionId === undefined || (params as {sessionId?: string}).sessionId === capture.sessionId);
      if (detached || capture.page.closed) return void end(capture.page.targetId);

      if (method === 'Fetch.requestPaused') {
        handleFetchPaused(capture, sessionId, event as Record<string, unknown>);
        return;
      }

      const id = event.requestId as unknown as string;

      // WebSocket lifecycle and frames
      if (method === 'Network.webSocketCreated') {
        capture.websockets.set(id, {requestId: id, url: String(event.url ?? ''), closed: false, frames: []});
        while (capture.websockets.size > MAX_WEBSOCKETS) capture.websockets.delete(capture.websockets.keys().next().value!);
        return;
      }
      if (method === 'Network.webSocketFrameSent' || method === 'Network.webSocketFrameReceived') {
        const ws = capture.websockets.get(id);
        if (!ws) return;
        const response = (event.response ?? {}) as {opcode?: number; payloadData?: string};
        const data = String(response.payloadData ?? '').slice(0, MAX_FRAME_PREVIEW_CHARS);
        ws.frames.push({
          direction: method === 'Network.webSocketFrameSent' ? 'sent' : 'received',
          opcode: Number(response.opcode ?? 1),
          data,
          time: normalizeEventTime(event.timestamp),
        });
        if (ws.frames.length > MAX_WS_FRAMES) ws.frames.splice(0, ws.frames.length - MAX_WS_FRAMES);
        return;
      }
      if (method === 'Network.webSocketClosed') {
        const ws = capture.websockets.get(id);
        if (ws) ws.closed = true;
        return;
      }

      // Server-Sent Events (EventSource)
      if (method === 'Network.eventSourceMessageReceived') {
        const req = capture.requests.get(id);
        capture.sse.push({
          requestId: id,
          url: req?.url ?? '',
          eventName: String(event.eventName ?? 'message'),
          eventId: String(event.eventId ?? ''),
          data: String(event.data ?? '').slice(0, MAX_FRAME_PREVIEW_CHARS),
          time: normalizeEventTime(event.timestamp),
        });
        if (capture.sse.length > MAX_SSE_EVENTS) capture.sse.splice(0, capture.sse.length - MAX_SSE_EVENTS);
        return;
      }

      const requests = capture.requests;
      if (method === 'Network.requestWillBeSentExtraInfo' || method === 'Network.responseReceivedExtraInfo') {
        const side = method === 'Network.requestWillBeSentExtraInfo' ? 'wireRequestHeaders' : 'wireResponseHeaders', headers = (event.headers ?? {}) as Record<string, string>;
        const request = requests.get(id);
        if (request) request[side] = headers;
        else capture.early.set(id, {...capture.early.get(id), [side]: headers});
        while (capture.early.size > LIMIT) capture.early.delete(capture.early.keys().next().value!);
        return;
      }
      if (method === 'Network.requestWillBeSent') {
        const request = event.request as unknown as {method: string; url: string; headers?: Record<string, string>; postData?: string};
        const early = capture.early.get(id);
        capture.early.delete(id);
        requests.set(id, {id, sessionId: sessionId ?? capture.sessionId, method: request.method, url: request.url, type: String(event.type ?? 'Other'), started: Number(event.timestamp ?? 0), wallTime: Number(event.wallTime ?? Date.now() / 1000),
          requestHeaders: request.headers ?? {}, ...request.postData === undefined ? {} : {postData: request.postData}, status: 0, statusText: '', mimeType: '', protocol: '', responseHeaders: {}, size: 0, ...early});
        // The newest 100,000.
        while (requests.size > LIMIT) {
          const oldestKey = requests.keys().next().value!;
          const oldest = requests.get(oldestKey);
          if (oldest?.responseBody) capture.cachedBytes = Math.max(0, capture.cachedBytes - Buffer.byteLength(oldest.responseBody.body));
          requests.delete(oldestKey);
        }
        return;
      }
      const request = requests.get(id);
      if (!request) return;
      if (method === 'Network.responseReceived') {
        const response = event.response as unknown as {status: number; statusText?: string; mimeType?: string; protocol?: string; headers?: Record<string, string>};
        Object.assign(request, {status: response.status, statusText: response.statusText ?? '', mimeType: response.mimeType ?? '', protocol: response.protocol ?? '', responseHeaders: response.headers ?? {},
          type: String(event.type ?? request.type)});
        if (response.status >= 400) onFailedRequest?.(capture.page.targetId, entryOf(request));
      } else if (method === 'Network.loadingFinished') {
        Object.assign(request, {size: Number(event.encodedDataLength ?? 0), ended: Number(event.timestamp ?? request.started), finished: true});
        // Eagerly capture API/XHR/Fetch/JSON/Document response bodies before Chromium evicts them from its renderer buffer.
        if (shouldCacheBody(request)) void cacheBody(capture, request);
      } else if (method === 'Network.loadingFailed') {
        Object.assign(request, {failed: String(event.errorText ?? 'failed'), ended: Number(event.timestamp ?? request.started)});
        onFailedRequest?.(capture.page.targetId, entryOf(request));
      }
    });
  };

  function end(targetId: string) {
    const existing = captures.get(targetId);
    if (existing?.fetchEnabled && typeof existing.page.send === 'function' && !existing.page.closed) {
      void existing.page.send('Fetch.disable', {}).catch(() => undefined);
    }
    captures.delete(targetId);
    if (!captures.size) {
      unsubscribe?.();
      unsubscribe = undefined;
    }
  }

  const ensureCapture = (found: NetworkPage): Capture => {
    let capture = captures.get(found.targetId);
    if (!capture || capture.sessionId !== found.sessionId) {
      capture = {
        page: found,
        sessionId: found.sessionId,
        requests: new Map(),
        early: new Map(),
        websockets: new Map(),
        sse: [],
        mocks: [],
        fetchEnabled: false,
        cachedBytes: 0,
      };
      captures.set(found.targetId, capture);
    }
    listen();
    return capture;
  };

  const active = (page: NetworkPage) => {
    const capture = captures.get(page.targetId);
    if (!capture) throw new Error(OFF);
    if (!capture.sessionId && capture.page === page && page.sessionId) capture.sessionId = page.sessionId;
    if (capture.page.closed || (capture.sessionId && capture.page.sessionId !== capture.sessionId)) {
      end(page.targetId);
      throw new Error(OFF);
    }
    if (capture.sessionId && capture.sessionId !== page.sessionId) throw new Error(OFF);
    return capture;
  };

  const api = {
    start(page?: NetworkPage) {
      const found = pageOf(page);
      ensureCapture(found);
      if (found.parked && found.ensureAttached) {
        void found.ensureAttached().then(() => {
          const current = captures.get(found.targetId);
          if (current && current.page === found && !current.sessionId) current.sessionId = found.sessionId;
        }, () => undefined);
      }
      return {capturing: true};
    },
    entries: (page?: NetworkPage) => [...active(pageOf(page)).requests.values()].map(entryOf),
    /** Non-throwing snapshot for IDE/context panels and direct tools. */
    peek(page?: NetworkPage | null): {capturing: boolean; entries: NetworkEntry[]; websockets: WebSocketEntry[]; sse: SseEventEntry[]} {
      const target = page ?? currentPage();
      if (!target) return {capturing: false, entries: [], websockets: [], sse: []};
      const capture = captures.get(target.targetId);
      if (!capture || capture.page.closed || (capture.sessionId && target.sessionId && capture.sessionId !== target.sessionId)) {
        return {capturing: false, entries: [], websockets: [], sse: []};
      }
      return {
        capturing: true,
        entries: [...capture.requests.values()].map(entryOf),
        websockets: [...capture.websockets.values()].map(ws => ({...ws, frames: [...ws.frames]})),
        sse: [...capture.sse],
      };
    },
    websockets: (page?: NetworkPage): WebSocketEntry[] =>
      [...active(pageOf(page)).websockets.values()].map(ws => ({...ws, frames: [...ws.frames]})),
    sse: (page?: NetworkPage): SseEventEntry[] => [...active(pageOf(page)).sse],
    events: (page?: NetworkPage): SseEventEntry[] => [...active(pageOf(page)).sse],
    async mock(rule: NetworkMockRule, page?: NetworkPage) {
      if (!rule || typeof rule.urlPattern !== 'string' || !rule.urlPattern.trim()) {
        throw new Error('network.mock requires { urlPattern }.');
      }
      const found = pageOf(page);
      const capture = ensureCapture(found);
      if (!capture.fetchEnabled) {
        await found.send('Fetch.enable', {patterns: [{urlPattern: '*'}]});
        capture.fetchEnabled = true;
      }
      const id = rule.id?.trim() || `mock-${++mockSeq}`;
      const activeRule: ActiveMockRule = {
        ...rule,
        id,
        urlPattern: rule.urlPattern.trim(),
        ...(rule.times !== undefined ? {remaining: Math.max(1, Math.trunc(rule.times))} : {}),
        hits: 0,
      };
      const existingIdx = capture.mocks.findIndex(item => item.id === id);
      if (existingIdx >= 0) capture.mocks[existingIdx] = activeRule;
      else capture.mocks.push(activeRule);
      return {id, urlPattern: activeRule.urlPattern, activeMocks: capture.mocks.length};
    },
    async unmock(id?: string, page?: NetworkPage) {
      const found = pageOf(page);
      const capture = captures.get(found.targetId);
      if (!capture) return {removed: 0, activeMocks: 0};
      const before = capture.mocks.length;
      if (!id) capture.mocks.length = 0;
      else capture.mocks = capture.mocks.filter(rule => rule.id !== id);
      const removed = before - capture.mocks.length;
      if (!capture.mocks.length && capture.fetchEnabled) {
        await found.send('Fetch.disable', {}).catch(() => undefined);
        capture.fetchEnabled = false;
      }
      return {removed, activeMocks: capture.mocks.length};
    },
    mocks(page?: NetworkPage): ActiveMockRule[] {
      const found = pageOf(page);
      const capture = captures.get(found.targetId);
      return capture ? capture.mocks.map(rule => ({...rule})) : [];
    },
    async throttle(options: NetworkThrottleOptions = {}, page?: NetworkPage) {
      const found = pageOf(page);
      const presetValues = options.preset ? THROTTLE_PRESETS[options.preset] : undefined;
      if (options.preset && !presetValues) {
        throw new Error(`Unknown throttle preset "${options.preset}". Use offline, slow-3g, fast-3g, 4g, or none.`);
      }
      const offline = options.offline ?? presetValues?.offline ?? false;
      const latency = options.latencyMs ?? presetValues?.latencyMs ?? 0;
      const downloadThroughput = options.downloadThroughput ?? presetValues?.downloadThroughput ?? -1;
      const uploadThroughput = options.uploadThroughput ?? presetValues?.uploadThroughput ?? -1;
      const cpuRate = options.cpuRate ?? presetValues?.cpuRate;

      await found.send('Network.emulateNetworkConditions', {
        offline,
        latency,
        downloadThroughput,
        uploadThroughput,
      });
      if (cpuRate !== undefined) {
        await found.send('Emulation.setCPUThrottlingRate', {rate: Math.max(1, cpuRate)});
      }
      return {
        offline,
        latencyMs: latency,
        downloadThroughput,
        uploadThroughput,
        ...(cpuRate !== undefined ? {cpuRate: Math.max(1, cpuRate)} : {}),
      };
    },
    async emulate(options: BrowserEmulationOptions = {}, page?: NetworkPage) {
      const found = pageOf(page);
      if (options.device === 'reset') {
        await found.send('Emulation.clearDeviceMetricsOverride', {}).catch(() => undefined);
        await found.send('Emulation.setEmulatedMedia', {media: '', features: []}).catch(() => undefined);
        await found.send('Emulation.setUserAgentOverride', {userAgent: ''}).catch(() => undefined);
        return {reset: true};
      }
      const preset = options.device ? DEVICE_PRESETS[options.device] : undefined;
      if (options.device && !preset) {
        throw new Error(`Unknown device preset "${options.device}". Use iphone-15, pixel-8, ipad, desktop, or reset.`);
      }
      const width = options.width ?? preset?.width;
      const height = options.height ?? preset?.height;
      const deviceScaleFactor = options.deviceScaleFactor ?? preset?.deviceScaleFactor ?? 1;
      const mobile = options.mobile ?? preset?.mobile ?? false;
      const userAgent = options.userAgent ?? preset?.userAgent;

      if (width !== undefined && height !== undefined) {
        await found.send('Emulation.setDeviceMetricsOverride', {
          width: Math.max(1, Math.round(width)),
          height: Math.max(1, Math.round(height)),
          deviceScaleFactor,
          mobile,
        });
      }
      if (userAgent !== undefined) {
        await found.send('Emulation.setUserAgentOverride', {userAgent});
      }
      if (options.media !== undefined || options.colorScheme !== undefined || options.reducedMotion !== undefined) {
        const features: Array<{name: string; value: string}> = [];
        if (options.colorScheme !== undefined) {
          features.push({name: 'prefers-color-scheme', value: options.colorScheme === 'no-preference' ? '' : options.colorScheme});
        }
        if (options.reducedMotion !== undefined) {
          features.push({name: 'prefers-reduced-motion', value: options.reducedMotion === 'no-preference' ? '' : options.reducedMotion});
        }
        await found.send('Emulation.setEmulatedMedia', {
          ...(options.media !== undefined ? {media: options.media} : {}),
          ...(features.length ? {features} : {}),
        });
      }
      return {
        ...(options.device ? {device: options.device} : {}),
        ...(width !== undefined && height !== undefined ? {width, height, deviceScaleFactor, mobile} : {}),
        ...(userAgent !== undefined ? {userAgent} : {}),
        ...(options.colorScheme !== undefined ? {colorScheme: options.colorScheme} : {}),
        ...(options.reducedMotion !== undefined ? {reducedMotion: options.reducedMotion} : {}),
        ...(options.media !== undefined ? {media: options.media} : {}),
      };
    },
    async responseBody(first: string | NetworkPage, second?: NetworkPage | string) {
      const swapped = !!first && typeof first === 'object' && 'targetId' in first && typeof second === 'string';
      const requestId = swapped ? second : String(first);
      const page = swapped ? first : second as NetworkPage | undefined;
      const capture = active(pageOf(page)), request = capture.requests.get(requestId);
      if (!request) throw new Error('Choose a requestId from network.entries(page).');
      if (request.bodyPromise) await request.bodyPromise;
      if (request.responseBody !== undefined) return request.responseBody;
      try {
        const got = await readBodyFromBrowser(capture, request);
        const length = Buffer.byteLength(got.body);
        if (length <= MAX_CACHED_BODY_BYTES && capture.cachedBytes + length <= MAX_CACHED_TOTAL_BYTES) {
          request.responseBody = got;
          capture.cachedBytes += length;
        }
        return got;
      } catch (error) {
        if (request.status === 204 || request.method === 'HEAD') return {body: '', base64Encoded: false};
        throw error;
      }
    },
    async stop(pageOrPath?: NetworkPage | string, maybePath?: string) {
      const [page, path] = typeof pageOrPath === 'string' ? [undefined, pageOrPath] : [pageOrPath, maybePath];
      const found = pageOf(page), capture = active(found), requests = [...capture.requests.values()];
      if (path !== undefined && !save) throw new Error('Here network.stop cannot save a HAR file; network.entries(page) gives the requests.');
      if (path !== undefined && typeof capture.page.send === 'function') {
        const pending: Promise<unknown>[] = [];
        for (const request of requests) {
          if (request.bodyPromise) pending.push(request.bodyPromise);
          else if (request.finished && request.responseBody === undefined && shouldCacheBody(request)) {
            const started = cacheBody(capture, request);
            if (started) pending.push(started);
          }
        }
        if (pending.length) {
          let timer: ReturnType<typeof setTimeout> | undefined;
          await Promise.race([
            Promise.allSettled(pending),
            new Promise<void>(resolve => { timer = setTimeout(resolve, HAR_BODY_WAIT_MS); timer.unref?.(); }),
          ]);
          clearTimeout(timer);
        }
      }
      end(found.targetId);
      const written = path === undefined ? undefined : await save!(path, Buffer.from(JSON.stringify(harOf(requests), null, 2)));
      const savedPath = typeof written === 'string' && written ? written : path;
      return {capturing: false, requests: requests.length, ...savedPath === undefined ? {} : {path: savedPath}};
    },
  };
  networkActive.set(api, targetId => captures.has(targetId));
  return api;
}
