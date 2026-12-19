import type {WidgetLibrary} from '../../../shared/widgets.ts';

/** Used only in the standalone browser previews. No service requests. */
export function widgetFixture(): WidgetLibrary {
  const base = {
    pins: {home: true, mini: true},
    size: 'medium',
    intervalMinutes: 15,
    revision: 1,
    updatedAt: Date.now(),
    refreshedAt: Date.now(),
  } as const;
  return {
    enabled: true,
    widgets: [
      {
        ...base,
        id: 'weather',
        title: 'Weather',
        kind: 'weather',
        source: {kind: 'weather', city: 'Baton Rouge', unit: 'f'},
        data: {value: '68°', label: 'Baton Rouge', detail: '74° / 56°', code: 2},
      },
      {
        ...base,
        id: 'agenda',
        title: 'Up next',
        kind: 'list',
        source: {kind: 'agent'},
        data: {
          detail: 'In 18 min',
          items: [
            {label: 'Design review', value: '2 PM'},
            {label: 'Team sync', value: '4 PM'},
          ],
        },
      },
      {
        ...base,
        id: 'traffic',
        title: 'Visitors',
        kind: 'trend',
        source: {kind: 'json'},
        data: {
          value: 8421,
          detail: 'Last 24h',
          delta: '+12%',
          series: [5, 7, 6, 12, 10, 14, 12, 16, 18, 13, 15, 10, 11, 16, 20, 18, 17, 21, 20, 25, 24, 28, 30, 33, 29, 32, 34, 34, 37, 40],
        },
      },
    ],
  };
}
