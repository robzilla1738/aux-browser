/* See THIRD_PARTY.md for applicable source credits. */
export type Tool = 'pen' | 'arrow' | 'rectangle' | 'text';
export type Point = readonly [x: number, y: number];
/** `width` is a line's, `size` a text's, in the picture's pixels. */
export type Mark =
  | {tool: 'pen'; color: string; width: number; points: readonly Point[]}
  | {tool: 'arrow' | 'rectangle'; color: string; width: number; from: Point; to: Point}
  | {tool: 'text'; color: string; size: number; at: Point; text: string};

export const TOOLS: readonly Tool[] = ['pen', 'arrow', 'rectangle', 'text'];
/** The key that picks each tool. */
export const TOOL_KEYS: Record<string, Tool> = {p: 'pen', a: 'arrow', r: 'rectangle', t: 'text'};

/** What was drawn, as each step left it, and the step shown: undo and redo move along it; a new mark drops what was undone. */
export type History = {readonly steps: readonly (readonly Mark[])[]; readonly at: number};
export const EMPTY: History = {steps: [[]], at: 0};
export const marksOf = (history: History): readonly Mark[] => history.steps[history.at]!;
export const changed = (history: History, marks: readonly Mark[]): History => ({steps: [...history.steps.slice(0, history.at + 1), marks], at: history.at + 1});
export const added = (history: History, mark: Mark): History => changed(history, [...marksOf(history), mark]);
export const cleared = (history: History): History => (marksOf(history).length ? changed(history, []) : history);
export const canUndo = (history: History) => history.at > 0;
export const canRedo = (history: History) => history.at < history.steps.length - 1;
export const undone = (history: History): History => (canUndo(history) ? {...history, at: history.at - 1} : history);
export const redone = (history: History): History => (canRedo(history) ? {...history, at: history.at + 1} : history);

/** The longest side a marked-up picture is saved at: enough for any screen, small enough to send. */
const LONGEST_SIDE = 4096;
/** How many of the saved picture's pixels go to each of its own: a small picture shown large is saved at the size it is
 * shown on this screen, so its marks stay sharp; a large one keeps its pixels. */
export function savedScale(natural: {width: number; height: number}, shownWidth: number, pixelRatio: number): number {
  const wanted = Math.max(1, Math.ceil((shownWidth * pixelRatio) / natural.width));
  return Math.max(1, Math.min(wanted, Math.floor(LONGEST_SIDE / Math.max(natural.width, natural.height))));
}

/** The size a picture is shown at in a box: as large as fits, never past the box. */
export function fitted(natural: {width: number; height: number}, box: {width: number; height: number}): {width: number; height: number} {
  const scale = Math.min(box.width / natural.width, box.height / natural.height);
  return {width: Math.max(1, Math.round(natural.width * scale)), height: Math.max(1, Math.round(natural.height * scale))};
}

/** An arrow's head: two short strokes back from its point, sized to its line (whose width is already the picture's). */
export function arrowHead(from: Point, to: Point, width: number): [Point, Point] {
  const angle = Math.atan2(to[1] - from[1], to[0] - from[0]), length = width * 4.5, spread = Math.PI / 7;
  const side = (turn: number): Point => [to[0] - length * Math.cos(angle + turn), to[1] - length * Math.sin(angle + turn)];
  return [side(spread), side(-spread)];
}

/** The text's line height for its size. */
const lineHeight = (size: number) => size * 1.25;

/** Draws the picture and its marks onto a canvas whose pixels are `scale` of the picture's own. */
export function draw(context: CanvasRenderingContext2D, picture: CanvasImageSource, natural: {width: number; height: number}, marks: readonly Mark[], scale: number, font: string) {
  context.setTransform(scale, 0, 0, scale, 0, 0);
  context.clearRect(0, 0, natural.width, natural.height);
  // A small picture blown up keeps its pixels square rather than blurred; its marks stay smooth either way.
  context.imageSmoothingEnabled = scale <= 2;
  context.drawImage(picture, 0, 0, natural.width, natural.height);
  context.imageSmoothingEnabled = true;
  for (const mark of marks) {
    context.strokeStyle = context.fillStyle = mark.color;
    context.lineCap = context.lineJoin = 'round';
    if (mark.tool === 'text') {
      context.font = `500 ${mark.size}px ${font}`;
      context.textBaseline = 'top';
      mark.text.split('\n').forEach((line, index) => context.fillText(line, mark.at[0], mark.at[1] + index * lineHeight(mark.size)));
      continue;
    }
    context.lineWidth = mark.width;
    context.beginPath();
    if (mark.tool === 'pen') {
      const [first, ...rest] = mark.points;
      context.moveTo(first![0], first![1]);
      // Through the midpoints, each point a control: a smooth line however fast the pointer moved.
      rest.forEach((point, index) => {
        const next = rest[index + 1];
        if (next) context.quadraticCurveTo(point[0], point[1], (point[0] + next[0]) / 2, (point[1] + next[1]) / 2);
        else context.lineTo(point[0], point[1]);
      });
      if (!rest.length) context.lineTo(first![0] + 0.01, first![1]);
    } else if (mark.tool === 'rectangle') {
      context.rect(Math.min(mark.from[0], mark.to[0]), Math.min(mark.from[1], mark.to[1]), Math.abs(mark.to[0] - mark.from[0]), Math.abs(mark.to[1] - mark.from[1]));
    } else {
      const [left, right] = arrowHead(mark.from, mark.to, mark.width);
      context.moveTo(mark.from[0], mark.from[1]);
      context.lineTo(mark.to[0], mark.to[1]);
      context.moveTo(left[0], left[1]);
      context.lineTo(mark.to[0], mark.to[1]);
      context.lineTo(right[0], right[1]);
    }
    context.stroke();
  }
}

/** A marked-up picture's name: its own, as a PNG. */
export const markedUpName = (name: string) => `${name.replace(/\.[^./]+$/, '') || name || 'picture'}.png`;
