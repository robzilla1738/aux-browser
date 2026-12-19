import {isSecretNotSaved, secretNotSaved} from '../errors.ts';

export const FORMAT = 'aux.credentials.v2';
const RETRY_MS = 30_000;
/** A credential's fields that hold no secret: what it is, its check, its sign-in state, and a gateway's names. */
const PUBLIC = new Set(['type', 'verification', 'state', 'accountId', 'gatewayId']);

const hasEntries = data => !!data && Object.keys(data).length > 0;
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const secretsOf = credential => credential && typeof credential === 'object'
  ? Object.entries(credential).filter(([field, value]) => typeof value === 'string' && !PUBLIC.has(field)).map(([, value]) => value) : [];
const secretValues = data => new Set(Object.values(data ?? {}).flatMap(secretsOf));
/** Whether a credential, or a map of them, has a secret value `known` does not. */
const adds = (credentials, known) => Object.values(credentials).flatMap(secretsOf).some(value => !known.has(value));
const without = (data, removed = []) => Object.fromEntries(Object.entries(data).filter(([id]) => !removed.includes(id)));
/** What a held change was based on: the plain file as written, or the marker's revision and removals. */
const baseOf = (stored, plain) => plain ? stored ?? {} : {revision: stored.revision, removed: stored.removed ?? []};

/** file: the supplied JSON store. keychain: {read(): string|null, write(string), warn(string)}, synchronous. */
export function secureCredentialBackend(file, {read, write, warn, now = Date.now}) {
  let cached, held, told = false;
  const open = stored => {
    const plain = stored?.format !== FORMAT, revision = plain ? 0 : stored.revision;
    // Another process changed the file since the change was held: its version stands.
    if (held && !same(held.base, baseOf(stored, plain))) {
      warn('Held provider keys were dropped: credentials.json changed since they were held.');
      held = undefined;
    }
    if (plain) return {data: held ? structuredClone(held.data) : stored, revision: 0, plain, stored, item: {}};
    if (cached?.revision !== stored.revision) {
      const json = read();
      // ThisDeviceOnly items don't follow a home to another Mac: those keys are gone, and say so.
      if (json === null) warn('The saved provider keys are no longer in the Keychain.');
      cached = {revision, json: json ?? '{}'};
    }
    const item = JSON.parse(cached.json);
    return {data: held ? structuredClone(held.data) : without(item, stored.removed), revision, stored, item};
  };
  const seal = (data, revision) => {
    const json = JSON.stringify(data);
    write(json);
    if (read() !== json) throw Error('The Keychain did not return the saved provider keys.');
    cached = {revision: revision + 1, json};
    return {format: FORMAT, revision: revision + 1};
  };
  /** Held keys are offered again by a read no sooner than 30 s after the Keychain last refused them. */
  const due = () => now() - held.at >= RETRY_MS;
  /** The outcome to write, and the refusal to throw once it is written. */
  const finish = ({data, revision, plain, stored, item}, outcome) => {
    const next = outcome.next ?? (held ? (due() ? held.data : undefined) : plain && hasEntries(data) ? data : undefined);
    if (next === undefined) return {outcome};
    try {
      const marker = seal(next, revision);
      held = undefined;
      told = false;
      return {outcome: {...outcome, next: marker}};
    } catch (error) {
      // What the file (or the marker's item) already holds, and what was already held: a change that adds neither is not refused.
      const known = secretValues(plain ? stored : without(item, stored.removed)), before = new Set([...known, ...held ? secretValues(held.data) : []]);
      if (plain && !adds(next, known)) {
        // A plain file that does not move stays exactly as it is; a change that adds no secret is written so.
        held = undefined;
        if (!outcome.next && next === data) {
          warn(`Provider keys stay in credentials.json until the Keychain takes them: ${error.message}`);
          return {outcome};
        }
        return {outcome: {...outcome, next}};
      }
      const written = plain
        ? Object.fromEntries(Object.entries(next).flatMap(([id, credential]) => !adds([credential], known) ? [[id, credential]] : Object.hasOwn(stored ?? {}, id) ? [[id, stored[id]]] : []))
        : {format: FORMAT, revision, ...(removed => removed.length ? {removed} : {})(Object.keys(item).filter(id => !Object.hasOwn(next, id)))};
      // A marker whose item, less its removals, is the change: nothing left to hold.
      held = !plain && same(next, without(item, written.removed)) ? undefined : {data: next, at: now(), base: baseOf(written, plain)};
      if (held && !told) warn(`Provider keys are held until the Keychain takes them, and not written to credentials.json: ${error.message}`);
      told = !!held;
      return {outcome: {result: outcome.result, next: written}, notSaved: adds(next, before) ? secretNotSaved('This provider key', error) : undefined};
    }
  };
  return {
    withLock(callback) {
      let notSaved;
      const result = file.withLock(stored => {
        const opened = open(stored), done = finish(opened, callback(opened.data));
        notSaved = done.notSaved;
        return done.outcome;
      });
      if (notSaved) throw notSaved;
      return result;
    },
    async withLockAsync(callback) {
      let notSaved;
      const result = await file.withLockAsync(async stored => {
        const opened = open(stored), done = finish(opened, await callback(opened.data));
        notSaved = done.notSaved;
        return done.outcome;
      });
      if (notSaved) throw notSaved;
      return result;
    },
    /** The keys held after a refused save, offered to the Keychain again once 30 s have passed; undefined when none are. */
    held() {
      if (held && due()) {
        try {
          file.withLock(stored => finish(open(stored), {result: undefined}).outcome);
        } catch (error) {
          if (held) held.at = now();
          if (!isSecretNotSaved(error)) warn(`Held provider keys could not be offered to the Keychain again: ${error.message}`);
        }
      }
      return held?.data;
    },
  };
}
