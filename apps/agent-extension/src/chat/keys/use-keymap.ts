// The account's coding keymap on a page (keymap.ts): read once per daemon client, and again whenever Settings or the agent
// changes `codingShortcuts`, which the daemon announces as `settings:changed`.
import {useSyncExternalStore} from 'react';
import type {Daemon} from '../../platform/daemon.ts';
import {eventBus} from '../../platform/event-bus.ts';
import {slice, type Slice} from '../../platform/slice.ts';
import {keymapOf, KEYMAP_SETTING, overridesOf, type Keymap} from './keymap.ts';

const DEFAULTS = keymapOf({});
const kept = new WeakMap<Daemon, Slice<Keymap>>();
let latest: Keymap = DEFAULTS;

/** The keymap last read on this page (a page shows one account), for a key handler outside React: the terminal's. */
export const currentKeymap = (): Keymap => latest;

// The keymap is read, and its changes heard, only while something on the page shows or uses it: the last to leave
// unsubscribes, so a page (or a test) that stops using it holds no event stream open.
function keymapSlice(daemon: Daemon): Slice<Keymap> {
  const known = kept.get(daemon);
  if (known) return known;
  const keymap = slice<Keymap>(DEFAULTS);
  let accountId: number | undefined;
  let users = 0;
  let stop: (() => void) | undefined;
  const load = () => void daemon.binding()
    .then(binding => daemon.query('settings.get', {accountId: (accountId = binding.accountId), key: KEYMAP_SETTING}))
    .then(value => keymap.set((latest = keymapOf(overridesOf(value)))), () => {});
  const shared: Slice<Keymap> = {
    get: keymap.get,
    subscribe(listener) {
      const off = keymap.subscribe(listener);
      if (users++ === 0) {
        load();
        stop = eventBus(daemon)(['settings:changed'], ({data}) => (data.accountId === accountId && data.key === KEYMAP_SETTING ? load() : undefined), load);
      }
      return () => {
        off();
        if (--users === 0) stop?.();
      };
    },
  };
  kept.set(daemon, shared);
  return shared;
}

const none = () => () => {};
const defaults = () => DEFAULTS;

/** The keymap; the defaults until it is read, and where the page has no daemon. */
export function useKeymap(daemon: Daemon | undefined): Keymap {
  const keymap = daemon ? keymapSlice(daemon) : undefined;
  return useSyncExternalStore(keymap?.subscribe ?? none, keymap?.get ?? defaults);
}
