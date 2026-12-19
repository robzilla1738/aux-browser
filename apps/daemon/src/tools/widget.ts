import {Type} from 'typebox';
import {widgetRoutinePrompt} from '../../../shared/widget-routine.ts';
import {
  parseWidgetSpec, widgetData, widgetField, widgetInterval, widgetSpec, WIDGET_APPEARANCE_CHOICES, WIDGET_APPEARANCE_COLORS, WIDGET_APPEARANCE_RANGES,
  type Widget, type WidgetLibrary, type WidgetSpec, type WidgetSurface,
} from '../../../shared/widgets.ts';
import {WIDGET_DESCRIPTION, WIDGET_SPEC_HELP} from '../prompts/aux-tools.ts';
import {text, type Tool} from './common.ts';

type Publisher = {id: string; status: string; rrule: string};

export interface WidgetControl {
  updaters?(accountId: number, id: string): Promise<Publisher[]>;
  list(accountId: number): Promise<WidgetLibrary>;
  save(accountId: number, input: {spec: WidgetSpec; id?: string; revision?: number; initialData?: unknown}): Promise<Widget>;
  refresh(accountId: number, id: string): Promise<Widget>;
  publish(accountId: number, id: string, data: unknown): Promise<Widget>;
}

const actions = ['describe', 'list', 'inspect', 'create', 'update', 'refresh', 'pin', 'publish', 'prepareRoutine'] as const;
type Input = {
  action: typeof actions[number];
  id?: string;
  revision?: number;
  spec?: Record<string, unknown>;
  surface?: WidgetSurface;
  pinned?: boolean;
  data?: unknown;
  intent?: 'track' | 'snapshot';
  task?: string;
  rrule?: string;
};

const appearanceSchema = Type.Object({
  ...Object.fromEntries(Object.entries(WIDGET_APPEARANCE_CHOICES).map(([key, options]) =>
    [key, Type.Optional(Type.String({enum: [...options]}))])),
  ...Object.fromEntries(Object.entries(WIDGET_APPEARANCE_RANGES).map(([key, [minimum, maximum]]) =>
    [key, Type.Optional(Type.Number({minimum, maximum}))])),
  ...Object.fromEntries(WIDGET_APPEARANCE_COLORS.map(key => [key, Type.Optional(Type.String({pattern: '^#[0-9a-fA-F]{6}$'}))])),
  hideTitle: Type.Optional(Type.Boolean()),
}, {description: 'Override individual styles. Opacity affects the background only. Send {} to clear all appearance overrides.'});

function identity({id, title, kind, pins, position, revision, paused, error, spaceId}: Widget) {
  return {id, title, kind, pins, position, revision, paused, error, spaceId};
}

function edit(spec: Input['spec'], intent?: Input['intent'], existing?: Widget, seenPins?: Widget['pins']) {
  if (!spec || Array.isArray(spec) || typeof spec !== 'object') throw new Error('Provide a widget spec.');
  const defaults: Partial<WidgetSpec> = existing ? widgetSpec(existing) : {pins: {home: false, mini: false}, size: 'medium', intervalMinutes: 0};
  const pins = spec.pins;
  if (pins !== undefined && (!pins || typeof pins !== 'object' || Array.isArray(pins))) throw new Error('Use home or mini in pins.');
  const edited = parseWidgetSpec({...defaults, ...spec, pins: {...defaults.pins, ...pins}});
  // A supplied sample can be the first frame, but cannot fetch updates.
  if (intent === 'track' && edited.source.kind === 'manual') edited.source = {kind: 'agent'};
  // An explicit interval (including zero), pause or RRULE belongs to the
  // owner. Styling an old widget must never silently start a timer.
  if (spec.intervalMinutes === undefined && spec.schedule === undefined) {
    if (intent === 'snapshot') {
      edited.intervalMinutes = 0;
      delete edited.schedule;
    } else if (!edited.schedule && !edited.intervalMinutes &&
      (intent === 'track' || (!existing && !edited.model && !edited.instruction))) {
      edited.intervalMinutes = widgetInterval(edited.source.kind);
    }
  }
  // A model may echo the entire spec it saw before the owner pinned the card.
  // Merge only the flags it actually changed. Explicit pin actions always win.
  if (existing && seenPins && pins) {
    for (const surface of ['home', 'mini'] as const) {
      if (edited.pins[surface] === seenPins[surface]) edited.pins[surface] = existing.pins[surface];
    }
  }
  // Omit to keep the style, patch individual overrides, or send {} to reset.
  if (defaults.appearance && spec.appearance && Object.keys(spec.appearance).length) {
    edited.appearance = {...defaults.appearance, ...edited.appearance};
  }
  return edited;
}

