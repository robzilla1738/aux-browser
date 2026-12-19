// Settings preview only. No requests to external services, no credentials retained.
import {widgetSpec, type Widget, type WidgetLibrary, type WidgetSpec, type WidgetSurface} from '../../../../shared/widgets.ts';

const base = {size: 'medium', intervalMinutes: 5, pins: {home: true, mini: true}} as const;
const samples: Widget[] = [
  {...base, id: 'weather', revision: 1, updatedAt: Date.now(), title: 'Weather', kind: 'weather', source: {kind: 'weather', city: 'Baton Rouge', unit: 'f'}, data: {value: '68°', label: 'Baton Rouge', code: 2, detail: '74° / 56°'}, accent: '#5395d4', intervalMinutes: 30},
  {...base, id: 'next', revision: 1, updatedAt: Date.now(), title: 'Up next', kind: 'list', source: {kind: 'agent'}, data: [{label: 'Design review', value: '2:30 PM'}, {label: 'Coffee with Sam', value: '4 PM'}], pins: {home: true, mini: false}, accent: '#9772d2'},
  {...base, id: 'traffic', revision: 2, updatedAt: Date.now(), title: 'Site traffic', kind: 'trend', source: {kind: 'json', url: 'https://withaux.com/api/visitors', auth: 'bearer'}, hasSecret: true, model: 'claude-code/claude-sonnet-5', instruction: 'Summarize the biggest change in one line.', data: {value: '12,408', detail: 'Visitors today', delta: '+18%', series: [18,22,19,28,24,26,21,32,30,37,35,44,42,53,50,54]}, accent: '#39a77a'},
];

export function widgetStandIn(empty = false, examples = samples) {
  const states = new Map<string, unknown>();
  const library: WidgetLibrary = {enabled: true, widgets: empty ? [] : examples.map(widget => ({...widget, refreshedAt: Date.now(), runs: [{at: Date.now(), changed: true}]}))};
  const versions = new Map<string, WidgetSpec>([['traffic:1', {...widgetSpec(samples[2]!), title: 'Visits'}]]);
  if (library.widgets[2]) library.widgets[2].versions = [{revision: 1, at: Date.now() - 3600000}];
  return (path: string, input: Record<string, unknown>) => {
    const found = library.widgets.find(item => item.id === input.id);
    const at = Date.now();
    switch (path) {
      case 'widgets.list':
        return {...library, ...input.removing === 'next' && {removingRoutines: ['Update Up next']}};
      case 'widgets.state':
        return {version: found?.stateVersion ?? 0, values: states.get(String(input.id)) ?? {}};
      case 'widgets.updateState': {
        if (!found) throw new Error('Widget not found.');
        const stateVersion = (found.stateVersion ?? 0) + 1;
        states.set(found.id, input.values);
        library.widgets = library.widgets.map(item => item === found ? {...item, stateVersion} : item);
        return {version: stateVersion, values: input.values};
      }
      case 'widgets.enable':
        library.enabled = !!input.enabled;
        return {...library};
      case 'widgets.pin': {
        if (!found) throw new Error('Widget not found.');
        const updated = {...found, pins: {...found.pins, [input.surface as WidgetSurface]: !!input.pinned}, revision: found.revision + 1};
        library.widgets = library.widgets.map(item => item === found ? updated : item);
        return updated;
      }
      case 'widgets.reorder': {
        const surface = input.surface as WidgetSurface;
        const ids = input.ids as string[];
        library.widgets = library.widgets.map(item => {
          const rank = ids.indexOf(item.id);
          if (rank < 0 || item.order?.[surface] === rank) return item;
          return {...item, revision: item.revision + 1, order: {...item.order, [surface]: rank}};
        });
        return {...library};
      }
      case 'widgets.save':
      case 'widgets.restore': {
        const spec = path === 'widgets.restore' ? versions.get(`${input.id}:${input.revision}`) : input.spec as WidgetSpec;
        if (!spec) throw new Error('Version not found.');
        if (found) versions.set(`${found.id}:${found.revision}`, widgetSpec(found));
        const saved: Widget = {
          ...spec, id: found?.id ?? crypto.randomUUID(), revision: (found?.revision ?? 0) + 1, updatedAt: at,
          hasSecret: input.secret === undefined ? found?.hasSecret : !!input.secret,
          data: spec.source.kind === 'manual' ? spec.source.data : found?.data, runs: found?.runs,
          versions: found ? [{revision: found.revision, at: found.updatedAt}, ...found.versions ?? []] : [],
        };
        library.widgets = found ? library.widgets.map(item => item === found ? saved : item) : [...library.widgets, saved];
        return saved;
      }
      case 'widgets.refresh': {
        if (!found) throw new Error('Widget not found.');
        const updated = {...found, refreshedAt: at, runs: [{at, changed: false}, ...found.runs ?? []]};
        library.widgets = library.widgets.map(item => item === found ? updated : item);
        return updated;
      }
      case 'widgets.remove':
        library.widgets = library.widgets.filter(item => item !== found);
        return;
      default:
        throw new Error(path);
    }
  };
}
