// Shared by authenticated widget RPCs, Aux chat and routines. No surface needs to be open.
import {chmodSync, existsSync, mkdirSync} from 'node:fs';
import path from 'node:path';
import {z} from 'zod';
import {widgetRoutineTarget} from '../../../shared/widget-routine.ts';
import {widgetValues, type Widget, type WidgetState, type WidgetSurface} from '../../../shared/widgets.ts';
import type {Bindings} from '../bindings.ts';
import type {Daemon} from '../daemon.ts';
import {connect} from '../data/sqlite.ts';
import {createStateSeal} from '../data/state-seal.ts';
import {managedProducers} from '../lifecycle/producers.ts';
import {nativeDeviceKey, nativeRun} from '../native-host.ts';
import {holdsReference, secretReferences} from '../secret-references.ts';
import type {Core} from '../trpc/core.ts';
import type {ProcedureRecord} from '../trpc/placeholders.ts';
import {createLibrary, type Library, type WidgetSave} from '../widgets/runtime.ts';
import {openWidgetStore} from '../widgets/store.ts';

export const NEEDS_BINDINGS = true;
const made = new WeakMap<Daemon, ReturnType<typeof createWidgets>>();

function createWidgets(daemon: Daemon, bindings: Bindings) {
  const {data: {accounts, paths}, boundary, logger} = daemon;
  const producers = managedProducers(daemon);
  const native = nativeRun();
  const seal = createStateSeal(() => native && nativeDeviceKey(native), logger, {memoize: false});
  const libraries = new Map<number, Library>();
  const file = (accountId: number) => path.join(paths.accountRoot(accountId), 'widgets.db');
  const exists = (accountId: number) => libraries.has(accountId) || existsSync(file(accountId));

  function library(accountId: number) {
    accounts.requireAccount(accountId);
    const known = libraries.get(accountId);
    if (known) return known;
    const store = openWidgetStore(file(accountId), filename => {
      boundary.sync(() => mkdirSync(path.dirname(filename), {recursive: true, mode: 0o700}));
      return boundary.database(() => {
        const database = connect(filename);
        try { chmodSync(filename, 0o600); } catch (error) { database.close(); throw error; }
        return database;
      });
    });
    const created = createLibrary(accountId, store, {
      seal, now: Date.now, timezone: () => String(bindings.settings(accountId).get('timezone') || Intl.DateTimeFormat().resolvedOptions().timeZone),
      timer: (work, ms) => producers.timer(work, ms),
      failed: () => logger.warn('[Widgets] Could not store the latest refresh', {accountId}),
      changed: () => void daemon.bus.emit('widgets:changed', {accountId}).catch(() => logger.warn('[Widgets] Could not announce a change', {accountId})),
      notify(widget) {
        const clickPath = '/u/' + accountId + '/settings/experiments/widgets?edit=' + encodeURIComponent(widget.id);
        const params = {type: 'basic', title: widget.title, message: widget.summary || 'New data is available.', clickPath};
        void daemon.bridge.runCommand({method: 'Aux.showNotification', params}, {accountId})
          .catch(() => logger.warn('[Widgets] Could not show an update notification', {accountId}));
      },
      async resolve(value, interactive) {
        if (!holdsReference(value)) return value;
        const references = await secretReferences(daemon);
        const resolved = interactive ? await references.resolveValue(value).catch(() => undefined) : references.peek(value);
        if (!resolved) throw new Error('Refresh this widget to unlock its 1Password connection.');
        return resolved;
      },
      async source(source, secret, signal) {
        const {readWidgetSource} = await import('../widgets/source.ts');
        return readWidgetSource(source, secret, AbortSignal.any([signal, AbortSignal.timeout(60_000)]));
      },
      async summarize(id, input) {
        const {summarizeWidget} = await import('../widgets/model.ts');
        input.signal.throwIfAborted();
        return summarizeWidget(daemon, bindings, id, input);
      },
    });
    libraries.set(accountId, created);
    created.start();
    return created;
  }

  async function localPublishers(accountId: number) {
    const {routineStore} = await import('./routines.ts');
    const {store} = routineStore(daemon, bindings);
    const device = bindings.settings(accountId).get('routineDeviceId');
    type Routine = {id: string; name: string; prompt: string; type: string; environment: string; deviceId: string;
      status: string; rrule: string; metadata?: {playbook?: unknown}};
    const rows: Routine[] = store.listRoutines(accountId);
    const local = rows.filter(row => row.environment === 'device' && row.deviceId === device && row.type !== 'internal' && !row.metadata?.playbook);
    return {store, local};
  }

  // A widget can launch any routine. Preserve routines another widget still uses,
  // and work only on schedules owned by this account and this Mac.
  async function updateRoutines(accountId: number, id: string, widgets: Widget[]) {
    const {store, local} = await localPublishers(accountId);
    const linked = new Set<string>(), shared = new Set<string>();
    for (const widget of widgets) {
      const targets = widget.id === id ? linked : shared;
      for (const action of widget.actions ?? []) {
        if (action.kind === 'routine' && action.target) targets.add(action.target);
      }
    }
    const routines = local.filter(row => {
      if (shared.has(row.id)) return false;
      const target = widgetRoutineTarget(row.prompt);
      // A replacement made by an old run has a new id. Its explicit link to
      // the orphaned updater still identifies it when its original is gone.
      return target === id || target && linked.has(row.id) && !widgets.some(widget => widget.id === target);
    });
    return {store, routines};
  }

  function reconcile() {
    const current = new Set(accounts.allAccountIds());
    for (const [id, opened] of libraries) {
      if (current.has(id)) continue;
      opened.close();
      libraries.delete(id);
    }
    for (const id of current) {
      if (!exists(id)) continue;
      try { library(id); } catch { logger.warn('[Widgets] Could not open the widget library', {accountId: id}); }
    }
  }

  producers.subscribe(listener => accounts.onChange(listener), reconcile);
  producers.subscribe<{data: {accountId?: number; key?: string}}>(listener => daemon.bus.on('settings:changed', listener), ({data: {accountId, key}}) => {
    if (accountId !== undefined && key === 'timezone') libraries.get(accountId)?.timezoneChanged();
  });
  daemon.onStop('intervals', () => {
    for (const opened of libraries.values()) opened.close();
    libraries.clear();
  });
  reconcile();

  return {
    has: (accountId: number, id: string) => exists(accountId) && library(accountId).has(id),
    async list(accountId: number, removing?: string) {
      accounts.requireAccount(accountId);
      if (!exists(accountId)) return {enabled: true, widgets: []};
      const result = library(accountId).list();
      if (!removing) return result;
      const {routines} = await updateRoutines(accountId, removing, result.widgets);
      return {...result, removingRoutines: routines.map(row => row.name)};
    },
    // Read only the schedule of this card's own publishers. A similarly named
    // routine or an unrelated action button cannot prove scheduled delivery.
    async updaters(accountId: number, id: string) {
      const {local} = await localPublishers(accountId);
      return local.filter(row => widgetRoutineTarget(row.prompt) === id)
        .map(({id, status, rrule}) => ({id, status, rrule}));
    },
    state: (accountId: number, id: string) => library(accountId).state(id),
    updateState: (accountId: number, id: string, input: WidgetState) => library(accountId).updateState(id, input),
    async save(accountId: number, input: WidgetSave) { return library(accountId).save(input); },
    async remove(accountId: number, id: string) {
      const owner = library(accountId);
      if (owner.has(id)) {
        // Use normal routine deletion to stop in-flight runs and sync the tombstone.
        // On a server error keep the widget and let the owner retry.
        const {store, routines} = await updateRoutines(accountId, id, owner.list().widgets);
        await Promise.all(routines.map(row => store.deleteRoutine(accountId, row.id)));
      }
      owner.remove(id);
    },
    async refresh(accountId: number, id: string) { return library(accountId).refresh(id); },
    async restore(accountId: number, id: string, revision: number) { return library(accountId).restore(id, revision); },
    async publish(accountId: number, id: string, data: unknown) { return library(accountId).publish(id, data); },
    async enable(accountId: number, enabled: boolean) { return library(accountId).enable(enabled); },
    async pin(accountId: number, id: string, surface: WidgetSurface, pinned: boolean) { return library(accountId).pin(id, surface, pinned); },
    async reorder(accountId: number, surface: WidgetSurface, ids: string[]) { return library(accountId).reorder(surface, ids); },
  };
}

