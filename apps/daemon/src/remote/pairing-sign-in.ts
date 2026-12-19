import {createCipheriv, createDecipheriv, hkdfSync, randomBytes, scrypt, type ScryptOptions} from 'node:crypto';
import {z} from 'zod';
import {deviceLabel} from '../auth/device-name.ts';
import {ServiceError} from '../auth/service.ts';
import {DaemonError} from '../errors.ts';
import {validatePublicKey} from './sealed-session.ts';

const SALT = 'aux-pairing-sign-in', AAD = Buffer.from('aux-pairing-sign-in v1'), NONCE = 12, TAG = 16;
const bytes = (length: number) => z.string().regex(/^[A-Za-z0-9_-]+$/).transform(text => Buffer.from(text, 'base64url')).refine(found => found.length === length);
const requestSchema = z.object({v: z.literal(1), k: bytes(32), deviceId: z.uuid(), phonePub: bytes(65), name: z.string().transform(deviceLabel).refine(name => name.length > 0)});

export type PairingSignIn = {k: Buffer; deviceId: string; publicKey: Buffer; name: string};

/** AES-256-GCM of `nonce ‖ ciphertext ‖ tag`, opened; undefined when it doesn't open. */
function open(key: Buffer, aad: Buffer, wire: Buffer): Buffer | undefined {
  if (wire.length <= NONCE + TAG) return undefined;
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, wire.subarray(0, NONCE), {authTagLength: TAG});
    decipher.setAAD(aad);
    decipher.setAuthTag(wire.subarray(-TAG));
    return Buffer.concat([decipher.update(wire.subarray(NONCE, -TAG)), decipher.final()]);
  } catch {
    return undefined;
  }
}
function seal(key: Buffer, aad: Buffer, plaintext: Buffer): Buffer {
  const nonce = randomBytes(NONCE), cipher = createCipheriv('aes-256-gcm', key, nonce, {authTagLength: TAG});
  cipher.setAAD(aad);
  return Buffer.concat([nonce, cipher.update(plaintext), cipher.final(), cipher.getAuthTag()]);
}
/** The device's request as both kinds carry it: its proof `k`, and the persistent pairing identity its hello sends. */
function request(plaintext: Buffer | undefined): PairingSignIn | undefined {
  if (!plaintext) return undefined;
  try {
    const opened = requestSchema.parse(JSON.parse(plaintext.toString('utf8')));
    return {k: opened.k, deviceId: opened.deviceId, publicKey: validatePublicKey(opened.phonePub), name: opened.name};
  } catch {
    return undefined;
  }
}

/** A phone's request: HKDF-SHA256 of the invitation's secret, salted with the request's label, for this Mac's identity. */
const keyOf = (secret: Buffer, hostId: string) => Buffer.from(hkdfSync('sha256', secret, SALT, hostId, 32));

/** Opens `sealed` (base64url of nonce ‖ ciphertext ‖ tag, AES-256-GCM) under the invitation; undefined when it doesn't. */
export function openPairingSignIn(secret: Buffer, hostId: string, sealed: string): PairingSignIn | undefined {
  return request(open(keyOf(secret, hostId), AAD, Buffer.from(sealed, 'base64url')));
}

// ---- sealed under the code the device shows (the portable CLI)

/** scrypt's cost for a code's keys: 32 MiB and about a tenth of a second a try, so the code's 45 bits can't be searched
 * from a sealed request in the ten minutes it lasts. */
export const CODE_SCRYPT: ScryptOptions = {N: 2 ** 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024};
/** What a request sealed under its code starts with, so a list can tell it from a phone's before the code is typed. The cloud
 * could take it off or put it on; that only hides a request or offers one no code opens. */
export const CODE_PREFIX = Buffer.from([0xa0, 0x0c, 0x01]);
const CODE_SALT = 16, CODE_AAD = Buffer.from('aux-pairing-code v1'), ANSWER_AAD = Buffer.from('aux-pairing-code v1 answer');
const stretch = (code: string, salt: Buffer) => new Promise<Buffer>((resolve, reject) =>
  scrypt(code, salt, 64, CODE_SCRYPT, (error, key) => error ? reject(error) : resolve(key)));
/** A code as typed, as the service reads one (no spaces or dashes, in capitals), with a letter O read as the zero a pairing
 * code starts with: the service's codes have neither. */
const typedCode = (code: string) => code.replace(/[ -]/g, '').toUpperCase().replace(/O/g, '0');
/** A code the portable CLI made to seal its request: a zero, which no code of the service's has, then nine characters of the
 * service's alphabet (45 bits). The Mac never sends one to the service, however the request it is typed for is listed. */
