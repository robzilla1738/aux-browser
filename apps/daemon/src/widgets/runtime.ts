// A library has one owner, one timer, and at most one refresh per widget. A page is a
// reader of the cache. Closing it never unschedules the timer or cancels the refresh.
import {randomUUID} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import {widgetData, widgetSpec, type Widget, type WidgetState, type WidgetSurface} from '../../../shared/widgets.ts';
import {isSealed} from '../data/state-seal.ts';
import {badRequest, DaemonError} from '../errors.ts';
import {saveCredential} from './credentials.ts';
import {recordResult, runWidget, type Refresh, type WidgetInputs} from './refresh.ts';
import {schedule, validatedSpec} from './schedule.ts';
import type {WidgetStore} from './store.ts';

export interface WidgetSave {
  id?: string | undefined;
  revision?: number | undefined;
  spec: unknown;
  initialData?: unknown;
  secret?: string | undefined;
}
export interface WidgetServices extends WidgetInputs {
  now(): number;
  timezone(): string;
  timer(work: () => void, ms: number): () => void;
  changed(): void;
  notify(widget: Widget): void;
  failed(): void;
}

type Active = {controller: AbortController; done: Promise<Widget>};
export type Library = ReturnType<typeof createLibrary>;

export function createLibrary(accountId: number, store: WidgetStore, services: WidgetServices) {
  const active = new Map<string, Active>();
  let cancelTimer: (() => void) | undefined;
  let closed = false;

  function cancel(id: string) {
    const running = active.get(id);
    if (running) {
      active.delete(id);
      running.controller.abort();
    }
  }

  // Zero timers for accounts with no pending work. Recheck long sleeps against the
  // wall clock, including a laptop waking after several missed occurrences.
  function arm() {
    cancelTimer?.();
    cancelTimer = undefined;
    if (closed || !store.enabled()) return;
    const next = store.pending().find(row => !active.has(row.id));
    if (next) cancelTimer = services.timer(tick, Math.min(60_000, Math.max(0, next.due - services.now())));
  }

  function tick() {
    if (closed || !store.enabled()) return;
    const now = services.now();
    for (const {id, due} of store.pending()) {
      if (due > now) break;
      if (!active.has(id)) background(id, false);
    }
    arm();
  }

  function background(id: string, interactive: boolean) {
    void refresh(id, {interactive}).catch(() => {
      // Source failures are committed as runs. A storage failure is retried separately,
      // avoiding a hot loop on an overdue row if the disk is full.
      if (closed) return;
      services.failed();
      cancelTimer?.();
      cancelTimer = services.timer(tick, 60_000);
    });
  }

  function refresh(id: string, request: Refresh): Promise<Widget> {
    const pending = active.get(id);
    if (pending && !request.push) return pending.done;
    const record = store.read(id);
    if (request.push) {
      cancel(id);
      if (record.widget.paused || !store.enabled()) request = {...request, skipModel: true};
    }
    const controller = new AbortController();
    const done = runWidget(services, accountId, record, request, controller.signal).then(result => {
      if (controller.signal.aborted) return record.widget;
      // Keep intervening edits to layout/title. An edit to the source or a pause
      // cancels ownership above, so a late answer cannot overwrite a newer result.
      const current = store.read(id), {widget} = current;
      const now = services.now(), known = widget.refreshedAt !== undefined;
      const run = recordResult(widget, result, now);
      schedule(widget, now, services.timezone());
      store.put(current);
      services.changed();
      if (known && run.changed && widget.notify && store.enabled() && !widget.paused) services.notify(widget);
      return store.history(widget);
    }, error => {
      if (controller.signal.aborted) return record.widget;
      throw error;
    }).finally(() => {
      if (active.get(id)?.controller === controller) {
        active.delete(id);
        arm();
      }
    });
    active.set(id, {controller, done});
    return done;
  }

  function save({id = randomUUID(), spec: value, secret, revision, initialData}: WidgetSave, create: boolean) {
    const now = services.now(), timezone = services.timezone();
    const spec = validatedSpec(value, now, timezone);
    const before = create ? undefined : store.read(id), prior = before?.widget;
    if (revision !== undefined && prior?.revision !== revision) {
      throw new DaemonError('CONFLICT', 'This widget changed elsewhere. Open the latest version before saving.');
    }
    const credential = saveCredential(services.seal, accountId, id, spec.source, secret, before);
    const sourceChanged = !prior || !isDeepStrictEqual(prior.source, spec.source) || credential !== before?.credential;
    const modelChanged = prior?.model !== spec.model || prior?.instruction !== spec.instruction;
    const widget: Widget = {...spec, id, revision: (prior?.revision ?? 0) + 1, updatedAt: now, hasSecret: !!credential,
      runs: prior?.runs ?? []};
    if (!sourceChanged) {
      widget.data = widgetData(spec.kind, prior.data);
      if (prior.refreshedAt !== undefined) widget.refreshedAt = prior.refreshedAt;
      if (!modelChanged && prior.modelData !== undefined) widget.modelData = prior.modelData;
      if (!modelChanged && prior.summary) widget.summary = prior.summary;
      if (!modelChanged && prior.error) widget.error = prior.error;
    } else if (spec.source.kind === 'agent' && initialData !== undefined) {
      // Save the first frame atomically. A second publish would race the initial refresh.
      widget.data = widgetData(spec.kind, initialData);
    } else if (spec.source.kind === 'manual') {
      widget.data = spec.source.data ?? null;
    }

    const refreshNow = !widget.paused && (sourceChanged || modelChanged || !!prior?.paused);
    if (refreshNow) widget.nextAt = now; // A crash before the first answer still leaves a due refresh.
    else if (!widget.paused && prior?.nextAt !== undefined && prior.schedule === spec.schedule && prior.intervalMinutes === spec.intervalMinutes) widget.nextAt = prior.nextAt;
    else schedule(widget, now, timezone);

    store.transaction(() => {
      if (prior) store.archive(prior, widgetSpec(prior));
      store.put({widget, credential});
    });
    if (widget.paused || refreshNow) cancel(id);
    if (refreshNow && store.enabled()) background(id, true);
    services.changed();
    arm();
    return store.history(widget);
  }

  function reorder(surface: WidgetSurface, ids: string[]) {
    const order = new Set(ids);
    if (order.size !== ids.length) throw badRequest('A widget can only appear once on a surface.');
    // Keep the slots of widgets belonging to other Spaces when a page reorders its own pins.
    const all = store.all().filter(widget => widget.pins[surface]).sort((a, b) => (a.order?.[surface] ?? Infinity) - (b.order?.[surface] ?? Infinity));
    const selected = new Map(all.filter(widget => order.has(widget.id)).map(widget => [widget.id, widget]));
    if (selected.size !== order.size) throw new DaemonError('CONFLICT', 'The widget list changed. Refresh it before sorting.');
    let index = 0;
    store.transaction(() => {
      for (const [rank, row] of all.entries()) {
        const widget = selected.has(row.id) ? selected.get(ids[index++]!)! : row;
        if (widget.order?.[surface] === rank) continue;
        store.archive(widget, widgetSpec(widget));
        widget.order = {...widget.order, [surface]: rank};
        widget.revision++;
        widget.updatedAt = services.now();
        store.put({widget, credential: store.read(widget.id).credential});
      }
    });
    services.changed();
    return store.list();
  }

  // User edits belong to this installation of a card, independently of any
  // appearance edits, cached source data and historical versions.
  const stateKey = (id: string, version: number) => JSON.stringify(['aux.widgets.state.v1', accountId, id, version]);
  function state(id: string): WidgetState {
    if (store.read(id).widget.kind !== 'custom') throw badRequest('Choose a custom widget.');
    const saved = store.state(id);
    if (!saved) return {version: 0, values: {}};
    const plain = services.seal.open(saved.sealed, stateKey(id, saved.version));
    if (plain === undefined) throw new DaemonError('SERVICE_UNAVAILABLE', 'Could not unlock the saved widget data.');
    return {version: saved.version, values: JSON.parse(plain)};
  }

  function updateState(id: string, input: WidgetState): WidgetState {
    const saved = store.transaction(() => {
      const current = state(id);
      if (isDeepStrictEqual(current.values, input.values)) return;
      if (current.version !== input.version) throw new DaemonError('CONFLICT', 'The widget changed in another window.');
      const version = current.version + 1;
      let sealed: string;
      try {
        sealed = services.seal.seal(JSON.stringify(input.values), stateKey(id, version));
      } catch {
        throw new DaemonError('SERVICE_UNAVAILABLE', 'Could not unlock widget storage. Your changes are unsaved.');
      }
      if (!isSealed(sealed)) throw new DaemonError('SERVICE_UNAVAILABLE', 'Widget storage requires a device key.');
      store.putState(id, version, sealed);
      return {values: input.values, version};
    });
    if (!saved) return state(id);
    services.changed();
    return saved;
  }

  return {
    state, updateState,
    start: arm,
    list: store.list,
    has: store.has,
    save: (input: WidgetSave) => save(input, input.id === undefined),
    restore: (id: string, revision: number) => save({id, spec: store.version(id, revision)}, false),
    refresh: (id: string) => refresh(id, {interactive: true}),
    publish(id: string, data: unknown) {
      if (data === undefined) throw badRequest('Provide widget data to publish.');
      return refresh(id, {interactive: false, push: {data}});
    },
    remove(id: string) {
      store.remove(id);
      cancel(id);
      services.changed();
      arm();
    },
    enable(enabled: boolean) {
      store.setEnabled(enabled);
      if (!enabled) for (const id of active.keys()) cancel(id);
      services.changed();
      arm();
      return store.list();
    },
    // A preview may predate another edit or publication. Apply only the requested
    // surface to the current record, without resubmitting the draft or its data.
    pin(id: string, surface: WidgetSurface, pinned: boolean) {
      const record = store.read(id);
      const {widget} = record;
      if (widget.pins[surface] !== pinned) {
        store.transaction(() => {
          store.archive(widget, widgetSpec(widget));
          widget.pins[surface] = pinned;
          widget.revision++;
          widget.updatedAt = services.now();
          store.put(record);
        });
        services.changed();
      }
      return store.history(widget);
    },
    reorder,
    timezoneChanged() {
      const timezone = services.timezone(), now = services.now();
      store.transaction(() => {
        for (const widget of store.all()) {
          if (!widget.schedule || widget.paused) continue;
          schedule(widget, now, timezone);
          store.put({widget, credential: store.read(widget.id).credential});
        }
      });
      services.changed();
      arm();
    },
    close() {
      if (closed) return;
      closed = true;
      cancelTimer?.();
      for (const id of active.keys()) cancel(id);
      store.close();
    },
  };
}
