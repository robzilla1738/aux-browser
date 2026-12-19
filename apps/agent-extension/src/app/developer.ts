import {fromDeveloperWorker} from './developer-worker.ts';
import type {DeveloperEvidence} from '../worker/developer.ts';
import type {Chat} from '../chat/session/store.ts';
import type {Attachment} from '../chat/messages.ts';
import {attachedFiles} from '../chat/composer/attachments.ts';
import {t} from '../strings/t.ts';

export async function developerFiles(packet: DeveloperEvidence) {
  const {image, ...details} = packet;
  const filename = 'devtools-' + details.data.kind + '.json';
  const files = [new File([JSON.stringify(details, null, 2)], filename, {type: 'application/json'})];
  const result = await attachedFiles(files);
  if (image) result.attached.push({id: crypto.randomUUID(), type: 'file', name: 'element.png', mimeType: 'image/png', data: image});
  return result;
}

type Event = {type: string; id: string; chatTabId: number; accountId: number};
type Listener = (event: Event, sender: {id: string; url?: string; tab?: unknown}, reply: (result: boolean) => void) => boolean | void;
export type DeveloperBrowser = {
  runtime: {id: string; getURL(path: string): string; sendMessage(message: object): Promise<(DeveloperEvidence & {more?: boolean}) | undefined>;
    onMessage: {addListener(listener: Listener): void; removeListener(listener: Listener): void}};
  tabs: {getCurrent(): Promise<{id?: number} | undefined>};
};

export async function takeEvidence(chat: Chat, id: string, accountId: string, browser: DeveloperBrowser) {
  try {
    const result = await chat.whileReading((async (): Promise<{attached: Attachment[]; notice: string}> => {
      const attached: Attachment[] = [];
      let notice = '';
      for (;;) {
        const item = await browser.runtime.sendMessage({type: 'developer:take', id});
        if (!item || String(item.accountId) !== accountId) return {attached, notice: t('This item is no longer available.')};
        const {more, ...packet} = item;
        const result = await developerFiles(packet);
        attached.push(...result.attached);
        notice ||= result.notice;
        if (!more) return {attached, notice};
      }
    })());
    if (result.notice) chat.notify(result.notice);
  } catch (error) {
    chat.notify(error instanceof Error ? error.message : String(error));
  }
}

export function listenForPick(chat: Chat, accountId: string, browser: DeveloperBrowser, initialId?: string | null) {
  let tabId: number | undefined;
  let tabResolved = false;
  let active = true;
  const pending: {event: Event; reply: (result: boolean) => void}[] = [];
  void browser.tabs.getCurrent().then(tab => {
    if (!active) return;
    tabId = tab?.id;
    tabResolved = true;
    if (initialId) void takeEvidence(chat, initialId, accountId, browser);
    for (const item of pending.splice(0)) {
      if (tabId !== item.event.chatTabId) continue;
      item.reply(true);
      void takeEvidence(chat, item.event.id, accountId, browser);
    }
  }, () => {
    tabResolved = true;
    pending.length = 0;
  });
  const listener: Listener = (event, sender, reply) => {
    if (event.type !== 'developer:ready' || !fromDeveloperWorker(browser.runtime, sender) || String(event.accountId) !== accountId) return;
    if (!tabResolved) {
      // Buffer events that arrive while tabs.getCurrent() is still resolving at startup so none are dropped.
      pending.push({event, reply});
      return true;
    }
    if (tabId !== event.chatTabId) return;
    reply(true);
    void takeEvidence(chat, event.id, accountId, browser);
    return true;
  };
  browser.runtime.onMessage.addListener(listener);
  return () => {
    active = false;
    pending.length = 0;
    browser.runtime.onMessage.removeListener(listener);
  };
}
