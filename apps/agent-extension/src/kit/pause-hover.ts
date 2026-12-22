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
