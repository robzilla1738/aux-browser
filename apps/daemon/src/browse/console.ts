// Browser console capture: real CDP capture (`Runtime.consoleAPICalled`, `Runtime.exceptionThrown`,
// `unhandledrejection`, `Log.entryAdded`, stack traces, pre-attach ring buffer, and child iframe/worker
// sessions) via `createCdpConsole`, plus backwards-compatible `pageConsole` for standalone `ConsolePage` stubs.

export type ConsoleLevel = 'log' | 'info' | 'warn' | 'error' | 'debug' | 'exception';
export type ConsoleSource = 'console' | 'exception' | 'log' | 'unhandledrejection';

export interface ConsoleEntry {
  id?: number;
  type: string;
  source?: ConsoleSource;
  text: string;
  time: number;
  url?: string;
  line?: number;
  column?: number;
  stack?: string;
  frame?: string;
}

export interface CdpConsoleEntry extends ConsoleEntry {
  id: number;
  type: ConsoleLevel;
  source: ConsoleSource;
}

export interface CdpEvent {
  method: string;
  params: unknown;
  sessionId?: string;
}

export interface ConsolePage {
  targetId?: string;
  sessionId?: string;
  closed?: boolean;
  parked?: boolean;
  url?(): string;
  ensureAttached?(): Promise<void>;
  hasSession?(sessionId: string): boolean;
  send(method: string, params?: Record<string, unknown>): Promise<unknown>;
  /** Optional browser-level AuxActor sender (used for debugger-free `AuxActor.watchConsole` / `getConsoleMessages`). */
  sendActor?(method: string, params?: Record<string, unknown>): Promise<unknown>;
  sendInSession?(sessionId: string, method: string, params?: Record<string, unknown>): Promise<unknown>;
  evaluate?(fn: string, arg?: unknown): Promise<unknown>;
  subscribe?(listener: (event: CdpEvent) => void): () => void;
}

export interface ConsoleQueryOptions {
  levels?: readonly string[] | undefined;
  since?: number | undefined;
  limit?: number | undefined;
  errorsOnly?: boolean | undefined;
}

export interface ConsoleSummary {
  available: boolean;
  targetId: string | null;
  url: string | null;
  entries: CdpConsoleEntry[];
  errorCount: number;
  warningCount: number;
}

const LIMIT = 1000;
const CDP_LIMIT = 5_000;
const PRE_ATTACH_LIMIT = 500;
const MAX_PRE_ATTACH_SESSIONS = 32;

/** Legacy document capture script retained only as a fallback when a caller passes a bare `{send, evaluate}` stub without CDP `subscribe`. */
export const CONSOLE_CAPTURE = `(() => {
  const key = Symbol.for('aux.console');
  if (globalThis[key]) return;
  const entries = [];
  Object.defineProperty(globalThis, key, {value: entries, enumerable: false});
  const show = value => {
    if (typeof value === 'string') return value;
    if (value instanceof Error) return value.stack || String(value);
    try { return JSON.stringify(value) ?? String(value); } catch { return String(value); }
  };
  for (const type of ['log', 'info', 'warn', 'error', 'debug']) {
    const original = console[type];
    console[type] = function (...args) {
      entries.push({type, text: args.map(show).join(' '), time: Date.now()});
      if (entries.length > ${LIMIT}) entries.splice(0, entries.length - ${LIMIT});
      return original.apply(this, args);
    };
  }
})()`;

const consoleActive = new WeakMap<object, () => boolean>();
/** Host-only check for whether console capture was installed on this page (keeps guest API unchanged). */
export const isConsoleActive = (captured: object): boolean => consoleActive.get(captured)?.() ?? false;

interface RemoteObject {
  type?: string;
  subtype?: string;
  value?: unknown;
  unserializableValue?: string;
  description?: string;
  preview?: {
    type?: string;
    subtype?: string;
    overflow?: boolean;
    properties?: Array<{name?: string; value?: string; type?: string}>;
  };
}

interface CallFrame {
  functionName?: string;
  url?: string;
  lineNumber?: number;
  columnNumber?: number;
}

interface StackTrace {
  callFrames?: CallFrame[];
  parent?: StackTrace;
}

