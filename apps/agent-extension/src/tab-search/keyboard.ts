
export type KeyIntent = 'next' | 'previous' | 'commit';


/** The toggle shortcut as shipped, not as the user remapped it; the host handles the remapped one. */
export const isCloseShortcut = (press: {key: string; metaKey: boolean; ctrlKey: boolean; shiftKey: boolean}) => (press.metaKey || press.ctrlKey) && press.shiftKey && press.key.toLowerCase() === 'a';

/** What a key pressed in the field does. Keys pressed while an input method composes belong to it. */
export function fieldKeyIntent(press: {key: string; isComposing: boolean}): KeyIntent | undefined {
  if (press.isComposing) return undefined;
  if (press.key === 'ArrowDown') return 'next';
  if (press.key === 'ArrowUp') return 'previous';
  if (press.key === 'Enter') return 'commit';
  return undefined;
}

/** The selected index after one step through `count` rows, wrapping at both ends. */
export const stepSelection = (selected: number, count: number, step: 1 | -1): number => (count === 0 ? 0 : (selected + step + count) % count);

/** The selection kept in range when the list changes length; the first row when rows return. */
export const clampSelection = (selected: number, count: number): number => Math.max(0, Math.min(selected, count - 1));
