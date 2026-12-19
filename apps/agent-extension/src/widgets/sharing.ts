import {parseWidgetSpec, type WidgetSpec} from '../../../shared/widgets.ts';

const FORMAT = 'aux.widget';
const ROUTE = '#/settings/experiments/widgets?';

/** Only portable definition fields. In particular, URLs (including signed paths), private queries, prompts,
 * sample values and action targets don't identify the same resources for the recipient. Code is part of
 * the template and shown to the sender before they copy the package. */
function portable(spec: WidgetSpec, includeContent: boolean): WidgetSpec {
  const {title, kind, size, intervalMinutes, source, schedule, appearance, accent, density, font, unit, html, compactHtml, blocks, position} = spec;
  return parseWidgetSpec({
    title,
    kind,
    size,
    intervalMinutes,
    schedule,
    appearance,
    position,
    accent,
    density,
    font,
    unit,
    html,
    compactHtml,
    blocks,
    source: {
      kind: source.kind, unit: source.unit, auth: source.auth, path: source.path, header: source.header,
      data: includeContent && source.kind === 'manual' ? source.data : undefined,
    },
    paused: true,
    pins: {home: false, mini: false},
    actions: spec.actions?.filter((action) => action.kind === 'refresh'),
  });
}

export function shareWidget(spec: WidgetSpec, includeContent = false): string {
  return JSON.stringify({format: FORMAT, version: 1, widget: portable(spec, includeContent)}, null, 2);
}

/** The definition stays in the fragment. No upload or share-server dependency. */
export function widgetLink(spec: WidgetSpec, origin = location.href, includeContent = false): string {
  const base = new URL('aux-settings.html', origin);
  base.hash = ROUTE + new URLSearchParams({import: shareWidget(spec, includeContent)}).toString();
  return base.href;
}

export function importWidget(text: string): WidgetSpec {
  let json = text.trim();
  if (!json.startsWith('{')) {
    const hash = new URL(json).hash;
    if (!hash.startsWith(ROUTE)) throw new Error('Use an Aux widget link or JSON file.');
    json = new URLSearchParams(hash.slice(ROUTE.length)).get('import') ?? '';
  }
  const parsed: unknown = JSON.parse(json);
  if (
    !parsed ||
    typeof parsed !== 'object' ||
    !('format' in parsed) ||
    parsed.format !== FORMAT ||
    !('version' in parsed) ||
    parsed.version !== 1 ||
    !('widget' in parsed)
  )
    throw new Error('Unsupported Aux widget format or version.');
  // Imports never inherit a connection, a schedule in motion, active actions or pins.
  return portable(parseWidgetSpec(parsed.widget), true);
}
