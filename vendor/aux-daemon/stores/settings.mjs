
/** A shallow copy, as the supplied store hands out: callers may change it without touching the store. */
function shallowCopy(value) {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.slice(0);
  return Object.assign(Object.create(Object.getPrototypeOf(value)), value);
}

class SettingsStore {
  constructor(storage, {schema, defaults}) {
    this.storage = storage;
    this.schema = schema;
    this.defaults = defaults;
    this.data = structuredClone(defaults);
    if (typeof storage.exists !== 'function' || storage.exists()) this.reload();
  }

  reload() {
    this.data = this.storage.withLock(raw => {
      const parsed = this.schema.safeParse(raw);
      if (parsed.success) return {result: parsed.data};
      console.error('[Settings] invalid settings file', {issues: parsed.error.issues});
      return {result: this.data};
    });
  }

  getAll() {
    return shallowCopy(this.data);
  }

  /** Whether `value` is one the store would write for `key`: the settings with it in place, checked as a write checks them. */
  check(key, value) {
    return this.schema.safeParse({...this.data, [key]: value});
  }

  get(key) {
    return shallowCopy(this.data[key] ?? this.defaults[key]);
  }

  #change(key, update, raw) {
    const parsed = this.schema.safeParse(raw), current = parsed.success ? parsed.data : this.data, warnings = [];
    if (!parsed.success) {
      console.error('[Settings] invalid settings file; healing on write', {issues: parsed.error.issues});
      warnings.push('Your settings file was invalid and has been repaired.');
    } else {
      const dropped = (Array.isArray(raw.customModels) ? raw.customModels.length : 0) - current.customModels.length;
      if (dropped > 0) warnings.push(`Removed ${dropped} invalid custom model(s) from your settings.`);
    }
    const next = this.schema.parse({...current, [key]: update(shallowCopy(current[key]))});
    return {result: {settings: next, warnings}, next};
  }

  #changeMany(entries, raw) {
    const parsed = this.schema.safeParse(raw), current = parsed.success ? parsed.data : this.data, warnings = [];
    if (!parsed.success) {
      console.error('[Settings] invalid settings file; healing on write', {issues: parsed.error.issues});
      warnings.push('Your settings file was invalid and has been repaired.');
    } else {
      const dropped = (Array.isArray(raw.customModels) ? raw.customModels.length : 0) - current.customModels.length;
      if (dropped > 0) warnings.push(`Removed ${dropped} invalid custom model(s) from your settings.`);
    }
    const updated = {...current};
    for (const [key, update] of entries) updated[key] = update(shallowCopy(updated[key]));
    const next = this.schema.parse(updated);
    return {result: {settings: next, warnings}, next};
  }

  /** `update` gets a copy of the key's current value and returns its new value. */
  set(key, update) {
    const written = this.storage.withLock(raw => this.#change(key, update, raw));
    this.data = written.settings;
    return written;
  }

  /** The same locked write without holding the event loop. The cache changes inside the lock once the replace completes. */
  async setAsync(key, update) {
    let committed = false;
    const written = await this.storage.withLockAsync(
      raw => this.#change(key, update, raw),
      next => {
        this.data = next.settings;
        committed = true;
      },
    );
    if (!committed) this.data = written.settings;
    return written;
  }

  /** Applies multiple key updates under a single lock, parse, and atomic file replace. */
  async setManyAsync(entries) {
    let committed = false;
    const written = await this.storage.withLockAsync(
      raw => this.#changeMany(entries, raw),
      next => {
        this.data = next.settings;
        committed = true;
      },
    );
    if (!committed) this.data = written.settings;
    return written;
  }
}

/** `settings(accountId)`: the account's store, cached in the supplied cache (which `settings.use`
 * also writes). Every committed write is announced (`onChanged`, the daemon's `settings:changed`), whoever made it: a
 * page's `settings.set`, sign-in, a Computer Use grant. Changing `experimental` also asks the agent file sync to reconcile. */
export function create({stores: {settings: s}}) {
  return accountId => {
    const cached = s.settingsCache.get(accountId);
    if (cached) return cached;
    const store = new SettingsStore(new s.FileJsonStoreBackend(s.getSettingsJsonPath(accountId), s.defaults), {schema: s.schema, defaults: s.defaults});
    const set = store.set.bind(store), setAsync = store.setAsync.bind(store), setManyAsync = store.setManyAsync.bind(store);
    const written = key => {
      if (key === 'experimental') s.notifyAgentFileChange(accountId, 'reconcile');
      s.onChanged?.(accountId, key);
    };
    store.set = (key, update) => {
      const result = set(key, update);
      written(key);
      return result;
    };
    store.setAsync = async (key, update) => {
      const result = await setAsync(key, update);
      written(key);
      return result;
    };
    store.setManyAsync = async entries => {
      const result = await setManyAsync(entries);
      for (const [key] of entries) written(key);
      return result;
    };
    s.settingsCache.set(accountId, store);
    return store;
  };
}
