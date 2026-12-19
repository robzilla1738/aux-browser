import type {Direction} from '../strings/dir.ts';

export type Placement = 'below' | 'below-end' | 'above' | 'above-start' | 'side';

// Use the actual side of the panel. Even in LTR the browser can flip a
// flyout to the left when the trigger sits against the window edge.
export function headingToFlyout(
  event: Pick<PointerEvent, 'clientX' | 'clientY' | 'movementX' | 'movementY'>,
  bounds: Pick<DOMRect, 'left' | 'right' | 'top' | 'bottom'>,
) {
  if (!event.movementX) return false;
  const distance = (event.movementX > 0 ? bounds.left : bounds.right) - event.clientX;
  if (distance / event.movementX <= 0) return false;
  const projected = event.clientY + event.movementY * distance / event.movementX;
  return projected >= bounds.top - 16 && projected <= bounds.bottom + 16;
}

// Grow from the button even when the viewport forces the menu to flip.
// Use layout coordinates so the opening scale can't affect its own origin.
export function menuOrigin(anchor: Pick<DOMRect, 'left'|'top'|'width'|'height'>, left: number, top: number) {
  return `${anchor.left + anchor.width / 2 - left}px ${anchor.top + anchor.height / 2 - top}px`;
}

export function anchorMenu(menu: HTMLElement, trigger: Element) {
  menu.style.transformOrigin = menuOrigin(trigger.getBoundingClientRect(), menu.offsetLeft, menu.offsetTop);
}

/** Fit the menu around its trigger. The trigger sits 20px into the
 * panel (4px inset plus half a 32px row), on the edge nearest the click. */
export function wrappedMenuPosition(
  anchor: Pick<DOMRect, 'left'|'top'|'width'|'height'>,
  size: {width: number; height: number},
  viewport: {width: number; height: number},
) {
  const x = anchor.left + anchor.width / 2, y = anchor.top + anchor.height / 2;
  const width = Math.min(size.width, Math.max(0, viewport.width - 16));
  const inset = Math.min(Math.max(20, anchor.width / 2 + 4), width / 2);
  const left = Math.max(8, Math.min(x < viewport.width / 2 ? x - inset : x + inset - width, viewport.width - width - 8));
  const above = y > viewport.height / 2;
  const edge = Math.max(0, (above ? viewport.height - y : y) - 20);
  const maxHeight = Math.max(0, viewport.height - edge - 8);
  const top = above ? viewport.height - edge - Math.min(size.height, maxHeight) : edge;
  return {left, top, width, maxHeight, above, iconX: x - left};
}

/** Fit a popup to the document viewport, including an embedded side panel's small viewport. `below-end`: below, its
 * inline-end edge at the trigger's (a control at a header's end). `above-start`: above, its inline-start edge at the
 * trigger's (a card over a control at the start of a row). */
export function menuPosition(
  anchor: {left: number; right: number; top: number; bottom: number},
  size: {width: number; height: number},
  viewport: {width: number; height: number},
  placement: Placement,
  dir: Direction = 'ltr',
) {
  const margin = 8;
  const gap = placement === 'side' ? 8 : 4;
  const width = Math.min(size.width, Math.max(0, viewport.width - margin * 2));
  const limit = Math.max(0, viewport.height - margin * 2);
  const height = Math.min(size.height, limit);
  const isAbove = placement === 'above' || placement === 'above-start';
  const rtl = dir === 'rtl';
  const alignEnd = placement === 'above' || placement === 'below-end';
  let left =
    placement === 'side'
      ? (rtl ? anchor.left - gap - width : anchor.right + gap)
      : (alignEnd !== rtl ? anchor.right - width : anchor.left);
  let top = anchor.top - 6;
  let maxHeight = limit;
  if (placement === 'side') {
    if (!rtl && left + width > viewport.width - margin) left = anchor.left - gap - width;
    else if (rtl && left < margin) left = anchor.right + gap;
  } else {
    // When neither side fits, scroll on the roomier side instead of covering the trigger.
    const above = anchor.top - gap - margin;
    const below = viewport.height - margin - gap - anchor.bottom;
    const openAbove = isAbove ? height <= above || above > below : height > below && above > below;
    if (height > above && height > below) maxHeight = Math.max(0, above, below);
    top = openAbove ? anchor.top - gap - Math.min(height, maxHeight) : anchor.bottom + gap;
  }
  return {
    left: Math.max(margin, Math.min(left, viewport.width - margin - width)),
    top: Math.max(margin, Math.min(top, viewport.height - margin - Math.min(height, maxHeight))),
    width,
    maxHeight,
  };
}
