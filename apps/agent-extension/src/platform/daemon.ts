import {bytesToBase64} from './base64.ts';
import {LAST_BINDING_KEY, type Binding, type ProfileContext} from './binding.ts';
import type {AuxChrome} from './chrome.ts';
import {readChatSpace, type ChatSpace, type ChatSpaceBrowser, type ChatTarget} from './chat-space.ts';
import {documentChatSpace, spaceLifetime} from './document-space.ts';
import {t} from '../strings/t.ts';
import {DAEMON_ORIGIN as BASE} from './daemon-address.ts';

const TOKEN_KEY = 'aux.daemonAuth.v2';
const EXCHANGE_LIMIT_MS = 10_000;
const BROWSER_LIMIT_MS = 5_000;
const TOKEN_MARGIN_MS = 10_000;
const TOKEN_KEPT_MS = 12 * 3_600_000;
const BINDING_KEPT_MS = 60_000;
const VERIFY_KEPT_MS = 30_000;
const LAST_BINDING_KEPT_MS = 24 * 3_600_000;
const LAST_BINDING_RENEWED_MS = 3_600_000;
/** How often the daemon pings every event-bus socket (apps/daemon/src/server/event-socket.ts `PING_MS`). */
export const EVENT_PING_MS = 15_000;
/** How long the check's /health may take. */
const HEALTH_LIMIT_MS = 5_000;
/** A read is not limited by how long its work takes (a CLI detection may take two minutes), only by whether the daemon is
 * still there. While reads wait, this client checks that this often. With the /health's own wait, each check's window
 * holds at least one event-bus ping with time to spare, so a daemon that is only queued behind long reads is heard. */
export const STALL_CHECK_MS = EVENT_PING_MS + HEALTH_LIMIT_MS;
const ENSURE_RETRY_WAITS_MS = [250, 500, 1000];
const PROFILE_KEYS = ['profileId', 'chromiumProfileId', 'syncProfileId', 'auxUserId', 'boundUserId', 'boundAccountId', 'profileIndex', 'bindingVersion', 'profilePath', 'localOnly'] as const;

/** A refusal the daemon answered with. `code` is the name to branch on: NOT_FOUND, UNAUTHORIZED and so on. */
export class DaemonError extends Error {
  readonly code: string | undefined;
  readonly appCode: string | undefined;
  readonly status: number;
  constructor(message: string, status: number, code?: string, appCode?: string) {
    super(message);
    this.status = status;
    this.code = code;
    this.appCode = appCode;
  }
}

/** The daemon listens before it is ready and stops answering before it is gone; either way it says 503: the readiness
 * gate's own sentence (contracts.md, "Readiness"), or the shutdown gate's bare text. A procedure's own
 * SERVICE_UNAVAILABLE (the browser is not connected, the network is down) is an answer, and is not this. */
const STARTING = 'Daemon startup is still in progress.';
export const isNotReady = (failure: unknown): boolean =>
  failure instanceof DaemonError && failure.status === 503 && (failure.code === undefined || (failure.code === 'SERVICE_UNAVAILABLE' && failure.message === STARTING));

/** The daemon is not answering yet: it is starting or stopping, fetch itself failed, or a request ran out of time. Any
 * other refusal is an answer, and a TypeError from anything but fetch is a fault, never an absence. The one test for
 * every page that waits for the daemon, and for the last binding (4.3). */
export const isUnreachable = (failure: unknown): boolean =>
  isNotReady(failure) ||
  (failure instanceof TypeError && /fetch|network|load failed/i.test(failure.message)) ||
  (failure instanceof DOMException && (failure.name === 'TimeoutError' || failure.name === 'AbortError'));

