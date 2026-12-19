// What Aux's own modules bind to. Today those modules take about 800 names from inside the supplied
// bundle (`BINDINGS` in vendor/aux-daemon/integration.mjs); this is the same object, made from Aux's
// own layer, for the names that layer answers so far. A store or namespace written against the
// supplied names runs on it unchanged: test/stores.test.mjs loads each store from vendor/aux-daemon
// and runs it here. Loaded with the API, never before the daemon is ready.
import {existsSync, readdirSync, readFileSync, statSync} from 'node:fs';
import path from 'node:path';
import {Hono} from 'hono';
import {ZodError} from 'zod';
import {createSettingsStore} from './aux-modules.ts';
import type {WriteBoundary} from './boundary.ts';
import type {Daemon} from './daemon.ts';
import {FileJsonStoreBackend} from './data/json-file.ts';
import {settingsSecrets} from './data/settings-seal.ts';
import {createStateSeal, PLAIN_STATE} from './data/state-seal.ts';
import {nativeDeviceKey, nativeRun} from './native-host.ts';
import * as context from './history/context-helpers.ts';
import {boundSchema, settingsSchema} from './schemas/bound.ts';
import type {Core} from './trpc/core.ts';

/** Thrown when a Project's folder is missing, not a directory, not writable, or inside Aux's control home. */
export class ProjectWorkspaceError extends Error {
  override name = 'ProjectWorkspaceError';
  readonly workspacePath: string;
  constructor(workspacePath: string, reason: string) {
    super(`Project folder ${workspacePath} ${reason}`);
    this.workspacePath = workspacePath;
  }
}

/** The channel policy a connection has until someone changes it (recorded in the bindings reference). */
export const DEFAULT_CHANNEL_POLICY = Object.freeze({dm: {access: 'pairing'}, group: {access: 'pairing', requireMention: true},
  delivery: {whileRunning: 'steer', interruptCommands: ['/stop', 'stop', 'cancel'], debounceMs: 2000}});

export {nanoid} from './ids.ts';
import {nanoid} from './ids.ts';
import {errorMessage} from './error-message.ts';

const CHAT_ID = /^[A-Za-z0-9_-]{1,128}$/;
const DATED_CHAT_DIR = /^\d{4}-\d\d-\d\d_([A-Za-z0-9_-]{1,128})$/;
const localDay = (at: Date) => `${at.getFullYear()}-${String(at.getMonth() + 1).padStart(2, '0')}-${String(at.getDate()).padStart(2, '0')}`;
const transcriptRoots = new Map<string, {stamp: string; entries: Map<string, string[]>}>();

function transcriptDirectories(root: string, id: string): string[] {
  try {
    const stats = statSync(root, {bigint: true});
    const stamp = `${stats.dev}:${stats.ino}:${stats.mtimeNs}:${stats.ctimeNs}`;
    const cached = transcriptRoots.get(root);
    if (cached?.stamp === stamp) return cached.entries.get(id) ?? [];

    const entries = new Map<string, string[]>();
    for (const name of readdirSync(root)) {
      const sessionId = DATED_CHAT_DIR.exec(name)?.[1];
      if (!sessionId) continue;
      const found = entries.get(sessionId);
      if (found) found.push(name);
      else entries.set(sessionId, [name]);
    }
    transcriptRoots.delete(root);
    if (transcriptRoots.size >= 32) transcriptRoots.delete(transcriptRoots.keys().next().value!);
    transcriptRoots.set(root, {stamp, entries});
    return entries.get(id) ?? [];
  } catch {
    return [];
  }
}

export function resolveSessionMessageDir(sessionsRoot: string, session: {id: string; createdAt: Date | number | string}): string {
  if (!CHAT_ID.test(session.id)) throw Error('Not a chat id');
  const expected = path.join(sessionsRoot, `${localDay(new Date(session.createdAt))}_${session.id}`);
  if (existsSync(path.join(expected, 'messages.jsonl'))) return expected;
  const names = transcriptDirectories(sessionsRoot, session.id);
  const withTranscript = names.find(name => existsSync(path.join(sessionsRoot, name, 'messages.jsonl')));
  const found = withTranscript ?? names[0];
  return found ? path.join(sessionsRoot, found) : expected;
}

