import {Expand, Square, X} from 'lucide-react';
import {type ReactNode, useEffect, useRef, useState, useSyncExternalStore} from 'react';
import type {Row} from '../rows.ts';
import type {Chat, MacView as View} from '../session/store.ts';
import {useHeld} from '../view/use-held.ts';
import {liveWords} from '../view/words.ts';
import {t} from '../../strings/t.ts';
import {LiveView} from '../live-view/LiveView.tsx';
import {captureToneSampler, type Tone} from '../live-view/capture-tones.ts';
import {IDLE_MS, LIVE_MS, MAC_VIEW_KEY, merged} from './mac-view.ts';
import './mac-view.css';

const subscribeVisibility = (listener: () => void) => (document.addEventListener('visibilitychange', listener), () => document.removeEventListener('visibilitychange', listener));

/** The step the chat is on, in the words of its transcript's live line. */
function stepWords(rows: readonly Row[]): string {
  const run = rows.findLast(row => row.type === 'assistant-activity');
  return run?.type === 'assistant-activity' && run.isStreaming ? liveWords(run.items) : '';
}

/** The chat's Mac view, read every 300 ms while live and every 3 s otherwise, while the chat runs and the page is visible; one request at a time. */
function useMacView(chat: Pick<Chat, 'macView' | 'watchMacView'>, chatId: string | undefined, isRunning: boolean, retain: boolean, expanded: boolean): View | null | undefined {
  const [snapshot, setSnapshot] = useState<{chatId: string; view: View | null}>();
  const isVisible = useSyncExternalStore(subscribeVisibility, () => document.visibilityState === 'visible');
  useEffect(() => {
    if (!chatId) {
      setSnapshot(undefined);
      return;
    }
    if (!isVisible) return;
    let isCurrent = true;
    let reading = false;
    let changed = false;
    let since = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const read = async () => {
      if (!isCurrent) return;
      clearTimeout(timer);
      if (reading) {
        changed = true;
        return;
      }
      reading = true;
      const next = await chat.macView(since, expanded).catch(() => undefined);
      reading = false;
      if (!isCurrent) return;
      if (next === undefined) {
        setSnapshot(shown => shown?.chatId === chatId ? shown : {chatId, view: null});
      } else {
        if (next?.image) since = next.at;
        setSnapshot(shown => {
          const previous = shown?.chatId === chatId ? shown.view : null;
          return {chatId, view: merged(previous, next) ?? (retain && previous?.image ? previous : null)};
        });
      }
      if (changed) {
        changed = false;
        void read();
      } else if (isRunning) {
        timer = setTimeout(() => void read(), next?.live ? LIVE_MS : IDLE_MS);
      }
    };
    const close = chat.watchMacView(() => void read());
    void read();
    return () => {
      isCurrent = false;
      clearTimeout(timer);
      close?.();
    };
  }, [chat, chatId, isRunning, isVisible, retain, expanded]);
  // An unresolved first read must not flash a tab underneath an incoming Mac frame.
  return snapshot && snapshot.chatId === chatId ? snapshot.view : undefined;
}

