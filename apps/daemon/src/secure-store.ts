// Aux's native secure store (the host's `secure-save`, `secure-read` and `secure-clear` commands), and the file that stands
// in for it outside Aux. MCP OAuth (mcp/oauth.ts), sign-in custody, Sync keys, channel and remote secrets keep their values here.
import {readFileSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import type {Daemon} from './daemon.ts';
import {nativeBinding, nativeHostFunction} from './native.ts';
import {assertSecureKey, MAX_SECURE_VALUE, SECURE_STORE_FAILED} from './secure-families.ts';

/** A logical key's value in the secure store: a JSON string, or nothing. */
export type SecureStore = {read(key: string): string | undefined; save(key: string, data: string): void; clear(key: string): void};

/** The native host's secure store: synchronous commands whose reply is JSON, an `error` string being a failure. */
export function nativeSecureStore(run: (command: string, json: string) => string): SecureStore {
  const call = (command: string, input: object) => {
    const reply = JSON.parse(run(command, JSON.stringify(input))) as {error?: unknown; data?: unknown};
    if (typeof reply.error === 'string') {
      // Whatever else the native reply carries (a status, a code) stays on the error, so a log can name the case.
      const {error, data: _data, ...rest} = reply as {error: string; data?: unknown} & Record<string, unknown>;
      throw Object.assign(new Error(error), {name: 'AuxSecureStoreError', command, ...Object.keys(rest).length ? {detail: rest} : {}});
    }
    return reply;
  };
  return {
    read: key => {
      const {data} = call('secure-read', {key});
      return typeof data === 'string' ? data : undefined;
    },
    save: (key, data) => void call('secure-save', {key, data}),
    clear: key => void call('secure-clear', {key}),
  };
}

/** Outside Aux (tests, a daemon started by hand) there is no native store: the same keys in one file only the user can read,
 * refused as the native refuses them (src/secure-families.ts): a key outside the families, or a value over 16,384 bytes. */
export function fileSecureStore(file: string): SecureStore {
  const all = (): Record<string, string> => {
    try {
      const parsed: unknown = JSON.parse(readFileSync(file, 'utf8'));
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('Invalid secure store.');
      return parsed as Record<string, string>;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {};
      throw new Error(SECURE_STORE_FAILED);
    }
  };
  const write = (values: Record<string, string>) => writeFileSync(file, JSON.stringify(values), {mode: 0o600});
  const fits = (data: string) => {
    if (Buffer.byteLength(data) > MAX_SECURE_VALUE) throw new Error(SECURE_STORE_FAILED);
    return data;
  };
  return {
    read: key => {
      assertSecureKey(key);
      const data = all()[key];
      return data === undefined ? undefined : fits(data);
    },
    save: (key, data) => {
      assertSecureKey(key);
      write({...all(), [key]: fits(data)});
    },
    clear: key => {
      assertSecureKey(key);
      const values = all();
      if (Object.hasOwn(values, key)) {
        delete values[key];
        write(values);
      }
    },
  };
}

export const STAND_IN_SECRETS_FILE = 'secure-store.json';
export function daemonSecureStore(daemon: Daemon): SecureStore {
  const binding = nativeBinding();
  return binding ? nativeSecureStore((command, json) => nativeHostFunction<(command: string, json: string) => string>(binding, 'run')(command, json))
    : fileSecureStore(path.join(daemon.config.controlHome, STAND_IN_SECRETS_FILE));
}
