import {randomUUID} from 'node:crypto';
import {z} from 'zod';
import {nativeSecureStore, type SecureStore} from '../secure-store.ts';
import {nativeBinding, nativeHostFunction} from '../native.ts';
import {identityFromPrivate, newIdentity, validatePublicKey, type PrivateIdentity} from './sealed-session.ts';

export const REMOTE_IDENTITY_KEY = 'aux.remote.v1.identity';
export const remoteDevicesKey = (accountId: number) => `aux.remote.v1.devices_${accountId}`;
const MAX_DEVICES = 32;

const phoneSchema = z.object({id: z.string().uuid(), name: z.string().min(1).max(64), publicKey: z.string().min(1),
  pairedAt: z.string().datetime(), generation: z.number().int().min(1), scope: z.string().min(1).optional(), revoked: z.boolean().optional(),
  // This approval may have a post-quantum binding (pq-custody.ts): set before its first binding record is added, and never
  // cleared for the generation. Without it there is none, and a resume never reads the binding items.
  pq: z.literal(true).optional()});
export type PairedPhone = z.infer<typeof phoneSchema>;

/** The native Keychain's two new logical item families: one Mac identity and one approved-phone list per account. */
export function remoteCustody(store: SecureStore, beforeDeviceSave?: (accountId: number) => void) {
  const savedPhones = new Map<number, PairedPhone[]>();
  const keys = new WeakMap<PairedPhone, Buffer>();
  // Kept after the first use: every handshake needs it, and nothing in the daemon replaces or removes it.
  let mac: PrivateIdentity | undefined;
  /** The account's approved devices, as last read; `fresh` reads them again, for what another daemon of this home wrote. */
  const devices = (accountId: number, fresh = false): PairedPhone[] => {
    const loaded = fresh ? undefined : savedPhones.get(accountId);
    if (loaded) return loaded;
    const raw = store.read(remoteDevicesKey(accountId));
    const phones = raw ? z.array(phoneSchema).max(MAX_DEVICES).parse(JSON.parse(raw)) : [];
    savedPhones.set(accountId, phones);
    return phones;
  };
  /** Changes the list as stored now, not as this process last read it, so it never undoes another daemon's change. */
  const update = (accountId: number, change: (phones: PairedPhone[]) => PairedPhone[]) => {
    const current = devices(accountId, true), phones = change(current);
    if (phones === current) return;
    beforeDeviceSave?.(accountId);
    store.save(remoteDevicesKey(accountId), JSON.stringify(phones));
    savedPhones.set(accountId, phones);
  };
  return {
    forget(accountId: number) { savedPhones.delete(accountId); },
    identity(): PrivateIdentity {
      if (mac) return mac;
      let raw = store.read(REMOTE_IDENTITY_KEY);
      if (!raw) {
        const generated = newIdentity(randomUUID());
        store.save(REMOTE_IDENTITY_KEY, JSON.stringify({id: generated.id, privateKey: generated.privateKey.toString('base64url')}));
        // Read back what was stored: another daemon starting at the same moment may have saved its own over this one.
        raw = store.read(REMOTE_IDENTITY_KEY);
      }
      const parsed = (raw ? JSON.parse(raw) : {}) as {id?: unknown; privateKey?: unknown};
      if (typeof parsed.id !== 'string' || typeof parsed.privateKey !== 'string') throw new Error('Mac pairing identity is damaged');
      return mac = identityFromPrivate(parsed.id, Buffer.from(parsed.privateKey, 'base64url'));
    },
    list(accountId: number, scope: string): Omit<PairedPhone, 'publicKey' | 'scope'>[] {
      return devices(accountId).filter(phone => phone.scope === scope && !phone.revoked).map(({publicKey: _key, scope: _scope, ...phone}) => phone);
    },
    approved(accountId: number, scope: string, id: string, fresh = false) {
      const phone = devices(accountId, fresh).find(row => row.id === id && row.scope === scope && !row.revoked);
      if (!phone) return undefined;
      let publicKey = keys.get(phone);
      if (!publicKey) {
        publicKey = validatePublicKey(Buffer.from(phone.publicKey, 'base64url'));
        keys.set(phone, publicKey);
      }
      return {accountId, scope, generation: phone.generation, publicKey: Buffer.from(publicKey), name: phone.name, ...phone.pq ? {pq: true} : {}};
    },
    approve(accountId: number, scope: string, id: string, name: string, publicKey: Uint8Array): PairedPhone {
      let phone!: PairedPhone;
      update(accountId, all => {
        const found = all.filter(row => row.scope === scope), previous = found.find(row => row.id === id);
        if (!previous && found.filter(row => !row.revoked).length >= MAX_DEVICES) throw new Error('Too many paired phones');
        phone = {id, scope, name: name.slice(0, 64), publicKey: validatePublicKey(publicKey).toString('base64url'),
          pairedAt: new Date().toISOString(), generation: (previous?.generation ?? 0) + 1};
        const retained = found.filter(row => row.id !== id).filter(row => !row.revoked).slice(-(MAX_DEVICES - 1));
        return [...retained, phone];
      });
      return phone;
    },
    revoke(accountId: number, scope: string, id: string): boolean {
      let changed = false;
      update(accountId, all => {
        const phone = all.find(row => row.id === id && row.scope === scope && !row.revoked);
        if (!phone) return all;
        changed = true;
        return all.map(row => row === phone ? {...row, revoked: true, generation: row.generation + 1} : row);
      });
      return changed;
    },
    /** Marks this approval as one that may have a post-quantum binding; called before its first binding record is added. */
    markPq(accountId: number, scope: string, id: string, generation: number) {
      update(accountId, all => {
        const phone = all.find(row => row.id === id && row.scope === scope && !row.revoked);
        if (!phone || phone.generation !== generation) throw new Error('Remote pairing approval changed');
        return phone.pq ? all : all.map(row => row === phone ? {...row, pq: true as const} : row);
      });
    },
  };
}

/** A hand-started daemon never opens a LAN listener with a file-backed substitute for Keychain custody. */
export function daemonRemoteCustody(beforeDeviceSave?: (accountId: number) => void) {
  const binding = nativeBinding();
  if (!binding) return undefined;
  return remoteCustody(nativeSecureStore((command, json) => nativeHostFunction<(command: string, json: string) => string>(binding, 'run')(command, json)), beforeDeviceSave);
}
