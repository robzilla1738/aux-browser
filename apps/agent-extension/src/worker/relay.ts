import {shortId, type Trace} from './trace.ts';
import type {Lease} from './lease.ts';
import type {Slot} from './state.ts';

// Only what Aux's daemon sends for a chat's browser task (its browser world, its page reads, the Fetch owner, the signed-in
// fetch's cookies, the REPL's profiler): a method nothing of Aux's own sends is not carried.
export const ALLOWED_METHODS = new Set(
  `DOM.enable DOM.describeNode DOM.getDocument DOM.getFrameOwner DOM.resolveNode
  Emulation.clearDeviceMetricsOverride Emulation.setCPUThrottlingRate Emulation.setDeviceMetricsOverride Emulation.setEmulatedMedia Emulation.setFocusEmulationEnabled Emulation.setUserAgentOverride
  Fetch.enable Fetch.disable Fetch.continueRequest Fetch.failRequest Fetch.fulfillRequest
  HeapProfiler.enable HeapProfiler.takeHeapSnapshot
  IO.read IO.close
  Input.dispatchKeyEvent Input.dispatchMouseEvent Input.insertText
  Log.enable
  Network.enable Network.emulateNetworkConditions Network.getResponseBody
  Page.enable Page.bringToFront Page.captureScreenshot Page.createIsolatedWorld Page.getFrameTree Page.getLayoutMetrics Page.getNavigationHistory Page.handleJavaScriptDialog Page.navigate
  Page.printToPDF Page.reload Page.addScriptToEvaluateOnNewDocument Page.startScreencast Page.stopScreencast Page.screencastFrameAck
  Page.setInterceptFileChooserDialog
  Profiler.enable Profiler.start Profiler.stop
  Runtime.enable Runtime.callFunctionOn Runtime.evaluate Runtime.releaseObject
  Target.setAutoAttach
  Tracing.start Tracing.end`.split(/\s+/),
);
const EVENT_DOMAINS = new Set(['Accessibility', 'DOM', 'Emulation', 'Fetch', 'HeapProfiler', 'Input', 'Inspector', 'Log', 'Network', 'Page', 'Runtime', 'Target', 'Tracing']);
export const MAX_ATTACHMENTS = 128;
export const MAX_CHILDREN = 1024;
export const PROTOCOL_VERSION = '1.3';

export const REFUSALS = {
  bound: 'The task debugger attachment bound was reached.',
  picking: 'The user is picking an element in this tab. Try again once they have.',
  held: 'Another chat is working in this tab.',
  session: 'The original task debugger session is unavailable.',
  pages: 'Browser tasks can access only web pages or about:blank.',
  reference: 'The selected tab document changed; select it again.',
  capability: 'Select the original tab document again.',
  ownCapability: 'A task tab may not name a document capability.',
  closing: 'The browser task is closing.',
  downloadTarget: 'The original download target identity is unavailable.',
  downloadRelease: 'The original download lease cleanup was not confirmed.',
};
export const CAPABILITY_FIELD = '__auxDocumentCapability';
export class ReferenceLost extends Error {
  override name = 'ReferenceLost';
  readonly reason: string;
  readonly ran: boolean;
  constructor(reason: string, ran = false) {
    super(`The tab the user attached changed and the browser can no longer follow it, so ${ran ? 'this call\'s answer from it was withheld (what the call did may have taken effect)' : 'this call did not run on it'}. `
      + 'Aux let that tab go; the rest of the browser work goes on. If it is the tab in front, take it again with attachActiveBrowserTab(); '
      + `otherwise ask the user to attach it again, or open its address yourself with openTab(url). (The browser said: ${reason})`);
    this.reason = reason;
    this.ran = ran;
  }
}
/** The browser's two refusals of a command for a chosen tab whose document changed (devtools_session.cc, the protocol
 * error's whole message): before it was dispatched to the document it was meant for, so nothing ran, or after, when it
 * had gone to that document (or the browser ran it there) and only its answer was withheld. */
const REFUSED_BEFORE = 'Referenced tab document changed; select it again.';
const REFUSED_AFTER = 'Referenced tab document changed while the command ran; select it again.';
/** Commands with no effect on the page: reads, and the debugger session's own settings. Refused because the tab moved,
 * they go again on the document it shows now. Anything else (an input, a script, a navigation) is never sent to a page
 * its sender has not seen: it comes back as `PageMoved`. */
