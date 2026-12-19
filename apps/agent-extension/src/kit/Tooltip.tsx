// The kit's tooltip (conformance E6): shown at once while the pointer is on its control or the keyboard has focused it,
// 4 above it and sliding in, in the top layer so no scrolling box clips it. A `hint` popover, so it leaves an open menu
// open and closes on Escape.
import {useRef, type FocusEvent, type PointerEvent, type ReactNode} from 'react';

/** A tooltip for one control: spread `trigger` on the control and render `tip` beside it. Nothing shows without
 * content. The tip is not the control's description: a control's tooltip repeats its name (or its keys, which
 * `Keycaps` already gives a screen reader). */
export function useTooltip(content: ReactNode) {
  const tip = useRef<HTMLSpanElement>(null);
  const isOpen = () => tip.current?.matches(':popover-open') === true;
  const show = (source: HTMLElement) => {
    const element = tip.current;
    if (!element || typeof element.showPopover !== 'function' || isOpen()) return;
    // The control is the popover's source, so the tooltip is anchored to it (kit.css: position-area).
    (element.showPopover as (options: {source: HTMLElement}) => void)({source});
  };
  const hide = () => (isOpen() ? tip.current!.hidePopover() : undefined);
  const hasContent = content !== undefined && content !== null && content !== false && content !== '';
  return {
    trigger: {
      onPointerEnter: (event: PointerEvent<HTMLElement>) => show(event.currentTarget),
      onPointerLeave: hide,
      onPointerDown: hide,
      onFocus: (event: FocusEvent<HTMLElement>) => (event.target.matches(':focus-visible') ? show(event.currentTarget) : undefined),
      onBlur: hide,
    },
    tip: hasContent ? (
      <span ref={tip} role="tooltip" popover="hint" className="kit-tooltip">
        {content}
      </span>
    ) : null,
  };
}
