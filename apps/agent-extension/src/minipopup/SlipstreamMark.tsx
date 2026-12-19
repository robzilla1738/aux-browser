import {MARK_PATHS, MARK_VIEW_BOX} from '../content/mark.ts';

export function SlipstreamMark({size = 18}: {size?: number}) {
  return <svg viewBox={MARK_VIEW_BOX} width={size} height={size} fill="var(--aux-text)" aria-hidden>
    {MARK_PATHS.map(d => <path key={d} d={d} />)}
  </svg>;
}
