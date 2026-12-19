// Where a citation's card goes in the window (Citation.tsx): no DOM, so it is tested on its own.
import type {Direction} from '../../strings/dir.ts';

const MARGIN = 8, GAP = 6;

export type Side = 'above' | 'below';

/** The card's place in the window: above the chip, its inline-start edge on the chip's, kept inside the window; below
 * the chip when there's no room above. A card already open keeps its `side`, so the pointer on it is not left behind
 * when its height changes. */
export function cardPlace(
  chip: {left: number; right?: number; top: number; bottom: number},
  card: {width: number; height: number},
  view: {width: number; height: number},
  side?: Side,
  dir: Direction = 'ltr',
) {
  const rawLeft = dir === 'rtl' ? (chip.right ?? chip.left) - card.width : chip.left;
  const left = Math.max(MARGIN, Math.min(rawLeft, view.width - MARGIN - card.width));
  const above = chip.top - GAP - card.height;
  const chosen = side ?? (above >= MARGIN ? 'above' : 'below');
  return {left, top: chosen === 'above' ? above : Math.min(chip.bottom + GAP, view.height - MARGIN - card.height), side: chosen};
}
