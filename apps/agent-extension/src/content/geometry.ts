
export type Point = {x: number; y: number};
export type Box = {left: number; top: number; right: number; bottom: number};
export type Size = {width: number; height: number};
export type Placement = 'top-left' | 'bottom-right';

export const EDGE = 16;
const clamp = (value: number, low: number, high: number) => Math.min(Math.max(value, low), Math.max(low, high));

// ---- Placement (5a)

/** Which end of the selection the person finished at. A drag decides; without one, a backwards selection is top-left. */
export function placementOf(drag: {press: Point; release: Point} | undefined, isBackwards: boolean): Placement {
  const moved = drag && (drag.press.x !== drag.release.x || drag.press.y !== drag.release.y);
  if (!moved) return isBackwards ? 'top-left' : 'bottom-right';
  const {press, release} = drag;
  return release.y < press.y || (release.y === press.y && release.x < press.x) ? 'top-left' : 'bottom-right';
}

/** The handle's corner for an anchor rectangle, kept 16 from the viewport's edges. */
export function handlePosition(anchor: Box, placement: Placement, size: number, viewport: Size): Point {
  const x = placement === 'top-left' ? anchor.left - size + 8 : anchor.right - 8;
  const y = placement === 'top-left' ? anchor.top - size + 8 : anchor.bottom - 8;
  return {x: clamp(x, EDGE, viewport.width - size), y: clamp(y, EDGE, viewport.height - size)};
}

/** The popup's corner: below the anchor's left, kept 16 from every edge. */
export const popupPosition = (anchor: Box, popup: Size, viewport: Size): Point => ({
  x: clamp(anchor.left - 20, EDGE, viewport.width - popup.width - EDGE),
  y: clamp(anchor.bottom + 14, EDGE, viewport.height - popup.height - EDGE),
});

export function regionAnchor(boxes: Box[], viewport: Size): {box: Box; isInView: boolean} | undefined {
  if (!boxes.length) return undefined;
  const box = {left: Math.min(...boxes.map(item => item.left)), top: Math.min(...boxes.map(item => item.top)), right: Math.max(...boxes.map(item => item.right)), bottom: Math.max(...boxes.map(item => item.bottom))};
  return {box, isInView: box.bottom > 0 && box.top < viewport.height && box.right > 0 && box.left < viewport.width};
}

// ---- A Lasso loop (5b)

export const LOOP = {pointGap: 2, drawAfter: 16, minPoints: 4, minSide: 16, minSampleSide: 12, minOverlap: 0.08, gridFloor: 24, smoothGap: 4, minWithin: 0.5};

export const boundsOf = (points: Point[]): Box => ({
  left: Math.min(...points.map(point => point.x)),
  top: Math.min(...points.map(point => point.y)),
  right: Math.max(...points.map(point => point.x)),
  bottom: Math.max(...points.map(point => point.y)),
});
const areaOf = (box: Box) => Math.max(0, box.right - box.left) * Math.max(0, box.bottom - box.top);
const overlapOf = (a: Box, b: Box) => areaOf({left: Math.max(a.left, b.left), top: Math.max(a.top, b.top), right: Math.min(a.right, b.right), bottom: Math.min(a.bottom, b.bottom)});

/** Whether a new point is far enough from the last to be kept while drawing. */
export const isNewPoint = (last: Point | undefined, next: Point) => !last || Math.hypot(next.x - last.x, next.y - last.y) >= LOOP.pointGap;

/** The area a stroke encloses once closed (the shoelace formula), whichever way round it was drawn. */
export function areaInside(points: Point[]): number {
  let twice = 0;
  for (let index = 0, previous = points.length - 1; index < points.length; previous = index++) twice += points[previous]!.x * points[index]!.y - points[index]!.x * points[previous]!.y;
  return Math.abs(twice) / 2;
}

/** Whether a finished stroke is a loop at all: four points or more, at least 16 by 16, and enclosing at least half of
 * 16 × 16, so a click, a jiggle or a straight swipe selects nothing. */
