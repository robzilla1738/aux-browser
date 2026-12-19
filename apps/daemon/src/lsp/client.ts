// Lightweight JSON-RPC 2.0 stdio client for Language Server Protocol (LSP 3.17).
// Handles byte-accurate Content-Length framing, server-to-client requests (workspace/configuration,
// client/registerCapability, workDoneProgress), per-URI document versioning, and bounded publishDiagnostics waits.
// The server runs through the launcher it is given (the daemon's: inside Aux a direct start is refused), its stdin
// and stdout the pipes the protocol is spoken over, for as long as the client keeps it.
import {pathToFileURL} from 'node:url';
import type {Launched, Launcher} from '../direct-launcher.ts';

export interface LspPosition {
  line: number;
  character: number;
}

export interface LspRange {
  start: LspPosition;
  end: LspPosition;
}

export interface LspDiagnostic {
  range: LspRange;
  severity?: number;
  code?: string | number;
  source?: string;
  message: string;
}

export interface LspRawSymbol {
  name: string;
  kind: number;
  containerName?: string;
  location?: {uri: string; range: LspRange};
  range?: LspRange;
  selectionRange?: LspRange;
  children?: LspRawSymbol[];
}

export interface LspHoverResponse {
  contents: unknown;
  range?: LspRange;
}

export interface LspClientOptions {
  /** Starts the server (launch.ts `programLauncher`). */
  launcher: Launcher;
  /** The server's absolute path. */
  command: string;
  args: readonly string[];
  cwd: string;
  /** The server's whole environment (launch.ts `programEnv`: the login PATH). */
  env: Record<string, string>;
  rootUri?: string;
  initializationOptions?: Record<string, unknown>;
  initializeTimeoutMs?: number;
  /** Maximum concurrently open URIs before oldest documents are closed with `textDocument/didClose` (default 128). */
  maxOpenDocuments?: number;
  /** The process the server outlives no one past: this daemon's, or null for a server on another machine (an SSH host's,
   * which would otherwise look for this pid there and stop). */
  processId?: number | null;
}

interface PendingRequest {
  resolve(value: unknown): void;
  reject(error: Error): void;
  timer: NodeJS.Timeout;
}

interface DiagnosticWaiter {
  afterRevision: number;
  resolve(items: LspDiagnostic[]): void;
  timer: NodeJS.Timeout;
}

const DEFAULT_INIT_TIMEOUT_MS = 10_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 5_000;
export const DEFAULT_MAX_OPEN_DOCUMENTS = 128;

export class LspClient {
  readonly #proc: Launched;
  readonly #rootUri: string;
  readonly #pending = new Map<number, PendingRequest>();
  readonly #openedVersions = new Map<string, number>();
  readonly #diagnostics = new Map<string, {revision: number; items: LspDiagnostic[]}>();
  /** URIs the server has published diagnostics for since their text was last synced. */
  readonly #published = new Set<string>();
  /** The text last synced for each open URI: syncing the same text again tells the server nothing. */
  readonly #texts = new Map<string, string>();
  readonly #waiters = new Map<string, Set<DiagnosticWaiter>>();
  readonly #initOptions: Record<string, unknown> | undefined;
  readonly #initTimeoutMs: number;
  readonly #maxOpenDocuments: number;
  readonly #processId: number | null;
  #buffer: Buffer = Buffer.alloc(0);
  #nextId = 1;
  #diagRevision = 0;
  #initialized = false;
  #closed = false;
  /** The server has ended (`#exited`), or was told to end (`#killed`). */
  #exited = false;
  #killed = false;
  /** The end of what the server printed on stderr, for the error its exit fails what waits with. */
  #stderr = '';
  #initPromise: Promise<void> | undefined;

  constructor(options: LspClientOptions) {
    this.#rootUri = options.rootUri ?? pathToFileURL(options.cwd).href;
    this.#initOptions = options.initializationOptions;
    this.#initTimeoutMs = options.initializeTimeoutMs ?? DEFAULT_INIT_TIMEOUT_MS;
    this.#maxOpenDocuments = Math.max(1, options.maxOpenDocuments ?? DEFAULT_MAX_OPEN_DOCUMENTS);
    this.#processId = options.processId === undefined ? process.pid : options.processId;
    // Throws when the launcher refuses the start; the manager takes that as no server.
    this.#proc = options.launcher(options.command, [...options.args], {cwd: options.cwd, env: options.env, stdin: 'pipe',
      onStdout: chunk => this.#onStdout(chunk), onStderr: chunk => { this.#stderr = (this.#stderr + chunk.toString('utf8')).slice(-2_000); }});
    // A server gone mid-write: the end below fails what waits.
    this.#proc.stdin?.on('error', () => {});
    this.#proc.done.then(({exitCode, signal}) => this.#ended(new Error(`LSP server exited (code=${exitCode ?? 'null'}, signal=${signal ?? 'null'})${this.#stderr.trim() ? `: ${this.#stderr.trim()}` : ''}`)),
      (error: Error) => this.#ended(error));
  }

