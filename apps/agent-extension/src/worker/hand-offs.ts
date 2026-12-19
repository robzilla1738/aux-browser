import type {Lease} from './lease.ts';

export const FIRST_MESSAGE_KEY = 'aux.agent.panelFirstMessage.v1';
export const firstMessageKey = (tabId?: number) => tabId === undefined ? FIRST_MESSAGE_KEY : FIRST_MESSAGE_KEY + '.' + tabId;
export const FIRST_MESSAGE_FRESH_MS = 10 * 60_000;

type Entry = {windowId: number; spaceId?: string; text: string; at: number};

export type HandOffDeps = {
  spaceId?(windowId: number, tabId?: number): Promise<string | undefined>;
  session: {get(key: string): Promise<Record<string, unknown>>; set(items: Record<string, unknown>): Promise<void>; remove(key: string): Promise<void>};
  lease: Lease;
  now(): number;
};

const entryOf = (value: unknown): Entry | undefined => {
  const entry = value as Partial<Entry> | undefined;
  return entry && Number.isInteger(entry.windowId) && typeof entry.text === 'string' && typeof entry.at === 'number' ? (entry as Entry) : undefined;
};

export function createHandOffs(deps: HandOffDeps) {
  // One take at a time, so the first finds an entry and the next finds nothing.
  let turn: Promise<unknown> = Promise.resolve();
  const inTurn = <Result>(work: () => Promise<Result>): Promise<Result> => {
    const next = turn.then(work);
    turn = next.catch(() => {});
    return next;
  };
  const read = async (key: string) => entryOf((await deps.session.get(key))[key]);
  const remove = (key: string) => deps.lease.physical('chrome-session-remove', () => deps.session.remove(key));

  const save = async (text: string, windowId: number, tabId?: number, sourceSpace?: string) => {
    // A failed queue may finish after the tab moved. Retain the sender’s Space.
    const spaceId = sourceSpace ?? await deps.spaceId?.(windowId, tabId);
    const entry = {windowId, ...(spaceId && {spaceId}), text, at: deps.now()};
    return deps.lease.physical('chrome-session-set', () => deps.session.set({[firstMessageKey(tabId)]: entry}));
  };

  return {
    /** The panel's field while Aux starts: Enter on non-blank text. */
    saveFirstMessage: (text: string, windowId: number, tabId?: number, sourceSpace?: string) =>
      inTurn(async () => {
        if (!text.trim()) return false;
        await save(text, windowId, tabId, sourceSpace);
        return true;
      }),
    /** The panel of `windowId`, its agent ready: the message once, within 10 minutes; another window's is left for it. */
    takeFirstMessage: (windowId: number, tabId?: number, sourceSpace?: string) =>
      inTurn(async (): Promise<{text?: string}> => {
        const entry = await read(firstMessageKey(tabId));
        if (!entry || entry.windowId !== windowId || entry.spaceId !== sourceSpace || entry.spaceId !== await deps.spaceId?.(windowId, tabId)) return {};
        await remove(firstMessageKey(tabId));
        return entry.text.trim() && deps.now() - entry.at <= FIRST_MESSAGE_FRESH_MS ? {text: entry.text} : {};
      }),
    /** A queue that failed: the message is kept again for the next chance. */
    putBackFirstMessage: (text: string, windowId: number, tabId?: number, sourceSpace?: string) =>
      inTurn(() => save(text, windowId, tabId, sourceSpace)),
  };
}
