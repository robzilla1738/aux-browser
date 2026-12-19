// The client side of Aux's post-quantum service channel (protocol.ts): a `fetch` for one pinned service address, and the
// sealed setup of a WebSocket to it. Nothing private leaves before the service's offer verifies against the pinned root:
// the first request is an anonymous nonce. A session is reused for later requests while it is fresh; a request the
// service proves never started (a signed 410) is sent once more on a new session, unless its body was a stream already
// spent; anything else that fails, the offer included, is a network error, as the plain `fetch` it replaces would give, so
// every caller keeps its own retry rules. An offer from an older signer than one already taken (a rotation still rolling
// out) is one of those: refused, and retried by the caller like a dropped connection. Only a service identity that does
// not verify (ServiceTrustError) and a client that cannot use the channel (ServiceTrustConfigurationError) are not.
import {base64url, ByteSource, bytesStream, collect, concat, decodeBundle, decodeResponseHead, deriveSession, DSA, encodeDispatchPrefix,
  encodeRequestHead, END, fromBase64url, HEAD, headerList, importMessageKey, KEM, messageKeyBytes, openMessage, sealFrame, sealMessage,
  ServiceTrustError, verifyOffer, verifyUnstarted, type Bytes, type ResponseHead, type SessionKeys, type Subtle} from './protocol.ts';
import {ServiceTrustConfigurationError, trustFor, type ServiceTrust, type TrustRecord} from './trust.ts';

export {ServiceTrustError, ServiceTrustConfigurationError};
/** A request only the channel may carry, to an address this build pins no root for: nothing was sent. */
export class ServiceNotPinnedError extends TypeError {
  override name = 'ServiceNotPinnedError';
}
/** The highest signer epoch this client has accepted for an audience, kept where an older signer can't lower it: once a
 * rotation's signer is seen, an older one is refused. */
export type EpochFloor = {read(audience: string): number | Promise<number>; raise(audience: string, epoch: number): void | Promise<void>};
export const memoryFloor = (): EpochFloor => {
  const floors = new Map<string, number>();
  return {read: audience => floors.get(audience) ?? 0, raise: (audience, epoch) => void floors.set(audience, Math.max(epoch, floors.get(audience) ?? 0))};
};

export type ChannelOptions = {
  trust: ServiceTrust & {rootSpki: Bytes};
  /** The plain transport the sealed bytes travel on. */
  fetch?: typeof globalThis.fetch;
  floor?: EpochFloor;
  /** Sent when a caller names none, as the platform's own fetch would (Node's is `node`). */
  userAgent?: string;
  subtle?: Subtle;
  now?: () => number;
};

/** A session is reused while it has been used within IDLE_MS and is younger than AGE_MS (the service's limit is longer).
 * Its keys live only in the Worker's session object, which Cloudflare may hibernate after 10 s without a request, so a
 * session idle longer than IDLE_MS is not reused: a new offer costs one round trip, a lost session two. */
export const IDLE_MS = 8_000, AGE_MS = 9 * 60_000;
const NULL_BODY = new Set([101, 103, 204, 205, 304]);
const OFFER_TIMEOUT_MS = 20_000;

type Session = {offerId: Bytes; offerIdText: string; keys: SessionKeys; kemCiphertext: Bytes; established: boolean; created: number; used: number};
type Body = {bytes: Bytes} | {stream: ReadableStream<Bytes>};

/** The platform's own failed-fetch error (Node's `fetch failed`, a browser's `Failed to fetch`), so every caller that knows
 * a network failure knows this one; what went wrong is its cause. */
const FETCH_FAILED = typeof process !== 'undefined' && process.versions?.node ? 'fetch failed' : 'Failed to fetch';
const networkError = (message: string, cause?: unknown) => new TypeError(FETCH_FAILED, {cause: cause === undefined ? new Error(message) : new Error(message, {cause})});
/** A runtime without ML-DSA-65 or ML-KEM-768 in WebCrypto (a Node before 24.7) refuses the algorithm by name. */
const unsupported = (error: unknown, base: string) => error instanceof DOMException && error.name === 'NotSupportedError'
  ? new ServiceTrustConfigurationError(`This runtime has no ML-DSA-65 or ML-KEM-768, which ${base} requires for its post-quantum channel (Node 24.7 or later).`) : error;
const defaultAgent = () => (typeof process !== 'undefined' && process.versions?.node ? 'node' : globalThis.navigator?.userAgent ?? 'node');

