
export type SessionApi = {
  createSession(): Promise<{sessionId: string} | string>;
  notifySessionStarted(id: string): Promise<unknown>;
  stopAutocomplete(id: string, clearResult: boolean): Promise<unknown>;
  notifySessionAbandoned(id: string): Promise<unknown>;
  destroySession(id: string): Promise<unknown>;
};

const FIRST_RETRY_MS = 250;
const LONGEST_RETRY_MS = 10_000;

export function createSessions(api: SessionApi, later: (run: () => void, ms: number) => unknown, onReady: (id: string) => void = () => {}) {
  let id: string | undefined;
  let isWanted = false;
  let generation = 0;
  let retryMs = FIRST_RETRY_MS;

  async function create(mine: number) {
    let created: string | undefined;
    try {
      const made = await api.createSession();
      created = typeof made === 'string' ? made : made.sessionId;
      // Search mode was left, or another session was asked for, while this one was being made.
      if (mine !== generation) return void api.destroySession(created).catch(() => {});
      await api.notifySessionStarted(created);
      if (mine !== generation) return end(created);
      id = created;
      retryMs = FIRST_RETRY_MS;
      onReady(created);
    } catch {
      if (created) void api.destroySession(created).catch(() => {});
      if (mine !== generation) return;
      const wait = retryMs;
      retryMs = Math.min(retryMs * 2, LONGEST_RETRY_MS);
      later(() => (mine === generation ? void create(mine) : undefined), wait);
    }
  }

  const end = (ended: string) => void api.stopAutocomplete(ended, true).catch(() => {})
    .then(() => api.notifySessionAbandoned(ended).catch(() => {}))
    .then(() => api.destroySession(ended)).catch(() => {});

  return {
    id: () => id,
    /** Entering Search mode. */
    start() {
      if (isWanted) return;
      isWanted = true;
      void create(++generation);
    },
    /** Leaving Search mode, or the page going away. */
    stop() {
      isWanted = false;
      generation++;
      if (id) end(id);
      id = undefined;
    },
    /** A call failed because the session is gone or not this page's: forget it and make another. */
    lost() {
      if (id) end(id);
      id = undefined;
      if (isWanted) void create(++generation);
    },
    /** Ending a scope destroys the session and starts a new one. */
    restart() {
      if (id) end(id);
      id = undefined;
      if (isWanted) void create(++generation);
    },
  };
}
