// Side Panel host for Silent Audio Brain (`aux-chat.html?frame=panel`).
// Manages:
// - Live worker port subscription (real-time segments, partials, pause/resume/stop, mic, bookmarks, native intents)
// - Inline Silent Ask Aux powered by a real Aux daemon Chat session (streams directly above the docked composer)
// - Clean switch between Live view, Library view, and Side Chat (plus compact header button & live chip)
import './audio-brain-controls.css';
import './audio-brain.css';
import {useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore} from 'react';
import {pageBrowserBinding, type BindingBrowser} from '../platform/binding.ts';
import {savedAccessFields} from '../chat/composer/access.ts';
import {hasNoModel, noModelPointer} from '../chat/composer/no-model.ts';
import {shownText, type AssistantMessage} from '../chat/messages.ts';
import {pageStream} from '../chat/session/page-stream.ts';
import {createChat, type Chat} from '../chat/session/store.ts';
import type {Daemon} from '../platform/daemon.ts';
import {eventBus} from '../platform/event-bus.ts';
import {t} from '../strings/t.ts';
import {createAudioBrainClient, type AudioBrainClient} from './api.ts';
import {RecordingSkeleton} from './RecordingSkeleton.tsx';
import {AudioBrainLibrary} from './AudioBrainLibrary.tsx';
import {AudioBrainView, type InlineAskState} from './AudioBrainView.tsx';
import type {
  AudioBrainPartial,
  AudioBrainSegment,
  AudioBrainSessionDetail,
  AudioBrainTabContext,
} from './types.ts';

function extractLatestAnswer(chat: Chat): {answer: string; statusText: string; isStreaming: boolean; needsAttention: boolean; error?: string} {
  const transcript = chat.transcript.get();
  const session = chat.session.get();
  const messages = transcript.stream.messages;
  let lastUserIdx = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]?.role === 'user') {
      lastUserIdx = i;
      break;
    }
  }
  let reply = '';
  let activeTool = '';
  let errorText: string | undefined;
  for (let i = lastUserIdx + 1; i < messages.length; i++) {
    const msg = messages[i];
    if (!msg || msg.role !== 'assistant') continue;
    const am = msg as AssistantMessage;
    const replyParts: string[] = [];
    for (const block of am.content) {
      if (block.type === 'text' && block.text) {
        const cleaned = shownText(block.text);
        if (cleaned) replyParts.push(cleaned);
      } else if (block.type === 'toolCall' && block.name) {
        activeTool = block.name;
      }
    }
    // Intermediate tool preambles remain in the full chat. This drawer shows the latest answer.
    if (replyParts.length) {
      reply = replyParts.join('\n\n').trim();
      errorText = undefined;
    }
    if (am.stopReason === 'error' && am.errorMessage) {
      errorText = am.errorMessage;
    }
  }
  const isStreaming = transcript.stream.isStreaming || session?.status === 'running';
  const needsAttention = session?.status === 'suspended' && Boolean(session.suspension);
  const statusText = activeTool
    ? t('Using {1}…', activeTool.replaceAll('_', ' '))
    : t('Checking transcript and Space memory…');
  return {
    answer: reply,
    statusText,
    isStreaming,
    needsAttention,
    ...(errorText ? {error: errorText} : {}),
  };
}

function InlineAskBridge({
  chat,
  question,
  onUpdate,
}: {
  chat: Chat;
  question: string;
  onUpdate(state: InlineAskState): void;
}) {
  const transcript = useSyncExternalStore(chat.transcript.subscribe, chat.transcript.get);
  const session = useSyncExternalStore(chat.session.subscribe, chat.session.get);
  useEffect(() => {
    const extracted = extractLatestAnswer(chat);
    onUpdate({
      chatSessionId: session?.id ?? null,
      question,
      answer: extracted.answer,
      isStreaming: extracted.isStreaming,
      statusText: extracted.statusText,
      needsAttention: extracted.needsAttention,
      ...(extracted.error ? {error: extracted.error} : {}),
    });
  }, [chat, transcript, session, question, onUpdate]);
  return null;
}

