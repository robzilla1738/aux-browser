import {Skeleton} from '../settings/kit/Kit.tsx';
import {t} from '../strings/t.ts';
import './loading-rows.css';

/** Use the same cadence as a file tree, a text preview or a conversation. */
export function LoadingRows({kind = 'files', count, label = t('Loading…')}: {label?: string; kind?: 'files' | 'source' | 'messages'; count?: number}) {
  const widths = kind === 'files' ? [38, 59, 41, 52, 32] : [46, 72, 58, 37, 65, 75, 46, 55, 36, 68];
  return <div className="chat-loading-rows" data-kind={kind} role="status" aria-label={label}>
    {widths.slice(0, count).map((width, row) => <div key={row}>
      {kind === 'files' && <Skeleton width={15} height={15} />}
      <Skeleton width={`${width}%`} height={kind === 'source' ? 10 : kind === 'messages' && row % 5 === 0 ? 36 : 12} />
    </div>)}
  </div>;
}
