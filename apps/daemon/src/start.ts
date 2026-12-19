import type {KeyObject} from 'node:crypto';
import {getRequestListener} from '@hono/node-server';
import {createServer, type Server} from 'node:http';
import type {AddressInfo} from 'node:net';
import {existsSync} from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {createAuthority, signedChallengeBytes, type ProofSigner} from './auth/authority.ts';
import {anyOf, cached, fileKeys, staticKeys, type InstallationKeySource, type TokenKeySource} from './auth/keys.ts';
import {noBridge, type ExtensionBridge} from './bridge.ts';
import {createLiveBridge} from './browser/live-bridge.ts';
import {createEventBus} from './bus.ts';
import {ConfigError, type Config} from './config.ts';
import {STOP_LABELS, type Daemon} from './daemon.ts';
import {createDataLayer} from './data/index.ts';
import {lazyLoads} from './lazy.ts';
import {createLogger, type Logger} from './log.ts';
import {createRuns} from './runs.ts';
import {createApp} from './server/app.ts';
import {createWriteBoundary, nativeBroker} from './boundary.ts';
import {connect} from './data/sqlite.ts';
import {nativeBinding, nativeFunction} from './native.ts';
import {nativeInstallationIdentityKeys, nativeInstallationKeys, nativeRun, nativeTokenKey} from './native-host.ts';
import {ensureInstallationKey} from './startup/installation.ts';
import {holdFetchUntilHttp1} from './http-client.ts';
import {configureServiceChannel} from './auth/service-fetch.ts';
import {accountBootstrap} from './startup/accounts.ts';
import {registerChannelAccountStep} from './channels/start-step.ts';
import {registerCoreAccountSteps} from './startup/core-steps.ts';
import {registerSyncAccountSteps} from './sync/startup-steps.ts';
import {builtinSkillsSource} from './skills/builtin-copy.ts';
import {ROUTES, SOCKETS, type RouteHandler, type RouteServices, type SocketRoute} from './routes/index.ts';
import {eventSocket} from './server/event-socket.ts';
import {createSockets, type Sockets} from './server/sockets.ts';
import {migrateHome} from './data/private-folder.ts';
import {takeOver, type TakeoverOptions} from './server/takeover.ts';
import {consoleWrite} from './stdio.ts';

export const SHUTDOWN_BUDGET_MS = 15_000, STALL_MS = 180_000;
/** The exit status of a shutdown that ran out of time: a temporary failure, which tells the native host it was not clean. */
export const EXIT_UNCLEAN = 75;

/** Another daemon of the same or a newer version holds the port and stays: this one exits 0. */
export class KeptExistingDaemon extends Error {
  override name = 'KeptExistingDaemon';
}

