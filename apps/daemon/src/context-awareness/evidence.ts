import {createCipheriv, createDecipheriv, hkdfSync, randomBytes} from 'node:crypto';

const USAGE = /^[a-zA-Z0-9._:-]{1,128}$/, IV_BYTES = 12, TAG_BYTES = 16;

/** Aux's subkey of the device key for `usage` (the same rule gives the token key: usage `daemon.auth.token.v2`). */
export function deriveAuxSubkey(deviceKey: Uint8Array, usage: string): Buffer {
  if (!USAGE.test(usage)) throw new Error('Invalid Aux key usage');
  if (deviceKey.length !== 32) throw new Error('The device key is not 32 bytes');
  return Buffer.from(hkdfSync('sha256', deviceKey, Buffer.alloc(0), `aux.dk.${usage}.v2`, 32));
}

/** The usage for an account's evidence key. */
export function evidenceUsage(accountId: number): string {
  if (!Number.isSafeInteger(accountId) || accountId < 0) throw new Error('Explicit evidence account required');
  return `context-awareness.evidence.${accountId}`;
}

export function encryptEvidenceBytes(key: Uint8Array, plain: Uint8Array): Buffer {
  const iv = randomBytes(IV_BYTES), cipher = createCipheriv('aes-256-gcm', key, iv);
  const body = Buffer.concat([cipher.update(plain), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), body]);
}
export function decryptEvidenceBytes(key: Uint8Array, blob: Uint8Array): Buffer {
  const bytes = Buffer.from(blob);
  if (bytes.length < IV_BYTES + TAG_BYTES) throw Object.assign(new Error('The evidence blob is too short'), {code: 'AUX_CONTEXT_EVIDENCE_CORRUPT'});
  const decipher = createDecipheriv('aes-256-gcm', key, bytes.subarray(0, IV_BYTES));
  decipher.setAuthTag(bytes.subarray(IV_BYTES, IV_BYTES + TAG_BYTES));
  const body = decipher.update(bytes.subarray(IV_BYTES + TAG_BYTES));
  try {
    return Buffer.concat([body, decipher.final()]);
  } catch (cause) {
    throw Object.assign(new Error('The evidence blob could not be authenticated', {cause}), {code: 'AUX_CONTEXT_EVIDENCE_CORRUPT'});
  }
}

/**
 * The evidence keys of a daemon (3, "Caching"): the device key is unwrapped once per process (`dk-unwrap`), each
 * account's derivation is cached as a promise, a failed one is dropped so the next use retries, and an account's key is
 * forgotten when the account is removed.
 */
export function evidenceKeys(deviceKey: () => Promise<Uint8Array> | Uint8Array,
  {derive = (root, accountId) => deriveAuxSubkey(root, evidenceUsage(accountId))}: {derive?: (deviceKey: Uint8Array, accountId: number) => Promise<Uint8Array> | Uint8Array} = {}) {
  let device: Promise<Uint8Array> | undefined;
  const keys = new Map<number, Promise<Buffer>>();
  const unwrap = () => device ??= Promise.resolve().then(deviceKey).catch(error => {
    device = undefined;
    throw error;
  });
  const keyFor = (accountId: number): Promise<Buffer> => {
    evidenceUsage(accountId);
    let held = keys.get(accountId);
    if (!held) {
      held = unwrap().then(async root => Buffer.from(await derive(root, accountId)));
      keys.set(accountId, held);
      held.catch(() => { if (keys.get(accountId) === held) keys.delete(accountId); });
    }
    return held;
  };
  return {
    keyFor,
    /** `contextWrite.mjs` and `contextEvidence.mjs`'s four bindings. */
    encryptEvidence: async (accountId: number, text: string) => encryptEvidenceBytes(await keyFor(accountId), Buffer.from(text, 'utf8')),
    decryptEvidence: async (accountId: number, blob: Uint8Array) => decryptEvidenceBytes(await keyFor(accountId), blob).toString('utf8'),
    encryptEvidenceBytes: async (accountId: number, bytes: Uint8Array) => encryptEvidenceBytes(await keyFor(accountId), bytes),
    decryptEvidenceBytes: async (accountId: number, blob: Uint8Array) => decryptEvidenceBytes(await keyFor(accountId), blob),
    /** One account's key (when it is removed), or every key. */
    clear(accountId?: number) {
      if (accountId === undefined) keys.clear();
      else keys.delete(accountId);
    },
  };
}
