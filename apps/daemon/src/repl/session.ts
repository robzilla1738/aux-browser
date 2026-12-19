import {randomBytes} from 'node:crypto';
import {passiveDelay} from '../engine/passive-wait.ts';
import {createCdpConsole, type CdpConsoleEntry, type ConsoleQueryOptions, type ConsoleSummary} from '../browse/console.ts';
import {createHandoff} from '../browse/handoff.ts';
import {inputClient} from '../browse/natural-input.ts';
import type {BrowserCursorEvent} from '../browse/live-cursor.ts';
import {createWebMcp} from '../browse/webmcp.ts';
import {createNetwork, isNetworkActive, type ActiveMockRule, type BrowserEmulationOptions, type NetworkEntry, type NetworkMockRule, type NetworkThrottleOptions, type SseEventEntry, type WebSocketEntry} from '../browse/network.ts';
import {createPicked, type Pick} from '../browse/picked.ts';
import {createProfiler, isProfilerActive} from '../browse/profiler.ts';
import {createReader} from '../browse/read-page.ts';
import {createRecorder, ffmpegEncoder, isRecorderActive, type RecordingLaunch} from '../browse/recorder.ts';
import {createVideo} from '../browse/video.ts';
import {createScreenshotDiff} from '../browse/screenshot-diff.ts';
import {createSiteLimits} from '../browse/sites.ts';
import {fetchCoordinatorFor, type FetchClient} from '../agent/ask-first/machines.ts';
import {createReports} from '../browse/reports.ts';
import {createSnapshots} from '../browse/snapshot.ts';
import type {ObservedTarget} from '../browser/aux-actor-observe.ts';
import type {BoundCdp} from '../browser/bound-actions.ts';
import {ANNOTATE_NEEDS_SNAPSHOT, createWorld, GUEST_API, installPageScript, NavigationInterrupted, NavigationTimedOut, OPEN_TAB_INTERACTIVE_MS, PAGE_MOVED, TAB_CLOSED, TabNotAttachedError, type BrowserActorConsole, type Page, type WorldFiles} from '../browser/world.ts';
import {normalizeNavUrl, searchEngineOf} from '../browser/search-url.ts';
import {RESULT_BUDGET_BYTES, type Tool} from '../tools/common.ts';
import {createCodeModeToolBridge, type CodeModeToolBridge} from './codemode.ts';
import {CALLBACK_SETTLE_MS, createSandbox, type DisplayedImage, type StepResult} from './sandbox.ts';
import {CellBindingTracker, type ReplStateStore, type WarmReplLru} from './state-store.ts';
import {TabsNotClosed} from './tabs-not-closed.ts';
import {Refusal} from '../agent/ask-first/rules.ts';

export type ReplContent = {type: 'text'; text: string} | {type: 'image'; data: string; mimeType: string};
export interface ReplBackgroundJob {
  id: string;
  status: 'running' | 'completed' | 'failed';
  startedAt: number;
  endedAt?: number;
  result?: ReplResult;
  readonly done: Promise<ReplResult>;
}

export interface ReplResult {
  content: ReplContent[];
  isError?: boolean;
  details: {elapsedMs: number; error?: string; errorName?: string; output?: string; notes?: string; backgrounded?: boolean; jobId?: string};
  /** With `completion` (a CLI step): the step's parts, apart. */
  parts?: ReplParts;
}
export interface ReplParts {
  /** What the step's code gave, in Aux's value encoding; absent when it threw or was stopped. */
  value?: unknown;
  /** What it printed with `console`, one line per call. */
  console: string;
  /** Its error line, when it threw or was stopped. */
  error?: string;
  /** Aux's own lines after it: what it changed in tabs and pages, and notes such as a fresh REPL's. */
  notes: string;
}

const INFORM_NAMES = new Set([PAGE_MOVED, TAB_CLOSED]);
const informedText = (step: StepResult): string | undefined => {
  if (step.error === undefined || !step.errorName || !INFORM_NAMES.has(step.errorName)) return undefined;
  const prefix = `${step.errorName}: `;
  return step.error.startsWith(prefix) ? step.error.slice(prefix.length) : undefined;
};
const informs = (step: StepResult) => informedText(step) !== undefined;
const textOf = (step: StepResult, report: string[]) => {
  const info = informedText(step);
  return [step.error === undefined ? '' : info !== undefined ? `[Aux] ${info}` : `Error: ${step.error}`, step.output, ...report].filter(Boolean).join('\n');
};
export function replResult(step: StepResult, report: string[] = []): ReplResult {
  const images = step.images.map(image => ({type: 'image' as const, ...image}));
  const info = informedText(step);
  const isError = step.error !== undefined && info === undefined;
  const moved = info !== undefined ? [`[Aux] ${info}`] : [];
  const notesText = [...moved, ...report].filter(Boolean).join('\n');
  return {
    content: [{type: 'text', text: textOf(step, report)}, ...images],
    ...isError ? {isError: true} : {},
    details: {
      elapsedMs: step.elapsedMs,
      ...isError ? {error: step.error, ...step.errorName ? {errorName: step.errorName} : {}} : {},
      ...step.output ? {output: step.output} : {},
      ...notesText ? {notes: notesText} : {},
    },
  };
}
/** A step's parts apart: a tab moving or closing under it is a note, not its error. */
export function replParts(step: StepResult, report: string[] = []): ReplParts {
  const info = informedText(step);
  const moved = info !== undefined ? [`[Aux] ${info}`] : [];
  return {...'value' in step ? {value: step.value} : {}, console: step.output, ...step.error === undefined || info !== undefined ? {} : {error: step.error},
    notes: [...moved, ...report].join('\n')};
}

