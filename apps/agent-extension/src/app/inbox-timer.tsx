// The running timers on chat rows ("Working 2m 14s", "Waiting 40s"): one clock for the page, ticking each second, heard
// only by the timers on screen, so a long list costs nothing for the rows scrolled away.
import {useEffect, useRef, useState} from 'react';
import {elapsed} from './chat-row.ts';

const listeners = new Set<() => void>();
let clock: ReturnType<typeof setInterval> | undefined;
function listen(listener: () => void): () => void {
  listeners.add(listener);
  clock ??= setInterval(() => listeners.forEach(each => each()), 1000);
  return () => {
    listeners.delete(listener);
    if (listeners.size || !clock) return;
    clearInterval(clock);
    clock = undefined;
  };
}

/** How long since `since` (ms), kept current while it is on screen. */
export function Elapsed({since}: {since: number}) {
  const ref = useRef<HTMLSpanElement>(null);
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const node = ref.current, follow = () => (setNow(Date.now()), listen(() => setNow(Date.now())));
    if (!node || typeof IntersectionObserver === 'undefined') return follow();
    let stop: (() => void) | undefined;
    const observer = new IntersectionObserver(([entry]) => {
      stop?.();
      stop = entry?.isIntersecting ? follow() : undefined;
    });
    observer.observe(node);
    return () => (observer.disconnect(), stop?.());
  }, []);
  return <span ref={ref} className="app-elapsed">{elapsed(since, now)}</span>;
}
