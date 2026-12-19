import {existsSync, mkdirSync, readFileSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import {and, desc, eq, lt} from 'drizzle-orm';
import {createMemoryCuration} from '../aux-modules.ts';
import {backgroundWriters, managedInterval} from '../background.ts';
import {markSettledBrokerError} from '../boundary.ts';
import {DreamingModelResolveError} from './model-unavailable.ts';
import type {Bindings} from '../bindings.ts';
import {supervisedProcesses} from '../code/processes.ts';
import {chatOwner} from '../chat-space.ts';
import type {Daemon} from '../daemon.ts';
import {RoutineTable, SessionTurnMemoryExtractionTable, SessionTurnTable} from '../data/schema/state.ts';
import {chats} from '../namespaces/chat-stores.ts';
import {ONE_SHOT_CALL} from '../prompts/background.ts';
import * as memory from '../services/memory-files.ts';
import {directLauncher} from '../direct-launcher.ts';
import memorySeed from '../services/memory-seed.json' with {type: 'json'};
import {memoryManager} from './index.ts';
import {admittedPageLock} from './page-lock.ts';

/** Chat statuses during which a chat is not read: its next finished turn brings it back. */
export const RUNNING_STATUSES: ReadonlySet<string> = new Set(['running', 'suspended']);
const SHORT_CALL_TOKENS = 1500;

/** Aux's memory curation (stores/memoryCuration.mjs), typed by what it defines. */
export type MemoryCuration = ReturnType<typeof createMemoryCuration>;

export function loadDreamState(daemon: Daemon, accountRoot: string) {
  let record: {lastDreamAt?: unknown; sessionsSinceLastDream?: unknown} = {};
  try {
    record = JSON.parse(readFileSync(path.join(controlRoot(daemon, accountRoot), 'memory-private', '.dream-state.json'), 'utf8'));
  } catch {
    // Never consolidated.
  }
  return {lastDreamAt: typeof record.lastDreamAt === 'number' ? record.lastDreamAt : null, sessionsSinceLastDream: Number(record.sessionsSinceLastDream) || 0};
}

/** The account's folder in the control home, for its folder in the task home. */
function controlRoot(daemon: Daemon, accountRoot: string): string {
  const relative = path.relative(path.resolve(daemon.config.taskHome), path.resolve(accountRoot));
  return !relative.startsWith('..') && !path.isAbsolute(relative) ? path.join(daemon.config.controlHome, relative) : accountRoot;
}

export function ensureMemoryFolder(daemon: Daemon, accountRoot: string, prefix = ''): string {
  const directory = path.join(accountRoot, 'memory', prefix);
  daemon.boundary.assertOwner();
  daemon.boundary.sync(() => {
    mkdirSync(directory, {recursive: true});
    for (const [page, text] of Object.entries(memorySeed as Record<string, string>)) if (!existsSync(path.join(directory, page))) writeFileSync(path.join(directory, page), text, {flag: 'wx'});
  });
  return directory;
}

const made = new WeakMap<Daemon, MemoryCuration>();

export async function memoryCuration(daemon: Daemon, bindings: Bindings): Promise<MemoryCuration> {
  const existing = made.get(daemon);
  if (existing) return existing;
  const {paths} = daemon.data, store = chats(daemon, bindings);
  // The periodic tick can inspect pending records and the overnight schedule without starting any providers.
  const models = async (accountId: number) => {
    const {modelManagers} = await import('../namespaces/models.ts');
    return (await modelManagers(daemon, bindings))(accountId);
  };
  const files = memory.createMemoryFiles({controlHome: daemon.config.controlHome, taskHome: daemon.config.taskHome, boundary: daemon.boundary});
  /** Where each entry starts in the history file, for the turn projection. */
  const offsets = new WeakMap<object, number>();
  let curation!: MemoryCuration;
  const processes = supervisedProcesses(daemon.launcher ?? directLauncher);
  /** Context Awareness is on for the account (`isContextAwarenessReadable`): its pages count in a pass, its digest runs first. */
  const contextAwarenessReadable = (accountId: number) => !!(bindings.settings(accountId).get('contextAwareness') as {enabled?: boolean} | undefined)?.enabled;

  curation = createMemoryCuration({stores: {memoryCuration: {
    logger: daemon.logger,
    getAccountRoot: paths.accountTaskRoot,
    chatOwner: (accountId: number, session: Parameters<typeof chatOwner>[2]) => chatOwner(daemon, accountId, session),
    controlAccountRoot: (accountRoot: string) => controlRoot(daemon, accountRoot),
    memoryDir: files.memoryDir,
    ensureMemoryDir: async (accountRoot: string) => ensureMemoryFolder(daemon, accountRoot),
    notifySpaceFilesChanged: bindings.notifyAgentFileChange,
    async spaceDirectory(accountId: number) {
      const profile = daemon.bridge.listConnectedProfiles(accountId, 'default')[0];
      if (!profile) return;
      return daemon.bridge.runCommand({method: 'Aux.getOrganizationSyncState', params: {}}, {accountId, profileId: profile.profileId, browserMode: 'default'}).catch(() => undefined);
    },
    settings: bindings.settings,
    models,
    providerCli: {quickModel: async (base: object) => {
      const {providerCli} = await import('../namespaces/models.ts');
      return (await providerCli(daemon)).quickModel?.(base);
    }},
    modelRuntime: {
      async completeSimple(accountId: number, model: {provider: string; api?: string}, context: object,
        {cacheScope, ...options}: {maxTokens?: number; signal?: AbortSignal; apiKey?: string; cacheScope: string}) {
        const short = (options.maxTokens ?? Infinity) <= SHORT_CALL_TOKENS ? {reasoning: ONE_SHOT_CALL.reasoning} : {};
        // The provider layer takes pi-ai's normalised transcript, with the system prompt folded in as its first message;
        // curation's own `{systemPrompt, messages}` would lose its instructions there.
        try {
          const [{normalizeContext}, {completionAffinity}] = await Promise.all([import('@earendil-works/pi-ai'), import('../models/one-shot.ts')]);
          const stream = await (await models(accountId)).streamSimple(model as never, normalizeContext(context as never) as never,
            {...short, ...options, ...completionAffinity(model, cacheScope)} as never);
          const reply = await (stream as {result(): Promise<{stopReason?: string; errorMessage?: string}>}).result();
          if (reply.stopReason === 'error' || reply.stopReason === 'aborted') throw Error(reply.errorMessage || 'The memory model returned an error.');
          return reply;
        } catch (error) {
          const failure: unknown = options.signal?.aborted ? options.signal.reason : error;
          throw markSettledBrokerError(failure instanceof Error ? failure : new Error(String(failure)));
        }
      },
    },
    backgroundWriters: () => backgroundWriters(daemon),
    managedInterval: (tick: () => unknown, ms: number) => managedInterval(daemon, tick, ms),
    SessionStore: store,
    getRoutine: (accountId: number, routineId: string) => bindings.stateDb(accountId).select().from(RoutineTable).where(eq(RoutineTable.id, routineId)).get(),
    sendCommandToExtension: async (command: {method: string; params?: unknown}, route: object) => (await daemon.bridge.instance()).sendCommandToExtension(command, route as never),
    AccountRegistry: daemon.data.accounts,
    EventBus: daemon.bus,
    MemoryManager: memoryManager(daemon),
    lockFor: admittedPageLock(daemon.boundary, memory.lockFor),
    atomicWrite: files.atomicWrite,
    diffMemorySnapshots: memory.diffMemorySnapshots,
    createMemoryHistoryEntry: memory.createMemoryHistoryEntry,
    /** Today's append answers the entry; this layer's answers where it starts, kept for the projection. */
    appendMemoryHistoryEntry: async (accountRoot: string, entry: object) => {
      offsets.set(entry, await files.appendMemoryHistoryEntry(accountRoot, entry));
      return entry;
    },
    /** The dream state file: the module's own writer, as admitted work. */
    saveDreamState: (accountRoot: string, change: unknown) => daemon.boundary.awaited(() => curation.saveState(accountRoot, change)),
    projectExtraction: async (accountId: number, entry: {id: string; sessionId?: string; sessionRunId?: number; result?: {summary?: string; filesTouched?: string[]}}) =>
      projectExtraction(bindings, accountId, entry, offsets.get(entry) ?? 0),
    startBackfill: async () => {},
    digestContextAwareness: async (accountId: number) => {
      if (!contextAwarenessReadable(accountId)) return;
      const ca = await import('../context-awareness/comprehension.ts');
      await ca.digestAccount(daemon, bindings, accountId, ca.comprehensionHelpers(daemon, bindings));
    },
    isContextAwarenessMemoryPath: memory.isContextAwarenessMemoryPath,
    isContextAwarenessReadable: contextAwarenessReadable,
    isOnboardingSessionTrigger: (trigger: {type?: string} | null | undefined) => trigger?.type === 'onboarding',
    isMemoryExtractionDisabledByPlan: () => false,
    runningStatuses: RUNNING_STATUSES,
    DreamingModelResolveError,
    // The overnight pass waits for mains power (`pmset -g batt`).
    capture: (file: string, args: string[], {timeoutMs}: {timeoutMs?: number}) => processes.capture(file, args, {cwd: '/', env: {PATH: '/usr/bin:/bin'}, ...timeoutMs ? {timeoutMs} : {}}),
  }}});
  made.set(daemon, curation);
  return curation;
}

function projectExtraction(bindings: Bindings, accountId: number, entry: {id: string; sessionId?: string; sessionRunId?: number; result?: {summary?: string; filesTouched?: string[]}}, offset: number) {
  if (!entry.sessionId || !Number.isInteger(entry.sessionRunId)) return undefined;
  const database = bindings.stateDb(accountId), sessionId = entry.sessionId;
  const turn = database.select().from(SessionTurnTable).where(and(eq(SessionTurnTable.sessionId, sessionId), eq(SessionTurnTable.id, entry.sessionRunId!))).get();
  if (!turn) return undefined;
  const link = {sessionRunId: turn.id, historyEntryId: entry.id, historyJsonlOffset: offset, summary: entry.result?.summary?.trim() ?? '', files: entry.result?.filesTouched ?? []};
  const written = database.insert(SessionTurnMemoryExtractionTable).values({sessionId, jsonlReadOffset: turn.jsonlReadOffset, ...link})
    .onConflictDoUpdate({target: [SessionTurnMemoryExtractionTable.sessionId, SessionTurnMemoryExtractionTable.jsonlReadOffset], set: link,
      setWhere: lt(SessionTurnMemoryExtractionTable.historyJsonlOffset, offset)}).run() as {changes?: number};
  return written.changes === 0 ? undefined : sessionId;
}

/** A finished turn (the engine's `agent_end` on the bus): the chat is noted, read once quiet, and counted once toward
 * curation's gate when it starts waiting to be read (5.5: "at least 5 chats since"). */
export async function noteFinishedTurn(daemon: Daemon, bindings: Bindings, curation: MemoryCuration, accountId: number, sessionId: string): Promise<void> {
  const session = chats(daemon, bindings).get(accountId, sessionId);
  if (!session) return;
  const accountRoot = daemon.data.paths.accountTaskRoot(accountId);
  const turn = bindings.stateDb(accountId).select({id: SessionTurnTable.id}).from(SessionTurnTable).where(eq(SessionTurnTable.sessionId, sessionId)).orderBy(desc(SessionTurnTable.id)).limit(1).get();
  await curation.turnCompleted({accountId, accountRoot, session, settings: bindings.settings(accountId)}, turn ? {sessionRun: {id: turn.id}} : {});
}
