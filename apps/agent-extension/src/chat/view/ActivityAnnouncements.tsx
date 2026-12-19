import {useEffect, useRef, useSyncExternalStore} from 'react';
import type {Session} from '../session/store.ts';
import type {Row} from '../rows.ts';
import {pageStorage} from '../composer/access.ts';
import {activitySince, activitySnapshot, announcementLevel, ANNOUNCEMENT_GAP, ANNOUNCEMENTS_KEY, type AnnouncementLevel} from './announcements.ts';

const currentLevel = () => announcementLevel(pageStorage()?.getItem(ANNOUNCEMENTS_KEY));
const watchSetting = (changed: () => void) => {
  window.addEventListener('storage', changed);
  return () => window.removeEventListener('storage', changed);
};
const isFront = () => document.visibilityState === 'visible' && document.hasFocus();
const watchFront = (changed: () => void) => {
  document.addEventListener('visibilitychange', changed);
  window.addEventListener('focus', changed);
  window.addEventListener('blur', changed);
  return () => {
    document.removeEventListener('visibilitychange', changed);
    window.removeEventListener('focus', changed);
    window.removeEventListener('blur', changed);
  };
};

export function ActivityAnnouncements({session, rows, isStreaming}: {session: Session | undefined; rows: readonly Row[]; isStreaming: boolean}) {
  const level = useSyncExternalStore<AnnouncementLevel>(watchSetting, currentLevel, () => 'status');
  const front = useSyncExternalStore(watchFront, isFront, () => false);
  const memory = useRef<{snapshot?: ReturnType<typeof activitySnapshot>; level?: typeof level; quietUntil: number}>({quietUntil: 0});
  const urgent = useRef<HTMLDivElement>(null), status = useRef<HTMLDivElement>(null), detail = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!front) return;
    const state = memory.current;
    const previous = state.snapshot;
    const next = activitySnapshot(session, rows, isStreaming, level);
    const said = activitySince(previous, next, state.level === level ? level : 'status');
    state.snapshot = {...next, message: next.message ?? previous?.message};
    state.level = level;
    if (urgent.current && (said.urgent || (next.phase !== 'asked' && next.phase !== 'approval'))) urgent.current.textContent = said.urgent ?? '';
    if (said.status && status.current) {
      status.current.textContent = said.status;
      state.quietUntil = Math.max(state.quietUntil, Date.now() + ANNOUNCEMENT_GAP);
    }
    if (said.message && detail.current) {
      detail.current.textContent = said.message;
      state.quietUntil = Date.now() + Math.max(ANNOUNCEMENT_GAP, 45 * said.message.length);
    }
    if (said.urgent && detail.current) detail.current.textContent = '';
    const step = said.step;
    if (!step) return;
    let spoken = false;
    const timer = setTimeout(() => {
      if (!isFront() || !detail.current) return;
      spoken = true;
      detail.current.textContent = step;
      state.quietUntil = Date.now() + ANNOUNCEMENT_GAP;
    }, Math.max(0, state.quietUntil - Date.now()));
    // If new output arrives, announce only its current step. A finished or superseded step can be skipped.
    return () => {
      clearTimeout(timer);
      if (!spoken && state.snapshot?.step?.id === next.step?.id && state.snapshot) state.snapshot = {...state.snapshot, step: undefined};
    };
  }, [session, rows, isStreaming, level, front]);

  return (
    <div className="chat-screen-reader">
      <div ref={urgent} aria-live="assertive" aria-atomic="true" />
      <div ref={status} aria-live="polite" aria-atomic="true" />
      <div ref={detail} aria-live="polite" aria-atomic="true" />
    </div>
  );
}
