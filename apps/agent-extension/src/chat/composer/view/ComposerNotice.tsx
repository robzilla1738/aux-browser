import {X} from 'lucide-react';
import {t} from '../../../strings/t.ts';

/** The alert stays mounted while it closes. A new message replaces it immediately,
 * so completing an older dismissal cannot clear a more recent warning. */
export function ComposerNotice({message, onRetry, onDismiss}: {
  message: string;
  onRetry?: (() => void) | undefined;
  onDismiss?(): void;
}) {
  const dismiss = async (row: HTMLElement) => {
    if (row.animate && !window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      row.inert = true;
      const exit = row.animate({opacity: 0}, {duration: 160, easing: 'ease-out', fill: 'forwards'});
      await exit.finished.catch(() => {});
    }
    if (row.isConnected) onDismiss?.();
  };
  return (
    <p key={message} className="composer-notice" role="alert">
      <span>{message}</span>
      {onRetry && (
        <button type="button" className="kit-button kit-button--ghost kit-button--xs kit-button--pill" onClick={onRetry}>
          {t('Retry')}
        </button>
      )}
      {onDismiss && (
        <button type="button" className="kit-button kit-button--ghost kit-button--icon-xs kit-button--pill" aria-label={t('Dismiss')} onClick={event => void dismiss(event.currentTarget.parentElement!)}>
          <X size={12} strokeWidth={1.75} aria-hidden />
        </button>
      )}
    </p>
  );
}
