/** Brings in what replaced something else in the same place, from the side it lies on: 1 is further in, -1 back out. */
export function arrive(element: HTMLElement, side: -1 | 1) {
  if (matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  const from = side * (getComputedStyle(element).direction === 'rtl' ? -8 : 8);
  element.animate({opacity: [0, 1], translate: [`${from}px 0`, '0 0']}, {duration: 150, easing: 'cubic-bezier(0, 0, .2, 1)'});
}
