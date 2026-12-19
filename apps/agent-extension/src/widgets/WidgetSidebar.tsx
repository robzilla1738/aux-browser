import {ArrowDown, ArrowLeft, ArrowUp, ArrowUpDown, Check, ChevronRight, CloudSun, ListTodo, Newspaper, Pencil, Plus, RefreshCw, Settings} from 'lucide-react';
import {useEffect, useLayoutEffect, useRef, useState} from 'react';
import {widgetUrl, type WidgetAction} from '../../../shared/widgets.ts';
import {auxAddress} from '../platform/pages.ts';
import {t} from '../strings/t.ts';
import {clockFormats, watchClock} from './clock.ts';
import {Dial} from './Dial.tsx';
import {widgetTemplates} from './templates.ts';
import {CardPlaceholder} from './Placeholder.tsx';
import {WidgetCard} from './WidgetCard.tsx';
import {isLiveClock, reordered, visibleWidgets, type WidgetHost} from './surface.ts';
import {useLibrary} from './use-library.ts';

const iconButton = 'kit-button kit-button--ghost kit-button--icon-sm';

// Only preview local time and date here. Opening a template is what takes
// the reader to its editor, before any source is connected or pinned.
function WidgetStarters({open, pending}: {open(suffix: string): void; pending: boolean}) {
  const [now, setNow] = useState(() => new Date());
  const [dial] = useState(() => clockFormats(undefined, 'local', false).dial);
  useEffect(() => {
    return watchClock(60_000, setNow);
  }, []);
  const start = (key: string) => open('?template=' + key);
  return <section className="widget-starters" aria-label={t('Discover')}>
    <h2>{t('Discover')}</h2>
    <div className="starter-pair">
      {['1', '11'].map(key => {
        const template = widgetTemplates.get(key)!;
        return <button type="button" key={key} disabled={pending} onClick={() => start(key)}>
          <span className="starter-face" aria-hidden="true">
            {key === '1' ? <Dial date={now} dial={dial} showSeconds={false} /> : <>
              <span>{now.toLocaleDateString(undefined, {weekday: 'short'})}</span>
              <strong>{now.toLocaleDateString(undefined, {day: 'numeric'})}</strong>
            </>}
          </span>
          <span>{template.title}</span>
        </button>;
      })}
    </div>
    <div className="starter-options">
      {([['0', CloudSun], ['3', ListTodo], ['5', Newspaper]] as const).map(([key, Icon]) =>
        <button type="button" key={key} disabled={pending} onClick={() => start(key)}>
          <Icon size={16} /><span>{widgetTemplates.get(key)!.title}</span><ChevronRight size={14} />
        </button>)}
    </div>
    <button className="kit-button kit-button--outline" disabled={pending} onClick={() => open('?create=1')}>
      <Plus size={16} />{t('Add widget')}
    </button>
  </section>;
}

