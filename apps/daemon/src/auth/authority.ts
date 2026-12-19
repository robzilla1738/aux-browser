import {randomBytes, randomUUID, verify as verifySignature, type KeyObject} from 'node:crypto';
import {jwtVerify, SignJWT, errors as joseErrors} from 'jose';
import {processTokenKey, type InstallationKeySource, type TokenKeySource} from './keys.ts';

export const CLIENT_KINDS = ['chromium', 'agent-manager-extension', 'password-manager-extension', 'password-importer', 'internal-web', 'cli'] as const;
/** The kinds that are the product's own UI. */
export const BROWSER_UI_KINDS: readonly ClientKind[] = ['agent-manager-extension', 'password-manager-extension'];
export type ClientKind = (typeof CLIENT_KINDS)[number];
export const TOKEN_SCHEME = 'AuxDaemonSessionToken';
export const SOCKET_PROTOCOL_PREFIX = 'aux.daemon.auth.';

const SIGNING_PREFIX = Buffer.from('Aux Daemon Auth v1\0', 'utf8'), PROOF_PREFIX = Buffer.from('Aux Daemon Proof v1\0', 'utf8');
/** A proof's nonce and a challenge are both this many random bytes. */
export const NONCE_BYTES = 32;
const CHALLENGE_TTL_MS = 30_000, MAX_CHALLENGES = 1024, MAX_VERIFIED_TOKENS = 256, TOKEN_TTL_SECONDS = 86_400;
const ISSUER = 'aux-daemon', AUDIENCE = 'aux-daemon-localhost';
/** Three base64url parts: what a token must look like before its signature is worth checking. */
const TOKEN_SHAPE = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;

export const isClientKind = (value: unknown): value is ClientKind => (CLIENT_KINDS as readonly unknown[]).includes(value);

export type TokenCheck = {ok: true; clientKind: ClientKind} | {ok: false; reason: 'malformed' | 'invalid'};

/** The installation key's signature of `bytes` (base64): the native host's `cdp-sign` in the product. */
export type ProofSigner = (bytes: Buffer) => string | Promise<string>;

/** What a client signs for a challenge (base64, as the daemon sent it): the prefix and the challenge's bytes. */
export const signedChallengeBytes = (challenge: string): Buffer => Buffer.concat([SIGNING_PREFIX, Buffer.from(challenge, 'base64')]);

/** Exactly `NONCE_BYTES` bytes in canonical base64, or undefined. */
export function parseNonce(value: unknown): Buffer | undefined {
  if (typeof value !== 'string') return undefined;
  const bytes = Buffer.from(value, 'base64');
  return bytes.length === NONCE_BYTES && bytes.toString('base64') === value ? bytes : undefined;
}

const verifies = (candidates: readonly KeyObject[], signed: Buffer, signature: Buffer) => candidates.some(key => {
  try {
    // P-256 over SHA-256 with a DER signature; ML-DSA-65 signs the message itself.
    return (key.asymmetricKeyType as string) === 'ml-dsa-65' ? verifySignature(null, signed, key, signature) : verifySignature('sha256', signed, {key, dsaEncoding: 'der'}, signature);
  } catch {
    return false;
  }
});
/** Whether a signature is the installation key's, by the keys held and then, once, by the keys read again. */
const signedByInstallation = async (keys: InstallationKeySource, signed: Buffer, signature: Buffer) =>
  signature.length > 0 && (verifies(await keys.publicKeys(), signed, signature) || verifies(await keys.publicKeys({refresh: true}), signed, signature));

/** Whether `proof` is this installation's daemon answering `nonce` with `challenge` (both base64, as sent and received). */
export async function verifyProof(keys: InstallationKeySource, nonce: Buffer, challenge: unknown, proof: unknown): Promise<boolean> {
  const bytes = parseNonce(challenge);
  if (!bytes || nonce.length !== NONCE_BYTES || typeof proof !== 'string') return false;
  return signedByInstallation(keys, Buffer.concat([PROOF_PREFIX, nonce, bytes]), Buffer.from(proof, 'base64'));
}

