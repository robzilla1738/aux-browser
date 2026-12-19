// Run in a page (hit-targets.test.mjs): every control in view whose centre a press would not reach, because something that
// is neither the control nor part of it lies over it there. A dialog or menu that is open over the page is meant to.
export function coveredControls() {
  const CONTROLS = 'button, a[href], input:not([type=hidden]), select, textarea, summary, [role=button], [role=tab], [role=menuitem], [role=menuitemradio], [role=option], [role=checkbox], [role=switch], [role=radio], [role=link]';
  const named = element => `${element.tagName.toLowerCase()}${typeof element.className === 'string' && element.className ? `.${element.className.trim().split(/\s+/).join('.')}` : ''}`;
  /** What of `element` its scrolling ancestors and the window leave in view. */
  const inView = element => {
    let {left, top, right, bottom} = element.getBoundingClientRect();
    for (let up = element.parentElement; up; up = up.parentElement) {
      const style = getComputedStyle(up);
      if (style.overflowX === 'visible' && style.overflowY === 'visible') continue;
      const box = up.getBoundingClientRect();
      [left, top, right, bottom] = [Math.max(left, box.left), Math.max(top, box.top), Math.min(right, box.right), Math.min(bottom, box.bottom)];
    }
    [left, top, right, bottom] = [Math.max(left, 0), Math.max(top, 0), Math.min(right, innerWidth), Math.min(bottom, innerHeight)];
    return right - left >= 1 && bottom - top >= 1 ? {x: (left + right) / 2, y: (top + bottom) / 2} : undefined;
  };
  const covered = [];
  for (const control of document.querySelectorAll(CONTROLS)) {
    const style = getComputedStyle(control), box = control.getBoundingClientRect();
    // Not a target: disabled or inert, not drawn, or drawn by something else (a checkbox clipped away under its label).
    if (control.disabled || control.closest('[inert], fieldset:disabled') || style.pointerEvents === 'none' || !control.checkVisibility({visibilityProperty: true, opacityProperty: true})) continue;
    if (box.width <= 1 || box.height <= 1 || style.clipPath !== 'none') continue;
    const centre = inView(control);
    if (!centre) continue;
    const hit = document.elementFromPoint(centre.x, centre.y);
    if (!hit || hit === control || control.contains(hit) || hit.closest('label')?.contains(control) || hit.closest('label')?.control === control) continue;
    // A control inside a control (a row's own button): the inner one is the target there.
    if (hit.closest(CONTROLS)?.contains(control)) continue;
    if (hit.closest(':modal, :popover-open') && !hit.closest(':modal, :popover-open').contains(control)) continue;
    covered.push(`${named(control)} "${(control.getAttribute('aria-label') || control.textContent || '').trim().slice(0, 40)}" is under ${named(hit)}`);
  }
  return covered;
}
