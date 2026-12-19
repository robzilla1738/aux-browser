import {isPreviewSize, localPreviewAddress, type PreviewComponent, type PreviewRequest, type PreviewSize} from '../platform/dev-preview.ts';
import type {PreviewConsoleError, PreviewFailedRequest} from '../chat/code/code.ts';
import type {DebuggerTarget, Listenable, Port, Tab} from './chrome.ts';

/** New errors of a watched preview, as `code.ingestPreviewErrors` takes them; `reset` when its list was cleared. */
export type PreviewErrorBatch = {url: string; consoleErrors: PreviewConsoleError[]; failedRequests: PreviewFailedRequest[]; reset?: boolean};

/** How many of each a watched preview keeps, its newest; how many requests under way it follows for their method and address. */
const PREVIEW_ERRORS_KEPT = 200;
const REQUESTS_FOLLOWED = 2_000;

type RemoteObject = {type?: string; value?: unknown; description?: string; unserializableValue?: string};
type StackTrace = {callFrames?: {functionName?: string; url?: string; lineNumber?: number; columnNumber?: number}[]};
type Parsed = {kind: 'console'; error: Omit<PreviewConsoleError, 'id'>} | {kind: 'request'; request: Omit<PreviewFailedRequest, 'method' | 'url'> & {url?: string}};

const textOf = (remote: RemoteObject) => (remote.type === 'string' ? String(remote.value) : remote.description ?? remote.unserializableValue ?? (remote.value === undefined ? remote.type ?? '' : JSON.stringify(remote.value)));
const stackOf = (trace: StackTrace | undefined) => trace?.callFrames?.map(frame => `    at ${frame.functionName || '(anonymous)'} (${frame.url ?? ''}:${(frame.lineNumber ?? 0) + 1}:${(frame.columnNumber ?? 0) + 1})`).join('\n') || undefined;
/** Where an error was raised: a URL with its line and column from one (CDP counts from zero), each only when known. */
function placeOf(url: unknown, line: unknown, column: unknown, trace?: StackTrace) {
  const top = trace?.callFrames?.[0];
  const at = typeof url === 'string' && url ? {url, line, column} : top?.url ? {url: top.url, line: top.lineNumber, column: top.columnNumber} : undefined;
  if (!at) return {};
  return {url: at.url, ...(typeof at.line === 'number' ? {line: at.line + 1, ...(typeof at.column === 'number' ? {column: at.column + 1} : {})} : {})};
}
const optional = <Value,>(key: string, value: Value | undefined) => (value === undefined ? {} : {[key]: value});

/** A CDP event of a preview page that is an error worth the agent's attention: a console error or failed assertion, an
 * uncaught exception, a browser log error (CORS, CSP, blocked loads), a response of 400 or more, or a request that
 * failed and was not cancelled. Anything else is undefined. */
export function parseCdpPreviewError(method: string, params: Record<string, unknown> = {}): Parsed | undefined {
  if (method === 'Runtime.consoleAPICalled') {
    const type = params.type;
    if (type !== 'error' && type !== 'assert') return undefined;
    const args = Array.isArray(params.args) ? (params.args as RemoteObject[]) : [];
    const trace = params.stackTrace as StackTrace | undefined;
    const text = args.map(textOf).join(' ') || (type === 'assert' ? 'Assertion failed' : '');
    return {kind: 'console', error: {type, source: 'console', text, time: Number(params.timestamp) || Date.now(), ...placeOf(undefined, undefined, undefined, trace), ...optional('stack', stackOf(trace))}};
  }
  if (method === 'Runtime.exceptionThrown') {
    const details = (params.exceptionDetails ?? {}) as {text?: string; exception?: RemoteObject; url?: string; lineNumber?: number; columnNumber?: number; stackTrace?: StackTrace};
    const description = details.exception?.description;
    const [first, ...rest] = (description ?? '').split('\n');
    const text = first || (details.exception ? textOf(details.exception) : '') || details.text || 'Uncaught exception';
    const stack = rest.length ? rest.join('\n') : stackOf(details.stackTrace);
    return {kind: 'console', error: {type: 'exception', source: 'javascript', text, time: Number(params.timestamp) || Date.now(), ...placeOf(details.url, details.lineNumber, details.columnNumber, details.stackTrace), ...optional('stack', stack)}};
  }
  if (method === 'Log.entryAdded') {
    const entry = (params.entry ?? {}) as {source?: string; level?: string; text?: string; timestamp?: number; url?: string; lineNumber?: number; stackTrace?: StackTrace};
    if (entry.level !== 'error') return undefined;
    return {kind: 'console', error: {type: 'error', source: entry.source ?? 'other', text: entry.text ?? '', time: Number(entry.timestamp) || Date.now(), ...placeOf(entry.url, entry.lineNumber, undefined, entry.stackTrace), ...optional('stack', stackOf(entry.stackTrace))}};
  }
  if (method === 'Network.responseReceived') {
    const response = (params.response ?? {}) as {url?: string; status?: number};
    if (typeof params.requestId !== 'string' || typeof response.status !== 'number' || response.status < 400) return undefined;
    return {kind: 'request', request: {requestId: params.requestId, status: response.status, ...optional('url', response.url), ...optional('type', typeof params.type === 'string' ? params.type : undefined)}};
  }
  if (method === 'Network.loadingFailed') {
    if (typeof params.requestId !== 'string' || params.canceled === true) return undefined;
    return {kind: 'request', request: {requestId: params.requestId, status: 0, failed: typeof params.errorText === 'string' ? params.errorText : 'failed', ...optional('type', typeof params.type === 'string' ? params.type : undefined)}};
  }
  return undefined;
}

