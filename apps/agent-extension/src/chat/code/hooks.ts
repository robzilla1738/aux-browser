import {useEffect, useState, useSyncExternalStore} from 'react';
import {CODE_CARD_INITIAL, codeCardOf, DIFF_MOUNT_MARGIN, subscribeCodeCards, terminalKey, type Card} from './code.ts';
import {setCodeWrap, useCodeWrap} from './code-wrap.ts';
import {readStored, setStored, useStored, writeStored} from './stored.ts';

export {readStored, setCodeWrap, setStored, useCodeWrap, useStored, writeStored};

/** Whether the split was last showing this chat's terminal. */
export const isTerminalOpen = (sessionId: string): boolean => readStored(terminalKey(sessionId), null) === '1';
export const setTerminalOpen = (sessionId: string, isOpen: boolean): void => writeStored(terminalKey(sessionId), isOpen ? '1' : null);

export const useCodeCard = (sessionId: string): Card => useSyncExternalStore(subscribeCodeCards, () => codeCardOf(sessionId), () => CODE_CARD_INITIAL);

/** Whether an element is on screen: a card in a collapsed side panel, or scrolled out of view, isn't. */
export function useOnScreen(element: Element | null): boolean {
  const [isOnScreen, setOnScreen] = useState(false);
  useEffect(() => {
    if (!element) return;
    if (typeof IntersectionObserver !== 'function') return void setOnScreen(true);
    const observer = new IntersectionObserver(([entry]) => setOnScreen(!!entry?.isIntersecting && entry.intersectionRect.width > 0 && entry.intersectionRect.height > 0));
    observer.observe(element);
    return () => observer.disconnect();
  }, [element]);
  return isOnScreen;
}

/** Whether an element has come within DIFF_MOUNT_MARGIN of the view, latched: once near, it stays mounted. */
export function useNearView(element: Element | null): boolean {
  const [isNear, setNear] = useState(false);
  useEffect(() => {
    if (!element || isNear) return;
    if (typeof IntersectionObserver !== 'function') return void setNear(true);
    const observer = new IntersectionObserver(([entry]) => (entry?.isIntersecting ? (setNear(true), observer.disconnect()) : undefined), {rootMargin: `${DIFF_MOUNT_MARGIN}px`});
    observer.observe(element);
    return () => observer.disconnect();
  }, [element, isNear]);
  return isNear;
}
