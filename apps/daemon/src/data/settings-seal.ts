import {holdsReference} from '../secret-references.ts';
import {isSealed, StateSealUnavailableError, type StateSeal} from './state-seal.ts';

type Values = Record<string, unknown>;
type Server = {transport?: unknown; env?: unknown; auth?: {type?: unknown; headers?: unknown}};
/** Values the seal did not take, each by its place (`['mcp', 'servers', <server>, 'env' | 'auth', ('headers',) <name>]`), with
 * what the file kept there when it was held (undefined for none). */
export type HeldSecrets = readonly (readonly [path: readonly string[], value: string, base: unknown])[];

/** The additional data every MCP secret is sealed with. */
const MCP_SECRET = 'aux.settings.mcp.secret.v1';
const record = (value: unknown): value is Values => !!value && typeof value === 'object' && !Array.isArray(value);
/** Every secret-holding map of the settings, with its place. */
function secretMaps(settings: Values): {path: string[]; values: Values}[] {
  const servers = record(settings.mcp) && record(settings.mcp.servers) ? settings.mcp.servers : {};
  return Object.entries(servers).flatMap(([name, value]) => {
    if (!record(value)) return [];
    const {transport, env, auth} = value as Server, server = ['mcp', 'servers', name];
    if (transport === 'stdio' && record(env)) return [{path: [...server, 'env'], values: env}];
    if (transport === 'streamable-http' && record(auth) && auth.type === 'headers' && record(auth.headers)) return [{path: [...server, 'auth', 'headers'], values: auth.headers}];
    return [];
  });
}
const valueAt = (settings: unknown, path: readonly string[]) => path.reduce<unknown>((node, key) => record(node) && Object.hasOwn(node, key) ? node[key] : undefined, settings);

const each = (settings: Values, change: (value: string, path: string[], values: Values) => void) => {
  if (!record(settings)) return settings;
  const copy = structuredClone(settings);
  for (const {path, values} of secretMaps(copy))
    for (const [name, value] of Object.entries(values)) if (typeof value === 'string' && !holdsReference(value)) change(value, [...path, name], values);
  return copy;
};

/** The settings as written to the file, every secret sealed, and the values the seal did not take (`held`). `disk` is the
 * file as it is now: in a held value's place the file keeps what it holds (or leaves the value out), and a plain value from
 * before that is unchanged stays as it is, unheld. */
export function sealSettings<T extends object>(settings: T, seal: StateSeal, disk?: unknown): {file: T; held: HeldSecrets} {
  const held: [string[], string, unknown][] = [];
  const file = each(settings as Values, (value, path, values) => {
    const name = path.at(-1)!;
    try {
      values[name] = seal.seal(value, MCP_SECRET);
    } catch (error) {
      if (!(error instanceof StateSealUnavailableError)) throw error;
      const there = valueAt(disk, path);
      const kept = typeof there === 'string' ? there : undefined;
      if (there !== value) held.push([path, value, kept]);
      if (kept === undefined) delete values[name];
      else values[name] = kept;
    }
  }) as T;
  return {file, held};
}

/** The held values whose place in `disk` (the file as read, before opening) still holds what it held when they were held. */
export const liveHeld = (held: HeldSecrets, disk: unknown): HeldSecrets => held.filter(([path, , base]) => valueAt(disk, path) === base);

/** Whether any MCP server env/header entry in `settings` holds a plain (unsealed, non-1Password) secret value. */
export function hasUnsealedMcpSecret(settings: unknown): boolean {
  if (!record(settings)) return false;
  for (const {values} of secretMaps(settings)) {
    for (const value of Object.values(values)) {
      if (typeof value === 'string' && !holdsReference(value) && !isSealed(value)) return true;
    }
  }
  return false;
}

/** How long after the seal refused held values a read offers them again. */
export const HELD_RETRY_MS = 30_000;
/** Every settings.json's held values, and what a store of one file reads and writes it with (bindings.ts): `parse` opens
 * the file with its live held values put back, `encode` seals it and records what it held, against the file as it is
 * now (`onDisk`). `due` says, once per 30 s after a refusal, that a read should offer the held values again. */
export function settingsSecrets(seal: StateSeal, {unopened, warn, onDisk, now = Date.now}: {unopened(where: string): void; warn(message: string): void;
  onDisk(file: string): unknown; now?: () => number}) {
  const files = new Map<string, {held: HeldSecrets; at: number}>();
  const unsealedFiles = new Set<string>();
  return {
    options: <T extends object>(file: string) => ({
      parse: (text: string): T => {
        const raw = JSON.parse(text) as T, entry = files.get(file), live = entry ? liveHeld(entry.held, raw) : [];
        if (hasUnsealedMcpSecret(raw)) unsealedFiles.add(file);
        else unsealedFiles.delete(file);
        if (entry && live.length !== entry.held.length) {
          warn('Held MCP secrets were dropped: settings.json changed in their place since they were held');
          if (live.length) files.set(file, {...entry, held: live});
          else files.delete(file);
        }
        return openSettings(raw, seal, unopened, live);
      },
      encode: (value: T): T => {
        const {file: sealed, held} = sealSettings(value, seal, onDisk(file));
        if (hasUnsealedMcpSecret(sealed)) unsealedFiles.add(file);
        else unsealedFiles.delete(file);
        if (held.length) files.set(file, {held, at: now()});
        else files.delete(file);
        return sealed;
      },
    }),
    hasHeld: () => files.size > 0,
    needsSeal: (file: string) => unsealedFiles.has(file),
    held: (file: string): HeldSecrets => files.get(file)?.held ?? [],
    due(file: string) {
      const entry = files.get(file);
      if (!entry || now() - entry.at < HELD_RETRY_MS) return false;
      entry.at = now();
      return true;
    },
  };
}

/** The settings as the store holds them: every sealed value opened (one that does not open stays sealed, and is told), and
 * every held value back in its place while its map is there. */
export function openSettings<T extends object>(settings: T, seal: StateSeal, unopened: (where: string) => void, held: HeldSecrets = []): T {
  const opened = each(settings as Values, (value, path, values) => {
    if (!isSealed(value)) return;
    const plain = seal.open(value, MCP_SECRET);
    if (plain === undefined) unopened(MCP_SECRET);
    values[path.at(-1)!] = plain ?? value;
  });
  for (const [path, value] of held) {
    const values = valueAt(opened, path.slice(0, -1));
    if (record(values)) values[path.at(-1)!] = value;
  }
  return opened as T;
}
