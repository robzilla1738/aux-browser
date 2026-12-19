import type {Daemon} from '../platform/daemon.ts';
import type {Subscribe} from '../platform/event-bus.ts';
import {slice, type Slice} from '../platform/slice.ts';
import {messageOf, type Toaster} from './toasts.ts';
import {t} from '../strings/t.ts';

export type Settings = Record<string, unknown>;
export type DaemonSettings = {
  settings: Slice<Settings | undefined>;
  /** The keys being written. */
  pending: Slice<ReadonlySet<string>>;
  load(): Promise<void>;
  /** A key's whole value: a scalar, or a value made anew (a model chosen). */
  set(key: string, value: unknown): Promise<boolean>;
  /** Only the named fields of an object key; the rest stay as the daemon holds them. */
  patch(key: string, fields: Settings): Promise<boolean>;
  /** A procedure of its own that writes `key` and replies as `set` does, with the key pending meanwhile. */
  change(key: string, send: (accountId: number) => Promise<unknown>): Promise<boolean>;
  /** A procedure of its own replied with the whole settings: they replace the cached ones. */
  replace(next: Settings): void;
};

type Reply = {settings: Settings; warnings?: string[]};

export function createDaemonSettings(daemon: Daemon, toaster: Toaster, cacheLasso?: (accountId: number, value: unknown) => Promise<void>, subscribe?: Subscribe): DaemonSettings {
  const settings = slice<Settings | undefined>(undefined);
  const pending = slice<ReadonlySet<string>>(new Set());
  const cache = (accountId: number, value: unknown) => {
    void cacheLasso?.(accountId, value).catch(failure => console.warn('Could not refresh Lasso settings on open pages.', failure));
  };
  // A key stays pending until its last write has answered, not its first.
  const writing = new Map<string, number>();
  const mark = (key: string, change: 1 | -1) => {
    const count = (writing.get(key) ?? 0) + change;
    if (count) writing.set(key, count);
    else writing.delete(key);
    pending.set(new Set(writing.keys()));
  };
  // Each read and write is numbered as it starts. An answer is shown only when nothing that started after it has been
  // shown already: a read that began before a write's reply never puts the older settings back. One that is passed over is
  // read again, so the cache always ends on a read that started after the last change.
  let started = 0, shown = 0;
  const show = (at: number, next: Settings) => {
    if (at < shown) return false;
    shown = at;
    settings.set(next);
    return true;
  };

  let reading: Promise<void> | undefined, queued: Promise<void> | undefined, stopWatching: (() => void) | undefined, boundAccount: number | undefined;
  const read = async () => {
    const at = ++started;
    const {accountId} = await daemon.binding();
    boundAccount = accountId;
    watch();
    const reply = (await daemon.query('settings.getAll', {accountId})) as Settings;
    if (!show(at, reply)) return void load().catch(() => {});
    cache(accountId, reply.lasso ?? {});
  };
  /** Reads the settings; a call while a read is on its way gets one more that starts after it, shared by every caller meanwhile. */
  const load = (): Promise<void> => {
    if (!reading) return (reading = read().finally(() => (reading = undefined)));
    return (queued ??= reading.catch(() => {}).then(() => {
      queued = undefined;
      return load();
    }));
  };
  /** Once the settings are read, every change to this account's settings, from anywhere, reads them again, and so does
   * each confirmed connection of the stream: the first one covers a change between the first read and the subscription. */
  const watch = () => {
    const again = () => void load().catch(() => {});
    stopWatching ??= subscribe?.(['settings:changed'], ({data}) => (data.accountId === boundAccount ? again() : undefined), undefined, again);
  };

  const write = async (key: string, send: (accountId: number) => Promise<unknown>) => {
    mark(key, 1);
    try {
      const at = ++started;
      const {accountId} = await daemon.binding();
      const reply = (await send(accountId)) as Reply;
      if (!show(at, reply.settings)) void load().catch(() => {});
      else if (key === 'lasso') cache(accountId, reply.settings.lasso ?? {});
      for (const warning of reply.warnings ?? []) toaster.show({kind: 'warning', title: warning});
      return true;
    } catch (error) {
      toaster.show({kind: 'error', title: messageOf(error) || t('Could not update this setting.')});
      return false;
    } finally {
      mark(key, -1);
    }
  };

  return {
    settings,
    pending,
    replace: next => void show(++started, next),
    load,
    change: write,
    set: (key, value) => write(key, accountId => daemon.mutate('settings.set', {accountId, key, value})),
    patch: (key, patch) => write(key, accountId => daemon.mutate('settings.patch', {accountId, key, patch})),
  };
}

/** The fields of `after` that are not the very values of `before`: what a page's edit of an object setting changed, for `patch`. */
export const changedFields = <Value extends object>(before: Value, after: Value): Settings =>
  Object.fromEntries(Object.entries(after).filter(([field, value]) => value !== (before as Settings)[field]));
