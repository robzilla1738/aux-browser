/**
 * Runs before the widget's own script in an opaque, offline frame. Keep this
 * function self-contained: Mac serializes its source and iOS runs the same code.
 * Only the host knows the widget id and has access to the daemon.
 */
export function installWidgetStorage(initial, send, subscribe) {
  const values = new Map(Object.entries(initial));
  function change(key, value) {
    if (value === null) {
      if (!values.delete(key)) return;
    } else {
      if (values.get(key) === value) return;
      values.set(key, value);
    }
    send({type: 'aux-widget-storage-v1', values: Object.fromEntries(values)});
  }
  const methods = {
    get length() { return values.size; },
    key(index) { return Array.from(values.keys())[index >>> 0] ?? null; },
    getItem(key) { return values.get(String(key)) ?? null; },
    setItem(key, value) { change(String(key), String(value)); },
    removeItem(key) { change(String(key), null); },
    clear() {
      if (!values.size) return;
      values.clear();
      send({type: 'aux-widget-storage-v1', values: {}});
    },
  };
  // Named access (store.note = "...") and Object.keys(store) work as they
  // do for Storage. A key named "getItem" never shadows the method itself.
  const storage = new Proxy(Object.create(null), {
    get(_, key) {
      if (key === Symbol.toStringTag) return 'Storage';
      return Object.hasOwn(methods, key) ? methods[key] : values.get(key);
    },
    set(_, key, value) { methods.setItem(key, value); return true; },
    deleteProperty(_, key) { methods.removeItem(key); return true; },
    ownKeys() { return Array.from(values.keys()); },
    has(_, key) { return Object.hasOwn(methods, key) || values.has(key); },
    getOwnPropertyDescriptor(_, key) {
      if (values.has(key)) return {value: values.get(key), enumerable: true, configurable: true, writable: true};
    },
  });
  Object.defineProperty(window, 'widgetStorage', {value: storage});
  Object.defineProperty(window, 'localStorage', {value: storage});
  subscribe(message => {
    if (message?.type !== 'aux-widget-storage-update-v1') return;
    const previous = new Map(values);
    values.clear();
    for (const [key, value] of Object.entries(message.values)) values.set(key, value);
    for (const key of new Set([...previous.keys(), ...values.keys()])) {
      const oldValue = previous.get(key) ?? null, newValue = values.get(key) ?? null;
      if (newValue === oldValue) continue;
      const event = new StorageEvent('storage', {key, oldValue, newValue});
      Object.defineProperty(event, 'storageArea', {value: storage});
      window.dispatchEvent(event);
    }
  });
}
