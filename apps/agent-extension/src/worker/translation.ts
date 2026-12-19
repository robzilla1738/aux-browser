import type {Slot} from './state.ts';
import {withEntry, withoutEntry} from './state.ts';

export type Languages = {targetLanguage: string; sourceLanguage?: string};
type Running = {token: string; url: string};
export type Translations = Record<string, Running>;

export type TranslationDeps = {
  /** Per tab, while a translation is running or shown. Survives a worker restart. */
  state: Slot<Translations>;
  uuid(): string;
  tabUrl(tabId: number): Promise<string | undefined>;
  /** Sends the tab's content script a message and resolves with its answer. */
  send(tabId: number, message: object): Promise<unknown>;
};

export type Translation = {
  start(tabId: number, languages: Languages): Promise<void>;
  /** The pill's close button: stop, and restore the page. */
  close(tabId: number): Promise<void>;
  /** The tab went to `url`, or (with no url) was closed or replaced. */
  navigated(tabId: number, url?: string): Promise<void>;
};

export const STALE_REPLY = 'The page returned a stale translation response.';

/** An address without its fragment and without a `_reload` query parameter, which a reload adds. */
export function pageAddress(url: string): string {
  const parsed = URL.parse(url);
  if (!parsed) return url;
  parsed.searchParams.delete('_reload');
  parsed.hash = '';
  return parsed.href;
}

export function createTranslation({state, uuid, tabUrl, send}: TranslationDeps): Translation {
  const status = (tabId: number, languages: Languages, rest: {status: string; errorMessage?: string}) => send(tabId, {type: 'translate:page-status', ...languages, ...rest}).catch(() => {});
  const clear = (tabId: number) => state.update(all => withoutEntry(all, tabId));

  return {
    async start(tabId, {targetLanguage, sourceLanguage}) {
      const languages: Languages = sourceLanguage ? {targetLanguage, sourceLanguage} : {targetLanguage};
      let running = (await state.read())[tabId];
      if (!running) {
        const made = {token: uuid(), url: (await tabUrl(tabId)) ?? ''};
        running = (await state.update(all => (all[tabId] ? all : withEntry(all, tabId, made))))[tabId] ?? made;
      }
      await status(tabId, languages, {status: 'translating'});
      try {
        const reply = (await send(tabId, {type: 'translate:page-start', token: running.token, ...languages})) as {token?: string; errorMessage?: string} | undefined;
        if (reply?.token !== running.token) throw new Error(STALE_REPLY);
        if (reply.errorMessage) throw new Error(reply.errorMessage);
        await status(tabId, languages, {status: 'translated'});
      } catch (failure) {
        await status(tabId, languages, {status: 'error', errorMessage: failure instanceof Error ? failure.message : String(failure)});
      }
    },
    async close(tabId) {
      await clear(tabId);
      await send(tabId, {type: 'translate:page-dismiss'}).catch(() => {});
    },
    async navigated(tabId, url) {
      const running = (await state.read())[tabId];
      if (!running || (url !== undefined && pageAddress(url) === pageAddress(running.url))) return;
      await clear(tabId);
    },
  };
}
