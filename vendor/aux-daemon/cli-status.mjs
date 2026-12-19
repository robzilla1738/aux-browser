export const CLI_STATUS_LIMIT = 256;
const PARTS = Object.freeze(['retry', 'limits', 'context', 'title', 'runtime', 'suggestion']);

export function createCliStatus({limit = CLI_STATUS_LIMIT, now = Date.now} = {}) {
  const chats = new Map(), listeners = new Set();
  return {
    /** One change from watchStatus; the chat's status after it, or null for a change with no chat. */
    take(change) {
      if (!change?.sessionId) return null;
      const current = chats.get(change.sessionId);
      const prior = current && (!change.provider || change.provider === current.provider)
        ? current : {provider: null, retry: null, limits: null, context: null, title: null};
      const next = {...prior, provider: change.provider ?? prior.provider, updatedAt: new Date(now()).toISOString()};
      for (const part of PARTS) if (Object.hasOwn(change, part)) next[part] = change[part] ?? null;
      chats.delete(change.sessionId);
      chats.set(change.sessionId, Object.freeze(next));
      for (const key of chats.keys()) {
        if (chats.size <= limit) break;
        chats.delete(key);
      }
      const status = chats.get(change.sessionId);
      for (const listener of listeners) try { listener(change.sessionId, status); } catch {}
      return status;
    },
    get: sessionId => chats.get(sessionId) ?? null,
    recent: () => [...chats],
    /** Hears (sessionId, status) after each change; returns the way to stop. */
    watch(listener) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
  };
}

/** The daemon's one: the provider-CLI runtime fills it, the chat streams and the chats namespace read it. */
export const cliStatus = createCliStatus();