/** A request body as fetch would send it, with the content type fetch would give it. A stream is the only one that can't be
 * read twice, so a request carrying one fails as a dropped connection after an unstarted answer instead of being sent again. */
async function bodyOf(body: BodyInit | null | undefined, headers: Headers): Promise<Body | undefined> {
  if (body === undefined || body === null) return undefined;
  if (body instanceof ReadableStream) return {stream: body};
  if (typeof body === 'string' || body instanceof Blob || body instanceof FormData || body instanceof URLSearchParams) {
    const encoded = new Response(body);
    const type = encoded.headers.get('content-type');
    if (type && !headers.has('content-type')) headers.set('content-type', type);
    return {bytes: new Uint8Array(await encoded.arrayBuffer())};
  }
  if (ArrayBuffer.isView(body)) return {bytes: new Uint8Array(body.buffer, body.byteOffset, body.byteLength).slice()};
  if (body instanceof ArrayBuffer) return {bytes: new Uint8Array(body.slice(0))};
  throw new TypeError('Unsupported request body');
}

export function createServiceChannel({trust, fetch: transport = (...args) => globalThis.fetch(...args), floor = memoryFloor(), userAgent = defaultAgent(),
  subtle = globalThis.crypto.subtle as Subtle, now = Date.now}: ChannelOptions) {
  const {base, audience, rootSpki, minimumEpoch} = trust;
  const random = (length: number) => globalThis.crypto.getRandomValues(new Uint8Array(length));
  let current: Promise<Session> | undefined;
  const epochFloor = async () => Math.max(minimumEpoch, await floor.read(audience));

  // Before anything is sent: a runtime that can't check the root's signature can't use the channel at all.
  const capable = subtle.importKey('spki', rootSpki, {name: DSA}, false, ['verify']).then(() => {}, error => { throw unsupported(error, base); });
  capable.catch(() => {});

  async function handshake(signal?: AbortSignal): Promise<Session> {
    await capable;
    const clientNonce = random(32);
    const answer = await transport(`${base}/pq/offer?nonce=${base64url(clientNonce)}`, {redirect: 'manual', credentials: 'omit', referrerPolicy: 'no-referrer', cache: 'no-store',
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(OFFER_TIMEOUT_MS)]) : AbortSignal.timeout(OFFER_TIMEOUT_MS)});
    const bundle = await offeredBundle(answer, base);
    const {offer} = await verifyOffer(subtle, rootSpki, bundle, {audience, clientNonce, minimumEpoch: await epochFloor(), now: now()});
    await floor.raise(audience, offer.epoch);
    const {sharedKey, ciphertext} = await subtle.importKey('spki', offer.kemSpki, {name: KEM}, false, ['encapsulateBits'])
      .then(kem => subtle.encapsulateBits(KEM, kem), error => { throw unsupported(error, base); });
    const kemCiphertext = new Uint8Array(ciphertext);
    return {offerId: offer.offerId, offerIdText: base64url(offer.offerId), keys: await deriveSession(subtle, new Uint8Array(sharedKey), bundle.signed, kemCiphertext),
      kemCiphertext, established: false, created: now(), used: now()};
  }

  /** The current session when it is still fresh, else a new one. A failed handshake is not kept. */
  async function session(fresh: boolean, signal?: AbortSignal) {
    const held = current && await current.catch(() => undefined);
    if (!fresh && held && now() - held.used < IDLE_MS && now() - held.created < AGE_MS) return held;
    const made = current = handshake(signal);
    made.catch(() => { if (current === made) current = undefined; });
    return made;
  }
  /** The session a call goes through. A service that offers none is never reached in the clear: that, an offer that does
   * not arrive, or a service hiccup fails the call as a dropped connection does, so the caller retries as it always has. */
  const secured = (fresh: boolean, signal?: AbortSignal) => session(fresh, signal).catch(error => {
    if (error instanceof ServiceTrustError || error instanceof ServiceTrustConfigurationError) throw error;
    if (signal?.aborted) throw signal.reason;
    throw error instanceof TypeError && error.message === FETCH_FAILED ? error : networkError(`The Aux service's post-quantum offer did not arrive: ${(error as Error)?.message}`, error);
  });
  const discard = (spent: Session) => {
    void current?.then(held => { if (held === spent) current = undefined; }, () => {});
  };

  async function exchange(method: string, target: string, headers: Headers, body: Body | undefined, signal: AbortSignal | undefined, fresh: boolean): Promise<Response> {
    const used = await secured(fresh, signal);
    const requestId = random(16), length = body ? 'bytes' in body ? body.bytes.length : headers.has('content-length') ? Number(headers.get('content-length')) : undefined : 0;
    if (length !== undefined && !Number.isSafeInteger(length)) throw new TypeError('Invalid content-length');
    const requestKey = await importMessageKey(subtle, await messageKeyBytes(subtle, used.keys, requestId, 'request'), 'request');
    const head = encodeRequestHead({method, target, headers: headerList(headers), length});
    const sealed = sealMessage(subtle, requestKey, head, body ? 'bytes' in body ? bytesStream(body.bytes) : body.stream : null, length);
    const prefix = encodeDispatchPrefix(requestId, used.established ? undefined : used.kemCiphertext);
    // A body already in memory goes as one buffer; only a stream is streamed (HTTP/2 or later for a browser).
    const streamed = !!body && 'stream' in body;
    const dispatchBody = streamed ? concatStreams(bytesStream(prefix), sealed) : concat(prefix, await collect(sealed));
    used.used = now();
    let answer: Response;
    try {
      answer = await transport(`${base}/pq/dispatch`, {method: 'POST', body: dispatchBody, redirect: 'manual', credentials: 'omit', referrerPolicy: 'no-referrer', cache: 'no-store',
        headers: {'content-type': 'application/octet-stream', 'x-aux-pq-session': used.offerIdText}, ...streamed ? {duplex: 'half'} : {}, ...signal ? {signal} : {}} as RequestInit);
    } catch (error) {
      discard(used);
      throw error;
    }
    if (answer.status === 200 && answer.body) {
      try {
        const responseKey = await importMessageKey(subtle, await messageKeyBytes(subtle, used.keys, requestId, 'response'), 'response');
        const {head: reply, body: replyBody} = await openMessage(subtle, responseKey, new ByteSource(answer.body), decodeResponseHead);
        used.established = true;
        used.used = now();
        // As fetch gives an answer: decoded, its content-encoding kept, and its length when the body is as sent.
        const replyHeaders = new Headers(reply.headers), gzip = replyHeaders.get('content-encoding') === 'gzip';
        if (!gzip && reply.length !== undefined && !replyHeaders.has('content-encoding')) replyHeaders.set('content-length', String(reply.length));
        return new Response(NULL_BODY.has(reply.status) ? null : gzip ? replyBody.pipeThrough(new DecompressionStream('gzip')) : replyBody, {status: reply.status, headers: replyHeaders});
      } catch (error) {
        discard(used);
        await answer.body.cancel().catch(() => {});
        throw signal?.aborted ? signal.reason : networkError('The Aux service sent a reply that could not be authenticated.', error);
      }
    }
    discard(used);
    if (answer.status === 410) {
      const proof = new Uint8Array(await answer.arrayBuffer().catch(() => new ArrayBuffer(0)));
      // A proof that does not decode or verify is no proof: the call fails as a dropped connection.
      const unstarted = await (async () => verifyUnstarted(subtle, rootSpki, decodeBundle(proof), {audience, offerId: used.offerId, requestId, minimumEpoch: await epochFloor(), now: now()}))()
        .catch(() => false);
      if (unstarted) throw Object.assign(networkError('The Aux service had to start a new secure session.'), {unstarted: true});
    } else await answer.body?.cancel().catch(() => {});
    throw networkError(`The Aux service's post-quantum channel answered ${answer.status}.`);
  }

  async function channelFetch(input: string | URL | Request, init: RequestInit = {}): Promise<Response> {
    const request = input instanceof Request ? input : undefined;
    const url = new URL(request?.url ?? String(input));
    const target = targetOf(url, base);
    const method = (init.method ?? request?.method ?? 'GET').toUpperCase();
    const headers = new Headers(init.headers ?? request?.headers);
    if (!headers.has('accept')) headers.set('accept', '*/*');
    if (!headers.has('user-agent')) headers.set('user-agent', userAgent);
    // The Worker compresses a text answer as Cloudflare's edge does a plain one (service-channel.ts).
    if (!headers.has('accept-encoding')) headers.set('accept-encoding', 'gzip');
    const body = await bodyOf(init.body !== undefined ? init.body : request?.body, headers);
    if (body && (method === 'GET' || method === 'HEAD')) throw new TypeError('A GET or HEAD request cannot have a body');
    const signal = init.signal ?? request?.signal ?? undefined;
    signal?.throwIfAborted();
    let response: Response;
    try {
      response = await exchange(method, target, headers, body, signal, false);
    } catch (error) {
      if (!(error as {unstarted?: boolean}).unstarted || (body && 'stream' in body)) throw error;
      response = await exchange(method, target, headers, body, signal, true);
    }
    if ((init.redirect ?? request?.redirect) === 'error' && response.status >= 300 && response.status < 400 && response.headers.has('location')) {
      await response.body?.cancel();
      throw networkError('The Aux service redirected a request that does not follow redirects.');
    }
    return response;
  }

  /** A WebSocket upgrade to `url` with `headers` (its bearer among them) sealed in the upgrade itself: connect to
   * `url` and send `headers`, then pass the socket's first message to `accept`, which authenticates the relay's answer.
   * Each socket starts a new session, as a refused upgrade can't be sent again. */
  async function socket(address: string | URL, sealedHeaders: HeadersInit) {
    const url = new URL(address);
    const target = targetOf(new URL(url.href.replace(/^ws/, 'http')), base);
    const used = await secured(true), requestId = random(16);
    const headers = new Headers(sealedHeaders);
    if (!headers.has('user-agent')) headers.set('user-agent', userAgent);
    // The Worker compresses a text answer as Cloudflare's edge does a plain one (service-channel.ts).
    if (!headers.has('accept-encoding')) headers.set('accept-encoding', 'gzip');
    const requestKey = await importMessageKey(subtle, await messageKeyBytes(subtle, used.keys, requestId, 'request'), 'request');
    const head = encodeRequestHead({method: 'GET', target, headers: headerList(headers), length: 0});
    const sealed = concat(encodeDispatchPrefix(requestId, used.kemCiphertext), await sealFrame(subtle, requestKey, 0, HEAD, head), await sealFrame(subtle, requestKey, 1, END, new Uint8Array(8)));
    return {
      url: `${base.replace(/^http/, 'ws')}/pq/socket`,
      headers: {'x-aux-pq-session': used.offerIdText, 'x-aux-pq-request': base64url(sealed)},
      /** The relay's first message on the socket: its sealed answer to the upgrade. Anything else is refused. */
      async accept(first: string): Promise<ResponseHead> {
        let ack: unknown;
        try { ack = JSON.parse(first); } catch { /* refused below */ }
        const frame = (ack as {ch?: unknown; ack?: unknown} | null)?.ch === 'pq' ? (ack as {ack: unknown}).ack : undefined;
        if (typeof frame !== 'string') throw networkError('The relay did not authenticate its answer to the connection.');
        try {
          const responseKey = await importMessageKey(subtle, await messageKeyBytes(subtle, used.keys, requestId, 'response'), 'response');
          const {head: reply, body} = await openMessage(subtle, responseKey, new ByteSource(bytesStream(fromBase64url(frame))), decodeResponseHead);
          await collect(body);
          if (reply.status !== 101) throw new Error(`status ${reply.status}`);
          return reply;
        } catch (error) {
          throw networkError('The relay\'s answer to the connection could not be authenticated.', error);
        }
      },
    };
  }

  return {fetch: channelFetch, socket, audience, base};
}

