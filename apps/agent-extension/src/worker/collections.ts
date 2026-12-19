import type {Sender} from './chrome.ts';

export const COLLECTION_ADD = 'aux.collection.add';
/** The least time between two checks of the followed collections on a window coming forward. */
export const FOCUS_REFRESH_MS = 2 * 60_000;
const COLLECTION_ID = /^[A-Za-z0-9_-]{24}$/;

/** The collection a share page asks to add: exactly `{type, id}`, from the top frame of a web page whose address is that
 * collection's page (`https://<share origin>/c/<id>`). Anything else: undefined. */
export function collectionToAdd(message: unknown, sender: Sender): string | undefined {
  if (!message || typeof message !== 'object' || Object.keys(message).length !== 2) return undefined;
  const {type, id} = message as {type?: unknown; id?: unknown};
  if (type !== COLLECTION_ADD || typeof id !== 'string' || !COLLECTION_ID.test(id)) return undefined;
  if (sender.id !== undefined || !sender.tab || sender.frameId !== 0 || !sender.url || !URL.canParse(sender.url)) return undefined;
  const page = new URL(sender.url);
  return page.protocol === 'https:' && page.pathname === `/c/${id}` ? id : undefined;
}

/** Settings › Shared with its Add dialog open on the collection. */
export const addPath = (accountId: number, id: string) => `/u/${accountId}/settings/shared?add=${id}`;

/** Each window coming forward asks the daemon to check what `what` names (followed collections, live folders), at most every
 * two minutes. */
export function focusRefresher(what: string, refresh: () => Promise<unknown>, now: () => number, warn: (message: string, detail?: unknown) => void) {
  let last = -Infinity;
  return () => {
    if (now() - last < FOCUS_REFRESH_MS) return;
    last = now();
    void refresh().catch(error => warn(`${what} were not checked`, error));
  };
}
