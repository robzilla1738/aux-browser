import {timingSafeEqual} from 'node:crypto';
import {deviceLabel} from '../auth/device-name.ts';
import {createRemoteHandler, type LocalSocket} from './handler.ts';
import {envelopeSchema, type Envelope} from './protocol.ts';
import {PREVIEW_ALERTS_PROCEDURE} from './preview-alerts.ts';
import {CLAIM_LIVE_ACTIVITY, type LiveActivityPair} from './live-activity.ts';
import {confirmation, hostHandshake, kemPublicKey, SEALED_VERSION, sealedEncodedBytes, SealedSession, validatePublicKey, verifyConfirmation, type Header, type PrivateIdentity} from './sealed-session.ts';
import {remotePqHostAdmission, REMOTE_PQ_CONTROL_PATH, RemotePqKeyLost} from './pq-admission.ts';
import {remotePqScope} from './pq-binding.ts';
import type {remotePqMacCustody} from './pq-custody.ts';
import {startRemotePqV3Host} from './pq-v3-host.ts';
import {readReattachHello, reattachNonce, reattachProof, verifyReattachProof, type ParkedSessions} from './reattach.ts';

export const MAX_DIRECT_FRAME = 8 * 1024 * 1024;
/** Raw UTF-8 chunk size when segmenting an oversized RPC response for a peer that opted in (`seg: true`): 512 KiB
 * base64-encoded and sealed stays under ~932 KiB per wire frame so concurrent streams interleave without HoL blocking
 * and the direct socket's 16 MiB outbound queue is never exceeded. */
export const RPC_SEGMENT_RAW_BYTES = 512 * 1024;
/** Maximum serialized UTF-8 byte length of a segmented RPC response (covers 32 MiB MCP App HTML + 16 MiB input + 16 MiB result). */
export const MAX_SEGMENTED_RPC_BYTES = 72 * 1024 * 1024;
export const MAX_SEGMENTED_RPC_CHUNKS = Math.ceil(MAX_SEGMENTED_RPC_BYTES / RPC_SEGMENT_RAW_BYTES);
/** What a phone is told when this Mac holds no pairing for it (never paired, or removed here): it is to pair again, not
 * to keep trying. The direct route sends it as a reject frame, the relay as the sealed channel's close reason. */
export const NOT_PAIRED = 'not paired';
/** What a device is told when its hello has no ML-KEM key and this Mac requires one (sealed-session.ts REQUIRE_HYBRID):
 * the direct route sends it as a reject frame (phone 1.0.x reads any reject but `not paired` as a failed handshake, the CLI
 * before this one as a wrong answer; this CLI says to update Node); the relay passes only `not paired` on and hangs up. */
export const UPDATE_REQUIRED = 'update required';
export class PhoneNotPaired extends Error {
  constructor() { super('Phone is not approved'); }
}
export class LocalOnly extends Error {
  constructor() { super('A pairing with this Mac alone is on its private network only'); }
}
/** A reattach hello this Mac can't take: no such session here (expired, replaced, or another daemon's), a proof or counter
 * that doesn't hold, or an approval or binding that changed since. The phone makes a full version 3 handshake instead. */
export class ReattachRefused extends Error {
  constructor() { super('This Mac has no session to reattach'); }
}
export const MAX_DIRECT_HANDSHAKE_FRAME = 4096;
export const MAX_DIRECT_PQ_HANDSHAKE_FRAME = 8192;
/** What a call or stream the relay refused under its limits is answered with (host-link.ts, `sealed-refuse-v1`). */
export const RELAY_LIMITED = 'RATE_LIMITED';
export type ApprovedPhone = {accountId: number; scope?: string; generation: number; publicKey: Buffer; /** The name it was approved under. */ name?: string;
  /** This approval may have a post-quantum binding (custody.ts `pq`); without it, it has none. */ pq?: boolean};
export type PairingWindow = {accountId: number; secret: Buffer; expiresAt: number; used: boolean; failures: number};
/** What a hello says it pairs or resumes under: the Mac's Aux account (no `scope`, as always), or this Mac alone
 * (`scope: "local"`), which needs no account and goes only over the private network. */
