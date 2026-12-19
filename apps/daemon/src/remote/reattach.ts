import {createHmac, hkdfSync, randomBytes, timingSafeEqual} from 'node:crypto';
import type {SealedSession} from './sealed-session.ts';
import type {PairingKind} from './direct-peer.ts';

/** The feature a Mac lists in remoteControl.status, and a relay in its `/v2` answer (`aux-relay-features`), when it takes
 * a reattach hello. A phone tries one only where both say so. */
export const REATTACH_FEATURE = 'sealed-reattach-v1';
/** How long the Mac keeps a session whose transport ended, in memory only. Ten minutes covers what reattach is for (an app
 * switch, a lock and unlock, Wi-Fi to cellular, a relay socket the network dropped) while the keys of a session nobody
 * resumed are wiped soon after; anything longer pays one full version 3 handshake, as every resume did before. */
export const REATTACH_PARK_MS = 10 * 60_000;

const DOMAIN = Buffer.from('Aux remote reattach v3\0', 'ascii');
const KEY_INFO = 'aux remote v3 reattach';
const SID_BYTES = 16, NONCE_BYTES = 16, PROOF_BYTES = 32;

/** The session ID and reattach key, from the version 3 confirmation key and the handshake's salt (SHA-256 of both hellos),
 * before the confirmation key is wiped. The ID crosses the relay in the clear; the key never leaves either side. */
export function deriveReattach(confirm: Uint8Array, salt: Uint8Array): {sid: string; key: Buffer} {
  if (confirm.length !== 32 || salt.length !== 32) throw new Error('Invalid reattach input');
  const material = Buffer.from(hkdfSync('sha256', confirm, salt, KEY_INFO, SID_BYTES + 32));
  const sid = material.subarray(0, SID_BYTES).toString('base64url'), key = Buffer.from(material.subarray(SID_BYTES));
  material.fill(0);
  return {sid, key};
}

const sized = (bytes: Uint8Array) => {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(bytes.length);
  return Buffer.concat([length, bytes]);
};
const uint64 = (value: number) => {
  if (!Number.isSafeInteger(value) || value < 0) throw new Error('Invalid reattach counter');
  const bytes = Buffer.alloc(8);
  bytes.writeBigUInt64BE(BigInt(value));
  return bytes;
};

export type ReattachRoute = {hostId: string; deviceId: string; accountId: number};
export type ReattachClaim = {sid: string; nonce: string; sent: number; received: number};
export type ReattachAnswer = {nonce: string; sent: number; received: number};

/** What each proof covers: who (Mac, device, account), which session, both nonces and every counter either side states. */
export function reattachTranscript(role: 'client' | 'host', route: ReattachRoute, client: ReattachClaim, host?: ReattachAnswer): Buffer {
  if ((role === 'host') !== (host !== undefined)) throw new Error('Invalid reattach transcript');
  return Buffer.concat([DOMAIN, Buffer.from([role === 'client' ? 1 : 2]), sized(Buffer.from(route.hostId, 'utf8')),
    sized(Buffer.from(route.deviceId, 'utf8')), uint64(route.accountId), sized(Buffer.from(client.sid, 'base64url')),
    sized(Buffer.from(client.nonce, 'base64url')), uint64(client.sent), uint64(client.received),
    ...host ? [sized(Buffer.from(host.nonce, 'base64url')), uint64(host.sent), uint64(host.received)] : []]);
}

export function reattachProof(key: Uint8Array, role: 'client' | 'host', route: ReattachRoute, client: ReattachClaim, host?: ReattachAnswer): Buffer {
  return createHmac('sha256', key).update(reattachTranscript(role, route, client, host)).digest();
}

function canonical(text: unknown, length: number): text is string {
  if (typeof text !== 'string' || !/^[A-Za-z0-9_-]+$/.test(text)) return false;
  const bytes = Buffer.from(text, 'base64url');
  return bytes.length === length && bytes.toString('base64url') === text;
}
const counter = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;

export type ReattachHello = ReattachClaim & {accountId: number; deviceId: string; proof: Buffer};
const HELLO_KEYS = ['type', 'v', 'mode', 'accountId', 'deviceId', 'sid', 'nonce', 'sent', 'received', 'proof'];

/** A reattach hello, exactly: canonical JSON with these fields and no others. Anything else fails it. */
export function readReattachHello(frame: Buffer): ReattachHello {
  const text = frame.toString('utf8');
  if (!Buffer.from(text, 'utf8').equals(frame)) throw new Error('Invalid reattach hello');
  const value = JSON.parse(text) as Record<string, unknown>;
  if (!value || typeof value !== 'object' || Array.isArray(value) || JSON.stringify(value) !== text ||
      Object.keys(value).length !== HELLO_KEYS.length || !HELLO_KEYS.every(key => Object.hasOwn(value, key)) ||
      value.type !== 'hello' || value.v !== 3 || value.mode !== 'reattach' || !Number.isSafeInteger(value.accountId) ||
      typeof value.deviceId !== 'string' || !value.deviceId || !canonical(value.sid, SID_BYTES) ||
      !canonical(value.nonce, NONCE_BYTES) || !counter(value.sent) || !counter(value.received) || !canonical(value.proof, PROOF_BYTES))
    throw new Error('Invalid reattach hello');
  return {accountId: value.accountId as number, deviceId: value.deviceId, sid: value.sid, nonce: value.nonce,
    sent: value.sent, received: value.received, proof: Buffer.from(value.proof, 'base64url')};
}

