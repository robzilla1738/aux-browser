import {existsSync} from 'node:fs';
import type {DatabaseSync} from 'node:sqlite';
import {createContextEvidenceStore, createContextHistoryStore, createContextLedgerStore, createContextWriteStore} from '../aux-modules.ts';
import type {Bindings} from '../bindings.ts';
import type {Daemon} from '../daemon.ts';
import {memoryManager} from '../memory/index.ts';
import {nativeRun} from '../native-host.ts';
import {createMemoryFiles} from '../services/memory-files.ts';
import {contextAwarenessReadQuerySchema, historyRowStart, resolveCredentialDomain} from '../history/helpers.ts';
import {boundSchema} from '../schemas/bound.ts';
import {BROWSER_BUNDLE_ID} from './capture.ts';
import {evidenceKeys} from './evidence.ts';

/** The ledger's summaries: kept as long as the account is (`durableDbBytes`); everything else goes after `retentionDays`. */
const DURABLE_TABLE = 'context_awareness_summaries';
/** A captured accessibility tree under this many bytes held only window chrome. */
export const EMPTY_TREE_BYTES = 2048;
export const TEN_MINUTES_MS = 600_000;
export const EPISODIC_DIR = 'episodic', CONTEXT_AWARENESS_PAGE_PREFIX = 'context-awareness-';

/** The ledger's use of its pages, from SQLite's page statistics: the bytes holding retained and durable rows (each table
 * with its indexes), and the free bytes on those pages. The schema page is not counted. */
export function measureDbFootprint(database: DatabaseSync): {retainedDbBytes: number; durableDbBytes: number; slackBytes: number} {
  const pages = database.prepare(`select s.tbl_name as tableName, sum(d.pgsize - d.unused) as used, sum(d.unused) as unused
    from dbstat as d join sqlite_schema as s on s.name = d.name group by s.tbl_name`).all() as {tableName: string; used: number; unused: number}[];
  const footprint = {retainedDbBytes: 0, durableDbBytes: 0, slackBytes: 0};
  for (const {tableName, used, unused} of pages) {
    footprint[tableName === DURABLE_TABLE ? 'durableDbBytes' : 'retainedDbBytes'] += used;
    footprint.slackBytes += unused;
  }
  return footprint;
}

// The stores are Aux's modules, typed by what each defines (allowJs infers their members).
type Store = ReturnType<typeof createContextLedgerStore>;
export interface ContextStores {
  write: ReturnType<typeof createContextWriteStore>;
  history: ReturnType<typeof createContextHistoryStore>;
  evidence: ReturnType<typeof createContextEvidenceStore>;
  keys: ReturnType<typeof evidenceKeys>;
  /** Whether the account has a ledger file. */
  hasLedger(accountId: number): boolean;
}

/** The device key for evidence (3): the native `dk-unwrap`, which answers it base64. */
function nativeDeviceKey(): Uint8Array {
  const run = nativeRun();
  if (!run) throw new Error('The device key is not available: the native host is not present');
  const {dk} = run('dk-unwrap');
  const key = typeof dk === 'string' ? Buffer.from(dk, 'base64') : undefined;
  if (key?.length !== 32) throw new Error('The device key is not 32 bytes');
  return key;
}

const made = new WeakMap<Daemon, ContextStores>();
/** Where a daemon's evidence keys come from instead of the native device key: the parity harness's fixed test key, and
 * tests. Set before the stores are first made. */
const keySources = new WeakMap<Daemon, (accountId: number) => Promise<Uint8Array> | Uint8Array>();
export function useEvidenceKeySource(daemon: Daemon, keyFor: (accountId: number) => Promise<Uint8Array> | Uint8Array): void {
  if (made.has(daemon)) throw new Error('The Context Awareness stores are already made');
  keySources.set(daemon, keyFor);
}