/** A tab the person named in their latest message. */
export interface ContextTab {
  targetId: string;
  /** Another REPL processed this message. Restore the tab only if the chat has no page to take back. */
  restore?: boolean;
  /** This REPL resolved the attachment, including when the person explicitly declined it. */
  taken(outcome?: 'declined'): unknown;
}
export interface ReplSessionOptions {
  /** This REPL replaces one whose browser task ended (chat-host.ts `interrupted`): its first step is told its variables are gone. */
  replaced?: boolean | undefined;
  /** The chat's browser task; without one the browser globals say so. */
  tab?: BoundCdp | undefined;
  /** A page the chat already works in (its attached tab), as the first `page`. */
  targetId?: string | undefined;
  /** The tab the person's newest message names (the composer's tab chip, an attached tab, a selection's page), until a
   * session of the chat takes it. Read at the start of every step: the first step after the message attaches it and makes it
   * `page`, unless `page` is a tab the chat opened itself, which stays `page` while the person's tab is attached beside it
   * and the step told where it is. */
  contextTab?: (() => Promise<ContextTab | undefined> | ContextTab | undefined) | undefined;
  /** Do not take a message's tab back after the agent explicitly lets it go. */
  contextReleased?: ((targetId: string) => unknown) | undefined;
  /** The chat's own tab it last worked in (its active agent tab), taken back as `page` by a session that has none: the
   * chat's first REPL after the browser task ended, the daemon restarted or the chat was loaded again. */
  chatTab?: (() => Promise<string | undefined> | string | undefined) | undefined;
  /** Ordered list of candidate owned tabs (active first, then remaining owned tabs newest-first) for clean fallback when one closes. */
  chatTabs?: (() => Promise<string[]> | string[]) | undefined;
  timeoutMs?: number;
  admit?: () => void;
  files?: ({save(path: string, bytes: Uint8Array): Promise<unknown>; load(path: string): Promise<Uint8Array>;
    saveOwned?(path: string, bytes: Uint8Array): Promise<{path: string; remove(): Promise<void>}>;
    reserveOwned?(asked: string, source?: string): Promise<{path: string; publish(bytes: Uint8Array): Promise<{path: string; remove(): Promise<void>}>; save(bytes: Uint8Array): Promise<string>}>;
    saveStream?(path: string, pieces: AsyncIterable<Uint8Array>): Promise<unknown>; ensurePath?(asked: string, mode: 'read' | 'write', source: string): Promise<string>}
    & Partial<WorldFiles>) | undefined;
  naturalInput?: boolean;
  sites?: {asksFirst(): boolean; confirm(request: {reason: string; sites: string[] | null}): Promise<boolean>};
  preview?: ((url: string) => Promise<{url: string}>) | undefined;
  tabs?: {keepResearchTab?(targetId: string, url: string): boolean; opened(page: Page): Promise<unknown> | unknown; navigated?(page: Page): Promise<unknown> | unknown; snapshotTaken(page: Page, snapshot: {tree: string}): Promise<unknown> | unknown; closed(targetId: string): unknown} | undefined;
  notify?: (title: string, message: string) => Promise<unknown>;
  releaseIdle?: ((targetId: string) => Promise<void>) | undefined;
  readPick?: ((id: string) => Promise<Pick | null | undefined>) | undefined;
  /** The supervised launcher and packaged encoder; plain development runs may use the login PATH. */
  launch?: RecordingLaunch;
  /** An image a step passed to `display`, made fit for the model as `read_file`'s are (tools/model-images.ts: the long edge
   * capped, re-encoded when large); undefined when it can't be. Without it images go as they are. */
  prepareImage?: ((image: DisplayedImage) => Promise<DisplayedImage | undefined>) | undefined;
  /** Optional browser-native `AuxActor.observeTarget` reader for debugger-free `readPage` calls. */
  observeNative?: ((targetId: string) => Promise<ObservedTarget | null>) | undefined;
  /** Optional browser-level `AuxActor` console client (backed by `browserCdp`) for zero-`Runtime.enable` console capture. */
  actorConsole?: BrowserActorConsole | undefined;
  onCursor?: ((event: BrowserCursorEvent) => void) | undefined;
  /** Unified CodeMode RPC tools exposed under `tools.<namespace>.<name>(args)`. */
  codeTools?: readonly Tool<any>[] | undefined;
  /** Working directory for `tools.*` stale-module file tracking. */
  cwd?: string | undefined;
  /** Zstd-compressed SQLite state store surviving restarts & LRU evictions. */
  stateStore?: ReplStateStore | undefined;
  /** Session identifier key used for `stateStore` persistence and `warmLru` registration. */
  stateSessionId?: string | undefined;
  /** Auto-unload user bindings idle for more than N cells (default 5). */
  maxBindingIdleCells?: number | undefined;
  /** Auto-unload oldest/largest user bindings once total serialized bindings exceed bytes (default 512 KiB). */
  maxBindingsBytes?: number | undefined;
  /** Warm interpreter LRU pool capping idle QuickJS instances. */
  warmLru?: WarmReplLru | undefined;
  /** When true, async steps exceeding `timeoutMs` promote to background jobs instead of killing the sandbox. */
  promoteOnTimeout?: boolean | undefined;
  /** Notified when a step promotes to a background job on timeout. */
  onBackgroundTimeout?: ((job: ReplBackgroundJob) => void) | undefined;
  /** Notified when a background-promoted step finishes. */
  onBackgroundComplete?: ((job: ReplBackgroundJob) => void) | undefined;
  /** Notified when a page records a console error/exception or failed network request. */
  onPreviewError?: ((event: {targetId: string; totalCount: number; latestSeq: number}) => void) | undefined;
}
const MAX_TIMER_MS = 2 ** 31 - 1;
export const IMAGE_LEFT_OUT = '[Aux] An image passed to display() could not be prepared for the model and was left out.';
export const CLOSING_MESSAGE = 'The original browser REPL is closing.';
export const RENEWED_MESSAGE = '[Aux] The previous step was stopped, so this one ran in a fresh REPL: page, tabs and the browser globals are kept; variables from earlier steps are gone.';
export const REPLACED_MESSAGE = '[Aux] The browser task the previous REPL ran in ended (the browser reconnected, quit or closed it), so this step runs in a fresh REPL: the chat\'s tabs are kept; variables from earlier steps are gone.';
export const NO_PAGE = 'No page is attached. Use attachBrowserTab(targetId) or openTab(url).';
export const PREVIEW_NEEDS_CHAT = 'preview() needs a chat';
export const OPEN_TAB_SNAPSHOT = 'Snapshot as the page became usable; it may still be loading. Call snapshot() only if it changes.';
export type ReplDisposeMode = 'keep-tabs' | 'close-owned-tabs';

/** A page the session can still work in. */
const live = (page: Page | null | undefined): page is Page => !!page && !page.closed;
const hostOf = (raw: string): string | undefined => {
  try {
    return new URL(raw).hostname.toLowerCase();
  } catch {
    return undefined;
  }
};
const baseDomainOf = (host: string): string => {
  if (/^\d+(?:\.\d+){3}$/.test(host) || host.includes(':')) return host;
  const parts = host.split('.').filter(Boolean);
  return parts.length >= 2 ? parts.slice(-2).join('.') : host;
};
const sameSiteHost = (a: string | undefined, b: string | undefined): boolean =>
  !!a && !!b && (a === b || baseDomainOf(a) === baseDomainOf(b));

/** Active REPL snapshot-forget hooks keyed by `stateSessionId` (`${accountId}:${chatId}` or `chatId`) so rewind and
 * compaction clear remembered REPL snapshot diffs without requiring extra cross-module wiring. */
const replForgetHooks = new Map<string, Set<() => void>>();

/** Clears remembered REPL snapshot outlines for a chat on rewind or compaction. */
export function forgetReplSeen(accountId: number, sessionId: string): void {
  const keys = [`${accountId}:${sessionId}`, sessionId];
  for (const key of keys) {
    const hooks = replForgetHooks.get(key);
    if (!hooks) continue;
    for (const forget of [...hooks]) {
      try { forget(); } catch {}
    }
  }
}

const globalsSignature = (map: ReadonlyMap<string, {fingerprint: string}>): string => {
  if (!map.size) return '';
  return [...map.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([name, info]) => `${name}:${info.fingerprint}`).join('\0');
};

