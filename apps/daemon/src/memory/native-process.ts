import {Writable} from 'node:stream';
import {nativeBinding} from '../native.ts';
import type {Launched} from '../tools/shell.ts';

type Binding = Record<string, unknown>;
type NativeHandle = {write(bytes: Uint8Array): unknown; endInput(): unknown; kill(signal: string): unknown; close(): unknown};
type NativeCreate = (accountId: number, onEvent: (kind: string, value: unknown) => void) => NativeHandle;

/** A helper started by the native host: `close()` is its orderly end, which needs no shutdown request or SIGKILL. */
export interface NativeLaunched extends Launched {
  close(): void;
}
export interface NativeMemoryHost {
  start(accountId: number, io: {onStdout(chunk: Buffer): void; onStderr(chunk: Buffer): void}): NativeLaunched;
}

const plain = (binding: Binding, name: string) => {
  const descriptor = Object.getOwnPropertyDescriptor(binding, name);
  return descriptor && 'value' in descriptor && !descriptor.writable && !descriptor.configurable ? descriptor : undefined;
};

/** The packaged path, when this is the Mac app in ordinary native mode (`supervisedTasksEnabled` a plain `false`);
 * otherwise undefined, and the helper is started from its files (1.4). */
export function nativeMemoryHost(binding: Binding | undefined = nativeBinding(), platform = process.platform): NativeMemoryHost | undefined {
  if (!binding || platform !== 'darwin' || plain(binding, 'supervisedTasksEnabled')?.value !== false) return undefined;
  return {start: (accountId, io) => startNative(binding, accountId, io)};
}

function startNative(binding: Binding, accountId: number, {onStdout, onStderr}: {onStdout(chunk: Buffer): void; onStderr(chunk: Buffer): void}): NativeLaunched {
  const tasks = plain(binding, 'supervisedTasksEnabled'), create = plain(binding, 'createAccountMemoryProcess');
  if (!tasks || !create) throw new Error('Native memory capability unavailable');
  if (tasks.value !== false) throw new Error('Finite memory helper requires ordinary native mode');
  if (typeof create.value !== 'function' || !Number.isSafeInteger(accountId) || accountId < 0) throw new Error('Native registered memory account unavailable');
  let settle!: (result: {exitCode: number | null; signal: string | null}) => void, fail!: (error: Error) => void;
  // The first of `error` and `close` ends it: a helper that could not start may report only the error.
  const done = new Promise<{exitCode: number | null; signal: string | null}>((resolve, reject) => { settle = resolve; fail = reject; });
  const bytes = (value: unknown) => Buffer.from(value as Uint8Array);
  // Whatever the native call throws (an account it does not know, a broken pin) reaches the caller as it is.
  const handle = (create.value as NativeCreate).call(binding, accountId, (kind, value) => {
    if (kind === 'stdout') onStdout(bytes(value));
    else if (kind === 'stderr') onStderr(bytes(value));
    else if (kind === 'error') fail(new Error(String(value)));
    else if (kind === 'close') {
      const {code = null, signal = null} = (value ?? {}) as {code?: number | null; signal?: string | null};
      settle({exitCode: code, signal});
    }
  });
  const stdin = new Writable({
    write(chunk: Buffer, _encoding, callback) {
      Promise.resolve().then(() => handle.write(chunk)).then(() => callback(), error => callback(error as Error));
    },
    final(callback) {
      Promise.resolve().then(() => handle.endInput()).then(() => callback(), error => callback(error as Error));
    },
  });
  return {
    done,
    kill: signal => void handle.kill(signal),
    stdin,
    close: () => { void Promise.resolve(handle.close()).catch(() => undefined); },
  };
}
