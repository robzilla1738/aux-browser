import {Check, ChevronDown, ChevronUp, Pencil, Pin} from 'lucide-react';
import {useContext, useState, useSyncExternalStore} from 'react';
import type {Widget, WidgetSurface} from '../../../../shared/widgets.ts';
import {WidgetCard} from '../../widgets/WidgetCard.tsx';
import {t} from '../../strings/t.ts';
import {useChatQoL} from '../composer/qol-context.ts';
import {RowActionsContext} from '../view/row-actions.ts';
import {previewStore} from './preview-store.ts';
import type {WidgetResult} from './results.ts';
import './widget-results.css';

type Store = ReturnType<typeof previewStore>;

function Preview({widget, store}: {widget: Widget; store: Store}) {
  const {openSettings} = useChatQoL();
  const rowActions = useContext(RowActionsContext);
  const open = openSettings ?? rowActions?.openSettings;
  const [expanded, setExpanded] = useState(false);
  const expandable = widget.kind === 'custom' || widget.kind === 'list' || widget.kind === 'blocks';
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  async function pin(surface: WidgetSurface) {
    setSaving(true);
    setError('');
    try {
      await store.pin(widget.id, surface, !widget.pins[surface]);
    } catch {
      setError(t('Could not update pins. Try again.'));
      await store.reload();
    } finally {
      setSaving(false);
    }
  }
  return <section className="chat-widget" aria-label={widget.title}>
    <WidgetCard widget={widget} expanded={expanded}
      storage={store.account === undefined ? undefined : {client: store.client, account: store.account}} />
    <div className="chat-widget__actions">
      {(['home', 'mini'] as const).map(surface => {
        const pinned = widget.pins[surface];
        const label = surface === 'home' ? t('New Tab') : t('Mini');
        const Icon = pinned ? Check : Pin;
        const action = pinned ? t('Unpin from {1}', label) : t('Pin to {1}', label);
        return <button key={surface} type="button" aria-pressed={pinned} disabled={saving}
          title={action}
          className={`kit-button kit-button--xs kit-button--${pinned ? 'secondary' : 'outline'}`} onClick={() => void pin(surface)}>
          <Icon size={13} strokeWidth={1.75} aria-hidden />{action}
        </button>;
      })}
      {expandable && <button className="kit-button kit-button--xs kit-button--ghost" type="button"
        aria-expanded={expanded} aria-label={expanded ? t('Show less') : t('Show more')}
        title={expanded ? t('Show less') : t('Show more')} onClick={() => setExpanded(!expanded)}>
        {expanded ? <ChevronUp size={15} /> : <ChevronDown size={15} />}
      </button>}
      {open && <button className="kit-button kit-button--xs kit-button--ghost" type="button"
        onClick={() => open('experiments/widgets?edit=' + encodeURIComponent(widget.id))}>
        <Pencil size={13} strokeWidth={1.75} aria-hidden />{t('Edit')}
      </button>}
    </div>
    {error && <small role="alert">{error}</small>}
  </section>;
}

function Results({results, store}: {results: WidgetResult[]; store: Store}) {
  const {library, failed} = useSyncExternalStore(store.subscribe, store.read, store.read);
  const [enabling, setEnabling] = useState(false);
  const [enableError, setEnableError] = useState(false);
  async function enable() {
    setEnabling(true);
    setEnableError(false);
    try {
      await store.client.enable(true);
      await store.reload();
    } catch {
      setEnableError(true);
    } finally {
      setEnabling(false);
    }
  }
  return <>
    {failed && <div className="chat-widget__actions" role="status">
      {t('Could not load widgets.')}
      <button type="button" className="kit-button kit-button--ghost kit-button--xs" onClick={() => void store.reload()}>{t('Retry')}</button>
    </div>}
    {library && !library.enabled && <div className="chat-widget__actions" role="status">
      {enableError ? t('Could not update widgets.') : t('Widgets are off.')}
      <button type="button" disabled={enabling} className="kit-button kit-button--xs kit-button--outline" onClick={() => void enable()}>{t('Show widgets')}</button>
    </div>}
    {library ? results.map(({id, title}) => {
      const widget = library.widgets.find(item => item.id === id);
      return widget ? <Preview key={id} widget={widget} store={store} /> :
        <small key={id}>{t('“{1}” is no longer in your widgets.', title)}</small>;
    }) : !failed && <small role="status">{t('Loading widgets…')}</small>}
  </>;
}

export function WidgetResults({results}: {results: WidgetResult[]}) {
  const {daemon} = useChatQoL();
  return daemon ? <Results results={results} store={previewStore(daemon)} /> : null;
}