export interface StartOptions {
  /** Explicit transport for an embedded daemon; the product uses its patched HTTP client. */
  httpFetch?: typeof fetch;
  /** The post-quantum service roots in place of the build's (packages/service-channel/roots.ts), for an embedded daemon
   * that talks to a stand-in service; the product always uses the build's. */
  serviceTrust?: readonly import('../../../packages/service-channel/trust.ts').TrustRecord[];
  logger?: Logger;
  /** The installation's public keys (the native key helper in the product; the configuration's otherwise). */
  keys?: InstallationKeySource;
  /** The secret session tokens are signed with (derived from the device key in the product). */
  tokenKey?: TokenKeySource;
  /** The extension bridge; Aux's live one (browser/live-bridge.ts) when not given. */
  bridge?: ExtensionBridge;
  /** Starts a program for the daemon (Aux's supervised launcher in the product); a direct start when not given. */
  launcher?: import('./tools/shell.ts').Launcher;
  /** The Mac's native selected sessions, for REPL admission (the native host's `captureSelectedBuiltinSession`). */
  selectedSessions?: import('./daemon.ts').SelectedSessions;
  /** The memory index helper's program and model folder (see `Daemon.memoryHelper`). */
  memoryHelper?: {executable: string; modelDir: string};
  /** In place of Aux's agent-CLI detection, which asks the account's login shell and the install folders whatever the
   * environment says: a harness that must find no CLI passes one that finds none. */
  detectAgentClis?: (options: object) => Promise<unknown>;
  /** SSH Projects: in place of `/usr/bin/ssh`, a client with its own config and known hosts (a harness never uses the person's). */
  sshBinary?: string;
  /** The browser's own DevTools connection: its host and the installation key's signer (the native host's). */
  browser?: import('./browser/browser-cdp.ts').BrowserCdpOptions;
  /** Tests with no browser: how long a command waits for its profile's extension to connect (8 s in the product), so one
   * that never comes fails at once, as it does in the product once that wait is over. */
  bridgeConnectTimeoutMs?: number;
  /** Work that must finish before the daemon reports ready. */
  beforeReady?: (daemon: Daemon) => void | Promise<void>;
  /** Ends the process: the shutdown budget (75) and the stall timer (1) call it. Without it they only log. */
  exit?: (status: number) => void;
  /** Where the shutdown's stage lines go; stderr by default (the file logger is itself being closed). */
  stageLog?: (line: string) => void;
  /** Where the built-in skills are (tests); the bundle's `static/skills/builtin` beside the entry otherwise. */
  builtinSkills?: string;
  /** Tests: no tab reconciliation on a profile's first connect, so a test's fake extension sees only its own commands. */
  tabReconciliation?: boolean;
  contextAwarenessPasses?: boolean;
  /** Tests: the write boundary's stand-in broker when there is no native binding (never in the product). */
  nativeStandIn?: boolean;
  /** Signs the daemon's proof of itself (the native host's installation key in the product; a test's own key). */
  prove?: ProofSigner;
  /** For the takeover when the port is taken. */
  takeover?: Pick<TakeoverOptions, 'signChallenge' | 'identify' | 'signal' | 'pace'>;
  shutdownBudgetMs?: number;
}

export interface RunningDaemon {
  daemon: Daemon;
  sockets: Sockets;
  /** The tRPC root, loading it if nothing has yet. */
  api(): Promise<import('./trpc/api.ts').Api>;
  /** Serves one of the contract's plain routes that nothing serves yet. */
  route: ReturnType<typeof createApp>['route'];
  /** The contract's plain routes this daemon serves itself, as "METHOD /path". WebSocket paths count once claimed. */
  builtRoutes(): Promise<string[]>;
  /** Milliseconds from process start to listening and to ready. */
  timings: {listeningMs: number; readyMs: number};
  /** Resolves once the daemon has shut down cleanly. */
  closed: Promise<void>;
  /** The HTTP server, which also closes after a producer refuses to stop. */
  server: Server;
  /** Resolves once `daemon.lifecycle` is built (after ready; never if shutdown began first); rejects when it could not start. */
  lifecycle: Promise<void>;
}