// Schedules for connected tools go through the existing routine_update tool
// so it can apply its own account, access and approval checks.
async function tracking(store: WidgetControl, accountId: number, widget: Widget, input: Input) {
  const {source, intervalMinutes, schedule, paused} = widget;
  if (source.kind === 'agent') {
    let publishers: Publisher[];
    try {
      publishers = await store.updaters?.(accountId, widget.id) ?? [];
    } catch {
      // A failed secondary read must not turn a successful save into a
      // failed tool call that a provider may replay, creating another card.
      return {nextStep: 'Could not verify existing publishers. Inspect this widget again before scheduling a routine.'};
    }
    const scheduled = publishers.some(item => item.status === 'active');
    const task = input.task?.trim(), rrule = input.rrule?.trim();
    if (!publishers.length && !task && input.intent !== 'track' && widget.data == null && (widget.model || widget.instruction)) {
      return {modelOnly: true, scheduled: !paused && !!(intervalMinutes || schedule), intervalMinutes, schedule};
    }
    if (task && rrule && publishers.length <= 1) {
      const existing = publishers[0];
      return {scheduled, publishers, routine_update: {
        ...existing ? {mode: 'update', id: existing.id} : {mode: 'create', name: widget.title},
        rrule, prompt: widgetRoutinePrompt(widget.id, task),
      }};
    }
    return {scheduled, publishers, ...!scheduled && input.intent !== 'snapshot' && {
      nextStep: publishers.length ? 'Check the existing publisher and its status before scheduling another.' :
        'Fresh connected data needs a routine. Use prepareRoutine with the source, task and cadence, then call routine_update.',
    }};
  }
  if (source.kind === 'clock' && widget.kind === 'clock') return {localClock: true};
  if (!widgetInterval(source.kind)) return {manual: true};
  return {scheduled: !paused && !!(intervalMinutes || schedule), intervalMinutes, schedule};
}