export async function createReplSession({replaced, tab, targetId, contextTab, contextReleased, chatTab, chatTabs, timeoutMs, admit, notify, naturalInput, sites, files, launch, readPick, releaseIdle, tabs, preview, prepareImage, observeNative, actorConsole, onCursor, codeTools, cwd, stateStore, stateSessionId, maxBindingIdleCells, maxBindingsBytes, warmLru, promoteOnTimeout, onBackgroundTimeout, onBackgroundComplete, onPreviewError}: ReplSessionOptions = {}) {
  // The turn's result budget the running step was given (its `roomBytes`): no snapshot or read outgrows it.
  let room = RESULT_BUDGET_BYTES;
  const snapshots = createSnapshots({room: () => room}), reports = createReports(snapshots);
  const forgetSnapshotsHook = () => snapshots.forgetSeen();
  if (stateSessionId) {
    let hooks = replForgetHooks.get(stateSessionId);
    if (!hooks) replForgetHooks.set(stateSessionId, hooks = new Set());
    hooks.add(forgetSnapshotsHook);
  }
  let stepEnded: AbortController | undefined;
  const stepClock = () => stepEnded && !stepEnded.signal.aborted ? {remainingMs: sandbox.remaining(), ended: stepEnded.signal} : undefined;
  // Bookkeeping for smart zero-nerf tab reuse and external close reconciliation.
  type ClosedTabRecord = {targetId: string; url: string; owned: boolean};
  let stepCounter = 0;
  const openedInStep = new Map<string, number>();
  const pendingNav = new Map<string, {url: string; norm: string}>();
  const activeNavTargets = new Set<string>();
  const closedSinceLastStep = new Map<string, ClosedTabRecord>();
  const closedExternally = new Map<string, ClosedTabRecord>();
  const popups = new Set<string>();
  const popup = async (page: Page) => {
    popups.add(page.targetId);
    try {
      await limits.limitOpened(page);
      await tabs?.opened(page);
    } catch (error) {
      // The world closes it: it is no tab of the chat's to report.
      popups.delete(page.targetId);
      throw error;
    }
  };
  const inputOptions = {...naturalInput === undefined ? {} : {enabled: naturalInput}, drawPointer: false};
  const worldOptions = {releaseIdle, stepClock, popup, ...onCursor ? {onCursor} : {}, ...naturalInput === undefined ? {} : {naturalInput}, ...actorConsole ? {actorConsole} : {},
    dialog: (report: string) => notes.push(report),
    // Keep session_tabs URL/title synchronized on main-frame navigations so Agent Tabs doesn't stay stuck on Untitled/about:blank.
    navigated: (page: Page) => {
      if (closing || !page.owned) return;
      const currentUrl = page.url();
      if (currentUrl && currentUrl !== 'about:blank') {
        void Promise.resolve(tabs?.navigated?.(page)).catch(() => undefined);
      }
    },
    // A tab discovered missing or destroyed without a live Page handle in this world still gets pruned from session state.
    staleTarget: (goneId: string) => {
      pendingNav.delete(goneId);
      openedInStep.delete(goneId);
      forgetPage(goneId);
      const record = closedExternally.get(goneId) ?? {targetId: goneId, url: '', owned: true};
      closedSinceLastStep.set(goneId, record);
      closedExternally.set(goneId, record);
      void Promise.resolve(tabs?.closed(goneId)).catch(() => undefined);
    },
    // A tab whose debugger the browser let go of and Aux attached again is under the task's site limits before it is used:
    // the old debugger's hold went with it, and a site outside the limits that the tab reached meanwhile is refused.
    resumed: async (page: Page) => {
      await limits.forget(page.targetId);
      await limits.limitOpened(page, 'refuse');
    },
    video: (page: Page) => createVideo(page, {subscribe, launch, ...files?.ensurePath && files.saveOwned ? {files: {ensurePath: files.ensurePath, save: files.save, saveOwned: files.saveOwned, ...files.reserveOwned ? {reserveOwned: files.reserveOwned} : {}}} : {}}),
    // closeTab, page.close(), and external target closure: clear sandbox page, site limits, recording, and session_tabs immediately.
    closed: async (page: Page, external = false) => {
      pendingNav.delete(page.targetId);
      openedInStep.delete(page.targetId);
      forgetPage(page.targetId);
      onCursor?.({targetId: page.targetId, kind: 'hide'});
      if (external) {
        const record = {targetId: page.targetId, url: page.url(), owned: page.owned};
        closedSinceLastStep.set(page.targetId, record);
        closedExternally.set(page.targetId, record);
      }
      await recorder.stop(page).catch(() => undefined);
      await limits.forget(page.targetId);
      if (page.owned) await Promise.resolve(tabs?.closed(page.targetId)).catch(() => undefined);
      else await ask(() => contextReleased?.(page.targetId));
    },
    ...files?.finishedDownload && files.saveAs && files.readDownload && files.setInputFiles ? {files: files as WorldFiles} : {}};
  const world = tab ? createWorld(inputClient(tab, inputOptions), worldOptions) : undefined;
  const notes: string[] = [];
  /** Tabs let go during a step: gone from the list, not closed, so the step report leaves them out. */
  const released = new Set<string>();
  const noPage = (): never => {
    if (!world) needsBrowser();
    throw new Error(NO_PAGE);
  };
  const needsBrowser = () => {
    throw new Error('This session has no browser. Open Aux and try again.');
  };
  const globals: Record<string, unknown> & {page: Page | null; tabs: Page[]} = {page: null, tabs: []};
  const coordinator = () => (tab as {auxFetch?: ReturnType<typeof fetchCoordinatorFor>} | undefined)?.auxFetch
    ?? (typeof (tab as unknown as FetchClient | undefined)?.onEvent === 'function' ? fetchCoordinatorFor(tab as unknown as FetchClient) : undefined);
  const limits = createSiteLimits({tabs: () => world?.tabs() ?? [], coordinator, ...sites ?? {}});
  // The browser client's events, for the captures (network, recorder, profiler, video).
  const unsubscribes = new Set<() => void>();
  const subscribe = (listener: (event: {method: string; params: unknown; sessionId?: string}) => void) => {
    const off = (tab as unknown as FetchClient | undefined)?.onEvent?.(listener) ?? (() => {});
    const stop = () => {
      if (!unsubscribes.delete(stop)) return;
      off();
    };
    unsubscribes.add(stop);
    return stop;
  };
  const attachLimited = async (attach: () => Promise<Page>) => {
    const page = await attach();
    try {
      await limits.limitOpened(page);
    } catch (error) {
      await world!.releasePage(page.targetId).catch(() => undefined);
      throw error;
    }
    return page;
  };
  /** `page` as the step sees it now; a closed page is none. */
  const currentPage = () => {
    const page = sandbox.getGlobal('page') as Page | null;
    return live(page) ? page : null;
  };
  const setPage = (page: Page | null) => {
    sandbox.setGlobal('page', globals.page = page);
    if (page) cdpConsole.observePage(page);
  };
  /** A tab let go or closed is no longer `page`: a later step takes the chat's tab again instead of a page it can't use. */
  const forgetPage = (targetId: string) => {
    cdpConsole.forget(targetId);
    previewFailedRequests.delete(targetId);
    if (closing) return;
    try {
      if ((sandbox.getGlobal('page') as Page | null)?.targetId === targetId) setPage(null);
    } catch {
      if (globals.page?.targetId === targetId) globals.page = null;
    }
  };
  /** Structured recovery message when a target tab was closed externally, with current live tabs so the agent self-recovers cleanly. */
  const tabClosedNotice = async (closedId?: string): Promise<string> => {
    const record = closedId ? closedExternally.get(closedId) : [...closedSinceLastStep.values()].at(-1);
    const id = closedId ?? record?.targetId;
    const priorUrl = record?.url && record.url !== 'about:blank' ? ` (${record.url})` : '';
    const headline = id
      ? `Tab ${id}${priorUrl} was closed and has been removed from this session.`
      : 'The tab this session was working in was closed and has been removed from this session.';
    const attachedTabs = world?.tabs() ?? [];
    const attachedLine = attachedTabs.length
      ? `Attached session tabs still open:\n${attachedTabs.map(t => `- ${t.targetId}: ${t.url() || 'about:blank'}${t.owned ? ' (owned)' : ''}`).join('\n')}`
      : 'Attached session tabs still open: none.';
    let browserLine = '';
    if (world) {
      const liveTabs = await world.listBrowserTabs().catch(() => []);
      const shown = liveTabs.slice(0, 15);
      browserLine = shown.length
        ? `Open browser tabs:\n${shown.map(t => {
          const paneTag = t.pane
            ? ` [${t.pane} pane${t.ghost ? ' · Ghost' : ''}]`
            : t.ghost
              ? ' [Ghost]'
              : '';
          return `- ${t.targetId}${paneTag}: ${t.title ? `${t.title} — ` : ''}${t.url}`;
        }).join('\n')}${liveTabs.length > shown.length ? `\n… and ${liveTabs.length - shown.length} more (call listBrowserTabs() to see all).` : ''}`
        : 'Open browser tabs: none.';
    }
    const guidance = attachedTabs.length
      ? 'Use page or getTabByTargetId(targetId) for an open session tab, attachBrowserTab(targetId) for one of the live tabs above, or openTab(url) to open a fresh tab.'
      : 'Call openTab(url) to open a fresh tab, or attachBrowserTab(targetId) with one of the live browser tabs above.';
    return [headline, attachedLine, browserLine, guidance].filter(Boolean).join('\n');
  };
  const makeTabClosedError = async (closedId?: string): Promise<Error> => {
    const error = new Error(await tabClosedNotice(closedId));
    error.name = TAB_CLOSED;
    return error;
  };
  /** A tab the agent attached becomes `page` when it has none, as `openTab`'s does: `await attachBrowserTab(id)` and then
   * `page.title()` read null in 761 (the attached tab was only the call's answer). */
  const attachAsPage = async (attach: () => Promise<Page>) => {
    const page = await attachLimited(attach);
    if (!currentPage()) setPage(page);
    return page;
  };
  // `access` is the chat's read check on a page; the CLI's session has none of its own.
  const reader = createReader({currentPage: () => globals.page, room: () => room, ...observeNative ? {observeNative} : {}});
  const recorder = createRecorder({currentPage: () => globals.page, subscribe, ...files ? {save: files.save} : {},
    ...launch ? {encoder: ffmpegEncoder({launch: launch.launcher, loginPath: launch.loginPath, ...launch.bundledFfmpeg ? {bundledFfmpeg: launch.bundledFfmpeg} : {}})} : {}});
  let previewErrorSeq = 0;
  const previewFailedRequests = new Map<string, Array<NetworkEntry & {seq: number}>>();
  const screenshotBaselines = new Map<string, Uint8Array>();
  const resolveTargetPage = (givenTargetId?: string): Page | null => {
    if (givenTargetId) {
      const found = world?.getTabByTargetId(givenTargetId);
      if (live(found)) return found;
      return null;
    }
    return live(globals.page) ? globals.page : currentPage();
  };
  const emitPreviewError = (targetId: string) => {
    previewErrorSeq++;
    const page = resolveTargetPage(targetId);
    const consoleErrors = page ? cdpConsole.entries(page, {errorsOnly: true}).length : 0;
    const failedCount = previewFailedRequests.get(targetId)?.length ?? 0;
    onPreviewError?.({targetId, totalCount: consoleErrors + failedCount, latestSeq: previewErrorSeq});
  };
  const subscribeConsole = (listener: (event: {method: string; params: unknown; sessionId?: string}) => void) => {
    const offTab = subscribe(listener);
    const offActor = actorConsole?.onEvent(listener);
    const stop = () => {
      if (!unsubscribes.delete(stop)) return;
      offTab();
      offActor?.();
    };
    unsubscribes.add(stop);
    return stop;
  };
  const cdpConsole = createCdpConsole({
    currentPage: () => live(globals.page) ? globals.page : currentPage(),
    subscribe: subscribeConsole,
    ...actorConsole ? {sendActor: actorConsole.send} : {},
    onError: targetId => emitPreviewError(targetId),
  });
  const network = createNetwork({
    currentPage: () => live(globals.page) ? globals.page : currentPage(),
    subscribe,
    ...files ? {save: files.save} : {},
    onFailedRequest: (targetId, entry) => {
      let bucket = previewFailedRequests.get(targetId);
      if (!bucket) previewFailedRequests.set(targetId, bucket = []);
      bucket.push({...entry, seq: previewErrorSeq + 1});
      if (bucket.length > 500) bucket.splice(0, bucket.length - 500);
      emitPreviewError(targetId);
    },
  });
  const screenshotDiffFn = createScreenshotDiff({currentPage: () => live(globals.page) ? globals.page : currentPage(), ...files ? {save: files.save, load: files.load} : {}});
  const host: Record<string, unknown> = {
    page: null,
    tabs: [],
    openTab: async (url = 'about:blank') => {
      const address = String(url);
      await limits.checkOpen(address);
      const browser = world ?? needsBrowser();
      const wanted = address !== 'about:blank' ? normalizeNavUrl(address) : 'about:blank';
      const wantedHost = address !== 'about:blank' ? hostOf(address) : undefined;
      const wantedSearchEngine = address !== 'about:blank' ? searchEngineOf(address) : null;
      let reused: Page | undefined;
      let reuseKind: 'stuck' | 'search' | 'retry-loop' | undefined;
      if (address !== 'about:blank') {
        const ownedLive = browser.tabs().filter(tabPage => tabPage.owned && !tabPage.closed && !activeNavTargets.has(tabPage.targetId));
        // Priority 1: reuse an untouched owned tab stuck/abandoned on about:blank (timed-out openTab or blank tab from an earlier step).
        reused = ownedLive.find(tabPage => {
          const current = tabPage.url();
          if (current && current !== 'about:blank') return false;
          if (tabPage.cdp.auxActs > 0) return false;
          return pendingNav.has(tabPage.targetId) || (openedInStep.get(tabPage.targetId) ?? stepCounter) < stepCounter;
        });
        if (reused) reuseKind = 'stuck';
        if (!reused) {
          reused = ownedLive.find(tabPage => {
            if (tabPage.cdp.auxActs > 0) return false;
            const stuck = pendingNav.get(tabPage.targetId);
            if (!stuck) return false;
            return stuck.norm === wanted
              || sameSiteHost(hostOf(stuck.url), wantedHost)
              || sameSiteHost(hostOf(tabPage.url()), wantedHost);
          });
          if (reused) reuseKind = 'stuck';
        }
        // Priority 3: reuse an owned tab already displaying search results on the same search engine so iterative search
        // refinements navigate the search tab instead of spawning dozens of search tabs.
        if (!reused && wantedSearchEngine) {
          reused = [...ownedLive].reverse().find(tabPage => {
            const current = tabPage.url();
            return !!current && searchEngineOf(current) === wantedSearchEngine;
          });
          if (reused) reuseKind = 'search';
        }
        // Priority 4: break runaway retry loops that keep calling openTab(sameUrl) across steps without interacting
        // with the earlier copies (2 copies remain allowed for legitimate side-by-side comparison).
        if (!reused) {
          const untouchedSameUrl = ownedLive.filter(tabPage =>
            tabPage.cdp.auxActs === 0
            && (openedInStep.get(tabPage.targetId) ?? stepCounter) < stepCounter
            && normalizeNavUrl(tabPage.url()) === wanted
          );
          if (untouchedSameUrl.length >= 2) {
            reused = untouchedSameUrl[untouchedSameUrl.length - 1];
            reuseKind = 'retry-loop';
          }
        }
      }
      const alreadyLoaded = !!reused && normalizeNavUrl(reused.url()) === wanted;
      if (reused && alreadyLoaded) {
        pendingNav.delete(reused.targetId);
        if (!currentPage() || reuseKind === 'search' || reuseKind === 'retry-loop') setPage(reused);
        await Promise.resolve(tabs?.navigated?.(reused)).catch(() => undefined);
        notes.push(`[Aux] Reused tab (${reused.targetId}) which already has ${reused.url()} open.`);
        const shot = await snapshots.snapshot(reused).catch(() => undefined);
        if (shot) {
          notes.push(OPEN_TAB_SNAPSHOT, shot.tree);
          await tabs?.snapshotTaken(reused, shot);
        }
        return reused;
      }
      const page = reused ?? await browser.openTab();
      activeNavTargets.add(page.targetId);
      let pending = false;
      try {
        if (!reused) {
          // The Fetch policy must see the first navigation and every redirect it takes.
          await limits.limitOpened(page);
          await tabs?.opened(page);
        }
        if (address !== 'about:blank') {
          await page.goto(address, {timeout: OPEN_TAB_INTERACTIVE_MS});
        }
      } catch (error) {
        if (error instanceof NavigationInterrupted) {
          // The owned tab and its row stay for attachBrowserTab; a debugger that is gone takes its limits with it.
          if (page.closed) await limits.forget(page.targetId);
          throw error;
        } else if (error instanceof NavigationTimedOut) {
          pending = true;
          pendingNav.set(page.targetId, {url: address, norm: wanted});
        } else {
          if (!reused || !page.url() || page.url() === 'about:blank') {
            await page.close().catch(() => undefined);
          }
          throw error;
        }
      } finally {
        activeNavTargets.delete(page.targetId);
      }
      openedInStep.set(page.targetId, stepCounter);
      if (!pending) pendingNav.delete(page.targetId);
      if (!currentPage()) setPage(page);
      if (address !== 'about:blank' && page.url() && page.url() !== 'about:blank') {
        await Promise.resolve(tabs?.navigated?.(page)).catch(() => undefined);
      }
      if (pending || (address !== 'about:blank' && (!page.url() || page.url() === 'about:blank'))) {
        if (address !== 'about:blank' && (!page.url() || page.url() === 'about:blank')) {
          pendingNav.set(page.targetId, {url: address, norm: wanted});
        }
        const loadingTarget = page.url() && page.url() !== 'about:blank' ? page.url() : address;
        notes.push(reused
          ? `[Aux] Reused tab (${page.targetId}) and started loading ${loadingTarget}; it is still loading. Call snapshot(page) once ready or page.goto(url) to redirect it instead of opening another tab.`
          : `[Aux] Tab (${page.targetId}) opened and is still loading ${loadingTarget}. Call snapshot(page) once ready or page.goto(url) to redirect it instead of opening another tab.`);
        return page;
      }
      if (reused) notes.push(`[Aux] Reused tab (${page.targetId}) for ${page.url() || address}.`);
      const shot = await snapshots.snapshot(page).catch(() => undefined);
      if (shot) {
        notes.push(OPEN_TAB_SNAPSHOT, shot.tree);
        await tabs?.snapshotTaken(page, shot);
      }
      return page;
    },
    closeTab: (page: Page) => (world ?? needsBrowser()).closeTab(page),
    allowSites: (list: unknown) => limits.allowSites(list as never),
    getTabByTargetId: (id: unknown) => (world ?? needsBrowser()).getTabByTargetId(id),
    listBrowserTabs: () => (world ?? needsBrowser()).listBrowserTabs(),
    attachBrowserTab: async (id: unknown) => {
      try {
        return await attachAsPage(() => (world ?? needsBrowser()).attachBrowserTab(id));
      } catch (error) {
        if (error instanceof TabNotAttachedError && error.tabClosed) {
          await Promise.resolve(tabs?.closed(error.targetId)).catch(() => undefined);
          forgetPage(error.targetId);
          throw await makeTabClosedError(error.targetId);
        }
        throw error;
      }
    },
    attachActiveBrowserTab: () => attachAsPage(() => (world ?? needsBrowser()).attachActiveBrowserTab()),
    attachSplitPanes: async () => {
      const bound = world ?? needsBrowser();
      const pair = await bound.attachSplitPanes();
      await Promise.all([limits.limitOpened(pair.left), limits.limitOpened(pair.right)]);
      setPage(pair.left);
      return pair;
    },
    annotatedScreenshot: async (page?: Page | object, options?: object) => {
      const target = page && 'targetId' in page ? page as Page : globals.page ?? noPage(), given = (page && !('targetId' in page) ? page : options ?? {}) as never;
      try {
        return await target.annotatedScreenshot(given);
      } catch (error) {
        if ((error as Error).message !== ANNOTATE_NEEDS_SNAPSHOT) throw error;
        const shot = await snapshots.snapshot(target);
        notes.push(shot.tree);
        await tabs?.snapshotTaken(target, shot);
        return target.annotatedScreenshot(given);
      }
    },
    installPageScript: (page: Page, key: string, script: never) => installPageScript(page, key, script),
    preview: async (url: unknown) => {
      if (!preview) throw new Error(PREVIEW_NEEDS_CHAT);
      return {url: (await preview(String(url))).url, shown: 'beside the chat'};
    },
    // The answer is its tree as a text, with `tree`, `diff` and `refs` on it: a step that slices or searches a snapshot
    // as the text it prints as gets that, where a plain object answered `not a function`.
    snapshot: async (page?: Page | object, options?: object) => {
      const target = page && 'targetId' in page ? page as Page : globals.page ?? noPage();
      const answer = await snapshots.snapshot(target, (page && !('targetId' in page) ? page : options ?? {}) as never);
      if (target.url() && target.url() !== 'about:blank') pendingNav.delete(target.targetId);
      return Object.assign(new String(answer.tree), answer);
    },
    auxReleasePage: async (target: Page | string) => {
      const targetId = typeof target === 'string' ? target : target.targetId;
      released.add(targetId);
      const browser = world ?? needsBrowser(), page = browser.getTabByTargetId(targetId);
      if (page) await recorder.stop(page).catch(() => undefined);
      const done = await browser.releasePage(targetId);
      if (done) {
        await limits.forget(targetId);
        forgetPage(targetId);
        await ask(() => contextReleased?.(targetId));
      }
      return done;
    },
    auxReleaseAllPages: async () => {
      const browser = world ?? needsBrowser(), open = browser.tabs();
      for (const page of open) released.add(page.targetId);
      await Promise.all(open.map(page => recorder.stop(page).catch(() => undefined)));
      await browser.releaseAllPages();
      await Promise.all(open.map(page => limits.forget(page.targetId)));
      for (const page of open) {
        forgetPage(page.targetId);
        if (!page.owned) await ask(() => contextReleased?.(page.targetId));
      }
    },
    readPage: (page?: unknown, options?: unknown) => reader(page, options),
    handoff: (message?: unknown, options?: object) => handoff(message, options as never),
    webmcp: createWebMcp(() => globals.page),
    consoleCapture: cdpConsole,
    network,
    profiler: createProfiler({currentPage: () => globals.page, subscribe, ...files ? {save: files.save, load: files.load, ...files.saveStream ? {saveStream: files.saveStream} : {}} : {}}),
    recorder,
    screenshotDiff: screenshotDiffFn,
    // A picked element's tab: one already open, else attached for the task (borrowed); a closed one is refused.
    picked: createPicked({read: async id => readPick ? readPick(id) : null, attach: async targetId => {
      const browser = world ?? needsBrowser();
      const open = browser.getTabByTargetId(targetId) ?? ((await browser.listBrowserTabs()).some(tab => tab.targetId === targetId) ? await attachLimited(() => browser.attachBrowserTab(targetId)) : undefined);
      if (!open || open.closed) throw new Error('The tab the element was picked in is closed. Ask the user to pick it again.');
      return open;
    }}),
    // As long as asked, up to what the step has left (a timer holds at most 2^31 - 1 ms), and over when the step ends: a
    // stopped step's sleep has no step left to wake, and Stop and closing the REPL wait for its host calls to settle.
    sleep: (ms: number) => passiveDelay(Math.max(0, Math.min(Number(ms) || 0, sandbox.remaining(), MAX_TIMER_MS)), stepEnded?.signal).catch(() => undefined),
  };
  let closing = false, running: Promise<unknown> = Promise.resolve(), parking: Promise<unknown> = Promise.resolve(), stepSignal: AbortSignal | undefined;
  let lruEvicted = false;
  const lruId = stateSessionId ?? `repl-${randomBytes(4).toString('hex')}`;
  const bindingTracker = new CellBindingTracker({
    ...(maxBindingIdleCells !== undefined ? {maxIdleCells: maxBindingIdleCells} : {}),
    ...(maxBindingsBytes !== undefined ? {maxTotalBytes: maxBindingsBytes} : {}),
  });
  const backgroundJobs = new Map<string, ReplBackgroundJob>();
  const activePromotedAborts = new Set<AbortController>();
  const toolBridge: CodeModeToolBridge | undefined = codeTools?.length
    ? createCodeModeToolBridge(codeTools, {
      cwd,
      signal: () => stepSignal,
      admit: () => {
        if (closing) throw new Error(CLOSING_MESSAGE);
        admit?.();
      },
    })
    : undefined;
  if (toolBridge) (host as Record<string, unknown>).tools = toolBridge.toolsGlobal;

  let lastPersistedSignature = '';

  const hydrateFromStateStore = (targetSandbox: Awaited<ReturnType<typeof createSandbox>>) => {
    if (!stateStore || !stateSessionId) return;
    const saved = stateStore.load(stateSessionId);
    if (!saved) return;
    const names = Object.keys(saved.bindings);
    if (!names.length) return;
    for (const [name, value] of Object.entries(saved.bindings)) {
      targetSandbox.restoreUserGlobal(name, value);
    }
    stepCounter = Math.max(stepCounter, saved.cellIndex);
    const snapshotMap = targetSandbox.snapshotUserGlobals();
    bindingTracker.reconcile(stepCounter, snapshotMap);
    lastPersistedSignature = globalsSignature(snapshotMap);
    notes.push(`[Aux] Restored ${names.length} REPL variable(s) from saved state.`);
  };

  const persistToStateStore = (targetSandbox: Awaited<ReturnType<typeof createSandbox>>, precomputed?: Map<string, {value: unknown; sizeBytes: number; fingerprint: string}>) => {
    if (!stateStore || !stateSessionId || targetSandbox.interrupted()) return;
    const snapshotMap = precomputed ?? targetSandbox.snapshotUserGlobals();
    const signature = globalsSignature(snapshotMap);
    if (signature === lastPersistedSignature) return;
    const record: Record<string, unknown> = {};
    for (const [name, info] of snapshotMap) record[name] = info.value;
    stateStore.save(stateSessionId, stepCounter, record);
    lastPersistedSignature = signature;
  };

  const handoff = createHandoff({currentPage: () => globals.page, hold: work => sandbox.hold(work), signal: () => stepSignal, ...notify ? {notify} : {}});
  const makeSandbox = () => createSandbox({globals: host, api: GUEST_API, ...timeoutMs === undefined ? {} : {timeoutMs}, admit: () => {
    if (closing) throw new Error(CLOSING_MESSAGE);
    admit?.();
  }});
  let sandbox = await makeSandbox();
  hydrateFromStateStore(sandbox);

  const lruHandle = {
    id: lruId,
    isBusy: () => sandbox.isBusy() || [...backgroundJobs.values()].some(job => job.status === 'running'),
    evict: async () => {
      if (closing || lruEvicted || lruHandle.isBusy()) return;
      persistToStateStore(sandbox);
      await sandbox.drain(CALLBACK_SETTLE_MS).catch(() => undefined);
      sandbox.dispose();
      lruEvicted = true;
    },
  };
  if (warmLru) await warmLru.touch(lruHandle);

  /** A step that was stopped (its time, a synchronous block, Stop) or LRU-evicted starts a fresh interpreter for the
   * next step, keeping page, tabs and (when stateStore is configured) persisted serializable variables. */
  let renewing: Promise<void> | undefined;
  const renewIfStopped = () => (sandbox.interrupted() || lruEvicted) ? renewing ??= (async () => {
    const page = globals.page;
    const wasEvicted = lruEvicted;
    lruEvicted = false;
    if (!wasEvicted) {
      await sandbox.drain(CALLBACK_SETTLE_MS).catch(() => undefined);
      sandbox.dispose();
    }
    bindingTracker.clear();
    sandbox = await makeSandbox();
    sandbox.setGlobal('page', page);
    sandbox.setGlobal('tabs', world?.tabs() ?? []);
    if (wasEvicted) hydrateFromStateStore(sandbox);
    else notes.push(RENEWED_MESSAGE);
  })().finally(() => renewing = undefined) : renewing;
  // The chat's tab, attached at the start; one that will not attach says why in the next step, not as an empty page.
  if (targetId && world) {
    try {
      setPage(await world.attachBrowserTab(targetId));
    } catch (error) {
      if (!(error instanceof TabNotAttachedError)) {
        sandbox.dispose();
        throw error;
      }
      notes.push(`[system] ${error.message}`);
    }
  }
  if (replaced) notes.push(REPLACED_MESSAGE);

  const takeTab = async (targetId: string, refresh?: AbortSignal) => {
    const known = world!.getTabByTargetId(targetId);
    if (!live(known)) return attachLimited(() => world!.attachBrowserTab(targetId));
    // The tab is attached: a document that can't be read again now is followed by its next read as usual, never reported
    // as a tab that won't attach. One that closed meanwhile is attached again.
    if (refresh) await known.refreshDocument(refresh).catch(() => undefined);
    return live(known) ? known : attachLimited(() => world!.attachBrowserTab(targetId));
  };
  const ask = async <T>(read: (() => T | Promise<T>) | undefined) => {
    try {
      return await read?.();
    } catch {
      return undefined;
    }
  };
  const restoreChatPage = async (cut: AbortSignal) => {
    if (cut.aborted || currentPage()) return;
    const candidates: string[] = [];
    const seen = new Set<string>();
    const addCandidate = (id: string | undefined) => {
      if (id && !seen.has(id)) {
        seen.add(id);
        candidates.push(id);
      }
    };
    const activeOwn = await ask(chatTab);
    addCandidate(activeOwn);
    // Only fall back to other owned tabs when a tab was just closed externally or the active tab itself turns out closed.
    let allowFallback = closedSinceLastStep.size > 0;
    const tryFallback = async () => {
      const listed = await ask(chatTabs);
      if (Array.isArray(listed)) for (const id of listed) addCandidate(id);
      for (const tabPage of (world?.tabs() ?? []).filter(t => t.owned && !t.closed).reverse()) addCandidate(tabPage.targetId);
    };
    if (allowFallback) await tryFallback();
    for (let index = 0; index < candidates.length; index++) {
      const own = candidates[index]!;
      if (cut.aborted) return;
      if (world?.getTabByTargetId(own)?.debuggerCanceledByUser) continue;
      try {
        const page = await takeTab(own);
        if (page && !cut.aborted) {
          setPage(page);
          return;
        }
      } catch (error) {
        if (error instanceof TabNotAttachedError && error.tabClosed) {
          if (!allowFallback) {
            allowFallback = true;
            await tryFallback();
          }
        }
      }
    }
  };
  const establish = async (cut: AbortSignal) => {
    if (!world || closing) return;
    // The chat's admission holds for this as for any host operation; refused, the step's own first call says so.
    try {
      admit?.();
    } catch {
      return;
    }
    const context = await ask(contextTab);
    if (context?.restore) await restoreChatPage(cut);
    if (cut.aborted) return;
    if (context?.restore && currentPage()) {
      await ask(() => context.taken());
      return;
    }
    if (context) {
      let tab: Page | undefined, failure: unknown;
      try {
        tab = await takeTab(context.targetId, cut);
      } catch (error) {
        failure = error;
      }
      if (cut.aborted) return;
      const page = currentPage();
      if (!tab) {
        if (failure instanceof TabNotAttachedError && failure.tabClosed) {
          notes.push(`[Aux] The tab the user attached (${context.targetId}) was closed.`);
          await ask(() => context.taken('declined'));
        } else {
          notes.push(`[Aux] The tab the user attached (${context.targetId}) could not be attached: ${(failure as Error)?.message ?? String(failure)}`);
          if (failure instanceof TabNotAttachedError && failure.cause instanceof Refusal) await ask(() => context.taken('declined'));
        }
      } else {
        if (page?.owned && page !== tab)
          notes.push(`[Aux] The user's tab ${tab.url()} (targetId ${tab.targetId}) is attached; page is still your tab ${page.url()}. getTabByTargetId(${JSON.stringify(tab.targetId)}) gives theirs.`);
        else setPage(tab);
        await ask(() => context.taken());
      }
    }
    if (!context?.restore) await restoreChatPage(cut);
  };
  const sync = () => {
    const page = currentPage();
    if (page !== sandbox.getGlobal('page')) setPage(page);
    globals.page = page;
    globals.tabs = world?.tabs() ?? [];
    sandbox.setGlobal('tabs', globals.tabs);
  };
  return {
    globals,
    /** Runs host work with the running step's clock stopped (a confirmation card or handoff). */
    hold: <T>(work: () => Promise<T>) => sandbox.hold(work),
    async readSource(url: string, query: string, permit: (url: string) => void, signal?: AbortSignal, maxChars?: number) {
      if (closing || !world) throw new Error('The chat’s browser is unavailable.');
      const guard = coordinator();
      if (!guard) throw new Error('The browser cannot bind this source to the requested site.');
      return (await import('../browse/source-page.ts')).readSourcePage({world, keepResearchTab: tabs?.keepResearchTab, coordinator: guard, admit: () => admit?.(), permit, checkSite: limits.checkOpen}, url, query, signal, maxChars);
    },
    /** One step: the code, then Aux's report of what it changed. */
    /** `timeoutMs` is the step's own limit; `roomBytes` the turn's result budget, which the reports after the step fit. */
    /** `completion`: the step's last expression is its value, and the result has its parts apart (a CLI step, 5b). */
    run(code: string, {signal, onStepEnd, timeoutMs: stepLimit, roomBytes = RESULT_BUDGET_BYTES, completion = false, promoteOnTimeout: stepPromote}: {signal?: AbortSignal; onStepEnd?: () => void; timeoutMs?: number; roomBytes?: number; completion?: boolean; promoteOnTimeout?: boolean} = {}): Promise<ReplResult> {
      if (closing) return Promise.reject(new Error(CLOSING_MESSAGE));
      const previousStep = running;
      let releaseStep!: () => void;
      const currentStepDone = new Promise<void>(resolve => { releaseStep = resolve; });
      running = previousStep.then(() => currentStepDone);

      return (async (): Promise<ReplResult> => {
        await previousStep;
        let promoted = false;
        let localStepEnded: AbortController | undefined;
        let localStepSignal: AbortSignal | undefined;
        let bgCancel: AbortController | undefined;
        let onEffectiveAbort: (() => void) | undefined;
        const cleanupLocal = (reason: string) => {
          if (localStepSignal && onEffectiveAbort) {
            localStepSignal.removeEventListener('abort', onEffectiveAbort);
            onEffectiveAbort = undefined;
          }
          if (bgCancel) activePromotedAborts.delete(bgCancel);
          localStepEnded?.abort(new Error(reason));
          if (stepEnded === localStepEnded) stepEnded = undefined;
          if (stepSignal === localStepSignal) stepSignal = undefined;
          onStepEnd?.();
          releaseStep();
        };
        try {
          if (closing) throw new Error(CLOSING_MESSAGE);
          await parking;
          if (closing) throw new Error(CLOSING_MESSAGE);
          await renewIfStopped();
          if (warmLru) await warmLru.touch(lruHandle);
          stepCounter++;
          room = roomBytes;
          const errorMark = toolBridge?.errorMark() ?? 0;
          const shouldPromote = stepPromote ?? promoteOnTimeout ?? !!onBackgroundTimeout;
          // What the step changed is told against the tabs it started with: popups that came between steps are this step's news.
          const observe = () => {
            sync();
            const seen = reports.observe(globals);
            for (const targetId of popups) seen.tabs.delete(targetId);
            return seen;
          };
          let before = observe();
          let closedBefore = new Map(closedSinceLastStep);
          bgCancel = new AbortController();
          localStepEnded = new AbortController();
          localStepSignal = signal ? AbortSignal.any([signal, bgCancel.signal]) : bgCancel.signal;
          stepEnded = localStepEnded;
          stepSignal = localStepSignal;
          onEffectiveAbort = () => localStepEnded?.abort(new Error('The step was stopped.'));
          if (localStepSignal.aborted) onEffectiveAbort();
          else localStepSignal.addEventListener('abort', onEffectiveAbort, {once: true});

          const finishStepOutcome = async (step: StepResult): Promise<ReplResult> => {
            await world?.stepEnded();
            if (prepareImage && step.images.length) {
              // One at a time, and none once the step is stopped: each may run the image encoder (TOOL-105).
              const prepared: DisplayedImage[] = [];
              for (const image of step.images) {
                if (localStepSignal?.aborted) break;
                const made = await prepareImage(image).catch(() => undefined);
                if (made) prepared.push(made);
              }
              if (prepared.length < step.images.length) notes.push(IMAGE_LEFT_OUT);
              step.images = prepared;
            }
            if (step.error === "ReferenceError: 'fetch' is not defined") {
              notes.push('[Aux] The REPL has no direct network access. Open the page and use readPage(page), or use webfetch.');
            }
            // Surface silent nested tool errors (even when caught/swallowed inside the script).
            if (toolBridge) {
              const nestedErrors = toolBridge.errorsSince(errorMark);
              if (nestedErrors.length && step.error === undefined) {
                const summary = nestedErrors.slice(0, 4).map(err => `${err.tool}: ${err.message.split('\n')[0]}`).join('; ');
                notes.push(`[Aux] ${nestedErrors.length} nested tool error(s) occurred during this step: ${summary}`);
              }
              const stale = toolBridge.checkStaleModules();
              if (stale.length) {
                notes.push(`[Aux] Stale module warning: ${stale.map(item => item.file).join(', ')} changed on disk since last read.`);
              }
            }
            // Cell binding auto-unload (>5 cells idle or >512 KiB) + dirty-tracked zstd SQLite persistence.
            if (!sandbox.interrupted()) {
              const userGlobals = sandbox.snapshotUserGlobals();
              const decision = bindingTracker.reconcile(stepCounter, userGlobals);
              if (decision.evicted.length) {
                for (const name of decision.evicted) {
                  sandbox.deleteGlobal(name);
                  userGlobals.delete(name);
                }
                notes.push(`[Aux] Unloaded ${decision.evicted.length} stale/oversized REPL binding(s): ${decision.evicted.join(', ')}.`);
              }
              persistToStateStore(sandbox, userGlobals);
            }
            await world?.adopted();
            sync();
            // Reconcile externally closed tabs cleanly so targeting a closed tab never surfaces a raw internal error card.
            if (step.error !== undefined && !informs(step)) {
              const closedPageError = /^(?:Error:\s*)?(?:The tab is closed\.|The tab closed while the command was running\.)$/.test(step.error);
              const missingAfterExternalClose = closedBefore.size > 0 && !before.page && !globals.page
                && ((step.errorName === 'TypeError' && /of null|is null|null is not an object/i.test(step.error))
                  || step.error.includes(NO_PAGE)
                  || /No page is attached/i.test(step.error));
              if (closedPageError || missingAfterExternalClose) {
                const goneId = [...closedSinceLastStep.keys()].at(-1) ?? [...closedBefore.keys()].at(-1) ?? [...closedExternally.keys()].at(-1);
                step.errorName = TAB_CLOSED;
                step.error = `${TAB_CLOSED}: ${await tabClosedNotice(goneId)}`;
              }
            }
            // Consume external close records that were either reported above or already covered by before.tabs in reports.after.
            for (const targetId of closedBefore.keys()) closedSinceLastStep.delete(targetId);
            for (const [targetId, tabPage] of before.tabs) {
              if (tabPage.targetClosed) closedSinceLastStep.delete(targetId);
            }
            for (const targetId of released) before.tabs.delete(targetId);
            released.clear();
            // The reports fit what the result has left: a page that changed a lot is printed whole only where there is room.
            const said = notes.splice(0), remainingRoom = roomBytes - Buffer.byteLength(textOf(step, said));
            const report = await reports.after(globals, before, localStepSignal, {failed: step.error !== undefined && !informs(step), room: remainingRoom});
            for (const page of globals.tabs) popups.delete(page.targetId);
            const lines = [...said, ...report], result = replResult(step, lines);
            return completion ? {...result, parts: replParts(step, lines)} : result;
          };

          // The page it starts in is the step's own start: the person's tab it was given is no tab the step attached.
          const start = async (cut: AbortSignal) => {
            await establish(cut);
            if (!cut.aborted) {
              before = observe();
              closedBefore = new Map(closedSinceLastStep);
            }
          };
          const step = await sandbox.run(code, {
            start,
            completion,
            promoteOnTimeout: shouldPromote,
            signal: localStepSignal,
            ...stepLimit === undefined ? {} : {timeoutMs: stepLimit},
          });
          if (step.backgrounded && step.continuation) {
            promoted = true;
            activePromotedAborts.add(bgCancel);
            if (closing) bgCancel.abort(new Error(CLOSING_MESSAGE));
            const jobId = `repl-bg-${randomBytes(4).toString('hex')}`;
            const bgStartedAt = Date.now();
            const done = step.continuation
              .then(async finalStep => {
                const finalResult = await finishStepOutcome(finalStep);
                job.status = finalResult.isError ? 'failed' : 'completed';
                job.endedAt = Date.now();
                job.result = finalResult;
                onBackgroundComplete?.(job);
                return finalResult;
              })
              .finally(() => {
                cleanupLocal('Background REPL job finished.');
              });
            const job: ReplBackgroundJob = {id: jobId, status: 'running', startedAt: bgStartedAt, done};
            backgroundJobs.set(jobId, job);
            onBackgroundTimeout?.(job);
            const note = `[Aux] Step exceeded ${stepLimit ?? timeoutMs ?? 120_000}ms and was promoted to background job ${jobId} without killing the sandbox. It continues running in the background.`;
            const contentText = [step.output, note].filter(Boolean).join('\n');
            return {
              content: [{type: 'text' as const, text: contentText}, ...step.images.map(image => ({type: 'image' as const, ...image}))],
              details: {elapsedMs: step.elapsedMs, ...(step.output ? {output: step.output} : {}), notes: note, backgrounded: true, jobId},
            };
          }
          localStepEnded.abort(new Error('The step ended before the page answered.'));
          if (stepEnded === localStepEnded) stepEnded = undefined;
          return await finishStepOutcome(step);
        } finally {
          if (!promoted) cleanupLocal('The step ended before the page answered.');
        }
      })();
    },
    getBackgroundJob(id: string): ReplBackgroundJob | undefined {
      return backgroundJobs.get(id);
    },
    listBackgroundJobs(): ReplBackgroundJob[] {
      return [...backgroundJobs.values()];
    },
    toolCatalog: (maxChars?: number) => toolBridge?.catalog(maxChars) ?? '',
    releasePage: async (targetId: string) => {
      if (!world) return false;
      const page = world.getTabByTargetId(targetId);
      if (page) await recorder.stop(page).catch(() => undefined);
      const done = await world.releasePage(targetId);
      if (done) {
        await limits.forget(targetId);
        forgetPage(targetId);
      }
      return done;
    },
    async closeTab(targetId: string) {
      const page = world?.getTabByTargetId(targetId);
      if (!world || !page) return false;
      await world.closeTab(page);
      await limits.forget(targetId);
      forgetPage(targetId);
      return true;
    },
    /** Direct Browser-as-IDE console access (enables CDP Runtime+Log capture when `start` is true or on read). */
    async getConsole(options: ConsoleQueryOptions & {targetId?: string; start?: boolean; clear?: boolean} = {}): Promise<ConsoleSummary & {cleared?: boolean}> {
      const page = resolveTargetPage(options.targetId);
      if (!page) return {available: false, targetId: null, url: null, entries: [], errorCount: 0, warningCount: 0};
      if (options.clear) {
        const res = cdpConsole.clear(page);
        return {...cdpConsole.summary(page, options), cleared: res.cleared};
      }
      if (options.start !== false) await cdpConsole.start(page).catch(() => undefined);
      return cdpConsole.summary(page, options);
    },
    /** Non-throwing network snapshot for direct tools and IDE context panels. */
    async getNetwork(options: {targetId?: string; failedOnly?: boolean; filter?: string; limit?: number; includeWebSockets?: boolean; includeSse?: boolean; ensureStart?: boolean} = {}): Promise<{
      available: boolean;
      targetId: string | null;
      url: string | null;
      capturing: boolean;
      entries: NetworkEntry[];
      websockets?: WebSocketEntry[];
      sse?: SseEventEntry[];
      failedCount: number;
    }> {
      const page = resolveTargetPage(options.targetId);
      if (!page) return {available: false, targetId: null, url: null, capturing: false, entries: [], failedCount: 0};
      if (options.ensureStart && !isNetworkActive(network, page.targetId)) {
        network.start(page);
      }
      const snap = network.peek(page);
      const needle = options.filter?.trim().toLowerCase();
      let entries = snap.entries.filter(entry => {
        if (options.failedOnly && !entry.failed && entry.status < 400) return false;
        if (needle && !entry.url.toLowerCase().includes(needle) && !entry.method.toLowerCase().includes(needle) && !entry.type.toLowerCase().includes(needle)) return false;
        return true;
      });
      const failedCount = snap.entries.filter(entry => !!entry.failed || entry.status >= 400).length;
      if (options.limit && options.limit > 0 && entries.length > options.limit) {
        entries = entries.slice(-options.limit);
      }
      return {
        available: true,
        targetId: page.targetId,
        url: page.url(),
        capturing: snap.capturing,
        entries,
        ...(options.includeWebSockets ? {websockets: snap.websockets} : {}),
        ...(options.includeSse ? {sse: snap.sse} : {}),
        failedCount,
      };
    },
    /** Direct Browser-as-IDE network actions (start/stop/responseBody/websockets/sse/mock/unmock/mocks/throttle/emulate). */
    async networkAction(options: {
      action: 'start' | 'stop' | 'response_body' | 'websockets' | 'sse' | 'mock' | 'unmock' | 'mocks' | 'throttle' | 'emulate';
      targetId?: string;
      requestId?: string;
      harPath?: string;
      mock?: NetworkMockRule;
      mockId?: string;
      throttle?: NetworkThrottleOptions;
      emulate?: BrowserEmulationOptions;
    }): Promise<unknown> {
      const page = resolveTargetPage(options.targetId);
      if (!page) throw new Error(NO_PAGE);
      switch (options.action) {
        case 'start': return network.start(page);
        case 'stop': return network.stop(page, options.harPath);
        case 'response_body': {
          if (!options.requestId) throw new Error('response_body requires request_id.');
          return network.responseBody(page, options.requestId);
        }
        case 'websockets': return {websockets: network.websockets(page)};
        case 'sse': return {sse: network.sse(page)};
        case 'mock': {
          if (!options.mock) throw new Error('mock action requires a `mock` rule object.');
          return network.mock(options.mock, page);
        }
        case 'unmock': return network.unmock(options.mockId, page);
        case 'mocks': return {mocks: network.mocks(page) as ActiveMockRule[]};
        case 'throttle': return network.throttle(options.throttle ?? {}, page);
        case 'emulate': return network.emulate(options.emulate ?? {}, page);
      }
    },
    /** Capture a named/file screenshot baseline or diff the current page against a baseline. */
    async diffScreenshot(options: {
      action?: 'baseline' | 'compare';
      targetId?: string;
      name?: string;
      baseline?: string;
      path?: string;
      threshold?: number;
      fullPage?: boolean;
    }): Promise<{
      action: 'baseline' | 'compare';
      name?: string;
      path?: string;
      matches?: boolean;
      changedPixels?: number;
      changedRatio?: number;
      width?: number;
      height?: number;
      imageBase64?: string;
      bytes?: number;
    }> {
      const page = resolveTargetPage(options.targetId);
      if (!page) throw new Error(NO_PAGE);
      const action = options.action ?? 'compare';
      if (action === 'baseline') {
        const shot = await page.screenshot(options.fullPage ? {fullPage: true} : {});
        const key = options.name?.trim() || 'default';
        screenshotBaselines.set(key, shot);
        if (screenshotBaselines.size > 32) {
          const oldest = screenshotBaselines.keys().next().value;
          if (oldest !== undefined) screenshotBaselines.delete(oldest);
        }
        let savedPath = options.path;
        if (options.path) {
          if (!files?.save) throw new Error('Saving baseline to a path is unavailable here; use a named baseline instead.');
          const written = await files.save(options.path, shot);
          if (typeof written === 'string' && written) savedPath = written;
        }
        return {action: 'baseline', name: key, bytes: shot.length, ...(savedPath ? {path: savedPath} : {})};
      }
      const baselineKey = options.name?.trim();
      const named = baselineKey ? screenshotBaselines.get(baselineKey) : (!options.baseline ? screenshotBaselines.get('default') : undefined);
      const baselineInput = options.baseline ?? named;
      if (!baselineInput) {
        throw new Error('No baseline provided. Pass `baseline` (file path or base64 PNG), or capture one first with action="baseline".');
      }
      const diff = await screenshotDiffFn({
        page,
        baseline: baselineInput,
        ...(options.path ? {path: options.path} : {}),
        ...(options.threshold !== undefined ? {threshold: options.threshold} : {}),
        ...(options.fullPage !== undefined ? {fullPage: options.fullPage} : {}),
      });
      return {
        action: 'compare',
        matches: diff.matches,
        changedPixels: diff.changedPixels,
        changedRatio: diff.changedRatio,
        width: diff.width,
        height: diff.height,
        ...(diff.path ? {path: diff.path} : {}),
        imageBase64: Buffer.from(diff.image.data).toString('base64'),
      };
    },
    /** Live Dev-Server Preview error snapshot for this REPL session. */
    getPreviewErrors(options: {targetId?: string; since?: number; limit?: number} = {}): {
      available: boolean;
      targetId: string | null;
      url: string | null;
      consoleErrors: CdpConsoleEntry[];
      failedRequests: NetworkEntry[];
      totalCount: number;
      latestSeq: number;
    } {
      const page = resolveTargetPage(options.targetId);
      if (!page) {
        return {available: false, targetId: null, url: null, consoleErrors: [], failedRequests: [], totalCount: 0, latestSeq: previewErrorSeq};
      }
      const limit = options.limit ?? 100;
      const consoleErrors = cdpConsole.entries(page, {errorsOnly: true, since: options.since, limit});
      const rawFailed = previewFailedRequests.get(page.targetId) ?? [];
      const filteredFailed = (options.since !== undefined ? rawFailed.filter(item => item.seq > options.since!) : rawFailed)
        .slice(-limit)
        .map(({seq: _seq, ...rest}) => rest);
      return {
        available: true,
        targetId: page.targetId,
        url: page.url(),
        consoleErrors,
        failedRequests: filteredFailed,
        totalCount: consoleErrors.length + filteredFailed.length,
        latestSeq: previewErrorSeq,
      };
    },
    clearPreviewErrors(targetId?: string) {
      const page = resolveTargetPage(targetId);
      if (page) {
        cdpConsole.clear(page);
        previewFailedRequests.delete(page.targetId);
      } else {
        previewFailedRequests.clear();
      }
      return {cleared: true};
    },
    /** The page the agent works in now, read without touching the sandbox: a live view's capture runs beside a step. */
    currentPage(): Page | null {
      const page = world ? (sandbox.getGlobal('page') as Page | null) ?? null : null;
      return page && !page.closed ? page : null;
    },
    endTurn() {
      const work = (async () => {
        if (!world || closing) return;
        for (const page of world.tabs()) onCursor?.({targetId: page.targetId, kind: 'hide'});
        await world.dismissDialogs();
        if (closing || stepSignal || stepEnded) return;
        await world.parkIdle(page => !isNetworkActive(host.network as object, page.targetId)
          && !isProfilerActive(host.profiler as object, page)
          && !isRecorderActive(recorder, page.targetId)
          && !limits.hasHold(page.targetId));
      })();
      parking = work.catch(() => undefined);
      return work;
    },
    /** Clears remembered snapshot outlines (on rewind or compaction) so the next snapshot prints the full view. */
    forgetSeen(targetId?: string) {
      snapshots.forgetSeen(targetId);
    },
    /** What the session holds, for `cli.replState`: its page and tabs. */
    state() {
      sync();
      return {page: globals.page ? {targetId: globals.page.targetId, url: globals.page.url()} : null, tabs: globals.tabs.map(page => ({targetId: page.targetId, url: page.url(), owned: page.owned}))};
    },
    /** Closes: nothing new is admitted, the step in flight is waited for, then the sandbox and the browser task go. */
    async dispose(mode: ReplDisposeMode = 'keep-tabs') {
      closing = true;
      if (stateSessionId) {
        const hooks = replForgetHooks.get(stateSessionId);
        hooks?.delete(forgetSnapshotsHook);
        if (hooks && !hooks.size) replForgetHooks.delete(stateSessionId);
      }
      warmLru?.remove(lruId);
      for (const ctrl of [...activePromotedAborts]) ctrl.abort(new Error(CLOSING_MESSAGE));
      for (const page of world?.tabs() ?? []) onCursor?.({targetId: page.targetId, kind: 'hide'});
      await Promise.all([running, parking]);
      if (!lruEvicted) persistToStateStore(sandbox);
      const errors: unknown[] = [];
      let videoFailed = false;
      const record = (error: unknown) => { if (!errors.includes(error)) errors.push(error); };
      const run = async (work: () => unknown) => {
        try { await work(); } catch (error) { record(error); }
      };
      await run(() => sandbox.drain(CALLBACK_SETTLE_MS));
      if (mode === 'close-owned-tabs') {
        await recorder.close().catch(() => undefined);
        const closed = await Promise.allSettled((world?.tabs() ?? []).filter(page => page.owned).map(async page => {
          await page.discardVideo();
          await world!.closeTab(page);
        }));
        // A task that is over closes its tabs another way (world.ts closeTab); a tab that still would not close keeps the session
        // and its scope for a retry that can.
        const failures = closed.filter((result): result is PromiseRejectedResult => result.status === 'rejected').map(result => result.reason);
        if (failures.length) throw new TabsNotClosed(failures);
      }
      try {
        await run(() => recorder.close());
        await run(() => limits.release());
        if (world) {
          const videos = await Promise.allSettled(world.tabs().map(page => page.discardVideo()));
          for (const result of videos) if (result.status === 'rejected') {
            videoFailed = true;
            record(result.reason);
          }
        }
      } finally {
        await run(() => sandbox.dispose());
        if (!videoFailed) await run(() => world?.close());
        for (const page of world?.tabs() ?? []) page.stopFollowing();
        // Idempotent, and it ends the task's own listeners even when its connection is already gone.
        if (tab) await run(() => tab.close());
        cdpConsole.dispose();
        for (const off of [...unsubscribes]) off();
      }
      if (errors.length === 1) throw errors[0];
      if (errors.length > 1) throw new AggregateError(errors, 'The browser REPL could not finish cleanup.');
    },
  };
}
export type ReplSession = Awaited<ReturnType<typeof createReplSession>>;