export type Daemon = {
  /** Given up when `signal` aborts, so a caller's limit covers working out the account too. */
  binding(signal?: AbortSignal): Promise<Binding>;
  /** A worker operation anchored to its source tab, even if focus changes during the operation. */
  forTarget?(target: ChatTarget): Promise<Daemon>;
  /** A frame arrived on one of the daemon's sockets (the event bus, the worker's bridge): it is alive. */
  heard?(): void;
  /** A browser profile or its signed-in account changed. Profile-scoped streams need a new handshake. */
  onBindingChanged?(listener: () => void): () => void;
  /** A tRPC query; `input` is left out for a procedure that takes none. */
  query(path: string, input?: object, signal?: AbortSignal): Promise<unknown>;
  /** A tRPC mutation. */
  mutate(path: string, input: object): Promise<unknown>;
  /** A plain route scoped to this profile's account, which is sent as `accountId`. */
  get(path: string, parameters: Record<string, string>, signal?: AbortSignal): Promise<unknown>;
  /** A POST to a plain route scoped to this profile's account. The response is given as it came, for a body that is streamed. */
  post(path: string, body: unknown, signal?: AbortSignal): Promise<Response>;
  /** A plain route taking a multipart form (the avatar's `file`); the browser sets the form's own content type. */
  upload(path: string, form: FormData): Promise<Response>;
  /** Where to open one of the daemon's WebSockets for this account (or the one given: a chat's stays the account that read
   * it), and the subprotocol that carries the token (3). */
  socketAddress(path: string, accountId?: number): Promise<{url: string; protocol: string}>;
};

/** A GET whose response is given as it came (a file's bytes); a failed answer is raised like any other. Only the pages that show files take it. */
export type RawReader = {getRaw(path: string, parameters: Record<string, string>, signal?: AbortSignal): Promise<Response>};

export type DaemonOptions = {
  fetch: typeof globalThis.fetch;
  now(): number;
  wait(ms: number): Promise<void>;
  /** Where an older build kept the token; cleared once (3.2, "Legacy"). */
  localStorage: {removeItem(key: string): void} | undefined;
  /** 32 fresh random bytes in base64, for the daemon to prove itself against (3.1). */
  nonce(): string;
};

type Token = {accessToken: string; cachedAt: number; expiresAt: number};

const limited = <Value>(work: Promise<Value>, ms: number, what: string): Promise<Value> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([work, new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Error(t('{1} took too long.', what))), ms)))]).finally(() => clearTimeout(timer));
};

type Browser = Pick<AuxChrome, 'auxAccount' | 'storage'> & ChatSpaceBrowser;

export function createDaemon(chrome: Browser, options?: DaemonOptions): Daemon & RawReader {
  const page = typeof document !== 'undefined' && chrome.auxBrowserPreferences?.commitCommand ? () => documentChatSpace(chrome) : undefined;
  return daemonTransport(chrome, page, options);
}