export function widgetTool(accountId: number, control: () => Promise<WidgetControl>): Tool<Input> {
  const seenPins = new Map<string, Widget['pins']>();
  function remember(widget: Widget) {
    seenPins.set(widget.id, {...widget.pins});
    return identity(widget);
  }
  return {
    name: 'widget', label: 'Widget', executionMode: 'sequential', description: WIDGET_DESCRIPTION,
    parameters: Type.Object({
      action: Type.Union(actions.map(action => Type.Literal(action))),
      id: Type.Optional(Type.String({minLength: 1})),
      revision: Type.Optional(Type.Integer({description: 'Expected current revision for update or pin.'})),
      spec: Type.Optional(Type.Object({
        appearance: Type.Optional(appearanceSchema),
        pins: Type.Optional(Type.Object({
          home: Type.Optional(Type.Boolean()), mini: Type.Optional(Type.Boolean()),
        }, {description: 'Only include surfaces the user asked to change.'})),
        position: Type.Optional(Type.Object({
          dock: Type.Union(['below', 'left', 'right', 'bottom', 'top', 'free'].map(value => Type.Literal(value))),
          x: Type.Optional(Type.Number({minimum: 0, maximum: 1})),
          y: Type.Optional(Type.Number({minimum: 0, maximum: 1})),
          width: Type.Optional(Type.Number({minimum: 0})),
          height: Type.Optional(Type.Number({minimum: 0})),
        })),
      }, {additionalProperties: true})),
      intent: Type.Optional(Type.Union([Type.Literal('track'), Type.Literal('snapshot')], {
        description: 'Use track for changing or recurring data and snapshot for one-off content. Omit on style edits.',
      })),
      task: Type.Optional(Type.String({description: 'For a connected tracker or prepareRoutine, what to check each run and where.'})),
      rrule: Type.Optional(Type.String({description: 'For a connected tracker or prepareRoutine, the requested iCalendar recurrence rule.'})),
      surface: Type.Optional(Type.Union([Type.Literal('home'), Type.Literal('mini')], {description: 'Required for pin.'})),
      pinned: Type.Optional(Type.Boolean({description: 'Set false to unpin. Defaults to true.'})),
      data: Type.Optional(Type.Unknown({description: 'The actual JSON value for publish or the first frame of a new agent widget. Send objects and arrays directly, without stringifying them.'})),
    }),
    async execute(_call, input, signal) {
      if (input.action === 'describe') return text(WIDGET_SPEC_HELP);
      const store = await control();
      signal?.throwIfAborted();
      const {action, id} = input;
      if (action === 'list') {
        const {enabled, widgets} = await store.list(accountId);
        return text(JSON.stringify({enabled, widgets: widgets.map(remember)}));
      }
      let widget: Widget;
      if (action === 'create') {
        const spec = edit(input.spec, input.intent);
        const data = input.data !== undefined ? input.data : input.spec?.data ?? widgetField(input.spec, 'source.data');
        if (spec.source.kind === 'manual' && spec.source.data === undefined && data !== undefined) {
          spec.source.data = widgetData(spec.kind, data);
        }
        const initialData = spec.source.kind === 'agent' ? widgetData(spec.kind, data) : undefined;
        widget = await store.save(accountId, {spec, initialData});
      } else {
        if (!id) throw new Error('Choose a widget id from list.');
        if (action === 'publish') {
          if (input.data === undefined) throw new Error('Provide data to publish.');
          widget = await store.publish(accountId, id, input.data);
        } else if (action === 'refresh') {
          widget = await store.refresh(accountId, id);
        } else {
          const {widgets, enabled} = await store.list(accountId);
          const existing = widgets.find(widget => widget.id === id);
          if (!existing) throw new Error('Widget not found.');
          if (action === 'inspect') {
            remember(existing);
            const updates = await tracking(store, accountId, existing, {action});
            return text(JSON.stringify({...existing, enabled, updates}));
          }
          // Prepare a normal routine, never create one behind the routine tool's access and approval handling.
          if (action === 'prepareRoutine') {
            if (existing.source.kind !== 'agent') throw new Error('Choose the agent source for a routine to publish here.');
            if (!input.task?.trim() || !input.rrule?.trim()) throw new Error('Provide a research task and an rrule for the schedule.');
            return text(JSON.stringify({enabled, paused: !!existing.paused, ...await tracking(store, accountId, existing, input)}));
          }
          if (action !== 'update' && action !== 'pin') throw new Error('Unknown widget action.');
          let patch = input.spec ?? (input.intent ? {} : undefined);
          if (action === 'pin') {
            const {surface} = input;
            if (surface !== 'home' && surface !== 'mini') throw new Error('Choose home or mini.');
            patch = {pins: {[surface]: input.pinned ?? true}};
          }
          const spec = edit(patch, action === 'update' ? input.intent : undefined, existing, action === 'update' && input.revision === undefined ? seenPins.get(id) : undefined);
          // When upgrading a static card keep its last good frame until the
          // first publication. Layout-only edits stay on the existing source.
          const initialData = spec.source.kind === 'agent' && existing.source.kind !== 'agent'
            ? widgetData(spec.kind, input.data !== undefined ? input.data : widgetField(patch, 'source.data') ?? existing.data) : undefined;
          signal?.throwIfAborted();
          widget = await store.save(accountId, {spec, id, revision: input.revision ?? existing.revision, initialData});
        }
      }
      const updates = action === 'create' || action === 'update' ? await tracking(store, accountId, widget, input) : undefined;
      return text(JSON.stringify({...remember(widget), ...updates, refreshedAt: widget.refreshedAt, nextAt: widget.nextAt}),
        {kind: 'widget', widgetId: widget.id, title: widget.title, action});
    },
  };
}
