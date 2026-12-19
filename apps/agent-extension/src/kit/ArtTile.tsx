// Aux's glow tile (art-tile.css): soft light in a hue, a motif of moving light, and grain. Onboarding's tile beside its
// steps and New Tab's first tour draw from it. Decoration: what it stands beside names itself in words.
import type {CSSProperties, ReactNode} from 'react';
import {Heart} from 'lucide-react';
import {MARK_PATHS} from '../content/mark.ts';
import './art-tile.css';

export type ArtMotif = 'mark' | 'heart' | 'seal' | 'binary' | 'comets' | 'streaks' | 'spaces' | 'read' | 'dots';
export type ArtHue = 'dusk' | 'aurora' | 'violet' | 'ember' | 'amber' | 'pink' | 'blue' | 'jade';

const vars = (values: Record<string, number>) => Object.fromEntries(Object.entries(values).map(([name, value]) => [`--aux-motif-${name}`, value])) as CSSProperties;

/** Columns of ones and zeros, scattered but the same every time; each column is drawn twice so it can fall forever. */
const bit = (column: number, row: number) => ((Math.imul(column * 92821 + row * 68917 + 7, 2654435761) >>> 16) % 7 < 3 ? '1' : '0');
const BITS = Array.from({length: 16}, (_, column) => Array.from({length: 40}, (_, row) => bit(column, row)).join('\n'));

/** Lines of a page; widths are each line's words, in % of the row. */
const LINES = [[30, 18, 26], [22, 38], [42, 14, 22], [26, 32], [18, 28, 24], [36, 20], [24, 30, 16]];
const Lines = ({isLit = false}: {isLit?: boolean}) => (
  <span className={isLit ? 'art-read art-read--lit' : 'art-read'}>
    {LINES.map((line, n) => (
      <span key={n}>
        {line.map((width, k) => (
          <i key={k} style={vars({w: width})} />
        ))}
      </span>
    ))}
  </span>
);

/** Two Spaces' tabs, swapping every few seconds as the switcher's light moves between its dots. */
const SPACE_TABS = [
  [62, 48, 70, 40],
  [44, 66, 52, 58],
];

/** The Aux mark, white and still. */
const Mark = () => (
  <svg className="art-mark" viewBox="8 10 64 58" focusable="false" aria-hidden>
    {MARK_PATHS.map(d => (
      <path key={d} d={d} fill="currentColor" />
    ))}
  </svg>
);

function Motif({motif}: {motif: ArtMotif}) {
  if (motif === 'mark') return <Mark />;
  if (motif === 'heart') return (
    <span className="art-heart">
      <Heart className="art-heart__outline" strokeWidth={0.55} />
      <Heart className="art-heart__outline" strokeWidth={0.55} />
      <Heart className="art-heart__mark" fill="currentColor" strokeWidth={1.25} />
    </span>
  );
  if (motif === 'seal')
    return (
      <span className="art-seal">
        {Array.from({length: 12}, (_, n) => (
          <i key={n} style={vars({n})} />
        ))}
      </span>
    );
  if (motif === 'binary')
    return (
      <span className="art-binary">
        {BITS.map((column, n) => (
          <span key={n} style={vars({n: n % 7})}>
            {column}
            {'\n'}
            {column}
          </span>
        ))}
      </span>
    );
  if (motif === 'comets')
    return (
      <>
        {[0, 1, 2, 3, 4, 5, 6, 7].map(n => (
          <span key={n} className="art-comet" style={vars({n})}>
            <i />
          </span>
        ))}
      </>
    );
  if (motif === 'streaks')
    return (
      <>
        {[0, 1, 2, 3, 4, 5].map(n => (
          <i key={n} className="art-streak" style={vars({n})} />
        ))}
      </>
    );
  if (motif === 'spaces')
    return (
      <span className="art-spaces">
        <span className="art-spaces__switch">
          <i />
          <i />
          <b />
        </span>
        <span className="art-spaces__list">
          {SPACE_TABS.map((tabs, k) => (
            <span key={k} className="art-spaces__set" data-set={k}>
              {tabs.map((width, n) => (
                <span key={n} data-on={n === 0 || undefined}>
                  <b />
                  <i style={vars({w: width})} />
                </span>
              ))}
            </span>
          ))}
        </span>
      </span>
    );
  if (motif === 'read')
    return (
      <>
        <Lines />
        <Lines isLit />
      </>
    );
  return (
    <span className="art-dots-field">
      <span />
      <span />
    </span>
  );
}

/** One tile. `hue` paints it (else the hue an ancestor's `data-art-hue` gives); `motifKey` changes as the motif should
 * arrive again (a new step); `children` stand in for the motif's own drawing (onboarding's mark, which builds itself). */
export function ArtTile({motif, hue, motifKey = motif, className = '', children}: {motif: ArtMotif; hue?: ArtHue; motifKey?: string; className?: string; children?: ReactNode}) {
  return (
    <span className={`art-tile ${className}`.trim()} data-art-hue={hue} aria-hidden>
      <span className="art-tile__glow" />
      <span key={motifKey} className="art-tile__motif" data-motif={motif}>
        {children ?? <Motif motif={motif} />}
      </span>
      <span className="art-tile__grain" />
    </span>
  );
}
