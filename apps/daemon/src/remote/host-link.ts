import {encodeEnvelope, Reassembler, type Envelope} from './protocol.ts';
export type {LocalSocket} from './handler.ts';

export const RELAY_ORIGIN = 'https://relay.withaux.com';
export const STABLE_MS = 30_000, RENEW_SKEW_MS = 5 * 60_000, FIRST_DELAY_MS = 1000, MAX_DELAY_MS = 30_000;
export const CONNECT_MS = 30_000, PING_MS = 70_000, SILENT_MS = 100_000, TICK_MS = 10_000;
export const RENEW_RETRY_MS = 30_000, REFUSED_MS = 2 * 60_000;
export const REVOKED = 'Remote Control was turned off for this Mac. Turn it on again to reconnect.';
export const UNSEALED = 'Pair this device with your Mac to use Remote Control.';

export type HostToken = {hostId: string; hostToken: string; expiresAt: number | string};
/** The relay socket, as the `ws` package's client gives it. */
export interface RelaySocket {
  send(text: string, callback?: (error?: Error) => void): void;
  close(code?: number, reason?: string): void;
  /** Drops the connection without the closing handshake a dead one never answers. */
  terminate(): void;
  on(event: 'open', listener: () => void): unknown;
  /** The relay's answer to the upgrade, with its headers, just before `open`. */
  on(event: 'upgrade', listener: (response: {headers: Record<string, string | string[] | undefined>}) => void): unknown;
  /** The relay answered the upgrade with an HTTP status instead; the listener ends the attempt. */
  on(event: 'unexpected-response', listener: (request: unknown, response: {statusCode?: number}) => void): unknown;
  on(event: 'message', listener: (data: unknown) => void): unknown;
  on(event: 'close', listener: (code: number) => void): unknown;
  on(event: 'error', listener: (error: Error) => void): unknown;
  /** A socket sealed in the post-quantum channel renews over HTTP (relay-socket.ts); undefined means in band. */
  renew?(token: string): Promise<RenewalAnswer> | undefined;
}
export type RenewalAnswer = {ok: true; expiresAt: number | string} | {ok: false};
export type HostLinkDeps = {
  relayOrigin?: string;
  /** A host token: enroll, or refresh the enrolment this account has. */
  token(): Promise<HostToken>;
  /** A fresh token for the same host, for the in-band renewal. */
  refresh(hostId: string): Promise<HostToken>;
  connect(url: string, token: string): RelaySocket;
  /** A sealed session for one relay channel, on this link's account. Without it (no Keychain custody) this Mac admits no one. */
  openSealedPeer?(send: (text: string) => void, close: (reason?: string) => void): {receive(text: string, refused?: boolean, retryAfterMs?: number): void; close(): void};
  /** The relay revoked the host: turn Remote Control off for the account. */
  revoked(): void;
  /** Whether `token()` failed because the service refused it, which asking again soon won't change. */
  refused?(error: unknown): boolean;
  log?(message: string, fields?: Record<string, unknown>): void;
  /** A number in [0, 1) for the reconnect jitter. */
  random?(): number;
};
export type LinkStatus = {status: 'disabled' | 'connecting' | 'connected' | 'errored'; error?: string};

const timeOf = (value: number | string) => (typeof value === 'number' ? value : Date.parse(value));
const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));
const text = (data: unknown) => (typeof data === 'string' ? data : Buffer.isBuffer(data) ? data.toString('utf8') : String(data));

