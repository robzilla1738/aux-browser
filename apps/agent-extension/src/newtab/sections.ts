
/** -1 is New chat (over Home), 0 Home, 1 Chats (under it). */
export type Section = -1 | 0 | 1;
export type Motion = {position: number; velocity: number};

/** The spring per unit mass, a little under critical damping: it arrives quickly and settles without a bounce you see. */
export const SPRING = {stiffness: 420, damping: 38};
/** The share of the page a swipe moves before it goes to the next section by itself. */
export const COMMIT = 0.16;
/** A flick, in pages a second, that goes to the next section however short it was. */
export const FLICK = 1.8;
/** The pause in wheel events that ends a swipe. */
export const IDLE_MS = 140;
/** How far past an end the page can be pulled, as a share of the page. */
const GIVE = 0.12;

/** Past the ends a swipe runs between (`low` to `high`), the page gives way less and less, toward GIVE. */
export function rubber(position: number, low: number, high: number): number {
  const over = position < low ? low - position : position > high ? position - high : 0;
  if (!over) return position;
  const given = GIVE * (1 - 1 / (1 + over / GIVE));
  return position < low ? low - given : high + given;
}

/** One step of the spring toward `target`, `seconds` long (at most a 30th, so a stalled frame cannot fling it). */
export function stepSpring({position, velocity}: Motion, target: number, seconds: number): Motion {
  const dt = Math.min(seconds, 1 / 30);
  const next = velocity + (-SPRING.stiffness * (position - target) - SPRING.damping * velocity) * dt;
  return {position: position + next * dt, velocity: next};
}

export const isAtRest = ({position, velocity}: Motion, target: number): boolean => Math.abs(position - target) < 0.0005 && Math.abs(velocity) < 0.02;

/** Where a swipe from `origin` toward `target`, let go at `position`, goes: on past COMMIT or on a flick that way, and back on
 * a flick back however far it came. */
export function landing(origin: Section, target: Section, position: number, velocity: number): Section {
  const way = Math.sign(target - origin), speed = velocity * way;
  return speed > -FLICK && ((position - origin) * way > COMMIT || speed > FLICK) ? target : origin;
}

export const NEW_CHAT_ENTRY = {auxNewTab: 'new-chat'} as const;
export const isNewChatEntry = (state: unknown): boolean => (state as {auxNewTab?: unknown} | null | undefined)?.auxNewTab === NEW_CHAT_ENTRY.auxNewTab;

/** A wheel event's vertical travel in pixels, whatever unit it came in. */
export const wheelPixels = (event: {deltaY: number; deltaMode: number}, pageHeight: number): number => event.deltaY * (event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? pageHeight : 1);

/** The section a wheel event starts a swipe toward from `section`, if it starts one: vertical, not a pinch, and toward a
 * section there is (pushing up from Home is Chats, pulling down is New chat). */
export function swipeTarget(section: Section, event: {deltaX: number; deltaY: number; ctrlKey: boolean}): Section | undefined {
  if (event.ctrlKey || Math.abs(event.deltaY) <= Math.abs(event.deltaX)) return undefined;
  const next = section + Math.sign(event.deltaY);
  return next >= -1 && next <= 1 ? (next as Section) : undefined;
}
