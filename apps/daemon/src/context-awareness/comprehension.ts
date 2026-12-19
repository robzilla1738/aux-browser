import {rm} from 'node:fs/promises';
import path from 'node:path';
import type {DatabaseSync} from 'node:sqlite';
import {backgroundWriters, BACKGROUND_CLOSED, managedInterval} from '../background.ts';
import type {Bindings} from '../bindings.ts';
import type {Daemon} from '../daemon.ts';
import {captureShape, flattenObservedHeadings, neutralizePromptInjectionSyntax, projectCapture, projectCaptureSince} from '../history/context-helpers.ts';
import {memoryManager} from '../memory/index.ts';
import {createMemoryFiles} from '../services/memory-files.ts';
import {BRIEFING_BYTES, rollupBriefing, windowBriefing, type BriefingHelpers, type WindowEvent} from './briefing.ts';
import {digestContextAwareness, reconcileClearedDayPages} from './digest.ts';
import {claim, complete, defer, enqueue, fail, hasUnsettledChildren, lastError, skip, TEN_MINUTES, type Job} from './queue.ts';
import {retentionDaysOf} from './retention.ts';
import {contextStores, EPISODIC_DIR} from './stores.ts';
import {ContractError, type CitedSource} from './summary.ts';
import {runSummary, scrubStored, summaryReasoning, type StreamSimple, type SummaryModel} from './summarize.ts';

export const COMPREHENSION_INTERVAL_MS = 60_000;
const JOBS_PER_PASS = 6, DAY_MS = 86_400_000, HOUR_MS = 3_600_000;

/** The read helpers (7.2) comprehension needs: an event's text for the briefing, the neutraliser, the heading flattener. */
export interface ReadHelpers {
  contentOf(accountId: number): BriefingHelpers['contentOf'];
  neutralize(text: string): string;
  flattenHeadings(markdown: string): string;
}
export interface PassResult {queued: number; completed: number; skipped: number; retried: number; failed: number; gated?: 'disabled'}

/** The read helpers on this daemon's stores and the core thread's projections (7.2): an event's stored text, decrypted
 * and projected; a page captured earlier in the window shown as the changes since, when they are smaller. */
export function comprehensionHelpers(daemon: Daemon, bindings: Bindings): ReadHelpers {
  const {evidence} = contextStores(daemon, bindings);
  const projected = async (accountId: number, event: WindowEvent) => {
    const [stored] = await evidence.readEventContent(accountId, [event.id]) as {id: string; content: string}[];
    if (stored === undefined) return undefined;
    const shape = captureShape(event.source, event.kind, typeof event.payload.shape === 'string' ? event.payload.shape : undefined);
    return {shape, projection: projectCapture(stored.content, shape)};
  };
  return {
    contentOf: accountId => async (event, earlier) => {
      const now = await projected(accountId, event);
      if (!now) return undefined;
      const before = earlier && await projected(accountId, earlier), since = before && projectCaptureSince(before.projection, now.projection);
      if (since) return {text: since.text, form: 'changes'};
      return {text: now.projection.text, form: now.shape === 'text' ? 'text' : 'tree'};
    },
    neutralize: neutralizePromptInjectionSyntax,
    flattenHeadings: flattenObservedHeadings,
  };
}

type Selection = {provider: string; modelId: string; thinkingLevel?: string};
type Registry = {resolve(id: string, provider: string): Promise<{model: SummaryModel['model']; apiKey?: string | undefined} | undefined>; resolveByCategory?(category: string): Promise<Selection | undefined>;
  streamSimple(model: never, context: never, options: never): unknown};
/** The account's model registry and the provider CLI runtime: the models namespace's, loaded on first use. */
export interface ModelSource {models(accountId: number): Promise<Registry>; quickModel(base: Selection): Promise<Selection | undefined>}
export function daemonModels(daemon: Daemon, bindings: Bindings): ModelSource {
  const loaded = import('../namespaces/models.ts');
  return {
    models: async (accountId): Promise<Registry> => (await (await loaded).modelManagers(daemon, bindings))(accountId),
    quickModel: async base => (await (await loaded).providerCli(daemon)).quickModel?.(base),
  };
}
/** The summary model (4.3): the chosen `summaryModel`, else the background model for the default model: a saved fast
 * category, the provider CLI's quick model, the registry's fast pick, then the default itself. The selection as Settings
 * shows it (`contextAwareness.summaryModelDefault`) and the model it resolves to. */
