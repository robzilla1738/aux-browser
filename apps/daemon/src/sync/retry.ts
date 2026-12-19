// Repeated failures of background sync work (agent file passes, the event cache refreshes): each automatic try after a
// failure waits longer, doubling from `firstMs` to `capMs`, and the log gets one line per change of state, not one per
// try. A success clears the key; a real signal (the network back, a sign-in, Sync now) lets the next try go at once.

export type Backoff = {firstMs: number; capMs: number; /** Up to this share of the wait is added at random. */ jitter?: number};
type Log = (message: string, fields: Record<string, unknown>) => void;

/** The tries after which a key that is still failing is logged again: 10, 100, 1000, … */
const isMilestone = (tries: number) => tries >= 10 && /^10*$/.test(String(tries));

export function createFailures({name, backoff, warn, info, random = Math.random}: {name: string; backoff: Backoff; warn: Log; info: Log; random?: () => number}) {
  const byKey = new Map<string, {tries: number; reason: string; isSignalled: boolean}>();
  const waitAfter = (tries: number) => {
    const base = Math.min(backoff.firstMs * 2 ** (tries - 1), backoff.capMs);
    return Math.round(base * (1 + (backoff.jitter ?? 0) * random()));
  };
  return {
    /** How long the next automatic try must wait: 0 when the key is not failing or a signal came. */
    wait(key: string): number {
      const failing = byKey.get(key);
      return !failing || failing.isSignalled ? 0 : waitAfter(failing.tries);
    },
    isFailing: (key: string) => byKey.has(key),
    /** A try failed: logged when it starts failing, when the reason changes, and at 10, 100, 1000 tries. Answers the wait. */
    failed(key: string, reason: string, fields: Record<string, unknown> = {}): number {
      const failing = byKey.get(key) ?? {tries: 0, reason: '', isSignalled: false};
      byKey.set(key, failing);
      failing.tries++;
      failing.isSignalled = false;
      if (failing.tries === 1 || failing.reason !== reason) warn(`${name} failing`, {...fields, tries: failing.tries, reason});
      else if (isMilestone(failing.tries)) warn(`${name} still failing`, {...fields, tries: failing.tries, reason});
      failing.reason = reason;
      return waitAfter(failing.tries);
    },
    succeeded(key: string, fields: Record<string, unknown> = {}) {
      const failing = byKey.get(key);
      if (!failing) return;
      byKey.delete(key);
      info(`${name} recovered`, {...fields, tries: failing.tries});
    },
    /** A real signal: the next try of each failing key matching `matches` goes at once. Answers those keys. */
    signal(matches: (key: string) => boolean = () => true): string[] {
      const keys = [...byKey].filter(([key]) => matches(key)).map(([key, failing]) => (failing.isSignalled = true, key));
      return keys;
    },
  };
}
