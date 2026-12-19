// Live bug-repro recording HUD and finished clip step-summary card for the chat composer draft.
import './repro.css';
import {Check, Copy, Download, Film, Square, X} from 'lucide-react';
import {useEffect, useState} from 'react';
import {Keycaps} from '../../kit/Keycaps.tsx';
import type {Key} from '../../kit/shortcut.ts';
import {t, tSense} from '../../strings/t.ts';
import {
  createReproCompositorSession,
  formatStepTime,
  type CompletedReproClip,
  type ReproInputEvent,
  type ReproSession,
  type ReproStep,
} from './repro-compositor.ts';

const REPRO_PORT = 'aux.repro.stream';

type ExtensionRuntime = {
  sendMessage?(message: object): Promise<unknown>;
  connect?(info: {name: string}): {
    postMessage(message: object): void;
    disconnect(): void;
    onMessage: {addListener(listener: (message: unknown) => void): void};
    onDisconnect: {addListener(listener: () => void): void};
  };
};

export type ActiveTabRecording = {
  tabId?: number;
  pageTitle: string;
  pageUrl: string;
  startedAt: number;
  stop(): Promise<CompletedReproClip>;
  cancel(): void;
};

/** Start an annotated tab recording session through Aux's worker (or getDisplayMedia fallback). */
export async function startTabReproCapture(options: {
  tabId?: number;
  windowId?: number;
  onStep(steps: readonly ReproStep[], lastKeys?: readonly Key[]): void;
  onEnded(): void;
}): Promise<ActiveTabRecording> {
  const runtime = (globalThis as {chrome?: {runtime?: ExtensionRuntime}}).chrome?.runtime;
  let tabId: number | undefined = options.tabId;
  let pageTitle = '';
  let pageUrl = '';
  let stream: MediaStream;
  let port: ReturnType<NonNullable<ExtensionRuntime['connect']>> | undefined;

  const startReply = runtime?.sendMessage
    ? await runtime.sendMessage({
      type: 'aux-repro:start-tab',
      ...(options.tabId !== undefined ? {tabId: options.tabId} : {}),
      ...(options.windowId !== undefined ? {windowId: options.windowId} : {}),
    }).catch(() => undefined) as {ok?: boolean; error?: string; tabId?: number; streamId?: string; title?: string; url?: string} | undefined
    : undefined;

  if (startReply?.ok && startReply.streamId && typeof startReply.tabId === 'number') {
    tabId = startReply.tabId;
    pageTitle = startReply.title ?? '';
    pageUrl = startReply.url ?? '';
    stream = await navigator.mediaDevices.getUserMedia({
      audio: false,
      video: {
        mandatory: {
          chromeMediaSource: 'tab',
          chromeMediaSourceId: startReply.streamId,
          maxWidth: 1920,
          maxHeight: 1080,
          maxFrameRate: 30,
        },
      } as MediaTrackConstraints,
    });
  } else if (typeof navigator !== 'undefined' && typeof navigator.mediaDevices?.getDisplayMedia === 'function') {
    stream = await navigator.mediaDevices.getDisplayMedia({video: {frameRate: 30}, audio: false});
    pageTitle = stream.getVideoTracks()[0]?.label || t('Browser tab');
  } else {
    throw new Error(startReply?.error || t('Tab recording is unavailable in this window.'));
  }

  let session: ReproSession;
  try {
    session = await createReproCompositorSession({
      stream,
      pageTitle,
      pageUrl,
      onStep: options.onStep,
      onEnded: options.onEnded,
    });
  } catch (failure) {
    stream.getTracks().forEach(track => track.stop());
    if (tabId !== undefined) void runtime?.sendMessage?.({type: 'aux-repro:stop-tab', tabId}).catch(() => {});
    throw failure;
  }

  if (tabId !== undefined && runtime?.connect) {
    port = runtime.connect({name: REPRO_PORT});
    port.postMessage({type: 'watch', tabId});
    port.onMessage.addListener(raw => {
      const msg = (raw ?? {}) as {type?: string; event?: ReproInputEvent};
      if (msg.type === 'event' && msg.event) session.pushEvent(msg.event);
      else if (msg.type === 'closed') options.onEnded();
    });
  }

  const detach = () => {
    try { port?.postMessage({type: 'unwatch'}); } catch {}
    try { port?.disconnect(); } catch {}
    port = undefined;
    if (tabId !== undefined) void runtime?.sendMessage?.({type: 'aux-repro:stop-tab', tabId}).catch(() => {});
  };

  return {
    ...(tabId !== undefined ? {tabId} : {}),
    pageTitle,
    pageUrl,
    startedAt: Date.now(),
    async stop() {
      detach();
      return session.stop();
    },
    cancel() {
      detach();
      session.cancel();
    },
  };
}

const stepCountLabel = (count: number) => (count === 1 ? t('1 step') : tSense('count', '{1} steps', count));