export type PairingKind = 'account' | 'local';
/** A local hello reached a route that is not this Mac's private network (the relay closes it as `local only` too). */
export const LOCAL_ONLY = 'local only';
export type DirectPeerDeps = {
  host: PrivateIdentity;
  /** Refuse a hello without an ML-KEM key; unset, REQUIRE_HYBRID decides (set only by tests). */
  requireHybrid?: boolean;
  /** Whether this route takes a local hello: the private-network listener does, the relay never. */
  acceptsLocal?: boolean;
  /** `fresh`: read as stored now, not as this process last read it (another daemon of this home may have changed it). */
  approved(accountId: number, deviceId: string, kind?: PairingKind, fresh?: boolean): Promise<ApprovedPhone | undefined>;
  /** Post-quantum Remote Control: the version 3 resume, and the signed migration of a v2 pairing (existing or new) over its
   * hybrid session. Without it (tests), the peer speaks version 2 only. `relayHostId` is the relay enrollment an account's
   * pairings migrate under, none while its relay doesn't carry version 3 (they wait, on version 2). */
  postQuantum?: {custody: ReturnType<typeof remotePqMacCustody>; relayHostId(accountId: number): string | undefined;
    /** Marks an approval as one that may have a binding (custody.ts `markPq`), before its first binding record. */
    mark(accountId: number, scope: string, deviceId: string, generation: number): void};
  /** Each device's latest version 3 session, shared by every route of this daemon (reattach.ts). Without it, a reattach
   * hello is refused and sessions end with their transport, as before. */
  parked?: ParkedSessions;
  /** The open invitation for this pairing hello's device, or none. */
  invitation?(deviceId: string, publicKey: Buffer): PairingWindow | undefined;
  /** The person's answer to this pairing; `gone` aborts when the device's connection ends first, and the question goes too. */
  approvePairing?(accountId: number, deviceId: string, name: string, publicKey: Buffer, gone: AbortSignal, kind?: PairingKind): Promise<ApprovedPhone | undefined>;
  call(accountId: number, path: string, input: unknown): Promise<unknown>;
  previewAlerts?(pair: LiveActivityPair, input: unknown): Promise<unknown>;
  claimLiveActivity?(pair: LiveActivityPair, input: unknown): Promise<unknown>;
  openLocal(accountId: number, path: string): LocalSocket;
  openPreview?(accountId: number, chatId: string, previewId: string): LocalSocket;
  log?(message: string, fields?: Record<string, unknown>): void;
};
export type DirectPeerTransport = {send(frame: Buffer): unknown; close(): void; identified?(deviceId: string, accountId: number, mode: 'resume' | 'pair'): void};

type Wire = Header & {frame: string};
const pqScopeSupported = (scope: string | undefined, hostKey: Buffer, relayHostId: string | undefined) => {
  try { remotePqScope(scope, hostKey, relayHostId); return true; }
  catch { return false; }
};
const wireOf = (frame: Buffer): Wire => {
  const value = JSON.parse(frame.toString('utf8')) as Record<string, unknown>;
  if ((value.ch !== 'rpc' && value.ch !== 'ws') || typeof value.id !== 'string' || typeof value.dir !== 'string'
      || typeof value.path !== 'string' || typeof value.frame !== 'string') throw new Error('Malformed direct-route frame');
  return value as Wire;
};

