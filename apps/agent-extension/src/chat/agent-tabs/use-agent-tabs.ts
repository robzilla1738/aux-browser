// Keep the open chat's tabs current from the shared event stream, with polling to cover a missed event during a turn.
import {useCallback, useEffect, useEffectEvent, useRef, useState, useSyncExternalStore} from 'react';
import type {Subscribe} from '../../platform/event-bus.ts';
import {BROWSER_EVENTS, POLL_MS, type ChatTab} from './agent-tabs.ts';

const subscribeVisibility = (listener: () => void) => (document.addEventListener('visibilitychange', listener), () => document.removeEventListener('visibilitychange', listener));
const NO_TABS: ChatTab[] = [];
export type TabsSource = {read(): Promise<ChatTab[]>; subscribe?: Subscribe};

export function useAgentTabs(chatId: string | undefined, isRunning: boolean, source: TabsSource): {tabs: ChatTab[]; reread(): void} {
  const [snapshot, setSnapshot] = useState<{chatId: string; tabs: ChatTab[]}>();
  const isVisible = useSyncExternalStore(subscribeVisibility, () => document.visibilityState === 'visible');
  const read = useEffectEvent(source.read);
  const refresh = useRef<() => void>(undefined);
  const reread = useCallback(() => refresh.current?.(), []);

  useEffect(() => {
    if (!chatId || !isVisible) return;
    let isCurrent = true;
    let reading = false;
    let changed = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const update = async () => {
      if (!isCurrent) return;
      clearTimeout(timer);
      if (reading) {
        changed = true;
        return;
      }
      reading = true;
      try {
        const tabs = await read();
        if (isCurrent) setSnapshot({chatId, tabs});
      } catch {
        // Keep the previous list until the next update succeeds.
      } finally {
        reading = false;
        if (isCurrent && changed) {
          changed = false;
          void update();
        } else if (isCurrent && isRunning) {
          timer = setTimeout(() => void update(), POLL_MS);
        }
      }
    };

    refresh.current = () => void update();
    const close = source.subscribe?.(['browser:*', 'session:tabs-updated'], ({name, data}) => {
      if (data.sessionId === chatId && (name === 'session:tabs-updated' || BROWSER_EVENTS.includes(name))) void update();
    }, refresh.current);
    void update();
    return () => {
      isCurrent = false;
      refresh.current = undefined;
      clearTimeout(timer);
      close?.();
    };
  }, [chatId, isRunning, isVisible, source.subscribe]);

  return {tabs: snapshot && snapshot.chatId === chatId ? snapshot.tabs : NO_TABS, reread};
}