export async function summarySelection(source: ModelSource, bindings: Bindings, accountId: number) {
  const settings = bindings.settings(accountId), chosen = (settings.get('contextAwareness') as {summaryModel?: Selection}).summaryModel;
  const registry = await source.models(accountId), base = chosen ?? settings.get('defaultModel') as Selection | undefined;
  const picks: (() => Promise<Selection | undefined> | Selection | undefined)[] = chosen ? [() => chosen]
    : [() => (settings.get('modelCategories') as {fast?: Selection} | undefined)?.fast, () => (base ? source.quickModel(base) : undefined), () => registry.resolveByCategory?.('fast'), () => base];
  for (const pick of picks) {
    const candidate = await Promise.resolve().then(pick).catch(() => undefined);
    if (!candidate?.modelId || !candidate.provider) continue;
    const resolved = await registry.resolve(candidate.modelId, candidate.provider).catch(() => undefined);
    if (!resolved?.model) continue;
    const thinkingLevel = summaryReasoning(resolved.model, {explicit: !!chosen, thinkingLevel: candidate.thinkingLevel ?? base?.thinkingLevel}) ?? 'off';
    return {selection: {provider: resolved.model.provider, modelId: resolved.model.id, thinkingLevel, fastMode: false}, model: resolved.model, apiKey: resolved.apiKey};
  }
  throw new Error('no selected summary model available');
}
async function summaryModelFor(source: ModelSource, bindings: Bindings, accountId: number): Promise<SummaryModel & {label: string}> {
  const {selection, model, apiKey} = await summarySelection(source, bindings, accountId);
  return {model, apiKey, reasoning: selection.thinkingLevel === 'off' ? undefined : selection.thinkingLevel, label: `${model.provider}/${model.id}`};
}

const STALE_SUMMARY = Symbol('Context Awareness sources or consent changed');
function summaryStream(models: ModelSource, accountId: number, current: () => boolean): StreamSimple {
  return async (model, context, options) => {
    if (!current()) throw STALE_SUMMARY;
    const registry = await models.models(accountId);
    if (!current()) throw STALE_SUMMARY;
    return registry.streamSimple(model as never, context as never, options as never);
  };
}

const parse = <T>(value: unknown, fallback: T): T => {
  try {
    return typeof value === 'string' ? JSON.parse(value) as T : fallback;
  } catch {
    return fallback;
  }
};
function eventsOf(db: DatabaseSync, ids: readonly string[]): (WindowEvent & {domain: string | null})[] {
  if (!ids.length) return [];
  const rows = db.prepare(`SELECT * FROM context_awareness_events WHERE id IN (${ids.map(() => '?').join(', ')}) ORDER BY occurred_at, id`).all(...ids) as Record<string, unknown>[];
  return rows.map(row => ({id: String(row.id), occurredAt: Number(row.occurred_at), source: String(row.source), kind: String(row.kind), appName: String(row.app_name ?? ''), bundleId: String(row.bundle_id ?? ''),
    windowTitle: String(row.window_title ?? ''), url: row.url === null ? null : String(row.url), domain: row.domain === null ? null : String(row.domain),
    payload: parse(row.payload, {}), targetId: (parse(row.target, {}) as {targetId?: string}).targetId ?? null}));
}
function childrenOf(db: DatabaseSync, ids: readonly string[]) {
  if (!ids.length) return [];
  return (db.prepare(`SELECT * FROM context_awareness_summaries WHERE status = 'completed' AND id IN (${ids.map(() => '?').join(', ')}) ORDER BY window_from`).all(...ids) as Record<string, unknown>[])
    .map(row => ({id: String(row.id), windowFrom: Number(row.window_from), windowTo: Number(row.window_to), title: String(row.title), description: String(row.description), body: String(row.body ?? ''),
      apps: parse(row.apps, [] as string[]), domains: parse(row.domains, [] as string[])}));
}

