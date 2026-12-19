import {useEffect} from 'react';

/** How long a page's scroll bar stays after the scrolling stops. */
const SCROLL_BAR_LINGER_MS = 900;

export function useShownWhileScrolling(area: {current: HTMLElement | null}) {
  useEffect(() => {
    const element = area.current;
    if (!element) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const scrolled = () => {
      element.dataset.scrolling = '';
      clearTimeout(timer);
      timer = setTimeout(() => delete element.dataset.scrolling, SCROLL_BAR_LINGER_MS);
    };
    element.addEventListener('scroll', scrolled, {passive: true});
    return () => (element.removeEventListener('scroll', scrolled), clearTimeout(timer));
  }, [area]);
}
