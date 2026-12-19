// Whisper-minimal Read-Aloud playback controller + out-of-view floating micro-capsule.
// Preferences (engine, voice, speed, skip code blocks) live in Settings › Voice.
// Uses Aux's daemon speech service (Kokoro 82M / macOS voices / Custom OpenAI-compatible API)
// with graceful browser speechSynthesis fallback when offline.
import {Pause, Play, X} from 'lucide-react';
import {useCallback, useEffect, useRef, useState, type KeyboardEvent} from 'react';
import {useTooltip} from '../../kit/Tooltip.tsx';
import {base64ToBytes} from '../../platform/base64.ts';
import {DaemonError, type Daemon} from '../../platform/daemon.ts';
import {t} from '../../strings/t.ts';
import type {ReadAloudRequest, ReadAloudState} from '../composer/qol-context.ts';
import {
  formatReadAloudSpeed,
  nextReadAloudSpeed,
  prevReadAloudSpeed,
  readReadAloudPreferences,
  subscribeReadAloudPreferences,
  writeReadAloudPreferences,
  type ReadAloudPreferences,
  type SpeechVoiceOption,
} from './read-aloud-prefs.ts';

export type {SpeechVoiceOption};

export type WordTimingSpan = {
  index: number;
  word: string;
  startOffset: number;
  endOffset: number;
  startMs: number;
  endMs: number;
};

export type ReadAloudSnapshot = {
  engine: string;
  voice: string;
  durationMs: number;
  words: WordTimingSpan[];
  skippedCodeBlocks: number;
  spokenText: string;
  audioUrl?: string;
};

