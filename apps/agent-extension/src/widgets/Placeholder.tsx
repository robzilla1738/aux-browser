import {t} from '../strings/t.ts';

/** Use the card's own sizing rules, including Mini and narrow container layouts. */
export function CardPlaceholder({compact = false}: {compact?: boolean}) {
  return <div className="widget-card widget-placeholder" data-compact={compact} aria-hidden>
    <span className="kit-skeleton" />
    <span className="kit-skeleton" />
    {!compact && <span className="kit-skeleton" />}
  </div>;
}

export function FramePlaceholder() {
  return <div className="widget-frame widget-placeholder" role="status" aria-label={t('Loading widgets…')}>
    <span className="kit-skeleton" />
    <span className="kit-skeleton" />
  </div>;
}