function formatRemoteObject(obj: RemoteObject | undefined): string {
  if (!obj) return 'undefined';
  if (obj.unserializableValue !== undefined) return obj.unserializableValue;
  if ('value' in obj && obj.value !== undefined) {
    if (typeof obj.value === 'string') return obj.value;
    try { return JSON.stringify(obj.value); } catch { return String(obj.value); }
  }
  if (obj.type === 'undefined') return 'undefined';
  if (obj.subtype === 'null') return 'null';
  if (obj.subtype === 'error' && obj.description) return obj.description;
  if (obj.preview?.properties?.length) {
    const isArray = obj.subtype === 'array' || obj.preview.subtype === 'array';
    const items = obj.preview.properties.map(prop => isArray ? `${prop.value ?? prop.type ?? ''}` : `${prop.name}: ${prop.value ?? prop.type ?? ''}`);
    if (obj.preview.overflow) items.push('…');
    return isArray ? `[${items.join(', ')}]` : `{${items.join(', ')}}`;
  }
  return obj.description ?? (obj.type ? `[${obj.type}]` : '');
}

function formatStackTrace(stack: StackTrace | undefined): {url?: string; line?: number; column?: number; stack?: string} {
  const lines: string[] = [];
  let firstUrl: string | undefined;
  let firstLine: number | undefined;
  let firstColumn: number | undefined;
  let current: StackTrace | undefined = stack;
  let depth = 0;
  while (current && depth < 5) {
    for (const frame of current.callFrames ?? []) {
      const fn = frame.functionName || '(anonymous)';
      const url = frame.url || '<anonymous>';
      const line = typeof frame.lineNumber === 'number' ? frame.lineNumber + 1 : undefined;
      const column = typeof frame.columnNumber === 'number' ? frame.columnNumber + 1 : undefined;
      if (firstUrl === undefined && frame.url) {
        firstUrl = frame.url;
        firstLine = line;
        firstColumn = column;
      }
      const loc = line !== undefined ? `${url}:${line}${column !== undefined ? `:${column}` : ''}` : url;
      lines.push(`    at ${fn} (${loc})`);
      if (lines.length >= 20) break;
    }
    if (lines.length >= 20) break;
    current = current.parent;
    depth++;
  }
  return {
    ...(firstUrl ? {url: firstUrl} : {}),
    ...(firstLine !== undefined ? {line: firstLine} : {}),
    ...(firstColumn !== undefined ? {column: firstColumn} : {}),
    ...(lines.length ? {stack: lines.join('\n')} : {}),
  };
}

function normalizeConsoleLevel(raw: string | undefined): ConsoleLevel {
  const lower = String(raw ?? '').toLowerCase();
  if (lower === 'warning' || lower === 'warn') return 'warn';
  if (lower === 'error' || lower === 'assert') return 'error';
  if (lower === 'info') return 'info';
  if (lower === 'debug' || lower === 'trace' || lower === 'verbose' || lower === 'dir' || lower === 'table') return 'debug';
  if (lower === 'exception') return 'exception';
  return 'log';
}

function normalizeTimestamp(raw: unknown): number {
  const num = Number(raw);
  if (!Number.isFinite(num) || num <= 0) return Date.now();
  // CDP timestamps can be seconds (e.g. 1.7e9) or milliseconds (e.g. 1.7e12).
  return num < 1e11 ? Math.round(num * 1000) : Math.round(num);
}

