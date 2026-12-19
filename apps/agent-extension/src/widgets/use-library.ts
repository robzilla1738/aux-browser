import {useEffect, useSyncExternalStore} from 'react';
import {libraryStore} from './library-store.ts';
import type {WidgetHost} from './surface.ts';

const stores = new WeakMap<WidgetHost, ReturnType<typeof libraryStore>>();
function storeFor(host: WidgetHost) {
  let store = stores.get(host);
  if (!store) stores.set(host, store = libraryStore(host));
  return store;
}

/** Start the read alongside the shelf import. Keep the same subscription while switching views. */
export function useWarmLibrary(host?: WidgetHost) {
  useEffect(() => {
    if (host) return storeFor(host).subscribe(() => {});
  }, [host]);
}

export function useLibrary(host: WidgetHost) {
  const store = storeFor(host);
  return {snapshot: useSyncExternalStore(store.subscribe, store.getSnapshot), reload: store.reload};
}