const SAFE_AGAIN = /^(?:DOM\.(?:get|describe|query|resolve|request|push)|DOMSnapshot\.|Accessibility\.|CSS\.get|Network\.getResponseBody$|Page\.(?:createIsolatedWorld|getLayoutMetrics|captureScreenshot|getFrameTree|getNavigationHistory|getResourceTree)|Runtime\.getProperties|\w+\.enable$|Target\.setAutoAttach$)/;
/** How many times a read-only/session-setup command retries across consecutive document hops (e.g. Cloudflare/SSO redirects). */
const MAX_SAFE_RETRIES = 4;
/** chrome.debugger serializes a CDP response error as JSON in the extension error message. */
const protocolFailure = (message: string): {code?: unknown; message?: unknown} | null => {
  try {
    return JSON.parse(message);
  } catch {
    return null;
  }
};
const refusalOf = (failure: unknown) => {
  const said = failure instanceof Error ? failure.message : String(failure);
  const message = protocolFailure(said)?.message ?? said;
  return message === REFUSED_BEFORE ? 'before' : message === REFUSED_AFTER ? 'after' : undefined;
};
/** These CDP replies reject the command before it reaches Chromium's navigation controller. */
const navigationRejected = (failure: unknown) => {
  const protocol = failure instanceof Error ? protocolFailure(failure.message) : null;
  return protocol?.code === -32602 || (protocol?.code === -32000 && protocol.message === 'Cannot navigate to invalid URL');
};
/** A command a chosen tab's move came between, as the daemon reads it by `code` (the bridge carries `code` and `data`
 * beside the words): `AUX_PAGE_MOVED_BEFORE_DISPATCH`, nothing was done; `AUX_PAGE_MOVED_AFTER_DISPATCH`, it reached the
 * document the tab left, so it may have acted there, and its answer is lost. `url` is where the tab is now. */
export class PageMoved extends Error {
  override name = 'PageMoved';
  readonly code: 'AUX_PAGE_MOVED_BEFORE_DISPATCH' | 'AUX_PAGE_MOVED_AFTER_DISPATCH';
  readonly data: {url?: string; method: string};
  constructor(dispatched: boolean, method: string, url: string | undefined) {
    const where = url ? ` to ${url}` : '';
    super(dispatched
      ? `The page moved${where} while ${method} ran (often that call's own doing, such as a click it made), so its result could not be read back; what it did may have taken effect. Read the page as it is now before repeating it.`
      : `The page changed${where} before ${method} ran; nothing was done. Read the page as it is now, then go on.`);
    this.code = dispatched ? 'AUX_PAGE_MOVED_AFTER_DISPATCH' : 'AUX_PAGE_MOVED_BEFORE_DISPATCH';
    this.data = {method, ...url ? {url} : {}};
  }
}

/** A tab the person chose for the task, tied to the document it showed. */
export type Reference = {targetId: string; url: string; documentCapability: string};

type Attachment = {
  taskId: string;
  tabId: number;
  /** The target attached, for the detach event (12d.7). */
  targetId?: string;
  reference?: Reference;
  /** The debugger's own session ids of the child frames kept. */
  children: string[];
  /** The sessions ('' is the root) that turned Fetch on themselves. */
  fetching: string[];
  downloadLease?: string;
  closing?: boolean;
  detached?: boolean;
};
export type RelayState = {
  closingTasks?: Record<string, true>;
  /** By the session id the daemon was given at attach. */
  attachments: Record<string, Attachment>;
  /** Each task's context, echoed with its events. */
  contexts: Record<string, unknown>;
};
export const EMPTY_RELAY: RelayState = {attachments: {}, contexts: {}};

type Source = {tabId?: number; sessionId?: string};

export type RelayDeps = {
  /** The opt-in trace (trace.ts). */
  trace?: Trace;
  state: Slot<RelayState>;
  lease: Lease;
  uuid(): string;
  now(): number;
  tabOfTarget(targetId: string): Promise<number | undefined>;
  hasTab(tabId: number): Promise<boolean>;
  attach(tabId: number): Promise<void>;
  closeTaskAdmission?(taskId: string): Promise<void>;
  detach(tabId: number): Promise<void>;
  send(source: {tabId: number; sessionId?: string}, method: string, params?: object): Promise<unknown>;
  isPicking(tabId: number): boolean;
  /** chrome.auxBrowserPreferences.validateTabReferences for one reference: undefined when it holds, else the error. Absent: this build cannot check, and chosen tabs are refused. */
  validate: ((reference: Reference) => Promise<string | undefined>) | undefined;
  /** The address the tab shows: the URL a rebind names (the browser rebinds to the document the tab committed). */
  tabUrl?(tabId: number): Promise<string | undefined>;
  /** chrome.auxBrowserPreferences.rebindTabReference: the new reference, or undefined when the browser refuses. */
  rebind?(reference: Reference): Promise<Reference | undefined>;
  /** Sends the daemon an event on the bridge. */
  emit(message: object): boolean;
};

const asObject = (value: unknown, what: string): Record<string, unknown> => {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error(`${what} must be an object.`);
  return value as Record<string, unknown>;
};
const asString = (value: unknown, what: string): string => {
  if (typeof value !== 'string' || !value) throw new Error(`${what} is required.`);
  return value;
};

