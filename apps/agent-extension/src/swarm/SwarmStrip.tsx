import {Network} from 'lucide-react';
import {t} from '../strings/t.ts';
import {lazy, Suspense, useSyncExternalStore} from 'react';
import type {Chat} from '../chat/session/store.ts';
import {useChatSwarm} from './use-swarm.ts';

const noSession = () => undefined;
const LazySwarmStripView = lazy(() => import('./SwarmStripView.tsx').then(module => ({default: module.SwarmStripView})));

/** Full pages already have a board beside the chat. Reopen it from the header without covering the draft. */
export function SwarmStrip({chat, onOpenBoard, opensBeside = false}: {chat: Chat; onOpenBoard?: ((swarmId: string) => void) | undefined; opensBeside?: boolean}) {
  const sessionId = useSyncExternalStore(chat.session.subscribe, () => chat.session.get()?.id ?? noSession());
  const started = useSyncExternalStore(chat.swarmStarted.subscribe, chat.swarmStarted.get);
  const swarm = useChatSwarm(sessionId ? chat.swarm() : undefined, sessionId, started);
  if (!swarm) return null;
  if (opensBeside) {
    const {swarmId, title} = swarm.detail.swarm;
    const label = title ? t('Swarm: {1}', title) : t('Swarm');
    return (
      <button type="button" className="kit-button kit-button--ghost kit-button--icon kit-button--pill" aria-label={label} title={label} onClick={() => onOpenBoard?.(swarmId)}>
        <Network size={16} strokeWidth={1.75} aria-hidden />
      </button>
    );
  }
  return (
    <Suspense fallback={null}>
      <LazySwarmStripView swarm={swarm} onOpenBoard={onOpenBoard} />
    </Suspense>
  );
}
