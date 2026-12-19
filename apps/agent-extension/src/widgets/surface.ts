import type {Daemon} from '../platform/daemon.ts';
import type {Widget, WidgetLibrary, WidgetSurface} from '../../../shared/widgets.ts';

export type WidgetHost = {
  loadDaemon: () => Promise<Daemon>;
  open: (address: string) => void;
  space?: () => Promise<string | undefined>;
  onSpace?: (listener: () => void) => () => void;
};

export function visibleWidgets(library: WidgetLibrary, surface: WidgetSurface, spaceId?: string): Widget[] {
  if (!library.enabled) return [];
  return library.widgets
    .filter((widget) => widget.pins[surface] && (!widget.spaceId || widget.spaceId === spaceId))
    .sort((a, b) => (a.order?.[surface] ?? Infinity) - (b.order?.[surface] ?? Infinity));
}

export function movedWidgets(widgets: Widget[], from: string, to: string) {
  const index = widgets.findIndex(w => w.id === from);
  const target = widgets.findIndex(w => w.id === to);
  if (index === -1 || target === -1 || index === target) return widgets;
  const next = widgets.slice();
  next.splice(index, 1);
  next.splice(target, 0, widgets[index]!);
  return next;
}

export function reordered(widgets: Widget[], from: string, to: string) {
  return movedWidgets(widgets, from, to).map(w => w.id);
}

/** The renderer reads the device clock. Only a scheduled or model-backed
 * clock has a separate snapshot for the daemon to refresh. */
export function isLiveClock(widget: Widget) {
  return widget.kind === 'clock' && widget.source.kind === 'clock' && !widget.model && !widget.schedule && widget.intervalMinutes === 0;
}
