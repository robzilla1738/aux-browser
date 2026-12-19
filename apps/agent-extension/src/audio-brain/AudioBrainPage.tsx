// Full-page Recordings Library & Workbench (`aux-app.html#/u/<account>/audio-brain(?:/<sessionId>)?`).
import './audio-brain-controls.css';
import './audio-brain.css';
import {useCallback, useEffect, useMemo, useRef, useState} from 'react';
import type {AppEnv} from '../app/env.ts';
import {pageBrowserBinding, type BindingBrowser} from '../platform/binding.ts';
import {savedAccessFields} from '../chat/composer/access.ts';
import {hasNoModel, noModelPointer} from '../chat/composer/no-model.ts';
import {t} from '../strings/t.ts';
import {createAudioBrainClient} from './api.ts';
import {RecordingStart} from './RecordingStart.tsx';
import {AudioBrainLibrary} from './AudioBrainLibrary.tsx';
import {RecordingSkeleton} from './RecordingSkeleton.tsx';
import {AudioBrainView} from './AudioBrainView.tsx';
import type {AudioBrainSessionDetail} from './types.ts';

type RecordingEnv = Pick<AppEnv, 'accountId' | 'daemon' | 'toaster' | 'open' | 'href' | 'openChat'> &
  (Pick<AppEnv, 'navigate'> | {selectRecording(id?: string): void});
