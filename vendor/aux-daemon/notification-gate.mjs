/* See THIRD_PARTY.md for applicable source credits. */
export function createNotificationGate() {
  // The newest completion already notified, or deliberately skipped.
  const handled = new Map();
  const skip = (key, at) => {
    if (at !== null && at > (handled.get(key) ?? -Infinity)) handled.set(key, at);
  };
  return {
    /** `prior` and `next`: {attention: request key or null, settled, completedAt or null}. */
    observe(key, prior, next, {archived = false, quiet = false} = {}) {
      if (!prior || archived || quiet) skip(key, next.completedAt);
      if (!prior || archived) return null;
      if (next.attention && next.attention !== prior.attention) return 'input';
      const at = next.completedAt;
      if (!next.settled || at === null || at <= (handled.get(key) ?? -Infinity)) return null;
      handled.set(key, at);
      return 'completion';
    },
    /** Forgets chats no longer kept. */
    retain(keys) {
      for (const key of handled.keys()) if (!keys.has(key)) handled.delete(key);
    },
    clear() { handled.clear(); },
  };
}
