import {EventEmitter} from 'node:events';
import {Readable, Writable} from 'node:stream';
import {nativeBinding, ordinaryNativeMode} from '../native.ts';

type Binding = Record<string, unknown>;
type NativeHandle = {write(bytes: Uint8Array): unknown; endInput(): unknown; kill(signal: string): unknown; close(): unknown};
type NativeCreate = (accountId: number, expected: Buffer, callback: (kind: string, value: unknown) => void, role?: 'actuator') => NativeHandle;
export type ComputerUseRole = undefined | 'actuator';

export const OUTPUT_LIMIT_BYTES = 64 * 1024 * 1024;
export const COMPUTER_USE_TEXT = Object.freeze({
  accountChanged: 'The originating Computer Use account changed.',
  oneBinding: 'Computer Use requires one explicit account profile binding.',
  unknownRole: 'Unknown Computer Use process role.',
  unavailable: 'The native Computer Use account owner is unavailable or closing.',
  overflow: 'Computer Use output exceeded its bounded pipe buffer.',
  otherOwner: 'The Computer Use actor belongs to another account or Space.',
});

export function computerUseFactory(binding: Binding | undefined = nativeBinding(), platform: string = process.platform): {binding: Binding; create: NativeCreate} | null {
  if (platform !== 'darwin' || !binding || !ordinaryNativeMode(binding)) return null;
  const descriptor = Object.getOwnPropertyDescriptor(binding, 'createAccountComputerUseProcess');
  if (!descriptor || !('value' in descriptor) || descriptor.writable || descriptor.configurable || typeof descriptor.value !== 'function') return null;
  return {binding, create: descriptor.value as NativeCreate};
}

export type Owner = {id: number; createdAt: number; profileId?: string | undefined};
export type OwnerIdentity = {id: number; createdAt: number; profileId: string; expected: Buffer; identity: string};
export interface ComputerUseProcess extends EventEmitter {
  pid: number | undefined;
  stdout: Readable;
  stderr: Readable;
  stdin: Writable;
  kill(signal?: string): void;
  auxClose(): void;
  auxAssertOwner(expected: Partial<OwnerIdentity>): void;
}

export interface BridgeDeps {
  factory(): ReturnType<typeof computerUseFactory>;
  accounts: {getAccount(id: number): {id: number; createdAt: number; isInstallationAccount?: boolean} | undefined;
    getAll(): {profileAccountBindings: Record<string, {accountId: number; profileId: string; profileIndex?: number; profilePath?: string}>}};
  /** The account's installation flag, when the registry keeps it elsewhere. */
  isInstallationAccount?(accountId: number): boolean;
  selectedIdentity(accountId: number, profileId: string): unknown;
  /** The account's external owner: suspended (being signed out), and its epoch (1a). */
  externalOwner(accountId: number): {suspended: boolean; epoch: number | string};
  /** The productivity account guard for (account, profile): `assert` throws once it no longer holds (1a). */
  guard(accountId: number, profileId: string, controller: AbortController): {assert(): void; dispose(): void};
}