/** Binary-searches the active word span for `currentMs` (milliseconds). */
export function activeWordIndexAt(words: readonly WordTimingSpan[], currentMs: number): number {
  if (!words.length) return -1;
  let lo = 0;
  let hi = words.length - 1;
  let best = 0;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const span = words[mid]!;
    if (currentMs >= span.startMs) {
      best = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return best;
}

/** Lightweight client-side markdown speech prep for browser Web Speech fallback. */
function fallbackWordSpans(text: string, skipCodeBlocks: boolean, fromWordIndex: number): {words: WordTimingSpan[]; skippedCodeBlocks: number; spokenText: string} {
  let skipped = 0;
  const cleaned = (skipCodeBlocks
    ? text.replace(/```[\s\S]*?```|~~~[\s\S]*?~~~/g, () => (skipped++, ' '))
    : text.replace(/```|~~~/g, ' '))
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/[*_#`>]/g, ' ');
  const tokens = cleaned.trim().split(/\s+/).filter(Boolean);
  const sliced = tokens.slice(Math.max(0, fromWordIndex));
  let ms = 0;
  const words: WordTimingSpan[] = sliced.map((word, idx) => {
    const duration = Math.max(180, Math.min(720, word.length * 52 + (/[.!?]$/.test(word) ? 260 : 60)));
    const span: WordTimingSpan = {index: fromWordIndex + idx, word, startOffset: 0, endOffset: 0, startMs: ms, endMs: ms + duration};
    ms += duration;
    return span;
  });
  return {words, skippedCodeBlocks: skipped, spokenText: sliced.join(' ')};
}

export type ReadAloudController = {
  state: ReadAloudState;
  handleKeyDown(event: KeyboardEvent<HTMLElement>): void;
};

export function useReadAloud(
  request: ReadAloudRequest | undefined,
  options: {
    daemon?: Daemon;
    accountId?: number;
    initialSnapshot?: ReadAloudSnapshot;
    initialActiveWord?: number;
    onClose(): void;
    onError?(message: string): void;
  },
): ReadAloudController | undefined {
  const {daemon, accountId, initialSnapshot, initialActiveWord, onClose, onError} = options;
  const [prefs, setPrefs] = useState<ReadAloudPreferences>(() => readReadAloudPreferences());
  const [snapshot, setSnapshot] = useState<ReadAloudSnapshot | undefined>(initialSnapshot);
  const [isLoading, setLoading] = useState(!initialSnapshot);
  const [isPlaying, setPlaying] = useState(Boolean(initialSnapshot));

  const audioRef = useRef<HTMLAudioElement | null>(null);
  const objectUrlRef = useRef<string | undefined>(undefined);
  const synthesizedRateRef = useRef(prefs.rate);
  const activeWordRef = useRef(initialActiveWord ?? 0);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const onErrorRef = useRef(onError);
  onErrorRef.current = onError;
  const prefsRef = useRef(prefs);
  prefsRef.current = prefs;

  useEffect(() => {
    return subscribeReadAloudPreferences(() => setPrefs(readReadAloudPreferences()));
  }, []);

  const stopAudio = useCallback(() => {
    if (audioRef.current) {
      audioRef.current.onended = null;
      audioRef.current.onerror = null;
      audioRef.current.pause();
      audioRef.current.src = '';
      audioRef.current = null;
    }
    if (objectUrlRef.current) {
      URL.revokeObjectURL(objectUrlRef.current);
      objectUrlRef.current = undefined;
    }
    if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
      window.speechSynthesis.cancel();
    }
  }, []);

  const stop = useCallback(() => {
    stopAudio();
    setPlaying(false);
    setLoading(false);
    onCloseRef.current();
  }, [stopAudio]);

  // Synthesize via daemon local TTS (with graceful browser speechSynthesis fallback).
  useEffect(() => {
    if (!request) {
      stopAudio();
      setSnapshot(undefined);
      setPlaying(false);
      setLoading(false);
      return;
    }
    if (initialSnapshot) {
      setSnapshot(initialSnapshot);
      setLoading(false);
      setPlaying(true);
      activeWordRef.current = initialActiveWord ?? 0;
      return;
    }

    let cancelled = false;
    stopAudio();
    setLoading(true);
    setPlaying(false);
    activeWordRef.current = 0;

    const currentPrefs = prefsRef.current;
    const synthRate = currentPrefs.rate;
    synthesizedRateRef.current = synthRate;

    const runBrowserFallback = () => {
      const fb = fallbackWordSpans(request.text, currentPrefs.skipCodeBlocks, request.fromWordIndex ?? 0);
      if (cancelled) return;
      const durationMs = fb.words.at(-1)?.endMs ?? 0;
      setSnapshot({
        engine: 'browser',
        voice: t('System voice'),
        durationMs,
        words: fb.words,
        skippedCodeBlocks: fb.skippedCodeBlocks,
        spokenText: fb.spokenText,
      });
      setLoading(false);
      if (typeof window !== 'undefined' && 'speechSynthesis' in window && fb.spokenText) {
        const utterance = new SpeechSynthesisUtterance(fb.spokenText);
        utterance.rate = synthRate;
        let wordCursor = 0;
        utterance.onboundary = event => {
          if (event.name !== 'word') return;
          activeWordRef.current = Math.min(fb.words.length - 1, wordCursor++);
        };
        utterance.onend = () => {
          if (!cancelled) onCloseRef.current();
        };
        utterance.onerror = () => {
          if (!cancelled) setPlaying(false);
        };
        window.speechSynthesis.speak(utterance);
        setPlaying(true);
      } else {
        setPlaying(false);
      }
    };

    if (!daemon) {
      runBrowserFallback();
      return () => {
        cancelled = true;
        stopAudio();
      };
    }

    const resolveAccount = accountId !== undefined
      ? Promise.resolve(accountId)
      : daemon.binding().then(b => b.accountId, () => undefined);

    void resolveAccount.then(resolvedAccountId => daemon.mutate('speech.synthesize', {
      ...(resolvedAccountId !== undefined ? {accountId: resolvedAccountId} : {}),
      text: request.text,
      ...(request.fromWordIndex ? {fromWordIndex: request.fromWordIndex} : {}),
      rate: synthRate,
      skipCodeBlocks: currentPrefs.skipCodeBlocks,
      readMath: true,
    })).then(reply => {
      if (cancelled) return;
      const data = reply as {
        engine: string;
        voice: string;
        mimeType: string;
        audioBase64: string;
        durationMs: number;
        words: WordTimingSpan[];
        skippedCodeBlocks: number;
        spokenText: string;
      } | undefined;
      if (!data || typeof data.audioBase64 !== 'string' || !data.audioBase64) {
        runBrowserFallback();
        return;
      }
      const bytes = base64ToBytes(data.audioBase64);
      const url = URL.createObjectURL(new Blob([bytes], {type: data.mimeType}));
      objectUrlRef.current = url;

      const audio = new Audio(url);
      audio.playbackRate = Math.max(0.5, Math.min(2.5, prefsRef.current.rate / synthRate));
      audioRef.current = audio;
      audio.onended = () => {
        if (!cancelled) {
          stopAudio();
          onCloseRef.current();
        }
      };
      audio.onerror = () => {
        if (!cancelled) {
          setPlaying(false);
          onErrorRef.current?.(t('Audio playback failed.'));
        }
      };
      setSnapshot({
        engine: data.engine,
        voice: data.voice,
        durationMs: data.durationMs,
        words: data.words,
        skippedCodeBlocks: data.skippedCodeBlocks,
        spokenText: data.spokenText,
        audioUrl: url,
      });
      setLoading(false);
      void audio.play().then(() => setPlaying(true), () => setPlaying(false));
    }).catch(error => {
      if (cancelled) return;
      if (error instanceof DaemonError) {
        setLoading(false);
        setPlaying(false);
        onErrorRef.current?.(error.message);
        onCloseRef.current();
        return;
      }
      runBrowserFallback();
    });

    return () => {
      cancelled = true;
      stopAudio();
    };
  }, [accountId, daemon, initialActiveWord, initialSnapshot, request, stopAudio]);

  // Keep active word index aligned with audio playback time for ArrowLeft/ArrowRight word seeking.
  useEffect(() => {
    if (!isPlaying || !audioRef.current || !snapshot?.words.length) return;
    let raf = 0;
    const tick = () => {
      const audio = audioRef.current;
      if (!audio) return;
      activeWordRef.current = activeWordIndexAt(snapshot.words, Math.round(audio.currentTime * 1000));
      if (!audio.paused && !audio.ended) raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [isPlaying, snapshot]);

  // Adjust live playback speed instantaneously if changed from Settings or the inline control.
  useEffect(() => {
    const audio = audioRef.current;
    if (!audio) return;
    audio.playbackRate = Math.max(0.5, Math.min(2.5, prefs.rate / (synthesizedRateRef.current || 1)));
  }, [prefs.rate]);

  // Global Escape stops active playback unless focus is in a text field, open dialog, or open popover.
  useEffect(() => {
    if (!request) return;
    const onGlobalKey = (event: globalThis.KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing) return;
      const target = event.target as HTMLElement | null;
      if (target?.closest('input, textarea, select, [contenteditable="true"], dialog[open], :popover-open')) return;
      event.preventDefault();
      stop();
    };
    window.addEventListener('keydown', onGlobalKey);
    return () => window.removeEventListener('keydown', onGlobalKey);
  }, [request, stop]);

  const togglePlay = useCallback(() => {
    const audio = audioRef.current;
    if (audio) {
      if (isPlaying) {
        audio.pause();
        setPlaying(false);
      } else {
        void audio.play().then(() => setPlaying(true), () => setPlaying(false));
      }
      return;
    }
    if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
      if (isPlaying) {
        window.speechSynthesis.pause();
        setPlaying(false);
      } else {
        window.speechSynthesis.resume();
        setPlaying(true);
      }
    } else {
      setPlaying(current => !current);
    }
  }, [isPlaying]);

  const seekToWord = useCallback((index: number) => {
    if (!snapshot?.words.length) return;
    const clamped = Math.max(0, Math.min(index, snapshot.words.length - 1));
    const span = snapshot.words[clamped]!;
    activeWordRef.current = clamped;
    const audio = audioRef.current;
    if (audio) {
      audio.currentTime = span.startMs / 1000;
      if (!isPlaying) void audio.play().then(() => setPlaying(true), () => {});
    }
  }, [isPlaying, snapshot]);

  const cycleSpeed = useCallback((step: 1 | -1 = 1) => {
    const nextRate = step < 0 ? prevReadAloudSpeed(prefsRef.current.rate) : nextReadAloudSpeed(prefsRef.current.rate);
    const nextPrefs: ReadAloudPreferences = {...prefsRef.current, rate: nextRate};
    setPrefs(nextPrefs);
    prefsRef.current = nextPrefs;
    writeReadAloudPreferences(nextPrefs);
    if (daemon) {
      const resolveAccount = accountId !== undefined
        ? Promise.resolve(accountId)
        : daemon.binding().then(b => b.accountId, () => undefined);
      void resolveAccount
        .then(resolved => daemon.mutate('speech.updateConfig', {...(resolved !== undefined ? {accountId: resolved} : {}), tts: {rate: nextRate}}))
        .catch(() => {});
    }
  }, [accountId, daemon]);

  const handleKeyDown = useCallback((event: KeyboardEvent<HTMLElement>) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      stop();
    } else if (event.key === ' ') {
      event.preventDefault();
      togglePlay();
    } else if (event.key === 'ArrowLeft') {
      event.preventDefault();
      seekToWord(activeWordRef.current - 6);
    } else if (event.key === 'ArrowRight') {
      event.preventDefault();
      seekToWord(activeWordRef.current + 6);
    }
  }, [seekToWord, stop, togglePlay]);

  if (!request) return undefined;

  return {
    state: {
      ...(request.runKey ? {runKey: request.runKey} : {}),
      ...(request.turnKey ? {turnKey: request.turnKey} : {}),
      isLoading,
      isPlaying,
      rate: prefs.rate,
      togglePlay,
      cycleSpeed,
      stop,
    },
    handleKeyDown,
  };
}