const chains = new WeakMap<Daemon, Map<number, Promise<unknown>>>();
/** One pass for an account (4.1, "A pass"); the account's passes run one after another. */
export function runContextAwarenessComprehension(daemon: Daemon, bindings: Bindings, accountId: number, helpers: ReadHelpers,
  {now = Date.now, models = daemonModels(daemon, bindings)}: {now?: () => number; models?: ModelSource} = {}): Promise<PassResult> {
  const byAccount = chains.get(daemon) ?? new Map<number, Promise<unknown>>();
  chains.set(daemon, byAccount);
  const run = (byAccount.get(accountId) ?? Promise.resolve()).catch(() => {}).then(() => pass(daemon, bindings, accountId, helpers, now, models));
  byAccount.set(accountId, run);
  return run;
}

async function pass(daemon: Daemon, bindings: Bindings, accountId: number, helpers: ReadHelpers, now: () => number, models: ModelSource): Promise<PassResult> {
  const result: PassResult = {queued: 0, completed: 0, skipped: 0, retried: 0, failed: 0};
  const settings = bindings.settings(accountId).get('contextAwareness') as {enabled?: boolean; retentionDays?: number};
  const generation = daemon.data.accounts.getAccount(accountId)?.createdAt;
  if (!settings.enabled || generation === undefined) return {...result, gated: 'disabled'};
  const db = daemon.data.ledgerSqlite(accountId), {write} = contextStores(daemon, bindings);
  result.queued = enqueue(db, now());
  const enabled = () => daemon.data.accounts.getAccount(accountId)?.createdAt === generation &&
    !!(bindings.settings(accountId).get('contextAwareness') as {enabled?: boolean}).enabled;
  let summary: (SummaryModel & {label: string}) | undefined;
  const contentOf = helpers.contentOf(accountId), retentionCutoff = now() - retentionDaysOf(settings) * DAY_MS;
  for (let taken = 0; taken < JOBS_PER_PASS; taken++) {
    if (!enabled()) return {...result, gated: 'disabled'};
    const job = claim(db, now(), retentionCutoff);
    if (!job) break;
    // Every write after this point is dropped if the account changed or its captures were deleted meanwhile.
    const fence = write.createContextAwarenessWriteFence(accountId) as () => boolean;
    const current = () => fence() && enabled();
    if (job.kind === '6h' && hasUnsettledChildren(db, job)) {
      defer(db, job, now());
      continue;
    }
    try {
      const made = await summarizeJob(db, job, {helpers, contentOf, summary: async () => summary ??= await summaryModelFor(models, bindings, accountId),
        current, stream: summaryStream(models, accountId, current)});
      if (!fence() || daemon.data.accounts.getAccount(accountId)?.createdAt !== generation) {
        skip(db, job, 'the account changed or its captures were deleted', now());
        result.skipped++;
      } else if (!enabled()) {
        defer(db, job, now());
        return {...result, gated: 'disabled'};
      } else if (!made) {
        skip(db, job, 'its sources were cleared', now());
        result.skipped++;
      } else if (complete(db, job, made, now())) result.completed++;
    } catch (error) {
      const message = error instanceof ContractError ? `contract: ${error.message}` : error instanceof Error ? error.message : String(error);
      result[fail(db, job, message, now())]++;
    }
  }
  return result;
}