type PreviewHost = {
  tab(tabId: number): Promise<Tab>;
  targets(): Promise<DebuggerTarget[]>;
  attach(tabId: number): Promise<void>;
  detach(tabId: number): Promise<void>;
  send(tabId: number, method: string, params?: object): Promise<unknown>;
  pick(tabId: number, url: string, signal: AbortSignal): Promise<{component: PreviewComponent; image?: string}>;
  updated: Listenable<(tabId: number, change: {url?: string}, tab: Tab) => void>;
  removed: Listenable<(tabId: number) => void>;
  detached: Listenable<(source: {tabId?: number}) => void>;
  /** The debugger's events, which `watch-errors` reads its preview's errors from. */
  onEvent?: Listenable<(source: {tabId?: number}, method: string, params?: Record<string, unknown>) => void>;
  /** Optional browser-side console watcher (e.g. AuxActor.watchConsole) to avoid Runtime.enable when available. */
  watchConsole?: (tabId: number) => Promise<boolean>;
  /** Hands each batch of new errors on (to the daemon's `code.ingestPreviewErrors`). */
  ingestErrors?: (batch: PreviewErrorBatch) => Promise<void> | void;
};

type Command = PreviewRequest | {id: number; kind: 'watch-errors'; console?: boolean} | {id: number; kind: 'get-errors' | 'clear-errors'};

const belongs = (address: unknown, origin: string) => localPreviewAddress(address)?.origin === origin;

