import {useLayoutEffect, useRef, useState} from 'react';
import type {Placement} from './menu-position.ts';
import {trackMenu} from './track-menu.ts';

/** Native popovers dismiss and restore focus; their bounds must fit the page that actually hosts them. */
export function useMenuBounds(isOpen: boolean, width: number, maxHeight: number, placement: Placement | 'around') {
  const trigger = useRef<HTMLButtonElement>(null);
  const popup = useRef<HTMLDivElement>(null);
  // Native dismissal drops focus and shortcuts immediately. Keep the rows on
  // screen only while Chromium transitions the popover out of the top layer.
  const [retained, setRetained] = useState(false);
  useLayoutEffect(() => {
    const menu = popup.current;
    if (!menu || (placement !== 'around' && placement !== 'side')) return;
    if (isOpen) {
      setRetained(true);
      return;
    }
    if (!retained) return;
    // On Escape and light-dismiss React can commit inside beforetoggle,
    // before Chromium starts the display/overlay transitions. Inspect the
    // next rendering opportunity or we can unmount the rows mid-dismissal.
    if (!menu.offsetHeight || !menu.getAnimations) return setRetained(false);
    let cancelled = false;
    const frame = window.requestAnimationFrame(async () => {
      await Promise.allSettled(menu.getAnimations().map(animation => animation.finished));
      if (!cancelled) setRetained(false);
    });
    return () => {
      cancelled = true;
      window.cancelAnimationFrame(frame);
    };
  }, [isOpen, retained, placement]);
  useLayoutEffect(() => {
    const menu = popup.current;
    const button = trigger.current;
    if (!isOpen || !menu || !button) return;
    return trackMenu(menu, button, width, maxHeight, placement);
  }, [isOpen, width, maxHeight, placement]);
  return {trigger, popup, mounted: isOpen || retained};
}
