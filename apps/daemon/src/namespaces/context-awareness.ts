import {existsSync} from 'node:fs';
import path from 'node:path';
import {createContextAwarenessNamespace} from '../aux-modules.ts';
import {contextLedgerStore, contextStores} from '../context-awareness/stores.ts';
import type {Bindings} from '../bindings.ts';
import type {Daemon} from '../daemon.ts';
import type {Core} from '../trpc/core.ts';
import type {ProcedureRecord} from '../trpc/placeholders.ts';

export const NEEDS_BINDINGS = true;

// The stores are made once per daemon (src/context-awareness/stores.ts), shared with the retention and comprehension passes.
export {measureDbFootprint} from '../context-awareness/stores.ts';

export async function stopContextAwarenessAccount(daemon: Daemon, bindings: Bindings, accountId: number): Promise<void> {
  await (await import('../context-awareness/capture-runtime.ts')).removeContextAwarenessAccount(daemon, bindings, accountId);
}

export async function create(core: Core, daemon: Daemon, bindings: Bindings): Promise<ProcedureRecord> {
  const settings = bindings.settings;
  const helperPath = path.join(daemon.config.taskHome, 'runtime-computer-use', 'Aux Computer Use.app', 'Contents', 'MacOS', 'aux-computer-use');
  const observer = await (await import('../computer/index.ts')).observerManager(daemon, bindings);
  const {computerUseFactory} = await import('../computer/bridge.ts');
  const built = () => existsSync(helperPath) || computerUseFactory() !== null;
  const helper = {
    statusFor: (accountId: number) => ({path: helperPath, built: built(), ...observer.status(accountId)}),
    pause: (accountId: number, until?: number) => observer.pause(accountId, until ?? Number.MAX_SAFE_INTEGER),
    resume: (accountId: number) => observer.resume(accountId),
    requestHealth: async (accountId: number) => ({built: built(), health: await observer.requestHealth(accountId)}),
    requestPermissions: (accountId: number) => observer.requestPermissions(accountId),
    invoke: (name: string, payload: unknown, {owner}: {owner: {id: number}}) => observer.invoke(owner.id, name, payload),
    discardCaptureBuffer: async (accountId: number) => {
      if (observer.status(accountId).pid !== null) await observer.discardCaptureBuffer(accountId);
    },
  };
  const stores = contextStores(daemon, bindings), history = stores.history;
  const {queueWindow} = await import('../context-awareness/queue.ts');
  // Summarizing a window again (resummarize): its row queued on the ledger's connection, for the comprehension pass to take.
  const ledger = contextLedgerStore(stores, bindings, {settings, helper,
    enqueueWindow: (accountId: number, kind: '10min', window: {from: number; to: number}, ids: string[], now: number) => queueWindow(daemon.data.ledgerSqlite(accountId), kind, window, ids, now)});
  // History search and reads: the agent's history tools' own (src/history/search.ts), made on first use.
  let search: import('../history/search.ts').HistorySearch | undefined;
  const historySearch = async () => search ??= (await import('../history/search.ts')).createHistorySearch(daemon, bindings);
  const capture = (await import('../context-awareness/capture-runtime.ts')).browserCapture(daemon, bindings);
  const getContextCaptureStats = () => capture.stats();
  const schema = bindings.schema;
  // With capture off (the default) or nothing captured yet, today's answers (procedure-runs.json, "Context Awareness, capture
  // off"): nothing to summarize or digest, nothing to find, read, check or replay, and a tab signal ignored.
  const isOff = (accountId: number) => !(settings(accountId).get('contextAwareness') as {enabled?: boolean}).enabled;
  const isPaused = (accountId: number) => ((settings(accountId).get('contextAwareness') as {pausedUntil?: number | null}).pausedUntil ?? 0) > Date.now();
  const GATED = {digest: {days: 0, summaries: 0, failed: 0, gated: 'disabled'}};
  return createContextAwarenessNamespace({accountProcedure: core.accountProcedure, contextAwareness: {
    ...ledger, isCaptureAllowed: history.isCaptureAllowed, settings, helper, getContextCaptureStats,
    runContextAwarenessComprehension: async (accountId: number) => {
      const ca = await import('../context-awareness/comprehension.ts');
      return ca.runContextAwarenessComprehension(daemon, bindings, accountId, ca.comprehensionHelpers(daemon, bindings));
    },
    digestContextAwareness: async (accountId: number) => {
      if (isOff(accountId)) return GATED.digest;
      const ca = await import('../context-awareness/comprehension.ts');
      return ca.digestAccount(daemon, bindings, accountId, ca.comprehensionHelpers(daemon, bindings));
    },
    assembleHistoryEvidence: async (accountId: number, input: Record<string, unknown>) => (await historySearch()).assembleHistoryEvidence(accountId, input),
    readContextAwarenessEvents: (accountId: number, input: Record<string, unknown>) => stores.evidence.readContextAwarenessEvents(accountId, input),
    verifyContextAwarenessStore: stores.evidence.verifyContextAwarenessStore,
    replayContextAwarenessWindow: async (accountId: number, at: number, briefingOnly?: boolean) =>
      (await import('../context-awareness/comprehension.ts')).replayContextAwarenessWindow(daemon, bindings, accountId, at, briefingOnly),
    // Off or paused, a tab's signal is not recorded; otherwise it goes to the capture of the current account (2.2).
    reportUserTabSignal: async (accountId: number, input: Parameters<typeof capture.reportTabSignal>[0]) => {
      if (isOff(accountId) || isPaused(accountId) || capture.account() !== accountId) return;
      capture.reportTabSignal(input);
    },
    clearContextAwarenessAndFrames: stores.evidence.clearContextAwarenessAndFrames,
    // The summary model as Settings shows it (4.3): the module passes `models(accountId)` on, so that is the account.
    models: (accountId: number) => accountId,
    resolveContextAwarenessSummaryModel: async (accountId: number) => {
      const ca = await import('../context-awareness/comprehension.ts');
      return (await ca.summarySelection(ca.daemonModels(daemon, bindings), bindings, accountId)).selection;
    },
    resolveAppIcons: async (bundleIds: string[]) => {
      const [{appIcons}, {trim}] = await Promise.all([import('../open-apps.ts'), import('../routes/previews.ts')]);
      return appIcons(bundleIds, daemon.config.controlHome, trim);
    },
    eventQuerySchema: schema('contextAwarenessEventQuerySchema'), searchQuerySchema: schema('contextAwarenessSearchQuerySchema'), readQuerySchema: schema('contextAwarenessReadQuerySchema'),
    clearTargetSchema: schema('clearContextAwarenessTargetSchema'), summaryKindSchema: schema('contextAwarenessSummaryKindSchema'),
  }}) as ProcedureRecord;
}