export interface AudioBrainPanelSurfaceProps {
  daemon: Daemon;
  activeTabId: number | undefined;
  initialSubmode?: 'live' | 'library';
  initialSessionId?: string | null;
  focusAskSignal?: number;
  onSwitchToChat(): void;
  onOpenChatSession(chatSessionId: string): void;
  onOpenFullView(sessionId?: string): void;
  onOpenSettings(path: string): void;
  onOpenUrl(url: string): void;
  onClosePanel(): void;
  onNotify(message: string): void;
}

export function AudioBrainPanelSurface({
  daemon,
  activeTabId,
  initialSubmode = 'live',
  initialSessionId = null,
  focusAskSignal = 0,
  onSwitchToChat,
  onOpenChatSession,
  onOpenFullView,
  onOpenSettings,
  onOpenUrl,
  onClosePanel,
  onNotify,
}: AudioBrainPanelSurfaceProps) {
  const client: AudioBrainClient = useMemo(() => createAudioBrainClient(daemon), [daemon]);
  const [submode, setSubmode] = useState<'live' | 'library'>(initialSubmode);
  const [selectedSessionId, setSelectedSessionId] = useState<string | null>(initialSessionId);
  const [focusSegmentId, setFocusSegmentId] = useState<string | null>(null);
  const [detail, setDetail] = useState<AudioBrainSessionDetail | null>(null);
  const [tabContext, setTabContext] = useState<AudioBrainTabContext | null>(null);
  const [hasLinear, setHasLinear] = useState(false);
  const [otherActiveSession, setOtherActiveSession] = useState<{id: string; title: string} | null>(null);
  const [stopNotice, setStopNotice] = useState<'tab-closed' | 'navigated' | null>(null);
  const [startMicDenied, setStartMicDenied] = useState(false);
  const [refreshSignal, setRefreshSignal] = useState(0);
  const [localAskSignal, setLocalAskSignal] = useState(focusAskSignal);

  // Inline Silent Ask Aux chat store (scoped to the open recording).
  const [askChat, setAskChat] = useState<Chat | null>(null);
  const [askQuestion, setAskQuestion] = useState('');
  const [inlineAsk, setInlineAsk] = useState<InlineAskState | null>(null);
  const askChatByRecording = useRef<Map<string, Chat>>(new Map());

  useEffect(() => {
    if (focusAskSignal > 0) {
      setSubmode('live');
      setLocalAskSignal(focusAskSignal);
    }
  }, [focusAskSignal]);

  useEffect(() => {
    setSubmode(initialSubmode);
  }, [initialSubmode]);

  useEffect(() => {
    if (initialSessionId) setSelectedSessionId(initialSessionId);
  }, [initialSessionId]);

  // Clean up any inline Chat stores on unmount.
  useEffect(() => {
    return () => {
      questionRequest.current++;
      for (const chat of askChatByRecording.current.values()) {
        chat.close();
      }
      askChatByRecording.current.clear();
    };
  }, []);

  // Query configured Linear MCP connector once on mount (Pass 2 #8).
  useEffect(() => {
    void client.hasLinearConnector().then(setHasLinear);
  }, [client]);

  // Load tab context whenever active tab changes.
  const contextRequest = useRef(0);
  const [contextReady, setContextReady] = useState(activeTabId === undefined);
  const [failedSession, setFailedSession] = useState<string | null>(null);
  const refreshTabContext = useCallback(async () => {
    const request = ++contextRequest.current;
    if (activeTabId === undefined) {
      setContextReady(true);
      setTabContext(null);
      return;
    }
    const [ctx, activeRes] = await Promise.all([
      client.getTabContext(activeTabId).catch(() => null),
      client.active().catch(() => ({sessions: []})),
    ]);
    if (request !== contextRequest.current) return;
    setContextReady(true);
    setTabContext(ctx);
    const other = activeRes.sessions.find(s => s.tabId !== activeTabId && (s.status === 'recording' || s.status === 'paused'));
    setOtherActiveSession(other ? {id: other.id, title: other.title} : null);
    if (ctx?.activeSessionId) {
      setSelectedSessionId(ctx.activeSessionId);
    }
  }, [client, activeTabId]);

  useEffect(() => {
    void refreshTabContext();
  }, [refreshTabContext]);

  const selected = useRef(selectedSessionId);
  selected.current = selectedSessionId;
  const detailRequest = useRef(0);
  const questionRequest = useRef(0);
  const loadDetail = useCallback(async (id: string) => {
    if (id !== selected.current) return;
    const request = ++detailRequest.current;
    setFailedSession(null);
    try {
      const next = await client.get(id);
      if (selected.current === id && request === detailRequest.current) setDetail(next);
    } catch {
      if (selected.current === id && request === detailRequest.current) setFailedSession(id);
    }
  }, [client]);

  useEffect(() => {
    questionRequest.current++;
    setAskChat(null);
    setInlineAsk(null);
    if (!selectedSessionId) {
      setDetail(null);
      return;
    }
    void loadDetail(selectedSessionId);
  }, [selectedSessionId, loadDetail]);

  // Live worker push subscription.
  useEffect(() => {
    return client.subscribeWorker(msg => {
      const type = typeof msg.type === 'string' ? msg.type : '';
      const msgSessionId = typeof msg.sessionId === 'string' ? msg.sessionId : null;
      const msgTabId = typeof msg.tabId === 'number' ? msg.tabId : undefined;

      if (type === 'audio-brain:intent') {
        const intent = msg.intent as {mode?: 'live' | 'library' | 'ask-aux'; sessionId?: string; tabId?: number} | undefined;
        if (intent?.tabId !== undefined && intent.tabId !== activeTabId) return;
        if (intent?.sessionId) setSelectedSessionId(intent.sessionId);
        if (intent?.mode === 'library') setSubmode('library');
        else if (intent?.mode === 'ask-aux') {
          setSubmode('live');
          setLocalAskSignal(n => n + 1);
        } else if (intent?.mode === 'live') {
          setSubmode('live');
        }
        return;
      }

      if (type === 'audio-brain:segment' && msgSessionId) {
        const seg = msg.segment as AudioBrainSegment | undefined;
        if (!seg) return;
        setDetail(prev => {
          if (!prev || prev.id !== msgSessionId) return prev;
          if (prev.segments.some(existing => existing.id === seg.id)) return prev;
          return {
            ...prev,
            segmentCount: prev.segmentCount + 1,
            segments: [...prev.segments, seg],
            partials: prev.partials.filter(p => p.source !== seg.source),
          };
        });
        return;
      }

      if (type === 'audio-brain:partial' && msgSessionId) {
        const source = msg.source === 'mic' ? 'mic' : 'tab';
        const text = typeof msg.text === 'string' ? msg.text : '';
        const elapsedMs = typeof msg.elapsedMs === 'number' ? msg.elapsedMs : 0;
        const mediaTimeSec = typeof msg.mediaTimeSec === 'number' ? msg.mediaTimeSec : null;
        setDetail(prev => {
          if (!prev || prev.id !== msgSessionId) return prev;
          const partial: AudioBrainPartial = {
            sessionId: msgSessionId,
            source,
            speaker: source === 'mic' ? prev.speakerLabels.mic : prev.speakerLabels.tab,
            text,
            elapsedMs,
            mediaTimeSec,
            updatedAt: Date.now(),
          };
          const others = prev.partials.filter(p => p.source !== source);
          return {...prev, partials: text.trim() ? [...others, partial] : others};
        });
        return;
      }

      if (type === 'audio-brain:state') {
        setRefreshSignal(n => n + 1);
        if (msgTabId !== undefined && msgTabId === activeTabId) {
          void refreshTabContext();
        }
        if (msgSessionId && (msgSessionId === selectedSessionId || msgTabId === activeTabId)) {
          setSelectedSessionId(msgSessionId);
          if (msg.reason === 'tab-closed' || msg.reason === 'navigated') {
            setStopNotice(msg.reason);
          } else if (msg.status === 'recording') {
            setStopNotice(null);
          }
          void loadDetail(msgSessionId);
          // Poll once shortly after stop so completed distillation populates summary + Space memory banner.
          if (msg.status === 'completed') {
            setTimeout(() => void loadDetail(msgSessionId), 1200);
            setTimeout(() => void loadDetail(msgSessionId), 3500);
          }
        }
        return;
      }

      if (type === 'audio-brain:mic' && msgSessionId && msgSessionId === selectedSessionId) {
        setDetail(prev => (prev ? {...prev, micEnabled: msg.micEnabled === true} : prev));
        return;
      }

      if (type === 'audio-brain:bookmark' && msgSessionId && msgSessionId === selectedSessionId) {
        void loadDetail(msgSessionId);
        return;
      }

      if (type === 'audio-brain:error' && (!msgSessionId || msgSessionId === selectedSessionId)) {
        const message = typeof msg.message === 'string' && msg.message.trim()
          ? msg.message.trim()
          : t('Transcription failed. Check Settings › Voice.');
        onNotify(message);
      }
    }, activeTabId);
  }, [client, activeTabId, selectedSessionId, loadDetail, refreshTabContext, onNotify]);

  const handleStartTab = async (includeMic: boolean) => {
    const res = await client.startTab({
      ...(activeTabId !== undefined ? {tabId: activeTabId} : {}),
      includeMic,
      openPanel: false,
    });
    if (res.ok && res.sessionId) {
      setStartMicDenied(res.micDenied === true);
      setStopNotice(null);
      setSelectedSessionId(res.sessionId);
      setSubmode('live');
      void loadDetail(res.sessionId);
      void refreshTabContext();
    }
    return res;
  };

  const createPromptSession = async (prompt: string): Promise<{sessionId?: string; error?: string}> => {
    try {
      const binding = await daemon.binding();
      const {accountId} = binding;
      const browserBinding = await pageBrowserBinding((globalThis as unknown as {chrome: BindingBrowser}).chrome, binding, activeTabId === undefined ? 'panel-window' : {tabId: activeTabId}).catch(() => undefined);
      const models = await daemon.query('models.listAvailable', {accountId}).catch(() => undefined) as unknown[] | undefined;
      if (hasNoModel(models)) {
        return {error: noModelPointer()};
      }
      const chromeStorage = (globalThis as {chrome?: {storage?: {local?: Parameters<typeof savedAccessFields>[0]}}}).chrome?.storage?.local;
      const access = await savedAccessFields(chromeStorage ?? {get: async () => ({}), set: async () => {}});
      const session = await daemon.mutate('sessions.createAndPrompt', {
        accountId,
        trigger: {type: 'user', source: 'sidepanel'},
        ...access,
        ...(browserBinding ? {browserBinding, activeTabTargetId: browserBinding.anchorTargetId} : {}),
        message: [{role: 'user', content: prompt, timestamp: Date.now()}],
      }) as {id?: string} | null;
      if (!session?.id) return {error: t('Could not start Aux chat session.')};
      return {sessionId: session.id};
    } catch (error) {
      return {error: error instanceof Error ? error.message : String(error)};
    }
  };

  const handleAskInline = useCallback(async (question: string, fullPrompt: string, currentDetail: AudioBrainSessionDetail) => {
    const request = ++questionRequest.current;
    setAskQuestion(question);
    const existing = askChatByRecording.current.get(currentDetail.id);
    if (existing && existing.session.get()?.id) {
      setAskChat(existing);
      setInlineAsk({
        chatSessionId: existing.session.get()?.id ?? null,
        question,
        answer: '',
        isStreaming: true,
        statusText: t('Checking transcript and Space memory…'),
      });
      existing.typed(fullPrompt);
      void existing.send(false);
      return;
    }

    setInlineAsk({
      chatSessionId: null,
      question,
      answer: '',
      isStreaming: true,
      statusText: t('Checking transcript and Space memory…'),
    });
    const created = await createPromptSession(fullPrompt);
    if (selected.current !== currentDetail.id || questionRequest.current !== request) return;
    if (created.error || !created.sessionId) {
      setInlineAsk({
        chatSessionId: null,
        question,
        answer: '',
        isStreaming: false,
        error: created.error || t('Could not ask Aux right now.'),
      });
      return;
    }

    const store = createChat({
      sessionId: created.sessionId,
      browserBinding: binding => pageBrowserBinding((globalThis as unknown as {chrome: BindingBrowser}).chrome, binding, activeTabId === undefined ? 'panel-window' : {tabId: activeTabId}),
      pagedTranscript: true,
      source: 'sidepanel',
      daemon,
      subscribe: eventBus(daemon),
      openStream: pageStream(daemon),
      now: Date.now,
      later: (run, ms) => setTimeout(run, ms),
      onCreated() {},
    });
    void store.open();
    askChatByRecording.current.set(currentDetail.id, store);
    setAskChat(store);
  }, [daemon, activeTabId]);

  const handleLaunchChat = async (prompt: string) => {
    const created = await createPromptSession(prompt);
    if (created.error || !created.sessionId) {
      onNotify(created.error || t('Could not start Aux chat session.'));
      return;
    }
    onOpenChatSession(created.sessionId);
  };

  const handleInlineAskUpdate = useCallback((next: InlineAskState) => {
    setInlineAsk(prev => (prev ? next : null));
  }, []);

  return (
    <>
      {askChat && inlineAsk ? (
        <InlineAskBridge chat={askChat} question={askQuestion} onUpdate={handleInlineAskUpdate} />
      ) : null}

      {submode === 'library' ? (
        <AudioBrainLibrary
          surface="panel"
          client={client}
          selectedSessionId={selectedSessionId}
          activeLiveSessionId={tabContext?.activeSessionId ?? null}
          refreshSignal={refreshSignal}
          onSelectSession={(id, segId) => {
            setSelectedSessionId(id);
            setFocusSegmentId(segId ?? null);
            setSubmode('live');
          }}
          onBackToLive={() => {
            if (tabContext?.activeSessionId) {
              setSelectedSessionId(tabContext.activeSessionId);
            }
            setSubmode('live');
          }}
          onSwitchToChat={onSwitchToChat}
          onOpenFullView={() => onOpenFullView()}
          onClosePanel={onClosePanel}
          onStartNew={() => {
            setSelectedSessionId(null);
            setSubmode('live');
          }}
        />
      ) : selectedSessionId && detail?.id !== selectedSessionId && failedSession === selectedSessionId ? (
        <div className="ab-idle" role="status">
          <button type="button" className="kit-button kit-button--secondary" onClick={() => void loadDetail(selectedSessionId)}>{t('Could not load recording. Retry')}</button>
          <button type="button" className="kit-button kit-button--ghost" onClick={() => setSubmode('library')}>{t('Back to recordings')}</button>
        </div>
      ) : (selectedSessionId ? detail?.id !== selectedSessionId : !contextReady) ? (
        <RecordingSkeleton surface="panel" />
      ) : (
        <AudioBrainView
          surface="panel"
          client={client}
          detail={detail?.id === selectedSessionId ? detail : null}
          tabContext={tabContext}
          hasLinear={hasLinear}
          otherActiveSession={otherActiveSession}
          stopNotice={stopNotice}
          initialMicDenied={startMicDenied}
          focusSegmentId={focusSegmentId}
          focusAskSignal={localAskSignal}
          inlineAsk={inlineAsk}
          onSelectActiveSession={id => {
            setSelectedSessionId(id);
            setSubmode('live');
          }}
          onAskInline={(q, prompt, d) => void handleAskInline(q, prompt, d)}
          onDismissInlineAsk={() => {questionRequest.current++; setInlineAsk(null);}}
          onOpenChatSession={onOpenChatSession}
          onLaunchChat={prompt => void handleLaunchChat(prompt)}
          onOpenLibrary={() => setSubmode('library')}
          onSwitchToChat={onSwitchToChat}
          onOpenFullView={id => onOpenFullView(id)}
          onOpenSettings={onOpenSettings}
          onOpenUrl={onOpenUrl}
          onClosePanel={onClosePanel}
          onDetailUpdated={next => {
            setDetail(current => current?.id === next.id ? next : current);
            setRefreshSignal(n => n + 1);
          }}
          onStartRequested={handleStartTab}
          onNotify={onNotify}
        />
      )}
    </>
  );
}

export {AudioBrainChatChip} from './PanelAudioBrainControls.tsx';
