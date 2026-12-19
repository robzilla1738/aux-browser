
export type FollowMode = 'attached' | 'detached' | 'settling' | 'opening';
export type FollowState = {mode: FollowMode; isStreaming: boolean; target: 'bottom' | {turn: string} | undefined};

export type FollowEvent =
  | {type: 'opened' | 'user-scrolled' | 'scroll-to-bottom-pressed' | 'arrived' | 'streaming-started' | 'streaming-ended'}
  | {type: 'position-changed'; distanceFromBottom: number}
  | {type: 'jumped-to-turn'; turn: string};

const NEAR_BOTTOM_PX = 24;

export const OPENED: FollowState = {mode: 'opening', isStreaming: false, target: undefined};

export function follow(state: FollowState, event: FollowEvent): FollowState {
  const to = (mode: FollowMode, target: FollowState['target'] = undefined): FollowState => (state.mode === mode && state.target === target ? state : {...state, mode, target});
  switch (event.type) {
    case 'opened':
      return to('opening');
    case 'user-scrolled':
      // Wheel, touch, a scrolling key or a press in the list: the reader takes over, and a journey under way is cancelled.
      return to('detached');
    case 'position-changed':
      // assumed: positions passed on the way to a target are the list's own doing and decide nothing.
      if (state.mode === 'settling' || state.mode === 'opening') return state;
      return to(event.distanceFromBottom <= NEAR_BOTTOM_PX && state.isStreaming ? 'attached' : 'detached');
    case 'scroll-to-bottom-pressed':
      return to('settling', 'bottom');
    case 'jumped-to-turn':
      return {...state, mode: 'settling', target: {turn: event.turn}};
    case 'arrived':
      if (state.mode !== 'settling') return state;
      return to(state.target === 'bottom' && state.isStreaming ? 'attached' : 'detached');
    case 'streaming-started':
      return {...state, isStreaming: true, mode: 'attached', target: undefined};
    case 'streaming-ended':
      return {...state, isStreaming: false, ...(state.mode === 'attached' || state.mode === 'opening' ? {mode: 'detached' as const} : {})};
  }
}

/** New content keeps the bottom in view only while attached. */
export const keepsBottomInView = (state: FollowState): boolean => state.mode === 'attached' || state.mode === 'opening';

/** Only offer a return trip when the reader is actually away. During
 * automatic following, a final paragraph can be a few frames ahead. */
export function showJumpToLatest(state: FollowState, distance: number, gliding: boolean) {
  return distance > NEAR_BOTTOM_PX && !gliding && !keepsBottomInView(state) && state.target !== 'bottom';
}

const [SMALLEST_ESTIMATE, LARGEST_ESTIMATE, FIRST_ESTIMATE] = [88, 600, 120];

/** The height to assume for a turn not yet drawn (7.1): its own hint, else the median of those measured, within bounds. */
export function estimatedHeight(hint: number | undefined, measured: readonly number[]): number {
  if (hint !== undefined) return hint;
  if (!measured.length) return FIRST_ESTIMATE;
  const sorted = measured.toSorted((a, b) => a - b);
  const middle = sorted.length >> 1;
  const median = sorted.length % 2 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
  return Math.min(LARGEST_ESTIMATE, Math.max(SMALLEST_ESTIMATE, median));
}

/** The scroll offset that leaves an element where it was in the viewport after heights changed (7.4). */
export const offsetKeeping = (scrollTop: number, elementTopBefore: number, elementTopAfter: number): number => scrollTop + (elementTopAfter - elementTopBefore);

/** Each turn's height as the list lays it out (7.1): measured, else estimated. A turn above the first one drawn keeps the
 * estimate it had while it is not drawn (`frozen`, which this keeps), so a turn measured elsewhere, which moves the median,
 * moves nothing above the reader (7.4). */
export function turnHeights(keys: readonly string[], measured: ReadonlyMap<string, number>, frozen: ReadonlyMap<string, number>): number[] {
  const estimate = estimatedHeight(undefined, [...measured.values()]);
  return keys.map(key => measured.get(key) ?? frozen.get(key) ?? estimate);
}
/** After laying out with `firstDrawn` the first turn drawn: the estimates above it are held; a measured turn needs none. */
export function freezeAbove(frozen: Map<string, number>, keys: readonly string[], heights: readonly number[], measured: ReadonlyMap<string, number>, firstDrawn: number) {
  for (const key of frozen.keys()) if (measured.has(key)) frozen.delete(key);
  for (let index = 0; index < firstDrawn; index++) if (!measured.has(keys[index]!) && !frozen.has(keys[index]!)) frozen.set(keys[index]!, heights[index]!);
}

/** What the list does when its content changes height (7.2, 7.4): stay with the bottom, keep the reader's rows where
 * they are, or leave a journey under way alone. The composer growing or shrinking under a list within 24 px of its
 * bottom keeps it at the bottom, whatever the mode, so the reply's end is never left under the composer. */
export function afterResize(state: FollowState, change: {byComposer: boolean; distanceFromBottom: number}): 'scroll-to-bottom' | 'keep-anchor' | 'none' {
  if (state.mode === 'settling') return state.target === 'bottom' ? 'scroll-to-bottom' : 'none';
  return keepsBottomInView(state) || (change.byComposer && change.distanceFromBottom <= NEAR_BOTTOM_PX) ? 'scroll-to-bottom' : 'keep-anchor';
}
