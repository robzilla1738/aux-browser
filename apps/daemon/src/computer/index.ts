// This daemon's Computer Use (computer-use.md): the native bridge, made with its first use, and closed by the
// `computer-use` shutdown stop (2). What the bridge needs of the account (the selected identity, the external owner and the
// productivity guard, 1a) comes from src/auth/external-owner.ts.
import type {Daemon} from '../daemon.ts';
import {externalOwners, productivityGuard, selectedAccountIdentity} from '../auth/external-owner.ts';
import {computerUseFactory, createComputerUseBridge, type ComputerUseBridge} from './bridge.ts';

const bridges = new WeakMap<Daemon, ComputerUseBridge>();
const stopRegistered = new WeakSet<Daemon>();
function ensureComputerUseStop(daemon: Daemon) {
  if (stopRegistered.has(daemon)) return;
  stopRegistered.add(daemon);
  daemon.onStop('computer-use', () => closeComputerUse(daemon));
}

/** The daemon's bridge, made once. */
export function computerUseBridge(daemon: Daemon): ComputerUseBridge {
  ensureComputerUseStop(daemon);
  let bridge = bridges.get(daemon);
  if (!bridge) bridges.set(daemon, bridge = createComputerUseBridge({
    factory: () => computerUseFactory(),
    accounts: daemon.data.accounts as never,
    isInstallationAccount: accountId => daemon.data.accounts.installationAccountId() === accountId,
    selectedIdentity: (accountId, profileId) => selectedAccountIdentity(daemon.data.accounts, externalOwners(daemon.data.accounts), accountId, profileId),
    externalOwner: accountId => {
      const owner = externalOwners(daemon.data.accounts);
      return {suspended: owner.suspended(accountId), epoch: owner.epoch(accountId)};
    },
    guard: (accountId, profileId, controller) => {
      const made = productivityGuard({registry: daemon.data.accounts, owner: externalOwners(daemon.data.accounts), assertOwner: () => daemon.boundary.assertOwner()}, accountId, profileId, controller);
      return {assert: made.assertCurrent, dispose: made.dispose};
    },
  }));
  return bridge;
}

/** The `computer-use` stop: with the factory, every Computer Use process closed. The observer stops first, in this same
 * turn (its timers cancelled, its helper's close begun, so nothing restarts it), then the bridge refuses new processes and
 * closes every live one, the observer's helper with them: the two waits run side by side, not one after the other. */
export async function closeComputerUse(daemon: Daemon): Promise<void> {
  await Promise.all([observers.get(daemon)?.close(), bridges.get(daemon)?.closeAll()]);
}

const observers = new WeakMap<Daemon, import('./observer.ts').ObserverManager>();
export const currentObserver = (daemon: Daemon) => observers.get(daemon);

export async function observerManager(daemon: Daemon, bindings: import('../bindings.ts').Bindings) {
  ensureComputerUseStop(daemon);
  let manager = observers.get(daemon);
  if (manager) return manager;
  const [{createObserverManager}, deps] = await Promise.all([import('./observer.ts'), observerDeps(daemon, bindings)]);
  manager = observers.get(daemon);
  if (manager) return manager;
  manager = createObserverManager(deps);
  observers.set(daemon, manager);
  return manager;
}