  #ended(error: Error): void {
    this.#exited = true;
    this.#failAll(error);
  }

  get isAlive(): boolean {
    return !this.#closed && !this.#exited && !this.#killed;
  }

  get openDocumentCount(): number {
    return this.#openedVersions.size;
  }

  async initialize(): Promise<void> {
    if (this.#initialized) return;
    if (this.#initPromise) return this.#initPromise;
    this.#initPromise = (async () => {
      await this.request(
        'initialize',
        {
          processId: this.#processId,
          clientInfo: {name: 'aux-daemon', version: '1.0.0'},
          rootUri: this.#rootUri,
          workspaceFolders: [{uri: this.#rootUri, name: 'workspace'}],
          capabilities: {
            workspace: {
              symbol: {dynamicRegistration: false},
              configuration: true,
              workspaceFolders: true,
              applyEdit: true,
              workspaceEdit: {documentChanges: true},
            },
            textDocument: {
              synchronization: {didSave: true, willSave: false, willSaveWaitUntil: false},
              publishDiagnostics: {relatedInformation: false},
              hover: {contentFormat: ['markdown', 'plaintext']},
              documentSymbol: {hierarchicalDocumentSymbolSupport: true},
              definition: {linkSupport: true},
              implementation: {linkSupport: true},
              typeDefinition: {linkSupport: true},
              references: {},
              rename: {prepareSupport: true},
              codeAction: {
                codeActionLiteralSupport: {
                  codeActionKind: {
                    valueSet: ['', 'quickfix', 'refactor', 'refactor.extract', 'refactor.inline', 'refactor.rewrite', 'source', 'source.organizeImports', 'source.fixAll'],
                  },
                },
                resolveSupport: {properties: ['edit']},
              },
              callHierarchy: {},
            },
          },
          ...(this.#initOptions ? {initializationOptions: this.#initOptions} : {}),
        },
        this.#initTimeoutMs,
      );
      this.notify('initialized', {});
      this.#initialized = true;
    })();
    return this.#initPromise;
  }

  request(method: string, params: unknown, timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS, signal?: AbortSignal): Promise<unknown> {
    if (!this.isAlive) return Promise.reject(new Error(`LSP server is not running (${method})`));
    const id = this.#nextId++;
    return new Promise((resolve, reject) => {
      const cleanup = () => {
        signal?.removeEventListener('abort', onAbort);
      };
      const onAbort = () => {
        const entry = this.#pending.get(id);
        if (!entry) return;
        clearTimeout(entry.timer);
        this.#pending.delete(id);
        this.notify('$/cancelRequest', {id});
        reject(new Error(`LSP request aborted (${method})`));
      };
      const timer = setTimeout(() => {
        const entry = this.#pending.get(id);
        if (!entry) return;
        this.#pending.delete(id);
        cleanup();
        this.notify('$/cancelRequest', {id});
        reject(new Error(`LSP request timed out after ${timeoutMs}ms (${method})`));
      }, timeoutMs);
      timer.unref?.();
      signal?.addEventListener('abort', onAbort, {once: true});
      this.#pending.set(id, {
        resolve: value => { cleanup(); resolve(value); },
        reject: error => { cleanup(); reject(error); },
        timer,
      });
      this.#send({jsonrpc: '2.0', id, method, params});
    });
  }

  notify(method: string, params: unknown): void {
    if (!this.isAlive) return;
    this.#send({jsonrpc: '2.0', method, params});
  }

  /** Synchronizes a file's text via `didOpen` (first time) or `didChange` + `didSave` (subsequent edits). `save: false`
   * is for text that isn't on disk (the Files editor's buffer): no `didSave`, so no server runs its on-save checks. The
   * text the server already has isn't sent again (a save of it still is). Evicts least-recently-used URIs with
   * `textDocument/didClose` once open count exceeds `#maxOpenDocuments`. */
  syncDocument(uri: string, languageId: string, text: string, {save = true}: {save?: boolean} = {}): number {
    const prev = this.#openedVersions.get(uri);
    if (prev !== undefined) {
      // Refresh LRU position.
      this.#openedVersions.delete(uri);
      this.#openedVersions.set(uri, prev);
      if (this.#texts.get(uri) === text) {
        if (save) this.notify('textDocument/didSave', {textDocument: {uri}, text});
        return prev;
      }
    }
    this.#texts.set(uri, text);
    this.#published.delete(uri);
    if (prev === undefined) {
      this.#openedVersions.set(uri, 1);
      this.notify('textDocument/didOpen', {
        textDocument: {uri, languageId, version: 1, text},
      });
      this.#evictOverflow(uri);
      return 1;
    }
    const next = prev + 1;
    this.#openedVersions.set(uri, next);
    this.notify('textDocument/didChange', {
      textDocument: {uri, version: next},
      contentChanges: [{text}],
    });
    if (save) this.notify('textDocument/didSave', {
      textDocument: {uri},
      text,
    });
    return next;
  }

  /** Closes an open document via `textDocument/didClose` and clears cached text/diagnostics for that URI. */
  closeDocument(uri: string): boolean {
    if (!this.#openedVersions.has(uri)) return false;
    this.#openedVersions.delete(uri);
    this.#texts.delete(uri);
    this.#published.delete(uri);
    this.#diagnostics.delete(uri);
    this.notify('textDocument/didClose', {textDocument: {uri}});
    return true;
  }

  #evictOverflow(keepUri: string): void {
    while (this.#openedVersions.size > this.#maxOpenDocuments) {
      const oldest = this.#openedVersions.keys().next().value;
      if (oldest === undefined || oldest === keepUri) break;
      this.closeDocument(oldest);
    }
  }

  /** The diagnostics for the text last synced to `uri`, waiting up to `timeoutMs` for the server to publish them; `fresh`
   * is false when it hadn't by then (the items are the last ones it published). */
  async syncedDiagnostics(uri: string, timeoutMs: number, {signal, settleMs = 0}: {signal?: AbortSignal | undefined; settleMs?: number} = {}): Promise<{items: LspDiagnostic[]; fresh: boolean}> {
    if (!this.#published.has(uri)) await this.waitForDiagnostics(uri, this.diagnosticsRevision(uri), timeoutMs, signal);
    // A server that publishes in parts (syntax, then types) is done once it stays quiet for `settleMs`.
    for (let seen = -1; settleMs > 0 && this.#published.has(uri) && seen !== this.diagnosticsRevision(uri) && !signal?.aborted;) {
      seen = this.diagnosticsRevision(uri);
      await this.waitForDiagnostics(uri, seen, settleMs, signal);
    }
    return {items: this.getDiagnostics(uri), fresh: this.#published.has(uri)};
  }

  /** Current monotonic diagnostics revision for `uri` (capture BEFORE `syncDocument` to await fresh diagnostics). */
  diagnosticsRevision(uri: string): number {
    return this.#diagnostics.get(uri)?.revision ?? 0;
  }

  /** Waits up to `timeoutMs` for a fresh `publishDiagnostics` notification strictly newer than `afterRevision`. */
  waitForDiagnostics(uri: string, afterRevision: number, timeoutMs: number, signal?: AbortSignal): Promise<LspDiagnostic[]> {
    const existing = this.#diagnostics.get(uri);
    if (existing && existing.revision > afterRevision) return Promise.resolve(existing.items);
    if (!this.isAlive || timeoutMs <= 0) return Promise.resolve(existing?.items ?? []);

    return new Promise(resolve => {
      let settled = false;
      const done = (items: LspDiagnostic[]) => {
        if (settled) return;
        settled = true;
        clearTimeout(waiter.timer);
        signal?.removeEventListener('abort', onAbort);
        const set = this.#waiters.get(uri);
        set?.delete(waiter);
        if (set?.size === 0) this.#waiters.delete(uri);
        resolve(items);
      };
      const onAbort = () => done(this.#diagnostics.get(uri)?.items ?? []);
      const waiter: DiagnosticWaiter = {
        afterRevision,
        resolve: done,
        timer: setTimeout(() => done(this.#diagnostics.get(uri)?.items ?? []), timeoutMs),
      };
      waiter.timer.unref?.();
      signal?.addEventListener('abort', onAbort, {once: true});
      let set = this.#waiters.get(uri);
      if (!set) this.#waiters.set(uri, set = new Set());
      set.add(waiter);
    });
  }

  getDiagnostics(uri: string): LspDiagnostic[] {
    return this.#diagnostics.get(uri)?.items ?? [];
  }

  #shuttingDown: Promise<void> | undefined;

  shutdown(): Promise<void> {
    if (this.#shuttingDown) return this.#shuttingDown;
    this.#shuttingDown = (async () => {
      if (this.#closed) return;
      if (this.isAlive && this.#initialized) {
        try {
          await this.request('shutdown', null, 1_500);
          this.notify('exit', null);
        } catch {
          // Proceed to force kill below.
        }
      }
      this.#closed = true;
      this.#failAll(new Error('LSP client shut down'));
      try {
        this.#proc.stdin?.end();
      } catch {
        // Already closed.
      }
      if (!this.#exited) {
        let grace: NodeJS.Timeout | undefined;
        await Promise.race([this.#proc.done.catch(() => {}), new Promise<void>(resolve => { grace = setTimeout(resolve, 200); })]);
        clearTimeout(grace);
      }
      if (!this.#exited) {
        // The server's whole group: whatever it started goes with it.
        this.#killed = true;
        this.#proc.kill('SIGTERM');
        const killTimer = setTimeout(() => {
          if (!this.#exited) this.#proc.kill('SIGKILL');
        }, 1_000);
        killTimer.unref?.();
      }
    })();
    return this.#shuttingDown;
  }

  #send(payload: Record<string, unknown>): void {
    const body = Buffer.from(JSON.stringify(payload), 'utf8');
    const header = Buffer.from(`Content-Length: ${body.length}\r\n\r\n`, 'ascii');
    try {
      this.#proc.stdin?.write(Buffer.concat([header, body]));
    } catch {
      // Pipe already closed; exit handler cleans up pending requests.
    }
  }

  #onStdout(chunk: Buffer): void {
    this.#buffer = this.#buffer.length ? Buffer.concat([this.#buffer, chunk]) : chunk;
    while (true) {
      const sep = this.#buffer.indexOf('\r\n\r\n');
      if (sep === -1) return;
      const headerText = this.#buffer.subarray(0, sep).toString('ascii');
      const match = /Content-Length:\s*(\d+)/i.exec(headerText);
      if (!match) {
        // Skip malformed framing header safely.
        this.#buffer = this.#buffer.subarray(sep + 4);
        continue;
      }
      const length = Number(match[1]);
      const frameEnd = sep + 4 + length;
      if (this.#buffer.length < frameEnd) return;
      const bodyText = this.#buffer.subarray(sep + 4, frameEnd).toString('utf8');
      this.#buffer = this.#buffer.subarray(frameEnd);
      try {
        this.#dispatch(JSON.parse(bodyText) as Record<string, unknown>);
      } catch {
        // Ignore non-JSON frame.
      }
    }
  }

  #dispatch(message: Record<string, unknown>): void {
    // Response to a client request.
    if (typeof message.id === 'number' && !('method' in message)) {
      const pending = this.#pending.get(message.id);
      if (!pending) return;
      this.#pending.delete(message.id);
      clearTimeout(pending.timer);
      if (message.error && typeof message.error === 'object') {
        const errObj = message.error as {message?: unknown; code?: unknown};
        pending.reject(new Error(`LSP error ${String(errObj.code ?? '')}: ${String(errObj.message ?? 'unknown')}`));
      } else {
        pending.resolve(message.result);
      }
      return;
    }

    // Server-to-client request (must answer so servers don't stall).
    if ('id' in message && typeof message.method === 'string') {
      const id = message.id;
      let result: unknown = null;
      if (message.method === 'workspace/configuration') {
        const items = Array.isArray((message.params as {items?: unknown[]})?.items)
          ? (message.params as {items: unknown[]}).items
          : [];
        result = items.map(() => ({}));
      }
      this.#send({jsonrpc: '2.0', id, result});
      return;
    }

    // Server notification.
    if (message.method === 'textDocument/publishDiagnostics' && message.params && typeof message.params === 'object') {
      const {uri, diagnostics} = message.params as {uri?: unknown; diagnostics?: unknown};
      if (typeof uri !== 'string' || !Array.isArray(diagnostics)) return;
      const items = diagnostics as LspDiagnostic[];
      const revision = ++this.#diagRevision;
      this.#diagnostics.set(uri, {revision, items});
      this.#published.add(uri);
      const waiters = this.#waiters.get(uri);
      if (waiters) {
        for (const waiter of [...waiters]) {
          if (revision > waiter.afterRevision) waiter.resolve(items);
        }
      }
    }
  }

  #failAll(error: Error): void {
    this.#closed = true;
    for (const [, pending] of this.#pending) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.#pending.clear();
    for (const [, waiters] of this.#waiters) {
      for (const waiter of [...waiters]) waiter.resolve([]);
    }
    this.#waiters.clear();
  }
}
