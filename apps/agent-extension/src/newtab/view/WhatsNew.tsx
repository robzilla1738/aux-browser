// What's new: after Aux updates, the first New Tab shows this build's card, Aux 101's and the badge card's kind, until it
// is put away. Its button opens the build's release notes (page-rules.ts whatsNew). A new profile starts on its build
// with Aux 101 instead, and the card waits while the badge card stands there.
import {X} from 'lucide-react';
import {useEffect, useId, useRef, useState} from 'react';
import {ArtTile} from '../../kit/ArtTile.tsx';
import {useFadeAway} from '../../kit/use-fade-away.ts';
import {t} from '../../strings/t.ts';
import {buildOf, releaseNotesAddress, whatsNew} from '../page-rules.ts';
import type {Around} from './Around.tsx';
import type {WelcomeFlag} from './Welcome.tsx';

/** The build this profile last saw What's new for, and recording one. */
export type WhatsNewSeen = {get(): Promise<unknown>; set(build: number): void};

export function WhatsNew({around, seen, welcome}: {around: Around; seen: WhatsNewSeen; welcome: WelcomeFlag | undefined}) {
  const [build, setBuild] = useState<number>();
  const card = useRef<HTMLDivElement>(null);
  useFadeAway(card, build !== undefined);
  const title = useId();
  useEffect(() => {
    let isCurrent = true;
    void (async () => {
      const current = buildOf(await around.prefs.getBrowserVersion?.());
      const [last, isNewProfile] = await Promise.all([seen.get(), welcome?.isDue() ?? false]);
      if (!isCurrent || current === undefined) return;
      const due = whatsNew(current, last, isNewProfile);
      if (due === 'start') seen.set(current);
      else if (due === 'show') setBuild(current);
    })().catch(() => {});
    return () => void (isCurrent = false);
  }, []);
  const putAway = () => (build !== undefined && seen.set(build), setBuild(undefined));
  useEffect(() => {
    if (build === undefined) return;
    // Escape puts it away from the card itself, or from an empty field: words being typed keep theirs.
    const escape = (event: KeyboardEvent) => {
      const target = event.target as Element | null;
      if (event.key === 'Escape' && !event.defaultPrevented && (card.current?.contains(target) || !target?.closest('#nt-omnibox') || !document.getElementById('nt-field')?.textContent)) putAway();
    };
    window.addEventListener('keydown', escape);
    return () => window.removeEventListener('keydown', escape);
  }, [build]);
  if (build === undefined) return null;
  return (
    <div ref={card} className="nt-welcome" role="dialog" aria-labelledby={title}>
      <ArtTile className="nt-welcome__art" motif="mark" hue="aurora" />
      <button type="button" className="kit-button kit-button--ghost kit-button--icon-xs kit-button--pill nt-welcome__close" aria-label={t('Close')} onClick={putAway}>
        <X size={14} strokeWidth={1.75} aria-hidden />
      </button>
      <h2 id={title}>{t('Aux just updated')}</h2>
      <p>{t('Build {1} is here. See what’s new and what got fixed.', build)}</p>
      <div className="nt-welcome__foot">
        <span className="nt-welcome__dots" />
        <button type="button" className="kit-button kit-button--default kit-button--sm" onClick={() => (around.open(releaseNotesAddress(build)), putAway())}>
          {t('See what’s new')}
        </button>
      </div>
    </div>
  );
}
