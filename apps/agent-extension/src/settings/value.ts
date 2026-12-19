import {slice, type Slice} from '../platform/slice.ts';
import {messageOf, type Toaster} from './toasts.ts';

export type ValueState<Value> = {value: Value | undefined; isLoaded: boolean; isSaving: boolean};
export type Setting<Value> = {state: Slice<ValueState<Value>>; load(): Promise<void>; set(next: Value): Promise<void>};

export type SettingOptions<Value> = {
  read(): Promise<Value>;
  write(next: Value): Promise<unknown>;
  toaster: Toaster;
  /** Shown when the failure carries no message of its own; a row without one fails silently, as its spec says. */
  failure?: string;
  /** The control moves at once and goes back on failure; otherwise it shows the new value once it is saved. */
  movesAtOnce?: boolean;
  /** A slider can keep moving during a write. Persist its latest value once the write finishes. */
  whileSaving?: 'keep-latest';
  /** What a save leaves cached: the written value, or the setting read again. */
  after?: 'written' | 'read-again';
};

export function createSetting<Value>({read, write, toaster, failure, movesAtOnce = false, whileSaving, after = 'written'}: SettingOptions<Value>): Setting<Value> {
  const state = slice<ValueState<Value>>({value: undefined, isLoaded: false, isSaving: false});
  let revision = 0;
  let pending: {value: Value} | undefined;
  const change = (next: Partial<ValueState<Value>>) => state.set({...state.get(), ...next});
  return {
    state,
    async load() {
      if (state.get().isSaving) return;
      const request = ++revision;
      try {
        const value = await read();
        if (request === revision) change({value, isLoaded: true});
      } catch (error) {
        if (request === revision && failure) toaster.show({kind: 'error', title: messageOf(error) || failure});
      }
    },
    async set(next) {
      const {value, isSaving} = state.get();
      if (isSaving) {
        if (whileSaving === 'keep-latest') {
          pending = {value: next};
          if (movesAtOnce) change({value: next});
        }
        return;
      }
      ++revision;
      change({isSaving: true, ...(movesAtOnce ? {value: next} : {})});
      let saved = value;
      let request: {value: Value} | undefined = {value: next};
      while (request) {
        try {
          await write(request.value);
          saved = after === 'read-again' ? await read() : request.value;
        } catch (error) {
          if (failure && !pending) toaster.show({kind: 'error', title: messageOf(error) || failure});
        }
        request = pending;
        pending = undefined;
      }
      change({value: saved, isSaving: false});
    },
  };
}
