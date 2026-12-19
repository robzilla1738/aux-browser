import {useEffect, useRef} from 'react';

/** The pointer rests this long before a card opens, and may leave this long before it closes: time to cross to the card. */
const OPEN_AFTER_MS = 120, CLOSE_AFTER_MS = 150;

/** Hover intent for a card over a chip: `onMouseEnter`, `onMouseLeave` and `onMouseDown` for the element that holds both.
 * Entering the card, which that element holds, cancels the close. Focus and presses set the state themselves, and a press
 * drops whatever was waiting, so a card can't open after the press that acted. */
export function useHoverCard(setOpen: (isOpen: boolean) => void) {
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  const after = (delay: number, isOpen: boolean) => {
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setOpen(isOpen), delay);
  };
  return {onMouseEnter: () => after(OPEN_AFTER_MS, true), onMouseLeave: () => after(CLOSE_AFTER_MS, false), onMouseDown: () => clearTimeout(timer.current)};
}