export function verifyReattachProof(key: Uint8Array, route: ReattachRoute, hello: ReattachHello): boolean {
  const expected = reattachProof(key, 'client', route, hello);
  return hello.proof.length === expected.length && timingSafeEqual(expected, hello.proof);
}

/** One parked session: the device's latest version 3 session, live on a transport (`detach` ends that transport) or
 * waiting for one until `expiresAt`. `binding` is the committed binding it was made under, as JSON. */
export type ParkedSession = {
  accountId: number; deviceId: string; kind: PairingKind; scope: string; generation: number; publicKey: Buffer; binding: string;
  sid: string; key: Buffer; session: SealedSession; route: ReattachRoute;
  owner: object; detach?: (() => void) | undefined; expiresAt?: number | undefined; timer?: NodeJS.Timeout | undefined;
};
export type ParkedSessions = ReturnType<typeof createParkedSessions>;

/** Each device's latest version 3 session, in this daemon's memory alone: one per device, so a Mac restart, a revoke, an
 * account change or sign-out (direct-runtime.ts) ends every one, and the store never writes anywhere. */
export function createParkedSessions({parkMs = REATTACH_PARK_MS}: {parkMs?: number} = {}) {
  const parked = new Map<string, ParkedSession>();
  const keyOf = (accountId: number, deviceId: string) => `${accountId}\0${deviceId}`;
  const drop = (entry: ParkedSession) => {
    if (parked.get(keyOf(entry.accountId, entry.deviceId)) !== entry) return;
    parked.delete(keyOf(entry.accountId, entry.deviceId));
    clearTimeout(entry.timer);
    entry.key.fill(0);
    // A session no transport carries is wiped with it; a live one ends with its transport's own close.
    if (!entry.detach) entry.session.wipe();
  };
  return {
    /** A version 3 session just admitted by a full handshake, owned by the peer `owner`, which `detach` closes. It replaces
     * the device's earlier one, whose reattach key goes; its transport, if any, carries on as before. */
    park(entry: Omit<ParkedSession, 'expiresAt' | 'timer'>) {
      const previous = parked.get(keyOf(entry.accountId, entry.deviceId));
      if (previous) {
        parked.delete(keyOf(previous.accountId, previous.deviceId));
        clearTimeout(previous.timer);
        previous.key.fill(0);
        if (!previous.detach) previous.session.wipe();
      }
      parked.set(keyOf(entry.accountId, entry.deviceId), {...entry});
    },
    /** The parked session `sid` names for this device, if it is still there. */
    find(accountId: number, deviceId: string, sid: string) {
      const entry = parked.get(keyOf(accountId, deviceId));
      if (!entry || entry.sid.length !== sid.length || !timingSafeEqual(Buffer.from(entry.sid), Buffer.from(sid))) return undefined;
      if (entry.expiresAt !== undefined && entry.expiresAt <= Date.now()) { drop(entry); return undefined; }
      return entry;
    },
    /** Hands `entry` to a new peer: the transport carrying it now is closed first, so no frame of it is sealed after. */
    attach(entry: ParkedSession, owner: object, detach: () => void) {
      if (parked.get(keyOf(entry.accountId, entry.deviceId)) !== entry) throw new Error('Reattach session ended');
      const previous = entry.detach;
      clearTimeout(entry.timer);
      Object.assign(entry, {owner, detach, expiresAt: undefined, timer: undefined});
      previous?.();
    },
    /** `owner`'s transport ended: its session waits `parkMs` for a reattach, then goes. A peer that no longer owns it
     * (its session was reattached elsewhere) changes nothing. */
    detached(owner: object) {
      for (const entry of parked.values()) {
        if (entry.owner !== owner) continue;
        entry.detach = undefined;
        entry.expiresAt = Date.now() + parkMs;
        entry.timer = setTimeout(() => drop(entry), parkMs);
        entry.timer.unref?.();
      }
    },
    /** A reattach found the session no longer good (its approval or binding changed): it goes. */
    drop,
    dropDevice(accountId: number, deviceId: string) {
      const entry = parked.get(keyOf(accountId, deviceId));
      if (entry) drop(entry);
    },
    dropAccount(accountId: number) {
      for (const entry of [...parked.values()]) if (entry.accountId === accountId) drop(entry);
    },
    clear() {
      for (const entry of [...parked.values()]) drop(entry);
    },
    get size() { return parked.size; },
  };
}

/** A fresh 16-byte nonce, as the hello's and welcome's. */
export const reattachNonce = () => randomBytes(NONCE_BYTES).toString('base64url');
