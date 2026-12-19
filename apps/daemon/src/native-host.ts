import {hkdfSync} from 'node:crypto';
import type {KeyObject} from 'node:crypto';
import type {InstallationKeySource, TokenKeySource} from './auth/keys.ts';
import {parsePublicKey} from './auth/keys.ts';
import {nativeBinding, nativeHostFunction} from './native.ts';

type Binding = Record<string, unknown>;
export type NativeRun = (command: string, input?: object) => Record<string, unknown>;

/** The host's synchronous command runner; a reply with an `error` string is a failure. Undefined outside Aux. */
export function nativeRun(binding: Binding | undefined = nativeBinding()): NativeRun | undefined {
  if (!binding) return undefined;
  const run = nativeHostFunction<(command: string, jsonText: string) => string>(binding, 'run');
  return (command, input = {}) => {
    const reply = JSON.parse(run(command, JSON.stringify(input))) as Record<string, unknown>;
    if (typeof reply?.error === 'string') throw Object.assign(new Error(reply.error), {command});
    return reply;
  };
}

export function nativeInstallationKeys(run: NativeRun): InstallationKeySource {
  return {
    publicKeys(): readonly KeyObject[] {
      const {scheme, sig} = run('get-public-keys');
      if (scheme !== 'p256_v1' && scheme !== 'pq_v1') throw new Error(`The installation key's scheme is not supported: ${String(scheme)}`);
      if (typeof sig !== 'string') throw new Error('The installation key helper gave no signing key');
      const key = Buffer.from(sig, 'base64');
      if (scheme === 'pq_v1') {
        if (key.length !== 1952) throw new Error('The installation key is not an ML-DSA-65 public key');
        return [parsePublicKey(key)];
      }
      if (key.length !== 65 || key[0] !== 0x04) throw new Error('The installation key is not an uncompressed P-256 point');
      return [parsePublicKey(key)];
    },
  };
}

/** Each key of this installation (`installation-identities`), and a signature by one of them (`identity-sign`): a p256_v1
 * installation's P-256 key and, once made, its post-quantum successor. Only for telling this installation's own daemon of an
 * earlier launch, which may still sign with the key this one has left, from any other process (server/takeover.ts). */
export function nativeInstallationIdentityKeys(run: NativeRun) {
  const identities = () => {
    const reply = run('installation-identities') as Record<string, {sig?: unknown} | undefined>;
    return (['primary', 'successor'] as const).flatMap(identity => typeof reply[identity]?.sig === 'string'
      ? [{identity, key: parsePublicKey(Buffer.from(reply[identity]!.sig as string, 'base64'))}] : []);
  };
  return {
    keys: {publicKeys: () => identities().map(({key}) => key)} satisfies InstallationKeySource,
    /** `key`'s signature of `challenge` (base64), base64. */
    sign(challenge: string, key: KeyObject): string {
      const identity = identities().find(entry => entry.key.equals(key))?.identity;
      if (!identity) throw new Error('That key is not this installation\'s');
      const {signature} = run('identity-sign', {identity, challenge});
      if (typeof signature !== 'string' || !signature) throw new Error('The installation key gave no signature');
      return signature;
    },
  };
}

/** HKDF-SHA-256 of the 32-byte device key from `dk-unwrap`, empty salt, Aux's token label (5.4). Stable across restarts,
 * so a token issued before one is still accepted after it. */
export const TOKEN_KEY_INFO = 'aux.dk.daemon.auth.token.v2.v2';
/** The 32-byte device key from `dk-unwrap`: the installation's root, kept in the Keychain under Aux's own access group. The
 * caller zeroes it once it has derived what it needs. */
export function nativeDeviceKey(run: NativeRun): Buffer {
  const {dk} = run('dk-unwrap');
  const deviceKey = typeof dk === 'string' ? Buffer.from(dk, 'base64') : undefined;
  if (deviceKey?.length !== 32) throw new Error('The device key is not 32 bytes');
  return deviceKey;
}
export function nativeTokenKey(run: NativeRun): TokenKeySource {
  return () => {
    const deviceKey = nativeDeviceKey(run);
    try {
      return new Uint8Array(hkdfSync('sha256', deviceKey, Buffer.alloc(0), TOKEN_KEY_INFO, 32));
    } finally {
      deviceKey.fill(0);
    }
  };
}
