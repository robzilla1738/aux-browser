import type {MacView} from '../session/store.ts';

export const MAC_VIEW_KEY = 'aux.agent.macView.v1';
export const LIVE_MS = 300;
export const IDLE_MS = 3_000;

/** A reply with no newer picture keeps the one shown, while it is of the same window. */
export function merged(shown: MacView | null, next: MacView | null): MacView | null {
  if (!next) return null;
  if (next.image) return next;
  const isSameWindow = shown?.windowId === next.windowId;
  return {...next, ...(isSameWindow && shown?.image ? {image: shown.image, width: shown.width, height: shown.height, corner: shown.corner} : {})};
}