export function isLoop(points: Point[]): boolean {
  if (points.length < LOOP.minPoints) return false;
  const box = boundsOf(points);
  return box.right - box.left >= LOOP.minSide && box.bottom - box.top >= LOOP.minSide && areaInside(points) >= LOOP.minSide ** 2 / 2;
}

/**
 * The stroke as it is drawn: resampled every 4 px along its length, then softened once with a 1-2-1 kernel, so sparse
 * samples and whole-pixel pointer noise both become an even line. An open stroke keeps its ends where the pointer was;
 * a closed one runs on along its closing edge back to the start and is softened all the way round. The same points
 * draw the loop and decide what it encloses, so what is selected is what was seen.
 */
export function smoothPath(points: Point[], isClosed: boolean): Point[] {
  if (points.length < 2) return points.map(point => ({...point}));
  const route = isClosed ? [...points, points[0]!] : points;
  const even: Point[] = [{...route[0]!}];
  let travelled = 0;
  for (let index = 1; index < route.length; index++) {
    const from = route[index - 1]!;
    const to = route[index]!;
    const length = Math.hypot(to.x - from.x, to.y - from.y);
    let at = LOOP.smoothGap - travelled;
    for (; at <= length; at += LOOP.smoothGap) even.push({x: from.x + ((to.x - from.x) * at) / length, y: from.y + ((to.y - from.y) * at) / length});
    travelled = length - (at - LOOP.smoothGap);
  }
  const last = route.at(-1)!;
  const end = even.at(-1)!;
  // Open, the line ends at the pointer; closed, a last sample just short of the start would only make a kink.
  if (!isClosed && (end.x !== last.x || end.y !== last.y)) even.push({...last});
  if (isClosed && even.length > 1 && Math.hypot(end.x - even[0]!.x, end.y - even[0]!.y) < LOOP.smoothGap / 2) even.pop();
  const count = even.length;
  if (count < 3) return even;
  return even.map((point, index) => {
    if (!isClosed && (index === 0 || index === count - 1)) return point;
    const before = even[(index - 1 + count) % count]!;
    const after = even[(index + 1) % count]!;
    return {x: (before.x + 2 * point.x + after.x) / 4, y: (before.y + 2 * point.y + after.y) / 4};
  });
}

/** SVG path data for a smoothed stroke: a Catmull-Rom curve through every point, as cubic Béziers, to 1/100 px. */
export function curvePath(points: Point[], isClosed: boolean): string {
  const count = points.length;
  if (!count) return '';
  const n = (value: number) => String(Math.round(value * 100) / 100);
  const at = (index: number) => points[isClosed ? (index + count) % count : Math.min(Math.max(index, 0), count - 1)]!;
  const parts = [`M${n(points[0]!.x)} ${n(points[0]!.y)}`];
  if (count < 3) parts.push(...points.slice(1).map(point => `L${n(point.x)} ${n(point.y)}`));
  else
    for (let index = 0; index < (isClosed ? count : count - 1); index++) {
      const [before, from, to, after] = [at(index - 1), at(index), at(index + 1), at(index + 2)];
      parts.push(`C${n(from.x + (to.x - before.x) / 6)} ${n(from.y + (to.y - before.y) / 6)} ${n(to.x - (after.x - from.x) / 6)} ${n(to.y - (after.y - from.y) / 6)} ${n(to.x)} ${n(to.y)}`);
    }
  if (isClosed) parts.push('Z');
  return parts.join('');
}

/** The path as distinct whole-pixel points; undefined when it is too small to sample. */
export function samplePath(points: Point[]): Point[] | undefined {
  const seen = new Set<string>();
  const path = points.map(point => ({x: Math.round(point.x), y: Math.round(point.y)})).filter(point => !seen.has(`${point.x},${point.y}`) && seen.add(`${point.x},${point.y}`));
  if (path.length < 3) return undefined;
  const box = boundsOf(path);
  return box.right - box.left >= LOOP.minSampleSide && box.bottom - box.top >= LOOP.minSampleSide ? path : undefined;
}