/** Whether a command is the agent acting in the page: a mouse press, a key down, a script call that clicks, or accepting the
 * page's dialog (which may navigate it long after the press that opened it). */
function isAgentAction(method: string, params: Record<string, unknown>): boolean {
  if (method === 'Page.handleJavaScriptDialog') return params.accept === true;
  if (method === 'Input.dispatchMouseEvent') return params.type === 'mousePressed';
  if (method === 'Input.dispatchKeyEvent') return params.type === 'keyDown' || params.type === 'rawKeyDown';
  if (method === 'Runtime.callFunctionOn' || method === 'Runtime.evaluate') return /\.click\(/.test(String(params.functionDeclaration ?? params.expression ?? ''));
  return false;
}

export function createRelay(deps: RelayDeps) {
  const lastActionAt = new Map<number, number>();
  // Remember the last targetId detached from a tab so tabs.onRemoved still knows it even if debugger.onDetach fired first.
  const recentlyDetached = new Map<number, string>();
  const noteDetachedTarget = (tabId: number, targetId: string | undefined) => {
    if (!targetId) return;
    recentlyDetached.delete(tabId);
    recentlyDetached.set(tabId, targetId);
    if (recentlyDetached.size > 200) {
      const oldest = recentlyDetached.keys().next().value;
      if (oldest !== undefined) recentlyDetached.delete(oldest);
    }
  };
  // Events of one tab are checked and passed on in the order they came. High-frequency telemetry (`Network.*`, `Log.*`)
  // uses a separate FIFO queue so bursts never head-of-line block CDP command replies waiting on lifecycle events.
  const queues = new Map<number, Promise<unknown>>();
  const telemetryQueues = new Map<number, Promise<unknown>>();
  /** Validated document capability per root session: skips redundant validateTabReferences IPCs on high-frequency
   * non-navigation events, invalidated immediately on main-frame navigation, detach, release, or refusal. */
  const validatedCapability = new Map<string, string>();
  const isTelemetryEvent = (method: string) => method.startsWith('Network.') || method.startsWith('Log.');
  const isMainFrameNavigation = (method: string, params: unknown) =>
    method === 'Page.navigatedWithinDocument'
    || (method === 'Page.frameNavigated' && !(params as {frame?: {parentId?: string}} | null)?.frame?.parentId);
  const needsEventReferenceCheck = (method: string, params: unknown) =>
    isMainFrameNavigation(method, params)
    || method === 'Fetch.requestPaused'
    || method === 'Target.attachedToTarget'
    || method === 'Target.detachedFromTarget';
  const releases = new Map<string, Promise<void>>(), closing = new Map<string, Promise<void>>(), losing = new Map<string, Promise<void>>();
  /** In-flight reference validation/rebind per root session so concurrent commands never double-rebind and erase each other's capability. */
  const checking = new Map<string, Promise<void>>();
  /** Each task's attaches in flight: a closure waits for them (the browser always answers one), never for a page command,
   * which a page can hold for ever (a script that never settles); detaching fails those instead. */
  const pending = new Map<string, Set<Promise<void>>>();
  function begin(taskId: string) {
    let finish!: () => void;
    const done = new Promise<void>(resolve => { finish = resolve; });
    let work = pending.get(taskId);
    if (!work) pending.set(taskId, work = new Set());
    work.add(done);
    let finished = false;
    return () => {
      if (finished) return;
      finished = true;
      work.delete(done);
      if (!work.size) pending.delete(taskId);
      finish();
    };
  }
  const isClosing = async (taskId: string) => closing.has(taskId) || (await deps.state.read()).closingTasks?.[taskId] === true;
  const physical = <Result>(work: () => Promise<Result>) => deps.lease.physical('browser-debugger-command', work);

  const change = (apply: (state: RelayState) => RelayState) => deps.state.update(apply);
  const without = <Value>(record: Record<string, Value>, key: string) => Object.fromEntries(Object.entries(record).filter(([name]) => name !== key));
  const updateAttachment = (sessionId: string, edit: (attachment: Attachment) => Attachment) =>
    change(state => {
      const attachment = state.attachments[sessionId];
      return attachment ? {...state, attachments: {...state.attachments, [sessionId]: edit(attachment)}} : state;
    });
  const patch = (sessionId: string, fields: Partial<Attachment>) => updateAttachment(sessionId, attachment => ({...attachment, ...fields}));

  async function find(predicate: (attachment: Attachment, sessionId: string) => boolean): Promise<[string, Attachment] | undefined> {
    return Object.entries((await deps.state.read()).attachments).find(([sessionId, attachment]) => predicate(attachment, sessionId));
  }

  async function forget(sessionId: string) {
    validatedCapability.delete(sessionId);
    await change(state => {
      const attachment = state.attachments[sessionId];
      if (!attachment) return state;
      const attachments = without(state.attachments, sessionId);
      const isLastOfTask = !Object.values(attachments).some(other => other.taskId === attachment.taskId);
      return {...state, attachments, contexts: isLastOfTask ? without(state.contexts, attachment.taskId) : state.contexts};
    });
  }

  function release(sessionId: string): Promise<void> {
    const pending = releases.get(sessionId);
    if (pending) return pending;
    const work = (async () => {
      await patch(sessionId, {closing: true});
      const held = (await deps.state.read()).attachments[sessionId];
      if (!held) return;
      const {downloadLease, targetId, tabId} = held;
      if (downloadLease) {
        if (!targetId) throw new Error(REFUSALS.downloadTarget);
        const result = await physical(() => deps.send({tabId}, 'Aux.releaseDownloads', {lease: downloadLease, targetId}));
        if (!result || typeof result !== 'object' || Array.isArray(result)) throw new Error(REFUSALS.downloadRelease);
        const receipt = result as {released?: unknown; status?: unknown; pendingReads?: unknown};
        const fields = Object.keys(receipt);
        if (fields.length !== 3 || fields.some(field => !['released', 'status', 'pendingReads'].includes(field)) || receipt.released !== true
          || (receipt.status !== 'released' && receipt.status !== 'already-absent') || receipt.pendingReads !== 0)
          throw new Error(REFUSALS.downloadRelease);
        await change(state => {
          const current = state.attachments[sessionId];
          if (!current) return state;
          const {downloadLease: _, ...released} = current;
          return {...state, attachments: {...state.attachments, [sessionId]: released}};
        });
      }
      const current = (await deps.state.read()).attachments[sessionId];
      if (!current) return;
      if (!current.detached) await physical(() => deps.detach(current.tabId));
      await forget(sessionId);
    })().finally(() => releases.delete(sessionId));
    releases.set(sessionId, work);
    return work;
  }

  function closeTask(taskId: string): Promise<void> {
    const existing = closing.get(taskId);
    if (existing) return existing;
    const work = (async () => {
      await deps.closeTaskAdmission?.(taskId);
      await change(state => ({...state, closingTasks: {...state.closingTasks, [taskId]: true}}));
      await Promise.all(pending.get(taskId) ?? []);
      const held = Object.entries((await deps.state.read()).attachments).filter(([, attachment]) => attachment.taskId === taskId);
      await Promise.all(held.map(([sessionId]) => release(sessionId)));
      await change(state => {
        const {closingTasks, ...open} = state, remaining = without(closingTasks ?? {}, taskId);
        return Object.keys(remaining).length ? {...open, closingTasks: remaining} : open;
      });
    })().finally(() => closing.delete(taskId));
    closing.set(taskId, work);
    return work;
  }

  /** A chosen tab the browser will no longer follow: its attachment alone is let go (its frames and download lease with it),
   * and the daemon is told its page is gone, as a detach it did not ask for. A release the browser did not confirm keeps the
   * attachment marked closing, so nothing more reaches it, for the task's closure to finish. */
  function lose(taskId: string, rootId: string): Promise<void> {
    const known = losing.get(rootId);
    if (known) return known;
    const work = (async () => {
      const {attachments, contexts} = await deps.state.read();
      const held = attachments[rootId];
      if (!held || held.taskId !== taskId) return;
      const context = contexts[taskId] ?? {};
      await release(rootId).catch(() => deps.lease.noteUnknown('debugger-task-cleanup'));
      deps.emit({method: 'aux.browserActionEvent', taskId, context, event: {method: 'Target.detachedFromTarget', params: {sessionId: rootId, ...(held.targetId ? {targetId: held.targetId} : {})}, sessionId: rootId}});
    })().finally(() => losing.delete(rootId));
    losing.set(rootId, work);
    return work;
  }

  /** Holds a chosen tab to its reference: validated, else followed to wherever the same tab went, if the browser rebinds it.
   * One the browser will do neither for is never used again: `letGo` drops that attachment, and this call is refused. */
  async function checkReference(
    taskId: string,
    rootId: string,
    attachment: Attachment,
    letGo: () => Promise<void>,
    ran = false,
    rejectedCapability?: string,
    allowCachedEvent = false,
  ): Promise<void> {
    if (allowCachedEvent && !rejectedCapability) {
      const currentCap = (await deps.state.read()).attachments[rootId]?.reference?.documentCapability ?? attachment.reference?.documentCapability;
      if (!currentCap) return;
      if (validatedCapability.get(rootId) === currentCap) return;
    }
    const join = (pendingCheck: Promise<void>) => pendingCheck.catch((failure: unknown) => {
      if (failure instanceof ReferenceLost && failure.ran !== ran) throw new ReferenceLost(failure.reason, ran);
      throw failure;
    });
    const inFlight = checking.get(rootId);
    if (inFlight) {
      await join(inFlight);
      if (!rejectedCapability) return;
      const after = (await deps.state.read()).attachments[rootId]?.reference?.documentCapability;
      if (after !== rejectedCapability) return;
      // Another post-refusal caller may have started a fresh check while we read state: join it rather than double-rebinding.
      const nextInFlight = checking.get(rootId);
      if (nextInFlight) {
        await join(nextInFlight);
        return;
      }
    }
    const work = (async () => {
      const reference = (await deps.state.read()).attachments[rootId]?.reference ?? attachment.reference;
      if (!reference) return;
      const error = await deps.validate?.(reference).catch((failure: unknown) => String(failure));
      if (deps.validate && error === undefined) {
        validatedCapability.set(rootId, reference.documentCapability);
        return;
      }
      validatedCapability.delete(rootId);
      // The tab moved on (the agent's click or navigation, or the person's own click, a redirect, a reload): the owner
      // attached the tab, not one document of it, so its reference follows wherever that same tab goes, once it has
      // arrived, if the browser agrees (it rebinds only that same live tab, under this debugger session, to the document it
      // committed: Chromium's own error page for an address it could not load included, and while another navigation is
      // still on its way). The browser's session follows the tab meanwhile, so the move's own events reach the daemon.
      if (deps.validate && deps.rebind && deps.tabUrl) {
        const url = await deps.tabUrl(attachment.tabId).catch(() => undefined);
        const next = url === undefined ? undefined : await deps.rebind({...reference, url}).catch(() => undefined);
        if (next?.targetId === reference.targetId) {
          await patch(rootId, {reference: next});
          validatedCapability.set(rootId, next.documentCapability);
          deps.emit({method: 'aux.browserActionEvent', taskId, context: (await deps.state.read()).contexts[taskId] ?? {}, event: {sessionId: rootId, method: 'Aux.tabReferenceRebound', params: next}});
          return;
        }
      }
      // The browser would not follow it (the tab closed, left the profile, or is no longer this session's): that tab alone goes.
      await letGo();
      throw new ReferenceLost(error || REFUSALS.reference, ran);
    })().finally(() => {
      if (checking.get(rootId) === work) checking.delete(rootId);
    });
    checking.set(rootId, work);
    return work;
  }

  async function attach(taskId: string, context: unknown, params: Record<string, unknown>) {
    const targetId = asString(params.targetId, 'targetId');
    const reference = params.reference === undefined ? undefined : (asObject(params.reference, 'reference') as Reference);
    if (reference && !deps.validate) throw new Error('This build cannot check a selected tab, so a task may not attach to one.');
    if (reference && (typeof reference.documentCapability !== 'string' || !reference.documentCapability || reference.documentCapability.length > 64)) throw new Error(REFUSALS.capability);
    if (reference && reference.targetId !== targetId) throw new Error('The selected document target changed.');
    const tabId = await deps.tabOfTarget(targetId);
    if (tabId === undefined) throw new Error('The tab for this task was not found.');
    if (deps.isPicking(tabId)) throw new Error(REFUSALS.picking);
    // A later attach to the same target may finish its prior debugger's download cleanup first.
    const detached = await find(held => held.detached === true && held.taskId === taskId && held.tabId === tabId && held.targetId === targetId);
    if (detached) await release(detached[0]);
    const sessionId = deps.uuid();
    const attachment: Attachment = {taskId, tabId, targetId, children: [], fetching: [], ...(reference ? {reference} : {})};
    // The tab is this task's before the debugger is, so no other chat can take it in between.
    await change(state => {
      if (closing.has(taskId) || state.closingTasks?.[taskId]) throw new Error(REFUSALS.closing);
      const attachments = Object.values(state.attachments);
      if (attachments.filter(held => held.taskId === taskId).length >= MAX_ATTACHMENTS) throw new Error(REFUSALS.bound);
      if (attachments.some(held => held.tabId === tabId)) throw new Error(REFUSALS.held);
      return {...state, attachments: {...state.attachments, [sessionId]: attachment}, contexts: {...state.contexts, [taskId]: context}};
    });
    try {
      await checkReference(taskId, sessionId, attachment, () => forget(sessionId));
      if (await isClosing(taskId)) throw new Error(REFUSALS.closing);
      await physical(() => deps.attach(tabId));
    } catch (failure) {
      await forget(sessionId);
      throw failure;
    }
    if (await isClosing(taskId)) return {sessionId};
    // A chosen tab's lease is tied to its current document (native-apis.md, the debugger's own additions),
    // which `checkReference` above may have just rebound if the tab navigated while detached/parked.
    const activeReference = (await deps.state.read()).attachments[sessionId]?.reference ?? reference;
    const begun = (await physical(() => deps.send({tabId}, 'Aux.beginDownloads', activeReference ? {[CAPABILITY_FIELD]: activeReference.documentCapability} : {})).catch(() => undefined)) as {lease?: string} | undefined;
    if (begun?.lease) await patch(sessionId, {downloadLease: begun.lease});
    return {sessionId};
  }

  async function dispatch(taskId: string, params: Record<string, unknown>) {
    const sessionId = asString(params.sessionId, 'sessionId');
    const method = asString(params.method, 'method');
    if (!ALLOWED_METHODS.has(method)) throw new Error(`Browser task method is unavailable: ${method}`);
    let sent = params.params === undefined ? {} : asObject(params.params, 'params');
    const found = await find((attachment, id) => attachment.taskId === taskId && (id === sessionId || attachment.children.includes(sessionId)));
    if (!found) throw new Error(REFUSALS.session);
    const [rootId, attachment] = found;
    if (attachment.closing) throw new Error(REFUSALS.session);
    const child = rootId === sessionId ? undefined : sessionId;
    if (method === 'Page.navigate' && !/^https?:\/\//i.test(String(sent.url)) && sent.url !== 'about:blank') throw new Error(REFUSALS.pages);
    if (method === 'Fetch.continueRequest') sent = {requestId: sent.requestId};
    if (method === 'Fetch.failRequest') sent = {requestId: sent.requestId, errorReason: sent.errorReason};
    if (CAPABILITY_FIELD in sent && !attachment.reference) throw new Error(REFUSALS.ownCapability);
    await checkReference(taskId, rootId, attachment, () => lose(taskId, rootId));
    if (await isClosing(taskId)) throw new Error(REFUSALS.closing);
    // Found again just before it goes: an attachment let go meanwhile (its task closing) takes nothing more, and its tab may
    // be another task's by now.
    const current = (await deps.state.read()).attachments[rootId];
    if (!current || current.closing || current.taskId !== taskId || current.tabId !== attachment.tabId) throw new Error(REFUSALS.session);
    if (isAgentAction(method, sent)) lastActionAt.set(attachment.tabId, deps.now());
    const send = async (): Promise<{value: unknown; capability?: string} | {failure: unknown; capability?: string}> => {
      // The browser's debugger checks the capability on every command for a chosen tab, and strips it: the one the
      // reference holds now, which a rebind replaces.
      const capability = (await deps.state.read()).attachments[rootId]?.reference?.documentCapability;
      const outcome = await physical(() => deps.send({tabId: attachment.tabId, ...(child ? {sessionId: child} : {})}, method, capability ? {...sent, [CAPABILITY_FIELD]: capability} : sent)).then(
        value => ({value, capability}),
        (failure: unknown) => ({failure, capability}),
      );
      // The browser gives a tab's events and a command's answer in one order; the events go through a queue, so the
      // answer waits for those already given (a click that navigates: the new document's events, then the failed call).
      await queues.get(attachment.tabId);
      return outcome;
    };
    /** Follows the tab's move as any is (checkReference), then says where it went. */
    const follow = async (rejectedCapability?: string) => {
      validatedCapability.delete(rootId);
      await checkReference(taskId, rootId, attachment, () => lose(taskId, rootId), false, rejectedCapability);
      if (await isClosing(taskId)) throw new Error(REFUSALS.closing);
      return (await deps.state.read()).attachments[rootId]?.reference?.url;
    };
    let outcome = await send();
    let refused = 'failure' in outcome && current.reference ? refusalOf(outcome.failure) : undefined;
    for (let attempt = 0; refused && SAFE_AGAIN.test(method) && attempt < MAX_SAFE_RETRIES; attempt++) {
      await follow(outcome.capability);
      outcome = await send();
      refused = 'failure' in outcome ? refusalOf(outcome.failure) : undefined;
    }
    if (refused) throw new PageMoved(refused === 'after', method, await follow(outcome.capability));
    if ('failure' in outcome) {
      const cause = outcome.failure;
      // Detach and renderer replacement can lose a reply after Chrome began the navigation.
      if (method === 'Page.navigate' && !navigationRejected(cause)) {
        throw Object.assign(new Error(cause instanceof Error ? cause.message : String(cause), {cause}), {code: 'AUX_NAVIGATION_REPLY_LOST'});
      }
      throw cause;
    }
    const result = outcome.value;
    if (current.reference) await checkReference(taskId, rootId, attachment, () => lose(taskId, rootId), true);
    if (method === 'Fetch.enable' || method === 'Fetch.disable') {
      const target = child ?? '';
      await updateAttachment(rootId, latest => {
        const others = latest.fetching.filter(session => session !== target);
        return {...latest, fetching: method === 'Fetch.enable' ? [...others, target] : others};
      });
    }
    return result ?? {};
  }

  async function detach(taskId: string, params: Record<string, unknown>) {
    const sessionId = asString(params.sessionId, 'sessionId');
    const found = await find((attachment, id) => attachment.taskId === taskId && (id === sessionId || attachment.children.includes(sessionId)));
    if (!found) throw new Error(REFUSALS.session);
    const [rootId, attachment] = found;
    if (rootId === sessionId) await release(rootId);
    else {
      await updateAttachment(rootId, latest => ({
        ...latest,
        children: latest.children.filter(child => child !== sessionId),
        fetching: latest.fetching.filter(session => session !== sessionId),
      }));
      await physical(() => deps.send({tabId: attachment.tabId}, 'Target.detachFromTarget', {sessionId}));
    }
    return {};
  }

  async function passEvent(source: Source, method: string, params: unknown) {
    const dropped = (why: string) => deps.trace?.line(`event dropped ${method} tab=${source.tabId} session=${shortId(source.sessionId)} (${why})`);
    if (source.tabId === undefined || !EVENT_DOMAINS.has(method.split('.')[0] ?? '')) return void dropped('domain not passed');
    const found = await find(attachment => attachment.tabId === source.tabId);
    if (!found) return void dropped('no task holds the tab');
    const [rootId, attachment] = found;
    const {tabId, taskId} = attachment;
    const event = (params ?? {}) as {sessionId?: string; targetInfo?: {type?: string}; requestId?: string};
    if (method === 'Target.attachedToTarget' && event.sessionId) {
      // Only a frame of the page is followed; anything else the browser attached is let go at once.
      if (event.targetInfo?.type !== 'iframe') {
        dropped(`a ${event.targetInfo?.type ?? 'child'} target, detached`);
        return void physical(() => deps.send({tabId}, 'Target.detachFromTarget', {sessionId: event.sessionId})).catch(() => {});
      }
      const attachedId = event.sessionId;
      let overLimit = false;
      await updateAttachment(rootId, latest => {
        if (latest.children.includes(attachedId)) return latest;
        if (latest.children.length >= MAX_CHILDREN) {
          overLimit = true;
          return latest;
        }
        return {...latest, children: [...latest.children, attachedId]};
      });
      if (overLimit) {
        void closeTask(taskId).catch(() => deps.lease.noteUnknown('debugger-task-cleanup'));
        return;
      }
    }
    if (method === 'Target.detachedFromTarget' && event.sessionId) {
      const detachedId = event.sessionId;
      await updateAttachment(rootId, latest => ({
        ...latest,
        children: latest.children.filter(child => child !== detachedId),
        fetching: latest.fetching.filter(session => session !== detachedId),
      }));
    }
    const latest = (await deps.state.read()).attachments[rootId];
    if (!latest) return void dropped('no task holds the tab');
    if (source.sessionId && method !== 'Target.attachedToTarget' && !latest.children.includes(source.sessionId)) return void dropped('unknown child session');
    if (method === 'Fetch.requestPaused' && !latest.fetching.includes(source.sessionId ?? '')) {
      // Paused by another session's interception: let the request go, and say nothing.
      dropped('paused without its own interception, continued');
      return void physical(() => deps.send({tabId, ...(source.sessionId ? {sessionId: source.sessionId} : {})}, 'Fetch.continueRequest', {requestId: event.requestId})).catch(() => {});
    }
    // Main-frame navigations invalidate the cached capability immediately so the new document is validated/rebound.
    if (isMainFrameNavigation(method, params)) validatedCapability.delete(rootId);
    const mustCheckEvent = needsEventReferenceCheck(method, params);
    // Scheduled, not awaited: the release must not wait on this tab's own event queue.
    if (attachment.reference) {
      await checkReference(taskId, rootId, attachment, async () => { void lose(taskId, rootId); }, false, undefined, !mustCheckEvent);
    }
    deps.emit({method: 'aux.browserActionEvent', taskId, context: (await deps.state.read()).contexts[taskId] ?? {}, event: {sessionId: source.sessionId ?? rootId, method, params: params ?? {}}});
    deps.trace?.line(`event ${method} session=${shortId(source.sessionId ?? rootId)}${source.sessionId ? ' (child)' : ''}${method === 'Page.frameNavigated' ? ` frame=${shortId((params as {frame?: {id?: string}})?.frame?.id)}${(params as {frame?: {parentId?: string}})?.frame?.parentId ? '' : ' (main)'}` : ''}`);
  }

  const DEBUGGER: Record<string, (taskId: string, context: unknown, params: Record<string, unknown>) => Promise<unknown>> = {
    'Aux.debuggerAttach': attach,
    'Aux.debuggerDispatch': (taskId, _, params) => dispatch(taskId, params),
    'Aux.debuggerDetach': (taskId, _, params) => detach(taskId, params),
    'Aux.debuggerCloseTask': async taskId => (await closeTask(taskId), {closed: true}),
  };

  return {
    /** The debugger commands of one browser task; undefined for a command that is not one. */
    run(taskId: string, context: unknown, method: string, params: Record<string, unknown>, signal: AbortSignal): Promise<unknown> | undefined {
      const command = DEBUGGER[method];
      if (!command) return undefined;
      // The daemon gives up on a step by cancelling it; what the step left half done cannot be trusted, so the task closes.
      const onAbort = () => void closeTask(taskId).catch(() => deps.lease.noteUnknown('debugger-task-cleanup'));
      signal.addEventListener('abort', onAbort, {once: true});
      // A signal aborted before this command got here never fires the listener: the task is closed for it now, and the
      // command below is then refused as any other on a closing task.
      if (signal.aborted) onAbort();
      const finish = method === 'Aux.debuggerAttach' ? begin(taskId) : () => {};
      return (async () => {
        if (method !== 'Aux.debuggerCloseTask' && await isClosing(taskId)) throw new Error(REFUSALS.closing);
        return command(taskId, context, params);
      })().finally(() => { finish(); signal.removeEventListener('abort', onAbort); });
    },
    /** chrome.debugger.onEvent. */
    onEvent(source: Source, method: string, params?: unknown) {
      if (source.tabId === undefined) return;
      const bucket = isTelemetryEvent(method) ? telemetryQueues : queues;
      const next = (bucket.get(source.tabId) ?? Promise.resolve()).then(() => passEvent(source, method, params)).catch(() => {});
      bucket.set(source.tabId, next);
    },
    /** chrome.debugger.onDetach: the debugger is gone; any download lease still needs its own cleanup. */
    async onDetach(source: Source, reason?: string) {
      deps.trace?.line(`debugger detached tab=${source.tabId} (${reason ?? 'no reason'})`);
      const found = await find(attachment => attachment.tabId === source.tabId);
      if (found) {
        const [rootId, attachment] = found;
        noteDetachedTarget(attachment.tabId, attachment.targetId);
        const context = (await deps.state.read()).contexts[attachment.taskId] ?? {};
        if (attachment.downloadLease) await patch(rootId, {closing: true, detached: true});
        else await forget(rootId);
        // Chromium can report target_closed (or another non-user reason) when its debugger leaves a live tab
        // (e.g., inline PDF, renderer swap, dynamic SPA modal, or injected extension iframe).
        const present = reason !== 'canceled_by_user' ? await deps.hasTab(attachment.tabId).catch(() => undefined) : undefined;
        const proof = present === true ? {targetStillPresent: true} : present === false ? {targetClosed: true}
          : reason === 'canceled_by_user' ? {canceledByUser: true} : {};
        deps.emit({method: 'aux.browserActionEvent', taskId: attachment.taskId, context, event: {method: 'Target.detachedFromTarget',
          params: {sessionId: rootId, ...attachment.targetId ? {targetId: attachment.targetId} : {}, ...proof}, sessionId: rootId}});
      }
      if (source.tabId !== undefined) {
        queues.delete(source.tabId);
        telemetryQueues.delete(source.tabId);
      }
    },
    closeTask,
    /** The task attached to a tab, and the reference it was chosen by, if any. */
    async attachedTo(tabId: number) {
      const found = await find(attachment => attachment.tabId === tabId && !attachment.closing && !attachment.detached);
      if (!found) return;
      const [session, {taskId, targetId, reference}] = found;
      return {taskId, targetId, reference, current: async () => {
        const held = (await deps.state.read()).attachments[session];
        return !!held && !held.closing && !held.detached && held.tabId === tabId && held.targetId === targetId && held.taskId === taskId;
      }};
    },
    /** The targetId currently (or just) attached to a tab, for reliable cleanup on chrome.tabs.onRemoved. */
    async targetOfTab(tabId: number): Promise<string | undefined> {
      const found = await find(attachment => attachment.tabId === tabId);
      if (found?.[1].targetId) return found[1].targetId;
      const recent = recentlyDetached.get(tabId);
      if (recent) recentlyDetached.delete(tabId);
      return recent;
    },
    /** The download lease the task holds on a tab, and a way to send that tab's debugger the browser's own commands. */
    async downloadsOf(taskId: string, tabId: number) {
      const found = await find(attachment => attachment.taskId === taskId && attachment.tabId === tabId);
      if (found?.[1].closing) throw new Error(REFUSALS.session);
      return {lease: found?.[1].downloadLease, send: (method: string, params: object) => physical(() => deps.send({tabId}, method, params))};
    },
    /** The bridge is gone: nothing can direct these tasks any more. */
    async closeAll() {
      const tasks = new Set(Object.values((await deps.state.read()).attachments).map(attachment => attachment.taskId));
      await Promise.all([...tasks].map(closeTask));
    },
    /** Whether a chat is working in the tab. */
    async holds(tabId: number) {
      return (await find(attachment => attachment.tabId === tabId)) !== undefined;
    },
    /** When the agent last pressed, typed or clicked in the tab, to tell its actions from the person's. */
    lastAgentActionAt: (tabId: number) => lastActionAt.get(tabId),
  };
}
