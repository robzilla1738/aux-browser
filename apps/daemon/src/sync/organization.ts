import {readFile, stat} from 'node:fs/promises';
import path from 'node:path';
import {createOrganizationSync} from '../aux-modules.ts';
import type {SpaceChoices} from './space-sync-choices.ts';
import type {Drive} from './drive.ts';

export const SCOPES = ['spaces', 'settings'] as const;
export type Scope = (typeof SCOPES)[number];
type Engine = {trigger(reason?: string): Promise<unknown>; exclusive<R>(action: () => Promise<R>): Promise<R>; status(): ScopeStatus; changed(event: {origin: string}): void; start(): Promise<unknown>; stop(): void};
/** `setAside`: objects the browser refused for good, left out until another Mac changes them (organizationSync.mjs); the
 * overview carries it per scope in `categories`, and `error` says it in words. */
export type ScopeStatus = {status: string; lastSynced: number | null; error: string | null; restore: {completed: number; total: number}; pending: Record<string, unknown>; setAside?: number};
type Profile = {profileId: string; browserMode: string; windowId?: number};

export type OrganizationDeps = {
  drive: Pick<Drive, 'head' | 'download' | 'upload' | 'remove'>;
  /** The account as sync sees it: its user, created time, token generation, and whether this scope is on. */
  identity(accountId: number, scope: Scope): {userId?: string; createdAt?: string; generation?: number; enabled: boolean};
  /** Whether the account is a signed-out local account (no cloud sign-in). */
  localAccount?(accountId: number): boolean;
  /** The account's connected browser profiles and the profile folder each is bound to. */
  profiles(accountId: number): Profile[];
  profilePath(profileId: string): string | undefined;
  command(method: string, params: object, route: {accountId: number; profileId: string; browserMode: 'default'; windowId?: number}): Promise<unknown>;
  controlRoot(accountId: number): string;
  /** The per-Space sync choices made on this Mac (space-sync-choices.ts), which the Spaces scope reads with each export, and
   * drops once it is done with them. */
  spaceChoices(accountId: number): Promise<SpaceChoices>;
  forgetSpaceChoices(accountId: number, spent: SpaceChoices): Promise<unknown>;
  onSettled(accountId: number): void;
  /** Admits each write of a scope's state file (the daemon's write boundary). */
  write?<R>(action: () => Promise<R>): Promise<R>;
  log(message: string, fields?: Record<string, unknown>): void;
  trace?(message: string, fields?: Record<string, unknown>): void;
};

/** How a Spaces pass that read the account ends; `error` is one that didn't. */
const CLEAN = new Set(['synced', 'pending']);
/** A Spaces pass that settled cleanly, and what it couldn't read: the Spaces whose file it couldn't download or decode (one
 * from a newer build, say), which the engine keeps as they were and reports pending `protected`; `all` when that was the
 * account file, which holds which Spaces the account has and which sync. Those Spaces here may be behind the account's. */
export type SpacesSettled = {accountId: number; unread: 'all' | ReadonlySet<string>};
// The engine's file layout (organizationSync.mjs): the account file and one file per Space.
const ACCOUNT_FILE = 'browser/organization/v1/account.json.gz';
const SPACE_FILE = /^browser\/organization\/v1\/spaces\/([^/]+)\.json\.gz$/;
function unreadOf(pending: Record<string, unknown>): SpacesSettled['unread'] {
  const unread = new Set<string>();
  for (const [file, why] of Object.entries(pending)) {
    if ((why as {reason?: string} | null)?.reason !== 'protected') continue;
    if (file === ACCOUNT_FILE) return 'all';
    const space = SPACE_FILE.exec(file)?.[1];
    if (space) unread.add(space);
  }
  return unread;
}
const OFF: ScopeStatus = {status: 'off', lastSynced: null, error: null, restore: {completed: 0, total: 0}, pending: {}};
type SettledState = {registers: Record<string, {v: boolean; t: number}>; exported: SpaceChoices; lastExport: {spaces?: unknown[]} | null};
type SettledStamp = {file: string; dev: bigint; ino: bigint; size: bigint; mtimeNs: bigint};
const sameStamp = (a: SettledStamp, b: SettledStamp) =>
  a.file === b.file && a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeNs === b.mtimeNs;

