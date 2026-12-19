import {createHash} from 'node:crypto';
import {macName} from './device-name.ts';
import {SEALING_LEVEL} from '../sync/attachment-crypto.ts';
import type {NativeRun} from '../native-host.ts';

export type DeviceRegistration = {appVersion: string; deviceName?: string; platform: 'macos' | 'windows'; installationScheme: string;
  ikSigPublicKeyJwk: Record<string, unknown>; ikSigKeyFingerprint: string; sealing: number};

const b64url = (bytes: Buffer) => bytes.toString('base64url');

/** The public signing key as a JWK: P-256 as EC coordinates, anything else as its raw bytes. */
export function signingKeyJwk(scheme: string, sig: string): Record<string, unknown> {
  const bytes = Buffer.from(sig, 'base64');
  if (scheme === 'p256_v1' && bytes.length === 65 && bytes[0] === 0x04) {
    return {kty: 'EC', crv: 'P-256', x: b64url(bytes.subarray(1, 33)), y: b64url(bytes.subarray(33, 65)), ext: true, key_ops: ['verify']};
  }
  return {kty: 'RAW', alg: scheme === 'pq_v1' ? 'ML-DSA-65' : 'UNKNOWN', public_key_b64: sig};
}

/** `sha256:` and the lower-case hex SHA-256 of the decoded signing key. */
export const keyFingerprint = (sig: string) => `sha256:${createHash('sha256').update(Buffer.from(sig, 'base64')).digest('hex')}`;

export type InstallationIdentity = 'primary' | 'successor';
type PublicKeys = {scheme?: unknown; sig?: unknown};
type IdentitiesReply = {primary?: PublicKeys; successor?: PublicKeys};

/** This Mac's identities toward the service (`installation-identities`): the installation's primary key and, for a p256_v1
 * installation, its post-quantum successor once made (native AuxInstallationSuccession.swift). Each account session is bound
 * to one of them (data/accounts.ts `installationKey`). Read on first use and kept; null without the native helper or on
 * another platform, and null after a failed read, which the next use tries again (`held` tells the two apart). */
export function installationIdentities({run, version, logger, platform = process.platform, name = () => macName()}: {run: NativeRun | undefined; version: string;
  logger: {warn(message: string, fields?: object): void}; platform?: string; name?: () => string}) {
  const kind = platform === 'darwin' ? 'macos' : platform === 'win32' ? 'windows' : undefined;
  let made: Partial<Record<InstallationIdentity, DeviceRegistration>> | null | undefined;
  const registrationOf = ({scheme, sig}: PublicKeys, deviceName: string): DeviceRegistration => {
    if (typeof scheme !== 'string' || !scheme || typeof sig !== 'string' || !sig) throw new Error('The install helper gave no signing key');
    return {appVersion: version, ...deviceName ? {deviceName} : {}, platform: kind!, installationScheme: scheme, ikSigPublicKeyJwk: signingKeyJwk(scheme, sig),
      ikSigKeyFingerprint: keyFingerprint(sig), sealing: SEALING_LEVEL};
  };
  const keep = ({primary, successor}: IdentitiesReply) => {
    const deviceName = name();
    made = {primary: registrationOf(primary ?? {}, deviceName), ...successor ? {successor: registrationOf(successor, deviceName)} : {}};
  };
  const read = () => {
    if (made !== undefined) return made;
    if (!kind || !run) return made = null;
    try {
      keep(run('installation-identities') as IdentitiesReply);
    } catch (error) {
      logger.warn('[accounts] installation-backed device registration unavailable', {error: (error as Error).message});
      return null;
    }
    return made;
  };
  return {
    /** Whether this Mac holds an installation key (the native helper, on macOS or Windows), read or not. */
    held: Boolean(kind && run),
    /** The registration of `identity`, or null when this Mac has none. */
    registration: (identity: InstallationIdentity): DeviceRegistration | null => read()?.[identity] ?? null,
    /** Which identity has the key `fingerprint` names (none: the primary); undefined when this Mac cannot use it now. */
    identityOf(fingerprint: string | undefined): InstallationIdentity | undefined {
      const found = read();
      if (!found) return undefined;
      if (fingerprint === undefined || fingerprint === found.primary?.ikSigKeyFingerprint) return 'primary';
      return fingerprint === found.successor?.ikSigKeyFingerprint ? 'successor' : undefined;
    },
    /** The successor, made once and kept in the Keychain (`successor-prepare`, which does nothing for a pq_v1 installation). */
    prepare() {
      if (!kind || !run) return;
      keep(run('successor-prepare') as IdentitiesReply);
    },
    /** `identity`'s signature of `bytes`: DER P-256 over SHA-256 (p256_v1) or ML-DSA-65 over the bytes (pq_v1). */
    sign(identity: InstallationIdentity, bytes: Uint8Array): Buffer {
      if (!run) throw new Error('This Mac has no installation key.');
      const {signature} = run('identity-sign', {identity, challenge: Buffer.from(bytes).toString('base64')});
      if (typeof signature !== 'string') throw new Error('The installation key gave no signature');
      return Buffer.from(signature, 'base64');
    },
  };
}
export type InstallationIdentities = ReturnType<typeof installationIdentities>;