/** Converts a CDP `Runtime.consoleAPICalled`, `Runtime.exceptionThrown`, or `Log.entryAdded` event into a structured console entry. */
export function parseCdpConsoleEvent(
  event: CdpEvent,
  nextId: () => number,
  frame?: string,
): CdpConsoleEntry | null {
  const params = (event.params ?? {}) as Record<string, unknown>;

  if (event.method === 'Runtime.consoleAPICalled') {
    const args = Array.isArray(params.args) ? (params.args as RemoteObject[]) : [];
    const text = args.map(formatRemoteObject).join(' ') || String(params.type ?? 'log');
    const trace = formatStackTrace(params.stackTrace as StackTrace | undefined);
    return {
      id: nextId(),
      type: normalizeConsoleLevel(String(params.type ?? 'log')),
      source: 'console',
      text,
      time: normalizeTimestamp(params.timestamp),
      ...trace,
      ...(frame ? {frame} : {}),
    };
  }

  if (event.method === 'Runtime.exceptionThrown') {
    const details = (params.exceptionDetails ?? {}) as {
      text?: string;
      url?: string;
      lineNumber?: number;
      columnNumber?: number;
      exception?: RemoteObject;
      stackTrace?: StackTrace;
    };
    const rawText = String(details.text ?? '');
    const exceptionText = details.exception ? formatRemoteObject(details.exception) : '';
    const isRejection = /in promise|unhandled.*rejection/i.test(rawText) || /unhandled.*rejection/i.test(exceptionText);
    const combined = exceptionText && (!rawText || rawText === 'Uncaught' || rawText === 'Uncaught (in promise)')
      ? (rawText ? `${rawText} ${exceptionText}` : exceptionText)
      : exceptionText && !rawText.includes(exceptionText)
        ? `${rawText}: ${exceptionText}`
        : rawText || exceptionText || 'Uncaught exception';
    const trace = formatStackTrace(details.stackTrace);
    const url = details.url || trace.url;
    const line = typeof details.lineNumber === 'number' ? details.lineNumber + 1 : trace.line;
    const column = typeof details.columnNumber === 'number' ? details.columnNumber + 1 : trace.column;
    return {
      id: nextId(),
      type: 'exception',
      source: isRejection ? 'unhandledrejection' : 'exception',
      text: combined,
      time: normalizeTimestamp(params.timestamp),
      ...(url ? {url} : {}),
      ...(line !== undefined ? {line} : {}),
      ...(column !== undefined ? {column} : {}),
      ...(trace.stack ? {stack: trace.stack} : {}),
      ...(frame ? {frame} : {}),
    };
  }

  if (event.method === 'Log.entryAdded') {
    const entry = (params.entry ?? {}) as {
      source?: string;
      level?: string;
      text?: string;
      timestamp?: number;
      url?: string;
      lineNumber?: number;
      stackTrace?: StackTrace;
    };
    const trace = formatStackTrace(entry.stackTrace);
    const prefix = entry.source && entry.source !== 'console-api' ? `[${entry.source}] ` : '';
    const url = entry.url || trace.url;
    const line = typeof entry.lineNumber === 'number' ? entry.lineNumber + 1 : trace.line;
    return {
      id: nextId(),
      type: normalizeConsoleLevel(entry.level),
      source: 'log',
      text: `${prefix}${entry.text ?? ''}`.trim(),
      time: normalizeTimestamp(entry.timestamp),
      ...(url ? {url} : {}),
      ...(line !== undefined ? {line} : {}),
      ...(trace.column !== undefined ? {column: trace.column} : {}),
      ...(trace.stack ? {stack: trace.stack} : {}),
      ...(frame ? {frame} : {}),
    };
  }

  if (event.method === 'AuxActor.consoleMessage') {
    const msg = (params.message ?? params) as {
      level?: string;
      text?: string;
      time?: number;
      url?: string;
      line?: number;
      column?: number;
      stack?: string;
      frame?: string;
    };
    const text = String(msg.text ?? '');
    if (!text) return null;
    const level = normalizeConsoleLevel(msg.level);
    return {
      id: nextId(),
      type: level,
      source: level === 'exception' ? 'exception' : 'console',
      text,
      time: normalizeTimestamp(msg.time),
      ...(msg.url ? {url: String(msg.url)} : {}),
      ...(typeof msg.line === 'number' ? {line: msg.line} : {}),
      ...(typeof msg.column === 'number' ? {column: msg.column} : {}),
      ...(msg.stack ? {stack: String(msg.stack)} : {}),
      ...(msg.frame || frame ? {frame: String(msg.frame ?? frame)} : {}),
    };
  }

  return null;
}

const isErrorEntry = (entry: CdpConsoleEntry): boolean => entry.type === 'error' || entry.type === 'exception';

/** Real CDP console collector for a browser/REPL session: captures `Runtime.consoleAPICalled`,
 * `Runtime.exceptionThrown` (including unhandled rejections), `Log.entryAdded`, child iframes/workers,
 * and buffers pre-attach events before a page is explicitly started. */
