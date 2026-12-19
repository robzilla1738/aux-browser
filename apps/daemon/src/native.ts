import {ConfigError} from './config.ts';

type Binding = Record<string, unknown>;

/** The binding, or undefined outside Aux (tests, a daemon started by hand). */
export function nativeBinding(): Binding | undefined {
  const linked = (process as unknown as {_linkedBinding?: (name: string) => Binding})._linkedBinding;
  if (typeof linked !== 'function') return undefined;
  try {
    return linked.call(process, 'aux_owned_native');
  } catch {
    return undefined;
  }
}

/** `run` or `withAccountRegistryLock`: an own property whose descriptor's value is a function, nothing more (the real
 * host's may be writable or configurable). Called detached from the binding, as today's daemon calls it. */
export function nativeHostFunction<F extends (...args: never[]) => unknown>(binding: Binding, name: 'run' | 'withAccountRegistryLock'): F {
  const value = Object.getOwnPropertyDescriptor(binding, name)?.value as unknown;
  if (typeof value !== 'function') throw new ConfigError(`The native host's ${name} is missing or has been replaced`);
  return value as F;
}

/** Any other function member: an own data property whose value is a function, neither writable nor configurable, called
 * on the binding. Missing, an accessor, writable or configurable is refused as replaced, with the reader's `refusal`. */
export function nativeFunction<F extends (...args: never[]) => unknown>(binding: Binding, name: string, refusal = `The native host's ${name} is missing or has been replaced`): F {
  const descriptor = Object.getOwnPropertyDescriptor(binding, name);
  if (!descriptor || !('value' in descriptor) || descriptor.writable || descriptor.configurable || typeof descriptor.value !== 'function') throw new ConfigError(refusal);
  return (descriptor.value as F).bind(binding) as F;
}

export function ordinaryNativeMode(binding: Binding | undefined = nativeBinding()): boolean {
  const descriptor = binding && Object.getOwnPropertyDescriptor(binding, 'supervisedTasksEnabled');
  return !!descriptor && 'value' in descriptor && !descriptor.writable && !descriptor.configurable && descriptor.value === false;
}

export type RegistryPublication = {validate(bytes: Buffer): void; finish(bytes: Buffer): void};
const PUBLICATION_UNAVAILABLE = 'Native memory/account publication coordination unavailable';
export function nativeRegistryPublication(binding: Binding | undefined = nativeBinding()): RegistryPublication | undefined {
  if (!binding || !ordinaryNativeMode(binding)) return undefined;
  const call = (name: string) => (bytes: Buffer) => void nativeFunction<(bytes: Buffer) => unknown>(binding, name, PUBLICATION_UNAVAILABLE)(bytes);
  return {validate: call('validateMemoryRegistryTarget'), finish: call('finishMemoryRegistryTarget')};
}

export type RegistryLock = <T>(fn: () => T) => T;

export function nativeRegistryLock(binding: Binding | null | undefined = nativeBinding()): RegistryLock | undefined {
  if (!binding) return undefined;
  const lock = nativeHostFunction<(fn: () => unknown) => unknown>(binding, 'withAccountRegistryLock');
  return <T>(fn: () => T) => lock(fn) as T;
}
