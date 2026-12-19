import type {AuxEvent} from './events.ts';
import {createFailures} from '../sync/retry.ts';

export const DEBOUNCE_MS = 250;
export const REFRESH_BACKOFF = {firstMs: 30_000, capMs: 60_000, jitter: 1};
/** On ready, the keys refreshed: each a minute after its last refresh at the soonest, plus 5 to 30 s. */
const READY_KEYS = ['account', 'devices', 'sync'];

type Refresh = (accountId: number, event: AuxEvent) => Promise<unknown>;
type Log = (message: string, fields: Record<string, unknown>) => void;
type Entry = {timer?: (() => void) | undefined; running?: boolean; again?: boolean; last?: number; event?: AuxEvent};

export function createRefreshKeys({timer, isClosing, handler, warn, info, now = Date.now, random = Math.random}: {
  timer(fire: () => void, ms: number): () => void;
  isClosing(): boolean;
  /** What refreshes `key`, looked up when it runs. */
  handler(key: string): Refresh | undefined;
  warn: Log;
  info: Log;
  now?: () => number;
  random?: () => number;
}) {
  const failures = createFailures({name: '[Events] Cache refresh', backoff: REFRESH_BACKOFF, warn, info, random});
  const state = new Map<string, Entry>();
  const entryOf = (id: string) => state.get(id) ?? state.set(id, {}).get(id)!;

  const schedule = (accountId: number, key: string, event: AuxEvent, ms: number) => {
    const id = `${accountId}:${key}`, entry = entryOf(id);
    entry.event = event;
    if (entry.running) return void (entry.again = true);
    const wait = failures.wait(id);
    if (wait && entry.timer) return;
    entry.timer?.();
    entry.timer = timer(() => void run(accountId, key), Math.max(ms, wait));
  };

  const run = async (accountId: number, key: string) => {
    const id = `${accountId}:${key}`, entry = entryOf(id), refresh = handler(key);
    entry.timer = undefined;
    if (!refresh) return;
    entry.running = true;
    let isFailed = false;
    try {
      await refresh(accountId, entry.event!);
      entry.last = now();
      failures.succeeded(id, {accountId, key});
    } catch (error) {
      isFailed = true;
      failures.failed(id, error instanceof Error ? error.message : String(error), {accountId, key});
    } finally {
      entry.running = false;
    }
    const isAgain = entry.again === true;
    entry.again = false;
    // A failed key's next try waits its back-off (schedule takes the longer of the two).
    if ((isFailed || isAgain) && !isClosing()) schedule(accountId, key, entry.event!, DEBOUNCE_MS);
  };

  return {
    event(accountId: number, key: string, event: AuxEvent) {
      schedule(accountId, key, event, DEBOUNCE_MS);
    },
    /** The account's poll is ready (again): its failing keys try at once, then the account, its devices and sync. */
    ready(accountId: number) {
      for (const id of failures.signal(id => id.startsWith(`${accountId}:`))) {
        const entry = entryOf(id);
        if (!entry.running && entry.event) schedule(accountId, id.slice(id.indexOf(':') + 1), entry.event, DEBOUNCE_MS);
      }
      for (const key of READY_KEYS) {
        const entry = state.get(`${accountId}:${key}`);
        if (entry?.timer || entry?.running) continue;
        const left = Math.max(0, 60_000 - (now() - (entry?.last ?? 0)));
        schedule(accountId, key, {type: `${key}.ready`}, left + 5000 + random() * 25_000);
      }
    },
  };
}