export async function startDaemon(config: Config, options: StartOptions = {}): Promise<RunningDaemon> {
  const native = nativeBinding(), hostCommand = nativeRun(native);
  const print = options.stageLog ?? ((line: string) => consoleWrite(process.stderr, `${line}\n`));
  // A shutdown stage, on stderr and in this launch's run log once it is open (src/startup/run-log.ts), with its time.
  let runLog: import('./startup/run-log.ts').RunLog | undefined;
  const stage = (text: string) => { print(`[Aux shutdown stage] ${text}`); runLog?.(text); };
  const broker = nativeBroker(native);
  if (!broker && !options.nativeStandIn && process.env.AUX_NATIVE_STAND_IN !== '1') throw new ConfigError('AUX_BROKER_NATIVE_UNAVAILABLE');
  const boundary = createWriteBoundary({native: broker, diagnostic: (label, counts) => stage(`${label} ${JSON.stringify(counts)}`)});
  for (const home of [config.controlHome, config.taskHome]) migrateHome(home, work => boundary.sync(work));
  const logger = options.logger ?? createLogger({directory: config.logToFile ? path.join(config.controlHome, 'logs') : undefined, boundary});
  const keys = options.keys ?? cached(hostCommand ? nativeInstallationKeys(hostCommand) : anyOf(staticKeys(config.installationPublicKeys), fileKeys(config.installationPublicKeyFiles)));
  const tokenKey = options.tokenKey ?? (hostCommand ? nativeTokenKey(hostCommand) : undefined);
  // The daemon's proof of itself to a client or a starting daemon (auth/authority.ts): the installation key's signature,
  // through the native host's `cdp-sign`, by the daemon that owns the home. Outside Aux there is no key and no proof.
  const prove: ProofSigner | undefined = options.prove ?? (hostCommand ? async bytes => (await import('./browser/installation-signer.ts'))
    .nativeCdpSigner(hostCommand, {assertOwner: () => boundary.assertOwner()})(bytes.toString('base64')) : undefined);
  // The browser's own DevTools connection signs its challenge with the installation key: the native host's `cdp-sign`
  // inside Aux (the product passes no `browser` option). Without it Computer Use's handshake, profile windows and
  // Context Awareness's captures cannot reach the browser, and a chat is offered no browser_ tools. Loaded with its first use.
  const browserSign = options.browser?.sign ?? (hostCommand ? async (challenge: string) => (await import('./browser/installation-signer.ts'))
    .nativeCdpSigner(hostCommand, {assertOwner: () => boundary.assertOwner(), logger})(challenge) : undefined);
  const browser = {host: config.browserCdpHost, ...options.browser, sign: browserSign};
  // 2.1 step 3: load the patched HTTP/1 pool when an outbound request needs it.
  holdFetchUntilHttp1(options.httpFetch);
  const stops: {label: string; stop: () => void | Promise<void>}[] = [];
  const starters: {label: string; start: () => unknown}[] = [];
  let apiLoader: () => Promise<import('./trpc/api.ts').Api> = () => Promise.reject(new Error('The API is not built yet'));
  const begin = ({label, start}: {label: string; start: () => unknown}) => {
    if (daemon.shuttingDown) return;
    void (async () => start())().catch(error => logger.warn(`[Bootstrap] ${label} could not start`, {error}));
  };
  let server: Server | undefined, sockets: Sockets | undefined, stopping: Promise<void> | undefined, bootstrap: Promise<void> = Promise.resolve(), stall: NodeJS.Timeout | undefined;
  const deferredTimers = new Set<NodeJS.Timeout>();
  let whenIdle: () => Promise<void> = () => Promise.resolve(), abortRequests = () => {};
  const recoveries = new Map<number, {promise: Promise<void>; resolve(): void}>(), recoveredAccounts = new Set<number>();
  let allRecovered = false;
  const recoveryOf = (accountId: number) => {
    let entry = recoveries.get(accountId);
    if (!entry) {
      let resolve!: () => void;
      const promise = new Promise<void>(done => { resolve = done; });
      recoveries.set(accountId, entry = {promise, resolve});
    }
    return entry;
  };
  const shutdownBegun = () => daemon.shuttingDown;
  let closed!: () => void;
  const closedPromise = new Promise<void>(resolve => { closed = resolve; });

  const daemon: Daemon = {
    config, logger, boundary,
    progress: event => runLog?.progress(event),
    data: createDataLayer({controlHome: config.controlHome, taskHome: config.taskHome}, {logger, openDatabase: file => boundary.database(() => connect(file)), write: work => boundary.sync(work), writeAsync: work => boundary.awaited(work), noteUntracked: () => boundary.noteUntracked()}),
    authority: createAuthority({keys, prove, ...(tokenKey ? {tokenKey} : {})}),
    bus: createEventBus(),
    runs: createRuns(config.runCapacity),
    bridge: options.bridge ?? noBridge,
    launcher: options.launcher,
    selectedSessions: options.selectedSessions ?? (native ? {capture(accountId, chatId, identity) {
      const scope = boundary.captureSelectedBuiltinSession(accountId, chatId, Buffer.from(JSON.stringify(identity))) as {assertCurrent(): void; taskSessionPath: string; close(): Promise<void>}
        & import('./repl/files.ts').NativeFileScope;
      return {assertCurrent: () => scope.assertCurrent(), get taskDir() { return scope.taskSessionPath; }, files: scope, close: () => scope.close()};
    }} : undefined),
    detectAgentClis: options.detectAgentClis,
    sshBinary: options.sshBinary,
    memoryHelper: options.memoryHelper,
    signWithInstallationKey: browser.sign,
    browserHost: browser.host,
    computerUse: {moduleRoot: path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../vendor/aux-daemon')},
    startedAt: new Date(),
    port: config.port,
    ready: false,
    shuttingDown: false,
    onStop(label, stop) {
      stops.push({label, stop});
    },
    api: () => apiLoader(),
    whenRecovered(accountId) {
      if (allRecovered || shutdownBegun() || recoveredAccounts.has(accountId)) return Promise.resolve();
      return recoveryOf(accountId).promise;
    },
    isRecovered(accountId) {
      return allRecovered || shutdownBegun() || recoveredAccounts.has(accountId);
    },
    markRecovered(accountId) {
      if (accountId === undefined) {
        allRecovered = true;
        for (const entry of recoveries.values()) entry.resolve();
      } else {
        recoveredAccounts.add(accountId);
        recoveryOf(accountId).resolve();
      }
    },
    background(label, start) {
      if (daemon.ready) begin({label, start});
      else starters.push({label, start});
    },
    shutdown(reason) {
      return stopping ??= (async () => {
        // 1. Closing: no longer ready, nothing new admitted, and a budget after which the process is ended.
        daemon.shuttingDown = true;
        daemon.ready = false;
        daemon.authority.invalidate?.();
        clearTimeout(stall);
        for (const timer of deferredTimers) clearTimeout(timer);
        deferredTimers.clear();
        logger.info('shutting down', {reason});
        const hold = setInterval(() => {}, 1000);
        const budget = setTimeout(() => {
          stage('budget.exhausted');
          // 9a (e): what is still running when the budget ends is untracked work for the native host.
          boundary.noteUntracked();
          options.exit?.(EXIT_UNCLEAN);
        }, options.shutdownBudgetMs ?? SHUTDOWN_BUDGET_MS);
        let incomplete = false;
        const run = async (label: string, work: () => unknown) => {
          stage(`${label}.start`);
          try {
            await work();
            stage(`${label}.settled`);
          } catch (error) {
            incomplete = true;
            // A group's failure names what failed in it: "did not settle" alone left 641's first quit unexplained.
            const causes = error instanceof AggregateError ? error.errors.map(cause => cause instanceof Error ? cause.message : String(cause)).join('; ') : '';
            stage(`${label}.failed ${error instanceof Error ? error.message : String(error)}${causes ? `: ${causes}` : ''}`);
          }
        };
        /** 9a (e): the coordinator's incomplete shutdown is untracked work for the native host; the budget, or the native
         * host, ends the process, since exiting now could drop work nobody tracked. */
        const remainIncomplete = () => {
          clearInterval(hold);
          boundary.noteUntracked();
          logger.error('Shutdown remains incomplete; native owner retained');
        };
        stage('daemon.start');
        // 2. Every request still running sees its signal aborted; step 5 waits for its handler.
        abortRequests();
        const stopsOf = (label: string) => stops.filter(stop => stop.label === label);
        await Promise.all([...STOP_LABELS.map(label => run(label, () => Promise.all(stopsOf(label).map(({stop}) => stop())))), run('bootstrap', () => bootstrap.catch(() => {}))]);
        if (!incomplete) {
          stage('producers.settled');
          // 5. No handler is still running. A handler waiting on a refused producer may never finish.
          await run('fetches', () => whenIdle());
        }
        // 6. Transports, both at once.
        await Promise.all([run('websockets', () => sockets?.close()), run('http', () => new Promise<void>(resolve => {
          if (!server?.listening) return resolve();
          server.close(() => resolve());
          server.closeIdleConnections();
          // The reply to the shutdown request is on a kept-alive connection: once written, it is closed too.
          setTimeout(() => server?.closeAllConnections(), 250).unref();
        }))]);
        stage('transports.settled');
        // Closing public transports does not settle or release native work.
        if (incomplete) return remainIncomplete();
        // Aux's daemon sends no telemetry (the crash reporter is deferred): the stage settles at once.
        await run('telemetry', () => {});
        await run('broker', () => boundary.beginShutdown());
        await run('bridge', () => daemon.bridge.close());
        await run('storage', () => daemon.data.close());
        if (incomplete) return remainIncomplete();
        clearInterval(hold);
        clearTimeout(budget);
        stage('daemon.exit');
        runLog?.close();
        logger.info('stopped');
        logger.close();
        closed();
      })().catch(error => {
        // 9a (e): a shutdown that failed in a way no stage caught leaves untracked work for the native host; the budget, or
        // the native host, ends the process.
        boundary.noteUntracked();
        logger.error('Shutdown failed; native owner retained', {error});
      });
    },
  };
  // The post-quantum service channel's pin is kept with the control home (auth/service-fetch.ts).
  configureServiceChannel({floorFile: daemon.data.paths.serviceChannelJson, write: work => boundary.sync(work), ...options.serviceTrust ? {records: options.serviceTrust} : {}});

  if (!options.bridge) daemon.bridge = createLiveBridge(daemon, {launcher: options.launcher, browser, connectTimeoutMs: options.bridgeConnectTimeoutMs});
  const {app, loadApi, builtRoutes, route, whenIdle: idle, abortRequests: abort, handleFastTrpcGet, isActive, lastActivityAt} = createApp(daemon);
  const QUIET_MS = 200, MAX_DEFER_MS = 2000;
  const deferUntilQuiet = (work: () => void) => {
    const deadline = performance.now() + MAX_DEFER_MS;
    const arm = (ms: number) => {
      const timer = setTimeout(() => {
        deferredTimers.delete(timer);
        if (daemon.shuttingDown) return;
        const now = performance.now(), idleFor = now - lastActivityAt();
        if ((!isActive() && idleFor >= QUIET_MS) || now >= deadline) return work();
        arm(Math.min(Math.max(25, QUIET_MS - idleFor), Math.max(10, deadline - now)));
      }, ms);
      timer.unref();
      deferredTimers.add(timer);
    };
    arm(QUIET_MS);
  };
  apiLoader = loadApi;
  whenIdle = idle;
  abortRequests = abort;
  sockets = createSockets(daemon);
  daemon.attachSocket = (path, socket, attach) => sockets!.attach(path, socket, attach);
  sockets.route('/ws/event-bus', eventSocket(daemon));
  daemon.bridge.mount?.({socket: (pattern, handler) => void sockets!.route(pattern, handler), route});
  const services: RouteServices = {
    bindings: async () => (await loadApi()).bindings(),
    procedure: async (path, c, body = {}, params = {}) => {
      const reply = await (await loadApi()).callPlain(path, {params: {...c.req.param() as Record<string, string>, ...params}, query: c.req.query(), body}, c, c.get('clientKind'));
      return reply instanceof Response ? reply : c.json(reply.body, reply.status as 200);
    },
  };
  for (const {path, load} of SOCKETS) {
    let handler: Promise<SocketRoute> | undefined;
    // Loaded with the first socket; one that closes while it loads is let go.
    sockets.route(path, (socket, request) => void (handler ??= load().catch(error => { handler = undefined; throw error; })).then(made => socket.readyState === 1 && made(socket, request, daemon, services)));
  }
  for (const {method, path, load} of ROUTES) {
    let handler: Promise<RouteHandler> | undefined;
    // Loaded with the first request; a module that fails to load is tried again with the next.
    route(method, path, async c => (await (handler ??= load().catch(error => { handler = undefined; throw error; })))(c, daemon, services));
  }
  let lifecycleBuilt!: () => void, lifecycleFailed!: (error: unknown) => void;
  const lifecycle = new Promise<void>((resolve, reject) => [lifecycleBuilt, lifecycleFailed] = [resolve, reject]);
  // Nobody need wait for it (the failure is also logged); one who does is told, not left waiting.
  lifecycle.catch(() => {});
  daemon.lasso = {createOverlayMessages: async (selection, messages) => (await import('./lasso.ts')).createOverlayMessages(selection, messages)};
  daemon.background('lifecycle', () => import('./lifecycle/index.ts').then(made => made.startLifecycle(daemon, services.bindings, lifecycleBuilt, {tabReconciliation: options.tabReconciliation !== false, contextAwarenessPasses: options.contextAwarenessPasses !== false, ...(native ? {deferBackground: deferUntilQuiet} : {})})).catch(error => {
    lifecycleFailed(error);
    throw error;
  }).finally(() => daemon.markRecovered()));
  if (!native) daemon.background('memory', () => import('./memory/after-turn.ts').then(memory => memory.startMemoryWork(daemon, services.bindings)));
  const honoListener = getRequestListener(app.fetch);
  server = createServer((req, res) => {
    if (!handleFastTrpcGet(req, res, () => honoListener(req, res))) void honoListener(req, res);
  });
  server.requestTimeout = 120_000;
  server.keepAliveTimeout = 120_000;
  server.headersTimeout = 125_000;
  server.on('upgrade', sockets.upgrade);
  const listen = () => new Promise<void>((resolve, reject) => {
    server!.once('error', reject);
    server!.listen(config.port, config.host, () => {
      server!.off('error', reject);
      resolve();
    });
  });
  try {
    await listen();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EADDRINUSE') throw error;
    // The other daemon proves itself with any key of this installation (one of the launch before the switch to its
    // post-quantum successor still has the P-256 one), and an older one is asked to stop with that same key's signature of
    // its challenge, as the CLI's is made: by the native host, for the daemon that owns the home. Outside Aux there is no
    // key, and a test gives its own.
    const installation = hostCommand && nativeInstallationIdentityKeys(hostCommand);
    const signChallenge = installation && (async (challenge: string, key: KeyObject) => {
      boundary.assertOwner();
      return installation.sign(signedChallengeBytes(challenge).toString('base64'), key);
    });
    const answer = await takeOver({host: config.host, port: config.port, version: config.version, logger, keys: installation ? installation.keys : keys, signChallenge, ...options.takeover});
    if (answer === 'exit') throw new KeptExistingDaemon('Another Aux daemon holds the port and stays');
    await listen();
  }
  daemon.port = (server.address() as AddressInfo).port;
  const listeningMs = Math.round(performance.now());

  stall = setTimeout(() => {
    logger.alert('daemon.startup.stalled', {afterMs: STALL_MS});
    options.exit?.(1);
  }, STALL_MS);
  stall.unref();
  bootstrap = (async () => {
    // 2.2 step 1: the installation key, first.
    if (native) ensureInstallationKey(hostCommand, {controlHome: config.controlHome, logger, write: work => boundary.sync(work)});
    // Complete profile retirements before initializing the remaining account slots.
    if (daemon.data.accounts.pendingAccountRemovals().length || existsSync(path.join(path.dirname(config.controlHome), 'mcp-credential-cleanup.json')))
      await (await import('./auth/account-removal.ts')).retryPendingAccountRemovals(daemon);
    daemon.data.accounts.ensureInitial();
    // 2.3, once per incarnation: each account brought to this build (its databases first).
    const accounts = accountBootstrap(daemon);
    registerCoreAccountSteps(daemon, {bindings: async () => (await loadApi()).bindings(),
      builtinSkills: options.builtinSkills ?? builtinSkillsSource(fileURLToPath(import.meta.url))});
    registerChannelAccountStep(daemon, async () => {
      await (await import('./namespaces/agent-server.ts')).agentServer(daemon, await (await loadApi()).bindings());
      return daemon.channelRuntime!;
    });
    // Steps 1 and 10 and sync's part of forget (the sync thread's). Before ready only the shell loads, and nothing listens
    // for agent file changes yet (agent sync subscribes after ready and pulls each synced account then), so step 10's
    // notice at start-up goes nowhere; an account added later is told through the loaded bindings.
    let starting = true;
    registerSyncAccountSteps(daemon, {bindings: async () => starting ? {notifyAgentFileChange: () => {}} as unknown as import('./bindings.ts').Bindings : (await loadApi()).bindings()});
    for (const account of daemon.data.accounts.getAll().accounts) await accounts.ensure(account);
    starting = false;
    await options.beforeReady?.(daemon);
  })();
  try {
    await bootstrap;
  } catch (error) {
    clearTimeout(stall);
    logger.alert('start-up failed', {error});
    await daemon.shutdown('start-up failed');
    throw error;
  }
  clearTimeout(stall);
  const timings = {listeningMs, readyMs: Math.round(performance.now())};
  if (!daemon.shuttingDown) {
    daemon.ready = true;
    // One-shot wakeup hint to the authenticated browser parent so it probes /health immediately
    // instead of waiting for its next polling bucket (EXP-N03).
    if (native && Object.hasOwn(native, 'notifyHttpReady')) {
      try { nativeFunction<() => void>(native, 'notifyHttpReady')(); } catch { /* best-effort wakeup hint */ }
    }
    logger.info('ready', {version: config.version, port: daemon.port, ...timings, lazyBeforeReady: lazyLoads().map(load => load.name)});
    // So the first authenticated request does not pay for deriving the token key.
    void daemon.authority.warm().catch(error => logger.warn('The token key could not be derived yet', {error}));
    // 2.2 step 7: run recovery and the lean boot path right after ready; heavy background subsystems wait until initial
    // health/auth/first-RPC settle (until idle for 200 ms, capped at 2 s, in native mode) while still loading immediately on demand if called sooner.
    for (const starter of starters.splice(0)) begin(starter);
    setImmediate(() => {
      if (daemon.shuttingDown) return;
      void import('./startup/run-log.ts').then(log => {
        if (daemon.shuttingDown) return;
        runLog = log.openRunLog(timings);
      }, () => {});
    });
    const flushCache = () => {
      if (!daemon.shuttingDown) void import('./startup/compile-cache.ts').then(cc => { if (!daemon.shuttingDown) return cc.maintainCompileCache(config.compileCacheRoot); }).catch(() => {});
    };
    // Continue in Aux's Follow: once the person has used it (its catalog is saved), the tools' stores are watched again so
    // turns made there keep coming back to their chats.
    const resumeFollow = () => {
      if (existsSync(path.join(config.cacheHome, 'native-sessions.jsonl'))) void loadApi().then(api => api.warm(['nativeSessions']))
        .catch(error => logger.warn('Continue in Aux could not resume following', {error}));
    };
    if (native) {
      let memorySeedStarted = false;
      const startMemorySeed = () => {
        if (memorySeedStarted || daemon.shuttingDown) return;
        memorySeedStarted = true;
        daemon.progress?.('memory.begin');
        begin({label: 'memory seed', start: () => import('./memory/prepare.ts').then(memory => memory.prepareBundledMemory(daemon, {source: memory.bundledSource(fileURLToPath(import.meta.url))})).finally(() => daemon.progress?.('memory.end'))});
      };
      daemon.startMemorySeed = startMemorySeed;
      void loadApi().then(api => api.warm(['settings'])).catch(error => logger.warn('The settings namespace could not load', {error}));
      deferUntilQuiet(() => {
        daemon.progress?.('quiet');
        if (process.platform === 'darwin') void import('./startup/computer-use.ts').then(helper => helper.prepareComputerUseHelperRuntime({shuttingDown: () => daemon.shuttingDown}))
          .catch(error => logger.warn('[Main] Computer Use runtime app could not be refreshed', {error}));
        begin({label: 'memory', start: () => import('./memory/after-turn.ts').then(memory => memory.startMemoryWork(daemon, services.bindings))});
        startMemorySeed();
        // 2.1 step 1: the local-agent-CLI layer, started after initial hydration settles; first call loads sooner on demand.
        void import('./namespaces/models.ts').then(async models => {
          await models.providerCli(daemon);
          await models.upkeepRoutingAtStart(daemon, await (await loadApi()).bindings());
        }).catch(error => logger.warn('The local agent CLIs could not start', {error}));
        void loadApi().then(api => api.warm(['sessions', 'chats', 'sync']))
          .then(() => { daemon.progress?.('namespaces.ready'); flushCache(); })
          .catch(error => logger.warn('The first namespaces could not load', {error}));
        if (existsSync(daemon.data.paths.pullRequestWatches) || existsSync(daemon.data.paths.githubRoutineEvents)) void loadApi().then(api => api.warm(['code']))
          .catch(error => logger.warn('Pull request watches could not resume', {error}));
        resumeFollow();
      });
    } else {
      setImmediate(() => {
        if (daemon.shuttingDown) return;
        if (existsSync(daemon.data.paths.pullRequestWatches) || existsSync(daemon.data.paths.githubRoutineEvents)) void loadApi().then(api => api.warm(['code']))
          .catch(error => logger.warn('Pull request watches could not resume', {error}));
        resumeFollow();
      });
      deferUntilQuiet(flushCache);
    }
  }
  return {daemon, sockets, server, api: loadApi, route, lifecycle, builtRoutes: async () => [...await builtRoutes(), ...sockets!.claimed().map(path => `GET ${path}`)], timings, closed: closedPromise};
}
