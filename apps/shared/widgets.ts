// A single widget owns its data. Surfaces hold independent pins, never copies of the data.
export type WidgetSurface = 'home' | 'mini';
export type WidgetDock = 'below' | 'top' | 'bottom' | 'left' | 'right' | 'free';
// x and y are fractions of the travel available after subtracting the card and page margins.
export type WidgetPosition = {dock: WidgetDock; x?: number; y?: number; width?: number; height?: number};
export type WidgetSize = 'small' | 'medium' | 'wide' | 'large';
export type WidgetKind = 'metric' | 'trend' | 'list' | 'weather' | 'clock' | 'text' | 'custom' | 'blocks';
export type WidgetBlock = {
  kind: 'value' | 'text' | 'trend' | 'list' | 'image' | 'progress' | 'table';
  path: string;
  label?: string;
  unit?: string;
};
export type WidgetSource = {
  kind: 'manual' | 'json' | 'weather' | 'feed' | 'github' | 'clock' | 'agent';
  url?: string;
  path?: string;
  city?: string;
  timezone?: string;
  unit?: 'c' | 'f';
  auth?: 'bearer' | 'header';
  header?: string;
  data?: unknown;
};
/** Suggested refresh for a new data source that can update without a model.
 * Clocks run locally. A connected service needs a publishing routine. */
export function widgetInterval(kind: WidgetSource['kind']): number {
  switch (kind) {
    case 'json': return 5;
    case 'feed':
    case 'github': return 15;
    case 'weather': return 30;
    default: return 0;
  }
}

export type WidgetAction = {label: string; kind: 'url' | 'chat' | 'refresh' | 'routine'; target?: string};
// These values also define the chat tool's schema. Omitted fields inherit the
// selected preset, so older widgets do not need a persisted set of defaults.
export const WIDGET_APPEARANCE_CHOICES = {
  preset: ['auto', 'plain', 'orchid', 'lime', 'glacier', 'ember', 'ink', 'pearl'],
  fill: ['default', 'solid', 'gradient', 'glow', 'transparent'],
  align: ['start', 'center', 'end'],
  shadow: ['none', 'soft', 'lifted', 'glow'],
  clock: ['digital', 'analog', 'calendar'],
  hourCycle: ['local', 'h12', 'h23'],
  seconds: ['auto', 'on', 'off'],
  date: ['show', 'hide'],
  chart: ['line', 'bars'],
} as const;
export const WIDGET_APPEARANCE_RANGES = {
  angle: [0, 360],
  opacity: [0, 100], // Background only, as a percentage.
  borderWidth: [0, 6],
  radius: [0, 64],
  padding: [0, 40],
  textScale: [60, 200],
  weight: [100, 900],
} as const;
export const WIDGET_APPEARANCE_COLORS = ['background', 'secondary', 'foreground', 'borderColor'] as const;
type AppearanceChoices = typeof WIDGET_APPEARANCE_CHOICES;
type AppearanceNumber = keyof typeof WIDGET_APPEARANCE_RANGES;
export type WidgetAppearance = {
  -readonly [K in keyof AppearanceChoices]?: AppearanceChoices[K][number];
} & Partial<Record<AppearanceNumber, number>> &
  Partial<Record<(typeof WIDGET_APPEARANCE_COLORS)[number], string>> & {hideTitle?: boolean};

export type WidgetSpec = {
  title: string;
  kind: WidgetKind;
  source: WidgetSource;
  size: WidgetSize;
  pins: Record<WidgetSurface, boolean>;
  spaceId?: string;
  position?: WidgetPosition;
  order?: Partial<Record<WidgetSurface, number>>;
  intervalMinutes: number; // 0 means manual
  schedule?: string; // RRULE, takes precedence over interval
  paused?: boolean;
  model?: string;
  instruction?: string;
  appearance?: WidgetAppearance;
  accent?: string;
  density?: 'comfortable' | 'compact';
  font?: 'system' | 'mono' | 'serif';
  unit?: string;
  html?: string;
  compactHtml?: string;
  blocks?: WidgetBlock[];
  actions?: WidgetAction[];
  notify?: boolean;
};
export type WidgetRun = {at: number; error?: string; changed?: boolean; tokens?: number};
/** Storage keys, including __proto__, are data. A JSON dictionary has only own
 * string keys, and values are serialized exactly as Storage.setItem does. */