export interface Authority {
  /** A challenge for a client to sign. With the client's `nonce`, and a daemon that holds the installation key, also the
   * `proof` that this is the installation's daemon. */
  challenge(clientKind: ClientKind, nonce?: Buffer): Promise<{challenge: string; challengeId: string; proof?: string}>;
  /** The session for a signed challenge, or null. The challenge is spent either way. */
  session(challengeId: unknown, signedChallenge: unknown): Promise<{access_token: string; expiresInSeconds: number; token_type: string} | null>;
  /** A session for `clientKind` with no challenge, lasting `seconds` (at most a day): only for a caller the daemon has already
   * admitted with a stronger kind, as the browser asks one for the person's own `aux --here` (namespaces/cli-code.ts). */
  issue(clientKind: ClientKind, seconds: number): Promise<{access_token: string; expiresInSeconds: number; token_type: string}>;
  check(token: string): Promise<TokenCheck>;
  /** Synchronous fast path for a previously verified, unexpired token; undefined on cache miss or expiry. */
  checkSync?(token: string): TokenCheck | undefined;
  /** Evicts one verified token or clears the entire verified-token cache (rotation, revocation, shutdown). */
  invalidate?(token?: string): void;
  /** Derives the token key now, so the first authenticated request does not pay for it. */
  warm(): Promise<void>;
}

