// The running daemon's parts, as every layer reaches them.
import type {Authority} from './auth/authority.ts';
import type {ExtensionBridge} from './bridge.ts';
import type {EventBus} from './bus.ts';
import type {Config} from './config.ts';
import type {DataLayer} from './data/index.ts';
import type {Logger} from './log.ts';
import type {Runs} from './runs.ts';

export interface Daemon {
  progress?: import('./startup/run-log.ts').RunLog['progress'] | undefined;
  config: Config;
  logger: Logger;
  /** The write boundary (write-boundary.md): made before anything is written; every database, JSON store and writer goes through it. */
  boundary: import('./boundary.ts').WriteBoundary;
  data: DataLayer;
  authority: Authority;
  bus: EventBus;
  runs: Runs;
  bridge: ExtensionBridge;
  /** Starts a program for the daemon (Aux's supervised launcher in the product); a direct start when not given. */
  launcher?: import('./tools/shell.ts').Launcher | undefined;
  selectedSessions?: SelectedSessions | undefined;
  /** Tests: where websearch finds Google and Brave, set on a running test daemon (never at start, which stays within its
   * before-ready budget); the real services otherwise. */
  searchBases?: {google?: string; brave?: string} | undefined;
  /** Tests: how long a search read where it renders waits for its results (`RENDER_WAIT_MS`), set as `searchBases` is. */
  searchRenderWaitMs?: number | undefined;
  /** Tests: how long a finished subagent's notice waits for others finishing with it (`NOTICE_BATCH_MS`), set as `searchBases` is. */
  subagentNoticeBatchMs?: number | undefined;
  /** Opens one of the daemon's own socket routes in process (Remote Control's streams): false when nothing serves `path`. */
  attachSocket?(path: string, socket: import('ws').WebSocket, options: {accountId: number; clientKind: import('./auth/authority.ts').ClientKind}): boolean;
  /** The tRPC API, loaded with its first use (a server-side caller for Remote Control's allowlisted procedures). */
  api(): Promise<import('./trpc/api.ts').Api>;
  background(label: string, start: () => unknown): void;
  signWithInstallationKey?: ((challenge: string) => string | Promise<string>) | undefined;
  /** The browser's authenticated DevTools host (`config.browserCdpHost` in the product), for Computer Use's handshake. */
  browserHost?: string | (() => string) | undefined;
  memoryHelper?: {executable: string; modelDir: string} | undefined;
  /** How the local agent CLIs are found: Aux's own detection (the login shell, then the install folders) when not given. */
  detectAgentClis?: ((options: object) => Promise<unknown>) | undefined;
  /** SSH Projects: the OpenSSH client the daemon runs (`/usr/bin/ssh` when not given); a harness gives one with its own config. */
  sshBinary?: string | undefined;
  startedAt: Date;
  /** The port the server is listening on (the configured one, or the one the system gave for port 0). */
  port: number;
  /** False until start-up finishes, and again once shutdown begins. */
  ready: boolean;
  /** Producers check this before admitting new work. */
  shuttingDown: boolean;
  onStop(label: StopLabel, stop: () => void | Promise<void>): void;
  whenRecovered(accountId: number): Promise<void>;
  /** Synchronous check for whether recovery has already settled for `accountId` (avoids an await on every RPC). */
  isRecovered?(accountId: number): boolean;
  /** The lifecycle's report: the account's recovery has run (`undefined`: every account's has). */
  markRecovered(accountId?: number): void;
  agentTools?: {
    createChat(accountId: number, options: Record<string, unknown>): Promise<{id: string}>;
    toolsOf(accountId: number, chatId: string): Promise<Record<string, {execute(id: string, args: unknown, signal?: AbortSignal): Promise<unknown>}>>;
    formatAgentList(peers: {id: string; title?: string | null; status: string; activity?: string; step?: string}[]): string;
    /** Resolves once no chat of the account runs and none of its background workflows goes: the work between the cases. */
    settled(accountId: number): Promise<void>;
  } | undefined;
  /** Computer Use (computer-use.md): where the modules this daemon ships are (`moduleRoot`, for the conformance cases). */
  computerUse?: {moduleRoot?: string} | undefined;
  lasso?: {createOverlayMessages(selection: import('./lasso.ts').Selection, messages: import('./lasso.ts').Entry[]): Promise<unknown[]>} | undefined;
  channels?: import('./channels/runtime.ts').Channels['hook'] | undefined;
  /** The channels themselves: each account's start (step 8) and the connection procedures. */
  channelRuntime?: import('./channels/runtime.ts').Channels | undefined;
  historySearch?: (typeof import('./history/helpers.ts') & {runSeeded(cases: Record<string, unknown>): Promise<unknown>}) | undefined;
  lifecycle?: import('./lifecycle/index.ts').Lifecycle | undefined;
  /** Starts the deferred bundled-memory seed immediately when a memory caller arrives before idle startup fires. */
  startMemorySeed?: (() => void) | undefined;
  /** Stops admitting work, ends listeners, closes storage. Resolves when the daemon may exit. A second call joins the first. */
  shutdown(reason: string): Promise<void>;
}

export const STOP_LABELS = ['intervals', 'refresh', 'productivity', 'channels', 'outbox', 'background', 'computer-use', 'coder', 'exec', 'commands', 'mcp-apps', 'provider-cli', 'native-sessions'] as const;
export type StopLabel = typeof STOP_LABELS[number];

/** A chat's native selected session: still current, and the task folder it is tied to. */
export interface SelectedSession {
  assertCurrent(): void;
  taskDir: string;
  /** Releases the native lease only after the REPL's work and browser task have ended. Absent on development stand-ins. */
  close?(): Promise<void>;
  files?: import('./repl/files.ts').NativeFileScope | undefined;
}
export interface SelectedSessions {
  capture(accountId: number, chatId: string, identity: unknown): SelectedSession;
}