async function prepareSummary(db: DatabaseSync, job: Job, helpers: ReadHelpers, contentOf: BriefingHelpers['contentOf'], budget: number) {
  const sources = new Map<string, CitedSource>();
  let briefing: string, observedApps: string[], domains: string[];
  if (job.kind === '10min') {
    const events = eventsOf(db, job.sourceIds);
    if (!events.length) return undefined;
    for (const event of events) sources.set(event.id, {type: 'event', title: event.windowTitle, appName: event.appName, kind: event.kind, ...event.url ? {url: event.url} : {}});
    const previous = db.prepare(`SELECT window_from, window_to, title, description FROM context_awareness_summaries WHERE kind = '10min' AND status = 'completed'
      AND window_to <= ? AND window_to >= ? ORDER BY window_to DESC LIMIT 1`).get(job.windowFrom, job.windowFrom - HOUR_MS) as Record<string, unknown> | undefined;
    briefing = await windowBriefing({from: job.windowFrom, to: job.windowFrom + TEN_MINUTES, events, budget,
      ...previous ? {previous: {windowFrom: Number(previous.window_from), windowTo: Number(previous.window_to), title: String(previous.title), description: String(previous.description)}} : {}},
      {contentOf, neutralize: helpers.neutralize});
    observedApps = [...new Set(events.map(event => event.appName).filter(Boolean))];
    domains = [...new Set(events.flatMap(event => (event.domain ? [event.domain] : [])))];
  } else {
    const children = childrenOf(db, job.sourceIds);
    if (!children.length) return undefined;
    for (const child of children) sources.set(child.id, {type: 'summary', title: child.title});
    briefing = rollupBriefing({from: job.windowFrom, to: job.windowTo, children, budget}, helpers);
    observedApps = [...new Set(children.flatMap(child => child.apps))];
    domains = [...new Set(children.flatMap(child => child.domains))];
  }
  return {briefing, sources, observedApps, domains};
}

async function summarizeJob(db: DatabaseSync, job: Job, {helpers, contentOf, summary, stream, current}: {helpers: ReadHelpers; contentOf: BriefingHelpers['contentOf'];
  summary: () => Promise<SummaryModel & {label: string}>; stream: StreamSimple; current: () => boolean}) {
  const started = Date.now();
  const budget = lastError(db, job)?.startsWith('contract: ') ? BRIEFING_BYTES / 2 ** (job.attemptCount - 1) : BRIEFING_BYTES;
  const prepared = await prepareSummary(db, job, helpers, contentOf, budget);
  if (!prepared || !current()) return undefined;
  const model = await summary();
  if (!current()) return undefined;
  let run;
  try {
    run = await runSummary({stream, summary: model, kind: job.kind, briefing: prepared.briefing, sources: prepared.sources});
  } catch (error) {
    if (error === STALE_SUMMARY) return undefined;
    throw error;
  }
  const named = new Set(prepared.observedApps.map(app => app.toLowerCase())), scrub = (text: string) => scrubStored(text, helpers.neutralize);
  return {title: scrub(run.resolved.title), description: scrub(run.resolved.description.join(' ')), body: scrub(run.resolved.body),
    apps: run.resolved.apps.filter(app => named.has(app.toLowerCase())), domains: prepared.domains, citations: run.resolved.citations, model: model.label,
    inputTokens: run.inputTokens, outputTokens: run.outputTokens, durationMs: Date.now() - started};
}

/** Replays one historical window without changing its stored summary or the live queue. */
export async function replayContextAwarenessWindow(daemon: Daemon, bindings: Bindings, accountId: number, at: number, briefingOnly = false,
  helpers = comprehensionHelpers(daemon, bindings), models = daemonModels(daemon, bindings)) {
  const from = Math.floor(at / TEN_MINUTES) * TEN_MINUTES, to = from + TEN_MINUTES;
  const db = daemon.data.ledgerSqlite(accountId);
  const ids = db.prepare('SELECT id FROM context_awareness_events WHERE occurred_at >= ? AND occurred_at < ? ORDER BY occurred_at, id').all(from, to) as {id: string}[];
  if (!ids.length) return null;
  const generation = daemon.data.accounts.getAccount(accountId)?.createdAt;
  const fence = contextStores(daemon, bindings).write.createContextAwarenessWriteFence(accountId) as () => boolean;
  const current = () => fence() && generation !== undefined && daemon.data.accounts.getAccount(accountId)?.createdAt === generation;
  const job: Job = {id: '', kind: '10min', windowFrom: from, windowTo: to, sourceIds: ids.map(row => row.id), attemptCount: 1};
  if (briefingOnly) {
    const prepared = await prepareSummary(db, job, helpers, helpers.contentOf(accountId), BRIEFING_BYTES);
    return current() ? prepared?.briefing ?? null : null;
  }
  const maySummarize = () => current() && !!(bindings.settings(accountId).get('contextAwareness') as {enabled?: boolean}).enabled;
  if (!maySummarize()) return null;
  const result = await summarizeJob(db, job, {helpers, contentOf: helpers.contentOf(accountId), summary: () => summaryModelFor(models, bindings, accountId),
    current: maySummarize, stream: summaryStream(models, accountId, maySummarize)});
  return maySummarize() ? result ?? null : null;
}