export const isPairingCode = (code: string) => /^0[2-9A-HJ-NP-Z]{9}$/.test(typedCode(code));
const invalidCode = () => new DaemonError('BAD_REQUEST', 'Device code is invalid or expired.', {appCode: 'INVALID_CODE'});
const notPairing = () => new DaemonError('BAD_REQUEST', 'This code pairs a device, but this request isn’t asking to. Refresh the list and try again.', {appCode: 'PAIRING_CODE_MISMATCH'});
/** How long the confirmations remember a request or a code: longer than a request lives (10 minutes), and at most this many. */
const REMEMBER_MS = 15 * 60_000, REMEMBER_MOST = 1000;

export const DEVICE_CODE_PROOF: ScryptOptions = {N: 2 ** 14, r: 8, p: 1, maxmem: 32 * 1024 * 1024};
export const deviceCodeProof = (code: string, requestId: string) => {
  const codeNonce = randomBytes(16).toString('base64url');
  return new Promise<{codeProof: string; codeNonce: string}>((resolve, reject) =>
    scrypt(code.replace(/[ -]/g, '').toUpperCase(), `aux-device-code-v2:${requestId}:${codeNonce}`, 32, DEVICE_CODE_PROOF,
      (error, key) => error ? reject(error) : resolve({codeProof: key.toString('base64url'), codeNonce})));
};

/** Whether `sealed` is a request sealed under the code its device shows, rather than a phone's under an invitation. */
export const isCodeSealed = (sealed: string) => Buffer.from(sealed, 'base64url').subarray(0, CODE_PREFIX.length).equals(CODE_PREFIX);

/** A request sealed under its code, opened, with the key its answer is sealed under. */
export type CodeSignIn = PairingSignIn & {answerKey: Buffer};

/** Opens `sealed` (base64url of the prefix ‖ salt(16) ‖ nonce ‖ ciphertext ‖ tag) under the code as typed, in any case and
 * with or without its dash; undefined when it doesn't open. The keys are scrypt of the code under the salt: the first 32
 * bytes the request's, the last 32 the answer's. */
export async function openCodeSignIn(code: string, sealed: string): Promise<CodeSignIn | undefined> {
  const wire = Buffer.from(sealed, 'base64url'), body = wire.subarray(CODE_PREFIX.length);
  if (!isCodeSealed(sealed) || body.length <= CODE_SALT + NONCE + TAG) return undefined;
  const keys = await stretch(typedCode(code), body.subarray(0, CODE_SALT));
  const found = request(open(keys.subarray(0, 32), CODE_AAD, body.subarray(CODE_SALT)));
  return found && {...found, answerKey: keys.subarray(32)};
}

/** The answer to a request opened by its code: this Mac's invitation link for that device, base64url of nonce ‖ ciphertext ‖
 * tag under the answer's key. Only the device that shows the code opens it, and nobody else can make one it opens. */
export const sealCodeAnswer = (answerKey: Buffer, link: string) => seal(answerKey, ANSWER_AAD, Buffer.from(link, 'utf8')).toString('base64url');

type Invitation = {url: string; close(): void};
type Pending = {requestId: string; sealed?: string | undefined; expiresAt?: number | undefined};
/** A map of what was seen when, kept to REMEMBER_MS and REMEMBER_MOST, oldest first out. */
function recent<T>() {
  const seen = new Map<T, number>();
  const prune = () => {
    for (const [key, at] of seen) if (at <= Date.now() - REMEMBER_MS || seen.size > REMEMBER_MOST) seen.delete(key);
      else break;
  };
  return {
    add(key: T) { seen.delete(key); seen.set(key, Date.now()); prune(); },
    has(key: T) { prune(); return seen.has(key); },
  };
}

/** Confirming sign-in requests by their code, as Settings does it: a lookup, then a decision on what the lookup found.
 *
 * - A code in the pairing format (`isPairingCode`) is never sent to the service, however the request is listed: the cloud
 *   lists the requests, and one it lists without a seal would otherwise get the code to check, and could then list a request
 *   sealed under it for a device of its own. Only a pairing-format code opens a sealed request, so no code that went to the
 *   service ever opens one.
 * - A code the service issued is confirmed by its proof (`deviceCodeProof`, sent by account-actions.ts), never sent itself, so a
 *   pairing code typed where a service code was expected (its zero dropped or mistyped) gives the service nothing to use.
 * - A request ever listed without a seal is never opened: a request is sealed or not from its start.
 * - The decision is taken on exactly what the lookup opened, never on a request read again. Approving it again after a
 *   failed try answers with the invitation that try made, which may have reached the device: a second one would replace it.
 * - A request ever seen sealed never has its code sent to the service, and one whose code the service checked is never
 *   answered with an invitation. */
