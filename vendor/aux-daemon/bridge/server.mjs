/** The daemon's end of the extension bridge: one WebSocket per browser profile, the `/extension`,
 * `/` and `/command` routes, and each command's request, timeout and cancellation. The bound
 * browser actions and the window lookups it calls stay the supplied ones. */
import path from 'node:path';

// How long a command waits for its profile's connection; `bridge.connectTimeoutMs` replaces it for a daemon that has no browser
// to wait for (tests).
const PING_INTERVAL_MS = 5e3, MAX_UNANSWERED_PINGS = 3, CONNECT_TIMEOUT_MS = 8e3;
const WAIT_FOR_DOWNLOAD_MARGIN_MS = 1e3, DEFAULT_COMMAND_TIMEOUT_MS = 3e4, BOUND_SETTLE_GRACE_MS = 5e3;
// How often a command held by its chat's Ask first card looks whether the card is answered.
const CARD_CHECK_MS = 250;
// Once the daemon is stopping, how long the browser has to answer a command. A quitting browser refuses within
// milliseconds (641: "The browser is shutting down."); one that says nothing is taken as gone, and its connection ended.
const STOPPING_ANSWER_MS = 1e3;
const SOCKET_OPEN = 1;

const connectionKey = (accountId, profileId, browserMode) => `${accountId}:${profileId}:${browserMode}`;
const commandTimeoutMs = (command, timeoutMs) => timeoutMs ?? (command.method === 'Aux.waitForDownload' ? (command.params.timeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS) + WAIT_FOR_DOWNLOAD_MARGIN_MS : DEFAULT_COMMAND_TIMEOUT_MS);

function abortError(signal) {
  if (signal?.reason instanceof Error) return signal.reason;
  const error = Error('Extension command aborted');
  error.name = 'AbortError';
  return error;
}
const UNSENT = 'AUX_BROWSER_ACTION_UNAVAILABLE';
const unsent = (message, cause) => Object.assign(Error(message, cause === undefined ? undefined : {cause}), {code: UNSENT});
/** An abort before the send: shutdown's reason keeps its own code; any other is the same error, marked as never sent. */
function unsentAbort(signal) {
  const reason = abortError(signal);
  return reason.code ? reason : Object.assign(unsent(reason.message, reason), {name: reason.name});
}

const isOpen = connection => connection?.ws.readyState === SOCKET_OPEN;

/** The folder picker: AppleScript's choose folder, through the supervised launcher, since the native
 * policy refuses the daemon a direct spawn (the supplied picker's, which failed with spawn EPERM). */
export async function pickDirectory(capture, {prompt} = {}) {
  const asked = prompt?.trim() || 'Allow folder access';
  const result = await capture('/usr/bin/osascript', ['-e', `set chosenDirectory to choose folder with prompt ${JSON.stringify(asked)}`, '-e', 'POSIX path of chosenDirectory'],
    {timeoutMs: 30 * 60_000});
  if (result.exitCode === 0) {
    const picked = result.stdout.trim();
    return picked ? {status: 'selected', path: path.resolve(picked)} : {status: 'unavailable'};
  }
  if (result.stderr.includes('(-128)') || /user cancel+ed/i.test(result.stderr)) return {status: 'cancelled'};
  // The daemon's own dialog: no browser state, so a known outcome however it fails.
  throw unsent(result.stderr.trim() || result.error?.message || 'The folder picker didn’t open.');
}