/** Shared 3-control Read Aloud playback strip used both inline in the message action bar and in the out-of-view micro-capsule. */
export function ReadAloudControls({
  state,
  variant = 'inline',
  onKeyDown,
}: {
  state: ReadAloudState;
  variant?: 'inline' | 'capsule';
  onKeyDown?(event: KeyboardEvent<HTMLDivElement>): void;
}) {
  const isCapsule = variant === 'capsule';
  const playLabel = state.isLoading ? t('Loading…') : state.isPlaying ? t('Pause') : t('Play');
  const speedLabel = t('Playback speed {1}x', state.rate);
  const stopLabel = t('Stop');
  const playTip = useTooltip(state.isLoading ? undefined : playLabel);
  const speedTip = useTooltip(t('Playback speed'));
  const stopTip = useTooltip(stopLabel);

  // Announce speed changes politely via live region without interrupting on initial render.
  const initialRate = useRef(state.rate);
  const [speedAnnouncement, setSpeedAnnouncement] = useState('');
  useEffect(() => {
    if (state.rate !== initialRate.current) {
      initialRate.current = state.rate;
      setSpeedAnnouncement(t('Playback speed {1}x', state.rate));
    }
  }, [state.rate]);

  const cls = isCapsule ? 'read-aloud-capsule' : 'chat-read-aloud';

  return (
    <div
      className={cls}
      role={isCapsule ? 'region' : 'group'}
      aria-label={t('Read aloud')}
      tabIndex={isCapsule ? -1 : undefined}
      onKeyDown={onKeyDown}
    >
      <button
        type="button"
        className={`kit-button kit-button--ghost kit-button--icon-xs kit-button--pill ${cls}__play`}
        data-playing={state.isPlaying || undefined}
        aria-label={playLabel}
        disabled={state.isLoading}
        onClick={state.togglePlay}
        {...playTip.trigger}
      >
        {state.isLoading ? (
          <span className={`kit-spinner ${cls}__spinner`} />
        ) : state.isPlaying ? (
          <Pause className="read-aloud__icon" size={13} strokeWidth={1.75} aria-hidden />
        ) : (
          <Play className="read-aloud__icon" size={13} strokeWidth={1.75} aria-hidden />
        )}
      </button>
      {playTip.tip}

      <button
        type="button"
        className={`kit-button kit-button--ghost kit-button--xs kit-button--pill ${cls}__speed`}
        aria-label={speedLabel}
        onClick={event => state.cycleSpeed(event.shiftKey ? -1 : 1)}
        {...speedTip.trigger}
      >
        {formatReadAloudSpeed(state.rate)}
      </button>
      {speedTip.tip}

      <button
        type="button"
        className={`kit-button kit-button--ghost kit-button--icon-xs kit-button--pill ${cls}__stop`}
        aria-label={stopLabel}
        onClick={state.stop}
        {...stopTip.trigger}
      >
        <X size={13} strokeWidth={1.75} aria-hidden />
      </button>
      {stopTip.tip}

      <span className="read-aloud__live" role="status" aria-live="polite" aria-atomic="true">
        {speedAnnouncement}
      </span>
    </div>
  );
}

