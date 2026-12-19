export type Box = {left: number; top: number; right: number; bottom: number};
export const isAway = (x: number, y: number, shapes: readonly (Box | undefined)[]) =>
  !shapes.some(box => box && box.right > box.left && box.bottom > box.top && x >= box.left && x < box.right && y >= box.top && y < box.bottom);
