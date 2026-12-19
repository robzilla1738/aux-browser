// A page's two-finger vertical swipe (New Tab's sections, and New chat's way back to New Tab) gives way to anything under
// the pointer that can still scroll.

/** A field of words that scrolls: its words are read by scrolling it, so a swipe begun over it is never the page's. */
const isTextField = (element: Element) => (element as HTMLElement).isContentEditable || element.matches('textarea, input');

export function scrollsFirst(target: EventTarget | null, deltaY: number): boolean {
  for (let element = target instanceof window.Element ? target : null; element && element !== document.documentElement; element = element.parentElement) {
    if (element.matches('.nt-results, [popover], dialog')) return true;
    const {overflowY} = window.getComputedStyle(element);
    if ((overflowY !== 'auto' && overflowY !== 'scroll') || element.scrollHeight <= element.clientHeight) continue;
    if (isTextField(element)) return true;
    if (deltaY > 0 ? element.scrollTop + element.clientHeight < element.scrollHeight - 1 : element.scrollTop > 0) return true;
  }
  return false;
}
