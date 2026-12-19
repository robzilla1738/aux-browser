import {useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode} from 'react';
import {t} from '../../strings/t.ts';
import type {CaptureTones} from '../live-view/capture-tones.ts';
import {closedTargetOf, isOnScreenOf, isReady, LIVE_SHARE, playerAddress, renderState, visibility} from './agent-tabs.ts';
import './agent-tabs.css';

declare const chrome: {runtime?: {getURL?(path: string): string}} | undefined;
const getURL = typeof chrome !== 'undefined' ? chrome.runtime?.getURL : undefined;
const extensionOrigin = getURL ? new URL(getURL('/')).origin : '';


const subscribeVisibility = (listener: () => void) => (document.addEventListener('visibilitychange', listener), () => document.removeEventListener('visibilitychange', listener));

/** `children` sit under the picture until it paints (the panel card's favicon). */
export function TabPreview({targetId, title, freezeAfterFrame, onFrame, onClosed, children}: {targetId: string; title: string; freezeAfterFrame?: boolean; onFrame?(tones: CaptureTones, aspect?: number): void; onClosed?(targetId: string): void; children?: ReactNode}) {
  const box = useRef<HTMLDivElement>(null);
  const frame = useRef<HTMLIFrameElement>(null);
  const [isOnScreen, setOnScreen] = useState(typeof IntersectionObserver === 'undefined');
  const isVisible = useSyncExternalStore(subscribeVisibility, () => document.visibilityState === 'visible');
  const [painted, setPainted] = useState<ReturnType<typeof renderState>>();
  const isLive = isOnScreen && isVisible && !(freezeAfterFrame && painted?.visible);
  const wantsTone = !!onFrame;
  const address = useMemo(() => (getURL ? playerAddress(getURL, {parentOrigin: location.origin, targetId, title: '', wantsTone, fitViewport: true}) : undefined), [targetId, wantsTone]);
  const live = useRef(isLive);
  live.current = isLive;
  const closedHandler = useRef(onClosed);
  closedHandler.current = onClosed;
  const tell = () => frame.current?.contentWindow?.postMessage(visibility(live.current), extensionOrigin);

  useEffect(() => {
    if (typeof IntersectionObserver === 'undefined' || !box.current) return;
    const observer = new IntersectionObserver(entries => setOnScreen(isOnScreenOf(entries)), {threshold: LIVE_SHARE});
    observer.observe(box.current);
    return () => observer.disconnect();
  }, []);
  useEffect(() => void tell(), [isLive]);
  useEffect(() => {
    // A new address has painted nothing yet, and its tone is not known.
    setPainted(undefined);
    onFrame?.({});
    const fromPlayer = (event: MessageEvent) => {
      if (event.source !== frame.current?.contentWindow || event.origin !== extensionOrigin) return;
      if (isReady(event.data)) return tell();
      const closedTarget = closedTargetOf(event.data);
      if (closedTarget) return void closedHandler.current?.(closedTarget);
      const state = renderState(event.data);
      if (!state) return;
      setPainted(state);
      onFrame?.({top: state.topTone ?? undefined, bottom: state.bottomTone},
        state.frame ? state.frame.width / state.frame.height : undefined);
    };
    window.addEventListener('message', fromPlayer);
    return () => window.removeEventListener('message', fromPlayer);
  }, [address]);

  return (
    <div className="live-view__media tab-preview" ref={box}>
      {children}
      {address ? <iframe ref={frame} className="tab-preview__frame" data-painted={painted?.visible || undefined} src={address} title={t('{1} live preview', title)} allow="autoplay; camera; microphone; display-capture" tabIndex={-1} onLoad={tell} /> : null}
    </div>
  );
}
