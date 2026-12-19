// Pure motion and geometry math for the browser agent's live cursor.
// Mirrors apps/computer-use-helper/Sources/AuxComputerUse/CursorMotion.swift so the browser cursor
// shares the exact glide pacing, upward-bowed cubic Bezier arc, and timing curve of Computer Use.

export type Point = {x: number; y: number};
export type ViewportSize = {width: number; height: number};
export type MouseButton = 'left' | 'right' | 'middle';

export type CursorAction =
  | {kind: 'move'; x: number; y: number; buttons?: number; animate?: boolean}
  | {kind: 'press'; x: number; y: number; button?: MouseButton; clickCount?: number; buttons?: number; animate?: boolean}
  | {kind: 'release'; x: number; y: number; button?: MouseButton; clickCount?: number; animate?: boolean}
  | {kind: 'click'; x: number; y: number; button?: MouseButton; clickCount?: number; animate?: boolean}
  | {kind: 'focus'; x: number; y: number; animate?: boolean}
  | {kind: 'type'; x?: number; y?: number; animate?: boolean}
  | {kind: 'scroll'; x?: number; y?: number; deltaX?: number; deltaY?: number; animate?: boolean}
  | {kind: 'navigate'}
  | {kind: 'hide'};

/** Back-to-back action window (CursorMotion.swift `quickGap = 0.4`). */
export const QUICK_GAP_MS = 400;
/** Rest delay after a glide finishes before gentle idle sway starts (GhostCursor.swift `0.45`). */
export const IDLE_DELAY_MS = 450;
/** Inactivity timeout before the cursor softly fades out and removes its DOM host. */
export const FADE_OUT_DELAY_MS = 2800;
/** Show/hide opacity fade duration (GhostCursor.swift `0.15`). */
export const FADE_MS = 150;
/** Minimum interval between subtle typing pulses so rapid keystrokes never spam rings. */
export const TYPE_PULSE_THROTTLE_MS = 420;

/** Exact canonical inner arrow path from assets/brand/arch-mark.svg (80x80 inner coordinate space). */
export const AUX_CURSOR_PATH =
  'm50.38 52.49-7.44-12.09c-0.62-1.08-1.79-1.67-2.99-1.67s-2.37 0.71-3.01 1.77l-7.35 12.02c-0.7 1.2-0.35 2.87 0.84 3.79 1.14 0.8 2.74 0.5 3.78-0.38 1.87-1.62 3.73-2.8 5.71-2.8 2.11 0 4.07 1.24 5.88 2.8 1.09 0.88 2.57 1.18 3.78 0.43 1.24-0.81 1.5-2.56 0.8-3.87z';

/** Whole viewBox side in CSS px (matches GhostCursor.markSide = 64 -> ~17.8 x 14.7 px arrow). */
export const MARK_SIDE_PX = 64;
/** Apex hotspot inside the 80x80 SVG space (511.36 / 12.8, 495.744 / 12.8). */
export const HOTSPOT_SVG = {x: 39.95, y: 38.73} as const;
/** Apex hotspot offset in CSS px inside the 64px SVG box. */
export const HOTSPOT_PX = {
  x: (HOTSPOT_SVG.x / 80) * MARK_SIDE_PX,
  y: (HOTSPOT_SVG.y / 80) * MARK_SIDE_PX,
} as const;

/** Logarithmic glide duration in ms: quick for a short hop, capped at 750 ms for a long reach. */
export function glideDurationMs(from: Point, to: Point): number {
  const distance = Math.hypot(to.x - from.x, to.y - from.y);
  if (distance < 1) return 0;
  return Math.min(750, Math.max(220, 220 + 90 * Math.log2(1 + distance / 24)));
}

/** True when a new action starts within QUICK_GAP_MS of the previous glide's end. */
export function isBackToBack(lastEndMs: number | undefined, nowMs: number): boolean {
  return lastEndMs !== undefined && nowMs >= lastEndMs && nowMs - lastEndMs <= QUICK_GAP_MS;
}

/** Back-to-back glide pace: one-third of usual duration, floored at 60 ms so it never teleports. */
export function quickDurationMs(durationMs: number): number {
  return durationMs > 0 ? Math.max(60, durationMs / 3) : 0;
}

