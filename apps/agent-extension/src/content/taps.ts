
export const TAP_GAP_MS = 700;
export const ARMED_MS = 10_000;
export type Hotkey = 'Alt' | 'Shift' | 'Control' | 'Meta';

export type LassoSettings = {textSelectionEnabled?: boolean; lassoSelectionEnabled?: boolean; enabled?: boolean; hotkey?: Hotkey};

/** Defaults match Settings. A legacy master switch can still turn both gestures off. */
export const enabledKinds = (settings: LassoSettings | undefined) => ({
  text: settings?.enabled !== false && settings?.textSelectionEnabled !== false,
  lasso: settings?.enabled !== false && settings?.lassoSelectionEnabled !== false,
});

export type TapState = {isDown: boolean; isAlone: boolean; lastTapAt: number};
export const NO_TAPS: TapState = {isDown: false, isAlone: false, lastTapAt: -Infinity};
export const isHotkey = (key: string): key is Hotkey => key === 'Alt' || key === 'Shift' || key === 'Control' || key === 'Meta';

/** The state after one key event, and whether that event completed a double tap. */
export function tap(state: TapState, hotkey: Hotkey, event: {type: string; key: string; repeat?: boolean}, now: number): {state: TapState; isDouble: boolean} {
  if (event.type === 'keydown') {
    if (event.key !== hotkey) return {state: {...state, isAlone: false, lastTapAt: -Infinity}, isDouble: false};
    return {state: event.repeat ? state : {...state, isDown: true, isAlone: true}, isDouble: false};
  }
  if (event.key !== hotkey || !state.isDown) return {state: {...state, isDown: false}, isDouble: false};
  if (!state.isAlone) return {state: NO_TAPS, isDouble: false};
  const isDouble = now - state.lastTapAt <= TAP_GAP_MS;
  return {state: {isDown: false, isAlone: false, lastTapAt: isDouble ? -Infinity : now}, isDouble};
}
