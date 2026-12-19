import {parseWidgetSpec, widgetUrl, type WidgetSpec, type Widget} from '../../../shared/widgets.ts';
import {badRequest} from '../errors.ts';
import {getNextRunAt, normalizeRRule} from '../services/schedule.ts';

export function validatedSpec(value: unknown, now: number, timezone: string): WidgetSpec {
  try {
    const spec = parseWidgetSpec(value);
    const {kind, url} = spec.source;
    if ((kind === 'json' || kind === 'feed') && url && !widgetUrl(url)) {
      throw new Error('Use an HTTP or HTTPS address and put credentials in the connection field.');
    }
    // Anchor a floating rule only once, so finite counts and multi-day intervals survive
    // restart, manual refreshes and cosmetic edits without restarting the recurrence.
    if (spec.schedule) spec.schedule = normalizeRRule(spec.schedule, now, timezone);
    nextTime(spec, now, timezone);
    return spec;
  } catch (error) {
    throw badRequest(error instanceof Error ? error.message : 'Check the widget settings.');
  }
}

function nextTime(spec: WidgetSpec, now: number, timezone: string): number | undefined {
  if (!spec.schedule && !spec.intervalMinutes) return;
  const at = spec.schedule ? getNextRunAt(spec.schedule, now, {timezone})?.getTime() : now + Math.ceil(spec.intervalMinutes * 60_000);
  if (at !== undefined && (!Number.isFinite(new Date(at).getTime()) || at <= now)) throw new Error('Enter a refresh interval within the supported date range.');
  return at;
}

export function schedule(widget: Widget, now: number, timezone: string) {
  const at = widget.paused ? undefined : nextTime(widget, now, timezone);
  if (at === undefined) delete widget.nextAt;
  else widget.nextAt = at;
}
