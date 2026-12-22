// The member badge on New Tab (kit/Lanyard.tsx). On the first New Tab after setup (Aux 101's flag still stands) it drops
// in by itself, and Aux 101 waits until it is put away. An account from before the badge gets a card in Aux 101's place
// instead, once: it opens the badge with the account's real number. Either way it is shown once per account and profile
// (kit/badge.ts BADGE_SEEN_KEY); Settings › Account opens it any time.
import {X} from 'lucide-react';
import {lazy, Suspense, useEffect, useId, useRef, useState} from 'react';
import {ArtTile} from '../../kit/ArtTile.tsx';
import {isBadgeDue, memberOf, badgeDigits, type Member} from '../../kit/badge.ts';
import {useFadeAway} from '../../kit/use-fade-away.ts';
import {t} from '../../strings/t.ts';
import type {Around} from './Around.tsx';
import type {WelcomeFlag} from './Welcome.tsx';

const BadgeOverlay = lazy(() => import('../../kit/Lanyard.tsx').then(module => ({default: module.BadgeOverlay})));
const BadgeThumb = lazy(() => import('../../kit/Lanyard.tsx').then(module => ({default: module.BadgeThumb})));

/** Which badge number this profile last showed, and marking one shown. */
export type BadgeSeen = {get(): Promise<unknown>; set(number: number): void};

type Account = {mode?: string; authStatus?: string; memberNumber?: number; memberSince?: string; name?: string; email?: string};

/** `onSettled`: the badge has nothing more to show first (none is due, the card is up, or the dropped badge was put away).
 * `onCard`: whether its card stands over Home's foot, where What's new waits for it. */
export function MemberBadge({around, accountId, seen, welcome, onSettled, onCard, onPaused}: {around: Around; accountId: number; seen: BadgeSeen; welcome: WelcomeFlag | undefined; onSettled(): void; onCard(isUp: boolean): void; onPaused(paused: boolean): void}) {
  const [member, setMember] = useState<Member>();
  const [shown, setShown] = useState<'card' | 'badge'>();
  const card = useRef<HTMLDivElement>(null);
  useFadeAway(card, shown === 'card');
  const title = useId();
  useEffect(() => {
    onCard(shown === 'card');
  }, [shown]);
  useEffect(() => {
    let isCurrent = true;
    void (async () => {
      // The slot's own copy, which the daemon refreshes from the service at start. When that refresh didn't reach the
      // service (offline, or a name that didn't resolve yet), the service is asked here, which also keeps the number.
      const daemon = await around.loadDaemon();
      const account = (await daemon.query('accounts.get', {accountId})) as Account | null;
      if (!isCurrent) return;
      onPaused(account?.mode === 'cloud' && account.authStatus === 'paused');
      const isSignedIn = account?.mode === 'cloud' && account.authStatus !== 'paused';
      const found = !isSignedIn ? undefined : (memberOf(account) ?? memberOf(await daemon.query('accounts.auth.me', {accountId}).catch(() => null)));
      if (!isCurrent) return;
      if (!found || !isBadgeDue(found, await seen.get())) return onSettled();
      const isFirstNewTab = (await welcome?.isDue().catch(() => false)) ?? false;
      if (!isCurrent) return;
      setMember(found);
      if (isFirstNewTab) {
        seen.set(found.number);
        setShown('badge');
      } else {
        setShown('card');
        onSettled();
      }
    })().catch(() => isCurrent && onSettled());
    return () => void (isCurrent = false);
  }, [accountId]);
  if (!member || !shown) return null;
  if (shown === 'badge') return <Suspense fallback={null}><BadgeOverlay member={member} onClose={() => (setShown(undefined), onSettled())} /></Suspense>;
  const putAway = () => (seen.set(member.number), setShown(undefined));
  return (
    <div ref={card} className="nt-welcome nt-badge" role="dialog" aria-labelledby={title}>
      <ArtTile className="nt-welcome__art nt-badge__art" motif="mark" hue="dusk">
        <Suspense fallback={null}><BadgeThumb member={member} /></Suspense>
      </ArtTile>
      <button type="button" className="kit-button kit-button--ghost kit-button--icon-xs kit-button--pill nt-welcome__close" aria-label={t('Close')} onClick={putAway}>
        <X size={14} strokeWidth={1.75} aria-hidden />
      </button>
      <h2 id={title}>{t('Your Aux badge is here')}</h2>
      <p>{t('You’re member № {1}. Open it to see it hang, then share it if you like. It stays in Settings › Account.', badgeDigits(member.number))}</p>
      <div className="nt-welcome__foot">
        <span className="nt-welcome__dots" />
        <button type="button" className="kit-button kit-button--default kit-button--sm" onClick={() => (seen.set(member.number), setShown('badge'))}>
          {t('Open my badge')}
        </button>
      </div>
    </div>
  );
}
