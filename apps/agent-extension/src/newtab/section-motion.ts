// The motion between New Tab's sections (sections.ts, view/Sections.tsx): a two-finger vertical swipe follows the fingers
// and gives way past either end; once it has moved COMMIT or been flicked, the spring carries it on, and otherwise the
// spring takes it back when the fingers stop. One gesture is one swipe: its wheel events, the trackpad's momentum included, run until
// they pause or turn back (momentum never turns back, so events the other way are new fingers on the trackpad). A gesture is
// decided when it begins: one that something under the pointer took, a field or a list scrolling, stays that thing's to its
// end, and never becomes a swipe when it runs out of room. A swipe begun while the page still moves starts from where the
// page is.
import {COMMIT, IDLE_MS, isAtRest, landing, rubber, stepSpring, wheelPixels, type Motion, type Section} from './sections.ts';

export type SectionHost = {
  /** The section a wheel event starts a swipe toward from `from`, if it starts one. */
  target(from: Section, event: WheelEvent): Section | undefined;
  /** Whether something under the pointer scrolls the way a wheel event goes: the gesture it begins is that thing's. */
  scrolls?(event: WheelEvent): boolean;
  /** Draws the page where the motion has it, each frame it moves, with the section it is on its way to. */
  draw(motion: Motion, aim: Section): void;
  /** The page is now on its way to `section`. */
  aimed?(section: Section): void;
  /** The page has come to rest at `section`. */
  arrive(section: Section): void;
};

export type SectionMotion = {
  /** Goes to `to`, carried by the spring from where the page is, at `velocity` (pages a second). */
  go(to: Section, velocity?: number): void;
  /** Puts the page at `section` at once, with no swipe under way. */
  place(section: Section): void;
  stop(): void;
};

const reducedMotion = () => window.matchMedia('(prefers-reduced-motion: reduce)').matches;

/** Follows the window's wheel for `host`, starting at rest at `start`. */
export function createSectionMotion(host: SectionHost, start: Section): SectionMotion {
  let motion: Motion = {position: start, velocity: 0};
  let aim = start;
  let frame = 0;
  /** The swipe under way: the sections it runs between, where the page was when it began, how far the fingers have moved
   * (in pages), and whether it has gone on by itself. */
  let swipe: {origin: Section; target: Section; from: number; moved: number; at: number; velocity: number; isCommitted: boolean; way: number; lock?: {element: HTMLElement; scrollTop: number}; idle?: ReturnType<typeof setTimeout>} | undefined;
  /** A gesture something under the pointer took, which way its events last went, and the pause that ends it. */
  let passing: {way: number; idle: ReturnType<typeof setTimeout>} | undefined;

  /** Finds a scrollable ancestor at its boundary so a passive wheel swipe can keep it pinned if fingers reverse mid-swipe. */
  const findBoundaryScroller = (target: EventTarget | null): {element: HTMLElement; scrollTop: number} | undefined => {
    const ElementCtor = (globalThis as {HTMLElement?: typeof HTMLElement}).HTMLElement;
    if (!ElementCtor || !(target instanceof ElementCtor)) return undefined;
    for (let el: HTMLElement | null = target; el && el !== document.documentElement; el = el.parentElement) {
      if (el.scrollHeight <= el.clientHeight) continue;
      const {overflowY} = window.getComputedStyle(el);
      if (overflowY === 'auto' || overflowY === 'scroll') return {element: el, scrollTop: el.scrollTop};
    }
    return undefined;
  };

  const aimAt = (to: Section) => {
    aim = to;
    host.aimed?.(to);
  };
  const go = (to: Section, velocity = motion.velocity) => {
    aimAt(to);
    window.cancelAnimationFrame(frame);
    if (reducedMotion()) {
      motion = {position: to, velocity: 0};
      host.draw(motion, aim);
      return host.arrive(to);
    }
    motion = {...motion, velocity};
    let last = performance.now();
    const tick = (now: number) => {
      motion = stepSpring(motion, to, (now - last) / 1000);
      last = now;
      const isDone = isAtRest(motion, to);
      if (isDone) motion = {position: to, velocity: 0};
      host.draw(motion, aim);
      if (isDone) host.arrive(to);
      else frame = window.requestAnimationFrame(tick);
    };
    frame = window.requestAnimationFrame(tick);
  };
  const end = () => {
    if (swipe && !swipe.isCommitted) go(landing(swipe.origin, swipe.target, motion.position, swipe.velocity), swipe.velocity);
    swipe = undefined;
  };
  const wheel = (event: WheelEvent) => {
    const way = Math.sign(event.deltaY);
    const turnsBack = (from: number) => way !== 0 && from !== 0 && way !== from;
    if (passing) {
      clearTimeout(passing.idle);
      if (!turnsBack(passing.way)) {
        passing = {way: way || passing.way, idle: setTimeout(() => (passing = undefined), IDLE_MS)};
        return;
      }
      passing = undefined;
    }
    if (swipe?.isCommitted && turnsBack(swipe.way)) {
      clearTimeout(swipe.idle);
      swipe = undefined;
    }
    if (!swipe && host.scrolls?.(event)) {
      passing = {way, idle: setTimeout(() => (passing = undefined), IDLE_MS)};
      return;
    }
    const target = swipe ? undefined : host.target(aim, event);
    if (!swipe && target === undefined) return;
    const now = performance.now(), height = window.innerHeight || 1;
    swipe ??= {origin: aim, target: target!, from: motion.position, moved: 0, at: now, velocity: 0, isCommitted: false, way, lock: findBoundaryScroller(event.target)};
    if (swipe.lock && !swipe.isCommitted && swipe.lock.element.scrollTop !== swipe.lock.scrollTop) {
      swipe.lock.element.scrollTop = swipe.lock.scrollTop;
    }
    if (way) swipe.way = way;
    clearTimeout(swipe.idle);
    swipe.idle = setTimeout(end, IDLE_MS);
    // A swipe that has gone on takes the rest of its own events (the trackpad's momentum) until they pause.
    if (swipe.isCommitted) return;
    const step = wheelPixels(event, height) / height;
    swipe.moved += step;
    swipe.velocity = 0.7 * swipe.velocity + 0.3 * (step / Math.max((now - swipe.at) / 1000, 1 / 120));
    swipe.at = now;
    window.cancelAnimationFrame(frame);
    if (!reducedMotion()) {
      motion = {position: rubber(swipe.from + swipe.moved, Math.min(swipe.origin, swipe.target), Math.max(swipe.origin, swipe.target)), velocity: swipe.velocity};
      host.draw(motion, aim);
    }
    if (swipe.moved * Math.sign(swipe.target - swipe.origin) > COMMIT) {
      swipe.isCommitted = true;
      go(swipe.target, swipe.velocity);
    }
  };
  // New Tab's html/body have overflow: clip and overscroll-behavior: none, so keeping the window wheel listener
  // passive lets inner lists (.nt-chats, .nt-list__rows, embedded chat transcripts) scroll on the compositor thread.
  window.addEventListener('wheel', wheel, {passive: true});
  return {
    go,
    place(section) {
      window.cancelAnimationFrame(frame);
      clearTimeout(swipe?.idle);
      swipe = undefined;
      clearTimeout(passing?.idle);
      passing = undefined;
      motion = {position: section, velocity: 0};
      aimAt(section);
      host.draw(motion, aim);
    },
    stop() {
      window.removeEventListener('wheel', wheel);
      window.cancelAnimationFrame(frame);
      clearTimeout(swipe?.idle);
      clearTimeout(passing?.idle);
    },
  };
}
