import {createPublicKey, randomBytes, type KeyObject} from 'node:crypto';
import {readFileSync} from 'node:fs';

export interface InstallationKeySource {
  /** The keys that may sign a challenge. `refresh` asks the source to forget what it cached and read again. */
  publicKeys(options?: {refresh?: boolean}): readonly KeyObject[] | Promise<readonly KeyObject[]>;
}

/** The HS256 secret for session tokens. Called until it succeeds once; the result never leaves memory. */
export type TokenKeySource = () => Uint8Array | Promise<Uint8Array>;
export const processTokenKey: TokenKeySource = () => randomBytes(32);

const P256_SPKI_PREFIX = Buffer.from('3059301306072a8648ce3d020106082a8648ce3d030107034200', 'hex');

/** A public key from PEM, base64 DER (SubjectPublicKeyInfo), or the raw bytes the key helper gives: 65 bytes for
 * `p256_v1` (an uncompressed point), 1,952 for `pq_v1` (ML-DSA-65). Any other kind of key is refused. */
export function parsePublicKey(value: string | Uint8Array): KeyObject {
  let key: KeyObject;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    key = trimmed.startsWith('-----') ? createPublicKey(trimmed) : createPublicKey({key: Buffer.from(trimmed, 'base64'), format: 'der', type: 'spki'});
  } else if (value.length === 65) key = createPublicKey({key: Buffer.concat([P256_SPKI_PREFIX, value]), format: 'der', type: 'spki'});
  else if (value.length === 1952) key = createPublicKey({key: {kty: 'AKP', alg: 'ML-DSA-65', pub: Buffer.from(value).toString('base64url')} as never, format: 'jwk'});
  else throw Error('The installation key is not a P-256 or ML-DSA-65 public key');
  const type = key.asymmetricKeyType as string;
  if (!(type === 'ec' && key.asymmetricKeyDetails?.namedCurve === 'prime256v1') && type !== 'ml-dsa-65') throw Error('The installation key must be a P-256 or ML-DSA-65 public key');
  return key;
}

export function staticKeys(texts: readonly (string | Uint8Array)[]): InstallationKeySource {
  const keys = texts.map(parsePublicKey);
  return {publicKeys: () => keys};
}

/** Keys read from files each time; a missing or unreadable file contributes none. */
export function fileKeys(files: readonly string[]): InstallationKeySource {
  return {
    publicKeys: () => files.flatMap(file => {
      try {
        const text = readFileSync(file, 'utf8');
        return (text.match(/-----BEGIN PUBLIC KEY-----[\s\S]*?-----END PUBLIC KEY-----/g) ?? [text]).map(parsePublicKey);
      } catch {
        return [];
      }
    }),
  };
}

export const anyOf = (...sources: InstallationKeySource[]): InstallationKeySource =>
  ({publicKeys: async options => (await Promise.all(sources.map(source => source.publicKeys(options)))).flat()});

/** A source that reads once and keeps the answer until asked to refresh (the key can change under a running daemon after a repair). */
export function cached(source: InstallationKeySource): InstallationKeySource {
  let held: Promise<readonly KeyObject[]> | undefined;
  return {
    publicKeys(options) {
      if (options?.refresh) held = undefined;
      return held ??= Promise.resolve(source.publicKeys(options)).catch(error => {
        held = undefined;
        throw error;
      });
    },
  };
}