/** Whether a point is inside a loop by its winding number: inside wherever the loop goes round it, so a stroke that
 * overlaps its own start still holds what it went round twice, as its fill shows. */
export function isInside(point: Point, polygon: Point[]): boolean {
  let winding = 0;
  for (let index = 0, previous = polygon.length - 1; index < polygon.length; previous = index++) {
    const a = polygon[previous]!;
    const b = polygon[index]!;
    const side = (b.x - a.x) * (point.y - a.y) - (point.x - a.x) * (b.y - a.y);
    if (a.y <= point.y) {
      if (b.y > point.y && side > 0) winding++;
    } else if (b.y <= point.y && side < 0) winding--;
  }
  return winding !== 0;
}

/** Where to look for elements: every third point of the path and its last, and a grid inside the loop. */
export function samplePoints(path: Point[]): Point[] {
  const points = path.filter((_, index) => index % 3 === 0 || index === path.length - 1);
  const box = boundsOf(path);
  const spacing = Math.max(LOOP.gridFloor, Math.sqrt(areaOf(box) / 64));
  for (let y = box.top + spacing / 2; y < box.bottom; y += spacing) for (let x = box.left + spacing / 2; x < box.right; x += spacing) if (isInside({x, y}, path)) points.push({x, y});
  return points;
}

/** Whether an element's box counts as enclosed by the loop. */
export function isEnclosed(element: Box, path: Point[]): boolean {
  if (areaOf(element) === 0 || overlapOf(element, boundsOf(path)) / areaOf(element) < LOOP.minOverlap) return false;
  const corners = [
    {x: (element.left + element.right) / 2, y: (element.top + element.bottom) / 2},
    {x: element.left, y: element.top},
    {x: element.right, y: element.top},
    {x: element.left, y: element.bottom},
    {x: element.right, y: element.bottom},
  ];
  return corners.some(corner => isInside(corner, path)) || path.some(point => point.x >= element.left && point.x <= element.right && point.y >= element.top && point.y <= element.bottom);
}

/** Whether an enclosed element lies mostly inside the loop's box: at least half of it. The outermost such elements are
 * what was circled, so their markup is the region's code. */
export const isWithin = (element: Box, loop: Box): boolean => areaOf(element) > 0 && overlapOf(element, loop) / areaOf(element) >= LOOP.minWithin;

export type ElementRecord = {selector: string; tagName: string; role?: string; text?: string; alt?: string; src?: string; href?: string; area?: number};

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? '' : 's'}`;

/** A picture supplies the region's summary even when the page omitted its alt text. */
export function describeRegion(found: ElementRecord[]): {elements: ElementRecord[]; elementSummary: string; text: string; previewImage?: string} | undefined {
  const seen = new Set<string>();
  const elements = found.map(({area: _, ...record}) => record).filter(record => !seen.has(JSON.stringify(record)) && seen.add(JSON.stringify(record)));
  const images = found.filter(record => record.src).sort((a, b) => (b.area ?? 0) - (a.area ?? 0));
  const largest = images[0];
  const hasText = elements.some(record => record.text);
  const elementSummary = largest?.alt
    ? `${largest.alt}${images.length > 1 ? ` and ${images.length - 1} more visual elements` : ''}`
    : images.length
      ? `${plural(images.length, 'visual element')}${hasText ? ' with surrounding text' : ''}`
      : plural(elements.length, 'element');
  const lines = [elementSummary, ...elements.flatMap(record => [record.alt && `Image alt: ${record.alt}`, record.text && `Element text: ${record.text}`])].filter(line => line !== undefined && line !== '');
  if (!hasText && !largest && !elements.some(record => record.alt)) return undefined;
  return {elements, elementSummary, text: [...new Set(lines)].join('\n').slice(0, 24_000), ...(largest?.src ? {previewImage: largest.src} : {})};
}