export function createCdpConsole({
  currentPage,
  subscribe,
  sendActor,
  onError,
}: {
  currentPage(): ConsolePage | null;
  subscribe(listener: (event: CdpEvent) => void): () => void;
  sendActor?: ((method: string, params?: Record<string, unknown>) => Promise<unknown>) | undefined;
  onError?: ((targetId: string, entry: CdpConsoleEntry) => void) | undefined;
}) {
  type Capture = {
    page: ConsolePage;
    targetId: string;
    sessionId: string;
    entries: CdpConsoleEntry[];
    enabledSession?: string | undefined;
    enabling?: Promise<void> | undefined;
    browserConsole?: boolean | undefined;
    seenBrowserIds?: Set<number> | undefined;
  };

  let seq = 0;
  let browserConsoleUnsupported = false;
  const nextId = () => ++seq;
  const captures = new Map<string, Capture>();
  // Pre-attach ring buffer keyed by sessionId (or targetId for AuxActor.consoleMessage) so events arriving before observePage/start are never lost.
  const preAttach = new Map<string, CdpConsoleEntry[]>();

  const pushBounded = (list: CdpConsoleEntry[], entry: CdpConsoleEntry, cap: number) => {
    list.push(entry);
    if (list.length > cap) list.splice(0, list.length - cap);
  };

  const targetIdOf = (page: ConsolePage): string => page.targetId || page.sessionId || 'default';

  const findCaptureBySession = (sessionId: string | undefined): Capture | undefined => {
    if (!sessionId) return undefined;
    for (const capture of captures.values()) {
      if ((capture.sessionId && capture.sessionId === sessionId) || capture.page.sessionId === sessionId) return capture;
      if (capture.page.hasSession?.(sessionId) === true) return capture;
    }
    return undefined;
  };

  const absorbPreAttach = (capture: Capture) => {
    const sid = capture.sessionId || capture.page.sessionId;
    const matchedSessions: string[] = [];
    for (const bufferedSid of preAttach.keys()) {
      if ((sid && bufferedSid === sid) || capture.page.hasSession?.(bufferedSid) === true) {
        matchedSessions.push(bufferedSid);
      }
    }
    if (!matchedSessions.length) return;
    const merged: CdpConsoleEntry[] = [];
    for (const bufferedSid of matchedSessions) {
      const items = preAttach.get(bufferedSid) ?? [];
      preAttach.delete(bufferedSid);
      for (const item of items) {
        merged.push(bufferedSid !== sid ? {...item, frame: item.frame ?? bufferedSid} : item);
      }
    }
    merged.sort((a, b) => a.id - b.id);
    for (const item of merged) {
      pushBounded(capture.entries, item, CDP_LIMIT);
    }
  };

  const ensureCapture = (page: ConsolePage): Capture => {
    const targetId = targetIdOf(page);
    let capture = captures.get(targetId);
    if (!capture) {
      capture = {page, targetId, sessionId: page.sessionId ?? '', entries: []};
      captures.set(targetId, capture);
    } else {
      capture.page = page;
      if (page.sessionId && capture.sessionId !== page.sessionId) {
        capture.sessionId = page.sessionId;
      }
    }
    absorbPreAttach(capture);
    return capture;
  };

  const unsubscribe = subscribe(event => {
    if (event.method === 'AuxActor.consoleMessage') {
      const params = (event.params ?? {}) as {targetId?: string; message?: {id?: number}};
      const targetId = typeof params.targetId === 'string' ? params.targetId : undefined;
      const capture = targetId ? captures.get(targetId) : undefined;
      if (capture) {
        const rawId = typeof params.message?.id === 'number' ? params.message.id : undefined;
        if (rawId !== undefined) {
          capture.seenBrowserIds ??= new Set();
          if (capture.seenBrowserIds.has(rawId)) return;
          capture.seenBrowserIds.add(rawId);
          if (capture.seenBrowserIds.size > CDP_LIMIT) capture.seenBrowserIds.delete(capture.seenBrowserIds.values().next().value!);
        }
        const parsed = parseCdpConsoleEvent(event, nextId);
        if (!parsed) return;
        pushBounded(capture.entries, parsed, CDP_LIMIT);
        if (isErrorEntry(parsed)) onError?.(capture.targetId, parsed);
      }
      return;
    }
    if (
      event.method !== 'Runtime.consoleAPICalled'
      && event.method !== 'Runtime.exceptionThrown'
      && event.method !== 'Log.entryAdded'
    ) {
      return;
    }
    const capture = findCaptureBySession(event.sessionId);
    if (capture) {
      if (!capture.sessionId && event.sessionId && capture.page.sessionId === event.sessionId) {
        capture.sessionId = event.sessionId;
      }
      const frame = event.sessionId && capture.sessionId && event.sessionId !== capture.sessionId ? event.sessionId : undefined;
      const parsed = parseCdpConsoleEvent(event, nextId, frame);
      if (!parsed) return;
      pushBounded(capture.entries, parsed, CDP_LIMIT);
      if (isErrorEntry(parsed)) onError?.(capture.targetId, parsed);
      return;
    }
    // Buffer pre-attach events until the page is registered.
    const parsed = parseCdpConsoleEvent(event, nextId);
    if (!parsed) return;
    const sid = event.sessionId || '__unscoped__';
    let bucket = preAttach.get(sid);
    if (!bucket) {
      if (preAttach.size >= MAX_PRE_ATTACH_SESSIONS) {
        const oldest = preAttach.keys().next().value;
        if (oldest !== undefined) preAttach.delete(oldest);
      }
      preAttach.set(sid, bucket = []);
    }
    pushBounded(bucket, parsed, PRE_ATTACH_LIMIT);
  });

  const resolvePage = (page?: ConsolePage | null): ConsolePage | null => page ?? currentPage();

  const start = async (page?: ConsolePage | null) => {
    const target = resolvePage(page);
    if (!target) throw new Error('No page is attached. Use attachBrowserTab(targetId) or openTab(url).');
    const capture = ensureCapture(target);
    if (target.parked && target.ensureAttached) {
      await target.ensureAttached().catch(() => undefined);
      if (target.sessionId) capture.sessionId = target.sessionId;
      absorbPreAttach(capture);
    }
    const sessionKey = target.sessionId ?? '';
    if (capture.browserConsole && capture.enabling) {
      await capture.enabling;
      return {capturing: true, targetId: capture.targetId};
    }
    if (capture.enabledSession === sessionKey && capture.enabling) {
      await capture.enabling;
      return {capturing: true, targetId: capture.targetId};
    }
    if (capture.enabledSession !== sessionKey || !capture.enabling) {
      const work = (async () => {
        // Prefer browser-side `AuxActor.watchConsole` (WebContentsObserver::OnDidAddMessageToConsole) when
        // available so console capture never wakes V8's inspector (`Runtime.enable`).
        const actorSend = sendActor ?? (typeof target.sendActor === 'function' ? target.sendActor.bind(target) : undefined);
        if (!browserConsoleUnsupported && actorSend && target.targetId) {
          try {
            const watched = await actorSend('AuxActor.watchConsole', {targetId: target.targetId, enabled: true}) as {enabled?: boolean} | undefined;
            if (watched?.enabled === true) {
              capture.browserConsole = true;
              const initial = await actorSend('AuxActor.getConsoleMessages', {targetId: target.targetId})
                .catch(() => undefined) as {messages?: Array<{id?: number; level?: string; text?: string; time?: number; url?: string; line?: number; column?: number; stack?: string; frame?: string}>} | undefined;
              if (Array.isArray(initial?.messages)) {
                capture.seenBrowserIds ??= new Set();
                for (const msg of initial.messages) {
                  if (typeof msg.id === 'number') {
                    if (capture.seenBrowserIds.has(msg.id)) continue;
                    capture.seenBrowserIds.add(msg.id);
                  }
                  const parsed = parseCdpConsoleEvent({method: 'AuxActor.consoleMessage', params: {targetId: target.targetId, message: msg}}, nextId);
                  if (parsed) pushBounded(capture.entries, parsed, CDP_LIMIT);
                }
              }
              return;
            }
            browserConsoleUnsupported = true;
          } catch (error) {
            const msg = error instanceof Error ? error.message : String(error ?? '');
            const code = (error as {code?: unknown} | null)?.code;
            if (
              code === -32601
              || code === 'AUX_BROWSER_ACTION_UNAVAILABLE'
              || /wasn't found|Method not found|unknown command|unavailable|Unsupported|session is required/i.test(msg)
            ) {
              browserConsoleUnsupported = true;
            }
          }
        }
        await target.send('Runtime.enable', {});
        await target.send('Log.enable', {}).catch(() => undefined);
      })().catch(error => {
        if (capture.enabling === work) {
          capture.enabling = undefined;
          capture.enabledSession = undefined;
          capture.browserConsole = undefined;
        }
        throw error;
      });
      capture.enabledSession = sessionKey;
      capture.enabling = work;
    }
    await capture.enabling;
    return {capturing: true, targetId: capture.targetId};
  };

  const filterEntries = (list: readonly CdpConsoleEntry[], opts: ConsoleQueryOptions = {}): CdpConsoleEntry[] => {
    const levelSet = opts.levels?.length ? new Set(opts.levels.map(l => normalizeConsoleLevel(l))) : null;
    let filtered = list.filter(entry => {
      if (opts.since !== undefined && entry.id <= opts.since) return false;
      if (opts.errorsOnly && !isErrorEntry(entry)) return false;
      if (levelSet && !levelSet.has(entry.type)) return false;
      return true;
    });
    if (opts.limit !== undefined && opts.limit > 0 && filtered.length > opts.limit) {
      filtered = filtered.slice(-opts.limit);
    }
    return filtered;
  };

  const api = {
    observePage(page: ConsolePage | null | undefined) {
      if (!page) return;
      ensureCapture(page);
    },
    start,
    entries(page?: ConsolePage | null, opts: ConsoleQueryOptions = {}): CdpConsoleEntry[] {
      const target = resolvePage(page);
      if (!target) return [];
      const capture = ensureCapture(target);
      return filterEntries(capture.entries, opts);
    },
    summary(page?: ConsolePage | null, opts: ConsoleQueryOptions = {}): ConsoleSummary {
      const target = resolvePage(page);
      if (!target) {
        return {available: false, targetId: null, url: null, entries: [], errorCount: 0, warningCount: 0};
      }
      const capture = ensureCapture(target);
      const all = capture.entries;
      const errorCount = all.filter(isErrorEntry).length;
      const warningCount = all.filter(entry => entry.type === 'warn').length;
      return {
        available: true,
        targetId: capture.targetId,
        url: typeof target.url === 'function' ? target.url() : null,
        entries: filterEntries(all, opts),
        errorCount,
        warningCount,
      };
    },
    clear(page?: ConsolePage | null) {
      const target = resolvePage(page);
      if (!target) return {cleared: false};
      const capture = captures.get(targetIdOf(target));
      if (!capture) return {cleared: false};
      capture.entries.length = 0;
      const actorSend = sendActor ?? (typeof target.sendActor === 'function' ? target.sendActor.bind(target) : undefined);
      if (capture.browserConsole && actorSend && target.targetId) {
        void actorSend('AuxActor.getConsoleMessages', {targetId: target.targetId, clear: true}).catch(() => undefined);
      }
      return {cleared: true};
    },
    forget(targetId: string) {
      captures.delete(targetId);
    },
    isActive(targetId: string) {
      return captures.get(targetId)?.enabling !== undefined;
    },
    dispose() {
      unsubscribe();
      captures.clear();
      preAttach.clear();
    },
  };
  return api;
}

