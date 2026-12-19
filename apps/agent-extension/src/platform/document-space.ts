import {readChatSpace, type ChatSpace, type ChatSpaceBrowser} from './chat-space.ts';

// A document owns one Space for its lifetime. Reopening it on a change drops
// React state, background reads, sockets and in-memory caches together.
let space: ChatSpace | undefined;
let pending: Promise<ChatSpace | undefined> | undefined;
const lifetime = new AbortController();
export const currentChatSpace = () => space;
export const spaceLifetime = lifetime.signal;

export function reopenForChatSpace() {
  if (spaceLifetime.aborted) return;
  lifetime.abort();
  document.documentElement.hidden = true;
  document.title = 'Aux';
  location.reload();
}

export function documentChatSpace(browser: ChatSpaceBrowser & {windows?: {getCurrent?(): Promise<{id?: number}>}; tabs?: {getCurrent?(): Promise<{id?: number} | undefined>}}, sourceWindowId?: number) {
  if (!browser.auxBrowserPreferences?.commitCommand) return readChatSpace(browser);
  if (pending) return pending;
  const panel = location.pathname.endsWith('/aux-chat.html') && new URLSearchParams(location.search).get('frame') === 'panel';
  const read = async () => {
    // Command sheets are owned by the invoking window, even when another
    // browser window becomes frontmost before the first request completes.
    const windowId = sourceWindowId ?? (panel && !await browser.tabs?.getCurrent?.() ? (await browser.windows?.getCurrent?.())?.id : undefined);
    return readChatSpace(browser, windowId === undefined ? {} : {windowId});
  };
  let revision = 0;
  let hiddenTitle: string | undefined;
  // Hiding the document takes the focus from what had it. Nothing else can
  // take it while the document is hidden, so the reveal hands it back.
  let hiddenFocus: HTMLElement | null = null;
  const verify = async () => {
    const version = ++revision;
    if (!space || spaceLifetime.aborted) return;
    const next = await read().catch(() => undefined);
    if (version !== revision || spaceLifetime.aborted) return;
    if (next?.spaceId !== space.spaceId || next.profileId !== space.profileId) return reopenForChatSpace();
    if (hiddenTitle !== undefined) {
      if (document.title === 'Aux') document.title = hiddenTitle;
      hiddenTitle = undefined;
      document.documentElement.hidden = false;
      const focused = hiddenFocus;
      hiddenFocus = null;
      const active = document.activeElement;
      if (focused?.isConnected && focused !== document.body && (!active || active === document.body)) focused.focus({preventScroll: true});
    }
  };
  const hideAndVerify = () => {
    if (space && !document.documentElement.hidden) {
      hiddenTitle = document.title;
      hiddenFocus = document.activeElement as HTMLElement | null;
      document.title = 'Aux';
      document.documentElement.hidden = true;
    }
    void verify();
  };
  browser.auxBrowserPreferences.onOrganizationSyncChanged?.addListener(change => {
    if (change.kind === 'chatSpace') hideAndVerify();
  });
  addEventListener('focus', verify);
  addEventListener('pageshow', event => { if (event.persisted) hideAndVerify(); });
  document.addEventListener('visibilitychange', () => { if (!document.hidden) hideAndVerify(); });
  pending = (async () => {
    for (;;) {
      const version = revision;
      const current = await read();
      if (version !== revision) continue;
      return space = current;
    }
  })().catch(error => {
    pending = undefined;
    throw error;
  });
  return pending;
}

/** Only the home Space can read records written before Spaces owned chats. */
export function chatStorageKey(key: string, scope: ChatSpace | undefined = space) {
  return scope && scope.spaceId !== scope.homeSpaceId ? key + ':space:' + encodeURIComponent(scope.spaceId) : key;
}