export function widgetValues(input: unknown): input is WidgetState['values'] {
  return !!input && typeof input === 'object' && Object.getPrototypeOf(input) === Object.prototype &&
    Object.values(input).every(value => typeof value === 'string');
}

/** Per-widget string storage. Values never ride along with a library, export or agent tool response. */
export type WidgetState = {version: number; values: Record<string, string>};
export type Widget = WidgetSpec & {
  stateVersion?: number;
  id: string;
  revision: number;
  updatedAt: number;
  data?: unknown;
  summary?: string;
  modelData?: unknown; // Keep a structured model result separate from the input used for change detection.
  hasSecret?: boolean;
  refreshedAt?: number;
  nextAt?: number;
  error?: string;
  runs?: WidgetRun[];
  versions?: {revision: number; at: number}[];
};
export type WidgetLibrary = {enabled: boolean; widgets: Widget[]};

// Some providers deliver an array or object as a JSON string or a fenced JSON
// reply. Decode only a complete value, never an excerpt of prose or partial JSON.
function structuredValue(text: string): unknown {
  const body = text.trim();
  const fenced = /^```(?:json)?[ \t]*\r?\n([\s\S]*)\r?\n```$/i.exec(body);
  const value = fenced?.[1]?.trim() ?? body;
  if (!value.startsWith('[') && !value.startsWith('{') && !value.startsWith('"')) return;
  try {
    const decoded: unknown = JSON.parse(value);
    const result: unknown = typeof decoded === 'string' ? JSON.parse(decoded) : decoded;
    if (result && typeof result === 'object') return result;
  } catch {
    // Literal text stays intact.
  }
}

/** Decode stringified input only where the selected layout expects that shape.
 * Text and custom HTML can intentionally consume literal JSON as a string. */
export function widgetData(kind: WidgetKind, input: unknown): unknown {
  if (typeof input !== 'string' || kind === 'custom' || kind === 'text' || kind === 'clock') return input;
  const value = structuredValue(input);
  if (!value) return input;
  if (kind === 'list' && !Array.isArray(value) && !Array.isArray(widgetField(value, 'items'))) return input;
  return value;
}

export function widgetModelResult(kind: WidgetKind, summary: string): Pick<Widget, 'summary' | 'modelData'> {
  const modelData = kind === 'text' ? undefined : structuredValue(summary);
  return modelData === undefined ? {summary} : {modelData};
}

/** Shared by saved cards, previews and older cached responses. A model can
 * supply missing data, but must not displace the custom card's own payload. */
export function widgetContent(widget: WidgetSpec & Pick<Widget, 'data' | 'summary' | 'modelData'>) {
  const input = widgetData(widget.kind, widget.data ?? widget.source.data);
  const {summary, modelData} = widget.summary ? widgetModelResult(widget.kind, widget.summary) : widget;
  return {data: input ?? modelData, summary};
}

/** Select own JSON fields only. Accept dotted paths and JSON Pointer for keys that contain a dot. */
export function widgetField(input: unknown, path = ''): unknown {
  if (!path) return input;
  const keys = path.startsWith('/')
    ? path
        .slice(1)
        .split('/')
        .map((key) => key.replaceAll('~1', '/').replaceAll('~0', '~'))
    : path.split('.');
  return keys.reduce<unknown>(
    (data, key) => (data !== null && typeof data === 'object' && Object.hasOwn(data, key) ? (data as Record<string, unknown>)[key] : undefined),
    input,
  );
}