export function createHostLink(deps: HostLinkDeps) {
  const log = deps.log ?? (() => {}), random = deps.random ?? Math.random, refused = deps.refused ?? (() => false);
  let socket: RelaySocket | undefined, hostId: string | undefined, running = false, attempt = 0;
  /** Each start and stop begins a new run; `fetching` is the run whose token request is in flight. */
  let run = 0, fetching: number | undefined;
  /** What the relay said at the last connect it carries (`aux-relay-features`). */
  let relayFeatures: string[] = [];
  /** The host token in hand, offered again on reconnecting while it is usable. */
  let held: HostToken | undefined;
  let state: LinkStatus = {status: 'disabled'};
  let retry: NodeJS.Timeout | undefined, stable: NodeJS.Timeout | undefined, renew: NodeJS.Timeout | undefined, heartbeat: NodeJS.Timeout | undefined;
  let connecting: NodeJS.Timeout | undefined;
  /** When the token the relay holds for this link expires: what a pending renewal is scheduled from. */
  let expiry: number | string = NaN;

  const clearTimers = () => {
    for (const timer of [retry, stable, renew, connecting]) clearTimeout(timer);
    clearInterval(heartbeat);
    retry = stable = renew = heartbeat = connecting = undefined;
  };
  const usable = (token: HostToken | undefined) => token && timeOf(token.expiresAt) - Date.now() > RENEW_SKEW_MS ? token : undefined;
  const sendSafe = (target: RelaySocket | undefined, frame: string) => {
    if (!target) return;
    try {
      target.send(frame, error => {
        if (error) log('[RemoteControl] relay send failed', {error: error.message});
      });
    } catch (error) {
      log('[RemoteControl] relay send failed', {error: messageOf(error)});
    }
  };
  const deliver = (envelope: Envelope) => {
    for (const frame of encodeEnvelope(envelope)) sendSafe(socket, frame);
  };
  const sealed = new Map<string, {receive(text: string, refused?: boolean, retryAfterMs?: number): void; close(): void}>();
  const closeSealed = () => { for (const peer of sealed.values()) peer.close(); sealed.clear(); };
  const renewIn = (delay: number) => {
    clearTimeout(renew);
    const link = socket;
    renew = setTimeout(async () => {
      renew = undefined;
      try {
        const fresh = held = await deps.refresh(hostId!);
        if (socket !== link) return;
        // The relay's answer schedules the next renewal: in band, or the sealed call's own answer.
        const sealed = link?.renew?.(fresh.hostToken);
        if (!sealed) deliver({ch: 'auth', token: fresh.hostToken});
        else {
          const answer = await sealed;
          if (socket === link && answer.ok) scheduleRenewal(answer.expiresAt);
        }
      } catch (error) {
        const again = socket === link && timeOf(expiry) - Date.now() > RENEW_RETRY_MS;
        log(`[RemoteControl] host token renewal failed; ${again ? 'trying again' : 'the link reconnects at expiry'}`, {error: messageOf(error)});
        if (again) renewIn(RENEW_RETRY_MS);
      }
    }, delay);
    renew.unref?.();
  };
  const scheduleRenewal = (expiresAt: number | string) => {
    clearTimeout(renew);
    renew = undefined;
    expiry = expiresAt;
    const at = timeOf(expiresAt);
    if (Number.isFinite(at)) renewIn(Math.max(1000, at - Date.now() - RENEW_SKEW_MS));
  };

  async function open() {
    if (!running || fetching === run) return;
    const mine = fetching = run;
    // What the last try found (a refusal, a network error) stands until this one has a token.
    if (state.status === 'disabled') state = {status: 'connecting'};
    let token: HostToken;
    try {
      token = usable(held) ?? await deps.token();
    } catch (error) {
      if (mine !== run) return;
      if (!refused(error)) {
        state = {status: 'connecting', error: messageOf(error)};
        return reconnect();
      }
      state = {status: 'errored', error: messageOf(error)};
      log('[RemoteControl] the service refused the host token; asking again later', {error: state.error, afterMs: REFUSED_MS});
      clearTimeout(retry);
      retry = setTimeout(() => void open(), REFUSED_MS);
      retry.unref?.();
      return;
    } finally {
      if (fetching === mine) fetching = undefined;
    }
    if (mine !== run) return;
    state = {status: 'connecting'};
    held = token;
    hostId = token.hostId;
    const relay = deps.connect(`${deps.relayOrigin ?? RELAY_ORIGIN}/remote/hosts/${encodeURIComponent(token.hostId)}/connect${deps.openSealedPeer ? '?feature=sealed-v2&feature=sealed-refuse-v1' : ''}`, token.hostToken);
    socket = relay;
    connecting = setTimeout(() => {
      log('[RemoteControl] the relay link did not open; reconnecting', {afterMs: CONNECT_MS});
      relay.terminate();
    }, CONNECT_MS);
    connecting.unref?.();
    const reassembler = new Reassembler();
    // Wall-clock times: the last frame heard, the last ping sent and the last tick.
    let heard = 0, pinged = 0, ticked = 0;
    const beat = () => {
      const now = Date.now(), woke = now - ticked > 2 * TICK_MS;
      ticked = now;
      if (now - heard > SILENT_MS) {
        log('[RemoteControl] the relay went silent; reconnecting', {silentMs: now - heard, ...woke ? {woke} : {}});
        relay.terminate();
        return;
      }
      if (woke || now - Math.max(heard, pinged) >= PING_MS) {
        pinged = now;
        deliver({ch: 'ping'});
      }
      // The renewal's timer slept too: due by the wall clock, it would otherwise run late, past the token's expiry.
      if (woke && renew) scheduleRenewal(expiry);
    };
    relay.on('upgrade', response => {
      if (socket === relay) relayFeatures = String(response.headers['aux-relay-features'] ?? '').split(',').filter(Boolean);
    });
    relay.on('unexpected-response', (_request, response) => {
      log('[RemoteControl] the relay refused the link', {status: response.statusCode});
      if (socket === relay && response.statusCode === 401) held = undefined;
      relay.terminate();
    });
    relay.on('open', () => {
      if (socket !== relay) return;
      clearTimeout(connecting);
      connecting = undefined;
      state = {status: 'connected'};
      stable = setTimeout(() => (attempt = 0), STABLE_MS);
      stable.unref?.();
      heard = ticked = Date.now();
      heartbeat = setInterval(beat, TICK_MS);
      heartbeat.unref?.();
      scheduleRenewal(token.expiresAt);
    });
    relay.on('message', data => {
      if (socket !== relay) return;
      heard = Date.now();
      const raw = text(data);
      let candidate: unknown;
      try { candidate = JSON.parse(raw); } catch { return; }
      if (candidate && typeof candidate === 'object' && (candidate as {ch?: unknown}).ch === 'v2') {
        const message = candidate as {id?: unknown; dir?: unknown; payload?: unknown; refused?: unknown; retryAfterMs?: unknown};
        if (typeof message.id !== 'string' || !/^[0-9a-f-]{36}$/.test(message.id)) return;
        if (message.dir === 'open' && deps.openSealedPeer && !sealed.has(message.id)) {
          try {
            const id = message.id;
            const peer = deps.openSealedPeer(payload => {
              if (socket !== relay) return Promise.reject(new Error('Relay socket is closed'));
              return new Promise<void>((resolve, reject) => {
                try {
                  relay.send(JSON.stringify({ch: 'v2', id, dir: 'frame', payload}), error => error ? reject(error) : resolve());
                } catch (error) {
                  reject(error instanceof Error ? error : new Error(String(error)));
                }
              });
            }, reason => { sealed.delete(id); if (socket === relay) sendSafe(relay, JSON.stringify({ch: 'v2', id, dir: 'close', ...reason ? {reason} : {}})); });
            sealed.set(id, peer);
          } catch (error) {
            log('[RemoteControl] sealed relay peer could not open', {error: messageOf(error)});
            sendSafe(relay, JSON.stringify({ch: 'v2', id: message.id, dir: 'close'}));
          }
        } else if (message.dir === 'frame' && typeof message.payload === 'string' && Buffer.byteLength(message.payload) <= 8 * 1024 * 1024)
          sealed.get(message.id)?.receive(message.payload, message.refused === true,
            typeof message.retryAfterMs === 'number' && message.retryAfterMs > 0 ? Math.min(message.retryAfterMs, 60_000) : undefined);
        else if (message.dir === 'close') { sealed.get(message.id)?.close(); sealed.delete(message.id); }
        return;
      }
      const envelope = reassembler.push(raw);
      if (!envelope) return;
      if (envelope.ch === 'ping') deliver({ch: 'pong'});
      else if (envelope.ch === 'auth') {
        if (envelope.ok && envelope.expiresAt !== undefined) scheduleRenewal(envelope.expiresAt);
      } else if (envelope.ch === 'rpc' && envelope.dir === 'req') {
        log('[RemoteControl] refused an unsealed call', {path: envelope.path});
        deliver({ch: 'rpc', id: envelope.id, dir: 'res', error: {code: 'FORBIDDEN', message: UNSEALED}});
      } else if (envelope.ch === 'ws' && envelope.dir === 'open') {
        log('[RemoteControl] refused an unsealed stream', {path: envelope.path});
        deliver({ch: 'ws', id: envelope.id, dir: 'close', code: 1008, reason: 'pairing required'});
      }
    });
    relay.on('error', error => log('[RemoteControl] relay socket error', {error: error.message}));
    relay.on('close', code => {
      if (socket !== relay) return;
      socket = undefined;
      clearTimers();
      closeSealed();
      if (code === 4401) held = undefined;
      if (!running) return;
      if (code === 4403) {
        running = false;
        held = undefined;
        state = {status: 'disabled', error: REVOKED};
        deps.revoked();
        return;
      }
      state = {status: 'connecting'};
      reconnect();
    });
  }

  function reconnect() {
    if (!running) return;
    clearTimeout(retry);
    const ceiling = Math.min(FIRST_DELAY_MS * 2 ** attempt, MAX_DELAY_MS);
    attempt = Math.min(attempt + 1, 16);
    retry = setTimeout(() => void open(), Math.floor(random() * ceiling));
    retry.unref?.();
  }

  return {
    start() {
      if (running) return;
      running = true;
      run++;
      attempt = 0;
      void open();
    },
    /** Something that may change a refusal changed (the account, its sign-in): a refused link asks again now. */
    retry() {
      if (!running || state.status !== 'errored' || fetching === run) return;
      clearTimeout(retry);
      void open();
    },
    stop() {
      running = false;
      run++;
      held = undefined;
      relayFeatures = [];
      clearTimers();
      closeSealed();
      const relay = socket;
      socket = undefined;
      relay?.close(1000, 'turned off');
      state = {status: 'disabled'};
    },
    status: (): LinkStatus => state,
    relayFeatures: () => relayFeatures,
  };
}
