// Lightweight ChatFrame active-call chip for Silent Audio Brain.
// Kept separate from PanelAudioBrain.tsx so aux-chat.html does not parse Audio Brain's view, library, or CSS before open.
import './audio-brain-controls.css';
import {t} from '../strings/t.ts';

/** Compact live-call chip docked over ChatFrame's composer when chatting during an active call. */
export function AudioBrainChatChip({
  title,
  paused,
  onReturnToLive,
  onPreload,
}: {
  title: string;
  paused: boolean;
  onReturnToLive(): void;
  onPreload?(): void;
}) {
  return (
    <div className="ab-chat-chip" role="status" aria-label={paused ? t('Transcribe & Record · Paused') : t('Transcribe & Record · Live')}>
      <span className={`ab-dot${paused ? ' ab-dot--paused' : ''}`} aria-hidden />
      <span className="ab-chat-chip__title">
        {paused ? t('Paused · {1}', title) : t('Listening · {1}', title)}
      </span>
      <button type="button" className="ab-link-btn" onClick={onReturnToLive} onPointerEnter={onPreload} onFocus={onPreload}>
        {t('Transcript')}
      </button>
    </div>
  );
}
