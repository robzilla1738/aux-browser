import {widgetValues, type WidgetState} from '../../../shared/widgets.ts';
import type {widgetClient} from './client.ts';

type Values = WidgetState['values'];
export type WidgetStorage = {client: Pick<ReturnType<typeof widgetClient>, 'state' | 'updateState'>; account: number};
type Snapshot = {values?: Values; issue?: 'conflict' | 'offline'};

function value(values: Values, key: string) {
  return Object.hasOwn(values, key) ? values[key] : undefined;
}

/** Reapply just the locally edited keys after another surface writes. For two
 * edits to the same key we need the user's choice, never last-writer-wins. */
function merge(base: Values, local: Values, remote: Values) {
  const saved = new Map(Object.entries(remote));
  const mine = new Map(saved);
  let conflict = false;
  for (const key of new Set([...Object.keys(base), ...Object.keys(local)])) {
    const from = value(base, key), to = value(local, key);
    if (from === to || to === saved.get(key)) continue;
    if (to === undefined) mine.delete(key);
    else mine.set(key, to);
    if (from !== saved.get(key)) conflict = true;
    else if (to === undefined) saved.delete(key);
    else saved.set(key, to);
  }
  return {mine: Object.fromEntries(mine), saved: Object.fromEntries(saved), conflict};
}

function same(left: Values, right: Values) {
  return Object.keys(left).length === Object.keys(right).length &&
    Object.entries(left).every(([key, text]) => value(right, key) === text);
}

function storageMessage(input: unknown): input is {values: Values} {
  if (!input || typeof input !== 'object' || !('type' in input) || input.type !== 'aux-widget-storage-v1' || !('values' in input)) return false;
  return widgetValues(input.values);
}

/** One session per live custom card. Draft, gallery and import previews have no
 * host and therefore no access to the saved widget's data. */
export function widgetSession(host?: WidgetStorage & {id: string}) {
  const listeners = new Set<() => void>();
  let snapshot: Snapshot = host ? {} : {values: {}};
  let base: WidgetState | undefined;
  let pending: Values | undefined;
  let target = 0;
  let busy = false;

  function publish(next: Snapshot) {
    snapshot = next;
    listeners.forEach(notify => notify());
  }

  // Keep at most one write in flight. A new edit replaces the waiting draft,
  // including while a save or an external read is completing.
  async function drain() {
    if (!host || busy || pending) return;
    busy = true;
    try {
      while (true) {
        if (!base || target > base.version) {
          const expected = target;
          const latest = await host.client.state(host.id, host.account);
          if (latest.version < expected) throw new Error('Saved state has not caught up');
          const edits = base && snapshot.values && merge(base.values, snapshot.values, latest.values);
          if (edits?.conflict) {
            pending = base!.values;
            base = latest;
            publish({values: edits.mine, issue: 'conflict'});
            return;
          }
          base = latest;
          publish({values: edits?.mine ?? latest.values});
          if (target > latest.version) continue;
        }
        const values = snapshot.values!;
        if (same(base.values, values)) {
          if (snapshot.issue) publish({values});
          return;
        }
        try {
          base = await host.client.updateState(host.id, host.account, {values, version: base.version});
        } catch (error) {
          if (!(error && typeof error === 'object' && 'code' in error && error.code === 'CONFLICT')) throw error;
          target = Math.max(target, base.version + 1);
        }
      }
    } catch {
      publish({...snapshot, issue: 'offline'});
    } finally {
      busy = false;
    }
  }

  return {
    read: () => snapshot,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    refresh(version = 0) {
      target = Math.max(target, version);
      return drain();
    },
    resolve(keepMine: boolean) {
      if (!pending) return;
      const values = keepMine ? snapshot.values : merge(pending, snapshot.values!, base!.values).saved;
      publish({values});
      pending = undefined;
      return drain();
    },
    receive(input: unknown) {
      if (!storageMessage(input) || !snapshot.values || same(input.values, snapshot.values)) return;
      publish({...snapshot, values: input.values});
      return drain();
    },
  };
}
