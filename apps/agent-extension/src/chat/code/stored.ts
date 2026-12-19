import {useSyncExternalStore} from 'react';

/** New Tab can open the board with the first chat frame, before any membership read. */
export const swarmPanelKey = (chatId: string) => `aux.swarm-panel.${chatId}`;

export const readStored = (key: string, fallback: string | null): string | null => {
  try {
    return localStorage.getItem(key) ?? fallback;
  } catch {
    return fallback;
  }
};
export const writeStored = (key: string, value: string | null): void => {
  try {
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, value);
  } catch {
    // Kept for this page only.
  }
};

const storedListeners = new Set<() => void>();
const notifyStored = () => storedListeners.forEach(listener => listener());
export function subscribeStored(listener: () => void) {
  if (!storedListeners.size) window.addEventListener('storage', notifyStored);
  storedListeners.add(listener);
  return () => {
    storedListeners.delete(listener);
    if (!storedListeners.size) window.removeEventListener('storage', notifyStored);
  };
}
/** A small preference kept in the page's storage, which every component reading it follows. */
export const setStored = (key: string, value: string | null): void => (writeStored(key, value), notifyStored());
export const useStored = (key: string, fallback: string | null): string | null =>
  useSyncExternalStore(
    subscribeStored,
    () => readStored(key, fallback),
    () => fallback,
  );
