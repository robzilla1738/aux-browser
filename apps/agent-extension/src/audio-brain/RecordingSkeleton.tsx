import {t} from '../strings/t.ts';

export function RecordingRows({library = false}: {library?: boolean}) {
  return <div className="ab-placeholder" data-library={library} aria-hidden="true">
    {[72, 53, 82, 66, 58].map(width => <div key={width}>
      <span className="kit-skeleton" style={{width: library ? width + '%' : '28%'}} />
      <span className="kit-skeleton" style={{width: library ? '42%' : width + '%'}} />
    </div>)}
  </div>;
}

export function RecordingSkeleton({surface, onBack}: {surface: 'page' | 'panel'; onBack?: () => void}) {
  return <div className="ab-root" data-surface={surface} aria-busy="true" aria-label={t('Loading…')}>
    <div className="ab-header">
      {onBack ? <button type="button" className="ab-link-btn" onClick={onBack}>{t('Back to recordings')}</button>
        : <span className="kit-skeleton" style={{width: '42%', height: 13}} />}
    </div>
    <div className="ab-subbar"><span className="kit-skeleton" style={{width: '100%', maxWidth: 302, height: 28}} /></div>
    <div className="ab-body"><RecordingRows /></div>
    <div className="ab-composer"><div className="kit-skeleton" style={{height: 40}} /></div>
  </div>;
}
