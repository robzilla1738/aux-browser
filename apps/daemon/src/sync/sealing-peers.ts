export const SEALING_RECHECK_MS = 6 * 60 * 60_000;

export function sealingPeers({ask, now = Date.now, everyMs = SEALING_RECHECK_MS}: {ask(accountId: number): Promise<{othersSeal?: unknown} | null>; now?: () => number; everyMs?: number}) {
  const known = new Map<number, {value: boolean; at: number}>(), asking = new Map<number, Promise<boolean>>();
  return {
    othersSeal(accountId: number): Promise<boolean> {
      const held = known.get(accountId);
      if (held && now() - held.at < everyMs) return Promise.resolve(held.value);
      let running = asking.get(accountId);
      if (!running) asking.set(accountId, running = ask(accountId).then(reply => reply?.othersSeal === true, () => false).then(value => {
        known.set(accountId, {value, at: now()});
        return value;
      }).finally(() => asking.delete(accountId)));
      return running;
    },
    /** The account's devices changed: its next question asks the service. */
    changed: (accountId: number) => void known.delete(accountId),
  };
}
