import type {Widget, WidgetDock, WidgetPosition, WidgetSize} from '../../../shared/widgets.ts';

export type Rect = {left: number; top: number; width: number; height: number};
export type Canvas = {width: number; height: number; obstacles: Rect[]; search?: Rect; footerTop?: number};
const gap = 12;
const widths: Record<WidgetSize, number> = {small: 185, medium: 240, wide: 408, large: 540};
const clamp = (n: number, min: number, max: number) => Math.min(Math.max(n, min), Math.max(max, min));
const right = (r: Rect) => r.left + r.width;
const bottom = (r: Rect) => r.top + r.height;
const fits = (a: Rect, b: Rect) => right(a) + gap <= b.left || right(b) + gap <= a.left || bottom(a) + gap <= b.top || bottom(b) + gap <= a.top;
const defaults: Record<WidgetDock, [number, number]> = {
  below: [0.5, 0.75],
  left: [0, 0.5],
  right: [1, 0.5],
  bottom: [0.5, 1],
  top: [0.5, 0],
  free: [0, 0],
};

/** Follow the in-flow footer when Home grows taller than the viewport. Using
 * scrollHeight here would include overflow from the widgets themselves. */
export function canvasBounds(width: number, viewport: number, obstacles: Rect[], footer: Rect | null): Canvas {
  const height = Math.max(viewport, footer ? bottom(footer) : 0);
  const top = Math.min(height - 48, footer?.top ?? height);
  return {width, height, footerTop: top, obstacles: [...obstacles, {left: 0, top, width, height: height - top}]};
}

export function sizeOnCanvas(canvas: Canvas, width: number, height: number) {
  return {width: clamp(width, 168, canvas.width - 2 * gap), height: clamp(height, 132, canvas.height - 2 * gap)};
}

export function freePosition(rect: Rect, canvas: Canvas): WidgetPosition {
  const {width, height} = sizeOnCanvas(canvas, rect.width, rect.height);
  return {
    dock: 'free',
    width,
    height,
    x: clamp((rect.left - gap) / Math.max(1, canvas.width - width - 2 * gap), 0, 1),
    y: clamp((rect.top - gap) / Math.max(1, canvas.height - height - 2 * gap), 0, 1),
  };
}

const magnet = 10;
type Guide = {offset: number; line: number; target: Rect};
export type Proposal = {position: WidgetPosition; vertical?: Guide; horizontal?: Guide};

/** Use the card's centre so a grip drag lands in the same slot as a face drag.
 * Each slot owns half the gutter, including the gap between wrapped rows. */
export function dropSlot(target: Rect, slots: Map<string, Rect>) {
  const x = target.left + target.width / 2, y = target.top + target.height / 2;
  for (const [id, rect] of slots) {
    if (x >= rect.left - gap / 2 && x < right(rect) + gap / 2 &&
        y >= rect.top - gap / 2 && y < bottom(rect) + gap / 2) return id;
  }
}

// Compare edges and centres on each axis independently. The same gutter is
// used for dragging next to a neighbour and for collision avoidance on reload.
function alignment(rect: Rect, axis: 'left' | 'top', frame: Rect, targets: Rect[], resize: boolean) {
  const length = axis === 'left' ? 'width' : 'height';
  const start = rect[axis], size = rect[length];
  let best: Guide | undefined;
  function consider(offset: number, line: number, target: Rect) {
    if (Math.abs(offset) > magnet || (best && Math.abs(offset) >= Math.abs(best.offset))) return;
    best = {offset, line, target};
  }
  for (const target of [...targets, frame]) {
    const a = target[axis], b = a + target[length], mid = (a + b) / 2;
    if (!resize) {
      consider(a - start, a, target);
      consider(mid - (start + size / 2), mid, target);
      if (target !== frame) consider(b + gap - start, b + gap, target);
    }
    consider(b - (start + size), b, target);
    if (target !== frame) consider(a - gap - (start + size), a - gap, target);
  }
  return best;
}