/** Two control points for the gentle upward-bowed cubic Bezier arc (CursorMotion.controls). */
export function bezierControls(from: Point, to: Point): [Point, Point] {
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const distance = Math.hypot(dx, dy);
  if (distance < 1) return [from, to];
  const side = dx >= 0 ? -1 : 1;
  const nx = (-dy / distance) * side;
  const ny = (dx / distance) * side;
  const height = Math.min(60, distance * 0.12);
  return [
    {x: from.x + dx * 0.3 + nx * height, y: from.y + dy * 0.3 + ny * height},
    {x: from.x + dx * 0.75 + nx * height * 0.6, y: from.y + dy * 0.75 + ny * height * 0.6},
  ];
}

/** Point on the cubic Bezier curve at parameter t in [0, 1]. */
export function bezierPoint(t: number, start: Point, c1: Point, c2: Point, end: Point): Point {
  const clamped = Math.min(1, Math.max(0, t));
  const u = 1 - clamped;
  const a = u * u * u;
  const b = 3 * u * u * clamped;
  const c = 3 * u * clamped * clamped;
  const d = clamped * clamped * clamped;
  return {
    x: a * start.x + b * c1.x + c * c2.x + d * end.x,
    y: a * start.y + b * c1.y + c * c2.y + d * end.y,
  };
}

// Evaluates 1D cubic Bezier with endpoints (0, 0) and (1, 1) and control coordinates (p1, p2).
const sampleCurve = (t: number, p1: number, p2: number) => ((1 - 3 * p2 + 3 * p1) * t + (3 * p2 - 6 * p1)) * t * t + 3 * p1 * t;
const sampleDerivative = (t: number, p1: number, p2: number) => (3 * (1 - 3 * p2 + 3 * p1) * t + 2 * (3 * p2 - 6 * p1)) * t + 3 * p1;

/** Matches GhostCursor's CAMediaTimingFunction(controlPoints: 0.32, 0.0, 0.18, 1.0). */
export function easeGhost(progress: number): number {
  if (progress <= 0) return 0;
  if (progress >= 1) return 1;
  const x1 = 0.32;
  const y1 = 0.0;
  const x2 = 0.18;
  const y2 = 1.0;
  let t = progress;
  for (let i = 0; i < 6; i++) {
    const err = sampleCurve(t, x1, x2) - progress;
    if (Math.abs(err) < 1e-6) break;
    const slope = sampleDerivative(t, x1, x2);
    if (Math.abs(slope) < 1e-6) break;
    t = Math.min(1, Math.max(0, t - err / slope));
  }
  return sampleCurve(t, y1, y2);
}

/** Pulls a point inside the viewport bounds; non-finite values fall back to 0. */
export function clampToViewport(point: Point, viewport: ViewportSize): Point {
  const maxX = Math.max(0, Number.isFinite(viewport.width) ? viewport.width : 0);
  const maxY = Math.max(0, Number.isFinite(viewport.height) ? viewport.height : 0);
  const x = Number.isFinite(point.x) ? point.x : 0;
  const y = Number.isFinite(point.y) ? point.y : 0;
  return {x: Math.min(Math.max(x, 0), maxX), y: Math.min(Math.max(y, 0), maxY)};
}

/** Where the cursor gently enters from on first appearance in a tab, avoiding a jump from (0, 0). */
export function initialEntryPoint(target: Point, viewport: ViewportSize): Point {
  const clamped = clampToViewport(target, viewport);
  const nearTopLeft = clamped.x < 120 && clamped.y < 100;
  const candidate = nearTopLeft
    ? {x: clamped.x + 88, y: clamped.y + 62}
    : {x: Math.max(24, clamped.x - Math.min(180, clamped.x * 0.45)), y: Math.max(20, clamped.y - Math.min(120, clamped.y * 0.45))};
  return clampToViewport(candidate, viewport);
}

/** Small bounded directional nudge (<= 6 px) for wheel/scroll awareness. */
export function scrollNudge(deltaX: number, deltaY: number): Point {
  const dx = Number.isFinite(deltaX) ? deltaX : 0;
  const dy = Number.isFinite(deltaY) ? deltaY : 0;
  const distance = Math.hypot(dx, dy);
  if (distance < 1) return {x: 0, y: 0};
  const magnitude = Math.min(6, Math.max(2.5, Math.log2(1 + distance / 30) * 2.2));
  return {x: (dx / distance) * magnitude, y: (dy / distance) * magnitude};
}

/** Scale factor that keeps the cursor arrow a constant physical size across browser zoom levels. */
export function inverseZoomScale(zoomFactor: number | undefined): number {
  return zoomFactor !== undefined && Number.isFinite(zoomFactor) && zoomFactor > 0 ? 1 / zoomFactor : 1;
}