export function createAuthority({keys, now = () => Date.now(), tokenKey = processTokenKey, prove}: {keys: InstallationKeySource; now?: () => number; tokenKey?: TokenKeySource; prove?: ProofSigner | undefined}): Authority {
  // The token key is derived once per process and never leaves memory; a failed derivation is tried again on the next
  // use. The installation key never signs tokens.
  let derived: Promise<CryptoKey> | undefined, keyEpoch = 0;
  const verified = new Map<string, {clientKind: ClientKind; expMs: number; nbfMs: number}>();
  const clearVerified = () => {
    keyEpoch++;
    verified.clear();
  };
  const secretKey = () => derived ??= Promise.resolve().then(tokenKey)
    .then(bytes => crypto.subtle.importKey('raw', new Uint8Array(bytes), {name: 'HMAC', hash: 'SHA-256'}, false, ['sign', 'verify']))
    .catch(error => { derived = undefined; clearVerified(); throw error; });
  const challenges = new Map<string, {bytes: Buffer; clientKind: ClientKind; expiresAt: number}>();
  const checkSync = (token: string): TokenCheck | undefined => {
    const cached = verified.get(token);
    if (!cached) return undefined;
    const at = now();
    if (at >= cached.nbfMs && at < cached.expMs) return {ok: true, clientKind: cached.clientKind};
    verified.delete(token);
    return undefined;
  };

  const sign = async (clientKind: ClientKind, seconds: number) => {
    const issuedAt = Math.floor(now() / 1000);
    const key = await secretKey(), epoch = keyEpoch;
    const token = await new SignJWT({}).setProtectedHeader({alg: 'HS256', typ: 'JWT'}).setIssuer(ISSUER).setAudience(AUDIENCE).setSubject(clientKind)
      .setIssuedAt(issuedAt).setExpirationTime(issuedAt + seconds).sign(key);
    if (epoch === keyEpoch) {
      if (verified.size >= MAX_VERIFIED_TOKENS) verified.delete(verified.keys().next().value!);
      verified.set(token, {clientKind, expMs: (issuedAt + seconds) * 1000, nbfMs: -Infinity});
    }
    return {access_token: token, expiresInSeconds: seconds, token_type: TOKEN_SCHEME};
  };

  return {
    async challenge(clientKind, nonce) {
      const at = now();
      for (const [id, entry] of challenges) if (entry.expiresAt <= at) challenges.delete(id);
      while (challenges.size >= MAX_CHALLENGES) challenges.delete(challenges.keys().next().value!);
      const challengeId = randomUUID(), bytes = randomBytes(NONCE_BYTES);
      challenges.set(challengeId, {bytes, clientKind, expiresAt: at + CHALLENGE_TTL_MS});
      // Signed only over the fixed prefix, the client's 32 bytes and this challenge: never over bytes a caller chooses whole.
      const proof = nonce?.length === NONCE_BYTES && prove ? {proof: await prove(Buffer.concat([PROOF_PREFIX, nonce, bytes]))} : {};
      return {challenge: bytes.toString('base64'), challengeId, ...proof};
    },

    async session(challengeId, signedChallenge) {
      if (typeof challengeId !== 'string' || typeof signedChallenge !== 'string') return null;
      const entry = challenges.get(challengeId);
      // Spent before it is checked, so a failed attempt cannot be repeated against the same challenge.
      challenges.delete(challengeId);
      if (!entry || entry.expiresAt <= now()) return null;
      const signature = Buffer.from(signedChallenge, 'base64'), signed = Buffer.concat([SIGNING_PREFIX, entry.bytes]);
      // A failure may mean the key changed under a running daemon: read it again and check once more.
      if (!await signedByInstallation(keys, signed, signature)) return null;
      return sign(entry.clientKind, TOKEN_TTL_SECONDS);
    },
    issue: (clientKind, seconds) => sign(clientKind, Math.max(1, Math.min(TOKEN_TTL_SECONDS, Math.floor(seconds)))),

    checkSync,
    invalidate(token?: string) {
      if (token === undefined) clearVerified();
      else {
        keyEpoch++;
        verified.delete(token);
      }
    },
    async check(token) {
      const hit = checkSync(token);
      if (hit) return hit;
      if (!TOKEN_SHAPE.test(token)) return {ok: false, reason: 'malformed'};
      const key = await secretKey(), epoch = keyEpoch;
      try {
        const {payload} = await jwtVerify(token, key, {algorithms: ['HS256'], issuer: ISSUER, audience: AUDIENCE, currentDate: new Date(now())});
        if (!isClientKind(payload.sub) || typeof payload.exp !== 'number') return {ok: false, reason: 'invalid'};
        if (epoch === keyEpoch) {
          if (verified.size >= MAX_VERIFIED_TOKENS) verified.delete(verified.keys().next().value!);
          verified.set(token, {clientKind: payload.sub, expMs: payload.exp * 1000, nbfMs: typeof payload.nbf === 'number' ? payload.nbf * 1000 : -Infinity});
        }
        return {ok: true, clientKind: payload.sub};
      } catch (error) {
        // A token whose parts are not JSON at all is malformed; anything else (signature, expiry, claims) is a refused token.
        return {ok: false, reason: error instanceof joseErrors.JWTInvalid || error instanceof joseErrors.JWSInvalid ? 'malformed' : 'invalid'};
      }
    },
    async warm() {
      await secretKey();
    },
  };
}

/** The token in an Authorization header, or undefined when the header is absent or of another scheme. */
export function tokenFromHeader(header: string | undefined | null): string | undefined {
  if (!header?.startsWith(`${TOKEN_SCHEME} `)) return undefined;
  return header.slice(TOKEN_SCHEME.length + 1).trim() || undefined;
}

/** The token a WebSocket offers as a subprotocol entry, and that entry (the server answers with it). */
export function tokenFromProtocols(header: string | undefined | null): {token: string; protocol: string} | undefined {
  for (const protocol of (header ?? '').split(',').map(entry => entry.trim())) {
    if (protocol.startsWith(SOCKET_PROTOCOL_PREFIX) && protocol.length > SOCKET_PROTOCOL_PREFIX.length) return {token: protocol.slice(SOCKET_PROTOCOL_PREFIX.length), protocol};
  }
  return undefined;
}
