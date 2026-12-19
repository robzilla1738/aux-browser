import {fromDeveloperWorker} from './developer-worker.ts';
import {useEffect} from 'react';
import type {DeveloperAction} from '../worker/developer-actions.ts';
import type {Tab, WorkerChrome} from '../worker/chrome.ts';
import type {PanelTab} from './aside.ts';
import type {AppEnv} from './env.ts';

type Browser = Pick<WorkerChrome, 'runtime' | 'storage'> & {tabs: {getCurrent(): Promise<Tab | undefined>}};

export function useDeveloperActions(env: AppEnv, chatId: string, showTerminal: () => void, openPanelTab: (tab: PanelTab) => void) {
  useEffect(() => {
    const browser = (globalThis as {chrome?: Browser}).chrome;
    if (!browser?.runtime?.onMessage || !browser.tabs?.getCurrent) return;
    let current = true;
    let tabId: number | undefined;
    void browser.tabs.getCurrent().then(tab => { tabId = tab?.id; });
    const deliver = (action: DeveloperAction | undefined) => {
      if (!current || !action || action.sessionId !== chatId || String(action.accountId) !== env.accountId) return false;
      if (action.op === 'terminal') showTerminal();
      else if (action.op === 'server' || action.op === 'preview') {
        const kind = action.op === 'server' ? 'servers' : 'preview';
        openPanelTab({key: kind + ':' + action.tabId + ':' + (action.origin ?? ''), kind, tabId: action.tabId, origin: action.origin});
      } else return false;
      return true;
    };
    const {runtime, storage} = browser;
    const listener: Parameters<typeof runtime.onMessage.addListener>[0] = (message, sender, reply) => {
      const event = message as {type?: string; chatTabId?: number; action?: DeveloperAction} | null;
      if (event?.type !== 'developer:action' || !fromDeveloperWorker(runtime, sender) || !tabId || tabId !== event.chatTabId) return;
      reply(deliver(event.action));
      return true;
    };
    runtime.onMessage.addListener(listener);
    const key = new URLSearchParams(location.hash.split('?')[1]).get('devTool');
    if (key?.startsWith('developer-action-')) {
      void storage.session.get(key).then(items => {
        if (!deliver(items[key] as DeveloperAction | undefined)) return;
        env.navigate('/u/' + env.accountId + '/tasks/' + encodeURIComponent(chatId), 'replace');
        return storage.session.remove(key);
      });
    }
    return () => {
      current = false;
      runtime.onMessage.removeListener(listener);
    };
  }, [env, chatId, showTerminal, openPanelTab]);
}
