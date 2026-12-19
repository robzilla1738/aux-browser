export const DRAG_START_PX = 4;
export const previewWidth = {min: 192, initial: 264, max: 680};
export const MIN_SIDE_BY_SIDE_WIDTH = 420;
export const DOCKED_INLINE_GAP = 20;
export const DOCKED_TOP_GAP = 8;

export type Place = {dx: number; dy: number; minimized: boolean; width?: number};
export type DockedCard = {width: number; bottom: number; minimized: boolean};
type Storage = Pick<globalThis.Storage, 'getItem' | 'setItem'>;

/** How much room the transcript reserves around docked live-view cards so user messages and replies are never covered.
 * Wide and laptop windows with at least 420px left beside the card reserve horizontal space on the right (keeping wide
 * windows centered); narrow windows and minimized bars reserve top space: the scrolling conversation starts below the
 * cards (frame.css), so nothing scrolls beneath them. */
export function liveViewReserve(areaWidth: number, cards: readonly DockedCard[]): {inlineEnd: number; blockStart: number} {
  if (!cards.length || areaWidth <= 0) return {inlineEnd: 0, blockStart: 0};
  const open = cards.filter(card => !card.minimized && card.width > 0);
  if (open.length) {
    const inlineEnd = Math.ceil(Math.max(...open.map(card => card.width))) + DOCKED_INLINE_GAP;
    if (areaWidth - inlineEnd >= MIN_SIDE_BY_SIDE_WIDTH) return {inlineEnd, blockStart: 0};
  }
  const bottom = Math.max(0, ...cards.map(card => card.bottom));
  return {inlineEnd: 0, blockStart: bottom > 0 ? Math.ceil(bottom) + DOCKED_TOP_GAP : 0};
}

/** Where the person left the card and whether it is minimized, for every chat; each kind of view keeps its own under `key`. */
export function readPlace(storage: Storage | undefined, key: string): Place {
  try {
    const kept = JSON.parse(storage?.getItem(key) ?? '{}') as Partial<Record<keyof Place, unknown>>;
    return {dx: Number.isFinite(kept.dx) ? (kept.dx as number) : 0, dy: Number.isFinite(kept.dy) ? (kept.dy as number) : 0, minimized: kept.minimized === true,
      ...(typeof kept.width === 'number' && Number.isFinite(kept.width) && kept.width >= previewWidth.min && kept.width <= previewWidth.max ? {width: kept.width} : {})};
  } catch {
    return {dx: 0, dy: 0, minimized: false};
  }
}

export function keepPlace(storage: Storage | undefined, key: string, place: Place): void {
  try {
    storage?.setItem(key, JSON.stringify(place));
  } catch {
    // Kept for this page only.
  }
}

/** A move kept whole inside the transcript: the card's own place and size, and the transcript's size. */
export function within(dx: number, dy: number, card: {left: number; top: number; width: number; height: number}, area: {width: number; height: number}): {dx: number; dy: number} {
  return {
    dx: Math.min(Math.max(dx, -card.left), Math.max(-card.left, area.width - card.left - card.width)),
    dy: Math.min(Math.max(dy, -card.top), Math.max(-card.top, area.height - card.top - card.height)),
  };
}
