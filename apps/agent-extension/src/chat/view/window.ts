
export type Windowed = {first: number; last: number; before: number; after: number};

/** `heights` are the turns' heights in order, measured or estimated. `last` is -1 when there is nothing to draw. */
export function windowOf(heights: readonly number[], scrollTop: number, viewport: number, overscan: number): Windowed {
  const [from, to] = [scrollTop - overscan, scrollTop + viewport + overscan];
  let top = 0;
  let first = -1;
  let last = -1;
  let before = 0;
  let total = 0;
  heights.forEach((height, index) => {
    const bottom = top + height;
    if (bottom > from && top < to) {
      if (first < 0) [first, before] = [index, top];
      last = index;
      total = bottom;
    }
    top = bottom;
  });
  // Nothing overlaps (an empty list, or a scroll position past the end): keep the last turn, so there is always something to measure.
  if (first < 0 && heights.length) return {first: heights.length - 1, last: heights.length - 1, before: top - heights.at(-1)!, after: 0};
  return {first: Math.max(first, 0), last, before, after: top - total};
}

const TURNS_BEYOND = 2;
/** The turns kept drawn: those touching the viewport, two more on each side, then more until a viewport's height of turns is kept on each side. */
export function keptWindow(heights: readonly number[], scrollTop: number, viewport: number): Windowed {
  const touching = windowOf(heights, scrollTop, viewport, 0);
  if (touching.last < 0) return touching;
  let {first, last} = touching;
  let [above, below] = [0, 0];
  for (let added = 0; first > 0 && (added < TURNS_BEYOND || above < viewport); added++) above += heights[--first]!;
  for (let added = 0; last < heights.length - 1 && (added < TURNS_BEYOND || below < viewport); added++) below += heights[++last]!;
  return {first, last, before: touching.before - above, after: touching.after - below};
}