export function widgets(daemon: Daemon, bindings: Bindings) {
  let runtime = made.get(daemon);
  if (!runtime) made.set(daemon, runtime = createWidgets(daemon, bindings));
  return runtime;
}

export function create(core: Core, daemon: Daemon, bindings: Bindings): ProcedureRecord {
  const service = widgets(daemon, bindings);
  const procedure = core.accountProcedure;
  const id = z.string().uuid(), revision = z.number().int().positive();
  // z.record drops a literal "__proto__" key, which is a valid Storage key.
  const values = z.custom<WidgetState['values']>(widgetValues).meta({
    type: 'object', propertyNames: {type: 'string'}, additionalProperties: {type: 'string'},
  });
  return {
    list: procedure.input(z.object({removing: id.optional()})).query(({ctx, input}) => service.list(ctx.accountId, input.removing)),
    state: procedure.input(z.object({id})).query(({ctx, input}) => service.state(ctx.accountId, input.id)),
    updateState: procedure.input(z.object({id, version: z.number().int().nonnegative(), values}))
      .mutation(({ctx, input}) => service.updateState(ctx.accountId, input.id, input)),
    save: procedure.input(z.object({id: id.optional(), revision: revision.optional(), spec: z.unknown(), secret: z.string().optional()}))
      .mutation(({ctx, input}) => service.save(ctx.accountId, input)),
    refresh: procedure.input(z.object({id})).mutation(({ctx, input}) => service.refresh(ctx.accountId, input.id)),
    restore: procedure.input(z.object({id, revision})).mutation(({ctx, input}) => service.restore(ctx.accountId, input.id, input.revision)),
    publish: procedure.input(z.object({id, data: z.unknown()})).mutation(({ctx, input}) => service.publish(ctx.accountId, input.id, input.data)),
    remove: procedure.input(z.object({id})).mutation(({ctx, input}) => service.remove(ctx.accountId, input.id)),
    enable: procedure.input(z.object({enabled: z.boolean()})).mutation(({ctx, input}) => service.enable(ctx.accountId, input.enabled)),
    pin: procedure.input(z.object({id, surface: z.enum(['home', 'mini']), pinned: z.boolean()}))
      .mutation(({ctx, input}) => service.pin(ctx.accountId, input.id, input.surface, input.pinned)),
    reorder: procedure.input(z.object({surface: z.enum(['home', 'mini']), ids: z.array(id)}))
      .mutation(({ctx, input}) => service.reorder(ctx.accountId, input.surface, input.ids)),
  } as unknown as ProcedureRecord;
}