export function AudioBrainPage({env, sessionId}: {env: RecordingEnv; sessionId?: string}) {
  const embedded = 'selectRecording' in env;
  const client = useMemo(() => createAudioBrainClient(env.daemon), [env.daemon]);
  const [selectedId, setSelectedId] = useState<string | null>(sessionId ?? null);
  const [browsing, setBrowsing] = useState(false);
  const [micDeniedId, setMicDeniedId] = useState<string | null>(null);
  const [stopNotice, setStopNotice] = useState<'tab-closed' | 'navigated' | null>(null);
  const showDetail = !!selectedId || (!embedded && !browsing);
  const [focusSegmentId, setFocusSegmentId] = useState<string | null>(null);
  const [detail, setDetail] = useState<AudioBrainSessionDetail | null>(null);
  const [hasLinear, setHasLinear] = useState(false);
  const [refreshSignal, setRefreshSignal] = useState(0);

  useEffect(() => {
    void client.hasLinearConnector().then(setHasLinear);
  }, [client]);

  useEffect(() => {
    if (!embedded) document.title = detail?.title ? `${detail.title} · ${t('Recordings')}` : t('Transcribe & Record');
  }, [detail?.title, embedded]);

  useEffect(() => {
    setSelectedId(sessionId ?? null);
  }, [sessionId]);

  const request = useRef(0);
  const [failed, setFailed] = useState(false);
  const loadDetail = useCallback(async (id: string) => {
    const current = ++request.current;
    try {
      const next = await client.get(id);
      if (current === request.current) {
        setFailed(false);
        setDetail(next);
      }
    } catch {
      if (current === request.current) setFailed(true);
    }
  }, [client]);

  useEffect(() => {
    setFailed(false);
    setStopNotice(null);
    if (!selectedId) {
      setDetail(null);
      return;
    }
    void loadDetail(selectedId);
    return () => { request.current++; };
  }, [selectedId, loadDetail]);

  // Live updates from worker (if a recording is running in another tab).
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const unsubscribe = client.subscribeWorker(msg => {
      const type = typeof msg.type === 'string' ? msg.type : '';
      if (type.startsWith('audio-brain:')) {
        if (type === 'audio-brain:state') {
          setRefreshSignal(n => n + 1);
          if (!embedded && selectedId && selectedId === msg.sessionId && (msg.reason === 'tab-closed' || msg.reason === 'navigated')) {
            setStopNotice(msg.reason);
          }
        }
        if (selectedId && msg.sessionId === selectedId && !timer) {
          timer = setTimeout(() => {
            timer = undefined;
            void loadDetail(selectedId);
          }, 250);
        }
      }
    });
    return () => { clearTimeout(timer); unsubscribe(); };
  }, [client, selectedId, loadDetail, embedded]);

  const handleSelectSession = (id: string, segId?: string | null) => {
    setSelectedId(id);
    setFocusSegmentId(segId ?? null);
    if (embedded) env.selectRecording(id);
    else env.navigate(`/u/${env.accountId}/audio-brain/${encodeURIComponent(id)}`, 'replace');
  };

  const deselect = (browse: boolean) => {
    setBrowsing(browse);
    if (!selectedId) return;
    setSelectedId(null);
    setFocusSegmentId(null);
    if (embedded) env.selectRecording();
    else env.navigate(`/u/${env.accountId}/audio-brain`, 'replace');
  };

  const backToLibrary = () => deselect(true);

  const handleLaunchChat = async (prompt: string) => {
    try {
      const binding = await env.daemon.binding();
      const {accountId} = binding;
      const browserBinding = await pageBrowserBinding((globalThis as unknown as {chrome: BindingBrowser}).chrome, binding, 'own-tab').catch(() => undefined);
      const models = await env.daemon.query('models.listAvailable', {accountId}).catch(() => undefined) as unknown[] | undefined;
      if (hasNoModel(models)) {
        env.toaster.show({kind: 'warning', title: noModelPointer()});
        return;
      }
      const chromeStorage = (globalThis as {chrome?: {storage?: {local?: Parameters<typeof savedAccessFields>[0]}}}).chrome?.storage?.local;
      const access = await savedAccessFields(chromeStorage ?? {get: async () => ({}), set: async () => {}});
      const session = await env.daemon.mutate('sessions.createAndPrompt', {
        accountId,
        trigger: {type: 'user', source: 'tasks-page'},
        ...access,
        ...(browserBinding ? {browserBinding, activeTabTargetId: browserBinding.anchorTargetId} : {}),
        message: [{role: 'user', content: prompt, timestamp: Date.now()}],
      }) as {id?: string} | null;
      if (session?.id) {
        env.openChat(session.id);
      }
    } catch (error) {
      env.toaster.show({kind: 'error', title: error instanceof Error ? error.message : String(error)});
    }
  };

  return (
    <div className="ab-workbench"><div className="ab-page">
      <aside className="ab-page__rail" data-has-selection={showDetail}>
        <AudioBrainLibrary
          surface="page"
          client={client}
          selectedSessionId={selectedId}
          refreshSignal={refreshSignal}
          onSelectSession={handleSelectSession}
          {...(!embedded && (selectedId || browsing) ? {onStartNew: () => deselect(false)} : {})}
          onDeleted={id => {if (id === selectedId) backToLibrary();}}
        />
      </aside>
      <section className="ab-page__detail" data-has-selection={showDetail}>
        {!selectedId && !embedded ? (
          <RecordingStart
            client={client}
            refreshSignal={refreshSignal}
            onOpenLibrary={backToLibrary}
            onOpenUrl={url => env.open(url)}
            onSelect={(id, micDenied) => {
              if (micDenied) setMicDeniedId(id);
              setRefreshSignal(n => n + 1);
              handleSelectSession(id);
            }}
          />
        ) : !selectedId ? (
          <div className="ab-idle"><h2 className="ab-idle__title">{t('Recordings')}</h2>
            <p className="ab-idle__desc">{t('Select a recording to read the transcript, edit notes or review the summary.')}</p>
          </div>
        ) : detail?.id !== selectedId && !failed ? (
          <RecordingSkeleton surface="page" onBack={backToLibrary} />
        ) : detail?.id !== selectedId ? (
          <div className="ab-idle" role="status">
            <button type="button" className="kit-button kit-button--secondary" onClick={() => { setFailed(false); void loadDetail(selectedId); }}>{t('Could not load recording. Retry')}</button>
            <button type="button" className="kit-button kit-button--ghost" onClick={backToLibrary}>{t('Back to recordings')}</button>
          </div>
        ) : <AudioBrainView
          surface="page"
          onOpenLibrary={backToLibrary}
          client={client}
          detail={detail}
          initialMicDenied={micDeniedId === selectedId}
          stopNotice={stopNotice}
          hasLinear={hasLinear}
          focusSegmentId={focusSegmentId}
          onLaunchChat={prompt => void handleLaunchChat(prompt)}
          onOpenSettings={path => env.open(env.href(`/u/${env.accountId}/settings/${path}`))}
          onOpenUrl={url => env.open(url)}
          onDetailUpdated={next => {
            setDetail(current => current?.id === next.id ? next : current);
            setRefreshSignal(n => n + 1);
          }}
          onNotify={(title, kind = 'success') => env.toaster.show({kind, title})}
        />}
      </section>
    </div></div>
  );
}
