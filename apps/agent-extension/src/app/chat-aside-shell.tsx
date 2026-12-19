// Lightweight header controls and output-tracking hook for ChatPage, kept separate from ChatAside.tsx
// so opening a chat with its side panel closed does not load CodeCard, Terminal, Simulator, WorkspaceBrowser,
// or FileMark/simple-icons.
import {PanelRight, Shapes} from 'lucide-react';
import {useCallback, useEffect, useEffectEvent, useRef, useState, useSyncExternalStore, type ReactNode} from 'react';
import type {ChatTab} from '../chat/agent-tabs/agent-tabs.ts';
import {useAgentTabs} from '../chat/agent-tabs/use-agent-tabs.ts';
import type {Chat} from '../chat/session/store.ts';
import {t} from '../strings/t.ts';
import type {ChatRoutine, PanelTab} from './aside.ts';
import {useChatProgress} from './chat-progress.ts';
import type {AppEnv} from './env.ts';
import {shownSummary, type RoutineSummary} from './routine-details.ts';

const REFETCH_AFTER_MS = 800;

export type PanelState = {tabs: PanelTab[]; active: string | undefined; secondary?: string | undefined; isOpen: boolean; isExpanded: boolean};
export const CLOSED_PANEL: PanelState = {tabs: [], active: undefined, isOpen: false, isExpanded: false};

/** What the Summary shows: the agent's tabs kept current (4.3a); routines and files read again a little after the chat moves on (a step lands, a run ends). */
export function useChatOutputs(env: AppEnv, chat: Chat, chatId: string) {
  const [routines, setRoutines] = useState<ChatRoutine[]>([]);
  const [files, setFiles] = useState<string[]>([]);
  const progress = useChatProgress(chat);
  const status = useSyncExternalStore(chat.session.subscribe, () => chat.session.get()?.status);
  const accountId = Number(env.accountId);
  const agent = useAgentTabs(chatId, status === 'running' || status === 'suspended', {
    read: async () => ((await env.daemon.query('sessions.tabs.list', {sessionId: chatId, accountId})) ?? []) as ChatTab[],
    ...(env.subscribe ? {subscribe: env.subscribe} : {}),
  });
  // A routine's own chat shows its routine (12a).
  const routineId = useSyncExternalStore(chat.session.subscribe, () => {
    const trigger = chat.session.get()?.trigger;
    return trigger?.type === 'standalone-routine' ? trigger.routineId : undefined;
  });
  const [routine, setRoutine] = useState<RoutineSummary>();
  const [reads, setReads] = useState(0);
  const latestRead = useRef<symbol | undefined>(undefined);
  useEffect(() => () => { latestRead.current = undefined; }, [env.daemon, accountId, chatId]);
  useEffect(() => {
    if (progress === undefined) return;
    const timer = setTimeout(() => {
      const request = latestRead.current = Symbol();
      void env.daemon.query('routines.list', {accountId, parentSessionId: chatId}).then(list => {
        if (request === latestRead.current) setRoutines((list ?? []) as ChatRoutine[]);
      }, () => {});
      if (routineId) void env.daemon.query('routines.summary', {accountId, routineId}).then(found => {
        if (request === latestRead.current) setRoutine(shownSummary(found));
      }, () => {});
      void env.daemon.query('sessions.files.list', {accountId, sessionId: chatId}).then(list => {
        if (request === latestRead.current) setFiles((list ?? []) as string[]);
      }, () => {});
    }, latestRead.current ? REFETCH_AFTER_MS : 0);
    return () => clearTimeout(timer);
  }, [env.daemon, accountId, chatId, progress, reads, routineId]);
  const reread = useCallback(() => setReads(count => count + 1), []);
  return {tabs: agent.tabs, rereadTabs: agent.reread, routines, routine: routineId ? routine : undefined, files, reread};
}

export type Outputs = ReturnType<typeof useChatOutputs>;

/**
 * How many Canvas artifacts the chat has: canvas.list once, then each `session:canvas-updated` for this chat. `onArrived`
 * hears an artifact made, or the chat's first one written, so the page opens it. An older daemon has no canvas.list: none.
 * Kept here, apart from chat/code/canvas.ts, so the page's first chunk carries no preview engine.
 */
export function useCanvasCount(env: AppEnv, chatId: string, onArrived: (artifactId: string) => void): number {
  const [ids, setIds] = useState<ReadonlySet<string>>(() => new Set());
  const known = useRef(ids);
  known.current = ids;
  const arrived = useEffectEvent(onArrived);
  useEffect(() => {
    let isCurrent = true;
    const accountId = Number(env.accountId);
    const add = (found: readonly string[]) => setIds(before => found.every(id => before.has(id)) ? before : new Set([...before, ...found]));
    setIds(new Set());
    void env.daemon.query('canvas.list', {accountId, sessionId: chatId}).then(reply => {
      const artifacts = (reply as {artifacts?: unknown} | null | undefined)?.artifacts;
      if (isCurrent && Array.isArray(artifacts)) add(artifacts.flatMap(artifact => typeof artifact?.id === 'string' ? [artifact.id as string] : []));
    }, () => {});
    const stop = env.subscribe?.(['session:canvas-updated'], ({data}) => {
      if (data.accountId !== accountId || data.sessionId !== chatId || typeof data.artifactId !== 'string') return;
      const isFirst = known.current.size === 0;
      add([data.artifactId]);
      if (data.action === 'created' || isFirst) arrived(data.artifactId);
    });
    return () => {
      isCurrent = false;
      stop?.();
    };
  }, [env.daemon, env.subscribe, env.accountId, chatId]);
  return ids.size;
}

/** The header's Canvas opener, there only while the chat has artifacts. */
export type CanvasControl = {count: number; isShown: boolean; onToggle(): void};

/** The header's right controls: the Summary, the Canvas while there is one, and the side panel opener (8.2). */
export function AsideControls({summary, canvas, isPanelOpen, onPanel}: {summary: ReactNode; canvas?: CanvasControl; isPanelOpen: boolean; onPanel(): void}): ReactNode {
  const canvasLabel = canvas ? (canvas.isShown ? t('Hide canvas') : canvas.count === 1 ? t('Show canvas') : t('Show canvas ({1} artifacts)', canvas.count)) : '';
  return (
    <div className="app-aside-controls">
      {summary}
      {canvas && canvas.count > 0 ? (
        <button type="button" className="kit-button kit-button--ghost kit-button--pill app-aside-controls__canvas" aria-label={canvasLabel} title={canvasLabel} aria-pressed={canvas.isShown} onClick={canvas.onToggle}>
          <Shapes size={16} strokeWidth={1.75} aria-hidden />
          {canvas.count > 1 ? <span>{canvas.count}</span> : null}
        </button>
      ) : null}
      <button type="button" className="kit-button kit-button--ghost kit-button--icon kit-button--pill app-aside-controls__panel" aria-label={isPanelOpen ? t('Close side panel') : t('Open side panel')} title={isPanelOpen ? t('Close side panel') : t('Open side panel')} aria-pressed={isPanelOpen} onClick={onPanel}>
        <PanelRight size={16} strokeWidth={1.75} aria-hidden />
      </button>
    </div>
  );
}