/** The service worker has no document. It binds individual operations to their source tabs. */
export function daemonTransport(
  chrome: Browser,
  page?: () => Promise<ChatSpace | undefined>,
  {fetch, now, wait, localStorage, nonce}: DaemonOptions = {
    fetch: globalThis.fetch.bind(globalThis),
    now: Date.now,
    wait: ms => new Promise(resolve => setTimeout(resolve, ms)),
    localStorage: globalThis.localStorage,
    nonce: () => bytesToBase64(crypto.getRandomValues(new Uint8Array(32))),
  },
): Daemon & RawReader {
  // ---- The token (3)

  let token: Token | undefined;
  let exchange: Promise<Token> | undefined;
  let hasClearedLegacy = false;

  const isUsable = (value: Partial<Token> | undefined): value is Token =>
    typeof value?.accessToken === 'string' && typeof value.cachedAt === 'number' && typeof value.expiresAt === 'number' && value.cachedAt + TOKEN_KEPT_MS > now() && value.expiresAt - TOKEN_MARGIN_MS > now();

  async function exchangeToken(): Promise<Token> {
    // Anything can hold the daemon's port. Only this installation's daemon can sign a nonce made here with the installation
    // key, which the browser checks; a process that cannot gets no signed challenge, so no token and no call. A daemon that
    // is still starting answers 503 here, which is raised as from any other route.
    const sent = nonce();
    const {challenge, challengeId, proof} = (await answerOf(await fetch(`${BASE}/auth/daemon/challenge?clientKind=agent-manager-extension&nonce=${encodeURIComponent(sent)}`, {signal: AbortSignal.timeout(EXCHANGE_LIMIT_MS)}))) as {challenge: string; challengeId: string; proof?: unknown};
    const isProven = typeof proof === 'string' && (await limited(chrome.auxAccount.verifyDaemonProof({nonce: sent, challenge, proof}), BROWSER_LIMIT_MS, t('Checking the daemon'))).verified === true;
    if (!isProven) throw new Error(t('Another program is answering in place of Aux’s background service. Quit Aux and open it again.'));
    const {signedChallenge} = await limited(chrome.auxAccount.signDaemonAuthChallenge(challenge), BROWSER_LIMIT_MS, t('Signing the daemon challenge'));
    const response = await fetch(`${BASE}/auth/daemon/session`, {
      method: 'POST',
      headers: {'content-type': 'application/json'},
      body: JSON.stringify({challengeId, signedChallenge}),
      signal: AbortSignal.timeout(EXCHANGE_LIMIT_MS),
    });
    if (!response.ok) throw new DaemonError(t('The daemon refused this browser.'), response.status);
    const {access_token, expiresInSeconds} = await response.json();
    const made = {accessToken: access_token as string, cachedAt: now(), expiresAt: now() + expiresInSeconds * 1000};
    // A token that cannot be stored still serves this page from memory.
    await chrome.storage.session.set({[TOKEN_KEY]: JSON.stringify(made)}).catch(() => {});
    return made;
  }

  async function storedToken(): Promise<Token | undefined> {
    const text = (await chrome.storage.session.get(TOKEN_KEY))[TOKEN_KEY];
    if (text === undefined) return undefined;
    let stored: Partial<Token> | undefined;
    try {
      stored = typeof text === 'string' ? JSON.parse(text) : undefined;
    } catch (failure) {
      if (!(failure instanceof SyntaxError)) throw failure;
    }
    if (isUsable(stored)) return stored;
    await chrome.storage.session.remove(TOKEN_KEY);
    return undefined;
  }

  let refresh: Promise<string> | undefined;
  let refreshingBearer: string | undefined;
  let verified: {token: string; at: number} | undefined;
  let verifying: Promise<string> | undefined;

  async function accessToken(): Promise<string> {
    if (refresh) return refresh;
    if (isUsable(token)) return token.accessToken;
    if (!hasClearedLegacy) {
      hasClearedLegacy = true;
      localStorage?.removeItem(TOKEN_KEY);
      void chrome.storage.local.remove(TOKEN_KEY).catch(() => {});
    }
    if (refresh) return refresh;
    token = await storedToken();
    if (token) return token.accessToken;
    // One exchange at a time: callers that arrive meanwhile wait for the same one.
    exchange ??= exchangeToken().finally(() => (exchange = undefined));
    token = await exchange;
    return token.accessToken;
  }

  /** Serializes 401 invalidation and replacement for a specific refused bearer so concurrent requests never
   * resurrect the refused bearer from session storage or wipe a replacement token minted by a peer. */
  function refreshAfterUnauthorized(refusedBearer: string): Promise<string> {
    if (verified?.token === refusedBearer) verified = undefined;
    if (isUsable(token) && token.accessToken !== refusedBearer) return Promise.resolve(token.accessToken);
    if (refresh && refreshingBearer === refusedBearer) return refresh;
    const prior = refresh;
    refreshingBearer = refusedBearer;
    const work = (async () => {
      if (prior) await prior.catch(() => {});
      if (isUsable(token) && token.accessToken !== refusedBearer) return token.accessToken;
      if (token?.accessToken === refusedBearer) token = undefined;
      const stored = await storedToken();
      if (stored?.accessToken === refusedBearer) {
        await chrome.storage.session.remove(TOKEN_KEY).catch(() => {});
      } else if (stored) {
        token = stored;
        return stored.accessToken;
      }
      exchange ??= exchangeToken().finally(() => (exchange = undefined));
      token = await exchange;
      return token.accessToken;
    })().finally(() => {
      if (refresh === work) {
        refresh = undefined;
        refreshingBearer = undefined;
      }
    });
    refresh = work;
    return work;
  }

  // ---- Is the daemon still there? (3.3, "Not answering yet")

  // Anything that arrives from the daemon counts: an answer to any request, a frame on a socket of its, or /health.
  let heard = 0;
  // Whether a socket of the daemon's (the event bus, the worker's bridge) has spoken to this client. Sockets don't share the
  // 6 connections the browser gives the daemon's address, which long reads can hold, queueing /health behind them; so only
  // a client with such a socket can tell a stalled daemon from a full pool. Without one (New Tab, the command bar) nothing
  // is given up here, and the page's own limits apply.
  let hasSocket = false;
  const waiting = new Set<AbortController>();
  let isChecking = false;
  let checkTimer: ReturnType<typeof setTimeout> | undefined;

  /** One check loop for every waiting read. */
  function scheduleCheck() {
    const before = heard;
    checkTimer = setTimeout(async () => {
      checkTimer = undefined;
      if (heard === before && hasSocket) {
        const probe = new AbortController();
        const limit = setTimeout(() => probe.abort(), HEALTH_LIMIT_MS);
        await fetch(`${BASE}/health`, {signal: probe.signal, cache: 'no-store', credentials: 'omit'}).then(() => heard++, () => {});
        clearTimeout(limit);
        if (heard === before) for (const read of waiting) read.abort(new DOMException('The daemon stopped answering.', 'TimeoutError'));
      }
      if (waiting.size) scheduleCheck();
      else isChecking = false;
    }, STALL_CHECK_MS);
  }

  /** Watches a read until it is answered; returns what stops the watch. */
  function watch(read: AbortController): () => void {
    waiting.add(read);
    if (!isChecking) {
      isChecking = true;
      scheduleCheck();
    }
    return () => {
      waiting.delete(read);
      // A check under way ends the loop itself when it finds nothing waiting.
      if (waiting.size || !checkTimer) return;
      clearTimeout(checkTimer);
      checkTimer = undefined;
      isChecking = false;
    };
  }

  /** `isWatched`: a read, given up when the daemon stalls (`watch`). A body that is under way is not cut off. A mutation is
   * not watched: how long it takes is its work, and one that may have been applied is not sent again. */
  async function request(path: string, init: RequestInit = {}, isWatched = false): Promise<Response> {
    const stalled = new AbortController();
    const unwatch = isWatched ? watch(stalled) : () => {};
    const signal = !isWatched ? init.signal : init.signal ? AbortSignal.any([init.signal, stalled.signal]) : stalled.signal;
    const send = async (givenBearer?: string) => {
      const bearer = givenBearer ?? (await accessToken());
      const response = await fetch(`${BASE}${path}`, {...init, signal, headers: {...init.headers, authorization: `AuxDaemonSessionToken ${bearer}`}});
      heard++;
      return {bearer, response};
    };
    try {
      const first = await send();
      if (first.response.status !== 401) return first.response;
      const refusal = await first.response.clone().json().catch(() => undefined);
      if (refusal?.error?.code !== 'UNAUTHORIZED') return first.response;
      const replacement = await refreshAfterUnauthorized(first.bearer);
      return (await send(replacement)).response;
    } finally {
      unwatch();
    }
  }

  // ---- tRPC (2) and plain routes

  /** Both error forms carry `error.message`; tRPC's name is at `error.data.code`, a plain route's at `error.code`. */
  async function answerOf(response: Response): Promise<unknown> {
    const reply = await response.json().catch(() => undefined);
    const error = reply?.error;
    if (error) throw new DaemonError(error.message, response.status, error.data?.code ?? (typeof error.code === 'string' ? error.code : undefined), error.data?.appCode);
    if (!response.ok) throw new DaemonError(t('The daemon answered {1}.', response.status), response.status);
    return reply;
  }

  const result = async (response: Promise<Response>) => ((await answerOf(await response)) as {result: {data: unknown}}).result.data;
  const query = (path: string, input?: object, signal?: AbortSignal, send = request) => result(send(`/trpc/${path}${input === undefined ? '' : `?input=${encodeURIComponent(JSON.stringify(input))}`}`, {signal}, true));
  const mutate = (path: string, input: object, isWatched = false, send = request) => result(send(`/trpc/${path}`, {method: 'POST', headers: {'content-type': 'application/json'}, body: JSON.stringify(input)}, isWatched));

  // ---- Which account (4)

  type Account = {id: number; mode: string; userId?: string};
  let profile: {value: ProfileContext | null; at: number} | undefined;
  let bound: {value: Binding; at: number} | undefined;
  let profileChanges = 0;
  const bindingListeners = new Set<() => void>();
  chrome.auxAccount.onProfileContextChanged?.addListener(() => {
    profileChanges++;
    profile = bound = undefined;
    for (const listener of bindingListeners) listener();
  });

  /** One run of `work` at a time for the current profile: callers that arrive meanwhile share its answer. */
  function shared<Value>(work: () => Promise<Value>): () => Promise<Value> {
    let running: {answer: Promise<Value>; changes: number} | undefined;
    return () => {
      if (running?.changes === profileChanges) return running.answer;
      const mine = {answer: work().finally(() => running === mine && (running = undefined)), changes: profileChanges};
      running = mine;
      return mine.answer;
    };
  }

  const readProfile = shared(async () => {
    for (;;) {
      const changes = profileChanges;
      const given = await limited(chrome.auxAccount.getProfileContext(), BROWSER_LIMIT_MS, t('Reading the browser profile'));
      if (changes !== profileChanges) continue;
      // accounts.ensureProfileAccount accepts exactly these keys.
      const value = given ? (Object.fromEntries(PROFILE_KEYS.filter(key => given[key] !== undefined).map(key => [key, given[key]])) as ProfileContext) : null;
      profile = {value, at: now()};
      return value;
    }
  });
  const profileContext = async (): Promise<ProfileContext | null> => (profile && now() < profile.at + BINDING_KEPT_MS ? profile.value : readProfile());

  async function ensureAccount(context: ProfileContext): Promise<Account> {
    for (const pause of ENSURE_RETRY_WAITS_MS) {
      try {
        return (await mutate('accounts.ensureProfileAccount', context, true)) as Account;
      } catch (failure) {
        // A daemon that has stalled is not caught up by asking again at once.
        if (failure instanceof DOMException && failure.name === 'TimeoutError') throw failure;
        await wait(pause);
      }
    }
    try {
      return (await mutate('accounts.ensureProfileAccount', context, true)) as Account;
    } catch {
      // The same lookup as a query, as a last attempt; its failure is the one reported.
      return (await query('accounts.resolveProfileAccountByProfile', context)) as Account;
    }
  }

  async function resolveBinding(): Promise<Binding> {
    const context = await profileContext();
    if (!context?.chromiumProfileId && !context?.profileId) {
      // Only a development page outside Aux has no profile; inside Aux its absence is a fault.
      if (chrome.auxAccount.setProfileAccount) throw new Error(t('Aux couldn’t identify this browser profile. Reopen Aux and retry.'));
      const {accountId} = (await query('accounts.current')) as {accountId: number};
      return {accountId, browserProfile: null};
    }
    const userId = context.auxUserId ?? context.boundUserId;
    const isDecided = (context.bindingVersion ?? 0) >= 1;
    const isLocal = isDecided && (context.localOnly === true || !userId);
    if (isDecided && !isLocal) {
      // The browser knows the signed-in account. Register this profile so
      // native actions can use its exact binding, including after an upgrade.
      const changed = new Error(t('The account connected to this profile changed or is unavailable. Sign in again.'));
      const accountId = context.boundAccountId;
      if (accountId === undefined || !Number.isInteger(accountId) || accountId < 0) throw changed;
      // A daemon that is not answering yet has not said the account is gone: that failure is waited out or served from the last binding.
      const account = (await mutate('accounts.ensureProfileAccount', context, true).catch(failure => {
        if (failure instanceof DaemonError && !isUnreachable(failure)) return undefined;
        throw failure;
      })) as Account | undefined;
      if (account?.id !== accountId || account.userId !== userId) throw changed;
      return {accountId, browserProfile: context};
    }
    const account = await ensureAccount(context);
    if (isLocal && (account.mode !== 'local' || account.userId)) throw new Error(t('Unable to resolve this profile\'s local account.'));
    return {accountId: account.id, browserProfile: context};
  }

  // ---- The last good binding, for a page that outlives the daemon (4.3)

  type LastBinding = {accountId: number; boundAccountId: number | null; boundUserId: string | null; profileId: string; validatedAt: number};
  const isSameProfile = (last: Partial<LastBinding> | undefined, context: ProfileContext): last is Partial<LastBinding> =>
    last !== undefined && last.profileId === context.profileId && last.boundAccountId === (context.boundAccountId ?? null) && last.boundUserId === (context.boundUserId ?? null);

  async function storedLast(): Promise<Partial<LastBinding> | undefined> {
    try {
      const text = (await chrome.storage.local.get(LAST_BINDING_KEY))[LAST_BINDING_KEY];
      return typeof text === 'string' ? JSON.parse(text) : undefined;
    } catch (failure) {
      if (!(failure instanceof SyntaxError)) throw failure;
      return undefined;
    }
  }

  /** The binding last resolved for this same profile, while it is under a day old. */
  async function lastBinding(): Promise<Binding | undefined> {
    const context = await profileContext();
    if (!context?.profileId) return undefined;
    const last = await storedLast();
    return isSameProfile(last, context) && typeof last.accountId === 'number' && typeof last.validatedAt === 'number' && now() < last.validatedAt + LAST_BINDING_KEPT_MS ? {accountId: last.accountId, browserProfile: context} : undefined;
  }

  /** Kept for the next time the daemon is down. Every tab's content script wakes on a write, so the record is written only
   * when it names another account or profile, or an hour after it was last confirmed. A record that cannot be stored still
   * leaves this page its binding. */
  async function remember({accountId, browserProfile: context}: Binding) {
    if (!context?.profileId) return;
    const last = await storedLast().catch(() => undefined);
    if (isSameProfile(last, context) && last.accountId === accountId && typeof last.validatedAt === 'number' && now() < last.validatedAt + LAST_BINDING_RENEWED_MS) return;
    const record: LastBinding = {accountId, boundAccountId: context.boundAccountId ?? null, boundUserId: context.boundUserId ?? null, profileId: context.profileId, validatedAt: now()};
    await chrome.storage.local.set({[LAST_BINDING_KEY]: JSON.stringify(record)}).catch(() => {});
  }

  const resolveShared = shared(async (): Promise<Binding> => {
    for (;;) {
      const changes = profileChanges;
      let value: Binding;
      try {
        value = await resolveBinding();
        await remember(value);
      } catch (failure) {
        const last = isUnreachable(failure) ? await lastBinding() : undefined;
        if (!last) throw failure;
        // Not cached: the daemon is asked again on the next call.
        return last;
      }
      // The profile changed while this was being worked out: the answer is for the old one.
      if (changes !== profileChanges) continue;
      bound = {value, at: now()};
      return value;
    }
  });
  const binding = async (): Promise<Binding> => (bound && now() < bound.at + BINDING_KEPT_MS ? bound.value : resolveShared());

  /** The binding, given up on when `signal` aborts: a caller's limit covers working out the account too. */
  const bindingUntil = (signal?: AbortSignal): Promise<Binding> =>
    signal ? Promise.race([binding(), new Promise<never>((_, reject) => (signal.aborted ? reject(signal.reason) : signal.addEventListener('abort', () => reject(signal.reason), {once: true})))]) : binding();

  const hasSpace = !!chrome.auxBrowserPreferences?.commitCommand;
  function client(owner?: ChatSpace): Daemon & RawReader {
    const scope = () => page && !owner ? page() : Promise.resolve(owner);
    const scopedPath = async (path: string) => {
      // A worker also serves profile-wide browser bookkeeping, even with no windows.
      // Its chat calls name a source tab, or use the active browser for chat events.
      const needsWindow = !page && !owner && /^\/(?:ws\/|agents\/chat|session\/|code\/|events|trpc\/(sessions|projects|chats|audioBrain|routines|code)\.)/.test(path);
      const space = needsWindow ? await readChatSpace(chrome) : await scope();
      if (!space) return path;
      spaceLifetime.throwIfAborted();
      return path + (path.includes('?') ? '&' : '?') + new URLSearchParams({chatSpace: JSON.stringify(space)});
    };
    const send: typeof request = hasSpace ? async (path, init = {}, watched) => {
      const address = await scopedPath(path);
      const signal = init.signal ? AbortSignal.any([init.signal, spaceLifetime]) : spaceLifetime;
      const reply = await request(address, {...init, signal}, watched);
      signal.throwIfAborted();
      return reply;
    } : request;
    return {
      binding: !page && !owner ? bindingUntil : async signal => {
        const [binding, chatSpace] = await Promise.all([bindingUntil(signal), scope()]);
        spaceLifetime.throwIfAborted();
        if (!chatSpace) return binding;
        if (binding.browserProfile?.profileId && chatSpace.profileId !== binding.browserProfile.profileId) throw new Error(t('Aux could not identify this Space.'));
        return {...binding, chatSpace};
      },
      async forTarget(target) {
        return client(await readChatSpace(chrome, target));
      },
      heard() {
        hasSocket = true;
        heard++;
      },
      onBindingChanged(listener) {
        bindingListeners.add(listener);
        return () => bindingListeners.delete(listener);
      },
      query: (path, input, signal) => query(path, input, signal, send),
      mutate: (path, input) => mutate(path, input, false, send),
      async socketAddress(path, given) {
        const accountId = given ?? (await binding()).accountId;
        // A socket is opened only after one authenticated verify has succeeded for this token (coalesced & briefly cached).
        const current = await accessToken();
        let bearer = current;
        if (!verified || verified.token !== current || now() >= verified.at + VERIFY_KEPT_MS) {
          bearer = await (verifying ??= (async () => {
            await answerOf(await request('/auth/daemon/verify', {}, true));
            const fresh = await accessToken();
            verified = {token: fresh, at: now()};
            return fresh;
          })().finally(() => (verifying = undefined)));
        }
        const address = `${path}?${new URLSearchParams({accountId: String(accountId)})}`;
        return {url: BASE.replace('http', 'ws') + (hasSpace ? await scopedPath(address) : address), protocol: `aux.daemon.auth.${bearer}`};
      },
      async upload(path, form) {
        const {accountId} = await binding();
        return send(`${path}?${new URLSearchParams({accountId: String(accountId)})}`, {method: 'POST', body: form});
      },
      async post(path, body, signal) {
        const {accountId} = await bindingUntil(signal);
        return send(`${path}?${new URLSearchParams({accountId: String(accountId)})}`, {method: 'POST', headers: {'content-type': 'application/json'}, body: JSON.stringify(body), ...(signal ? {signal} : {})});
      },
      async get(path, parameters, signal) {
        const {accountId} = await bindingUntil(signal);
        return answerOf(await send(`${path}?${new URLSearchParams({...parameters, accountId: parameters.accountId ?? String(accountId)})}`, signal ? {signal} : {}, true));
      },
      async getRaw(path, parameters, signal) {
        const {accountId} = await bindingUntil(signal);
        const response = await send(`${path}?${new URLSearchParams({...parameters, accountId: parameters.accountId ?? String(accountId)})}`, signal ? {signal} : {}, true);
        if (!response.ok) await answerOf(response);
        return response;
      },
    };
  }
  return client();
}
