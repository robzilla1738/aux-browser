import {cloudAccount, syncKeys} from '../auth/cloud.ts';
import {ServiceError} from '../auth/service.ts';
import {createSyncNamespace} from '../aux-modules.ts';
import {mkdirSync, readFileSync, renameSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import type {Bindings} from '../bindings.ts';
import {managedProducers} from '../lifecycle/producers.ts';
import {parseWatchCursor, type WatchCursor} from '../open-apps.ts';
import {createFailures} from '../sync/retry.ts';
import type {Daemon} from '../daemon.ts';
import type {Core} from '../trpc/core.ts';
import type {ProcedureRecord} from '../trpc/placeholders.ts';

export const NEEDS_BINDINGS = true;
/** The refusal of an encrypted read or write when this Mac has no sync key to give for the account (it needs recovering). */
export const SYNC_KEY_UNAVAILABLE = 'This Mac has no sync key for this account. Recover it in Settings › Account.';
/** The account's sync key for a Drive or chat-backup seal; the caller wipes it. */
const keyFor = (daemon: Daemon, bindings: Bindings) => async (accountId: number) => {
  const key = await syncKeys(daemon, bindings).key(accountId);
  if (!key) throw new Error(SYNC_KEY_UNAVAILABLE);
  return key;
};
const PASS_DELAY_MS = 2000;
/** A failing account's automatic passes: 2 s after a change, doubling to a minute (as the first restore's own retry, 6.0). */
export const PASS_BACKOFF = {firstMs: PASS_DELAY_MS, capMs: 60_000};

type AgentSync = Awaited<ReturnType<typeof makeAgentSync>>;
const made = new WeakMap<Daemon, Promise<AgentSync>>();
/** Agent file sync for the daemon, made once: its Drive, its passes (one at a time per account) and their triggers. */
export function agentSync(daemon: Daemon, bindings: Bindings): Promise<AgentSync> {
  let runtime = made.get(daemon);
  if (!runtime) made.set(daemon, runtime = makeAgentSync(daemon, bindings));
  return runtime;
}

const drives = new WeakMap<Daemon, Promise<import('../sync/drive.ts').Drive>>();
/** The accounts' encrypted Drive, made once: agent file sync and organization sync share it. */
export function syncDrive(daemon: Daemon, bindings: Bindings) {
  let drive = drives.get(daemon);
  if (!drive) drives.set(daemon, drive = import('../sync/drive.ts').then(({createDrive, tokenGeneration}) => {
    const account = cloudAccount(daemon, bindings), {accounts} = daemon.data;
    return createDrive({
      request: (accountId, method, path, init) => account.authenticatedFetch(accountId, method, path, init),
      identity(accountId) {
        const found = accounts.getAccount(accountId), generation = tokenGeneration(accounts.getSession(accountId)?.accessToken);
        return found?.userId && generation !== undefined ? {userId: found.userId, generation} : undefined;
      },
      key: keyFor(daemon, bindings),
    });
  }));
  return drive;
}

async function makeAgentSync(daemon: Daemon, bindings: Bindings) {
  const [{createAgentFiles}, drive] = await Promise.all([import('../sync/agent-files.ts'), syncDrive(daemon, bindings)]);
  const account = cloudAccount(daemon, bindings), progress = await syncProgress(daemon, bindings);
  const loadManagers = () => import('./models.ts').then(({modelManagers}) => modelManagers(daemon, bindings));
  const experimental = (accountId: number) => (bindings.settings(accountId).get('experimental') ?? {}) as Record<string, unknown>;
  const enabled = (accountId: number) => account.isSignedIn(accountId) && experimental(accountId).sync === true;
  type Key = {type: 'api_key'; key: string; [field: string]: unknown};
  const [{syncProjects, projectRows, snapshotIds, PROJECTS}, {tokenGeneration}] = await Promise.all([import('../sync/projects.ts'), import('../sync/drive.ts')]);
  const projectDeps: import('../sync/projects.ts').ProjectSyncDeps = {
    json: (accountId, method, route, body) => account.authenticated(accountId, method, route, body),
    identity: accountId => {
      const found = daemon.data.accounts.getAccount(accountId), generation = tokenGeneration(daemon.data.accounts.getSession(accountId)?.accessToken);
      return found?.userId && generation !== undefined ? {userId: found.userId, generation} : undefined;
    },
    key: keyFor(daemon, bindings),
    rows: accountId => projectRows(() => daemon.data.stateSqlite(accountId), () => path.join(daemon.data.paths.accountTaskRoot(accountId), 'projects')),
    snapshot: accountId => snapshotIds(daemon.data.driveState(accountId).snapshot(PROJECTS)),
    saveSnapshot: (accountId, ids) => daemon.data.driveState(accountId).saveSnapshot(PROJECTS, ids),
    write: work => daemon.boundary.sync(work),
    // A Project's chats keep syncing as in it while its deletion from elsewhere arrives (sync/chats.ts), and the chats held
    // for Projects that arrived are linked to them.
    chats: {
      holdProject: (accountId, projectId) => chatSync(daemon, bindings).then(chats => chats.holdProject(accountId, projectId)),
      projectsArrived: accountId => chatSync(daemon, bindings).then(chats => chats.relinkProjects(accountId)),
    },
  };
  const {readMemorySpaces} = await import('../sync/memory-files.ts');
  const files = createAgentFiles({
    write: work => daemon.boundary.sync(work), drive, state: accountId => daemon.data.driveState(accountId), taskRoot: daemon.data.paths.accountTaskRoot, enabled,
    projectWorkspaces: accountId => projectDeps.rows(accountId).list(),
    memorySpaces: accountId => readMemorySpaces(daemon.data.paths.accountRoot(accountId)),
    flags: accountId => ({syncMemory: experimental(accountId).syncMemory !== false, syncApiKeys: experimental(accountId).syncApiKeys !== false}),
    remoteData: (accountId, present) => progress.agentRemoteData(accountId, present),
    credentials: {
      apiKeys: async accountId => Object.fromEntries(Object.entries((await loadManagers())(accountId).credentials.getAll()).filter(([, credential]) => (credential as {type?: string}).type === 'api_key')) as Record<string, Key>,
      replace: async (accountId, keys) => (await loadManagers())(accountId).credentials.replaceApiKeysAsync(keys as never),
    },
  });
  let agentTriggers: {refreshProjects(accountId: number): void; snapshotCheckpoint(accountId: number): WatchCursor | undefined; commitCheckpoint(accountId: number, cursor: WatchCursor | undefined): void} | undefined;
  const watchCursorPath = (accountId: number) => path.join(daemon.data.paths.accountRoot(accountId), 'sync', 'agent-watch-cursor.json');
  const watchCheckpoint = {
    read(accountId: number): WatchCursor | undefined {
      try {
        return parseWatchCursor(JSON.parse(readFileSync(watchCursorPath(accountId), 'utf8')));
      } catch {
        return undefined;
      }
    },
    write(accountId: number, cursor: WatchCursor) {
      const file = watchCursorPath(accountId);
      try {
        daemon.boundary.sync(() => {
          mkdirSync(path.dirname(file), {recursive: true});
          const tmp = `${file}.${process.pid}.tmp`;
          writeFileSync(tmp, JSON.stringify(cursor), {mode: 0o600});
          renameSync(tmp, file);
        });
      } catch {
        // Cursor persistence is an optimization; next start falls back to full reconcile.
      }
    },
  };
  // One pass at a time per account; a change during a pass runs another after it.
  const running = new Map<number, Promise<void>>(), again = new Set<number>(), timers = new Map<number, () => void>();
  // Every pass is counted, and logged only when its account starts failing, keeps failing (10, 100, … tries) or recovers.
  const failures = createFailures({name: '[AgentSync] Pass', backoff: PASS_BACKOFF, warn: (message, fields) => daemon.logger.warn(message, fields), info: (message, fields) => daemon.logger.info(message, fields)});
  const pass = (accountId: number, {push = true}: {push?: boolean} = {}): Promise<void> => {
    const current = running.get(accountId);
    if (current) {
      again.add(accountId);
      return current;
    }
    const projectsOn = () => enabled(accountId) && experimental(accountId).syncMemory !== false;
    let watchCursor: WatchCursor | undefined;
    const work = managedProducers(daemon).settled(() => tracked(progress, accountId, 'agent', async () => {
      try {
        if (projectsOn()) await syncProjects(projectDeps, accountId, {push, isCurrent: projectsOn});
      } finally {
        agentTriggers?.refreshProjects(accountId);
      }
      if (!push) return files.pull(accountId);
      watchCursor = agentTriggers?.snapshotCheckpoint(accountId);
      await files.pass(accountId);
      const remaining = await drive.migrate(accountId).catch(error => (daemon.logger.warn('[AgentSync] Drive names not yet migrated', {accountId, error: (error as Error).message}), 0));
      if (remaining > 0) again.add(accountId);
    }, () => enabled(accountId))).then(
      () => {
        failures.succeeded(String(accountId), {accountId});
        if (push && watchCursor) agentTriggers?.commitCheckpoint(accountId, watchCursor);
      },
      error => {
        failures.failed(String(accountId), (error as Error).message, {accountId});
        throw error;
      },
    ).finally(() => {
      running.delete(accountId);
      if (again.delete(accountId)) schedule(accountId, 0);
    });
    running.set(accountId, work);
    return work;
  };
  /** A change's pass after `ms`; while the account is failing, after its back-off, which a newer change does not restart.
   * Sync now and the event poll call `pass` itself, at once. */
  const schedule = (accountId: number, ms = PASS_DELAY_MS) => {
    if (!enabled(accountId) || managedProducers(daemon).closing) return;
    const wait = failures.wait(String(accountId));
    if (wait && timers.has(accountId)) return;
    timers.get(accountId)?.();
    timers.set(accountId, managedProducers(daemon).timer(() => {
      timers.delete(accountId);
      pass(accountId).catch(() => {});
    }, Math.max(ms, wait)));
  };
  return {
    files, enabled, pass,
    start() {
      for (const {id} of daemon.data.accounts.getAll().accounts) if (enabled(id)) void pass(id, {push: false}).catch(() => {});
      managedProducers(daemon).subscribe<[number, string]>(listener => bindings.onAgentFileChange((accountId, change) => listener([accountId, change])), ([accountId]) => schedule(accountId));
      const routineFailures = createFailures({name: '[RoutineSync] Push', backoff: PASS_BACKOFF, warn: (message, fields) => daemon.logger.warn(message, fields), info: (message, fields) => daemon.logger.info(message, fields)});
      void Promise.all([import('../sync/agent-triggers.ts'), import('./routines.ts')]).then(([{startAgentTriggers}, {routineSync}]) => {
        agentTriggers = startAgentTriggers({
          producers: managedProducers(daemon), accounts: () => daemon.data.accounts.getAll().accounts.map(({id}) => id), enabled,
          taskRoot: daemon.data.paths.accountTaskRoot, schedule, checkpoint: watchCheckpoint,
          projectWorkspaces: accountId => experimental(accountId).syncMemory !== false ? projectDeps.rows(accountId).list() : [],
          warn: (message, fields) => daemon.logger.warn(message, fields),
          records: accountId => Promise.all([
            managedProducers(daemon).settled(() => routineSync(daemon, bindings).syncRoutines(accountId, () => enabled(accountId), true)).then(
              () => routineFailures.succeeded(String(accountId), {accountId}),
              error => void routineFailures.failed(String(accountId), (error as Error).message, {accountId})),
            // A chat whose backup failed (the network was down) is sent again.
            chatSync(daemon, bindings).then(chats => chats.retryUnsent(accountId)),
          ]),
        });
      }).catch(error => daemon.logger.warn('[AgentSync] The agent file triggers did not start', {error: (error as Error).message}));
    },
    /** The account's sync key arrived (recovered with its words): a pass now, without the back-off its refusals built up. */
    resume(accountId: number) {
      failures.signal(key => key === String(accountId));
      return enabled(accountId) ? pass(accountId) : Promise.resolve();
    },
    stop(accountId: number) {
      timers.get(accountId)?.();
      timers.delete(accountId);
      again.delete(accountId);
      agentTriggers?.refreshProjects(accountId);
      // Its next pass (after signing in again) goes without the back-off.
      failures.signal(key => key === String(accountId));
    },
  };
}

export async function resumeWithKey(daemon: Daemon, bindings: Bindings, accountId: number) {
  const [{resumeWithKey: resume}, runtime, chats, organization, progress] = await Promise.all([import('../sync/resume.ts'), agentSync(daemon, bindings), chatSync(daemon, bindings), organizationSync(daemon, bindings), syncProgress(daemon, bindings)]);
  const producers = managedProducers(daemon);
  await resume({
    restore: () => progress.resumeFirstRestore(accountId),
    phases: {
      agent: () => runtime.resume(accountId),
      chats: () => producers.settled(() => chats.discover(accountId, true)),
      organization: () => producers.settled(() => organization.trigger(accountId)),
    },
    reconcile: () => progress.reconcile(accountId),
    warn: (phase, error) => daemon.logger.warn('[Sync] A phase did not resume with the recovered key', {accountId, phase, error: (error as Error).message}),
  });
}

/** Chat sync with its discovery tracked as the chats phase's pass, and sync now's discovery. */
type DaemonChatSync = import('../sync/chats.ts').ChatSync & {discoverNow(accountId: number): Promise<void>};
const chatRuntimes = new WeakMap<Daemon, Promise<DaemonChatSync>>();
export function chatSync(daemon: Daemon, bindings: Bindings) {
  let runtime = chatRuntimes.get(daemon);
  if (!runtime) chatRuntimes.set(daemon, runtime = (async () => {
    const [{createChatSync, MAX_BLOB_BYTES, syncFolderOf}, {chatSyncStore}, {tokenGeneration}, {readStoredAttachment}, {sealingPeers}, {SEALING_LEVEL}] = await Promise.all([
      import('../sync/chats.ts'), import('./chat-stores.ts'), import('../sync/drive.ts'), import('../data/attachments.ts'), import('../sync/sealing-peers.ts'),
      import('../sync/attachment-crypto.ts'),
    ]);
    const account = cloudAccount(daemon, bindings), {accounts, paths} = daemon.data, progress = await syncProgress(daemon, bindings);
    const experimental = (accountId: number) => (bindings.settings(accountId).get('experimental') ?? {}) as Record<string, unknown>;
    /** Whom the account's chats sync for, with sync and Chats on and the account active; whatever they are, with `paused`. */
    const ownerOf = (accountId: number, paused = false) => {
      const flags = experimental(accountId);
      if (!paused && (!account.isSignedIn(accountId) || flags.sync !== true || flags.syncChats === false)) return null;
      const userId = accounts.getAccount(accountId)?.userId, generation = tokenGeneration(accounts.getSession(accountId)?.accessToken);
      return userId && generation !== undefined ? {identity: `${userId}:${generation}`, userId, generation} : null;
    };
    const owner = (accountId: number) => ownerOf(accountId);
    // LEGACY: whether every other Mac of the account seals (chats.ts `readableRetired`), asked again on its devices event.
    const peers = sealingPeers({ask: accountId => account.authenticated<{othersSeal?: unknown} | null>(accountId, 'GET', `/auth/devices/sealing?level=${SEALING_LEVEL}`)});
    const sync = createChatSync({
      // Discovery reports the cloud's chats and each one handled: the restore's "<completed> of <total>".
      progress,
      store: chatSyncStore(daemon, bindings),
      // Every file chat sync writes goes through the write boundary.
      write: work => daemon.boundary.sync(work),
      owner,
      // A deletion while sync or Chats is off, or the account paused, is sent once they are on again for the same owner.
      pausedOwner: accountId => ownerOf(accountId, true),
      transfer(accountId) {
        const found = accounts.getAccount(accountId);
        return found?.userId && accounts.getSession(accountId) ? JSON.stringify([accountId, found.incarnationId, found.userId, found.createdAt]) : null;
      },
      key: keyFor(daemon, bindings),
      request: (accountId, method, path, init) => account.authenticatedFetch(accountId, method, path, init as import('../auth/cloud-account.ts').FetchInit),
      syncDir: accountId => syncFolderOf(paths.accountRoot(accountId)),
      readAttachment: (accountId, chatId, file) => readStoredAttachment(path.join(paths.accountTaskRoot(accountId), 'sessions', chatId), file, MAX_BLOB_BYTES),
      readableRetired: accountId => peers.othersSeal(accountId),
      log: (message, fields) => daemon.logger.info(message, fields),
    });
    const producers = managedProducers(daemon);
    producers.subscribe<{data?: {accountId?: number}}>(listener => daemon.bus.on('devices:updated' as never, listener as never), ({data}) => {
      if (data?.accountId !== undefined) peers.changed(data.accountId);
    });
    type Changed = {accountId?: number; sessionId?: string};
    for (const event of ['session:created', 'session:updated', 'message:added']) producers.subscribe<{data?: Changed}>(listener => daemon.bus.on(event, listener as never), ({data}) => {
      if (data?.accountId !== undefined && data.sessionId) sync.queueBackup(data.accountId, data.sessionId);
    });
    producers.subscribe<{data?: Changed}>(listener => daemon.bus.on('session:deleted', listener as never), ({data}) => {
      if (data?.accountId !== undefined && data.sessionId) sync.queueDelete(data.accountId, data.sessionId);
    });
    // A discovery is the chats phase's pass (progress.ts), whoever starts it: the event poll, sync now, the chats being listed.
    const {discoveries} = await import('../sync/progress.ts');
    const runs = discoveries((accountId, retry) => tracked(progress, accountId, 'chats', () => sync.discover(accountId, retry)));
    const discover = (accountId: number, retry = false) => owner(accountId) ? runs.discover(accountId, retry) : Promise.resolve();
    const enabled = new Map(accounts.allAccountIds().flatMap(id => {
      const current = owner(id);
      return current ? [[id, current.identity] as const] : [];
    }));
    // Chat sync starting for an owner (a sign-in, a new key generation, sync or Chats switched on): a discovery, which checks
    // every chat for a backup owed, as changes made while it was off sent none.
    const ownerChanged = (id: number) => {
      const identity = owner(id)?.identity;
      if (!identity) { enabled.delete(id); return; }
      if (enabled.get(id) === identity) return;
      enabled.set(id, identity);
      sync.sweepNext(id);
      // Discovery admits each write separately. A service refusal after sign-out or a lost connection is a settled result.
      void producers.settled(async () => {
        await runs.active(id)?.catch(() => {});
        if (!producers.closing && owner(id)?.identity === identity) await discover(id);
      }).catch(error => {
        if (!producers.closing && owner(id)?.identity === identity) daemon.logger.warn('[ChatSync] Discovery failed', {accountId: id, error});
      });
    };
    // The account changing (the registry's reconcile), or its sync switches (settings.set sends no reconcile).
    producers.subscribe<[number, string]>(listener => bindings.onAgentFileChange((id, change) => listener([id, change])), ([id, change]) => change === 'reconcile' && ownerChanged(id));
    producers.subscribe<{data?: {accountId?: number; key?: string}}>(listener => daemon.bus.on('settings:changed', listener as never), ({data}) => {
      if (data?.key === 'experimental' && data.accountId !== undefined) ownerChanged(data.accountId);
    });
    // Rewind on a chat runs any checkpoint move a crash left for it first (code-checkpoints.mjs `rewindFor`).
    (globalThis as {__auxSettleCheckpointMoves?: (accountId: number, id: string) => Promise<boolean>}).__auxSettleCheckpointMoves = (accountId, id) => sync.settleMoves(accountId, id);
    const {discoverNow} = await import('../sync/progress.ts');
    return {...sync, discover,
      startDiscovery: (accountId: number) => sync.startDiscovery(accountId, () => discover(accountId)),
      discoverNow: (accountId: number) => discoverNow(progress, accountId, () => discover(accountId, true))};
  })());
  return runtime;
}

/** Restores attachments on first read from either the desktop file routes or the phone stream. */
export async function restoreChatAttachment(daemon: Daemon, bindings: Bindings, accountId: number,
  chat: {id: string; incognito?: boolean; ephemeral?: boolean}, relative: string) {
  const sync = await chatSync(daemon, bindings);
  const root = path.join(daemon.data.paths.accountTaskRoot(accountId), 'sessions', chat.id);
  return sync.restoreAttachment(accountId, chat, relative, async file =>
    (await import('../data/attachments.ts')).writeRestoredAttachment(root, file, work => daemon.boundary.awaited(work)));
}

type OrganizationRuntime = ReturnType<typeof import('../sync/organization.ts').createOrganizationRuntime>;
type SpaceSyncChoices = ReturnType<typeof import('../sync/space-sync-choices.ts').createSpaceSyncChoices>;
const choices = new WeakMap<Daemon, Promise<SpaceSyncChoices>>();
/** The per-Space sync choices made on this Mac (sync/space-sync-choices.ts), made once; written inside the write boundary. */
export function spaceSyncChoices(daemon: Daemon) {
  let made = choices.get(daemon);
  if (!made) choices.set(daemon, made = import('../sync/space-sync-choices.ts').then(({createSpaceSyncChoices}) =>
    createSpaceSyncChoices({controlRoot: daemon.data.paths.accountRoot, write: work => daemon.boundary.awaited(work)})));
  return made;
}
const organizations = new WeakMap<Daemon, Promise<OrganizationRuntime>>();
const SCOPE_SWITCH = {spaces: 'syncSpaces', settings: 'syncSettings'} as const;
export function organizationSync(daemon: Daemon, bindings: Bindings) {
  let runtime = organizations.get(daemon);
  if (!runtime) organizations.set(daemon, runtime = (async () => {
    const [{createOrganizationRuntime}, {tokenGeneration}, drive, spaces] = await Promise.all([import('../sync/organization.ts'), import('../sync/drive.ts'), syncDrive(daemon, bindings), spaceSyncChoices(daemon)]);
    const account = cloudAccount(daemon, bindings), {accounts, paths} = daemon.data;
    const experimental = (accountId: number) => (bindings.settings(accountId).get('experimental') ?? {}) as Record<string, unknown>;
    return createOrganizationRuntime({
      drive,
      identity(accountId, scope) {
        const found = accounts.getAccount(accountId), generation = tokenGeneration(accounts.getSession(accountId)?.accessToken);
        const enabled = account.isSignedIn(accountId) && experimental(accountId).sync === true && experimental(accountId)[SCOPE_SWITCH[scope]] !== false && !!found?.userId && generation !== undefined;
        return {...found?.userId ? {userId: found.userId} : {}, ...found ? {createdAt: new Date(found.createdAt).toISOString()} : {}, ...generation !== undefined ? {generation} : {}, enabled};
      },
      localAccount: accountId => accounts.getAccount(accountId)?.mode === 'local',
      profiles: accountId => daemon.bridge.listConnectedProfiles(accountId, 'default'),
      profilePath(profileId) {
        const all = accounts.getAll();
        return all.profileAccountBindings[profileId]?.profilePath ?? all.profileBindings[profileId]?.profilePath;
      },
      command: (method, params, route) => daemon.bridge.runCommand({method, params}, route),
      controlRoot: paths.accountRoot,
      spaceChoices: accountId => spaces.read(accountId),
      forgetSpaceChoices: (accountId, spent) => spaces.forget(accountId, spent),
      onSettled: accountId => void syncProgress(daemon, bindings).then(progress => progress.reconcile(accountId)),
      write: work => daemon.boundary.awaited(work),
      log: (message, fields) => daemon.logger.info(`[OrganizationSync] ${message}`, fields),
    });
  })());
  return runtime;
}

export async function startOrganizationSync(daemon: Daemon, bindings: Bindings) {
  const [organization, progress] = await Promise.all([organizationSync(daemon, bindings), syncProgress(daemon, bindings)]), producers = managedProducers(daemon), {accounts} = daemon.data;
  const reconcile = (accountId: number) => {
    organization.reconcile(accountId);
    progress.reconcile(accountId);
  };
  for (const {id} of accounts.getAll().accounts) reconcile(id);
  producers.subscribe<[number, string]>(listener => bindings.onAgentFileChange((accountId, change) => listener([accountId, change])), ([accountId, change]) => change === 'reconcile' && reconcile(accountId));
  if (daemon.bridge.onConnect) producers.subscribe<{accountId: number}>(listener => daemon.bridge.onConnect!(listener), ({accountId}) => progress.reconcile(accountId));
  const shapeOf = (id: number) => {
    const found = accounts.getAccount(id);
    // Sign-in activates the account before saving its session. That second registry event is when
    // the organization scopes can start; token refreshes with an existing session need no restart.
    return JSON.stringify([found?.mode, found?.authStatus, found?.userId, !!accounts.getSession(id)]);
  };
  const seen = new Map(accounts.allAccountIds().map(id => [id, shapeOf(id)]));
  producers.subscribe<number[]>(listener => accounts.onChange(listener), ids => {
    for (const id of ids) {
      const now = shapeOf(id);
      if (seen.get(id) === now) continue;
      seen.set(id, now);
      bindings.notifyAgentFileChange(id, 'reconcile');
    }
  });
  producers.subscribe<import('../bridge.ts').OrganizationSyncChanged>(listener => daemon.bridge.onOrganizationSyncChanged(listener), ({event, connection}) => organization.changed(connection.accountId, event));
}

const progressRuntimes = new WeakMap<Daemon, Promise<import('../sync/progress.ts').SyncProgress>>();
export function syncProgress(daemon: Daemon, bindings: Bindings) {
  let runtime = progressRuntimes.get(daemon);
  if (!runtime) progressRuntimes.set(daemon, runtime = (async () => {
    const [{createSyncProgress}, {tokenGeneration}] = await Promise.all([import('../sync/progress.ts'), import('../sync/drive.ts')]);
    const account = cloudAccount(daemon, bindings), {accounts, paths} = daemon.data, producers = managedProducers(daemon), organization = await organizationSync(daemon, bindings);
    const experimental = (accountId: number) => (bindings.settings(accountId).get('experimental') ?? {}) as Record<string, unknown>;
    return createSyncProgress({
      owner(accountId) {
        if (!account.isSignedIn(accountId)) return null;
        const userId = accounts.getAccount(accountId)?.userId, generation = tokenGeneration(accounts.getSession(accountId)?.accessToken);
        return userId && generation !== undefined ? `${userId}:${generation}` : null;
      },
      restoreIdentity(accountId) {
        const found = accounts.getAccount(accountId), session = accounts.getSession(accountId);
        if (!account.isSignedIn(accountId) || !found?.userId || !session) return null;
        return JSON.stringify([accountId, found.userId, found.createdAt, tokenGeneration(session.accessToken) ?? null]);
      },
      syncEnabled: accountId => account.isSignedIn(accountId) && experimental(accountId).sync === true,
      flags: accountId => experimental(accountId),
      conflicts: accountId => daemon.data.driveState(accountId).conflicts().length,
      controlRoot: paths.accountRoot,
      // One organization runtime with sync.overview's (6.0); the sidebar card goes to each connected default profile.
      organization: accountId => organization.status(accountId),
      profiles: accountId => daemon.bridge.listConnectedProfiles(accountId, 'default').map(({profileId, connectionId, browserMode}) => ({profileId, connectionId, browserMode})),
      command: (params, route) => daemon.bridge.runCommand(params as never, route as never),
      closing: () => producers.closing || daemon.shuttingDown,
      run: work => producers.run(work),
      write: work => daemon.boundary.sync(work),
      log: (message, fields) => daemon.logger.info(`[Sync] ${message}`, fields),
    });
  })());
  return runtime;
}

/** `run` as the phase's tracked pass, or plainly when the phase is off for the account (nothing to report). */
function tracked(progress: import('../sync/progress.ts').SyncProgress, accountId: number, phase: 'agent' | 'chats', run: () => Promise<unknown>, allowed?: () => boolean): Promise<void> {
  return progress.progress(accountId)[phase].status === 'off' ? run().then(() => {}) : progress.track(accountId, phase, run, allowed);
}

export async function create(core: Core, daemon: Daemon, bindings: Bindings): Promise<ProcedureRecord> {
  const account = cloudAccount(daemon, bindings), runtime = await agentSync(daemon, bindings), progress = await syncProgress(daemon, bindings), organization = await organizationSync(daemon, bindings);
  const isSyncEnabled = (accountId: number) => account.isSignedIn(accountId) && (bindings.settings(accountId).get('experimental') as {sync?: boolean} | undefined)?.sync === true;
  const {createTrigger} = await import('../sync/trigger.ts');
  const trigger = createTrigger({
    isSyncEnabled, flags: accountId => (bindings.settings(accountId).get('experimental') ?? {}) as {syncMemory?: boolean; syncSettings?: boolean},
    get: (accountId, route) => account.authenticated(accountId, 'GET', route),
    // 404: no remote copy yet.
    head: accountId => account.authenticated(accountId, 'GET', '/drive/head').catch(error => {
      if (error instanceof ServiceError && error.status === 404) return null;
      throw error;
    }),
    registered: (devices, accountId) => account.deviceRegistration(devices, accountId),
    agentPass: accountId => runtime.pass(accountId), discoverChats: async accountId => (await chatSync(daemon, bindings)).discoverNow(accountId), organization,
  });
  // drive.db is made the first time sync touches the account: an account with sync off has none to read.
  const meta = (accountId: number) => {
    if (!isSyncEnabled(accountId)) return {etag: null, files: []};
    const {etag, liveSet} = daemon.data.driveState(accountId).meta();
    return {etag, files: liveSet};
  };
  const conflicts = (accountId: number) => isSyncEnabled(accountId) ? daemon.data.driveState(accountId).conflicts() : [];
  return createSyncNamespace({
    accountProcedure: core.accountProcedure,
    sync: {
      isSyncEnabled, trigger, loadAgentFileSyncMeta: meta, listAgentFileConflicts: conflicts, oversizedAgentFiles: runtime.files.oversized, agentFileLimit: runtime.files.maxFileBytes,
      progress: (accountId: number) => progress.progress(accountId),
      firstRestore: (accountId: number) => progress.firstRestoreStatus(accountId),
      // Both write (the Drive's bookkeeping, a chosen file): inside the write boundary, as a pass is (managed producers).
      removeSyncedApiKeys: (accountId: number) => daemon.boundary.awaited(() => runtime.files.removeSyncedApiKeys(accountId)),
      resolveAgentFileConflict: (accountId: number, file: string, choice: 'local' | 'remote' | 'edited', content?: string) =>
        daemon.boundary.awaited(() => runtime.files.resolveConflict(accountId, file, choice, content)),
    },
    organizationSync: {status: async (accountId: number) => organization.status(accountId)},
  }) as ProcedureRecord;
}
