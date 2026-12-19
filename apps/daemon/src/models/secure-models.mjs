import {secretNotSaved} from '../errors.ts';

export const FORMAT = 'aux.models.v2';
const MARKER = 'auxSecrets';
const SENSITIVE = /authorization|api[-_]?key|(?:^|[-_])(?:access|refresh|id|auth)?[-_]?token$|secret/i;

const clone = value => JSON.parse(JSON.stringify(value));
/** A list entry with an id is named by it in a secret's path ({id}), not by its position, so a list edited by
 * hand (reordered, an entry removed) puts each secret back on its own model. Older paths hold the position. */
const step = (node, key, value) => Array.isArray(node) && typeof value?.id === 'string' ? {id: value.id} : key;
const child = (node, key) => key && typeof key === 'object' ? (Array.isArray(node) ? node.find(item => item?.id === key.id) : undefined) : node?.[key];

/** {stripped, secrets}: secrets as [path, value] pairs, in file order. */
export function splitSecrets(data) {
  const stripped = clone(data), secrets = [];
  const walk = (node, path, inHeaders) => {
    if (!node || typeof node !== 'object') return;
    for (const [key, value] of Object.entries(node)) {
      if (typeof value === 'string' && (key === 'apiKey' || inHeaders && SENSITIVE.test(key))) {
        secrets.push([[...path, key], value]);
        delete node[key];
      } else walk(value, [...path, step(node, key, value)], key === 'headers');
    }
  };
  walk(stripped, [], false);
  return {stripped, secrets};
}

/** Each secret back in place. One whose provider or model left the file stays out. */
export function mergeSecrets(stripped, secrets) {
  const data = clone(stripped);
  for (const [path, value] of secrets) {
    const parent = path.slice(0, -1).reduce(child, data);
    if (parent && typeof parent === 'object') parent[path.at(-1)] = value;
  }
  return data;
}

const RETRY_MS = 30_000;
/** The file as models.json is read back (manager.ts parseModelsJson keeps its providers and marker), to tell it changed. */
const shape = file => JSON.stringify({providers: file?.providers ?? {}, ...file?.[MARKER] ? {[MARKER]: file[MARKER]} : {}});
const pairs = secrets => new Set(secrets.map(pair => JSON.stringify(pair)));
const sameSecrets = (a, b) => {
  const own = pairs(a);
  return a.length === b.length && b.every(pair => own.has(JSON.stringify(pair)));
};

/** keychain: {read(): string|null, write(string), warn(string)}, synchronous. */
export function secureModelsFile({read, write, warn, now = Date.now}) {
  // held: {json, base}: the secrets the Keychain refused, and the file as written beside them (`shape`).
  let revision = 0, stored = '[]', unreadable = false, held, refusedAt = -Infinity;
  const load = () => {
    const json = read();
    if (json === null) warn('The saved custom provider keys are no longer in the Keychain.');
    stored = json ?? '[]';
    unreadable = false;
  };
  /** A read offers held or plain secrets to the Keychain again no sooner than 30 s after it last refused. */
  const due = () => now() - refusedAt >= RETRY_MS;
  return {
    /** Whether held secrets are due to be offered again: a read then opens the file even when it has not changed. */
    retryDue: () => !!held && due(),
    /** The parsed file as the store should hold it, and whether the file should be rewritten. */
    open(parsed) {
      // A file changed since by another process or a hand edit: what it says stands over the held secrets.
      if (held && held.base !== shape(parsed)) {
        warn('Held custom provider keys were dropped: models.json changed since they were held.');
        held = undefined;
      }
      if (parsed?.[MARKER]?.format !== FORMAT) {
        const {stripped, secrets} = splitSecrets(parsed);
        return held ? {data: mergeSecrets(stripped, JSON.parse(held.json)), rewrite: due()} : {data: parsed, rewrite: secrets.length > 0 && due()};
      }
      const {[MARKER]: marker, ...stripped} = parsed;
      revision = marker.revision;
      try {
        load();
      } catch (error) {
        // The file stays as it is: seal refuses to write until the keys can be read again.
        unreadable = true;
        warn(`Custom provider keys can't be read: ${error.message}`);
      }
      return {data: mergeSecrets(stripped, JSON.parse(held?.json ?? stored)), rewrite: !!held && due()};
    },
    /** What to write to the file for data (`file`), given the file as it is (`disk`), and `notSaved` when a new or changed
     * secret was held instead of saved. */
    seal(data, disk) {
      if (unreadable) load();
      const {stripped, secrets} = splitSecrets(data), json = JSON.stringify(secrets), marked = () => ({...stripped, [MARKER]: {format: FORMAT, revision}});
      if (!revision && !secrets.length) {
        held = undefined;
        return {file: data};
      }
      if (json === stored) {
        held = undefined;
        return {file: marked()};
      }
      try {
        write(json);
        if (read() !== json) throw Error('The Keychain did not return the saved keys.');
      } catch (error) {
        refusedAt = now();
        const before = revision ? undefined : splitSecrets(disk ?? {}).secrets, own = before && pairs(before);
        if (own && secrets.every(pair => own.has(JSON.stringify(pair)))) {
          held = undefined;
          warn(`Custom provider keys stay in models.json until the Keychain takes them: ${error.message}`);
          return {file: data};
        }
        // The same secrets in any order (a merge puts a held one back last).
        const again = !!held && sameSecrets(JSON.parse(held.json), secrets);
        if (!again) warn(`Custom provider keys are held until the Keychain takes them, and not written to models.json: ${error.message}`);
        // The file keeps what it held: a plain file its own secret in each place that still has one (a removed one stays
        // removed), a marker its item's.
        const places = new Set(secrets.map(([path]) => JSON.stringify(path))), kept = before?.filter(([path]) => places.has(JSON.stringify(path)));
        const file = kept ? mergeSecrets(stripped, kept) : marked();
        held = {json, base: shape(file)};
        return {file, ...again ? {} : {notSaved: secretNotSaved("This provider's key", error)}};
      }
      held = undefined;
      stored = json;
      revision += 1;
      return {file: marked()};
    },
  };
}