export function create({Hono, bridge: b, logger}) {
  return class ExtensionBridgeServer {
    connections = new Map();
    keepAlive = null;
    disconnectHandlers = [];
    connectHandlers = [];
    organizationChangeHandlers = [];

    onOrganizationSyncChanged(handler) {
      this.organizationChangeHandlers.push(handler);
      return () => { this.organizationChangeHandlers = this.organizationChangeHandlers.filter(h => h !== handler); };
    }
    pendingCommandRequests = new Map();
    nextRequestId = 1;
    /** Commands sent and never answered, by request id: each ends with a late answer or with its connection. */
    unanswered = new Map();
    stopping = false;

    /** A command that was sent and failed without the browser's answer. What it may still do in the browser ends with
     * the connection it went out on (the worker closes every task of a connection that is gone) or with a late answer:
     * the write boundary holds the operation until then, instead of counting it as unknown work for good. */
    #hold(id, connection, error) {
      if (!error || typeof error !== 'object' || !b.holdUntilBrowserActionEnds) return;
      if (!this.#isCurrent(connection) || !isOpen(connection)) return void b.holdUntilBrowserActionEnds(error, Promise.resolve());
      const {promise, resolve} = Promise.withResolvers();
      this.unanswered.set(id, {connectionId: connection.connectionId, end: resolve});
      b.holdUntilBrowserActionEnds(error, promise);
    }

    /** Every unanswered command of a connection that ended (all of them when none is named) has ended with it. */
    endUnanswered(connectionId) {
      for (const [id, held] of this.unanswered) {
        if (connectionId !== undefined && held.connectionId !== connectionId) continue;
        this.unanswered.delete(id);
        held.end();
      }
    }

    /** The daemon is stopping: a command the browser has not answered within STOPPING_ANSWER_MS ends its profile's
     * connection, which settles everything in flight on it. Nothing waits out a browser that is closing or gone. */
    beginStop() {
      if (this.stopping) return;
      this.stopping = true;
      for (const [id, pending] of this.pendingCommandRequests) this.#answerWhileStopping(id, pending);
    }

    #answerWhileStopping(id, pending) {
      setTimeout(() => {
        if (this.pendingCommandRequests.get(id) !== pending) return;
        const connection = [...this.connections.values()].find(found => found.connectionId === pending.connectionId);
        if (!connection) return;
        console.warn('[ExtensionBridge] No answer while Aux was stopping; the connection is ended', {profileId: connection.profileId, accountId: connection.accountId});
        this.#drop(connection, 'extension did not answer while Aux was stopping');
        b.safeWebsocketClose(connection.ws, 1001, 'server stopping');
      }, STOPPING_ANSWER_MS).unref?.();
    }

    onConnect(handler) {
      this.connectHandlers.push(handler);
      let active = true;
      return () => {
        if (!active) return;
        active = false;
        const index = this.connectHandlers.indexOf(handler);
        if (index >= 0) this.connectHandlers.splice(index, 1);
      };
    }

    onDisconnect(handler) {
      this.disconnectHandlers.push(handler);
    }

    get isExtensionConnected() {
      return [...this.connections.values()].some(isOpen);
    }

    listConnectedProfiles(accountId, browserMode = 'default') {
      return [...this.connections.values()].filter(connection => connection.accountId === accountId && connection.browserMode === browserMode && isOpen(connection))
        .map(({connectionId, profileId}) => ({accountId, connectionId, profileId, browserMode}));
    }

    #ensureKeepAlive() {
      if (this.keepAlive || this.connections.size === 0) return;
      this.keepAlive = setInterval(() => this.#tickKeepAlive(), PING_INTERVAL_MS);
    }

    #stopKeepAliveIfEmpty() {
      if (this.connections.size > 0 || !this.keepAlive) return;
      clearInterval(this.keepAlive);
      this.keepAlive = null;
    }

    #tickKeepAlive() {
      const now = Date.now();
      for (const [key, connection] of [...this.connections]) {
        if (this.connections.get(key) !== connection) continue;
        // Skip redundant ping if real non-ping traffic proved the socket alive within this interval.
        if (connection.unansweredPings === 0 && now - connection.lastActivityAt < PING_INTERVAL_MS) continue;
        // A suspended event loop or a clock change may delay this tick without a ping being sent.
        // Only heartbeat attempts that actually ran count against the socket.
        if (connection.unansweredPings >= MAX_UNANSWERED_PINGS) {
          console.warn('[ExtensionBridge] Profile bridge heartbeat timed out', {profileId: connection.profileId, accountId: connection.accountId, browserMode: connection.browserMode});
          b.safeWebsocketClose(connection.ws, 1011, 'heartbeat timeout');
          continue;
        }
        connection.unansweredPings++;
        b.safeWebsocketSend(connection.ws, {method: 'ping'});
      }
      this.#stopKeepAliveIfEmpty();
    }

    /** Takes a register message; the connection it makes, once it is the profile's. */
    #register(ws, {connectionId, route: {accountId, profileId, browserMode}}) {
      const key = connectionKey(accountId, profileId, browserMode), previous = this.connections.get(key);
      const connection = {accountId, browserMode, connectionId, profileId, ws, unansweredPings: 0, lastActivityAt: Date.now()};
      this.connections.set(key, connection);
      this.#ensureKeepAlive();
      if (previous && previous.ws !== ws) {
        console.warn('[ExtensionBridge] Switching to a new connection for this profile', {profileId, browserMode});
        this.#drop(previous, 'replaced by newer connection');
        b.safeWebsocketClose(previous.ws, 1012, 'replaced by newer connection');
      }
      b.safeWebsocketSend(ws, {method: 'registered', connectionId: connection.connectionId});
      b.firstRestoreConnected?.(accountId);
      logger.info('🟢 Extension bridge connected', {profileId, accountId, browserMode});
      // A handler may remove itself (a command waiting for this connection does).
      for (const handler of [...this.connectHandlers]) handler(connection);
      return connection;
    }

    #settle(connection, reply) {
      const pending = this.pendingCommandRequests.get(reply.id);
      if (!pending) {
        // The answer to a command already given up on: whatever it was doing there has ended.
        const late = this.unanswered.get(reply.id);
        if (late?.connectionId !== connection.connectionId) return;
        this.unanswered.delete(reply.id);
        return void late.end();
      }
      if (pending.connectionId !== connection.connectionId) return;
      pending.answered = true;
      this.pendingCommandRequests.delete(reply.id);
      clearTimeout(pending.timeout);
      if (reply.error) {
        const text = typeof reply.error === 'string' ? reply.error : reply.error?.message ?? JSON.stringify(reply.error);
        pending.reject(b.markSettledBrowserActionError(Object.assign(Error(text), reply.code ? {code: reply.code} : {}, reply.data ? {data: reply.data} : {})));
      } else pending.resolve(reply.result);
    }

    #isCurrent(connection) {
      return !!connection && this.connections.get(connectionKey(connection.accountId, connection.profileId, connection.browserMode)) === connection;
    }

    #onSocketMessage(ws, data, current) {
      let message;
      try {
        message = b.parseWsData(data);
      } catch {
        return current;
      }
      // A task's events are most of what a socket sends: told apart first, before any schema is parsed.
      if (message?.method === 'aux.browserActionEvent') {
        if (!this.#isCurrent(current) || typeof message.taskId !== 'string' || !message.context || !message.event || typeof message.event.method !== 'string') return current;
        current.unansweredPings = 0;
        current.lastActivityAt = Date.now();
        for (const handler of b.browserEventHandlers) {
          try {
            handler({message, connection: current});
          } catch { /* A handler's failure is its own. */ }
        }
        return current;
      }
      if (message?.method === 'register') {
        const registration = b.protocol.registerMessageSchema.safeParse(message);
        if (registration.success) {
          if (current) {
            b.safeWebsocketClose(ws, 1008, 'duplicate registration');
            return current;
          }
          return this.#register(ws, registration.data);
        }
      }
      // The extension's connection check, answered on the open socket itself: no HTTP request, no
      // daemon authorization round trip. A socket this server no longer routes to answers false.
      if (message?.method === 'aux.bridgeStatus' && current && Number.isSafeInteger(message.id)) {
        b.safeWebsocketSend(ws, {id: message.id, method: 'aux.bridgeStatus', connected: this.#isCurrent(current) && isOpen(current)});
        return current;
      }
      if (!this.#isCurrent(current)) return current;
      if (message?.method === 'aux.organizationSyncChanged' && current.browserMode === 'default') {
        current.unansweredPings = 0;
        current.lastActivityAt = Date.now();
        const event = b.commands.organizationSyncChangedSchema.safeParse(message);
        if (event.success) b.organizationChanged?.(current.accountId, event.data);
        if (event.success) for (const handler of this.organizationChangeHandlers) handler({event: event.data, connection: current});
        return current;
      }
      if (message?.method === 'pong' && b.protocol.pingMessageResponseSchema.safeParse(message).data) {
        current.unansweredPings = 0;
        return current;
      }
      const reply = b.protocol.runCommandMessageResponseSchema.safeParse(message).data;
      if (reply) {
        current.unansweredPings = 0;
        current.lastActivityAt = Date.now();
        this.#settle(current, reply);
      }
      return current;
    }

    /** A socket refused at open (another origin, or not from this Mac) is closed, and nothing it sends before
     * the close lands is read. */
    #socketEvents(context) {
      let socket = null, connection = null;
      return {
        onOpen: (event, ws) => {
          const origin = context.req.header('origin');
          if (origin && !origin.startsWith('chrome-extension://')) ws.close?.(1008, 'invalid origin');
          else if (!b.isConnectedFromLocalhost(context)) ws.close?.(1008, 'forbidden');
          else socket = ws;
        },
        onMessage: event => {
          if (socket) connection = this.#onSocketMessage(socket, event.data, connection);
        },
        onClose: event => {
          if (!this.#isCurrent(connection)) return;
          logger.warn('🔴 Extension bridge disconnected', {code: event.code, reason: event.reason || undefined, profileId: connection.profileId, accountId: connection.accountId, browserMode: connection.browserMode});
          this.#drop(connection, 'extension disconnected');
        },
      };
    }

    #status(context) {
      const account = context.req.query('accountId'), accountId = account === undefined ? undefined : Number(account), profileId = context.req.query('profileId');
      const mode = b.browserModeSchema.safeParse(context.req.query('browserMode') ?? 'default');
      if (!mode.success) return context.json({error: 'Invalid browser mode'}, 400);
      const browserMode = mode.data;
      const exact = profileId && accountId !== undefined ? this.connections.get(connectionKey(accountId, profileId, browserMode)) : undefined;
      const any = profileId && accountId === undefined ? [...this.connections.values()].find(connection => connection.profileId === profileId && connection.browserMode === browserMode) : undefined;
      return context.json({connected: profileId ? isOpen(exact ?? any) : this.isExtensionConnected, connectionCount: this.connections.size});
    }

    async #command(context) {
      if (!b.isConnectedFromLocalhost(context)) return context.json({error: 'forbidden'}, 403);
      try {
        const {command, route} = b.protocol.commandRequestSchema.parse(await context.req.json());
        if (command.method === 'Aux.pickDirectory' || command.method === 'Aux.openProfileUrl') {
          const origin = context.req.header('origin');
          if (!origin || !b.isTrustedLocalUiOrigin(origin)) return context.json({error: 'forbidden'}, 403);
          // The person's own click in an Aux page (the mini popup's Open in browser, a chat's link): the
          // daemon answers it, as the supplied bridge does. The bound browser actions are an agent's, and
          // need a task window the mini popup doesn't have.
          const local = await this.#answerLocally(command, route);
          if (local !== undefined) return context.json(local);
        }
        return context.json(await this.sendCommandToExtension(command, route));
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        console.error('[ExtensionBridge] /command failed:', message);
        return context.json({error: message}, 500);
      }
    }

    createRouter() {
      const router = new Hono();
      router.get('/', context => this.#status(context));
      router.get('/extension', b.upgradeWebSocket(context => this.#socketEvents(context)));
      router.post('/command', context => this.#command(context));
      return router;
    }

    async sendCommandToExtension(command, route = {}) {
      // The folder picker is the daemon's own dialog, not a browser action, so it answers here in either
      // mode; the bound browser actions refuse any method outside their list, and refused this one.
      if (command.method === 'Aux.pickDirectory') return await pickDirectory(b.capture, command.params);
      // The organization commands, and the one that asks which Space a profile's front window is in, go to the
      // profile's own extension directly: they belong to no chat's browser task.
      if (['Aux.getOrganizationSyncState', 'Aux.applyRemoteOrganization', 'Aux.setFirstRestoreStatus', 'Aux.memorySpace'].includes(command.method)) {
        if (!Number.isSafeInteger(route.accountId) || !route.profileId || route.browserMode !== 'default') throw unsent('Organization sync requires an explicit regular profile route');
        const checked = b.commands.extensionRequestSchema.safeParse(command);
        if (!checked.success) throw unsent(`The extension bridge does not take this command: ${command.method}`, checked.error);
        return await this.#sendBrowserCommand(checked.data, route);
      }
      if (b.usesBoundBrowserActions()) return await b.runOwnedBrowserAction(this, command, route, (next, options) => this.#sendBrowserCommand(next, options));
      b.requireSupervisedTasks();
      return await this.#sendBrowserCommand(command, route);
    }

    async auxCloseBoundBrowserTask(taskId, context, options) {
      if (typeof taskId !== 'string' || !context || !options?.profileId || !Number.isSafeInteger(options.accountId) || options.browserMode !== 'default'
        || !this.listConnectedProfiles(options.accountId).some(profile => profile.profileId === options.profileId && profile.connectionId === options.connectionId))
        throw unsent('Original browser task connection is required for closure');
      return await this.#sendBrowserCommand({method: 'Aux.runBoundBrowserAction', params: {taskId, context, command: {method: 'Aux.debuggerCloseTask', params: {}}}},
        {accountId: options.accountId, profileId: options.profileId, browserMode: 'default', windowId: options.windowId, auxBoundBrowserAction: true});
    }

    /** The two commands the daemon answers itself; undefined for the rest. */
    async #answerLocally(command, route) {
      if (command.method === 'Aux.openProfileUrl' && route.browserMode !== 'incognito') {
        const found = route.accountId === undefined || !route.profileId ? this.#connection(route) : undefined;
        const accountId = route.accountId ?? found?.accountId, profileId = route.profileId ?? found?.profileId;
        if (accountId === undefined || !profileId) throw unsent('Browser profile route is required to open a URL');
        await b.ensureProfileWindow(accountId, profileId, command.params.url, true);
        return {success: true};
      }
      return command.method === 'Aux.pickDirectory' ? pickDirectory(b.capture, command.params) : undefined;
    }

    /** `route.timeoutMs` is the command's limit, at which a bound action is cancelled (and the worker closes its task);
     * a caller that waits less than that gives `route.release`, its own deadline: when it fires the daemon stops waiting
     * for the answer and sends no cancel, and the command goes on in the browser, held until its late answer (#hold). */
    async #sendBrowserCommand(command, route = {}) {
      const local = await this.#answerLocally(command, route);
      if (local !== undefined) return local;
      const waiting = route.release ? (route.signal ? AbortSignal.any([route.signal, route.release]) : route.release) : route.signal;
      const connection = await this.#awaitConnection(route, route.timeoutMs ?? b.connectTimeoutMs ?? CONNECT_TIMEOUT_MS, waiting);
      if (route.signal?.aborted) throw unsentAbort(route.signal);
      if (route.release?.aborted) throw unsentAbort(route.release);
      const {ws} = connection, id = this.nextRequestId++;
      const request = {id, method: 'runCommand', command, route: {accountId: connection.accountId, profileId: connection.profileId, browserMode: connection.browserMode, ...route.windowId === undefined ? {} : {windowId: route.windowId}}};
      const {resolve, reject, promise} = Promise.withResolvers();
      let cancelled = false;
      const cancel = () => {
        if (cancelled) return;
        cancelled = true;
        b.safeWebsocketSend(ws, {id, method: 'cancelCommand'});
      };
      // A bound action waits for the extension to report how it ended, but one that never answers
      // its cancel would hold the action, and the chat behind it, forever.
      const settleAfterCancel = error => {
        const pending = this.pendingCommandRequests.get(id);
        if (!pending || pending.grace) return;
        pending.timeout = pending.grace = setTimeout(() => {
          if (this.pendingCommandRequests.get(id) !== pending) return;
          this.pendingCommandRequests.delete(id);
          reject(error);
        }, BOUND_SETTLE_GRACE_MS);
      };
      // A command its chat sent while the chat's Ask first card waits (the REPL's evaluate, held by the
      // paused request) waits on the same person. Timing it out cancels it, and the worker cancels by
      // closing the chat's whole browser task: the debugger detached under the step before the answer,
      // and the run stayed working after it. While that card waits the command is held: looked at again every
      // CARD_CHECK_MS, and once the card is answered its whole limit starts over from then, so the answer is not
      // followed at once by a cancel.
      let heldByCard = false;
      const expire = () => {
        const pending = this.pendingCommandRequests.get(id);
        if (route.auxBoundBrowserAction && b.askFirstCardWaiting?.(command.params?.owner)) {
          heldByCard = true;
          if (pending && !pending.grace) pending.timeout = setTimeout(expire, CARD_CHECK_MS);
          return;
        }
        if (heldByCard) {
          heldByCard = false;
          if (pending && !pending.grace) pending.timeout = setTimeout(expire, commandTimeoutMs(command, route.timeoutMs));
          return;
        }
        if (route.auxBoundBrowserAction) {
          const error = Error(`Browser action settlement timed out: ${command.method}`);
          cancel();
          settleAfterCancel(error);
          route.auxCancelBoundBrowserAction?.(error);
          return;
        }
        this.pendingCommandRequests.delete(id);
        if (route.logTimeout !== false) console.warn('[CDPRelayServer] Extension command timeout', {id, method: command.method});
        reject(Error(`extension request timeout: ${command.method}`));
      };
      const timeout = setTimeout(expire, commandTimeoutMs(command, route.timeoutMs));
      const entry = {connectionId: connection.connectionId, resolve, reject, timeout, boundBrowserAction: !!route.auxBoundBrowserAction};
      this.pendingCommandRequests.set(id, entry);
      let sent = false;
      promise.catch(error => {
        if (sent && !entry.answered) this.#hold(id, connection, error);
      });
      if (this.stopping) this.#answerWhileStopping(id, entry);
      const onAbort = route.signal ? () => {
        clearTimeout(this.pendingCommandRequests.get(id)?.timeout ?? timeout);
        if (sent) {
          cancel();
          if (route.auxBoundBrowserAction) return void settleAfterCancel(abortError(route.signal));
        }
        this.pendingCommandRequests.delete(id);
        reject(sent ? abortError(route.signal) : unsentAbort(route.signal));
      } : undefined;
      route.signal?.addEventListener('abort', onAbort, {once: true});
      const onRelease = route.release ? () => {
        const pending = this.pendingCommandRequests.get(id);
        if (pending !== entry) return;
        clearTimeout(pending.timeout);
        this.pendingCommandRequests.delete(id);
        reject(sent ? abortError(route.release) : unsentAbort(route.release));
      } : undefined;
      route.release?.addEventListener('abort', onRelease, {once: true});
      if (route.signal?.aborted) {
        onAbort?.();
        return await promise;
      }
      try {
        route.auxManagedWrite?.();
        ws.send(JSON.stringify(request));
        sent = true;
      } catch (error) {
        console.error(error);
        clearTimeout(timeout);
        this.pendingCommandRequests.delete(id);
        reject(unsent(error instanceof Error ? error.message : String(error), error));
      }
      try {
        return await promise;
      } finally {
        if (onAbort) route.signal?.removeEventListener('abort', onAbort);
        if (onRelease) route.release?.removeEventListener('abort', onRelease);
      }
    }

    /** The connection `route` names, waiting up to `timeoutMs` for it to register (no polling). */
    async #awaitConnection(route, timeoutMs, signal) {
      const found = this.#connection(route);
      if (found) return found;
      if (signal?.aborted) throw unsentAbort(signal);
      const {promise, resolve, reject} = Promise.withResolvers();
      const settle = (done, value) => {
        clearTimeout(timer);
        stop();
        signal?.removeEventListener('abort', onAbort);
        done(value);
      };
      const stop = this.onConnect(() => {
        try {
          const connection = this.#connection(route);
          if (connection) settle(resolve, connection);
        } catch (error) {
          settle(reject, error);
        }
      });
      const timer = setTimeout(() => settle(reject, unsent('Chrome extension not connected to this browser profile')), timeoutMs);
      const onAbort = () => settle(reject, unsentAbort(signal));
      signal?.addEventListener('abort', onAbort, {once: true});
      return await promise;
    }

    async stop() {
      if (this.keepAlive) {
        clearInterval(this.keepAlive);
        this.keepAlive = null;
      }
      for (const connection of this.connections.values()) {
        try {
          connection.ws.close?.(1001, 'server stopping');
        } catch { /* Already gone. */ }
      }
      this.connections.clear();
      for (const pending of this.pendingCommandRequests.values()) {
        clearTimeout(pending.timeout);
        pending.reject(Error('extension disconnected'));
      }
      this.pendingCommandRequests.clear();
      this.endUnanswered();
    }

    /** The open connection `route` names; more than one match is an error. */
    #connection(route) {
      const browserMode = route.browserMode ?? 'default';
      if (route.profileId && route.accountId !== undefined) {
        const connection = this.connections.get(connectionKey(route.accountId, route.profileId, browserMode));
        return isOpen(connection) ? connection : undefined;
      }
      const matches = [...this.connections.values()].filter(connection => isOpen(connection) && connection.browserMode === browserMode
        && (route.accountId === undefined || connection.accountId === route.accountId) && (route.profileId === undefined || connection.profileId === route.profileId));
      if (matches.length > 1) throw unsent('Multiple browser profiles match this extension bridge command');
      return matches[0];
    }

    #drop(connection, reason) {
      const key = connectionKey(connection.accountId, connection.profileId, connection.browserMode);
      if (this.connections.get(key) === connection) {
        this.connections.delete(key);
        for (const handler of this.disconnectHandlers) handler(connection);
      }
      this.#stopKeepAliveIfEmpty();
      for (const [id, pending] of this.pendingCommandRequests) {
        if (pending.connectionId !== connection.connectionId) continue;
        clearTimeout(pending.timeout);
        pending.reject(Object.assign(Error(reason), {code: 'AUX_EXTENSION_CONNECTION_LOST'}));
        this.pendingCommandRequests.delete(id);
      }
      this.endUnanswered(connection.connectionId);
    }
  };
}