export type AgentFileChange = 'scan' | 'reconcile';

export async function createBindings(daemon: Daemon, core: Core) {
  const [orm] = await Promise.all([daemon.data.loadOrm(), daemon.data.loadDriveState()]);
  const {paths} = daemon.data;
  const boundary: WriteBoundary = daemon.boundary;
  const fileChangeListeners = new Set<(accountId: number, change: AgentFileChange) => void>();
  /** Tells sync an account's synced files changed (`scan`) or its sync settings changed (`reconcile`). Sync is DM-9's and subscribes here. */
  const notifyAgentFileChange = (accountId: number, change: AgentFileChange = 'scan') => {
    for (const listener of fileChangeListeners) listener(accountId, change);
  };
  const stateDb = (accountId: number) => daemon.data.stateDb(accountId), ledgerDb = (accountId: number) => daemon.data.ledgerDb(accountId);
  const {schema, defaults} = settingsSchema();
  /** Aux's stores make their JSON files with this class: every replace goes through the write boundary. */
  class BoundedJsonStore<T extends object> extends FileJsonStoreBackend<T> {
    constructor(file: string, defaults: T, options: ConstructorParameters<typeof FileJsonStoreBackend<T>>[2] = {}) {
      super(file, defaults, {...options, write: work => daemon.boundary.sync(work), writeAsync: work => daemon.boundary.awaited(work), noteUntracked: () => daemon.boundary.noteUntracked()});
    }
  }
  // The secrets typed into Settings › MCP are sealed in settings.json under the Keychain-held device key (data/settings-seal.ts);
  // a file from before is sealed the first time an account's settings are opened. Outside Aux (no native host) there is no
  // key, and the seal is the plain one, by name. Inside Aux a value the seal cannot take is held per file, never written as
  // it is (settings-seal.ts `settingsSecrets`): every read puts it back, every write and a read 30 s after a refusal offer it
  // again, and `heldSettingsSecrets` says which servers' are held.
  const run = nativeRun(), seal = createStateSeal(run ? () => nativeDeviceKey(run) : PLAIN_STATE, daemon.logger);
  const unopened = (where: string) => daemon.logger.warn('[State] A sealed value in settings.json did not open for its place: it stays sealed, and its server asks for it again', {where});
  const secrets = settingsSecrets(seal, {unopened, warn: message => daemon.logger.warn(`[State] ${message}`), onDisk: file => {
    // The file as it is now, for the places whose new value is held: a file that is not there or does not parse holds none.
    try {
      return JSON.parse(readFileSync(file, 'utf8'));
    } catch {
      return undefined;
    }
  }});
  class SettingsJsonStore<T extends object> extends BoundedJsonStore<T> {
    constructor(file: string, defaults: T) {
      super(file, defaults, secrets.options<T>(file));
    }
  }
  const onChanged = (accountId: number, key: string) => void daemon.bus.emit('settings:changed', {accountId, key})
    .catch(error => daemon.logger.warn('[Settings] A change could not be announced', {accountId, key, error}));
  const settingsBindings = {settingsCache: new Map<number, unknown>(), FileJsonStoreBackend: SettingsJsonStore, getSettingsJsonPath: paths.settingsJson, schema, defaults, notifyAgentFileChange, onChanged};
  /** `settings(accountId)`: the account's settings store (Aux's stores/settings.mjs). */
  const store = createSettingsStore({stores: {settings: settingsBindings}}) as (accountId: number) => {
    get(key: string): unknown; getAll(): Record<string, unknown>; set(key: string, update: (value: unknown) => unknown): {settings: Record<string, unknown>; warnings: string[]};
    setAsync(key: string, update: (value: unknown) => unknown): Promise<{settings: Record<string, unknown>; warnings: string[]}>; reload(): void};
  // The one-time seal of a file from before (statekey migration v1): read as it is, written back sealed, under the store's lock
  // only when the initial read saw plain MCP secrets on disk (never rewriting already-sealed or secret-free settings.json on warm start).
  const sealed = new Set<number>();
  const settings = (accountId: number) => {
    // Held MCP secrets are offered to the seal again by a read 30 s after it last refused them, whether or not anything changed.
    if (secrets.hasHeld()) {
      const file = paths.settingsJson(accountId);
      if (secrets.due(file)) {
        try {
          new SettingsJsonStore<object>(file, {}).withLock(raw => ({result: undefined, next: raw}));
        } catch (error) {
          daemon.logger.warn('[State] Held MCP secrets could not be offered to the seal again', {accountId, error});
        }
      }
    }
    const current = store(accountId);
    if (!sealed.has(accountId)) {
      sealed.add(accountId);
      const file = paths.settingsJson(accountId);
      if (secrets.needsSeal(file)) {
        try {
          const jsonStore = new SettingsJsonStore<object>(file, {});
          if (jsonStore.exists()) jsonStore.withLock(raw => ({result: undefined, next: raw}));
        } catch (error) {
          daemon.logger.warn('[State] settings.json could not be sealed now; it is sealed on its next write', {accountId, error});
        }
      }
    }
    return current;
  };
  /** The MCP servers of the account whose new secrets are held, not saved: the key to seal them is not there. */
  const heldSettingsSecrets = (accountId: number): string[] => [...new Set(secrets.held(paths.settingsJson(accountId)).map(([place]) => place[2]!))];
  const auxBrokerBoundary = Object.assign(() => boundary, {cached: boundary});
  const {state, ledger, operators} = orm;

  return {
    router: core.router, publicProcedure: core.publicProcedure, accountProcedure: core.accountProcedure, TRPCError: core.TRPCError, z: core.z, stateDb, ledgerDb, Hono, logger: daemon.logger,
    settings, heldSettingsSecrets, notifyAgentFileChange,
    onAgentFileChange(listener: (accountId: number, change: AgentFileChange) => void) {
      fileChangeListeners.add(listener);
      return () => void fileChangeListeners.delete(listener);
    },
    boundary, nanoid, errorMessage, ZodError,
    schema: boundSchema,
    contextHistory: {takeBytes: context.takeBytes, renderHistoryRow: context.renderHistoryRow, localDayHeading: context.localDayHeading, readHead: context.readHead,
      ContextAwarenessEventTable: ledger.ContextAwarenessEventTable, and: operators.and, inArray: operators.inArray, gte: operators.gte, lte: operators.lte},
    stores: {
      settings: settingsBindings,
      projects: {get projectSchema() { return boundSchema('projectSchema'); }, ProjectWorkspaceError, notifyAgentFileChange},
      channels: {tables: state, operators, get policySchema() { return boundSchema('channelPolicySchema'); }, defaultPolicy: DEFAULT_CHANNEL_POLICY, get connectionConfigSchema() { return boundSchema('channelConnectionConfigSchema'); }},
      transcripts: {
        resolveSessionMessageDir: (accountId: number, session: {id: string; createdAt: Date}) => resolveSessionMessageDir(path.join(paths.accountRoot(accountId), 'sessions'), session),
        sessionMessagesJsonlPath: (directory: string) => path.join(directory, 'messages.jsonl'),
        auxBrokerBoundary, logger: daemon.logger, errorMessage,
      },
      sessions: {tables: state, operators, buildSessionTurnInserts: orm.turns.buildSessionTurnInserts, normalizeSessionTurnProjection: orm.turns.normalizeSessionTurnProjection,
        updateOpenSessionTurnForNewMessage: orm.turns.updateOpenSessionTurnForNewMessage},
      routines: {tables: state, operators},
      contextLedger: {tables: ledger, operators},
      contextWrite: {tables: ledger, operators, scrubUrl: context.scrubUrl, redactSecretsInText: context.redactSecretsInText, compactText: context.compactText,
        contentChunks: context.contentChunks, multisetDiff: context.multisetDiff, splitComposer: context.splitComposer, isStructuralChange: context.isStructuralChange,
        diff: context.diff, ariaActorTokens: context.ariaActorTokens},
      contextEvidence: {tables: ledger, operators, captureShape: context.captureShape, flattenObservedHeadings: context.flattenObservedHeadings, takeLines: context.takeLines,
        neutralizePromptInjectionSyntax: context.neutralizePromptInjectionSyntax, projectCapture: context.projectCapture, projectCaptureSince: context.projectCaptureSince},
    },
  };
}
export type Bindings = Awaited<ReturnType<typeof createBindings>>;
