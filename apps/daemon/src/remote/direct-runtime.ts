import {randomBytes} from 'node:crypto';
import os from 'node:os';
import {startDirectServer, type PairingWindow} from './direct-server.ts';
import {createDirectPeer, LOCAL_ONLY, LocalOnly, NOT_PAIRED, PhoneNotPaired, UPDATE_REQUIRED, type DirectPeerDeps, type PairingKind} from './direct-peer.ts';
import {openPairingSignIn, type PairingSignIn} from './pairing-sign-in.ts';
import {HybridRequired} from './sealed-session.ts';
import {createParkedSessions} from './reattach.ts';
import type {LocalSocket} from './handler.ts';
import type {remoteCustody} from './custody.ts';
import type {Launched, Launcher} from '../tools/shell.ts';
import {nativeBinding, nativeFunction} from '../native.ts';

export const DIRECT_PORT = 21530;
const PAIRING_MS = 10 * 60_000;
const APPROVAL_MS = 120_000;
/** A relay channel's handshake, as the listener times a socket's: 15 s to resume, and a pairing 130 s for the answer on the Mac. */
const RELAY_HANDSHAKE_MS = 15_000, RELAY_PAIRING_MS = 130_000;
/** How many pairing hellos one invitation takes through the relay. The relay counts too (relay-hub.ts); this is the Mac's own bound. */
export const RELAY_PAIRING_HELLOS = 5;
/** How often the account's sign-in requests are asked for while an invitation is open; the dialog asks every second. */
export const SIGN_IN_POLL_MS = 2_000;

type Custody = ReturnType<typeof remoteCustody>;
/** How a pairing device reached this Mac: the listener on its private networks, or Aux's relay from anywhere. */
export type PairingRoute = 'network' | 'relay';
type Pending = {accountId: number; scope: string; kind: PairingKind; deviceId: string; name: string; route: PairingRoute; publicKey: Buffer; resolve(allow: boolean): void; timer: NodeJS.Timeout};
type SignIn = PairingSignIn & {requestId: string};
/** A sealed request by what it says: the device, its key and its proof. */
const requestKey = (found: PairingSignIn) => `${found.deviceId}:${found.publicKey.toString('base64url')}:${found.k.toString('base64url')}`;
/** The open invitation, with what a phone that scanned it asked for through the account (pairing-sign-in.ts). */
type Invitation = PairingWindow & {
  hostId: string;
  /** Pairing hellos it took through the relay (RELAY_PAIRING_HELLOS). */
  hellos: number;
  /** The sealed sign-in requests that open under it, asked for at most every SIGN_IN_POLL_MS; every one seen, and those
   * answered here. */
  /** `seen`: the distinct requests (by `requestKey`) that opened under this invitation. */
  signIns?: {at: number; asking?: Promise<void> | undefined; found: SignIn[]; seen: Set<string>; answered: Set<string>};
  /** The phone the person allowed to sign in with it, under the pairing scope of that answer: only its pairing hello is
   * taken, and it is admitted without asking again. */
  allowed?: {deviceId: string; publicKey: Buffer; scope: string} | undefined;
  /** More than one sealed request opened under it: it was refused, and none of them is offered. */
  conflict?: boolean;
};
/** What the pairing dialog is asked about: a device that proved the invitation (`local`: it pairs with this Mac alone, with
 * no Aux account), a phone asking to sign in with it, or the invitation's refusal after more than one device used it to
 * sign in. */
export type PairingRequest = {deviceId: string; name: string; route: PairingRoute; local?: true}
  | {requestId: string; deviceId: string; name: string; route: 'account'; signIn: true}
  | {route: 'account'; conflict: true};