/** The digest for an account (4.4), with the memory page writer, the boundary and the account's index. */
export function digestAccount(daemon: Daemon, bindings: Bindings, accountId: number, helpers: ReadHelpers) {
  const {write} = contextStores(daemon, bindings), fence = write.createContextAwarenessWriteFence(accountId) as () => boolean;
  const files = createMemoryFiles({controlHome: daemon.config.controlHome, taskHome: daemon.config.taskHome, boundary: daemon.boundary});
  const folder = path.join(files.memoryDir(daemon.data.paths.accountTaskRoot(accountId)), EPISODIC_DIR);
  return digestContextAwareness(daemon.data.ledgerSqlite(accountId), {folder, writePage: (file, text) => files.atomicWrite(file, text),
    removePage: file => daemon.boundary.awaited(() => rm(file, {force: true})), neutralize: helpers.neutralize, flattenHeadings: helpers.flattenHeadings,
    reconcileIndex: () => memoryManager(daemon).flushForAccountIfIndexed(accountId), fence});
}

/** The day pages after a clear (5, "Clearing"), through the same page writer and boundary as the digest. */
export async function reconcileClearedDays(daemon: Daemon, bindings: Bindings, accountId: number, days: 'all' | readonly string[]): Promise<void> {
  const files = createMemoryFiles({controlHome: daemon.config.controlHome, taskHome: daemon.config.taskHome, boundary: daemon.boundary}), helpers = comprehensionHelpers(daemon, bindings);
  const folder = path.join(files.memoryDir(daemon.data.paths.accountTaskRoot(accountId)), EPISODIC_DIR);
  await reconcileClearedDayPages(daemon.data.ledgerSqlite(accountId), {folder, writePage: (file, text) => files.atomicWrite(file, text),
    removePage: file => daemon.boundary.awaited(() => rm(file, {force: true})), neutralize: helpers.neutralize, flattenHeadings: helpers.flattenHeadings}, days);
}

export function startContextAwarenessComprehension(daemon: Daemon, loadBindings: () => Promise<Bindings>, loadHelpers: () => Promise<ReadHelpers>): void {
  const writers = backgroundWriters(daemon);
  let running: Promise<unknown> | undefined;
  const warn = (what: string) => (error: unknown) => {
    if ((error as Error)?.message !== BACKGROUND_CLOSED) daemon.logger.warn(`[ContextAwareness] ${what} failed`, {error});
  };
  const tick = () => running ??= writers.run(async () => {
    const [bindings, helpers] = await Promise.all([loadBindings(), loadHelpers()]), accountId = daemon.data.accounts.getCurrentAccountId();
    const stores = contextStores(daemon, bindings), readable = !!(bindings.settings(accountId).get('contextAwareness') as {enabled?: boolean}).enabled;
    if (readable) {
      await runContextAwarenessComprehension(daemon, bindings, accountId, helpers).catch(warn('Comprehension pass'));
      await digestAccount(daemon, bindings, accountId, helpers).catch(warn('Digest'));
    } else if (stores.hasLedger(accountId)) await stores.evidence.sealContextAwarenessFrames(accountId).catch(warn('Sealing evidence frames'));
  }).catch(warn('Comprehension pass')).finally(() => { running = undefined; });
  void tick();
  managedInterval(daemon, tick, COMPREHENSION_INTERVAL_MS);
}
