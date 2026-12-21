import {ChevronLeft, CornerDownLeft} from 'lucide-react';
import {useEffect, useRef, useState, type ReactNode} from 'react';
import {MARK_PATHS} from '../content/mark.ts';
import {Field} from './Field.tsx';
import {pressesWayOn, type Step} from './steps.ts';
import {t} from '../strings/t.ts';
import {useShownWhileScrolling} from '../kit/use-shown-while-scrolling.ts';

export function Dots({steps, current}: {steps: readonly Step[]; current: Step}) {
  return (
    <ol className="setup-dots" aria-label={t('Step {1} of {2}', steps.indexOf(current) + 1, steps.length)}>
      {steps.map(step => (
        <li key={step} aria-current={step === current ? 'step' : undefined} />
      ))}
    </ol>
  );
}

/** The Aux mark in the page's ink: no tile and no glow behind it. */
export const Orb = ({className = ''}: {className?: string}) => (
  <span className={`setup-orb ${className}`.trim()} aria-hidden>
    <svg className="setup-orb__mark" viewBox="8 10 64 58" focusable="false">
      {MARK_PATHS.map(d => (
        <path key={d} d={d} fill="currentColor" />
      ))}
    </svg>
  </span>
);

const BUILD_MS = 1750;
const SETTLE_MS = 1300;
/** The mark in Welcome's and Done's tile, as the site's hero brings it in: lit cells build the arch from its foot up, then
 * give way to the solid mark, which holds still. With Reduce Motion only the solid mark shows. */
export function HeroMark() {
  const [phase, setPhase] = useState<'build' | 'solid' | 'done'>(() => (matchMedia('(prefers-reduced-motion: reduce)').matches ? 'done' : 'build'));
  useEffect(() => {
    if (phase === 'done') return;
    const solid = setTimeout(() => setPhase('solid'), BUILD_MS);
    const done = setTimeout(() => setPhase('done'), BUILD_MS + SETTLE_MS);
    return () => (clearTimeout(solid), clearTimeout(done));
  }, []);
  return (
    <span className="setup-hero-mark" data-phase={phase} aria-hidden>
      {phase === 'done' ? null : (
        <span className="setup-hero-mark__cells">
          <Field shape={{kind: 'arch', rows: 22}} palette="white" buildMs={BUILD_MS} />
        </span>
      )}
      <Orb className="setup-hero-mark__solid" />
    </span>
  );
}

/** The Return key on a step's main button: the icon set's own glyph at the button's stroke, not a text character. */
export const ReturnMark = () => <CornerDownLeft className="setup-return" size={14} strokeWidth={2} aria-hidden />;

export type WayOn = {label: string; isDisabled?: boolean; isSecondary?: boolean; /** Shown on hover (Skip's in the password step). */ tooltip?: string; onPress(): void};

/** One step's page: the mark, its title and subtitle, its body, and the footer with Back and the way on. */
/** `leftLink`: a muted ghost button at the footer's left in Back's place (recovery's "Use another email"). `mark`: a picture in
 * the Aux mark's place (Welcome's hero mark). `isCentred`: the footer's buttons centred, with no Back (Welcome, Done). */
export function StepPage({title, subtitle, onBack, others = [], wayOn, hasMark = true, mark, isCentred = false, leftLink, children}: {title: string; subtitle?: string; onBack?: (() => void) | undefined; others?: WayOn[]; wayOn?: WayOn | undefined; hasMark?: boolean; mark?: ReactNode; isCentred?: boolean; leftLink?: {label: string; isDisabled?: boolean; onPress(): void}; children?: ReactNode}) {
  const scroller = useRef<HTMLDivElement>(null);
  useShownWhileScrolling(scroller);
  // Enter presses the step's main action, unless a control or a dialog has it. A secondary way on (Restore's "Continue
  // without sync") is not the main action: it takes a press of its own.
  useEffect(() => {
    if (!wayOn || wayOn.isDisabled || wayOn.isSecondary) return;
    const onKey = (event: KeyboardEvent) => {
      const target = event.target;
      if (!(target instanceof HTMLElement) || target.isContentEditable || event.defaultPrevented || event.isComposing) return;
      if (pressesWayOn({key: event.key, repeat: event.repeat, hasModifier: event.metaKey || event.ctrlKey || event.altKey || event.shiftKey, targetTag: target.tagName, isLink: target.closest('a') !== null, isDialogOpen: document.querySelector('dialog[open]') !== null})) {
        event.preventDefault();
        wayOn.onPress();
      }
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [wayOn]);
  // Welcome and Done stand as the site's hero: their buttons right under the words. Every other step keeps its footer at
  // the window's foot, Back at the left and the way on at the right.
  const footer =
    onBack || leftLink || others.length || wayOn ? (
      <footer className="setup-step__footer" data-centred={isCentred || undefined}>
        {isCentred ? null : leftLink ? (
          <button type="button" className="kit-button kit-button--ghost setup-button setup-step__link" disabled={leftLink.isDisabled} onClick={leftLink.onPress}>
            {leftLink.label}
          </button>
        ) : onBack ? (
          <button type="button" className="kit-button kit-button--secondary setup-button setup-button--back" onClick={onBack}>
            <ChevronLeft size={16} strokeWidth={1.75} aria-hidden />
            {t('Back')}
          </button>
        ) : (
          <span />
        )}
        <span>
          {others.map(other => (
            <button key={other.label} type="button" className="kit-button kit-button--secondary setup-button" title={other.tooltip} disabled={other.isDisabled} onClick={other.onPress}>
              {other.label}
            </button>
          ))}
          {wayOn ? (
            <button type="button" className={`kit-button ${wayOn.isSecondary ? 'kit-button--secondary' : 'kit-button--default'} setup-button`} data-way-on disabled={wayOn.isDisabled} onClick={wayOn.onPress}>
              {wayOn.label}
              {wayOn.isSecondary ? null : <ReturnMark />}
            </button>
          ) : null}
        </span>
      </footer>
    ) : null;
  return (
    <div className="setup-step">
      <div className="setup-step__scroll" ref={scroller}>
        <header className="setup-step__header">
          {mark ?? (hasMark ? <Orb className="setup-mark" /> : null)}
          <h1>{title}</h1>
          {subtitle ? <p>{subtitle}</p> : null}
        </header>
        {/* Welcome has no body: an empty one would lift the centred header by its padding (the VM rerun on dev-110). */}
        {children ? <div className="setup-step__body">{children}</div> : null}
        {isCentred ? footer : null}
      </div>
      { }
      {isCentred ? null : footer}
    </div>
  );
}
