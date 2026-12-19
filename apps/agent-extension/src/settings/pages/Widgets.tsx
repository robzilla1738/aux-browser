import {ArrowDown, ArrowUp, CalendarDays, ChartNoAxesCombined, ChevronRight, Clock, CloudSun, CodeXml, Download, GitPullRequest, LayoutGrid, MessageSquare, Plus, Rss, SlidersHorizontal} from 'lucide-react';
import {useEffect, useRef, useState} from 'react';
import type {Widget, WidgetLibrary, WidgetSpec, WidgetSurface} from '../../../../shared/widgets.ts';
import {t} from '../../strings/t.ts';
import {widgetClient} from '../../widgets/client.ts';
import {widgetTemplates} from '../../widgets/templates.ts';
import {WidgetCard} from '../../widgets/WidgetCard.tsx';
import {useLoaded, type Env} from '../env.ts';
import {BackLink, EmptyState, Group, Page, PressableRow, Row, Section, Select, Switch} from '../kit/Kit.tsx';
import {PageFailed} from '../shell/Shell.tsx';
import {messageOf} from '../toasts.ts';
import {createWidgetChat, example, newWidget, sourceName, surfaces, WIDGETS, type Client} from './widgets/common.ts';
import {WidgetEditor} from './widgets/WidgetEditor.tsx';
import {ImportWidget} from './widgets/Sharing.tsx';
import {WidgetLoading} from './widgets/WidgetLoading.tsx';

export function Widgets({env}: {env: Env}) {
  const client = widgetClient(env.daemon);
  const read = useLoaded(() => client.list(), [env.daemon], error => env.toaster.show({kind: 'error', title: messageOf(error) || t('Could not load widgets.')}));
  const reload = useRef(read.reread);
  reload.current = read.reread;
  useEffect(() => {
    const refresh = () => reload.current();
    return env.subscribe?.(['widgets:changed'], refresh, undefined, refresh);
  }, [env.subscribe]);
  if (!read.value) return read.failure === undefined ? <WidgetLoading env={env} /> : <PageFailed failure={read.failure} onRetry={read.retry} />;

  const props = {env, client, reload: read.reread};
  const query = env.query;
  const edit = query.get('edit');
  const template = query.get('template');
  if (query.has('import')) return <ImportWidget env={env} key={query.get('import')}>{initial => <WidgetEditor {...props} initial={initial} importing />}</ImportWidget>;
  if (edit || template !== null || query.has('manual')) {
    const widget = read.value.widgets.find(item => item.id === edit);
    const initial = edit ? widget : template !== null ? widgetTemplates.get(template) : newWidget();
    if (!initial) return <EmptyState title={t('Widget not found')}><BackLink label={t('Widgets')} onPress={() => env.navigate(WIDGETS)} /></EmptyState>;
    return <WidgetEditor {...props} key={edit || template || 'new'} initial={initial} widget={widget} />;
  }
  return <Library {...props} library={read.value} />;
}

type Props = {env: Env; client: Client; library: WidgetLibrary; reload(): void};

