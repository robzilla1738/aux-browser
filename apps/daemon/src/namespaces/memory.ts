import path from 'node:path';
import {createMemoryFilesStore, createMemoryNamespace} from '../aux-modules.ts';
import type {Bindings} from '../bindings.ts';
import memorySeed from '../services/memory-seed.json' with {type: 'json'};
import type {Daemon} from '../daemon.ts';
import {ensureMemoryFolder, loadDreamState, memoryCuration, RUNNING_STATUSES} from '../memory/curation.ts';
import {DreamingModelResolveError} from '../memory/model-unavailable.ts';
import {memoryManager, MemorySearchUnavailableError} from '../memory/index.ts';
import {memorySeedSettled} from '../memory/prepare.ts';
import {DaemonError} from '../errors.ts';
import {modelManagers} from './models.ts';
import {chats} from './chat-stores.ts';
import * as memory from '../services/memory-files.ts';
import {assertWithinMemoryDirectory, getLastUpdatedAt} from '../skills/settings.ts';
import type {Core} from '../trpc/core.ts';
import type {ProcedureRecord} from '../trpc/placeholders.ts';

export const NEEDS_BINDINGS = true;

/** The three starter pages for a new memory folder. */
export const MEMORY_SEED: Readonly<Record<string, string>> = memorySeed;

export async function create(core: Core, daemon: Daemon, bindings: Bindings): Promise<ProcedureRecord> {
  const {paths} = daemon.data;
  const files = memory.createMemoryFiles({controlHome: daemon.config.controlHome, taskHome: daemon.config.taskHome, boundary: daemon.boundary});
  const [curation, models] = await Promise.all([memoryCuration(daemon, bindings), modelManagers(daemon, bindings)]);
  const helpers = {...memory, ...files};
  const store = createMemoryFilesStore({stores: {memoryFiles: helpers}});
  /** Each Space receives the same starter pages when first opened in Settings. */
  const seeded = new Set<string>();
  const seed = (accountId: number, prefix = '') => {
    const root = paths.accountTaskRoot(accountId), directory = files.memoryDir(root), target = path.join(directory, prefix);
    if (seeded.has(target)) return;
    assertWithinMemoryDirectory(directory, target);
    ensureMemoryFolder(daemon, root, prefix);
    seeded.add(target);
  };
  // Every memory procedure waits for the bundled memory first (prepare.ts); a failed seed refuses with its cause.
  const accountProcedure = core.accountProcedure.use(async ({ctx, next}) => {
    try {
      await memorySeedSettled(daemon);
    } catch (error) {
      throw new DaemonError('PRECONDITION_FAILED', (error as Error).message);
    }
    seed(ctx.accountId);
    if (!ctx.chatSpace) return next();
    const memoryScope = await curation.settingsScope(ctx.accountId, ctx.chatSpace);
    seed(ctx.accountId, memoryScope.prefix);
    return next({ctx: {...ctx, memoryScope}});
  });
  return createMemoryNamespace({accountProcedure, memory: {
    ...helpers, ...store, getAccountRoot: paths.accountTaskRoot, assertWithinDirectory: assertWithinMemoryDirectory, getLastUpdatedAt, settings: bindings.settings, logger: daemon.logger, slowListMs: 1000,
    revertMemoryHistoryEntry: files.revertMemoryHistoryEntry,
    SessionStore: chats(daemon, bindings),
    MemoryManager: memoryManager(daemon), MemorySearchUnavailableError,
    isContextAwarenessReadable: (accountId: number) => (bindings.settings(accountId).get('contextAwareness') as {enabled?: boolean} | undefined)?.enabled === true, loadDreamState: async (accountRoot: string) => loadDreamState(daemon, accountRoot), dreamingAccounts: new Set(),
    search: curation.search, runDreaming: curation.runDreaming, extractMemories: curation.extractMemories, DreamingModelResolveError, isMemoryExtractionDisabledByPlan: () => false,
    runningStatuses: RUNNING_STATUSES, models,
  }}) as ProcedureRecord;
}