/** Per-page console API (`page.console`). Uses real CDP capture whenever `page.subscribe` is available;
 * falls back to lightweight document capture only for bare `{send, evaluate}` unit-test stubs. */
export function pageConsole(page: ConsolePage) {
  if (typeof page.subscribe === 'function') {
    const collector = createCdpConsole({currentPage: () => page, subscribe: page.subscribe});
    collector.observePage(page);
    let started = false;
    const api = {
      async start() {
        await collector.start(page);
        started = true;
        return {capturing: true};
      },
      async logs(options?: ConsoleQueryOptions): Promise<CdpConsoleEntry[]> {
        await api.start();
        return collector.entries(page, options);
      },
      async clear() {
        if (!started) return {cleared: false};
        return collector.clear(page);
      },
      dispose() {
        collector.dispose();
      },
    };
    consoleActive.set(api, () => started);
    return api;
  }

  let installed: Promise<void> | undefined;
  const start = async () => {
    installed ??= (async () => {
      await page.send('Page.addScriptToEvaluateOnNewDocument', {source: CONSOLE_CAPTURE});
      await page.evaluate?.(`() => ${CONSOLE_CAPTURE}`);
    })().catch(error => {
      // A failed install can be tried again.
      installed = undefined;
      throw error;
    });
    await installed;
    return {capturing: true};
  };
  const api = {
    start,
    async logs(): Promise<ConsoleEntry[]> {
      await start();
      return (await page.evaluate?.(`() => [...(globalThis[Symbol.for('aux.console')] ?? [])]`) ?? []) as ConsoleEntry[];
    },
    async clear() {
      if (!installed) return {cleared: false};
      await installed;
      await page.evaluate?.(`() => { globalThis[Symbol.for('aux.console')]?.splice(0); }`);
      return {cleared: true};
    },
  };
  consoleActive.set(api, () => installed !== undefined);
  return api;
}