export function propose(widget: Widget, rect: Rect, canvas: Canvas, peers: Rect[], resize: boolean, snap: boolean): Proposal {
  const dock = widget.position?.dock;
  // A smaller window may have clamped a custom size. Moving a card must
  // leave that preference intact for when the window grows again.
  const size = resize ? sizeOnCanvas(canvas, rect.width, rect.height) : {
    width: widget.position?.width ?? rect.width,
    height: widget.position?.height ?? rect.height,
  };
  if (resize && dock && dock !== 'below' && dock !== 'free') return {position: {dock, ...size}};
  const frame = {left: gap, top: gap, width: canvas.width - 2 * gap, height: (canvas.footerTop ?? canvas.height) - 2 * gap};
  // Keep corners free. Only dock along the middle of an edge, where the
  // grouped cards will actually land. Option bypasses both kinds of snap.
  if (!resize && snap) {
    const x = (rect.left + rect.width / 2) / canvas.width;
    const y = (rect.top + rect.height / 2) / canvas.height;
    if (x >= 0.3 && x <= 0.7 && rect.height < frame.height) {
      if (rect.top <= gap + magnet) return {position: {dock: 'top', ...size}};
      if (bottom(rect) >= bottom(frame) - magnet) return {position: {dock: 'bottom', ...size}};
    }
    if (y >= 0.3 && y <= 0.7 && rect.width < frame.width) {
      if (rect.left <= gap + magnet) return {position: {dock: 'left', ...size}};
      if (right(rect) >= right(frame) - magnet) return {position: {dock: 'right', ...size}};
    }
  }
  const targets = canvas.search ? [...peers, canvas.search] : peers;
  const vertical = snap ? alignment(rect, 'left', frame, targets, resize) : undefined;
  const horizontal = snap ? alignment(rect, 'top', frame, targets, resize) : undefined;
  const dx = vertical?.offset ?? 0, dy = horizontal?.offset ?? 0;
  const aligned = resize
    ? {...rect, width: rect.width + dx, height: rect.height + dy}
    : {...rect, left: rect.left + dx, top: rect.top + dy};
  const position = freePosition(aligned, canvas);
  return {position: resize ? position : {...position, ...size}, vertical, horizontal};
}

function dimensions(widget: Widget, canvas: Canvas) {
  const pos = widget.position!;
  return sizeOnCanvas(canvas, pos.width ?? widths[widget.size], pos.height ?? (widget.size === 'large' ? 215 : 136));
}

// Pack before testing obstacles. A centered footer notice should lift the dock
// as one unit, never send its two halves to opposite sides of the window.
export function bottomDock(widgets: Widget[], canvas: Canvas) {
  type Row = {width: number; height: number; cells: Map<string, Rect>};
  const rows: Row[] = [];
  for (const widget of widgets) {
    if (widget.position?.dock !== 'bottom') continue;
    const {width, height} = dimensions(widget, canvas);
    let row = rows.at(-1);
    if (!row || row.width + gap + width > canvas.width - 2 * gap) {
      row = {width: 0, height: 0, cells: new Map()};
      rows.push(row);
    }
    const left = row.width ? row.width + gap : 0;
    row.cells.set(widget.id, {left, top: 0, width, height});
    row.width = left + width;
    row.height = Math.max(row.height, height);
  }
  const cells = new Map<string, Rect>();
  let height = 0;
  for (const row of rows) {
    const left = Math.max(gap, Math.floor((canvas.width - row.width) / 2));
    height += row.height + (height ? gap : 0);
    for (const [id, r] of row.cells) cells.set(id, {...r, left: left + r.left, top: height - r.height});
  }
  return {cells, height};
}

function shareRow(row: Rect[], occupied: Rect[], available: number, width: number, height: number, desiredX: number) {
  const rowWidth = row.reduce((sum, r) => sum + r.width + gap, width);
  if (rowWidth > available - 2 * gap) return;
  const leading = desiredX + width / 2 < available / 2;
  const left = Math.floor((available - rowWidth) / 2);
  const shift = left + (leading ? width + gap : 0) - row[0]!.left;
  const extra = {left: leading ? left : left + rowWidth - width, top: bottom(row[0]!) - height, width, height};
  const others = occupied.filter(r => !row.includes(r));
  const shifted = row.map(r => ({...r, left: r.left + shift}));
  if (![...shifted, extra].every(r => r.top >= gap && others.every(box => fits(r, box)))) return;
  // Commit only after the entire row fits. These are local placement rectangles.
  for (const r of row) r.left += shift;
  if (leading) row.unshift(extra);
  else row.push(extra);
  return extra;
}