export type DirectRuntimeDeps = {
  custody: Custody;
  name: string;
  /** The scope an account pairing is kept under: the Mac's Aux account, signed in. */
  pairingScope(accountId: number): string | undefined;
  /** The scope a pairing with this Mac alone is kept under while Remote Control is on, signed in or not; none while it is
   * off. Such a pairing reaches this Mac only on its private network. */
  localScope?(accountId: number): string | undefined;
  allowedAccount(accountId: number): boolean;
  authorizedScope?(accountId: number): string | undefined;
  accountPaused?(accountId: number): boolean;
  call(accountId: number, path: string, input: unknown): Promise<unknown>;
  previewAlerts?: DirectPeerDeps['previewAlerts'];
  claimLiveActivity?: DirectPeerDeps['claimLiveActivity'];
  /** Post-quantum Remote Control for both LAN and relay peers (direct-peer.ts `postQuantum`). */
  postQuantum?: Omit<NonNullable<DirectPeerDeps['postQuantum']>, 'mark'>;
  openLocal(accountId: number, path: string): LocalSocket;
  openPreview?(accountId: number, chatId: string, previewId: string): LocalSocket;
  log(message: string, fields?: Record<string, unknown>): void;
  /** The account's pending sign-in requests on the service, and the decision on one by its proof. */
  signIns?: {
    pending(accountId: number): Promise<{requestId: string; sealed?: string}[]>;
    decide(accountId: number, requestId: string, proof: string, allow: boolean): Promise<unknown>;
  };
  /** Starts the Bonjour advertisement: the daemon's launcher, since Aux's native policy refuses the daemon a direct spawn. */
  launcher: Launcher;
  /** Where the listener binds and what the invitation names; a test binds loopback and advertises nothing. */
  listen?: {address: string; port: number; addresses(): string[]; advertise: boolean};
};

const addresses = () => {
  const found: string[] = [];
  for (const entries of Object.values(os.networkInterfaces())) for (const entry of entries ?? []) {
    if (entry.family !== 'IPv4' || entry.internal) continue;
    if (/^(?:10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.)/.test(entry.address)) found.push(entry.address);
  }
  return [...new Set(found)];
};
/** A peer on this Mac's private network: IPv4 private, CGNAT (Tailscale) or loopback, as itself or IPv4-mapped (the listener is
 * dual-stack), or IPv6 loopback, unique-local (fc00::/7, Tailscale's too) or link-local (fe80::/10). */
const privatePeer = (address: string) => {
  const v4 = address.toLowerCase().replace(/^::ffff:/, '');
  if (/^(?:10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.|127\.)/.test(v4)) return true;
  return v4 === '::1' || /^f[cd][0-9a-f]{2}:/.test(v4) || /^fe[89ab][0-9a-f]:/.test(v4);
};

/** Pairing state is memory-only; the private key and approved phones remain in the native secure store.
 *
 * A device pairs with the one open invitation, over the listener or, when it is not on this Mac's network, through the
 * relay (openRelayPeer): the same handshake in the same peer (direct-peer.ts). The invitation's secret is part of the key
 * derivation, so only its holder can make the proof, and the person is asked only after that proof. The relay carries the
 * frames and holds neither the secret nor this Mac's key: it can't pair a device of its own, and a frame it changes, replays
 * or reorders fails the proof. */