/** The manager's dependencies on this daemon: its bridge, stores, settings and capture. */
export async function observerDeps(daemon: Daemon, bindings: import('../bindings.ts').Bindings): Promise<import('./observer.ts').ObserverDeps> {
  const {contextStores, contextLedgerStore} = await import('../context-awareness/stores.ts');
  const stores = contextStores(daemon, bindings), bridge = computerUseBridge(daemon), accounts = daemon.data.accounts;
  const {browserCapture, observerCreated} = await import('../context-awareness/capture-runtime.ts'), captureOf = () => browserCapture(daemon, bindings);
  observerCreated.add(daemon);
  // The ledger store itself (contextStores leaves `ledger` empty for the namespace to make): the recent apps the observer
  // offers, and whether browsing was attended. Without it contextAwareness.pause failed (the host --live-cu run).
  const ledger: {listContextAwarenessRecents(accountId: number, limit?: number): {appName: string; bundleId: string; domains: string[]}[];
    hasRecentAttendedBrowsing(accountId: number, since: number): boolean} = contextLedgerStore(stores, bindings, {});
  const evidence: {clearContextAwarenessAndFrames(accountId: number, target: unknown): Promise<unknown>} = stores.evidence;
  const write: {recordContextAwarenessEvent(accountId: number, input: unknown, options: {shouldCommit(): boolean}): Promise<unknown>;
    recordContextAwarenessSuppression(accountId: number, reason: string, at: number, count: number): void} = stores.write;
  const settings = (accountId: number) => ({
    get: () => bindings.settings(accountId).get('contextAwareness') as never,
    setAsync: (change: (value: never) => never) => bindings.settings(accountId).setAsync('contextAwareness', change as never),
  });
  const RANGES: Record<string, number> = {last_ten_minutes: 600_000, last_hour: 3_600_000};
  return {
    available: () => computerUseFactory() !== null,
    open: accountId => {
      const account = accounts.getAccount(accountId) as {createdAt: number};
      return bridge.process(bridge.identity({id: accountId, createdAt: account.createdAt}));
    },
    currentAccountId: () => accounts.getCurrentAccountId(),
    settings,
    recents: accountId => ledger.listContextAwarenessRecents(accountId),
    record: (accountId, input, shouldCommit) => write.recordContextAwarenessEvent(accountId, input, {shouldCommit}),
    suppression: (accountId, reason, at, count) => write.recordContextAwarenessSuppression(accountId, reason, at, count),
    clear: (accountId, scope) => evidence.clearContextAwarenessAndFrames(accountId, scope === 'all' ? {kind: 'all'} : scope === 'last_day' ? {kind: 'today'} : {kind: 'timeRange', from: Date.now() - RANGES[scope]!, to: Date.now()}),
    clearAppSession: async (accountId, bundleId) => {
      const latest = daemon.data.ledgerSqlite(accountId).prepare('SELECT session_id AS id FROM context_awareness_events WHERE bundle_id = ? AND session_id IS NOT NULL ORDER BY occurred_at DESC LIMIT 1').get(bundleId) as {id?: string} | undefined;
      if (latest?.id) await evidence.clearContextAwarenessAndFrames(accountId, {kind: 'session', sessionId: latest.id});
    },
    attention: (accountId, attention) => {
      const capture = captureOf();
      if (capture?.account() === accountId) capture.reportNativeAttention({bundleId: attention.frontmostBundleId, idleSeconds: attention.inputAgeSeconds});
    },
    browserSignal: (accountId, signal) => {
      const capture = captureOf();
      if (capture?.account() === accountId) void capture.reportNativeBrowserSignal(signal as never).catch(error => daemon.logger.warn('[ContextCapture] A browser signal failed', {error}));
    },
    attendedSince: (accountId, since) => ledger.hasRecentAttendedBrowsing(accountId, since),
    openSettings: async accountId => {
      const bound = Object.values(accounts.getAll().profileAccountBindings).filter(entry => entry.accountId === accountId).map(entry => entry.profileId);
      const connected = daemon.bridge.listConnectedProfiles(accountId, 'default').map(profile => profile.profileId).filter(id => bound.includes(id));
      const helpers = () => { try { return [bridge.identity({id: accountId, createdAt: (accounts.getAccount(accountId) as {createdAt: number}).createdAt}).profileId]; } catch { return []; } };
      const profileId = [...connected, ...helpers(), ...bound][0];
      if (!profileId) return;
      await daemon.bridge.runCommand({method: 'Aux.openProfileUrl', params: {url: `chrome-extension://gokkffaiccpmoeodpmeamcjajcagjmkm/main.html#/u/${accountId}/settings/experiments/context-awareness`}},
        {accountId, profileId, browserMode: 'default'} as never);
    },
    logger: daemon.logger,
  };
}

const macClients = new WeakMap<Daemon, Map<number, unknown>>();
export function macClient(daemon: Daemon, accountId: number, {createMacClient, macViews}: Pick<typeof import('../aux-modules.ts'), 'createMacClient' | 'macViews'>) {
  let clients = macClients.get(daemon);
  if (!clients) macClients.set(daemon, clients = new Map());
  let client = clients.get(accountId);
  if (!client) {
    const bridge = computerUseBridge(daemon);
    client = createMacClient({onRelease: (scope?: string) => macViews.release(accountId, scope), spawn: () => {
      const account = daemon.data.accounts.getAccount(accountId) as {createdAt: number};
      return bridge.process(bridge.identity({id: accountId, createdAt: account.createdAt}), 'actuator');
    }});
    clients.set(accountId, client);
  }
  return client;
}

export async function computerUseAccess(daemon: Daemon, bindings: import('../bindings.ts').Bindings, accountId: number, {setup = false, show = false, request}: {setup?: boolean; show?: boolean; request?: string} = {}) {
  const possible = process.platform === 'darwin' && computerUseFactory() !== null, settings = bindings.settings(accountId);
  const appsOn = () => (settings.get('experimental') as {computerUseApps?: boolean} | undefined)?.computerUseApps === true;
  if (setup && possible && request && !appsOn()) await settings.setAsync('experimental', (value: unknown) => ({...value as object, computerUseApps: true}));
  const modules = await import('../aux-modules.ts');
  const client = possible && (appsOn() || setup) ? macClient(daemon, accountId, modules) : null;
  return modules.readMacAccess(client, {show, ...request ? {request} : {}});
}