export function createOrganizationRuntime(deps: OrganizationDeps) {
  const engines = new Map<number, Record<Scope, Engine>>();
  const spacesSettled = new Set<(settled: SpacesSettled) => void>();
  const settledCache = new Map<number, {stamp: SettledStamp; value: SettledState}>();
  const settledInFlight = new Map<number, {stamp: SettledStamp; promise: Promise<SettledState | null>}>();
  const invalidateSettled = (accountId: number) => {
    settledCache.delete(accountId);
    settledInFlight.delete(accountId);
  };

  const statePath = (accountId: number) => path.join(deps.controlRoot(accountId), 'organization-sync.json');
  /** Asks the account's default browser profile: the one bound to the profile folder `Default` when it is connected, else the
   * first. `stamp` is what must not change while it answers (the account as a scope sees it), besides the profile. */
  const ask = async (accountId: number, method: string, params: object, stamp: () => string = () => '') => {
    const held = stamp();
    const connected = deps.profiles(accountId).filter(profile => profile.browserMode === 'default');
    const binding = connected.find(profile => path.basename(deps.profilePath(profile.profileId) ?? '') === 'Default') ?? connected[0];
    if (!binding) throw Object.assign(Error('Organization browser profile is not connected'), {code: 'BROWSER_NOT_READY'});
    const valid = () => stamp() === held && deps.profiles(accountId).some(profile => profile.profileId === binding.profileId && profile.browserMode === 'default');
    if (!valid()) throw Error('Organization profile binding changed');
    const result = await deps.command(method, params, {accountId, profileId: binding.profileId, browserMode: 'default', ...binding.windowId === undefined ? {} : {windowId: binding.windowId}});
    if (!valid()) throw Error('Organization profile binding changed');
    return result;
  };

  const make = (accountId: number): Record<Scope, Engine> => {
    // One head read shared by both scopes; any write drops it.
    let shared: Promise<{revision: string | null; files: {path: string; sha256: string}[]}> | null = null;
    const written = <T>(result: T) => ((shared = null), result);
    const stale = (what: string) => Object.assign(Error(`${what}: the Drive changed first`), {status: 412});
    const drive = {
      head: () => {
        if (!shared) {
          const read = shared = deps.drive.head(accountId).then(head => (head === null || head === 'not-modified' ? {revision: null, files: []} : {revision: head.etag, files: head.files}));
          const settled = () => void (shared === read && (shared = null));
          read.then(settled, settled);
        }
        return shared;
      },
      download: (file: string) => deps.drive.download(accountId, file),
      put: (file: string, bytes: Uint8Array, expected?: string) => deps.drive.upload(accountId, file, bytes, expected).then(taken => {
        written(undefined);
        if (!taken) throw stale(file);
      }, error => { written(undefined); throw error; }),
      delete: (file: string, expected: string) => deps.drive.remove(accountId, file, expected).then(taken => {
        written(undefined);
        if (!taken) throw stale(file);
      }, error => { written(undefined); throw error; }),
    };
    const legacyStatePath = statePath(accountId);
    return Object.fromEntries(SCOPES.map(scope => {
      const identity = () => deps.identity(accountId, scope);
      const command = (method: string, params: object) => ask(accountId, method, params, () => JSON.stringify(identity()));
      const engine = (createOrganizationSync as unknown as (options: object) => Engine)({
        scope, identity, drive,
        statePath: scope === 'spaces' ? legacyStatePath : path.join(deps.controlRoot(accountId), 'organization-settings-sync.json'),
        ...scope === 'settings' ? {legacyStatePath} : {},
        log: deps.log, trace: deps.trace ?? (() => {}), onSettled: () => {
          if (scope === 'spaces') invalidateSettled(accountId);
          deps.onSettled(accountId);
          // The engine settles a failed pass too; only a clean one (synced, or with writes still pending) read the account,
          // less the files it couldn't read.
          const {status, pending} = engine.status();
          if (scope !== 'spaces' || !CLEAN.has(status)) return;
          const settled = {accountId, unread: unreadOf(pending)};
          for (const listener of spacesSettled) listener(settled);
        }, ...deps.write ? {write: deps.write} : {},
        // The settings scope reads no Spaces.
        native: {
          export: async () => scope === 'settings' ? command('Aux.getOrganizationSyncState', {spaceIds: []})
            : {...await command('Aux.getOrganizationSyncState', {}) as object, spaceSync: await deps.spaceChoices(accountId)},
          apply: (params: object) => command('Aux.applyRemoteOrganization', params),
          forgetChoices: (spent: SpaceChoices) => deps.forgetSpaceChoices(accountId, spent),
        },
      });
      return [scope, engine];
    })) as Record<Scope, Engine>;
  };
  const enginesOf = (accountId: number) => {
    let found = engines.get(accountId);
    if (!found) engines.set(accountId, found = make(accountId));
    return found;
  };
  const enabled = (accountId: number) => SCOPES.filter(scope => deps.identity(accountId, scope).enabled);

  return {
    /** Starts the scopes that should run and stops the rest (on sign-in, sign-out, a switch, start-up). */
    reconcile(accountId: number) {
      if (!enabled(accountId).length && !engines.has(accountId)) return;
      const found = enginesOf(accountId);
      for (const scope of SCOPES) {
        if (deps.identity(accountId, scope).enabled) void found[scope].start().catch(error => deps.log('Organization sync unavailable', {code: (error as {code?: string}).code ?? 'SYNC_ERROR'}));
        else found[scope].stop();
      }
    },
    /** The browser said Spaces, pins or bookmarks changed. */
    changed(accountId: number, event: {origin: string}) {
      const found = engines.get(accountId);
      if (found) for (const scope of enabled(accountId)) found[scope].changed(event);
    },
    /** Sync now. */
    async trigger(accountId: number) {
      const active = enabled(accountId);
      if (!active.length) return;
      const found = enginesOf(accountId);
      await Promise.all(active.map(scope => found[scope].trigger()));
    },
    /** Both scopes together, as sync.overview shows organization sync. */
    status(accountId: number) {
      const found = engines.get(accountId);
      const categories = Object.fromEntries(SCOPES.map(scope => [scope, deps.identity(accountId, scope).enabled && found ? found[scope].status() : OFF])) as Record<Scope, ScopeStatus>;
      const active = Object.values(categories).filter(value => value.status !== 'off');
      const status = ['error', 'pending', 'syncing', 'idle'].find(value => active.some(item => item.status === value)) ?? (active.length ? 'synced' : 'off');
      return {
        status, categories, error: active.find(value => value.error)?.error ?? null,
        lastSynced: active.length && active.every(value => typeof value.lastSynced === 'number') ? Math.min(...active.map(value => value.lastSynced as number)) : null,
        restore: {completed: active.reduce((sum, value) => sum + value.restore.completed, 0), total: active.reduce((sum, value) => sum + value.restore.total, 0)},
        pending: Object.fromEntries(SCOPES.flatMap(scope => Object.entries(categories[scope].pending ?? {}).map(([key, value]) => [`${scope}:${key}`, value]))),
      };
    },
    /** Whether the Spaces scope runs for the account (signed in, Sync and its Spaces switch on). */
    syncsSpaces: (accountId: number) => deps.identity(accountId, 'spaces').enabled,
    /** Calls `listener` after each Spaces pass that settled cleanly (synced or pending, never failed): this Mac's Spaces then
     * hold the account's as that pass read them, except those it couldn't read (`unread`). Answers its unsubscribe. */
    onSpacesSettled(listener: (settled: SpacesSettled) => void) {
      spacesSettled.add(listener);
      return () => void spacesSettled.delete(listener);
    },
    /** The account's browser, asked directly, whether or not sync runs: Settings' Spaces export and import, live folders, shared collections. */
    browser: (accountId: number) => ({
      export: () => ask(accountId, 'Aux.getOrganizationSyncState', {}),
      apply: (params: object) => {
        const local = deps.localAccount?.(accountId) === true;
        return ask(accountId, 'Aux.applyRemoteOrganization', local ? {...params, scope: 'local'} : params,
          () => `${deps.localAccount?.(accountId) === true}:${deps.identity(accountId, 'spaces').userId ?? ''}`);
      },
    }),
    /** Runs `action` between the Spaces scope's passes, never during one (Settings' Spaces import), or at once when the
     * account has no engine. */
    exclusive: <R>(accountId: number, action: () => Promise<R>): Promise<R> => engines.get(accountId)?.spaces.exclusive(action) ?? action(),
    /** What the Spaces scope last settled, from its state file: each Space's merged `spaceSync` register, the choices its last
     * accepted export held, and that export (content of groups the browser has not loaded since). Null before a first pass. */
    async settled(accountId: number): Promise<SettledState | null> {
      const file = statePath(accountId);
      const info = await stat(file, {bigint: true}).catch(() => null);
      if (!info) {
        settledCache.delete(accountId);
        return null;
      }
      const stamp: SettledStamp = {file, dev: info.dev, ino: info.ino, size: info.size, mtimeNs: info.mtimeNs};
      const cached = settledCache.get(accountId);
      if (cached && sameStamp(cached.stamp, stamp)) return cached.value;
      const inFlight = settledInFlight.get(accountId);
      if (inFlight && sameStamp(inFlight.stamp, stamp)) return inFlight.promise;
      const entry = {stamp, promise: null as unknown as Promise<SettledState | null>};
      entry.promise = (async (): Promise<SettledState | null> => {
        let saved: {base?: {account?: {spaceSync?: Record<string, {v: boolean; t: number}>}}; lastExport?: {spaceSync?: SpaceChoices; spaces?: unknown[]} | null};
        try { saved = JSON.parse(await readFile(file, 'utf8')); } catch { return null; }
        const value: SettledState = {
          registers: saved.base?.account?.spaceSync ?? {},
          exported: saved.lastExport?.spaceSync ?? {},
          lastExport: saved.lastExport ?? null,
        };
        if (settledInFlight.get(accountId) === entry) settledCache.set(accountId, {stamp, value});
        return value;
      })();
      settledInFlight.set(accountId, entry);
      try { return await entry.promise; } finally {
        if (settledInFlight.get(accountId) === entry) settledInFlight.delete(accountId);
      }
    },
    stop(accountId: number) {
      invalidateSettled(accountId);
      const found = engines.get(accountId);
      if (found) for (const scope of SCOPES) found[scope].stop();
    },
  };
}
