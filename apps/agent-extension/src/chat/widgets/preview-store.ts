import type {WidgetLibrary, WidgetSurface} from '../../../../shared/widgets.ts';
import type {Daemon} from '../../platform/daemon.ts';
import {eventBus} from '../../platform/event-bus.ts';
import {onWidgetWrite, widgetClient} from '../../widgets/client.ts';

type PreviewState = {library?: WidgetLibrary; failed?: true};
const stores = new WeakMap<Daemon, ReturnType<typeof createStore>>();

/** All mounted widget previews share a single event subscription and one read per update. */
export function previewStore(daemon: Daemon) {
  let store = stores.get(daemon);
  if (!store) stores.set(daemon, store = createStore(daemon));
  return store;
}

function createStore(daemon: Daemon) {
  const client = widgetClient(daemon);
  const listeners = new Set<() => void>();
  let snapshot: PreviewState = {};
  let accountId: number | undefined;
  let revision = 0;
  let stop: (() => void) | undefined;
  function show(next: PreviewState) {
    snapshot = next;
    listeners.forEach(listener => listener());
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  async function reload() {
    clearTimeout(timer);
    timer = undefined;
    if (!listeners.size) return;
    const request = ++revision;
    try {
      const binding = await daemon.binding();
      if (request !== revision) return;
      if (accountId !== undefined && accountId !== binding.accountId) show({});
      accountId = binding.accountId;
      const library = await client.list(accountId);
      if (request === revision) show({library});
    } catch {
      if (request === revision) show({...snapshot, failed: true});
    }
  }
  function subscribe(listener: () => void) {
    listeners.add(listener);
    if (listeners.size === 1) {
      const page = typeof document === 'undefined' ? undefined : document;
      // One burst of simultaneous scheduled refreshes needs one read. Hidden chats catch
      // up when shown instead of fetching a whole library on each background event.
      const schedule = () => {
        if (!page?.hidden && !timer) timer = setTimeout(reload, 70);
      };
      const written = onWidgetWrite(schedule);
      page?.addEventListener('visibilitychange', schedule);
      const off = daemon.onBindingChanged?.(() => {
        accountId = undefined;
        show({});
        void reload();
      });
      const disconnect = typeof daemon.socketAddress === 'function' ? eventBus(daemon)(['widgets:changed'], ({data}) => {
        if (data.accountId === accountId) schedule();
      }, undefined, schedule) : undefined;
      stop = () => {
        clearTimeout(timer);
        timer = undefined;
        page?.removeEventListener('visibilitychange', schedule);
        written?.();
        off?.();
        disconnect?.();
        ++revision;
        snapshot = {};
        accountId = undefined;
      };
      void reload();
    }
    return () => {
      listeners.delete(listener);
      if (!listeners.size) {
        stop?.();
        stop = undefined;
      }
    };
  }
  async function pin(id: string, surface: WidgetSurface, pinned: boolean) {
    const account = accountId;
    if (account === undefined) throw new Error('No widget account');
    const saved = await client.pin(id, surface, pinned, account);
    if (account !== accountId || !snapshot.library) return;
    if (saved?.id !== id || saved.pins[surface] !== pinned) throw new Error('Pin was not saved');
    const library = snapshot.library;
    show({library: {...library, widgets: library.widgets.map(w => w.id === id && w.revision <= saved.revision ? saved : w)}});
    await reload();
  }
  return {read: () => snapshot, subscribe, reload, client, pin, get account() { return accountId; }};
}