/** One authenticated phone peer. TCP and the cloud relay transport these exact JSON frame bytes. */
export function createDirectPeer(deps: DirectPeerDeps, transport: DirectPeerTransport) {
  let phase: 'hello' | 'auth' | 'ready' = 'hello';
  let deviceId: string, accountId: number, approved: ApprovedPhone, session: SealedSession, kind: PairingKind = 'account';
  let invitation: PairingWindow | undefined, phoneName: string, phonePublic: Buffer;
  let keys: ReturnType<typeof hostHandshake>['keys'];
  let clientHello: Buffer, hostHello: Buffer, upgrade: {relayHostId: string | undefined} | undefined;
  let pqAdmission: ReturnType<typeof remotePqHostAdmission> | undefined;
  let pqV3: ReturnType<typeof startRemotePqV3Host> | undefined;
  /** The session is version 3, by a full handshake or a reattach: no version 2 gate applies to it. */
  let v3 = false;
  /** This peer, as the owner of a parked session (reattach.ts). */
  const owner = {};
  let handler: ReturnType<typeof createRemoteHandler> | undefined;
  /** This session's approval has a post-quantum binding. Bindings are add-only and the approval is fixed for the session,
   * so once true it stays true. */
  let bound = false;
  let closed = false;
  const ended = new AbortController();
  const paths = new Map<string, {ch: 'rpc' | 'ws'; path: string; seg?: boolean}>();
  /** Every sealed frame leaves strictly in order: one seal + transport write at a time so nonces remain monotonic,
   * outbound buffering stays bounded, and small RPC/WS frames interleave between 512 KiB segments without HoL blocking. */
  type SendEntry = {work: () => Promise<void>; resolve: () => void; reject: (error: unknown) => void};
  type SegmentStream = {step: () => Promise<boolean>; resolve: () => void; reject: (error: unknown) => void};
  const priorityQueue: SendEntry[] = [];
  const segmentStreams: SegmentStream[] = [];
  let pumping = false;
  const drainAborted = () => {
    while (priorityQueue.length) priorityQueue.shift()!.resolve();
    while (segmentStreams.length) segmentStreams.shift()!.resolve();
  };
  const tearDown = () => {
    if (closed) return;
    closed = true;
    ended.abort();
    handler?.close();
    paths.clear();
    drainAborted();
    transport.close();
    // A version 3 session this peer carried waits for a reattach; one a reattach took elsewhere already isn't this peer's.
    deps.parked?.detached(owner);
  };
  const pump = () => {
    if (pumping) return;
    pumping = true;
    void (async () => {
      try {
        while (!closed && session && (priorityQueue.length > 0 || segmentStreams.length > 0)) {
          if (priorityQueue.length > 0) {
            const entry = priorityQueue.shift()!;
            try {
              await entry.work();
              entry.resolve();
            } catch (error) {
              entry.reject(error);
            }
          } else {
            const stream = segmentStreams.shift()!;
            try {
              if (await stream.step()) {
                if (closed || !session) stream.resolve();
                else segmentStreams.push(stream);
              } else {
                stream.resolve();
              }
            } catch (error) {
              stream.reject(error);
            }
          }
        }
      } finally {
        pumping = false;
        if (closed) drainAborted();
        else if (session && (priorityQueue.length > 0 || segmentStreams.length > 0)) pump();
      }
    })();
  };
  const sealAndWrite = (header: Header, inner: unknown, maxEncodedBytes: number) => new Promise<void>((resolve, reject) => {
    if (closed || !session) return resolve();
    priorityQueue.push({
      work: async () => {
        if (closed || !session) return;
        const frame = session.seal(header, inner, maxEncodedBytes);
        try {
          await transport.send(Buffer.from(JSON.stringify({...header, frame})));
        } catch (error) {
          tearDown();
          throw error;
        }
      },
      resolve,
      reject,
    });
    pump();
  });
  const send = (envelope: Envelope) => {
    if (closed || !session || (envelope.ch !== 'rpc' && envelope.ch !== 'ws')) return;
    const entry = paths.get(envelope.id);
    const path = envelope.path ?? entry?.path;
    if (!path) throw new Error('Direct-route response lost its path');
    const header: Header = {ch: envelope.ch, id: envelope.id, dir: envelope.dir, path};
    const maxEncodedBytes = MAX_DIRECT_FRAME - Buffer.byteLength(JSON.stringify({...header, frame: ''}));
    const inner = {...envelope, path};
    const raw = Buffer.from(JSON.stringify(inner), 'utf8');
    if (sealedEncodedBytes(raw.length) <= maxEncodedBytes) {
      if (envelope.ch === 'rpc' && envelope.dir === 'res' || envelope.ch === 'ws' && envelope.dir === 'close') paths.delete(envelope.id);
      return sealAndWrite(header, inner, maxEncodedBytes);
    }
    if (envelope.ch !== 'rpc' || envelope.dir !== 'res' || entry?.seg !== true || raw.length > MAX_SEGMENTED_RPC_BYTES) {
      throw Object.assign(new Error('The Mac response is too large.'), {code: 'PAYLOAD_TOO_LARGE'});
    }
    paths.delete(envelope.id);
    const total = Math.ceil(raw.length / RPC_SEGMENT_RAW_BYTES);
    let nextIndex = 0;
    return new Promise<void>((resolve, reject) => {
      segmentStreams.push({
        step: async () => {
          if (closed || !session) return false;
          const i = nextIndex++;
          const start = i * RPC_SEGMENT_RAW_BYTES;
          const end = Math.min(start + RPC_SEGMENT_RAW_BYTES, raw.length);
          const chunkInner = {ch: 'rpc' as const, id: envelope.id, dir: 'res' as const, path, seg: {i, n: total, data: raw.subarray(start, end).toString('base64')}};
          const frame = session.seal(header, chunkInner, maxEncodedBytes);
          try {
            await transport.send(Buffer.from(JSON.stringify({...header, frame})));
          } catch (error) {
            tearDown();
            throw error;
          }
          return nextIndex < total;
        },
        resolve,
        reject,
      });
      pump();
    });
  };
  /** The approval's binding, read only when its device record says it may have one: a pairing that never migrated never
   * depends on the binding items, and one that did fails closed on them. */
  const bindingOf = (record: ApprovedPhone) => record.pq && record.scope
    ? deps.postQuantum?.custody.binding(record.accountId, record.scope, deviceId, record.generation) : undefined;
  /** Whether ordinary calls and streams may run on this version 2 session, by `record` (its approval as just read): not once
   * the approval has a binding, pending or committed, whichever session, route or daemon made it. Signed migration control
   * and version 3 are then the only ways in. */
  const legacyAllowed = (record: ApprovedPhone) => {
    if (!bound) bound = bindingOf(record) !== undefined;
    return !bound;
  };
  const readySession = (name: string | undefined, welcome: Buffer) => {
    handler = createRemoteHandler({accountId: approved.accountId, deviceName: name, call: (path, input) => {
      if (path === PREVIEW_ALERTS_PROCEDURE && deps.previewAlerts && approved.scope)
        return deps.previewAlerts({accountId: approved.accountId, deviceId, generation: approved.generation, scope: approved.scope}, input);
      if (path === CLAIM_LIVE_ACTIVITY && deps.claimLiveActivity && approved.scope)
        return deps.claimLiveActivity({accountId: approved.accountId, deviceId, generation: approved.generation, scope: approved.scope}, input);
      return deps.call(approved.accountId, path, input);
    },
      openLocal: path => deps.openLocal(approved.accountId, path), deliver: send,
      ...(deps.openPreview ? {openPreview: (chatId, previewId) => deps.openPreview!(approved.accountId, chatId, previewId)} : {}),
      ...(deps.log ? {log: deps.log} : {})});
    phase = 'ready';
    return transport.send(welcome);
  };
  return {
    get ready() { return phase === 'ready'; },
    /** `refused`: the relay marked this frame over its limits; a call or stream it starts is answered as refused, with
     * `retryAfterMs` when the relay said when its count resets. */
    async receive(frame: Buffer, refused = false, retryAfterMs?: number) {
      if (closed) throw new Error('Direct-route peer is closed');
      if (!frame.length || frame.length > MAX_DIRECT_FRAME) throw new Error('Direct-route frame exceeds limit');
      if (phase === 'hello') {
        if (frame.length > (deps.postQuantum ? MAX_DIRECT_PQ_HANDSHAKE_FRAME : MAX_DIRECT_HANDSHAKE_FRAME))
          throw new Error('Direct-route hello is too large');
        const hello = JSON.parse(frame.toString('utf8')) as Record<string, unknown>;
        if (hello.type === 'hello' && hello.v === 3 && hello.mode === 'reattach') {
          if (!deps.postQuantum || !deps.parked) throw new ReattachRefused();
          const claim = readReattachHello(frame);
          accountId = claim.accountId;
          deviceId = claim.deviceId;
          const found = deps.parked.find(accountId, deviceId, claim.sid);
          if (!found) throw new ReattachRefused();
          if (found.kind === 'local' && !deps.acceptsLocal) throw new LocalOnly();
          // Only the holder of the session's reattach key changes anything: a hello without its proof (the sid travels in
          // the clear) never drops the session or reads its approval.
          if (!verifyReattachProof(found.key, found.route, claim)) throw new ReattachRefused();
          kind = found.kind;
          const record = await deps.approved(accountId, deviceId, kind, true);
          const binding = record?.scope ? deps.postQuantum.custody.binding(accountId, record.scope, deviceId, record.generation) : undefined;
          // Read again past the wait: another hello may have taken or replaced it meanwhile, or this transport closed (a
          // session it attached would then have no transport and no expiry), and the session stays parked for the next.
          const entry = deps.parked.find(accountId, deviceId, claim.sid);
          if (closed || entry !== found) throw new ReattachRefused();
          if (!record) { deps.parked.drop(entry); throw new PhoneNotPaired(); }
          // The approval and committed binding the session was made under, still exactly in force.
          if (record.accountId !== entry.accountId || record.scope !== entry.scope || record.generation !== entry.generation ||
              !timingSafeEqual(record.publicKey, entry.publicKey) || binding?.phase !== 'committed' || JSON.stringify(binding) !== entry.binding) {
            deps.parked.drop(entry);
            throw new ReattachRefused();
          }
          // What the phone sealed may only be at or past what this Mac opened (a replayed hello names a counter already
          // spent), and what it opened never past what this Mac sealed. The hello spends its counter, the welcome its own.
          const hostSent = entry.session.sent, hostReceived = entry.session.received;
          if (BigInt(claim.sent) < hostReceived || BigInt(claim.received) > hostSent || claim.sent >= Number.MAX_SAFE_INTEGER ||
              hostSent >= BigInt(Number.MAX_SAFE_INTEGER)) throw new ReattachRefused();
          transport.identified?.(deviceId, accountId, 'resume');
          // The transport carrying it now closes first, so it seals nothing past this point.
          deps.parked.attach(entry, owner, tearDown);
          entry.session.resume(hostSent + 1n, BigInt(claim.sent) + 1n);
          const answer = {nonce: reattachNonce(), sent: Number(hostSent), received: claim.sent + 1};
          const welcome = Buffer.from(JSON.stringify({type: 'welcome', v: 3, mode: 'reattach', hostId: entry.route.hostId,
            nonce: answer.nonce, sent: answer.sent, received: answer.received,
            proof: reattachProof(entry.key, 'host', entry.route, claim, answer).toString('base64url')}));
          session = entry.session;
          approved = record;
          v3 = true;
          await readySession(record.name, welcome);
          return;
        }
        if (hello.type === 'hello' && hello.v === 3 && deps.postQuantum) {
          if (hello.mode !== 'resume' || !Number.isSafeInteger(hello.accountId) || typeof hello.deviceId !== 'string' ||
              (hello.scope !== undefined && hello.scope !== 'local')) throw new Error('Invalid version 3 resume hello');
          kind = hello.scope === 'local' ? 'local' : 'account';
          if (kind === 'local' && !deps.acceptsLocal) throw new LocalOnly();
          accountId = hello.accountId as number;
          deviceId = hello.deviceId;
          const record = await deps.approved(accountId, deviceId, kind, true);
          if (!record || !record.scope || record.accountId !== accountId ||
              !Number.isSafeInteger(record.generation) || record.generation < 1) throw new PhoneNotPaired();
          // Read whatever the device record says: only a migrated device sends this hello. One that migrated an older
          // approval of this pairing (removed and paired again since) pairs again.
          const binding = deps.postQuantum.custody.binding(accountId, record.scope, deviceId, record.generation);
          if (!binding || binding.phase !== 'committed') throw new PhoneNotPaired();
          // A device record that lost its mark (rewritten by a build from before) gets it back, so version 2 stays shut.
          if (!record.pq) deps.postQuantum.mark(accountId, record.scope, deviceId, record.generation);
          pqV3 = startRemotePqV3Host(binding, record as ApprovedPhone & {scope: string}, deps.host,
            deps.postQuantum.custody.identity(deps.host.id).privateKey, frame);
          approved = record;
          transport.identified?.(deviceId, accountId, 'resume');
          phase = 'auth';
          await transport.send(pqV3.hostHello);
          return;
        }
        if (frame.length > MAX_DIRECT_HANDSHAKE_FRAME) throw new Error('Direct-route hello is too large');
        if (hello.type !== 'hello' || hello.v !== SEALED_VERSION || (hello.mode !== 'resume' && hello.mode !== 'pair')
            || !Number.isSafeInteger(hello.accountId) || typeof hello.deviceId !== 'string' || typeof hello.phoneName !== 'string'
            || typeof hello.phonePub !== 'string' || typeof hello.ephPub !== 'string' || typeof hello.nonce !== 'string'
            || (hello.scope !== undefined && hello.scope !== 'local')) throw new Error('Invalid direct-route hello');
        // A hello's ML-KEM key is used whenever present; one that is there but malformed fails the hello.
        const kem = hello.kemPub === undefined ? undefined : kemPublicKey(hello.kemPub);
        if (hello.scope === 'local' && !deps.acceptsLocal) throw new LocalOnly();
        kind = hello.scope === 'local' ? 'local' : 'account';
        accountId = hello.accountId as number;
        // A name with nothing Aux can show (one character longer than a whole label) is still a device: it gets a plain
        // name, never an empty one, which the stored-device schema refuses and the paired-device list then fails on.
        phoneName = deviceLabel(hello.phoneName) || 'Device';
        phonePublic = validatePublicKey(Buffer.from(hello.phonePub, 'base64url'));
        const ephemeral = validatePublicKey(Buffer.from(hello.ephPub, 'base64url'));
        if (Buffer.from(hello.nonce, 'base64url').length !== 16) throw new Error('Invalid direct-route nonce');
        const record = hello.mode === 'resume' ? await deps.approved(accountId, hello.deviceId, kind, deps.postQuantum !== undefined) : undefined;
        if (hello.mode === 'resume' && (!record || !timingSafeEqual(record.publicKey, phonePublic))) throw new PhoneNotPaired();
        if (hello.mode === 'pair') {
          invitation = deps.invitation?.(hello.deviceId, phonePublic);
          if (!invitation || invitation.used || invitation.failures >= 5 || invitation.expiresAt < Date.now() || invitation.accountId !== accountId)
            throw new Error('No pairing invitation is open');
        }
        deviceId = hello.deviceId;
        transport.identified?.(deviceId, accountId, hello.mode);
        if (record) approved = record;
        // Resuming or pairing, a hybrid device may bind its post-quantum key in this session, which the hello says. A scope
        // that cannot carry a binding (no relay enrollment carrying version 3, an account without an incarnation) keeps the
        // pairing on version 2, as a Mac from before: the device is told nothing and asks nothing. The relay gates only the
        // start: a migration this approval already began continues under the enrollment its binding names, link up or not.
        const existing = record && bindingOf(record);
        bound = existing !== undefined;
        const relayHostId = kind === 'account' ? existing?.relayHostId ?? deps.postQuantum?.relayHostId(accountId) : undefined;
        if (kem && deps.postQuantum && (kind === 'local' || relayHostId) &&
            (!record || pqScopeSupported(record.scope, deps.host.publicKey, relayHostId))) upgrade = {relayHostId};
        // `frame` is the hello exactly as received, so the transcript is what the device sent, KEM key included.
        const started = hostHandshake(deps.host, {id: deviceId, publicKey: phonePublic}, frame, ephemeral,
          {secret: invitation?.secret, kem, requireHybrid: deps.requireHybrid, pqUpgrade: upgrade !== undefined});
        clientHello = frame;
        hostHello = started.hostHello;
        keys = started.keys;
        phase = 'auth';
        await transport.send(started.hostHello);
        return;
      }
      if (phase === 'auth') {
        if (pqV3) {
          if (frame.length > MAX_DIRECT_PQ_HANDSHAKE_FRAME) throw new Error('Version 3 proof is too large');
          const record = await deps.approved(accountId, deviceId, kind);
          if (!record || record.generation !== approved.generation || record.accountId !== approved.accountId ||
              record.scope !== approved.scope || !timingSafeEqual(record.publicKey, approved.publicKey))
            throw new Error('Phone approval changed');
          const accepted = pqV3.acceptAuth(frame);
          session = accepted.session;
          v3 = true;
          const binding = record.scope ? deps.postQuantum?.custody.binding(accountId, record.scope, deviceId, record.generation) : undefined;
          if (deps.parked && record.scope && binding?.phase === 'committed' && !closed) {
            deps.parked.park({accountId, deviceId, kind, scope: record.scope, generation: record.generation, publicKey: record.publicKey,
              binding: JSON.stringify(binding), sid: accepted.reattach.sid, key: accepted.reattach.key, session, route: session.route,
              owner, detach: tearDown});
          } else accepted.reattach.key.fill(0);
          await readySession(record.name, accepted.welcome);
          return;
        }
        if (frame.length > MAX_DIRECT_HANDSHAKE_FRAME) throw new Error('Direct-route proof is too large');
        const auth = JSON.parse(frame.toString('utf8')) as Record<string, unknown>;
        if (auth.type !== 'auth' || typeof auth.proof !== 'string' || !verifyConfirmation(keys, 'client', Buffer.from(auth.proof, 'base64url'))) {
          if (invitation && ++invitation.failures >= 5) invitation.used = true;
          throw new Error('Phone proof failed');
        }
        if (invitation) {
          if (invitation.used || invitation.expiresAt < Date.now()) throw new Error('Pairing invitation expired');
          invitation.used = true;
          const paired = await deps.approvePairing?.(accountId, deviceId, phoneName, phonePublic, ended.signal, kind);
          if (!paired) throw new Error('Phone pairing was declined');
          approved = paired;
        }
        const record = await deps.approved(accountId, deviceId, kind);
        if (!record || record.generation !== approved.generation || record.accountId !== approved.accountId || record.scope !== approved.scope
            || !timingSafeEqual(record.publicKey, approved.publicKey)) throw new Error('Phone approval changed');
        // The migration the hello offered, for the approval this session now has (a pairing's, just made).
        if (upgrade && deps.postQuantum && pqScopeSupported(record.scope, deps.host.publicKey, upgrade.relayHostId)) {
          pqAdmission = remotePqHostAdmission({oldHost: deps.host, clientHello, hostHello, keys,
            clientProof: Buffer.from(auth.proof, 'base64url'),
            ...(upgrade.relayHostId ? {relayHostId: upgrade.relayHostId} : {}),
            approved: async (id, device, route) => {
              const current = await deps.approved(id, device, route);
              return current?.scope ? {...current, scope: current.scope} : undefined;
            }, custody: deps.postQuantum.custody,
            mark: ({accountId: id, scope, deviceId: device, generation}) => deps.postQuantum!.mark(id, scope, device, generation)});
        }
        session = new SealedSession({hostId: deps.host.id, deviceId, accountId: approved.accountId}, keys.hostToClient, keys.clientToHost, 'host');
        const welcome = Buffer.from(JSON.stringify({type: 'welcome', v: SEALED_VERSION, hostId: deps.host.id,
          proof: confirmation(keys, 'host').toString('base64url')}));
        // The confirmation key has no use past the welcome; the session keeps only its two frame keys.
        keys.confirm.fill(0);
        await readySession(record.name, welcome);
        return;
      }
      const wire = wireOf(frame);
      // A version 2 session not yet shut reads its approval as stored when a call or stream starts, so a binding another
      // daemon of this home made since is seen (one read; the binding items only when the record says there is one).
      const gated = !v3 && !pqAdmission?.committed && !bound && deps.postQuantum !== undefined;
      const record = await deps.approved(accountId, deviceId, kind, gated && (wire.ch === 'rpc' ? wire.dir === 'req' : wire.dir === 'open'));
      if (!record || record.generation !== approved.generation || record.accountId !== approved.accountId || record.scope !== approved.scope
          || !timingSafeEqual(record.publicKey, approved.publicKey)) throw new Error('Phone was revoked');
      const opened = envelopeSchema.parse(session.open(wire, wire.frame));
      if (opened.ch !== wire.ch || opened.ch !== 'rpc' && opened.ch !== 'ws' || opened.id !== wire.id || opened.dir !== wire.dir
          || opened.path !== wire.path) throw new Error('Direct-route envelope does not match its authenticated header');
      if (opened.ch === 'rpc' && opened.dir !== 'req') throw new Error('Unexpected direct-route RPC response');
      if (pqAdmission && wire.path === REMOTE_PQ_CONTROL_PATH) {
        if (opened.ch !== 'rpc' || opened.dir !== 'req' || !opened.payload || typeof opened.payload !== 'object' ||
            Array.isArray(opened.payload)) throw new Error('Invalid Remote post-quantum control frame');
        if (refused || paths.size) {
          await send({ch: 'rpc', id: opened.id, dir: 'res', path: wire.path, error: refused
            ? {code: RELAY_LIMITED, message: 'Too many requests through the relay. Try again in a minute.',
              ...retryAfterMs ? {retryAfterMs} : {}}
            : {code: 'CONTROL_BUSY', message: 'Finish the open Remote Control call before upgrading this connection.'}});
          return;
        }
        const control = opened.payload as {stage?: unknown};
        let result;
        try {
          result = control.stage === 'offer'
            ? await pqAdmission.offer(control as Parameters<typeof pqAdmission.offer>[0])
            : control.stage === 'ack'
              ? await pqAdmission.ack(control as Parameters<typeof pqAdmission.ack>[0])
              : undefined;
        } catch (error) {
          if (!(error instanceof RemotePqKeyLost)) throw error;
          await send({ch: 'rpc', id: opened.id, dir: 'res', path: wire.path, error: {code: 'PAIRING_REQUIRED', message: error.message}});
          return;
        }
        if (!result) throw new Error('Invalid Remote post-quantum control stage');
        await send({ch: 'rpc', id: opened.id, dir: 'res', path: wire.path, payload: result});
        return;
      }
      // A version 2 session of a pairing with any binding takes no ordinary call, unless it is the one that just committed
      // that binding (pq-admission.ts `committed`).
      if (!v3 && !pqAdmission?.committed && !legacyAllowed(record)) {
        if (opened.ch === 'rpc') await send({ch: 'rpc', id: opened.id, dir: 'res', path: wire.path,
          error: {code: 'UPDATE_REQUIRED', message: 'Update this device to use post-quantum Remote Control.'}});
        else if (opened.dir === 'open') await send({ch: 'ws', id: opened.id, dir: 'close', path: wire.path,
          code: 1008, reason: UPDATE_REQUIRED});
        return;
      }
      if (opened.ch === 'rpc' || opened.dir === 'open') {
        if (paths.has(opened.id)) throw new Error('Direct-route channel is already open');
        paths.set(opened.id, {ch: opened.ch, path: wire.path, ...(opened.ch === 'rpc' && opened.seg === true ? {seg: true} : {})});
      } else {
        const channel = paths.get(opened.id);
        // A peer may have sent a frame before receiving our close. Consume its nonce and discard the frame.
        if (!channel) return;
        if (channel.ch !== opened.ch || channel.path !== wire.path) throw new Error('Direct-route channel changed its route');
        if (opened.dir === 'close') paths.delete(opened.id);
      }
      if (refused && opened.ch === 'rpc') {
        await send({ch: 'rpc', id: opened.id, dir: 'res', path: wire.path, error: {code: RELAY_LIMITED, message: 'Too many requests through the relay. Try again in a minute.', ...retryAfterMs ? {retryAfterMs} : {}}});
        return;
      }
      if (refused && opened.dir === 'open') {
        await send({ch: 'ws', id: opened.id, dir: 'close', path: wire.path, code: 1013, reason: RELAY_LIMITED});
        return;
      }
      handler!.receive(opened);
    },
    close: tearDown,
  };
}
