import type {ManagedProducers} from './producers.ts';

export const IDLE_TAB_RETRY_MS = 30_000;
const CHANGE_DEBOUNCE_MS = 50;
const MAX_TIMEOUT_MS = 2_147_483_647;

/** Owns a single managed deadline. Work may be requested during a scan, including by
 * browser reconciliation, but scans never overlap. Infinity means nothing is due. */
export function scheduleIdleTabs({timer, stopping, scan, now = Date.now}: {
  timer: ManagedProducers['timer'];
  stopping(): boolean;
  scan(): Promise<number>;
  now?(): number;
}) {
  let nextCheck = Infinity;
  let cancel: (() => void) | undefined;
  let active: Promise<void> | undefined;
  let requested = false;

  function arm(at: number) {
    if (stopping() || at >= nextCheck) return;
    cancel?.();
    nextCheck = at;
    cancel = timer(() => {
      nextCheck = Infinity;
      cancel = undefined;
      return flush();
    }, Math.min(MAX_TIMEOUT_MS, Math.max(0, at - now())));
  }

  async function drain() {
    while (requested && !stopping()) {
      requested = false;
      let next = now() + IDLE_TAB_RETRY_MS;
      try {
        next = await scan();
      } finally {
        arm(next);
      }
    }
  }

  function flush() {
    if (stopping()) return Promise.resolve();
    requested = true;
    return active ??= drain().finally(() => { active = undefined; });
  }

  return {flush, changed: () => arm(now() + CHANGE_DEBOUNCE_MS)};
}
