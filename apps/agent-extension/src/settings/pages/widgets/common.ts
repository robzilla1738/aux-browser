import {settingsChatContext} from '../../chat-context.ts';
import {t} from '../../../strings/t.ts';
import type {widgetClient} from '../../../widgets/client.ts';
import type {WidgetSource, WidgetSpec, WidgetSurface} from '../../../../../shared/widgets.ts';
import type {Env} from '../../env.ts';

export const WIDGETS = 'experiments/widgets';
export type Client = ReturnType<typeof widgetClient>;
export type Edit = {spec: WidgetSpec; update(change: Partial<WidgetSpec>): void};
export const surfaces: Record<WidgetSurface, string> = {home: t('New Tab'), mini: t('Mini')};
export const sources: Record<WidgetSource['kind'], string> = {
  manual: t('Manual data'), json: t('JSON API'), weather: t('Weather'), feed: t('RSS or Atom'),
  github: t('GitHub'), clock: t('Clock'), agent: t('Aux or routine'),
};
export const newWidget = (): WidgetSpec => ({
  title: '', kind: 'metric', size: 'medium', source: {kind: 'manual', data: 42},
  intervalMinutes: 0, pins: {home: true, mini: false},
});

export function isCalendar(spec: WidgetSpec) {
  return spec.kind === 'clock' && spec.appearance?.clock === 'calendar';
}

export function sourceName(spec: WidgetSpec) {
  const {source} = spec;
  if (source.kind === 'weather' && source.city) return source.city;
  if (source.kind === 'clock' && source.timezone) return source.timezone;
  if ((source.kind === 'feed' || source.kind === 'json') && source.url) {
    try { return new URL(source.url).hostname; } catch { /* still typing */ }
  }
  return source.kind === 'clock' && isCalendar(spec) ? t('Calendar') : sources[source.kind];
}

export async function createWidgetChat(env: Env, description: string) {
  const context = await settingsChatContext(env);
  const content = description.trim()
    ? t('Build a widget using the widget tool and show it here for me to customize. Here’s what I want: {1}', description.trim())
    : t('Help me design a widget. Start by asking what I’d like to see. Then build it using the widget tool and show it here for me to customize.');
  env.open(await context.create(t('Create a widget'), content));
}

// Only for the gallery and the labeled previews of unconnected templates, never submitted.
export function example(spec: WidgetSpec): WidgetSpec {
  if (spec.source.kind === 'manual' || spec.kind === 'clock') return spec;
  const samples: Partial<Record<WidgetSpec['kind'], unknown>> = {
    metric: spec.source.path === 'stargazers_count' ? 117408 : {value: 1842, delta: '+8.2%'},
    trend: {value: 12408, delta: '+18%', series: [12, 16, 15, 20, 19, 23, 20, 31, 29, 36, 30, 42, 44, 41, 52]},
    weather: {
      code: 2, label: spec.source.city || t('Baton Rouge'),
      ...(spec.source.unit === 'f' ? {value: '68°', detail: '74° / 56°'} : {value: '20°', detail: '23° / 13°'}),
    },
    text: t('Your first meeting is at 9. Review the launch notes before the design sync.'),
    list: spec.source.kind === 'github' ? [{label: t('Fix timeline'), value: '#42'}, {label: t('Refresh icons'), value: '#38'}]
      : spec.source.kind === 'feed' ? [{label: t('This week in design')}, {label: t('Notes from the studio')}]
      : [{label: t('Design review'), value: '2:30'}, {label: t('Coffee with Sam'), value: '4:00'}],
  };
  return {...spec, source: {...spec.source, data: samples[spec.kind]}};
}
