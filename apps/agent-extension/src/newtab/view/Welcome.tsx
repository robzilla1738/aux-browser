import {X} from 'lucide-react';
import {useEffect, useId, useRef, useState} from 'react';
import {ArtTile, type ArtHue, type ArtMotif} from '../../kit/ArtTile.tsx';
import {useFadeAway} from '../../kit/use-fade-away.ts';
import {t} from '../../strings/t.ts';

const STEPS: {motif: ArtMotif; hue: ArtHue; title: string; line: string}[] = [
  {motif: 'mark', hue: 'dusk', title: t('Ask Aux anything'), line: t('Type in the box on any new tab. Tab switches it between Search and Aux.')},
  {motif: 'read', hue: 'pink', title: t('Aux works in your tabs'), line: t('It can browse, read and act in pages. The access menu sets how much it asks first.')},
  {motif: 'dots', hue: 'blue', title: t('Your agent, your models'), line: t('Bring your own keys or the agent CLIs you’re signed in to, and pick one in the model menu.')},
  {motif: 'comets', hue: 'violet', title: t('Tell us what breaks'), line: t('Report Bug is in your profile menu, or type /feedback in any chat.')},
];

/** Whether the card is due, and putting it away for good. */
export type WelcomeFlag = {isDue(): Promise<boolean>; clear(): void};

export function Welcome({flag}: {flag: WelcomeFlag}) {
  const [isShown, setShown] = useState(false);
  const [step, setStep] = useState(0);
  const card = useRef<HTMLDivElement>(null);
  useFadeAway(card, isShown);
  const title = useId();
  useEffect(() => void flag.isDue().then(setShown, () => {}), []);
  const close = () => (setShown(false), flag.clear());
  useEffect(() => {
    if (!isShown) return;
    // Escape puts it away from the card itself, or from an empty field: words being typed keep theirs.
    const escape = (event: KeyboardEvent) => {
      const target = event.target as Element | null;
      if (event.key === 'Escape' && !event.defaultPrevented && (card.current?.contains(target) || !target?.closest('#nt-omnibox') || !document.getElementById('nt-field')?.textContent)) close();
    };
    window.addEventListener('keydown', escape);
    return () => window.removeEventListener('keydown', escape);
  }, [isShown]);
  if (!isShown) return null;
  const {motif, hue, title: heading, line} = STEPS[step]!;
  const isLast = step === STEPS.length - 1;
  return (
    <div ref={card} className="nt-welcome" role="dialog" aria-labelledby={title}>
      <ArtTile className="nt-welcome__art" motif={motif} hue={hue} motifKey={String(step)} />
      <button type="button" className="kit-button kit-button--ghost kit-button--icon-xs kit-button--pill nt-welcome__close" aria-label={t('Close')} onClick={close}>
        <X size={14} strokeWidth={1.75} aria-hidden />
      </button>
      <h2 key={heading} id={title}>{heading}</h2>
      <p key={line}>{line}</p>
      <div className="nt-welcome__foot">
        <span className="nt-welcome__dots" role="img" aria-label={t('Step {1} of {2}', step + 1, STEPS.length)}>
          {STEPS.map((_, index) => <span key={index} data-current={index === step || undefined} />)}
        </span>
        {step ? <button type="button" className="kit-button kit-button--ghost kit-button--sm" onClick={() => setStep(step - 1)}>{t('Back')}</button> : null}
        <button type="button" className="kit-button kit-button--default kit-button--sm" onClick={() => (isLast ? close() : setStep(step + 1))}>{isLast ? t('Start browsing') : t('Next')}</button>
      </div>
    </div>
  );
}
