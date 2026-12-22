const easing = 'cubic-bezier(0, 0, .2, 1)';
const isStill = () => matchMedia('(prefers-reduced-motion: reduce)').matches;

/** Rebuilds a list and shows what changed: a row that stayed glides to its new place, a new one fades in and one that
 * left fades out where it stood. Rows are told apart by `data-key`. Only opacity and translate move, from wherever a row
 * is on screen at that moment, so a change in the middle of another carries on from there. */
export function moveRows(list: HTMLElement, rebuild: () => void) {
  if (!list.animate || !list.checkVisibility() || isStill()) return rebuild();
  const rows = () => [...list.querySelectorAll<HTMLElement>('[data-key]')];
  const before = new Map(rows().map(row => [row.dataset.key!, {row, box: row.getBoundingClientRect()}]));
  rebuild();
  const frame = list.getBoundingClientRect();
  const isSeen = (box: DOMRect) => box.bottom > frame.top && box.top < frame.bottom;
  const after = rows();
  // A row kept through the rebuild may still be gliding: its place is where it would come to rest.
  for (const row of after) for (const animation of row.getAnimations()) if (animation.id === 'move') animation.cancel();
  for (const [row, box] of after.map(row => [row, row.getBoundingClientRect()] as const)) {
    const old = before.get(row.dataset.key!);
    before.delete(row.dataset.key!);
    if (!isSeen(box) && !(old && isSeen(old.box))) continue;
    if (!old) {
      row.animate({opacity: [0, 1], translate: ['0 -4px', '0 0']}, {id: 'move', duration: 160, easing});
      continue;
    }
    const x = old.box.left - box.left, y = old.box.top - box.top;
    if (Math.abs(x) > .5 || Math.abs(y) > .5) row.animate({translate: [`${x}px ${y}px`, '0 0']}, {id: 'move', duration: 180, easing});
  }
  for (const {row, box} of before.values()) {
    if (!isSeen(box)) continue;
    // Out of reach of the pointer, the keyboard, a screen reader and the next rebuild while it fades.
    row.inert = true;
    row.ariaHidden = 'true';
    delete row.dataset.key;
    Object.assign(row.style, {position: 'absolute', margin: '0', width: `${box.width}px`, height: `${box.height}px`,
      left: `${box.left - frame.left - list.clientLeft + list.scrollLeft}px`, top: `${box.top - frame.top - list.clientTop + list.scrollTop}px`});
    list.append(row);
    void row.animate({opacity: [1, 0]}, {duration: 120, easing, fill: 'forwards'}).finished.catch(() => {}).then(() => row.remove());
  }
}