export function codeConfirmations(deps: {
  pending(accountId: number): Promise<readonly Pending[]>;
  invite(accountId: number, device: {deviceId: string; publicKey: Buffer}): Promise<Invitation>;
  decide(accountId: number, decision: {id: string; expectedAccountId: string; decision: 'approve' | 'deny'; proof: string; answer?: string; repeatable?: true}): Promise<unknown>;
}) {
  const sealedSeen = recent<string>(), plainSeen = recent<string>();
  const opened = new Map<string, {code: string; request: CodeSignIn; expiresAt: number; invited?: Invitation | undefined}>();
  const note = (accountId: number, requests: readonly Pending[]) => {
    for (const each of requests) (each.sealed ? sealedSeen : plainSeen).add(`${accountId}:${each.requestId}`);
  };
  const read = async (accountId: number) => {
    const requests = await deps.pending(accountId);
    note(accountId, requests);
    return requests;
  };
  /** The service is to check this code, for a request never seen sealed. */
  const toService = (accountId: number, id: string, code: string) => {
    if (isPairingCode(code)) throw notPairing();
    if (sealedSeen.has(`${accountId}:${id}`)) throw invalidCode();
    return undefined;
  };
  return {
    /** Remembers which of a listing's requests are sealed. */
    note,
    /** The request `id` opened with the typed code when it is sealed, kept for the decision; undefined when the service is to
     * check the code. Anything else is refused as the service refuses a wrong code, and the code goes nowhere. */
    async lookup(accountId: number, id: string, code: string): Promise<CodeSignIn | undefined> {
      for (const [key, kept] of opened) if (kept.expiresAt <= Date.now()) opened.delete(key);
      const found = (await read(accountId)).find(each => each.requestId === id);
      if (!found?.sealed) return toService(accountId, id, code);
      // A request is sealed or not from its start: one listed without a seal before is not opened now.
      if (!isPairingCode(code) || plainSeen.has(`${accountId}:${id}`)) throw invalidCode();
      const request = await openCodeSignIn(code, found.sealed);
      if (!request) throw invalidCode();
      opened.set(`${accountId}:${id}`, {code: typedCode(code), request, expiresAt: Math.min(found.expiresAt ?? Infinity, Date.now() + REMEMBER_MS)});
      return request;
    },
    /** Decides what the lookup opened, with the same code; `{result}`. Undefined when the service is to decide by the code:
     * never with an invitation, never for a request seen sealed, and never with a pairing code. */
    async decide(accountId: number, {id, userCode, expectedAccountId, decision}: {id: string; userCode: string; expectedAccountId: string; decision: 'approve' | 'deny'}) {
      const key = `${accountId}:${id}`, kept = opened.get(key);
      if (kept) {
        if (kept.expiresAt <= Date.now() || kept.code !== typedCode(userCode)) throw invalidCode();
        const proof = kept.request.k.toString('base64url');
        if (decision === 'deny') {
          // A device denied never pairs, whatever the service answered: an invitation an earlier approval made closes.
          try {
            const result = await deps.decide(accountId, {id, expectedAccountId, decision, proof});
            opened.delete(key);
            return {result};
          } finally { kept.invited?.close(); kept.invited = undefined; }
        }
        // Approved, the decision carries the answer: an invitation for that device alone, admitted without a second prompt
        // (direct-runtime.ts `inviteDevice`), made once for this request. `repeatable` tells the service a retry answers with
        // that same invitation, so a retry of a decision it took may be answered as taken.
        const invitation = kept.invited ??= await deps.invite(accountId, {deviceId: kept.request.deviceId, publicKey: kept.request.publicKey});
        try {
          const result = await deps.decide(accountId, {id, expectedAccountId, decision, proof, answer: sealCodeAnswer(kept.request.answerKey, invitation.url), repeatable: true});
          opened.delete(key);
          return {result};
        } catch (error) {
          // The service refused it (its own 4xx) and the request still waits: nothing reached the device, and the invitation
          // closes. Otherwise (a timeout, a lost answer) the service may yet take it with this invitation, so it is kept for
          // the next try: only that device can use it, and it ends by itself.
          const refused = error instanceof ServiceError && error.status >= 400 && error.status < 500;
          if (refused && await deps.pending(accountId).then(requests => requests.some(each => each.requestId === id), () => false)) {
            invitation.close();
            kept.invited = undefined;
          }
          throw error;
        }
      }
      if (isPairingCode(userCode)) throw notPairing();
      await read(accountId);
      return toService(accountId, id, userCode);
    },
  };
}