export function widgetUrl(value: unknown): string | undefined {
  if (typeof value !== 'string') return;
  try {
    const url = new URL(value);
    if (['http:', 'https:'].includes(url.protocol) && !url.username && !url.password) return url.href;
  } catch {
    /* Unfinished addresses are ordinary in the editor. */
  }
}

type Fields = Record<string, unknown>;
function fields(value: unknown): Fields {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Expected a widget object.');
  return value as Fields;
}
function oneOf<const T extends string>(value: unknown, options: readonly T[]): T {
  if (typeof value === 'string' && options.includes(value as T)) return value as T;
  throw new Error('Choose one of ' + options.join(', ') + '.');
}
function text(value: unknown, label: string, allowEmpty = false): string {
  if (typeof value !== 'string' || (!allowEmpty && !value.trim())) throw new Error('Enter ' + label + '.');
  return value;
}
function flag(value: unknown): boolean {
  if (typeof value !== 'boolean') throw new Error('Expected an on or off setting.');
  return value;
}
function optionalText<K extends string>(row: Fields, ...keys: K[]): Partial<Record<K, string>> {
  const result: Partial<Record<K, string>> = {};
  for (const key of keys) {
    if (row[key] !== undefined && row[key] !== '') result[key] = text(row[key], key, true);
  }
  return result;
}
function rows<T>(value: unknown, parse: (row: Fields) => T) {
  if (!Array.isArray(value)) throw new Error('Expected a list.');
  return value.map((row) => parse(fields(row)));
}
function sourceOf(input: unknown): WidgetSource {
  const row = fields(input);
  const kind = oneOf(row.kind, ['manual', 'json', 'weather', 'feed', 'github', 'clock', 'agent']);
  const source: WidgetSource = {kind, ...optionalText(row, 'url', 'path', 'city', 'timezone', 'header')};
  if (row.unit !== undefined) source.unit = oneOf(row.unit, ['c', 'f']);
  if (row.auth !== undefined) source.auth = oneOf(row.auth, ['header', 'bearer']);
  if (source.header && !/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(source.header)) throw new Error('Enter a valid HTTP header name.');
  if (source.timezone) new Intl.DateTimeFormat('en', {timeZone: source.timezone});
  if (kind === 'manual' && row.data !== undefined) source.data = row.data;
  return source;
}
function parseAction(row: Fields): WidgetAction {
  const kind = oneOf(row.kind, ['url', 'chat', 'refresh', 'routine']);
  const label = text(row.label, 'an action name');
  if (kind === 'refresh') return {kind, label};
  const target = text(row.target, 'an action target');
  if (kind === 'url' && !widgetUrl(target)) throw new Error('Use an HTTP or HTTPS action link.');
  return {kind, label, target};
}
function parseBlock(row: Fields): WidgetBlock {
  return {
    kind: oneOf(row.kind, ['value', 'text', 'trend', 'list', 'image', 'progress', 'table']),
    path: text(row.path, 'a data path', true),
    ...optionalText(row, 'label', 'unit'),
  };
}

