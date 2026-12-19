import type {WidgetLibrary} from '../../../shared/widgets.ts';
import {eventBus} from '../platform/event-bus.ts';
import {onWidgetWrite, widgetClient} from './client.ts';
import type {WidgetHost} from './surface.ts';

type Snapshot = {account: number; library: WidgetLibrary; space?: string; api: ReturnType<typeof widgetClient>};

/** One live snapshot per mounted host. Never persist API results or credentials in page storage. */
export function libraryStore(host: WidgetHost) {
  let snapshot: Snapshot | undefined;
  let epoch = 0;
  let reading = false;
  let pending = false;
  let retry = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let detach: (() => void) | undefined;
  const listeners = new Set<() => void>();

  function publish(next?: Snapshot) {
    snapshot = next;
    listeners.forEach(notify => notify());
  }

  function schedule(delay = 70) {
    if (document.hidden || !listeners.size || timer !== undefined) return;
    if (reading) pending = true;
    else timer = setTimeout(reload, delay);
  }

  function invalidate(bindingChanged: boolean) {
    ++epoch;
    reading = pending = false;
    if (bindingChanged) publish();
    else if (snapshot?.space !== undefined) publish({...snapshot, space: undefined});
    reload();
  }

  async function read(version: number) {
    try {
      const daemon = await host.loadDaemon();
      if (version !== epoch) return;
      const api = widgetClient(daemon);
      if (!detach) {
        const unbind = daemon.onBindingChanged?.(() => invalidate(true));
        const written = onWidgetWrite(reload);
        const off = host.onSpace?.(() => invalidate(false));
        const stream = typeof daemon.socketAddress === 'function'
          ? eventBus(daemon)(['widgets:changed'], () => schedule(), undefined, () => schedule())
          : undefined;
        detach = () => { unbind?.(); off?.(); stream?.(); written?.(); };
      }
      const {accountId} = await daemon.binding();
      if (version !== epoch) return;
      if (snapshot && snapshot.account !== accountId) publish();
      const library = await api.list(accountId);
      if (version !== epoch) return;
      if (!library?.widgets) throw new Error('Widget library unavailable');
      const space = library.widgets.some(widget => widget.spaceId) ? await host.space?.() : undefined;
      if (version !== epoch) return;
      publish({library, account: accountId, space, api});
      retry = 0;
    } catch {
      // A transient disconnect keeps the current snapshot. A binding change clears it synchronously.
      if (version === epoch) retry = Math.min(30000, retry ? retry * 2 : 1000);
    } finally {
      if (version === epoch) {
        reading = false;
        if (pending || retry) schedule(pending ? 70 : retry);
        pending = false;
      }
    }
  }

  function reload() {
    clearTimeout(timer);
    timer = undefined;
    if (document.hidden || !listeners.size) return;
    // Coalesce bursts without invalidating a successful read while it is in flight.
    if (reading) pending = true;
    else {
      reading = true;
      void read(epoch);
    }
  }

  function subscribe(notify: () => void) {
    listeners.add(notify);
    if (listeners.size === 1) {
      document.addEventListener('visibilitychange', reload);
      window.addEventListener('pageshow', reload);
      window.addEventListener('focus', reload);
      reload();
    }
    return () => {
      listeners.delete(notify);
      if (listeners.size) return;
      ++epoch;
      document.removeEventListener('visibilitychange', reload);
      window.removeEventListener('pageshow', reload);
      window.removeEventListener('focus', reload);
      clearTimeout(timer);
      timer = undefined;
      detach?.();
      detach = undefined;
      reading = pending = false;
      retry = 0;
      snapshot = undefined;
    };
  }

  return {subscribe, reload, getSnapshot: () => snapshot};
}