/** The offer's signed bundle; any answer that is not one (a service without the channel's 404, a hiccup's 5xx) fails. */
async function offeredBundle(answer: Response, base: string) {
  const bytes = answer.status === 200 && answer.headers.get('content-type') === 'application/octet-stream' ? new Uint8Array(await answer.arrayBuffer()) : undefined;
  if (!bytes) await answer.body?.cancel().catch(() => {});
  try {
    if (bytes) return decodeBundle(bytes);
  } catch { /* not an offer */ }
  throw new Error(`The service at ${base} answered the offer with ${answer.status}, not an offer.`);
}

const targetOf = (url: URL, base: string) => {
  if (`${url.origin}${url.pathname}` !== base && !`${url.origin}${url.pathname}`.startsWith(`${base}/`) && url.origin !== base) throw new TypeError(`${url.origin} is not this channel's service`);
  if (url.username || url.password || url.hash) throw new TypeError('A service request URL carries no credentials or fragment');
  return `${url.pathname}${url.search}`;
};

export type ServiceTransportOptions = Omit<ChannelOptions, 'trust'> & {records: readonly TrustRecord[]};
/** How long a custom address without a root, whose service offered no channel, is used before its offer is asked again. */
export const UNOFFERED_RECHECK_MS = 10 * 60_000;

