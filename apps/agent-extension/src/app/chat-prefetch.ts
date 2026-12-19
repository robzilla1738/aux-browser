/* See THIRD_PARTY.md for applicable source credits. */
import type {Daemon} from '../platform/daemon.ts';
import type {Subscribe} from '../platform/event-bus.ts';

/** The reads opening a chat makes first (chat/session/store.ts `load`), each with what it asks beyond the chat: the
 * transcript's page without finished turns' tool output, as the store reads it. */
const OPENING = [['sessions.get', {}], ['sessions.transcriptPage', {withoutToolOutput: true}]] as const;
/** A read this old is read again rather than used; one still on its way is always used. */
export const FRESH_MS = 2000;
/** How long a chat stays warm after the pointer leaves its row. */
export const HOLD_MS = 1000;

type Read = {at: number; settled: boolean; answer: Promise<unknown>};
const keyOf = (path: string, input: object | undefined) => `${path} ${JSON.stringify(input ?? {})}`;

export function createChatPrefetch(daemon: Daemon, subscribe?: Subscribe, now: () => number = Date.now) {
  const reads = new Map<string, Read>(), holders = new Map<string, number>(), cooling = new Map<string, ReturnType<typeof setTimeout>>();
  const keysOf = (accountId: number, sessionId: string) => OPENING.map(([path, asked]) => keyOf(path, {accountId, sessionId, ...asked}));
  const fresh = (read: Read | undefined) => read && (!read.settled || now() - read.at <= FRESH_MS);
  let account: number | undefined;
  const drop = (sessionId: string) => {
    if (account !== undefined) for (const key of keysOf(account, sessionId)) reads.delete(key);
  };
  // A chat that changed is read again when it opens: what was read before the change is not its state. Heard from the
  // first row rested on, so a page that never lists chats opens no subscription.
  let listening = false;
  const listen = () => {
    if (listening) return;
    listening = true;
    subscribe?.(['session:*'], ({data}) => (typeof data.sessionId === 'string' ? drop(data.sessionId) : undefined));
  };

  async function warm(sessionId: string) {
    const {accountId} = await daemon.binding();
    account = accountId;
    if (!holders.has(sessionId)) return;
    for (const [path, asked] of OPENING) {
      const input = {accountId, sessionId, ...asked}, key = keyOf(path, input);
      if (fresh(reads.get(key))) continue;
      const read: Read = {at: now(), settled: false, answer: daemon.query(path, input)};
      read.answer.then(() => (read.settled = true, read.at = now()), () => reads.delete(key));
      reads.set(key, read);
    }
  }

  return {
    /** The daemon the opened chat reads through. */
    daemon: {
      ...daemon,
      query(path: string, input?: object, signal?: AbortSignal) {
        const key = keyOf(path, input), read = signal ? undefined : reads.get(key);
        if (!read || !fresh(read)) return daemon.query(path, input, signal);
        reads.delete(key);
        return read.answer;
      },
    } satisfies Daemon,
    /** Warms a chat while something holds it; the returned release lets it go `HOLD_MS` later. */
    hold(sessionId: string): () => void {
      listen();
      clearTimeout(cooling.get(sessionId));
      cooling.delete(sessionId);
      holders.set(sessionId, (holders.get(sessionId) ?? 0) + 1);
      void warm(sessionId).catch(() => {});
      let released = false;
      return () => {
        if (released) return;
        released = true;
        const left = (holders.get(sessionId) ?? 1) - 1;
        if (left > 0) return void holders.set(sessionId, left);
        cooling.set(sessionId, setTimeout(() => (cooling.delete(sessionId), holders.delete(sessionId), drop(sessionId)), HOLD_MS));
      };
    },
  };
}
