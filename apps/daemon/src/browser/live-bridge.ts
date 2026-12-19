import type {Context} from 'hono';
import {holdUntilBrowserActionEnds, markSettledBrokerError} from '../boundary.ts';
import type {WebSocket} from 'ws';
import type {BridgeMount, BridgeRoute, BrowserActionEvent, BrowserMode, ConnectedProfile, ExtensionBridge, OrganizationSyncChanged} from '../bridge.ts';
import {trustedOrigins} from '../config.ts';
import type {Daemon} from '../daemon.ts';
import {lazy} from '../lazy.ts';
import {isLoopbackAddress, peerOf} from '../server/peer.ts';
import type {SocketRequest} from '../server/sockets.ts';
import type {Launcher} from '../direct-launcher.ts';
import type {BrowserCdp, BrowserCdpOptions} from './browser-cdp.ts';

type Command = {method: string; params?: Record<string, unknown>};
type SendRoute = BridgeRoute & {timeoutMs?: number; signal?: AbortSignal};
interface Events {
  onOpen(event: unknown, ws: WebSocket): void;
  onMessage(event: {data: unknown}): void;
  onClose(event: {code: number; reason: string}): void;
}
interface Server {
  connections: Map<string, {ws: WebSocket; profileId: string; browserMode: BrowserMode}>;
  isExtensionConnected: boolean;
  listConnectedProfiles(accountId: number, browserMode?: BrowserMode): ConnectedProfile[];
  onOrganizationSyncChanged(handler: (event: OrganizationSyncChanged) => void): () => void;
  createRouter(): {fetch(request: Request, env?: unknown): Response | Promise<Response>};
  sendCommandToExtension(command: Command, route?: SendRoute): Promise<unknown>;
  onConnect(handler: (connection: {accountId: number; profileId: string; browserMode: 'default' | 'incognito'}) => void): unknown;
  stop(): Promise<void>;
  beginStop(): void;
  endUnanswered(): void;
}

/** `browser` is the browser's own DevTools connection (its host, and the installation key's signer), for profile windows;
 * `connectTimeoutMs`, how long a command waits for its profile to connect (8 s when not given). */
