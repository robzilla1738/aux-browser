import {displayPoint} from './simulator-display.ts';

const bound = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));

export const pointerDuration = (start: number, end: number) => bound(Math.round(end - start), 1, 10_000);

/** Positive browser scroll moves the content up, the same as swiping the device toward its top. */
export function wheelSwipe(x: number, y: number, dx: number, dy: number, durationMs: number) {
  const scale = Math.max(1, Math.abs(dx) / 0.85, Math.abs(dy) / 0.85);
  dx /= scale;
  dy /= scale;
  x = bound(x, 0.025 + Math.max(0, dx), 0.975 + Math.min(0, dx));
  y = bound(y, 0.025 + Math.max(0, dy), 0.975 + Math.min(0, dy));
  return {x, y, toX: x - dx, toY: y - dy, durationMs: bound(Math.round(durationMs), 75, 300)};
}

/** A trackpad produces many wheel samples per finger movement. Send one combined stroke per input window. */
export function listenForSimulatorWheel(image: HTMLImageElement, ready: () => boolean, send: (args: ReturnType<typeof wheelSwipe>) => void) {
  let pending: {x: number; y: number; dx: number; dy: number; start: number; last: number} | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  function cancel() {
    clearTimeout(timer);
    timer = undefined;
    pending = undefined;
  }
  function flush() {
    timer = undefined;
    if (!pending) return;
    if (!ready()) {
      timer = setTimeout(flush, 80);
      return;
    }
    const {x, y, dx, dy, start, last} = pending;
    pending = undefined;
    if (dx || dy) send(wheelSwipe(x, y, dx, dy, last - start));
  }
  function wheel(event: WheelEvent) {
    // Ctrl-wheel is pinch zoom in Chromium. Leave browser and OS modifier gestures alone.
    if (!event.cancelable || event.ctrlKey || event.metaKey || event.altKey || event.buttons || !(event.deltaX || event.deltaY)) return;
    const rect = image.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    event.preventDefault();
    const xy = displayPoint(event.clientX, event.clientY, rect);
    pending ??= {...xy, dx: 0, dy: 0, start: event.timeStamp, last: event.timeStamp};
    const horizontal = event.shiftKey && !event.deltaX;
    const dx = horizontal ? event.deltaY : event.deltaX;
    const dy = horizontal ? 0 : event.deltaY;
    const line = event.deltaMode === 1 ? 16 : 1;
    pending.dx += event.deltaMode === 2 ? dx : dx * line / rect.width;
    pending.dy += event.deltaMode === 2 ? dy : dy * line / rect.height;
    pending.last = event.timeStamp;
    timer ??= setTimeout(flush, 80);
  }
  image.addEventListener('wheel', wheel, {passive: false});
  // A new explicit interaction supersedes undelivered momentum.
  document.addEventListener('pointerdown', cancel, true);
  document.addEventListener('keydown', cancel, true);
  window.addEventListener('blur', cancel);
  return () => {
    cancel();
    image.removeEventListener('wheel', wheel);
    document.removeEventListener('pointerdown', cancel, true);
    document.removeEventListener('keydown', cancel, true);
    window.removeEventListener('blur', cancel);
  };
}