export function createComputerUseBridge(deps: BridgeDeps) {
  const live = new Set<ComputerUseProcess>();
  let closing = false;

  function identity(owner: Owner): OwnerIdentity {
    const account = deps.accounts.getAccount(owner.id);
    if (!account || account.createdAt !== owner.createdAt || deps.externalOwner(owner.id).suspended) throw new Error(COMPUTER_USE_TEXT.accountChanged);
    const bindings = Object.values(deps.accounts.getAll().profileAccountBindings).filter(binding => binding.accountId === owner.id);
    const installation = deps.isInstallationAccount?.(owner.id) ?? account.isInstallationAccount === true;
    const chosen = owner.profileId ? bindings.filter(binding => binding.profileId === owner.profileId)
      : installation ? bindings.filter(binding => binding.profileIndex === 0 && !!binding.profilePath && binding.profilePath.split('/').filter(Boolean).at(-1) === 'Default')
        : bindings.length === 1 ? bindings : [];
    if (chosen.length !== 1) throw new Error(COMPUTER_USE_TEXT.oneBinding);
    const profileId = chosen[0]!.profileId, expected = Buffer.from(JSON.stringify(deps.selectedIdentity(owner.id, profileId)));
    return {id: owner.id, createdAt: owner.createdAt, profileId, expected, identity: JSON.stringify([expected.toString('utf8'), deps.externalOwner(owner.id).epoch])};
  }

  function process_(owner: OwnerIdentity, role: ComputerUseRole = undefined): ComputerUseProcess {
    if (role !== undefined && role !== 'actuator') throw new Error(COMPUTER_USE_TEXT.unknownRole);
    const factory = deps.factory();
    let fresh: OwnerIdentity | undefined;
    try {
      fresh = identity(owner);
    } catch {
      fresh = undefined;
    }
    if (!factory || closing || !fresh || fresh.identity !== owner.identity) throw new Error(COMPUTER_USE_TEXT.unavailable);
    const controller = new AbortController(), guard = deps.guard(owner.id, owner.profileId, controller);
    const child = new EventEmitter() as ComputerUseProcess;
    const stdout = new Readable({read() {}}), stderr = new Readable({read() {}});
    let handle: NativeHandle | undefined, closed = false;
    const push = (stream: Readable, value: unknown) => {
      stream.push(Buffer.isBuffer(value) ? value : Buffer.from(value as Uint8Array));
      if (stream.readableLength > OUTPUT_LIMIT_BYTES) {
        child.kill('SIGTERM');
        child.emit('error', new Error(COMPUTER_USE_TEXT.overflow));
      }
    };
    const heard = (answer: unknown) => {
      if (answer instanceof Promise) answer.catch(error => { if (child.listenerCount('error')) child.emit('error', error); });
    };
    const settled = (answer: unknown, done: (error?: Error | null) => void) => {
      if (answer instanceof Promise) answer.then(() => done(), error => done(error as Error));
      else done();
    };
    const callback = (kind: string, value: unknown) => {
      if (kind === 'stdout') push(stdout, value);
      else if (kind === 'stderr') push(stderr, value);
      else if (kind === 'stdoutEnd') stdout.push(null);
      else if (kind === 'stderrEnd') stderr.push(null);
      else if (kind === 'spawn') {
        child.pid = Number(value);
        child.emit('spawn');
      } else if (kind === 'error') child.emit('error', new Error(String(value)));
      else if (kind === 'close') {
        if (closed) return;
        closed = true;
        live.delete(child);
        guard.dispose();
        if (!stdout.readableEnded) stdout.push(null);
        if (!stderr.readableEnded) stderr.push(null);
        const {code = null, signal = null} = (value ?? {}) as {code?: number | null; signal?: string | null};
        child.emit('exit', code, signal);
        child.emit('close', code, signal);
      }
    };
    Object.assign(child, {
      pid: undefined, stdout, stderr,
      stdin: new Writable({
        write(chunk: Buffer, _encoding, done) {
          try {
            guard.assert();
            settled(handle!.write(chunk), done);
          } catch (error) {
            done(error as Error);
          }
        },
        final(done) {
          try {
            settled(handle!.endInput(), done);
          } catch (error) {
            done(error as Error);
          }
        },
      }).on('error', error => {
        // A refused write is the process's error for whoever listens; unheard, it must not become an uncaught exception.
        if (child.listenerCount('error')) child.emit('error', error);
      }),
      kill: (signal = 'SIGTERM') => void heard(handle?.kill(signal)),
      auxClose: () => void heard(handle?.close()),
      auxAssertOwner(expected: Partial<OwnerIdentity>) {
        const same = expected.id === owner.id && expected.createdAt === owner.createdAt && (expected.profileId === undefined || expected.profileId === owner.profileId)
          && (expected.identity === undefined || expected.identity === owner.identity);
        if (!same) throw new Error(COMPUTER_USE_TEXT.otherOwner);
        guard.assert();
      },
    });
    controller.signal.addEventListener('abort', () => child.kill('SIGTERM'), {once: true});
    try {
      handle = role === 'actuator' ? factory.create.call(factory.binding, owner.id, owner.expected, callback, 'actuator') : factory.create.call(factory.binding, owner.id, owner.expected, callback);
    } catch (error) {
      guard.dispose();
      throw error;
    }
    live.add(child);
    return child;
  }

  return {
    identity,
    process: process_,
    get closing() { return closing; },
    async closeAll() {
      closing = true;
      await Promise.allSettled([...live].map(child => new Promise<void>(resolve => {
        child.once('close', () => resolve());
        child.auxClose();
      })));
    },
  };
}
export type ComputerUseBridge = ReturnType<typeof createComputerUseBridge>;