export function MacView({chat, liveOnly = false, children}: {chat: Chat; liveOnly?: boolean; children?: ReactNode}) {
  const chatId = useSyncExternalStore(chat.session.subscribe, () => chat.session.get()?.id);
  const status = useSyncExternalStore(chat.session.subscribe, () => chat.session.get()?.status);
  const isRunning = status === 'running' || status === 'suspended';
  const [expanded, setExpanded] = useState<string>();
  const view = useMacView(chat, liveOnly && !isRunning ? undefined : chatId, isRunning, !liveOnly, !!expanded && expanded.startsWith(`${chatId}:`));
  const needsStep = Boolean(view?.live && isRunning);
  const step = useHeld(useSyncExternalStore(chat.transcript.subscribe, () => (needsStep ? stepWords(chat.transcript.get().rows) : '')), 1_000, chatId);
  const [closedFor, setClosedFor] = useState<string>();
  const [stopping, setStopping] = useState(false);
  const [tone, setTone] = useState<{window: string; top?: Tone}>();
  const sampler = useRef<{window: string; sample: ReturnType<typeof captureToneSampler>}>(undefined);
  const attached = view ? `${chatId}:${view.windowId}` : undefined;
  const isShown = liveOnly
    ? !!view?.live && isRunning && closedFor !== attached
    : !!view && (isRunning || view.live || !!view.image) && closedFor !== attached;

  // The next run shows a closed view again.
  useEffect(() => {
    if (isRunning) {
      setClosedFor(undefined);
      setStopping(false);
      setExpanded(undefined);
    }
  }, [isRunning, chatId]);

  useEffect(() => {
    if (expanded && (expanded !== attached || !isShown)) setExpanded(undefined);
  }, [expanded, attached, isShown]);

  if (isRunning && chatId && view === undefined) return null;
  if (!isShown || !view) return children ?? null;
  const isWorking = view.live && isRunning;
  const label = isWorking ? t('Working in {1}', view.app) : t('Worked in {1}', view.app);
  const aspect = view.width && view.height ? view.width / view.height : undefined;

  const stop = isWorking ? (
    <button type="button" className="kit-button kit-button--ghost kit-button--icon-xs mac-view__stop" data-live-view-control
      aria-label={t('Stop task')} title={stopping ? t('Stopping…') : t('Stop task')} disabled={stopping} onClick={() => {
        setStopping(true);
        void chat.stop();
      }}>
      <Square size={13} strokeWidth={2} aria-hidden />
    </button>
  ) : null;
  const expand = view.image ? (
    <button type="button" data-live-view-control className="kit-button kit-button--ghost kit-button--icon-xs"
      aria-label={t('Open full view')} title={t('Open full view')} aria-haspopup="dialog" onClick={() => setExpanded(attached)}>
      <Expand size={14} strokeWidth={1.75} aria-hidden />
    </button>
  ) : null;
  return (
    <>
    <LiveView resizable className="mac-view" label={label} tone={tone?.window === attached ? tone?.top : undefined}
      aspect={aspect} placeKey={MAC_VIEW_KEY} actions={expand} onClose={() => setClosedFor(attached)}>
      {view.image ? (
        <button type="button" className="live-view__picture mac-view__picture" aria-label={t('Show {1}', view.app)} title={t('Show {1}', view.app)} onClick={() => void chat.macShow().catch(() => {})}>
          <div className="live-view__media">
            <img src={view.image} alt="" draggable={false} onLoad={({currentTarget: image}) => {
              if (!attached) return;
              if (sampler.current?.window !== attached) sampler.current = {window: attached, sample: captureToneSampler()};
              const {top} = sampler.current.sample(image, {width: image.naturalWidth, height: image.naturalHeight}, {width: image.clientWidth, height: image.clientHeight});
              setTone(current => current?.window === attached && current.top === top ? current : {window: attached, top});
            }} />
          </div>
        </button>
      ) : view.needs === 'screen-recording' ? (
        <div className="mac-view__hint">
          <span>{t('Turn on Aux in the Screen Recording list to watch it here')}</span>
          <button type="button" data-live-view-control className="kit-button kit-button--outline kit-button--xs" onClick={() => void chat.macAllow().catch(() => {})}>
            {t('Allow')}
          </button>
        </div>
      ) : null}
      {view.image && isWorking ? (
        <div className="live-view__caption">
          <span className="mac-view__step" title={step || undefined}>{step}</span>
          {stop}
        </div>
      ) : null}
    </LiveView>
    {expanded === attached && view.image ? (
      <MacPreviewDialog label={label} image={view.image} stop={stop} onClose={() => setExpanded(undefined)} />
    ) : null}
    </>
  );
}

/** A short frame can give its room to a decision. The same capture stays available at window size. */
function MacPreviewDialog({label, image, stop, onClose}: {label: string; image: string; stop: ReactNode; onClose(): void}) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => void dialog.current?.showModal(), []);
  return (
    <dialog ref={dialog} className="mac-preview-dialog" aria-label={label} onClose={onClose}>
      <img src={image} alt={label} draggable={false} />
      <div>
        {/* showModal focuses the first control. A second Enter must never stop the task. */}
        <button type="button" className="kit-button kit-button--ghost kit-button--icon-sm" aria-label={t('Close')} onClick={() => dialog.current?.close()}>
          <X size={16} strokeWidth={1.75} aria-hidden />
        </button>
        {stop}
      </div>
    </dialog>
  );
}