export function contextStores(daemon: Daemon, bindings: Bindings): ContextStores {
  const existing = made.get(daemon);
  if (existing) return existing;
  const {paths} = daemon.data, settings = bindings.settings, logger = daemon.logger;
  const memory = createMemoryFiles({controlHome: daemon.config.controlHome, taskHome: daemon.config.taskHome, boundary: daemon.boundary});
  // Ownership asserted, then the work inside the boundary: a file the stores remove.
  const write = <T>(work: () => T): T => {
    daemon.boundary.assertOwner();
    return daemon.boundary.sync(work);
  };
  // The account's evidence key: derived from the native device key, or the override's own per-account key.
  const override = keySources.get(daemon);
  const crypto = override ? evidenceKeys(() => new Uint8Array(32), {derive: (_device, accountId) => override(accountId)}) : evidenceKeys(nativeDeviceKey);
  const hasLedger = (accountId: number) => existsSync(paths.ledgerDb(accountId));
  const deletionEpochPurges = new Set<(accountId: number) => void>();
  const shared = {tables: bindings.stores.contextWrite.tables, operators: bindings.stores.contextWrite.operators, ledgerDb: bindings.ledgerDb, logger, AccountRegistry: daemon.data.accounts,
    memoryDir: memory.memoryDir, getAccountRoot: paths.accountTaskRoot, EPISODIC_DIR, CONTEXT_AWARENESS_PAGE_PREFIX, deletionEpochPurges};
  const writeStore = createContextWriteStore({stores: {contextWrite: {...bindings.stores.contextWrite, ...shared, write,
    eventInputSchema: boundSchema('contextAwarenessEventInputSchema'), eventTargetSchema: boundSchema('contextAwarenessEventTargetSchema'),
    eventPayloadSchema: boundSchema('contextAwarenessEventPayloadSchema'), browserAppName: 'Aux', browserBundleId: BROWSER_BUNDLE_ID,
    isCaptureAllowed: (accountId: number, options?: object) => history.isCaptureAllowed(accountId, options),
    resolveCredentialDomain, tenMinuteWindow: (at: number) => ({from: Math.floor(at / TEN_MINUTES_MS) * TEN_MINUTES_MS, to: Math.floor(at / TEN_MINUTES_MS) * TEN_MINUTES_MS + TEN_MINUTES_MS}),
    encryptEvidence: crypto.encryptEvidence, measureDbFootprint: (accountId: number) => measureDbFootprint(daemon.data.ledgerSqlite(accountId))}}});
  const history = createContextHistoryStore({contextHistory: {...bindings.contextHistory, settings, AccountRegistry: daemon.data.accounts, ledgerDb: bindings.ledgerDb,
    resolveCredentialDomain, historyRowStart, HISTORY_SEARCH_FOOTER_BYTES: 256, READ_BLOCK_SEPARATOR: '\n\n────────\n\n',
    // Aux takes no payment: no plan gates Context Awareness.
    accountHasAllowedPlan: () => true, CONTEXT_AWARENESS_ALLOWED_PLANS: [], isAccountExperimentalEligibleCached: () => true}});
  const {ContextAwarenessEventTable: events, ContextAwarenessBlobTable: blobs, ContextAwarenessSummaryTable: summaries} = shared.tables;
  const {eq, and, inArray, asc, sql} = shared.operators;
  /** 7.2's two queries. `selectEvents`: events left-joined to their blob, with the payload's shape, mode and submitted mark,
   * the blob's redacted size and the target's id; the caller adds the conditions and the order. */
  const selectEvents = (accountId: number) => bindings.ledgerDb(accountId).select({id: events.id, occurredAt: events.occurredAt, source: events.source, kind: events.kind,
    appName: events.appName, bundleId: events.bundleId, windowTitle: events.windowTitle, url: events.url, domain: events.domain, blobId: events.blobId,
    shape: sql`json_extract(${events.payload}, '$.shape')`, axMode: sql`json_extract(${events.payload}, '$.axMode')`, submitted: sql`json_extract(${events.payload}, '$.submitted')`,
    contentBytes: sql`coalesce(${blobs.redactedBytes}, 0)`, targetId: sql`json_extract(${events.target}, '$.targetId')`}).from(events).leftJoin(blobs, eq(blobs.id, events.blobId));
  /** `listSummariesByIds`: the completed summaries among `ids`, oldest window first, as summary records (4.1). */
  const listSummariesByIds = (accountId: number, ids: readonly string[]) => (ids.length === 0 ? []
    : (bindings.ledgerDb(accountId).select().from(summaries).where(and(inArray(summaries.id, [...ids]), eq(summaries.status, 'completed'))).orderBy(asc(summaries.windowFrom)).all() as Record<string, unknown>[])
      .map(row => ({id: row.id, kind: row.kind, windowFrom: row.windowFrom, windowTo: row.windowTo, createdAt: row.createdAt, title: row.title, description: row.description, body: row.body ?? '',
        apps: row.apps, domains: row.domains, citations: row.citations, sourceIds: row.sourceIds, status: row.status, error: row.error, model: row.model, inputTokens: row.inputTokens,
        outputTokens: row.outputTokens, durationMs: row.durationMs, digestedAt: row.digestedAt})));
  const evidence = createContextEvidenceStore({stores: {contextEvidence: {...bindings.contextHistory, ...bindings.stores.contextEvidence, ...shared, getDeletionEpoch: writeStore.getDeletionEpoch,
    decryptEvidence: crypto.decryptEvidence, decryptEvidenceBytes: crypto.decryptEvidenceBytes, encryptEvidenceBytes: crypto.encryptEvidenceBytes,
    clearContextAwareness: writeStore.clearContextAwareness, MemoryManager: memoryManager(daemon), selectEvents, listSummariesByIds, readQuerySchema: contextAwarenessReadQuerySchema,
    initDigestHistory: () => {}, digestHistory: {reconcileContextAwarenessDayPages: async (accountId: number, days: 'all' | readonly string[]) =>
      (await import('./comprehension.ts')).reconcileClearedDays(daemon, bindings, accountId, days)}}}});
  const stores: ContextStores = {write: writeStore, history, evidence, keys: crypto, hasLedger};
  made.set(daemon, stores);
  return stores;
}

/** The ledger store's reads, made on the shared write store (the namespace gives it Settings' helper and its stand-ins). */
export function contextLedgerStore(stores: ContextStores, bindings: Bindings, extra: Record<string, unknown>): Store {
  return createContextLedgerStore({stores: {contextLedger: {...bindings.stores.contextLedger, ledgerDb: bindings.ledgerDb, hasContextAwarenessLedger: stores.hasLedger,
    getContextAwarenessFootprint: stores.write.getContextAwarenessFootprint, suppressionSummary: stores.write.suppressionSummary, emptyTreeBytes: EMPTY_TREE_BYTES, tenMinutes: TEN_MINUTES_MS,
    ...extra}}});
}