export function arrange(widgets: Widget[], canvas: Canvas): Map<string, Rect> {
  const placed = new Map<string, Rect>();
  const occupied = [...canvas.obstacles];
  const bottomGroup = bottomDock(widgets, canvas);
  const lastRow: Rect[] = [];
  let origin = canvas.height - gap - bottomGroup.height;
  // Work up from the lower edge, moving past each conflicting obstacle.
  for (const box of [...occupied].sort((a, b) => b.top - a.top)) {
    for (const r of bottomGroup.cells.values()) {
      if (!fits({...r, top: origin + r.top}, box)) origin = box.top - gap - bottomGroup.height;
    }
  }
  if (origin < gap) origin = occupied.reduce((y, r) => Math.max(y, bottom(r) + gap), canvas.height + gap);
  for (const [id, r] of bottomGroup.cells) {
    const cell = {...r, top: origin + r.top};
    placed.set(id, cell);
    if (bottom(r) === bottomGroup.height) lastRow.push(cell);
    occupied.push(cell);
  }
  const floating = widgets.filter(w => w.position && w.position.dock !== 'below' && w.position.dock !== 'bottom');
  const cards = floating.map(widget => ({widget, pos: widget.position!, ...dimensions(widget, canvas)}));
  // Center the entire group, preserving the user's order even when card sizes differ.
  const offsets = new Map<string, number>();
  for (const dock of ['top', 'left', 'right']) {
    const group = cards.filter((card) => card.pos.dock === dock);
    const horizontal = dock === 'top';
    const length = horizontal ? 'width' : 'height';
    const total = group.reduce((sum, card) => sum + card[length] + gap, -gap);
    let start = Math.max(gap, Math.floor((canvas[length] - total) / 2));
    for (const card of group) {
      offsets.set(card.widget.id, start);
      start += card[length] + gap;
    }
  }
  for (const {widget, pos, width, height} of cards) {
    const dock = pos.dock;
    const [x, y] = defaults[dock];
    const dx = canvas.width - width - 2 * gap,
      dy = canvas.height - height - 2 * gap;
    const desiredX = dock === 'top' ? offsets.get(widget.id)! : gap + (dock === 'free' ? (pos.x ?? x) : x) * dx;
    const desiredY = dock === 'left' || dock === 'right' ? offsets.get(widget.id)! : gap + (dock === 'free' ? (pos.y ?? y) : y) * dy;
    const xs = new Set([desiredX, gap, dx + gap]),
      ys = new Set([desiredY, gap, dy + gap]);
    for (const block of occupied) {
      xs.add(right(block) + gap).add(block.left - width - gap);
      ys.add(bottom(block) + gap).add(block.top - height - gap);
    }
    let best: Rect | undefined,
      distance = Infinity;
    for (const top of ys)
      for (const left of xs) {
        if (left < gap || left > dx + gap || top < gap || top > dy + gap) continue;
        const score =
          (left - desiredX) ** 2 * (dock === 'left' || dock === 'right' ? 16 : 1) +
          (top - desiredY) ** 2 * (dock === 'top' ? 16 : 1);
        if (score >= distance) continue;
        const candidate = {top, left, width, height};
        if (!occupied.every((box) => fits(candidate, box))) continue;
        best = candidate;
        distance = score;
      }
    // A centered dock can leave two unusable half-gaps. Before overflowing,
    // share its last row on the side closest to the drop. Do not change the
    // saved dock of any card, so a larger window restores the requested edge or free position.
    if (!best && lastRow.length) {
      best = shareRow(lastRow, occupied, canvas.width, width, height, desiredX);
    }
    // A short window can scroll. No card is discarded or allowed to obscure the field.
    if (!best) best = {left: gap, top: occupied.reduce((y, r) => Math.max(y, bottom(r) + gap), canvas.height + gap), width, height};
    occupied.push(best);
    placed.set(widget.id, best);
  }
  return placed;
}
