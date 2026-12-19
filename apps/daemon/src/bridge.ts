// The extension bridge as the rest of the daemon sees it. Aux's bridge server (vendor/aux-daemon/bridge/server.mjs)
// is the implementation, run by browser/live-bridge.ts; `noBridge` is for a daemon started with no browser.
import {DaemonError} from './errors.ts';

export type BrowserMode = 'default' | 'incognito';
export interface BridgeRoute {
  accountId?: number | undefined;
  profileId?: string | undefined;
  browserMode?: BrowserMode | undefined;
  windowId?: number | undefined;
}

export interface ConnectedProfile {
  accountId: number;
  connectionId: string;
  profileId: string;
  browserMode: BrowserMode;
}
export interface BrowserActionEvent {
  message: {method: 'aux.browserActionEvent'; taskId: string; context: Record<string, unknown>; event: {method: string} & Record<string, unknown>};
  connection: ConnectedProfile;
}
/** Spaces, pins or bookmarks changed in a profile (`aux.organizationSyncChanged`). */
export interface OrganizationSyncChanged {
  event: {method: 'aux.organizationSyncChanged'; exportRevision: number; spaceIds: string[]; accountWide: boolean; origin: 'local' | 'remote'};
  connection: ConnectedProfile;
}
/** Where a bridge serves its socket and its command route. */
export interface BridgeMount {
  socket(pattern: string, handler: import('./server/sockets.ts').SocketHandler): void;
  route(method: 'POST', path: string, handler: (c: import('hono').Context) => Response | Promise<Response>): void;
}

export interface CommandOptions {timeoutMs?: number; signal?: AbortSignal; release?: AbortSignal}
export interface ExtensionBridge {
  /** How many browser profiles are connected, optionally only those matching `filter`. */
  status(filter?: BridgeRoute): {connected: boolean; connectionCount: number};
  /** Runs one `Aux.*` or page command in the browser and resolves with its result. `timeoutMs` is its limit (a bound action
   * past it is cancelled, which closes its chat's task); `signal` cancels it; `release` is the caller's own deadline, at which
   * the daemon stops waiting without cancelling it (bridge/server.mjs). */
  runCommand(command: {method: string; params?: unknown}, route: BridgeRoute, options?: CommandOptions): Promise<unknown>;
  /** The open connections of an account in one mode (`default` unless given). */
  listConnectedProfiles(accountId: number, browserMode?: BrowserMode): ConnectedProfile[];
  /** The bridge as Aux's modules bind it (`globalExtensionBridge`: `listConnectedProfiles`, `sendCommandToExtension`, …). */
  instance(): Promise<{listConnectedProfiles(accountId: number, browserMode?: BrowserMode): ConnectedProfile[]; sendCommandToExtension(command: {method: string; params?: unknown}, route?: BridgeRoute & {timeoutMs?: number; signal?: AbortSignal}): Promise<unknown>}>;
  onBrowserActionEvent(handler: (event: BrowserActionEvent) => void): () => void;
  onOrganizationSyncChanged(handler: (event: OrganizationSyncChanged) => void): () => void;
  onConnect?(handler: (route: {accountId: number; profileId: string; browserMode: BrowserMode}) => void): () => void;
  /** The browser's own DevTools connection, signed with the installation key; absent where there is no browser. */
  browserCdp?(): Promise<import('./browser/browser-cdp.ts').BrowserCdp>;
  /** Serves the socket and the command route (the daemon calls it once, as it starts). */
  mount?(on: BridgeMount): void;
  /** Ends every connection; pending commands are rejected. */
  close(): void | Promise<void>;
}

const notConnected = () => Promise.reject(new DaemonError('SERVICE_UNAVAILABLE', 'The browser is not connected.'));
/** No browser: for a daemon started without one (tests that pass it). */
export const noBridge: ExtensionBridge = {
  status: () => ({connected: false, connectionCount: 0}),
  runCommand: notConnected,
  listConnectedProfiles: () => [],
  instance: async () => ({listConnectedProfiles: () => [], sendCommandToExtension: notConnected}),
  onBrowserActionEvent: () => () => {},
  onOrganizationSyncChanged: () => () => {},
  close() {},
};