export function connectDevPreview(host: PreviewHost, port: Port) {
  const source = port.sender?.tab;
  if (source?.id === undefined) return port.disconnect();
  let target: {id: number; origin: string} | undefined;
  let attached = false;
  let disposed = false;
  let viewport: PreviewSize | null = null;
  let selection: AbortController | undefined;
  let sequence = Promise.resolve();
  // The preview's errors while watched: the newest of each kind, every one counted, and each request under way's method,
  // address and start, for when it fails.
  let isWatching = false;
  const consoleErrors: PreviewConsoleError[] = [];
  const failedRequests: PreviewFailedRequest[] = [];
  const requests = new Map<string, {method: string; url: string; at?: number}>();
  let totalCount = 0;
  let latestSeq = 0;
  const snapshot = () => ({consoleErrors: [...consoleErrors], failedRequests: [...failedRequests], totalCount, latestSeq});

  async function release() {
    if (!attached || !target || isWatching) return;
    attached = false;
    try { await host.detach(target.id); }
    catch (failure) {
      attached = true;
      throw failure;
    }
  }
  function dispose() {
    if (disposed) return;
    disposed = true;
    isWatching = false;
    selection?.abort();
    host.onEvent?.removeListener(heard);
    host.updated.removeListener(updated);
    host.removed.removeListener(removed);
    host.detached.removeListener(detached);
    sequence = sequence.then(release).catch(() => {});
  }
  function stop() {
    dispose();
    port.disconnect();
  }
  function removed(tabId: number) {
    if (tabId === target?.id || tabId === source?.id) stop();
  }
  function updated(tabId: number, change: {url?: string}, tab: Tab) {
    if (target && tabId === target.id && (!belongs(change.url ?? tab.pendingUrl ?? tab.url, target.origin) || tab.windowId !== source?.windowId)) stop();
  }
  function detached({tabId}: {tabId?: number}) {
    if (tabId === target?.id && attached) {
      attached = false;
      stop();
    }
  }

  // Handing errors on is best effort: a daemon that does not take them leaves the preview's own list as it is.
  const hand = (batch: PreviewErrorBatch) => void Promise.resolve().then(() => host.ingestErrors?.(batch)).catch(() => {});
  function keep<Item>(list: Item[], item: Item) {
    list.push(item);
    if (list.length > PREVIEW_ERRORS_KEPT) list.splice(0, list.length - PREVIEW_ERRORS_KEPT);
  }
  function heard({tabId}: {tabId?: number}, method: string, params?: Record<string, unknown>) {
    if (!isWatching || !target || tabId !== target.id || !params) return;
    const requestId = typeof params.requestId === 'string' ? params.requestId : undefined;
    if (method === 'Network.requestWillBeSent' && requestId) {
      const sent = (params.request ?? {}) as {method?: string; url?: string};
      requests.set(requestId, {method: sent.method ?? 'GET', url: sent.url ?? '', ...optional('at', typeof params.timestamp === 'number' ? params.timestamp : undefined)});
      if (requests.size > REQUESTS_FOLLOWED) requests.delete(requests.keys().next().value!);
      return;
    }
    const parsed = parseCdpPreviewError(method, params);
    if (requestId && (method === 'Network.loadingFinished' || method === 'Network.loadingFailed')) requests.delete(requestId);
    if (!parsed) return;
    const batch: PreviewErrorBatch = {url: target.origin, consoleErrors: [], failedRequests: []};
    latestSeq += 1;
    totalCount += 1;
    if (parsed.kind === 'console') {
      const error = {id: String(latestSeq), ...parsed.error};
      keep(consoleErrors, error);
      batch.consoleErrors.push(error);
    } else {
      const sent = requests.get(parsed.request.requestId);
      const ms = sent?.at !== undefined && typeof params.timestamp === 'number' ? Math.round((params.timestamp - sent.at) * 1000) : undefined;
      const request = {...parsed.request, method: sent?.method ?? 'GET', url: parsed.request.url ?? sent?.url ?? '', ...optional('ms', ms)};
      keep(failedRequests, request);
      batch.failedRequests.push(request);
    }
    post({event: 'preview-errors', ...batch, totalCount, latestSeq});
    hand(batch);
  }

  async function attachTo(id: number, origin: string) {
    if (attached) return;
    const info = (await host.targets()).find(each => each.tabId === id);
    if (!info || !belongs(info.url, origin)) throw new Error('closed');
    if (info.attached) throw new Error('in-use');
    if (disposed) throw new Error('closed');
    await host.attach(id);
    attached = true;
  }

  async function errorsCommand(kind: 'watch-errors' | 'get-errors' | 'clear-errors', captureConsole = true) {
    if (!target) throw new Error('closed');
    if (kind === 'get-errors') return snapshot();
    if (kind === 'clear-errors') {
      consoleErrors.length = failedRequests.length = totalCount = 0;
      hand({url: target.origin, consoleErrors: [], failedRequests: [], reset: true});
      return snapshot();
    }
    if (!host.onEvent) throw new Error('invalid');
    if (isWatching) return snapshot();
    const {id, origin} = target;
    const tab = await host.tab(id);
    if (tab.windowId !== source?.windowId || !belongs(tab.pendingUrl || tab.url, origin)) throw new Error('closed');
    await attachTo(id, origin);
    if (disposed) throw new Error('closed');
    host.onEvent.addListener(heard);
    isWatching = true;
    const nativeConsole = captureConsole && host.watchConsole ? await host.watchConsole(id).catch(() => false) : false;
    const domains = captureConsole && !nativeConsole
      ? ['Runtime.enable', 'Log.enable', 'Network.enable']
      : ['Log.enable', 'Network.enable'];
    for (const domain of domains) await host.send(id, domain);
    return snapshot();
  }

  async function command(request: Command, pick?: AbortSignal): Promise<unknown> {
    if (disposed) throw new Error('closed');
    if (request.kind === 'watch-errors') return errorsCommand('watch-errors', request.console !== false);
    if (request.kind === 'get-errors' || request.kind === 'clear-errors') return errorsCommand(request.kind);
    if (pick?.aborted) throw new Error('cancelled');
    if (request.kind === 'bind') {
      const url = localPreviewAddress(request.address);
      if (target || !Number.isSafeInteger(request.tabId) || request.tabId === source?.id || !url) throw new Error('closed');
      const tab = await host.tab(request.tabId);
      if (tab.windowId !== source?.windowId || !!tab.incognito !== !!source?.incognito || !belongs(tab.pendingUrl ?? tab.url, url.origin)) throw new Error('closed');
      target = {id: request.tabId, origin: url.origin};
      return;
    }
    if (request.kind !== 'capture' && request.kind !== 'pick' && request.kind !== 'resize') throw new Error('invalid');
    if (!target) throw new Error('closed');
    const {id, origin} = target;
    const tab = await host.tab(id);
    if (tab.windowId !== source?.windowId || !belongs(tab.pendingUrl || tab.url, origin) || (tab.url && !belongs(tab.url, origin))) throw new Error('closed');
    if (request.kind !== 'resize' && !tab.url) throw new Error('changed');
    if (request.kind === 'resize' && request.size === null) {
      if (attached) {
        await host.send(id, 'Emulation.clearDeviceMetricsOverride');
        await release();
      }
      viewport = null;
      return;
    }
    if (request.kind === 'resize' && !isPreviewSize(request.size)) throw new Error('invalid');
    await attachTo(id, origin);
    if (disposed) throw new Error('closed');
    if (request.kind === 'resize') {
      const {width, height} = request.size!;
      await host.send(id, 'Emulation.setDeviceMetricsOverride', {
        width, height, deviceScaleFactor: 1, mobile: false,
        scale: Math.min(1, (tab.width || width) / width, (tab.height || height) / height),
        screenOrientation: width > height ? {type: 'landscapePrimary', angle: 90} : {type: 'portraitPrimary', angle: 0},
      });
      viewport = {width, height};
      return;
    }
    try {
      let capture: {image?: string; component?: PreviewComponent};
      if (pick) {
        capture = await host.pick(id, tab.url!, pick);
      } else {
        const {data} = await host.send(id, 'Page.captureScreenshot', {format: 'png', captureBeyondViewport: false}) as {data?: string};
        if (!data) throw new Error('failed');
        capture = {image: data};
      }
      const result = await host.send(id, 'Page.getLayoutMetrics') as {cssVisualViewport?: {clientWidth: number; clientHeight: number}};
      const measured = result.cssVisualViewport;
      const size = viewport ?? (measured && {width: Math.round(measured.clientWidth), height: Math.round(measured.clientHeight)});
      const settled = await host.tab(id);
      if (disposed || !size || settled.url !== tab.url || settled.pendingUrl) throw new Error('changed');
      return {...capture, size, url: settled.url!};
    } finally {
      if (!viewport && attached) {
        // Fit-to-pane capture borrows the debugger only for the capture. Its detach is ours.
        await release();
      }
    }
  }

  /** A reply to a request (`id`), or an event (`event`). */
  function post(message: {id: number; result?: unknown; error?: string} | {event: string; [field: string]: unknown}) {
    if (disposed) return;
    try { port.postMessage(message); }
    catch { dispose(); }
  }

  host.updated.addListener(updated);
  host.removed.addListener(removed);
  host.detached.addListener(detached);
  port.onDisconnect.addListener(dispose);
  port.onMessage.addListener(message => {
    if (!message || typeof message !== 'object' || !Number.isSafeInteger((message as Command).id)) return;
    const request = message as Command;
    if (request.kind === 'cancel-pick') {
      selection?.abort();
      return post({id: request.id});
    }
    const pick = request.kind === 'pick' ? new AbortController() : undefined;
    if (pick) {
      if (selection) return post({id: request.id, error: 'in-use'});
      selection = pick;
    }
    sequence = sequence.then(async () => {
      try {
        const result = await command(request, pick?.signal);
        post({id: request.id, result});
      } catch (failure) {
        if (!disposed) {
          const error = failure instanceof Error && ['closed', 'changed', 'in-use', 'invalid', 'cancelled'].includes(failure.message) ? failure.message : 'failed';
          post({id: request.id, error});
        }
      } finally {
        if (selection === pick) selection = undefined;
      }
    });
  });
}