/** Compact recording bar shown above the composer ONLY while a clip is actively recording. */
export function ReproRecordingBar({
  pageTitle,
  startedAt,
  stepCount,
  lastKeys,
  isStopping = false,
  onStop,
  onCancel,
}: {
  pageTitle: string;
  startedAt: number;
  stepCount: number;
  lastKeys?: readonly Key[] | undefined;
  isStopping?: boolean;
  onStop(): void;
  onCancel(): void;
}) {
  const [elapsedMs, setElapsedMs] = useState(() => Math.max(0, Date.now() - startedAt));
  useEffect(() => {
    const update = () => setElapsedMs(Math.max(0, Date.now() - startedAt));
    update();
    const timer = setInterval(update, 500);
    return () => clearInterval(timer);
  }, [startedAt]);

  return (
    <div className="repro-bar" role="group" aria-label={t('Recording browser clip')}>
      <span className="repro-bar__dot" aria-hidden />
      <div className="repro-bar__meta">
        <bdi dir="auto" className="repro-bar__title">{pageTitle || t('Recording tab')}</bdi>
        <span className="repro-bar__stats code-tabular">
          <bdi dir="ltr">{formatStepTime(elapsedMs)}</bdi>
          {stepCount > 0 ? (
            <>
              {' · '}
              <bdi>{stepCountLabel(stepCount)}</bdi>
            </>
          ) : null}
        </span>
      </div>
      {lastKeys?.length ? (
        <span className="repro-bar__keys" dir="ltr" aria-label={t('Last keypress')}>
          <Keycaps keys={lastKeys} hasTip={false} />
        </span>
      ) : null}
      <div className="repro-bar__actions">
        <button type="button" className="repro-bar__stop" disabled={isStopping} onClick={onStop}>
          <Square size={9} fill="currentColor" aria-hidden />
          <span>{isStopping ? t('Finishing…') : t('Stop')}</span>
        </button>
        <button type="button" className="repro-bar__cancel" disabled={isStopping} aria-label={t('Cancel')} title={t('Cancel')} onClick={onCancel}>
          <X size={13} strokeWidth={1.75} aria-hidden />
        </button>
      </div>
    </div>
  );
}

/** Compact monochrome step summary card dropped into the composer draft alongside the recorded clip. */
export function ReproSummaryCard({
  clip,
  onDismiss,
}: {
  clip: CompletedReproClip;
  onDismiss(): void;
}) {
  const [copied, setCopied] = useState(false);

  const formatLabel = clip.mimeType === 'video/mp4' ? 'MP4' : 'WEBM';

  function saveClip() {
    const url = URL.createObjectURL(clip.file);
    const link = document.createElement('a');
    link.href = url;
    link.download = clip.filename;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  async function copySteps() {
    try {
      await navigator.clipboard.writeText(clip.summaryMarkdown);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {}
  }

  return (
    <section className="repro-card" aria-label={t('Recorded bug repro clip')}>
      <div className="repro-card__head">
        <div className="repro-card__thumb">
          {clip.thumbnailDataUrl ? (
            <img src={clip.thumbnailDataUrl} alt="" />
          ) : (
            <Film size={16} strokeWidth={1.75} aria-hidden />
          )}
          <span className="repro-card__duration code-tabular" dir="ltr">{formatStepTime(clip.durationMs)}</span>
        </div>
        <div className="repro-card__info">
          <div className="repro-card__title-row">
            <bdi dir="auto" className="repro-card__title">{clip.pageTitle || t('Recorded clip')}</bdi>
            <span className="repro-card__format" dir="ltr">{formatLabel}</span>
          </div>
          <span className="repro-card__subtitle code-tabular">
            {clip.steps.length ? (
              <>
                <bdi>{stepCountLabel(clip.steps.length)}</bdi>
                {' · '}
              </>
            ) : null}
            <bdi dir="ltr">{t('{1} × {2}', clip.width, clip.height)}</bdi>
          </span>
        </div>
        <div className="repro-card__actions">
          <button type="button" className="kit-button kit-button--ghost kit-button--sm" onClick={saveClip} title={t('Save clip')}>
            <Download size={13} strokeWidth={1.75} aria-hidden />
            <span>{t('Save')}</span>
          </button>
          <button type="button" className="kit-button kit-button--ghost kit-button--sm" onClick={() => void copySteps()} title={t('Copy repro steps')}>
            {copied ? <Check size={13} strokeWidth={1.75} aria-hidden /> : <Copy size={13} strokeWidth={1.75} aria-hidden />}
            <span>{copied ? t('Copied') : t('Copy steps')}</span>
          </button>
          <button type="button" className="kit-button kit-button--ghost kit-button--icon-sm" aria-label={t('Dismiss summary')} onClick={onDismiss}>
            <X size={14} strokeWidth={1.75} aria-hidden />
          </button>
        </div>
      </div>

      {clip.steps.length ? (
        <ol className="repro-card__steps" aria-label={t('Recorded steps')}>
          {clip.steps.map(step => (
            <li key={step.id} className="repro-card__step">
              <span className="repro-card__time code-tabular" dir="ltr">{formatStepTime(step.offsetMs)}</span>
              {step.kind === 'key' && step.keys?.length ? (
                <span className="repro-card__step-label">
                  <span>{t('Press')}</span>
                  <span className="repro-bar__keys" dir="ltr">
                    <Keycaps keys={step.keys} hasTip={false} />
                  </span>
                </span>
              ) : (
                <bdi dir="auto" className="repro-card__step-label">{step.label}</bdi>
              )}
            </li>
          ))}
        </ol>
      ) : null}
    </section>
  );
}