export function WidgetSidebar({host, close}: {host: WidgetHost; close(): void}) {
  const {snapshot, reload} = useLibrary(host);
  const [selected, select] = useState<string>();
  const [arranging, arrange] = useState(false);
  const [pending, setPending] = useState(false);
  const [failure, setFailure] = useState('');
  const [delayed, setDelayed] = useState(false);
  const back = useRef<HTMLButtonElement>(null);
  const opened = useRef<HTMLElement | null>(null);
  const widgets = snapshot ? visibleWidgets(snapshot.library, 'home', snapshot.space) : [];
  const current = widgets.find(widget => widget.id === selected);
  const editing = arranging && widgets.length > 1;
  const storage = snapshot && {account: snapshot.account, client: snapshot.api};

  useEffect(() => {
    if (snapshot) {
      setDelayed(false);
      return;
    }
    const id = setTimeout(() => setDelayed(true), 3000);
    return () => clearTimeout(id);
  }, [snapshot]);

  useLayoutEffect(() => {
    if (current) back.current?.focus();
    else if (opened.current) {
      opened.current.querySelector<HTMLButtonElement>('.widget-open')?.focus();
      opened.current = null;
    }
  }, [current?.id]);

  function goBack() {
    if (current) select(undefined);
    else if (editing) arrange(false);
    else close();
    setFailure('');
  }

  useEffect(() => {
    const key = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || event.repeat) return;
      event.preventDefault();
      goBack();
    };
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  });

  async function perform(job: () => unknown) {
    if (pending) return;
    setFailure('');
    setPending(true);
    try {
      await job();
    } catch (error) {
      setFailure(error instanceof Error ? error.message : t('Could not update widget.'));
    } finally {
      setPending(false);
    }
  }

  const open = (address: string) => perform(async () => {
    await host.open(address);
    close();
  });
  const settings = (suffix = '') => snapshot && open(auxAddress('/u/' + snapshot.account + '/settings/experiments/widgets' + suffix));
  function run(action: WidgetAction) {
    if (!current || !snapshot) return;
    const {api} = snapshot;
    const {target} = action;
    if (action.kind === 'refresh') return perform(() => api.refresh(current.id));
    if (!target) return;
    if (action.kind === 'routine') return perform(() => api.runRoutine(target));
    if (action.kind === 'chat') return open('newtab.html?' + new URLSearchParams({mode: 'ask', q: target}));
    const url = widgetUrl(target);
    if (url) return open(url);
  }

  const title = current?.title ?? t('Widgets');
  return <>
    <header>
      <button ref={back} className={iconButton} aria-label={t('Back')} title={t('Back')} onClick={goBack}><ArrowLeft size={16} /></button>
      <h1 title={title}>{title}</h1>
      {current ? <>
        {!isLiveClock(current) && <button className={iconButton} disabled={pending} aria-label={t('Refresh')} title={t('Refresh')}
          onClick={() => run({kind: 'refresh', label: t('Refresh')})}><RefreshCw size={15} /></button>}
        <button className={iconButton} aria-label={t('Edit')} title={t('Edit')}
          onClick={() => settings('?edit=' + encodeURIComponent(current.id))}><Pencil size={15} /></button>
      </> : snapshot && <>
        {widgets.length > 1 && <button className={iconButton} aria-label={editing ? t('Done') : t('Arrange')}
          title={editing ? t('Done') : t('Arrange')} aria-pressed={editing} onClick={() => arrange(!editing)}>
          {editing ? <Check size={16} /> : <ArrowUpDown size={16} />}
        </button>}
        {!!widgets.length && !editing && <button className={iconButton} aria-label={t('Add widget')} title={t('Add widget')}
          disabled={pending} onClick={() => settings('?create=1')}><Plus size={16} /></button>}
        <button className={iconButton} aria-label={t('Manage widgets')} title={t('Manage widgets')} onClick={() => settings()}><Settings size={16} /></button>
      </>}
    </header>
    {(failure || current?.error) && <p role="alert">{failure || current?.error}</p>}
    <main>
      {!snapshot && (delayed ? <>
        <p role="alert">{t('Could not load widgets.')}</p>
        <button className="kit-button kit-button--outline kit-button--sm" onClick={reload}>{t('Retry')}</button>
      </> : <div className="cards" role="status" aria-label={t('Loading widgets…')}>
        <CardPlaceholder />
        <CardPlaceholder />
        <CardPlaceholder />
      </div>)}
      {snapshot && !widgets.length && (snapshot.library.enabled ? <>
        {!!snapshot.library.widgets.length && <button className="widget-library-link" onClick={() => settings()}>
          <span>{t('My widgets')}</span><ChevronRight size={14} />
        </button>}
        <WidgetStarters open={settings} pending={pending} />
      </> : <div className="empty">
        <button className="kit-button kit-button--outline" disabled={pending} onClick={() => perform(() => snapshot.api.enable(true))}>
          {t('Show widgets')}
        </button>
      </div>)}
      <div className="cards">
        {snapshot && widgets.map((widget, index) => <section key={widget.id} hidden={!!current && current !== widget}>
          {editing && <div className="order">
            <span title={widget.title}>{widget.title}</span>
            {[-1, 1].map(step => {
              const to = widgets[index + step];
              const label = step < 0 ? t('Move {1} earlier', widget.title) : t('Move {1} later', widget.title);
              return <button key={step} className={iconButton} aria-label={label} title={label} aria-disabled={pending || !to}
                onClick={() => to && perform(() => snapshot.api.reorder('home', reordered(widgets, widget.id, to.id)))}>
                {step < 0 ? <ArrowUp size={16} /> : <ArrowDown size={16} />}
              </button>;
            })}
          </div>}
          <WidgetCard widget={widget} storage={storage} compact={editing} expanded={current === widget} onAction={run}
            onOpen={editing || current ? undefined : () => {
              opened.current = document.activeElement?.closest('section') ?? null;
              select(widget.id);
              setFailure('');
            }} />
        </section>)}
      </div>
      {!!current?.refreshedAt && !isLiveClock(current) && <small>{t('Updated {1}', new Date(current.refreshedAt).toLocaleString())}</small>}
      {current?.source.kind === 'weather' && <button className="source" onClick={() => open('https://open-meteo.com/')}>{t('Weather data by Open-Meteo')}</button>}
    </main>
  </>;
}