function hexColor(value: unknown): string {
  if (typeof value !== 'string' || !/^#[0-9a-f]{6}$/i.test(value)) throw new Error('Use a six-digit hex color.');
  return value;
}

function parseAppearance(value: unknown): WidgetAppearance {
  const row = fields(value);
  const appearance: WidgetAppearance = {};
  const choices = WIDGET_APPEARANCE_CHOICES;
  if (row.preset !== undefined) appearance.preset = oneOf(row.preset, choices.preset);
  if (row.fill !== undefined) appearance.fill = oneOf(row.fill, choices.fill);
  if (row.align !== undefined) appearance.align = oneOf(row.align, choices.align);
  if (row.shadow !== undefined) appearance.shadow = oneOf(row.shadow, choices.shadow);
  if (row.clock !== undefined) appearance.clock = oneOf(row.clock, choices.clock);
  if (row.hourCycle !== undefined) appearance.hourCycle = oneOf(row.hourCycle, choices.hourCycle);
  if (row.seconds !== undefined) appearance.seconds = oneOf(row.seconds, choices.seconds);
  if (row.date !== undefined) appearance.date = oneOf(row.date, choices.date);
  if (row.chart !== undefined) appearance.chart = oneOf(row.chart, choices.chart);
  if (row.hideTitle !== undefined) appearance.hideTitle = flag(row.hideTitle);
  for (const key of WIDGET_APPEARANCE_COLORS) {
    if (row[key] !== undefined) appearance[key] = hexColor(row[key]);
  }
  for (const key of Object.keys(WIDGET_APPEARANCE_RANGES) as AppearanceNumber[]) {
    const n = row[key];
    if (n === undefined) continue;
    const [min, max] = WIDGET_APPEARANCE_RANGES[key];
    if (typeof n !== 'number' || !Number.isFinite(n) || n < min || n > max)
      throw new Error('Widget ' + key + ' must be between ' + min + ' and ' + max + '.');
    appearance[key] = n;
  }
  return appearance;
}

/** Reconstruct from known fields. Runtime state and credentials never ride along with an edit. */
export function parseWidgetSpec(value: unknown): WidgetSpec {
  const input = fields(value),
    pins = fields(input.pins);
  const interval = input.intervalMinutes;
  if (typeof interval !== 'number' || !Number.isFinite(interval) || interval < 0)
    throw new Error('Enter a refresh interval in minutes or zero for manual updates.');
  const spec: WidgetSpec = {
    title: text(input.title, 'a widget name').trim(),
    kind: oneOf(input.kind, ['metric', 'trend', 'list', 'weather', 'clock', 'text', 'custom', 'blocks']),
    source: sourceOf(input.source),
    pins: {home: flag(pins.home), mini: flag(pins.mini)},
    size: oneOf(input.size, ['small', 'medium', 'wide', 'large']),
    intervalMinutes: interval,
    ...optionalText(input, 'spaceId', 'schedule', 'model', 'instruction', 'accent', 'unit', 'html', 'compactHtml'),
  };
  if (spec.source.kind === 'manual' && spec.source.data !== undefined) {
    spec.source.data = widgetData(spec.kind, spec.source.data);
  }
  if (spec.accent) hexColor(spec.accent);
  if (input.appearance !== undefined) spec.appearance = parseAppearance(input.appearance);
  if (input.position !== undefined) {
    const position = fields(input.position);
    spec.position = {dock: oneOf(position.dock, ['below', 'top', 'bottom', 'left', 'right', 'free'])};
    for (const key of ['x', 'y', 'width', 'height'] as const) {
      const n = position[key];
      if (n === undefined) continue;
      const fraction = key === 'x' || key === 'y';
      if (typeof n !== 'number' || !Number.isFinite(n) || n < 0 || (fraction && n > 1)) throw new Error('Invalid widget placement.');
      spec.position[key] = n;
    }
  }
  if (input.order !== undefined) {
    const order = fields(input.order);
    spec.order = {};
    for (const key of ['home', 'mini'] as const) {
      const rank = order[key];
      if (rank === undefined) continue;
      if (typeof rank !== 'number' || !Number.isFinite(rank)) throw new Error('Invalid widget order.');
      spec.order[key] = rank;
    }
  }
  if (input.paused !== undefined) spec.paused = flag(input.paused);
  if (input.notify !== undefined) spec.notify = flag(input.notify);
  if (input.font !== undefined) spec.font = oneOf(input.font, ['system', 'mono', 'serif']);
  if (input.density !== undefined) spec.density = oneOf(input.density, ['compact', 'comfortable']);
  if (input.blocks !== undefined) spec.blocks = rows(input.blocks, parseBlock);
  if (input.actions !== undefined) spec.actions = rows(input.actions, parseAction);
  return spec;
}

export function widgetSpec(widget: WidgetSpec): WidgetSpec {
  return parseWidgetSpec(widget);
}