function Library({env, client, library, reload}: Props) {
  const [busy, setBusy] = useState(false);
  const [prompt, setPrompt] = useState('');
  const [sortBy, setSortBy] = useState<WidgetSurface | 'all'>('all');
  const {widgets, enabled} = library;
  const create = env.query.has('create');
  const discover = create || env.query.has('discover');
  const change = async (write: () => Promise<unknown>) => {
    setBusy(true);
    try {
      await write();
      reload();
    } catch (error) {
      env.toaster.show({kind: 'error', title: messageOf(error) || t('Could not update widgets.')});
    } finally {
      setBusy(false);
    }
  };
  const ordered = sortBy === 'all' ? widgets : widgets.filter(w => w.pins[sortBy]).sort((a, b) => (a.order?.[sortBy] ?? Infinity) - (b.order?.[sortBy] ?? Infinity));
  function move(index: number, by: number) {
    if (sortBy === 'all') return;
    const ids = ordered.map(item => item.id);
    ids.splice(index + by, 0, ...ids.splice(index, 1));
    void change(() => client.reorder(sortBy, ids));
  }
  const start = () => env.navigate(WIDGETS, {create: '1'});
  const buttons = <div className="settings-buttons wgt-tools">
    <button type="button" className="kit-button kit-button--ghost kit-button--sm" onClick={() => env.navigate(WIDGETS, {import: ''})}><Download size={15} />{t('Import')}</button>
    {!create ? <button type="button" className="kit-button kit-button--default kit-button--sm" onClick={start}><Plus size={15} />{t('Create')}</button> : null}
  </div>;
  return <div className="wgt-settings">
    {(create || env.query.get('from') === 'experiments') && <BackLink label={create ? t('Widgets') : t('Experiments')} onPress={() => env.navigate(create ? WIDGETS : 'experiments')} />}
    <Page title={create ? t('Create a widget') : t('Widgets')} beside={buttons}>
      {create ? <Group>
        <Row title={t('Describe your widget')} isStacked>
          <textarea className="kit-input" rows={3} aria-label={t('Describe your widget')} placeholder={t('Show my open pull requests and highlight the ones waiting on me.')} value={prompt} onChange={event => setPrompt(event.target.value)} />
          <div className="wgt-between">
            <button type="button" className="kit-button kit-button--ghost" onClick={() => env.navigate(WIDGETS, {manual: '1'})}><SlidersHorizontal size={15} />{t('Build manually')}</button>
            <button type="button" className="kit-button kit-button--default" disabled={busy} onClick={() => void change(() => createWidgetChat(env, prompt))}><MessageSquare size={15} />{t('Create in chat')}</button>
          </div>
        </Row>
      </Group> : <div className="wgt-between">
        <div className="wgt-tabs" role="group" aria-label={t('Widgets')}>
          <button type="button" aria-pressed={!discover} onClick={() => env.navigate(WIDGETS)}>{t('My widgets')}</button>
          <button type="button" aria-pressed={discover} onClick={() => env.navigate(WIDGETS, {discover: '1'})}>{t('Discover')}</button>
        </div>
        {!discover && widgets.length > 0 ? <Select label={t('Arrange widgets')} value={sortBy}
          options={[{value: 'all', label: t('All widgets')}, {value: 'home', label: t('Arrange New Tab')}, {value: 'mini', label: t('Arrange Mini')}] as const}
          onChange={setSortBy} /> : null}
      </div>}
      {discover ? <Gallery env={env} showTitle={create} /> : <Section title={t('My widgets')} hidesHeading>
        {ordered.length ? <Group>{ordered.map((widget, index) => {
          const Icon = iconFor(widget);
          const description = [sourceName(widget), [widget.pins.home && surfaces.home, widget.pins.mini && surfaces.mini].filter(Boolean).join(' + ') || t('Unpinned'), widget.paused && t('Paused'), widget.error && t('Update failed')].filter(Boolean).join(' · ');
          if (sortBy !== 'all') return <Row key={widget.id} title={widget.title} description={description}>
            {[-1, 1].map(by => <button type="button" key={by} className="kit-button kit-button--ghost kit-button--icon-sm" aria-label={by < 0 ? t('Move {1} up', widget.title) : t('Move {1} down', widget.title)}
              disabled={busy || !ordered[index + by]} onClick={() => move(index, by)}>{by < 0 ? <ArrowUp size={16} /> : <ArrowDown size={16} />}</button>)}
          </Row>;
          return <PressableRow key={widget.id} title={widget.title} description={description}
            leading={<span className="wgt-icon" style={{color: widget.accent}}><Icon size={19} strokeWidth={1.75} /></span>} trailing={<ChevronRight size={16} />}
            onPress={() => env.navigate(WIDGETS, {edit: widget.id})} />;
        })}</Group> : <EmptyState icon={<LayoutGrid size={24} />} title={sortBy === 'all' ? t('No widgets yet') : t('Nothing pinned to {1}', surfaces[sortBy])}
          description={sortBy === 'all' ? t('Start with a template or describe what you want in chat.') : t('Choose All widgets to edit where a widget appears.')}>
          {sortBy === 'all' ? <button type="button" className="kit-button kit-button--outline" onClick={() => env.navigate(WIDGETS, {discover: '1'})}>{t('Browse templates')}</button> : null}
        </EmptyState>}
        <Group><Row title={t('Show widgets')} description={t('Show pinned widgets on New Tab and in Mini.')}>
          <Switch label={t('Show widgets')} isOn={enabled} isDisabled={busy} onChange={next => void change(() => client.enable(next))} />
        </Row></Group>
      </Section>}
    </Page>
  </div>;
}

function iconFor(widget: Widget) {
  const icons = {weather: CloudSun, github: GitPullRequest, feed: Rss, clock: Clock, agent: CalendarDays, manual: LayoutGrid, json: ChartNoAxesCombined};
  return widget.kind === 'custom' ? CodeXml : widget.kind === 'trend' ? ChartNoAxesCombined : icons[widget.source.kind];
}

function previewLabel(template: WidgetSpec) {
  const {source} = template;
  if (source.kind === 'clock') return template.appearance?.clock === 'calendar' ? t('Calendar') : t('Local time');
  if (source.kind === 'manual') return template.kind === 'custom' ? template.title : t('Manual data');
  if (source.kind === 'json' && !source.url) return t('Connect an API');
  return t('Example data');
}

function Gallery({env, showTitle}: {env: Env; showTitle: boolean}) {
  return <Section title={t('Discover')} hidesHeading={!showTitle}>
    <div className="wgt-gallery">
      {[...widgetTemplates].map(([key, template]) => <div key={key} className="wgt-example">
        <div inert><WidgetCard widget={example(template)} /></div>
        <button type="button" aria-label={t('Use {1}', template.title)} aria-describedby={`widget-source-${key}`}
          onClick={() => env.navigate(WIDGETS, {template: key})}>
          <span id={`widget-source-${key}`}>{previewLabel(template)}</span>
          <span>{t('Use template')}<ChevronRight size={14} /></span>
        </button>
      </div>)}
    </div>
  </Section>;
}
