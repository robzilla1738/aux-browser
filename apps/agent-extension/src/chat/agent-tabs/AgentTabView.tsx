import {useEffect, useId, useMemo, useState, useSyncExternalStore} from 'react';
import {LiveView} from '../live-view/LiveView.tsx';
import type {CaptureTones} from '../live-view/capture-tones.ts';
import type {Row} from '../rows.ts';
import type {Chat} from '../session/store.ts';
import {useHeld} from '../view/use-held.ts';
import {liveWords} from '../view/words.ts';
import {t} from '../../strings/t.ts';
import {bringForward, cardHost, cardTitle, faviconSource, newestTab, TAB_VIEW_KEY, type BrowserTabs, type ChatTab} from './agent-tabs.ts';
import {Favicon} from './Favicon.tsx';
import {TabPreview} from './TabPreview.tsx';

/** The step the chat is on, in the words of its transcript's live line; nothing while it writes or has not begun. */
function stepWords(rows: readonly Row[]): string {
  const run = rows.findLast(row => row.type === 'assistant-activity');
  return run?.type === 'assistant-activity' && run.isStreaming ? liveWords(run.items) : '';
}

export function AgentTabView({chat, entries, tabs}: {chat: Chat; entries: readonly ChatTab[]; tabs: BrowserTabs | undefined}) {
  const chatId = useSyncExternalStore(chat.session.subscribe, () => chat.session.get()?.id);
  const status = useSyncExternalStore(chat.session.subscribe, () => chat.session.get()?.status);
  const isRunning = status === 'running' || status === 'suspended';
  const step = useHeld(useSyncExternalStore(chat.transcript.subscribe, () => stepWords(chat.transcript.get().rows)), 1_000, chatId);
  const titleId = useId();
  const [closedFor, setClosedFor] = useState<string>();
  const [last, setLast] = useState<ReturnType<typeof newestTab>>();
  const [goneTargets, setGoneTargets] = useState<readonly string[]>([]);
  const [capture, setCapture] = useState<{targetId: string; tones: CaptureTones; aspect?: number}>();
  const liveEntries = useMemo(
    () => (goneTargets.length ? entries.filter(entry => !entry.targetId || !goneTargets.includes(entry.targetId)) : entries),
    [entries, goneTargets],
  );
  const current = useMemo(() => (chatId ? newestTab(liveEntries, chatId) : undefined), [liveEntries, chatId]);
  // Never keep rendering a closed tab from stale `last` state: validate against `liveEntries` and smoothly fall back to
  // another open agent tab in this chat (or hide the PiP completely when none remain).
  const liveLast = useMemo(() => {
    if (!chatId || !last || last.tab.sessionId !== chatId) return undefined;
    const stillHere = liveEntries.some(entry => entry.sessionId === chatId && entry.ownership === 'owned' && (entry.id === last.tab.id || (entry.targetId && entry.targetId === last.tab.targetId)));
    return stillHere ? (current ?? last) : current;
  }, [chatId, last, liveEntries, current]);
  const shown = isRunning ? current : liveLast;

  useEffect(() => {
    if (isRunning && current) setLast(current);
    else if (last && !liveLast) setLast(undefined);
  }, [isRunning, current, last, liveLast]);
  useEffect(() => {
    setGoneTargets(prev => {
      if (!prev.length) return prev;
      const present = new Set(entries.map(entry => entry.targetId).filter((id): id is string => typeof id === 'string'));
      const next = prev.filter(id => present.has(id));
      return next.length === prev.length ? prev : next;
    });
  }, [entries, chatId]);
  // The next run shows a closed view again.
  useEffect(() => void (isRunning ? setClosedFor(undefined) : undefined), [isRunning, chatId]);

  if (!shown || closedFor === chatId) return null;
  const {tab, more} = shown;
  const title = cardTitle(tab);
  const site = cardHost(tab) || title;
  const label = isRunning ? (step || t('Working in {1}', site)) : t('Worked in {1}', site);
  const targetId = tab.targetId!;
  const frame = capture?.targetId === targetId ? capture : undefined;
  return (
    <LiveView resizable className="tab-view" label={label} tone={frame?.tones.top} aspect={frame?.aspect} placeKey={TAB_VIEW_KEY} onClose={() => setClosedFor(chatId)}>
      <button type="button" className="live-view__picture tab-view__picture" aria-label={t('Switch to this tab')} aria-describedby={titleId} title={t('Switch to this tab')} onClick={() => void bringForward(tabs, tab)}>
        <TabPreview
          key={targetId}
          targetId={targetId}
          title={title}
          freezeAfterFrame={!isRunning}
          onFrame={(tones, aspect) => setCapture({targetId, tones, aspect})}
          onClosed={closedId => setGoneTargets(prev => (prev.includes(closedId) ? prev : [...prev, closedId]))}
        >
          <Favicon source={faviconSource(tab)} size={16} />
        </TabPreview>
        <span className="live-view__caption" data-tone={frame?.tones.bottom}>
          <span className="live-view__site">
            <Favicon source={faviconSource(tab)} size={14} />
            <span id={titleId} className="tab-view__title" title={title}>{title}</span>
          </span>
          {more > 0 ? <span className="tab-view__more">{t('+{1} more', more)}</span> : null}
        </span>
      </button>
    </LiveView>
  );
}
