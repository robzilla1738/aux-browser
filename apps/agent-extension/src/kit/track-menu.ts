import {isElementRtl} from '../strings/dir.ts';
import {menuOrigin, menuPosition, wrappedMenuPosition, type Placement} from './menu-position.ts';

// Showing a popover can send a pointerleave to the button without the
// mouse ever moving. Wait for a physical exit before allowing hover again.
let restoreHover: (() => void) | undefined;
export function pauseHover(menu: HTMLElement, button: HTMLElement) {
  restoreHover?.();
  button.dataset.quietHover = menu.dataset.quietHover = '';
  const restore = () => {
    delete button.dataset.quietHover;
    delete menu.dataset.quietHover;
    window.removeEventListener('pointermove', moved, true);
    document.documentElement.removeEventListener('pointerleave', restore);
    restoreHover = undefined;
  };
  const moved = ({clientX: x, clientY: y, target}: PointerEvent) => {
    if (target instanceof Element && menu.contains(target) && target.closest('.kit-menu__toggle')) return;
    const control = button.getBoundingClientRect();
    if (x < control.left || x >= control.right || y < control.top || y >= control.bottom) restore();
  };
  restoreHover = restore;
  window.addEventListener('pointermove', moved, true);
  document.documentElement.addEventListener('pointerleave', restore);
}

// A flyout can open while its parent is scaling. Measure the row relative to
// the painted pane, then project it back into the pane's final layout box.
function menuAnchor(button: HTMLElement, parent: Element | null) {
  const row = button.getBoundingClientRect();
  if (!parent) return row;
  const style = getComputedStyle(parent);
  const scale = Number(style.scale);
  if (!scale || scale === 1) return row;
  const pane = parent.getBoundingClientRect();
  return new DOMRect(
    parseFloat(style.left) + (row.left - pane.left) / scale,
    parseFloat(style.top) + (row.top - pane.top) / scale,
    row.width / scale,
    row.height / scale,
  );
}

/** Keep a native popover aligned to its control through resize and scrolling.
 * Shared by the component kit and the lightweight Notes document. */
export function trackMenu(menu: HTMLElement, button: HTMLElement, width: number, maxHeight: number, placement: Placement | 'around') {
  const parent = placement === 'side' ? button.closest('.kit-menu') : null;
  const position = () => {
    const viewport = {width: document.documentElement.clientWidth, height: document.documentElement.clientHeight};
    const limit = Math.min(maxHeight, Math.max(0, viewport.height - 16));
    const anchor = menuAnchor(button, parent);
    const panelWidth = placement === 'around' ? Math.max(width, anchor.width + 8) : width;
    Object.assign(menu.style, {width: `${Math.min(panelWidth, Math.max(0, viewport.width - 16))}px`, minWidth: '0', maxWidth: 'none', maxHeight: `${limit}px`});
    // offsetHeight ignores the popover's opening scale animation.
    const height = menu.offsetHeight;
    let bounds;
    let wrappedAbove;
    if (placement === 'around') {
      const fit = wrappedMenuPosition(anchor, {width: panelWidth, height}, viewport);
      bounds = fit;
      wrappedAbove = fit.above;
      menu.dataset.triggerEdge = fit.above ? 'bottom' : 'top';
      menu.dataset.triggerSide = fit.iconX > fit.width / 2 ? 'right' : 'left';
      menu.style.setProperty('--aux-menu-trigger-width', Math.min(anchor.width, fit.width - 8) + 'px');
      menu.style.setProperty('--aux-menu-trigger-x', fit.iconX + 'px');
    } else {
      bounds = menuPosition(anchor, {width, height}, viewport, placement, isElementRtl(menu) ? 'rtl' : 'ltr');
    }
    // Keep upward-opening popovers anchored through lazy loads and live content changes.
    const fittedHeight = Math.min(height, bounds.maxHeight);
    const above = wrappedAbove ?? (placement !== 'side' && bounds.top + fittedHeight <= anchor.top);
    const bottom = viewport.height - bounds.top - fittedHeight;
    Object.assign(menu.style, {
      transformOrigin: menuOrigin(anchor, bounds.left, bounds.top),
      maxHeight: `${Math.min(limit, bounds.maxHeight)}px`,
      left: `${bounds.left}px`, right: 'auto', top: above ? 'auto' : `${bounds.top}px`,
      bottom: above ? `${bottom}px` : 'auto', positionTryFallbacks: 'none',
    });
  };
  const onClose = (event: Event) => {
    if (event.target === menu && (button.matches(':hover') || menu.querySelector(':scope > .kit-menu__toggle:hover'))) {
      pauseHover(menu, button);
    }
  };
  if (placement === 'around') {
    pauseHover(menu, button);
    menu.addEventListener('beforetoggle', onClose, true);
  }
  position();
  const observer = new window.ResizeObserver(position);
  observer.observe(menu);
  observer.observe(button);
  const onScroll = (event: Event) => {
    if (event.target instanceof Node && event.target.contains(button)) position();
  };
  window.addEventListener('resize', position);
  window.addEventListener('scroll', onScroll, true);
  return () => {
    menu.removeEventListener('beforetoggle', onClose, true);
    observer.disconnect();
    window.removeEventListener('resize', position);
    window.removeEventListener('scroll', onScroll, true);
  };
}
