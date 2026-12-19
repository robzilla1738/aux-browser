// Makes New Tab's editor over a browser: the one thing aux-newtab.html's own module does before anything else.
import {documentChatSpace} from '../platform/document-space.ts';
import type {ChatSpaceBrowser} from '../platform/chat-space.ts';
import {createEditor, type EditorHandle} from './editor.ts';
import {navigate} from './navigate.ts';

export type EditorChrome = ChatSpaceBrowser & {
  extension?: {inIncognitoContext?: boolean};
  tabs?: {getCurrent(): Promise<{id?: number} | undefined>};
  auxAccount?: {getProfileContext(tabId?: number): Promise<{draftPageId?: string} | null | undefined>};
  auxOmnibox?: Parameters<typeof createEditor>[0]['omnibox'];
};
declare global {
  interface Window {
    __auxNewTabEditor?: EditorHandle;
  }
}

const PAGE_ID = /^(p_.+|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;

export function startEditor(browser: EditorChrome | undefined): EditorHandle {
  return (window.__auxNewTabEditor = createEditor({
    document,
    storage: localStorage,
    sessionStorage,
    startingText: new URLSearchParams(location.search).get('q') ?? undefined,
    waitForSpace: !!browser?.auxBrowserPreferences?.commitCommand,
    async draftPageId() {
      if (browser) await documentChatSpace(browser);
      const tab = await browser?.tabs?.getCurrent();
      const pageId = (await browser?.auxAccount?.getProfileContext(tab?.id))?.draftPageId;
      return pageId && PAGE_ID.test(pageId) ? pageId : undefined;
    },
    omnibox: browser?.auxOmnibox,
    navigate: url => void navigate(url),
    later: (run, ms) => setTimeout(run, ms),
    nextFrame: run => void requestAnimationFrame(run),
    isIncognito: browser?.extension?.inIncognitoContext === true,
  }));
}