export function createLiveBridge(daemon: Daemon, {launcher, browser, connectTimeoutMs}: {launcher?: Launcher | undefined; browser?: BrowserCdpOptions | undefined; connectTimeoutMs?: number | undefined} = {}): ExtensionBridge {
  const actionHandlers = new Set<(event: BrowserActionEvent) => void>();
  const orgSyncHandlers = new Set<(event: OrganizationSyncChanged) => void>();
  let cdp: BrowserCdp | undefined;
  /** The browser's own DevTools connection (Aux's installation key signs it), made with its first use and shared: profile
   * windows and anything else of the daemon's own that drives the browser (captures). */
  const connectHandlers = new Set<(route: {accountId: number; profileId: string; browserMode: 'default' | 'incognito'}) => void>();
  const browserCdp = async () => cdp ??= (await import('./browser-cdp.ts')).createBrowserCdp(browser ?? {});
  let server: Server | undefined, socketEvents: ((context: unknown) => Events) | undefined, router: ReturnType<Server['createRouter']> | undefined;
  const load = lazy('bridge', async (): Promise<Server> => {
    const [{createBridgeServer, organizationSchemas}, bridge, {Hono}, {z}, {directLauncher}, {captureWith}, bound] = await Promise.all([import('../aux-modules.ts'), import('./bridge.ts'), import('hono'),
      import('zod'), import('../direct-launcher.ts'), import('../launch.ts'), import('./bound-actions.ts')]);
    const organization = organizationSchemas(z) as Record<string, unknown>;
    const commands = bridge.bridgeCommands(z, organization);
    const isLocal = (context: Context) => isLoopbackAddress(peerOf(context));
    const Bridge = createBridgeServer({Hono, logger: daemon.logger, bridge: {
      upgradeWebSocket: (factory: (context: unknown) => Events) => {
        socketEvents = factory;
        return () => new Response(null, {status: 426});
      },
      parseWsData: bridge.parseWsData, safeWebsocketSend: bridge.safeWebsocketSend, safeWebsocketClose: bridge.safeWebsocketClose,
      protocol: bridge.protocol, commands, browserModeSchema: z.enum(['default', 'incognito']),
      isConnectedFromLocalhost: isLocal, isTrustedLocalUiOrigin: (origin: string) => trustedOrigins(daemon.config, daemon.port).has(origin),
      capture: captureWith(launcher ?? directLauncher),
      ensureProfileWindow: bound.profileWindows({cdp: browserCdp, registry: daemon.data.accounts}),
      browserEventHandlers: actionHandlers,
      // A chat's browser work goes as bound browser actions (bound-actions.ts); a command of no chat's task goes as it is.
      usesBoundBrowserActions: () => true, requireSupervisedTasks: () => {}, runOwnedBrowserAction: bound.runOwnedBrowserAction,
      markSettledBrowserActionError: markSettledBrokerError, holdUntilBrowserActionEnds, askFirstCardWaiting: bound.askFirstWaiting, connectTimeoutMs,
    }}) as new () => Server;
    const made = new Bridge();
    made.onConnect(({accountId, profileId, browserMode}) => { for (const handler of connectHandlers) handler({accountId, profileId, browserMode}); });
    made.onOrganizationSyncChanged(event => { for (const handler of orgSyncHandlers) handler(event); });
    const send = made.sendCommandToExtension.bind(made);
    const inFlight = new Set<{controller: AbortController; done: Promise<unknown>}>();
    daemon.boundary.registerProducerStop(async () => {
      // Shutdown's reason (background.ts `shuttingDown`, made here so nothing more loads before ready): a known outcome.
      for (const action of inFlight) action.controller.abort(Object.assign(new Error('Aux is shutting down'), {code: 'AUX_BACKGROUND_ADMISSION_CLOSED'}));
      await Promise.allSettled([...inFlight].map(action => action.done));
      // The daemon's sockets are closed (shutdown step 6 comes before the boundary's close): no late answer can come, and
      // every profile's worker has closed its tasks with its connection.
      made.endUnanswered();
    });
    // From the first moment of a stop, a browser that does not answer is not waited for (bridge/server.mjs `beginStop`).
    // A bridge first loaded during the stop starts that way.
    daemon.onStop('background', () => made.beginStop());
    if (daemon.shuttingDown) made.beginStop();
    // Password filling is not offered: those commands are refused before they are sent (cutover G7).
    made.sendCommandToExtension = (command, route) => {
      bridge.refuseNotOffered(command);
      daemon.boundary.assertOwner();
      const controller = new AbortController(), given = (route as {signal?: AbortSignal} | undefined)?.signal;
      const action = {controller, done: daemon.boundary.awaited(() => send(command, {...route, signal: given ? AbortSignal.any([given, controller.signal]) : controller.signal} as never))};
      inFlight.add(action);
      return action.done.finally(() => inFlight.delete(action)) as ReturnType<typeof send>;
    };
    router = made.createRouter();
    return server = made;
  });

  /** A profile's socket: its messages wait for the server to load, then go to it in order. */
  const onSocket = (ws: WebSocket, {request}: SocketRequest) => {
    const queued: (['message', unknown] | ['close', number, string])[] = [];
    let events: Events | undefined;
    ws.on('message', data => events ? events.onMessage({data}) : queued.push(['message', data]));
    ws.on('close', (code, reason) => events ? events.onClose({code, reason: reason.toString()}) : queued.push(['close', code, reason.toString()]));
    const header = (name: string) => [request.headers[name.toLowerCase()]].flat()[0];
    const context = {req: {header, query: () => undefined}, env: {incoming: request}};
    void load().then(() => {
      events = socketEvents!(context);
      events.onOpen({}, ws);
      for (const entry of queued) entry[0] === 'message' ? events.onMessage({data: entry[1]}) : events.onClose({code: entry[1], reason: entry[2]});
    }, error => {
      daemon.logger.error('the extension bridge did not load', {error});
      ws.close(1011, 'bridge unavailable');
    });
  };

  return {
    status(filter = {}) {
      const connections = [...server?.connections.values() ?? []], mode = filter.browserMode ?? 'default', open = (ws: WebSocket) => ws.readyState === 1;
      if (!filter.profileId) return {connected: server?.isExtensionConnected ?? false, connectionCount: connections.length};
      const found = filter.accountId === undefined ? connections.find(connection => connection.profileId === filter.profileId && connection.browserMode === mode)
        : server?.connections.get(`${filter.accountId}:${filter.profileId}:${mode}`);
      return {connected: !!found && open(found.ws), connectionCount: connections.length};
    },
    runCommand: async (command, route, options = {}) => (await load()).sendCommandToExtension(command as Command, {...route, ...options}),
    listConnectedProfiles: (accountId, browserMode) => server?.listConnectedProfiles(accountId, browserMode) ?? [],
    instance: load,
    browserCdp,
    onBrowserActionEvent(handler) {
      actionHandlers.add(handler);
      return () => void actionHandlers.delete(handler);
    },
    onConnect(handler) {
      connectHandlers.add(handler);
      return () => void connectHandlers.delete(handler);
    },
    onOrganizationSyncChanged(handler) {
      orgSyncHandlers.add(handler);
      return () => void orgSyncHandlers.delete(handler);
    },
    mount({socket, route}: BridgeMount) {
      socket('/extension-bridge/extension', onSocket);
      route('POST', '/extension-bridge/command', async c => {
        await load();
        return router!.fetch(new Request(new URL('/command', c.req.url), {method: 'POST', headers: c.req.raw.headers, body: await c.req.arrayBuffer()}), c.env);
      });
    },
    close: async () => {
      await server?.stop();
      cdp?.close();
    },
  };
}
