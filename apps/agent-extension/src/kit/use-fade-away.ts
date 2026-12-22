import {useLayoutEffect, type RefObject} from 'react';

/** Lets an absolutely placed pane fade where it stood once React has taken it out. The pane itself goes back in for the
 * fade, so its pictures and scroll place stay, out of reach of the pointer, the keyboard and a screen reader. */
export function useFadeAway(pane: RefObject<HTMLElement | null>, isShown: boolean) {
  useLayoutEffect(() => {
    const node = pane.current;
    const parent = node?.parentElement;
    if (!node?.animate || !parent) return;
    return () => {
      if (node.isConnected || !parent.isConnected || !globalThis.matchMedia?.('(prefers-reduced-motion: no-preference)').matches) return;
      node.inert = true;
      node.ariaHidden = 'true';
      for (const named of [node, ...node.querySelectorAll('[id]')]) named.removeAttribute('id');
      Object.assign(node.style, {animation: 'none', transition: 'none'});
      parent.append(node);
      void node.animate({opacity: [1, 0]}, {duration: 120, easing: 'ease-out', fill: 'forwards'}).finished.catch(() => {}).then(() => node.remove());
    };
  }, [isShown]);
}
