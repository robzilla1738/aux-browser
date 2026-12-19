
/** The page's 672 column centred, with room in its right margin for a 140 list of its sections. */
export const RAIL_MIN_PANEL_WIDTH = 1000;
const CURRENT_WITHIN_PX = 41;

export const showsRail = (sectionCount: number, panelWidth: number): boolean => sectionCount >= 2 && panelWidth >= RAIL_MIN_PANEL_WIDTH;

/**
 * The index of the current section. `headingTops` are the headings' distances below the top of the scroll
 * area, in order. A clicked mark is held until its scroll ends.
 */
export function currentSection(headingTops: readonly number[], isAtEnd: boolean, held?: number): number {
  if (held !== undefined) return held;
  if (isAtEnd) return headingTops.length - 1;
  return Math.max(0, headingTops.findLastIndex(top => top <= CURRENT_WITHIN_PX));
}