export function createDirectRuntime(deps: DirectRuntimeDeps) {
  // Dual-stack: a phone that found this Mac over Bonjour may reach it by an IPv6 address.
  const network = deps.listen ?? {address: '::', port: DIRECT_PORT, addresses, advertise: true};
  let listener: Awaited<ReturnType<typeof startDirectServer>> | undefined;
  let starting: Promise<void> | undefined;
  let bonjour: Launched | undefined;
  let invitation: Invitation | undefined;
  /** Invitations made for one device the person allowed by the code it showed (`inviteDevice`), by device id. Each is apart
   * from the pairing dialog's: it ends with its own use, its expiry or the account's pairing ending, and nothing the dialog
   * does closes it. */
  const devices = new Map<string, Invitation & {allowed: NonNullable<Invitation['allowed']>}>();
  let pending: Pending | undefined;
  const relayPeers = new Set<{accountId: number; deviceId?: string; close(): void}>();
  /** The scope in force for a kind of pairing: what a device resumes under and what its frames are checked against. */
  const inForce = (accountId: number, kind: PairingKind) => kind === 'local' ? deps.localScope?.(accountId)
    : deps.authorizedScope ? deps.authorizedScope(accountId) : deps.allowedAccount(accountId) ? deps.pairingScope(accountId) : undefined;
  /** The scope a new pairing of that kind is kept under. */
  const scopeFor = (accountId: number, kind: PairingKind) => kind === 'local' ? deps.localScope?.(accountId) : deps.pairingScope(accountId);
  const approved = (accountId: number, deviceId: string, kind: PairingKind = 'account', fresh = false) => {
    const scope = inForce(accountId, kind);
    // Missing account authority during a pause says nothing about the
    // pairing. Close the connection without a device-revocation verdict.
    if (!scope && kind === 'account' && deps.accountPaused?.(accountId)) throw new Error('Remote account temporarily unavailable');
    return scope ? deps.custody.approved(accountId, scope, deviceId, fresh) : undefined;
  };
  // The peers' post-quantum custody, whose bindings are marked in the device records here first (custody.ts `markPq`).
  const postQuantum = deps.postQuantum && {...deps.postQuantum,
    mark: (accountId: number, scope: string, deviceId: string, generation: number) => deps.custody.markPq(accountId, scope, deviceId, generation)};
  /** Each device's latest version 3 session, in memory, for a reattach over any route (reattach.ts). A revoke, the account's
   * pairing ending (sign-out, a changed scope) and stop drop them; a daemon restart has none. */
  const parked = createParkedSessions();
  const sealed = postQuantum ? {postQuantum, parked} : {};
  const open = (accountId: number) => invitation?.accountId === accountId && !invitation.used && invitation.expiresAt > Date.now() && deps.allowedAccount(accountId) ? invitation : undefined;
  /** The invitation for a pairing hello: the one made for that device, or the dialog's; once a phone was allowed to sign in
   * with the dialog's, that phone's alone. */
  const invitationFor = (deviceId: string, publicKey: Buffer) => {
    const own = devices.get(deviceId);
    if (own && own.allowed.publicKey.equals(publicKey) && own.expiresAt > Date.now() && deps.allowedAccount(own.accountId)) return own;
    const allowed = invitation?.allowed;
    return invitation && deps.allowedAccount(invitation.accountId) && (!allowed || allowed.deviceId === deviceId && allowed.publicKey.equals(publicKey)) ? invitation : undefined;
  };
  /** The person's answer on this Mac to a device that proved the invitation; one request at a time. The prompt says which
   * way the device came, since one from another network deserves a second look. The phone the person already allowed to
   * sign in with this invitation is that answer. */
  const approvePairing = async (route: PairingRoute, accountId: number, deviceId: string, name: string, publicKey: Buffer, gone: AbortSignal, kind: PairingKind = 'account') => {
    const scope = scopeFor(accountId, kind);
    if (!scope || !deps.allowedAccount(accountId)) return undefined;
    const own = devices.get(deviceId);
    if (own?.accountId === accountId && own.allowed.scope === scope && own.allowed.publicKey.equals(publicKey)) {
      devices.delete(deviceId);
      deps.custody.approve(accountId, scope, deviceId, name, publicKey);
      return approved(accountId, deviceId, kind);
    }
    const allowed = invitation?.accountId === accountId && invitation.expiresAt > Date.now() ? invitation.allowed : undefined;
    if (allowed?.scope === scope && allowed.deviceId === deviceId && allowed.publicKey.equals(publicKey)) {
      invitation!.allowed = undefined;
      deps.custody.approve(accountId, scope, deviceId, name, publicKey);
      return approved(accountId, deviceId, kind);
    }
    if (pending || gone.aborted) return undefined;
    const allow = await new Promise<boolean>(resolve => {
      const timer = setTimeout(() => { pending = undefined; resolve(false); }, APPROVAL_MS);
      timer.unref?.();
      const asking: Pending = pending = {accountId, scope, kind, deviceId, name, route, publicKey, resolve, timer};
      // A device that gave up is not asked about: its question leaves the dialog and the next device may ask.
      gone.addEventListener('abort', () => {
        if (pending !== asking) return;
        pending = undefined;
        clearTimeout(timer);
        resolve(false);
      }, {once: true});
    });
    return allow ? approved(accountId, deviceId, kind) : undefined;
  };
  const failed = (what: string) => (error: unknown) => deps.log(`[RemoteControl] ${what}`, {error: error instanceof Error ? error.message : String(error)});
  /** The account's sealed sign-in requests that open under its open invitation and were not answered here, as last read.
   * A read of the service starts in the background at most every SIGN_IN_POLL_MS. Requests from more than one device (two
   * requests, even with the same id and key, since the service could replay one) refuse the invitation: each is denied, and
   * the person starts again. */
  const signIns = (accountId: number): SignIn[] => {
    const window = open(accountId), service = deps.signIns;
    if (!window || !service) return [];
    const cache = window.signIns ??= {at: 0, found: [], seen: new Set(), answered: new Set()};
    if (!cache.asking && Date.now() - cache.at >= SIGN_IN_POLL_MS) cache.asking = service.pending(accountId).then(requests => {
      cache.found = requests.flatMap(request => {
        const opened = request.sealed ? openPairingSignIn(window.secret, window.hostId, request.sealed) : undefined;
        return opened ? [{...opened, requestId: request.requestId}] : [];
      });
      // Two different requests under the invitation mean someone else saw it: it ends, as before. A request sent again with the
      // same contents (a phone resending, or scanning again with the proof it made for this invitation) is one request: only
      // the holder of its proof `k` can have made it, since nothing but the account's own Mac can read a sealed request. A
      // look-alike under the phone's id and key carries another proof, so it is a second request and still ends the invitation.
      for (const found of cache.found) cache.seen.add(requestKey(found));
      if (cache.seen.size < 2 || window !== invitation) return;
      window.conflict = window.used = true;
      window.allowed = undefined;
      for (const found of cache.found) {
        if (cache.answered.has(found.requestId)) continue;
        cache.answered.add(found.requestId);
        void service.decide(accountId, found.requestId, found.k.toString('base64url'), false).catch(failed('a refused sign-in request was not denied'));
      }
    }, failed('sign-in requests could not be read')).finally(() => { cache.at = Date.now(); cache.asking = undefined; });
    const newest = new Map<string, SignIn>();
    for (const found of cache.found) if (!cache.answered.has(found.requestId)) newest.set(requestKey(found), found);
    return [...newest.values()];
  };

  /** A fresh invitation's secret and lifetime, for an address the device can reach. */
  const made = (accountId: number, relayHostId?: string) => {
    if (!network.addresses().length && !relayHostId) throw new Error('Connect this Mac to a private network before pairing a phone');
    return {accountId, hostId: deps.custody.identity().id, secret: randomBytes(32), expiresAt: Date.now() + PAIRING_MS, used: false, failures: 0};
  };
  /** The invitation's link. `h` and `p` are where the listener answers on this Mac's private networks; `rh` is where the relay
   * finds this Mac; `ts` is an optional Tailscale Serve HTTPS origin carrying the same sealed handshake. A device with `rh`
   * and no address it can reach pairs through the relay. `e`, the account's email, lets a phone that isn't signed in ask to
   * sign in with a sealed request (pairing-sign-in.ts). */
  const link = (opened: Invitation, relayHostId?: string, email?: string, tailscaleUrl?: string) => {
    const host = deps.custody.identity(), hosts = network.addresses();
    const query = new URLSearchParams({v: '2', id: host.id, name: deps.name, account: String(opened.accountId), pk: host.publicKey.toString('base64url'),
      s: opened.secret.toString('base64url'), ...(hosts.length ? {h: hosts.join(',')} : {}), p: String(listener!.port), ...(relayHostId ? {rh: relayHostId} : {}),
      ...(email ? {e: email} : {}), ...(tailscaleUrl ? {ts: tailscaleUrl} : {})});
    return {url: `auxremote://pair?${query}`, expiresAt: opened.expiresAt};
  };

  async function start() {
    if (listener) return;
    if (starting) return starting;
    starting = (async () => {
      const host = deps.custody.identity();
      const opened = await startDirectServer({host, acceptPeer: privatePeer, acceptsLocal: true,
        ...sealed,
        approved: async (accountId, deviceId, kind, fresh) => approved(accountId, deviceId, kind, fresh),
        invitation: invitationFor,
        approvePairing: (accountId, deviceId, name, publicKey, gone, kind) => approvePairing('network', accountId, deviceId, name, publicKey, gone, kind),
        call: deps.call, openLocal: deps.openLocal, ...(deps.openPreview ? {openPreview: deps.openPreview} : {}),
        ...(deps.previewAlerts ? {previewAlerts: deps.previewAlerts} : {}),
        ...(deps.claimLiveActivity ? {claimLiveActivity: deps.claimLiveActivity} : {}), log: deps.log}, network.address, network.port);
      listener = opened;
      if (!network.advertise) return;
      // The advertisement only helps a phone find this Mac on its network; pairing and the listener work without it.
      const failed = (error: unknown) => deps.log('[RemoteControl] Bonjour advertisement failed', {error: error instanceof Error ? error.message : String(error)});
      try {
        // The daemon's own mDNS registration where its native host has one (no process to spawn); the system's dns-sd
        // through the launcher otherwise, or if the native call fails.
        const viaDnsSd = () => {
          const advertised = bonjour = deps.launcher('/usr/bin/dns-sd', ['-R', deps.name, '_aux-link._tcp', 'local', String(opened.port), `id=${host.id}`, 'v=2'],
            {cwd: '/', env: {PATH: '/usr/bin:/bin'}, onStdout() {}, onStderr() {}});
          void advertised.done.catch(failed).finally(() => { if (bonjour === advertised) bonjour = undefined; });
        };
        const binding = nativeBinding();
        const advertise = binding && Object.hasOwn(binding, 'advertiseBonjour')
          ? nativeFunction<(name: string, type: string, port: number, hostId: string, onError: (code: number) => void) => {stop(): void}>(binding, 'advertiseBonjour')
          : undefined;
        let handle: {stop(): void} | undefined;
        if (advertise) {
          try {
            handle = advertise(deps.name, '_aux-link._tcp', opened.port, host.id, code => failed(new Error(`mDNSResponder reported error ${code}`)));
          } catch (error) {
            failed(error);
          }
        }
        if (handle) {
          const registered = handle;
          bonjour = {kill() { registered.stop(); }, done: Promise.resolve({code: 0, signal: null})} as unknown as Launched;
        } else viaDnsSd();
      } catch (error) { failed(error); }
    })().finally(() => { starting = undefined; });
    return starting;
  }

  async function stop() {
    if (starting) await starting;
    invitation && (invitation.used = true);
    invitation = undefined;
    devices.clear();
    if (pending) { clearTimeout(pending.timer); pending.resolve(false); pending = undefined; }
    for (const peer of [...relayPeers]) peer.close();
    parked.clear();
    bonjour?.kill('SIGTERM');
    bonjour = undefined;
    const closing = listener;
    listener = undefined;
    await closing?.close();
  }

  function closeInvitation(accountId: number) {
    if (invitation?.accountId === accountId) { invitation.used = true; invitation = undefined; }
    if (pending?.accountId === accountId) {
      const cancelled = pending;
      pending = undefined;
      clearTimeout(cancelled.timer);
      cancelled.resolve(false);
    }
  }

  return {
    start,
    stop,
    get listening() { return !!listener; },
    addresses: () => listener ? network.addresses() : [],
    /** The pairing dialog's invitation, closing the one before. */
    async invite(accountId: number, relayHostId?: string, email?: string, tailscaleUrl?: string) {
      const fresh = {...made(accountId, relayHostId), hellos: 0};
      await start();
      if (invitation) invitation.used = true;
      invitation = fresh;
      return link(fresh, relayHostId, email, tailscaleUrl);
    },
    /** An invitation for the one device the person allowed here, by a sign-in request sealed under the code it showed
     * (pairing-sign-in.ts): only its pairing hello is taken, and it is admitted without a second prompt. It stands apart from
     * the dialog's invitation; `close` ends it alone. */
    async inviteDevice(accountId: number, relayHostId: string, device: {deviceId: string; publicKey: Buffer}) {
      const scope = deps.pairingScope(accountId);
      if (!scope) throw new Error('Sign in to Aux on this Mac before pairing');
      const base = made(accountId, relayHostId);
      await start();
      for (const [id, each] of devices) if (each.expiresAt <= Date.now()) devices.delete(id);
      const own = {...base, hellos: 0, allowed: {...device, scope}};
      devices.set(device.deviceId, own);
      return {...link(own, relayHostId), close: () => { if (devices.get(device.deviceId) === own) devices.delete(device.deviceId); }};
    },
    closeInvitation,
    cancelAccount(accountId: number) {
      listener?.revokeAccount(accountId);
      for (const [id, each] of devices) if (each.accountId === accountId) devices.delete(id);
      for (const peer of [...relayPeers]) if (peer.accountId === accountId) peer.close();
      parked.dropAccount(accountId);
      closeInvitation(accountId);
    },
    /** What the pairing dialog asks about now, without waiting on the service: a phone asking to sign in with the open
     * invitation first, then a device that proved it; or that the invitation was refused. */
    pairing(accountId: number): PairingRequest | undefined {
      if (invitation?.accountId === accountId && invitation.conflict) return {route: 'account', conflict: true};
      const signIn = signIns(accountId)[0];
      if (signIn) return {requestId: signIn.requestId, deviceId: signIn.deviceId, name: signIn.name, route: 'account', signIn: true};
      return pending?.accountId === accountId ? {deviceId: pending.deviceId, name: pending.name, route: pending.route, ...pending.kind === 'local' ? {local: true as const} : {}} : undefined;
    },
    /** Whether the dialog offers this sealed request now: it opens under the account's open invitation. Lists of sign-in
     * requests leave those out; any other request is confirmed there with its code. */
    offering(accountId: number, sealed: string) {
      const window = open(accountId);
      return !!window && !!openPairingSignIn(window.secret, window.hostId, sealed);
    },
    /** Decides the sign-in request the dialog showed (`requestId`, that phone's) with its proof. Allowed, only that phone's
     * pairing hello is taken with this invitation, and it is admitted without a second prompt. False when it doesn't wait. */
    async respondSignIn(accountId: number, requestId: string, deviceId: string, allow: boolean) {
      const window = open(accountId), cache = window?.signIns, scope = deps.pairingScope(accountId);
      const found = cache?.found.find(each => each.requestId === requestId && each.deviceId === deviceId && !cache.answered.has(each.requestId));
      if (!window || !cache || !found || !scope || !deps.signIns) return false;
      cache.answered.add(found.requestId);
      // Remembered before the service hears it: the phone pairs as soon as its poll returns the session.
      if (allow) window.allowed = {deviceId, publicKey: found.publicKey, scope};
      try {
        await deps.signIns.decide(accountId, found.requestId, found.k.toString('base64url'), allow);
      } catch (error) {
        cache.answered.delete(found.requestId);
        if (allow) window.allowed = undefined;
        throw error;
      }
      return true;
    },
    respond(accountId: number, deviceId: string, allow: boolean) {
      if (!pending || pending.accountId !== accountId || pending.deviceId !== deviceId) return false;
      const answering = pending;
      pending = undefined;
      clearTimeout(answering.timer);
      if (scopeFor(accountId, answering.kind) !== answering.scope || !deps.allowedAccount(accountId)) {
        answering.resolve(false);
        return false;
      }
      try {
        if (allow) deps.custody.approve(accountId, answering.scope, deviceId, answering.name, answering.publicKey);
      }
      catch (error) { answering.resolve(false); throw error; }
      answering.resolve(allow);
      return true;
    },
    /** The devices paired under the account and with this Mac alone (`local`), as the scopes are now. */
    devices(accountId: number) {
      const scope = deps.pairingScope(accountId), local = deps.localScope?.(accountId);
      return [...scope ? deps.custody.list(accountId, scope) : [], ...local && local !== scope ? deps.custody.list(accountId, local).map(device => ({...device, local: true as const})) : []];
    },
    revoke(accountId: number, deviceId: string) {
      const scopes = [deps.pairingScope(accountId), deps.localScope?.(accountId)].filter((scope): scope is string => !!scope);
      // Every scope's record goes: `||` would stop at the first.
      const changed = scopes.map(scope => deps.custody.revoke(accountId, scope, deviceId)).includes(true);
      parked.dropDevice(accountId, deviceId);
      if (changed) {
        listener?.revoke(deviceId);
        for (const peer of [...relayPeers]) if (peer.accountId === accountId && peer.deviceId === deviceId) peer.close();
      }
      return changed;
    },
    /** A sealed channel through the relay: account pairings only. A hello for this Mac alone is refused here as `local only`,
     * as the relay itself refuses it. */
    openRelayPeer(accountId: number, send: (text: string) => void, close: (reason?: string) => void) {
      if (!deps.allowedAccount(accountId) || !inForce(accountId, 'account')) throw new Error('The paired route is off for this account');
      const tracked: {accountId: number; deviceId?: string; close(reason?: string): void} = {accountId, close: () => {}};
      const waitFor = (ms: number) => { const timer = setTimeout(() => tracked.close(), ms); timer.unref?.(); return timer; };
      let handshake = waitFor(RELAY_HANDSHAKE_MS), ended = false;
      // The relay hears one close for the channel: the first, with its reason when it has one.
      const finish = (reason?: string) => {
        if (ended) return;
        ended = true;
        clearTimeout(handshake);
        relayPeers.delete(tracked);
        close(reason);
      };
      const peer = createDirectPeer({host: deps.custody.identity(), acceptsLocal: false,
        ...sealed,
        approved: async (claimed, deviceId, _kind, fresh) => claimed === accountId ? approved(accountId, deviceId, 'account', fresh) : undefined,
        // Asked once for each pairing hello: this link's account only, and a bounded number of hellos for one invitation. A
        // hello from another device than the one allowed to sign in is refused before it counts.
        invitation: (deviceId, publicKey) => {
          const found = invitationFor(deviceId, publicKey);
          return found?.accountId === accountId && ++found.hellos <= RELAY_PAIRING_HELLOS ? found : undefined;
        },
        approvePairing: async (claimed, deviceId, name, publicKey, gone) => claimed === accountId ? approvePairing('relay', accountId, deviceId, name, publicKey, gone) : undefined,
        call: deps.call, openLocal: deps.openLocal, ...(deps.openPreview ? {openPreview: deps.openPreview} : {}), log: deps.log,
        ...(deps.previewAlerts ? {previewAlerts: deps.previewAlerts} : {}),
        ...(deps.claimLiveActivity ? {claimLiveActivity: deps.claimLiveActivity} : {}),
      }, {send: frame => send(frame.toString('utf8')), close: () => finish(), identified: (deviceId, claimed, mode) => {
        if (claimed !== accountId) throw new Error('Relay account mismatch');
        tracked.deviceId = deviceId;
        if (mode === 'pair') { clearTimeout(handshake); handshake = waitFor(RELAY_PAIRING_MS); }
      }});
      tracked.close = reason => { finish(reason); peer.close(); };
      relayPeers.add(tracked);
      let queue = Promise.resolve();
      return {receive(text: string, refused = false, retryAfterMs?: number) {
        queue = queue.then(async () => {
          await peer.receive(Buffer.from(text, 'utf8'), refused, retryAfterMs);
          if (peer.ready) clearTimeout(handshake);
        }).catch(error => {
          deps.log('[RemoteControl] sealed relay peer refused', {error: error instanceof Error ? error.message : String(error)});
          tracked.close(error instanceof PhoneNotPaired ? NOT_PAIRED : error instanceof LocalOnly ? LOCAL_ONLY : error instanceof HybridRequired ? UPDATE_REQUIRED : undefined);
        });
      }, close: tracked.close};
    },
    /** A sealed channel over Tailscale Serve HTTPS (loopback WS bridge): runs the exact same PQ v2/v3
     * handshake and device approval checks as the direct listener, accepting both account and local pairings. */
    openTailscalePeer(send: (text: string) => void, close: (reason?: string) => void) {
      const tracked: {accountId: number; deviceId?: string; close(reason?: string): void} = {accountId: -1, close: () => {}};
      const waitFor = (ms: number) => { const timer = setTimeout(() => tracked.close(), ms); timer.unref?.(); return timer; };
      let handshake = waitFor(RELAY_HANDSHAKE_MS), ended = false;
      const finish = (reason?: string) => {
        if (ended) return;
        ended = true;
        clearTimeout(handshake);
        relayPeers.delete(tracked);
        close(reason);
      };
      const peer = createDirectPeer({
        host: deps.custody.identity(),
        acceptsLocal: true,
        ...sealed,
        approved: async (claimed, deviceId, kind, fresh) => approved(claimed, deviceId, kind, fresh),
        invitation: invitationFor,
        approvePairing: (claimed, deviceId, name, publicKey, gone, kind) => approvePairing('network', claimed, deviceId, name, publicKey, gone, kind),
        call: deps.call,
        openLocal: deps.openLocal,
        ...(deps.openPreview ? {openPreview: deps.openPreview} : {}),
        log: deps.log,
        ...(deps.previewAlerts ? {previewAlerts: deps.previewAlerts} : {}),
        ...(deps.claimLiveActivity ? {claimLiveActivity: deps.claimLiveActivity} : {}),
      }, {
        send: frame => send(frame.toString('utf8')),
        close: () => finish(),
        identified: (deviceId, claimed, mode) => {
          tracked.accountId = claimed;
          tracked.deviceId = deviceId;
          if (mode === 'pair') { clearTimeout(handshake); handshake = waitFor(RELAY_PAIRING_MS); }
        },
      });
      tracked.close = reason => { finish(reason); peer.close(); };
      relayPeers.add(tracked);
      let queue = Promise.resolve();
      return {
        receive(text: string) {
          queue = queue.then(async () => {
            await peer.receive(Buffer.from(text, 'utf8'));
            if (peer.ready) clearTimeout(handshake);
          }).catch(error => {
            deps.log('[RemoteControl] sealed Tailscale peer refused', {error: error instanceof Error ? error.message : String(error)});
            tracked.close(error instanceof PhoneNotPaired ? NOT_PAIRED : error instanceof LocalOnly ? LOCAL_ONLY : error instanceof HybridRequired ? UPDATE_REQUIRED : undefined);
          });
        },
        close: tracked.close,
      };
    },
  };
}