/** First-party requests for every address in `records`. An address whose record carries a root is pinned by the build:
 * every request to it, the first one included, goes through the channel and nothing else, so it never reaches a service
 * that can't prove the root's delegation. An address without a root keeps the plain connection; a `custom` one (an
 * address the person set) is refused once its service offers the channel, as its root is then missing (trust.ts). */
export function createServiceTransport({records, floor = memoryFloor(), fetch: transport = (...args) => globalThis.fetch(...args), now = Date.now, ...options}: ServiceTransportOptions) {
  const channels = new Map<string, ServiceChannel>(), unoffered = new Map<string, number>();
  const plain = (input: string | URL | Request, init?: RequestInit) => transport(input, init);

  /** The channel for this address, or none for an address without a root. */
  async function sealed(trust: ServiceTrust, signal?: AbortSignal): Promise<ServiceChannel | undefined> {
    if (trust.rootSpki) {
      let channel = channels.get(trust.base);
      if (!channel) channels.set(trust.base, channel = createServiceChannel({...options, floor, fetch: transport, now, trust: {...trust, rootSpki: trust.rootSpki}}));
      return channel;
    }
    if (!trust.custom || now() - (unoffered.get(trust.base) ?? -Infinity) < UNOFFERED_RECHECK_MS) return undefined;
    const answer = await transport(`${trust.base}/pq/offer?nonce=${base64url(globalThis.crypto.getRandomValues(new Uint8Array(32)))}`, {redirect: 'manual', credentials: 'omit', cache: 'no-store', ...signal ? {signal} : {}}).catch(() => undefined);
    if (answer && await offeredBundle(answer, trust.base).then(() => true, () => false))
      throw new ServiceTrustConfigurationError(`${trust.base} offers post-quantum protection, but no service root is set for it. Set its root with AUX_SERVICE_ROOT.`);
    if (answer) unoffered.set(trust.base, now());
    return undefined;
  }

  return {
    async fetch(input: string | URL | Request, init: RequestInit = {}) {
      const url = input instanceof Request ? input.url : String(input);
      const channel = await sealed(trustFor(records, url), init.signal ?? undefined);
      return channel ? channel.fetch(input, init) : plain(input, init);
    },
    /** `fetch` for a request only the channel may carry (one with a secret the service must not see in the clear on a
     * connection its root does not prove): to an address without a root, nothing is sent. */
    async sealedFetch(input: string | URL | Request, init: RequestInit = {}) {
      const trust = trustFor(records, input instanceof Request ? input.url : String(input));
      if (!trust.rootSpki) throw new ServiceNotPinnedError(`This build pins no post-quantum service root for ${trust.base}.`);
      return (await sealed(trust, init.signal ?? undefined))!.fetch(input, init);
    },
    /** A WebSocket's address and upgrade headers, sealed when the address is pinned; `accept` then checks the first
     * message. Unpinned, it is the address and headers as given. */
    async socket(address: string | URL, headers: Record<string, string>): Promise<{url: string; headers: Record<string, string>; accept?: (first: string) => Promise<ResponseHead>}> {
      const url = new URL(address), channel = await sealed(trustFor(records, url.href.replace(/^ws/, 'http')));
      return channel ? channel.socket(url, headers) : {url: url.href, headers};
    },
  };
}
export type ServiceTransport = ReturnType<typeof createServiceTransport>;

function concatStreams(...streams: ReadableStream<Bytes>[]) {
  let index = 0, reader: ReadableStreamDefaultReader<Bytes> | undefined;
  return new ReadableStream<Bytes>({
    async pull(controller) {
      for (;;) {
        if (index >= streams.length) return controller.close();
        reader ??= streams[index]!.getReader();
        const {done, value} = await reader.read();
        if (!done) return controller.enqueue(value);
        reader = undefined;
        index++;
      }
    },
    cancel(reason) { return Promise.all(streams.slice(index).map(stream => stream.cancel(reason).catch(() => {}))).then(() => {}); },
  }, {highWaterMark: 0});
}

export type ServiceChannel = ReturnType<typeof createServiceChannel>;