function ReadAloudCapsule({
  state,
  onKeyDown,
}: {
  state: ReadAloudState;
  onKeyDown?(event: KeyboardEvent<HTMLDivElement>): void;
}) {
  return <ReadAloudControls state={state} variant="capsule" {...(onKeyDown ? {onKeyDown} : {})} />;
}

type ReadAloudBarProps =
  | {
    state: ReadAloudState;
    onKeyDown?(event: KeyboardEvent<HTMLDivElement>): void;
  }
  | {
    request: ReadAloudRequest;
    daemon?: Daemon;
    initialSnapshot?: ReadAloudSnapshot;
    initialActiveWord?: number;
    onClose(): void;
  };

/** Feather-light centered floating micro-capsule shown only when the speaking message is scrolled out of view. */
export function ReadAloudBar(props: ReadAloudBarProps) {
  if ('state' in props) {
    return <ReadAloudCapsule state={props.state} {...(props.onKeyDown ? {onKeyDown: props.onKeyDown} : {})} />;
  }
  return <StandaloneReadAloudBar {...props} />;
}

function StandaloneReadAloudBar({
  request,
  daemon,
  accountId,
  initialSnapshot,
  initialActiveWord,
  onClose,
}: {
  request: ReadAloudRequest;
  daemon?: Daemon;
  accountId?: number;
  initialSnapshot?: ReadAloudSnapshot;
  initialActiveWord?: number;
  onClose(): void;
}) {
  const controller = useReadAloud(request, {
    ...(daemon ? {daemon} : {}),
    ...(accountId !== undefined ? {accountId} : {}),
    ...(initialSnapshot ? {initialSnapshot} : {}),
    ...(initialActiveWord !== undefined ? {initialActiveWord} : {}),
    onClose,
  });
  if (!controller) return null;
  return <ReadAloudCapsule state={controller.state} onKeyDown={controller.handleKeyDown} />;
}
