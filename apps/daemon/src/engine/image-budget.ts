
/** The first image kept, given every image's size oldest first. Walked from the oldest: all of them until they are over
 * `budget`; then the oldest leave until what is kept is half the budget, in one step, and the newest stays when it fits
 * on its own. The cut depends only on the images up to it, so one more image either fits and changes no earlier message,
 * or moves the cut on far enough that the next step is as far off: each prompt cache a step breaks is paid back by the
 * requests that keep it. Counting from the newest back made every new image change the oldest kept one. */
export function keptFrom(sizes: readonly number[], budget: number): number {
  let from = 0, total = 0;
  sizes.forEach((size, index) => {
    total += size;
    if (total <= budget) return;
    while (from < index && total > budget / 2) total -= sizes[from++]!;
    if (total > budget) {
      total = 0;
      from = index + 1;
    }
  });
  return from;
}
