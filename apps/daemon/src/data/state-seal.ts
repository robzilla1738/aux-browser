import {createCipheriv, createDecipheriv, randomBytes} from 'node:crypto';
import {deriveAuxSubkey} from '../context-awareness/evidence.ts';

export const SEALED_PREFIX = 'aux-sealed:v1:';
export const STATE_SEAL_USAGE = 'state.seal.v1';
const IV_BYTES = 12, TAG_BYTES = 16;

export const isSealed = (value: unknown): value is string => typeof value === 'string' && value.startsWith(SEALED_PREFIX);

/** No key will ever be there: a daemon outside Aux, whose values stay as they are. Only its caller chooses it. */
export const PLAIN_STATE = 'plain';
/** `seal` with no key inside Aux: the value is not sealed, and must not reach the file as it is. */
export class StateSealUnavailableError extends Error {
  override name = 'StateSealUnavailableError';
}

export interface StateSeal {
  /** The value sealed for `where`. With no key it throws `StateSealUnavailableError`, or answers the value as it is when
   * the seal is `PLAIN_STATE`'s. */
  seal(value: string, where: string): string;
  /** The value a sealed one holds, or undefined when it does not open for `where` (moved, edited, another key, or no key). */
  open(value: string, where: string): string | undefined;
}

/** The seal over a key source: the device key, read once when first needed (`deviceKey`), or a 32-byte key (tests);
 * `PLAIN_STATE` outside Aux. A source that fails is asked again at the next seal or open; the failure is logged once. */
export function createStateSeal(deviceKey: (() => Uint8Array | undefined) | typeof PLAIN_STATE, log: {warn(message: string, fields?: object): void} = console, {memoize = true} = {}): StateSeal {
  let key: Buffer | undefined, told = false;
  const outsideAux = deviceKey === PLAIN_STATE, source = outsideAux ? undefined : deviceKey;
  // Equal plain values seal to the text they had, so a file written again unchanged is the same file.
  // High-frequency private edits (widget drafts) must not retain prior plaintext in memory.
  const known = memoize ? new Map<string, string>() : undefined;
  const current = () => {
    if (key || !source) return key;
    try {
      const device = source();
      if (device) {
        key = deriveAuxSubkey(device, STATE_SEAL_USAGE);
        device.fill(0);
      }
    } catch (error) {
      if (!told) log.warn('[State] The key Aux seals secrets in its files with is not available: what the files hold stays, and new secrets are held until it is', {error});
      told = true;
    }
    return key;
  };
  return {
    seal(value, where) {
      if (isSealed(value)) return value;
      const remembered = known?.get(`${where}\0${value}`);
      if (remembered) return remembered;
      const sealing = current();
      if (!sealing) {
        if (outsideAux) return value;
        throw new StateSealUnavailableError('The key Aux seals secrets with is not available');
      }
      const iv = randomBytes(IV_BYTES), cipher = createCipheriv('aes-256-gcm', sealing, iv);
      cipher.setAAD(Buffer.from(where));
      const body = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
      const sealed = SEALED_PREFIX + Buffer.concat([iv, cipher.getAuthTag(), body]).toString('base64url');
      known?.set(`${where}\0${value}`, sealed);
      return sealed;
    },
    open(value, where) {
      const opening = isSealed(value) ? current() : undefined, bytes = Buffer.from(value.slice(SEALED_PREFIX.length), 'base64url');
      if (!opening || bytes.length < IV_BYTES + TAG_BYTES) return undefined;
      const decipher = createDecipheriv('aes-256-gcm', opening, bytes.subarray(0, IV_BYTES));
      decipher.setAAD(Buffer.from(where));
      decipher.setAuthTag(bytes.subarray(IV_BYTES, IV_BYTES + TAG_BYTES));
      try {
        const plain = Buffer.concat([decipher.update(bytes.subarray(IV_BYTES + TAG_BYTES)), decipher.final()]).toString('utf8');
        known?.set(`${where}\0${plain}`, value);
        return plain;
      } catch {
        return undefined;
      }
    },
  };
}
