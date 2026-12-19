import {useLayoutEffect, useState} from 'react';
import type {Widget, WidgetSurface} from '../../../shared/widgets.ts';
import {t} from '../strings/t.ts';
import {CardPlaceholder} from './Placeholder.tsx';

// The first frame needs only column spans. Never cache widget IDs, content,
// accounts, Space IDs or source addresses in the document's storage.
function key(surface: WidgetSurface) {
  return 'aux.widgets.spans.v1.' + surface;
}

function sizes(surface: WidgetSurface) {
  try {
    const hints = localStorage.getItem(key(surface));
    return hints?.split(',').filter(size => ['small', 'medium', 'wide', 'large'].includes(size)) ?? [];
  } catch {
    return [];
  }
}

export function rememberShelf(surface: WidgetSurface, widgets: Widget[]) {
  if (document.documentElement.hasAttribute('data-new-tab-incognito')) return;
  const spans = widgets.filter(w => surface === 'mini' || !w.position || w.position.dock === 'below').map(w => w.size);
  try {
    if (localStorage.getItem(key(surface)) !== spans.join(',')) localStorage.setItem(key(surface), spans.join(','));
  } catch { /* An unavailable cache must never prevent a live shelf. */ }
}

export function ShelfPlaceholder({surface, onHeight}: {surface: WidgetSurface; onHeight?: (height: number) => void}) {
  const [cells] = useState(() => sizes(surface));
  useLayoutEffect(() => { onHeight?.(cells.length ? 70 : 0); }, [cells, onHeight]);
  if (!cells.length) return null;
  return <div className="widget-shelf" data-mini={surface === 'mini'} role="status" aria-label={t('Loading widgets…')}>
    <div className="widget-grid">
      {cells.map((size, i) => <div key={i} className="widget-cell" data-size={size}>
        <CardPlaceholder compact={surface === 'mini'} />
      </div>)}
    </div>
  </div>;
}
