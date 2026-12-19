// Supervised Web Worker client for markdown.worker.ts:
// - Pre-allocated supersede sentinel (zero per-frame stack capture on superseded streaming frames)
// - Watchdog auto-restart on hung/crashed workers with bounded retries + clean main-thread fallback
// - 200-entry LRU cache for highlighted code results (zero eager KaTeX dependency on initial chat paint)
import {RenderCache, renderBudget, tokenBytes} from './render-cache.ts';
import type {PatchmarkProjection} from './patchmark-stream.ts';
import type {HighlightLinesResult, HighlightToken, MarkdownWorkerRequest, MarkdownWorkerResponse, WorkerHighlightResponse, WorkerHighlightResyncResponse, WorkerProjectResponse, WorkerProjectDelta} from './markdown.worker.ts';

/** Pre-allocated sentinel so superseding an in-flight streaming request never allocates an Error stack. */
export const SUPERSEDED = Object.freeze(new Error('markdown-worker:superseded'));
export const isSuperseded = (error: unknown): boolean => error === SUPERSEDED;

export const WATCHDOG_TIMEOUT_MS = 8_000;
export const MAX_WORKER_RESTARTS = 5;
/** Terminate the idle Markdown/Shiki Web Worker after 90 s with no pending work, preserving main-thread caches. */
export const IDLE_WORKER_TTL_MS = 90_000;
const HIGHLIGHT_CACHE_MAX = 200;

export type ProjectedReply = {
  projection: PatchmarkProjection;
  htmlByBlockId: Record<string, string>;
};

type PendingRequest = {
  id: number;
  supersedeKey?: string;
  request: MarkdownWorkerRequest;
  resolve(value: unknown): void;
  reject(reason: unknown): void;
  timer: ReturnType<typeof setTimeout>;
};

const highlightCache = new RenderCache<HighlightLinesResult>(HIGHLIGHT_CACHE_MAX, renderBudget(16),
  (key, result) => tokenBytes(key, result.tokens));
type CodeBase = {checkpointId: number; lang: string; settledPrefix: string; settledLines: HighlightToken[][]};
const acknowledgedCode = new RenderCache<CodeBase>(24, renderBudget(12),
  (_, {settledPrefix, settledLines}) => tokenBytes(settledPrefix, settledLines));
const preparing = new Map<string, number>();
const liveCheckpoints = new Set<string>();
const resolvedThemeCache = new Map<string, unknown>();
const resolvedLangCache = new Map<string, unknown>();
const themePromises = new Map<string, Promise<unknown>>();
const langPromises = new Map<string, Promise<unknown>>();
const sentThemes = new Set<string>();
const sentLangs = new Set<string>();
const WORKER_THEMES = ['github-light', 'github-dark'] as const;

let nextId = 1;
let worker: Worker | undefined;
let idleTimer: ReturnType<typeof setTimeout> | undefined;
let restarts = 0;
let workerDisabled = false;
const pending = new Map<number, PendingRequest>();
const latestByKey = new Map<string, number>();

function clearIdleTimer() {
  if (idleTimer !== undefined) {
    clearTimeout(idleTimer);
    idleTimer = undefined;
  }
}

function scheduleIdleTeardown() {
  if (!worker || pending.size > 0 || projections.size > 0 || preparing.size > 0) return;
  clearIdleTimer();
  idleTimer = setTimeout(() => {
    idleTimer = undefined;
    if (!worker || pending.size > 0 || projections.size > 0 || preparing.size > 0) return;
    try { worker.terminate(); } catch {}
    worker = undefined;
    acknowledged.clear();
    acknowledgedCode.clear();
    liveCheckpoints.clear();
    sentThemes.clear();
    sentLangs.clear();
  }, IDLE_WORKER_TTL_MS);
}

async function ensureWorkerAssets(lang: string): Promise<void> {
  const missingThemes = WORKER_THEMES.filter(name => !resolvedThemeCache.has(name));
  const missingLang = !resolvedLangCache.has(lang);
  if (!missingThemes.length && !missingLang) return;
  const diffs = await import('@pierre/diffs');
  const tasks: Promise<unknown>[] = [];
  for (const name of missingThemes) {
    let task = themePromises.get(name);
    if (!task) {
      task = diffs.resolveTheme(name).then(
        theme => {
          resolvedThemeCache.set(name, theme);
          themePromises.delete(name);
          return theme;
        },
        error => {
          themePromises.delete(name);
          throw error;
        },
      );
      themePromises.set(name, task);
    }
    tasks.push(task);
  }
  if (missingLang) {
    let task = langPromises.get(lang);
    if (!task) {
      task = diffs.resolveLanguage(lang as never).then(
        grammar => {
          resolvedLangCache.set(lang, grammar);
          langPromises.delete(lang);
          return grammar;
        },
        error => {
          langPromises.delete(lang);
          throw error;
        },
      );
      langPromises.set(lang, task);
    }
    tasks.push(task);
  }
  if (tasks.length) await Promise.all(tasks);
}

/** Synchronously collects only themes/languages not yet posted to the live worker instance and marks them sent. */
function takePendingAssets(lang: string): {resolvedThemes?: unknown[]; resolvedLanguages?: unknown[]} {
  const resolvedThemes: unknown[] = [];
  for (const name of WORKER_THEMES) {
    if (!sentThemes.has(name) && resolvedThemeCache.has(name)) {
      resolvedThemes.push(resolvedThemeCache.get(name));
      sentThemes.add(name);
    }
  }
  let resolvedLanguages: unknown[] | undefined;
  if (!sentLangs.has(lang) && resolvedLangCache.has(lang)) {
    resolvedLanguages = [resolvedLangCache.get(lang)];
    sentLangs.add(lang);
  }
  return {
    ...(resolvedThemes.length ? {resolvedThemes} : {}),
    ...(resolvedLanguages ? {resolvedLanguages} : {}),
  };
}

function createMarkdownWorker(): Worker {
  return new Worker(new URL('./markdown.worker.ts', import.meta.url), {type: 'module'});
}

function rejectAndRestart(reason: Error) {
  clearIdleTimer();
  acknowledged.clear();
  acknowledgedCode.clear();
  const active = [...pending.values()];
  pending.clear();
  latestByKey.clear();
  for (const item of active) clearTimeout(item.timer);
  if (worker) {
    try { worker.terminate(); } catch {}
    worker = undefined;
  }
  sentThemes.clear();
  sentLangs.clear();
  restarts += 1;
  if (restarts > MAX_WORKER_RESTARTS) {
    workerDisabled = true;
  }
  for (const item of active) {
    if (!workerDisabled && item.request.kind !== 'release') {
      if (item.request.kind === 'highlight' && item.request.base !== undefined) {
        // Fresh worker lacks the prior delta checkpoint: let highlightCodeInWorker resend the authoritative full code.
        item.resolve({id: item.request.id, kind: 'highlightResync'} satisfies WorkerHighlightResyncResponse);
        continue;
      }
      const req =
        item.request.kind === 'highlight'
          ? {
              ...item.request,
              ...takePendingAssets(item.request.language),
            }
          : item.request;
      void dispatchToWorker(req as MarkdownWorkerRequest, item.supersedeKey).then(item.resolve, item.reject);
    } else {
      item.reject(reason);
    }
  }
}

function ensureWorker(): Worker | undefined {
  if (workerDisabled || typeof Worker !== 'function') return undefined;
  if (worker) return worker;
  try {
    const instance = createMarkdownWorker();
    instance.addEventListener('message', (event: MessageEvent<MarkdownWorkerResponse>) => {
      if (instance !== worker) return;
      const msg = event.data;
      const entry = pending.get(msg.id);
      if (!entry) return;
      pending.delete(msg.id);
      clearTimeout(entry.timer);
      if (entry.supersedeKey && latestByKey.get(entry.supersedeKey) === msg.id) {
        latestByKey.delete(entry.supersedeKey);
      }
      if (msg.kind === 'error') entry.reject(new Error(msg.message));
      else if (msg.kind === 'project' || msg.kind === 'delta' || msg.kind === 'resync' || msg.kind === 'highlight' || msg.kind === 'highlightResync') entry.resolve(msg);
      else entry.resolve(msg.html);
      scheduleIdleTeardown();
    });
    instance.addEventListener('error', event => {
      if (instance !== worker) return;
      if (typeof event.preventDefault === 'function') event.preventDefault();
      rejectAndRestart(new Error(event.message || 'Markdown worker crashed'));
    });
    worker = instance;
    return instance;
  } catch {
    workerDisabled = true;
    return undefined;
  }
}

function dispatchToWorker<Result>(request: MarkdownWorkerRequest, supersedeKey?: string): Promise<Result> {
  clearIdleTimer();
  const instance = ensureWorker();
  if (!instance) return Promise.reject(new Error('Markdown worker unavailable'));

  if (supersedeKey) {
    const previousId = latestByKey.get(supersedeKey);
    if (previousId !== undefined) {
      const previous = pending.get(previousId);
      if (previous) {
        pending.delete(previousId);
        clearTimeout(previous.timer);
        previous.reject(SUPERSEDED);
      }
    }
    latestByKey.set(supersedeKey, request.id);
  }

  return new Promise<Result>((resolve, reject) => {
    const timer = setTimeout(() => {
      if (!pending.has(request.id)) return;
      rejectAndRestart(new Error('Markdown worker watchdog timeout'));
    }, WATCHDOG_TIMEOUT_MS);
    pending.set(request.id, {
      id: request.id,
      ...(supersedeKey ? {supersedeKey} : {}),
      request,
      resolve: resolve as (value: unknown) => void,
      reject,
      timer,
    });
    instance.postMessage(request);
  });
}

type ProjectionJob = {
  request: Extract<MarkdownWorkerRequest, {kind: 'project'}>;
  resolve: (result: ProjectedReply | undefined) => void;
  reject: (reason: unknown) => void;
};
type ProjectionQueue = {current: ProjectionJob; next?: ProjectionJob};
const projections = new Map<string, ProjectionQueue>();

// IDs are unique across releases and worker restarts. A new revision may reuse
// only the last acknowledged projection for the same stream.
type Base = {id: number; text: string; reply: ProjectedReply; htmlBytes: number};
const acknowledged = new RenderCache<Base>(32, renderBudget(16),
  (_, {text, reply, htmlBytes}) => 6 * text.length + 224 * reply.projection.blocks.length + htmlBytes);

function mergeDelta(base: Base, delta: Extract<WorkerProjectDelta, {kind: 'delta'}>): ProjectedReply | undefined {
  const {projection, htmlByBlockId: oldHtml} = base.reply;
  const {retain, suffix} = delta;
  if (delta.base !== base.id || !Number.isSafeInteger(retain) || retain < 0 ||
      retain > projection.blocks.length || !Array.isArray(suffix.blocks)) return;
  const blocks = projection.blocks.slice(0, retain);
  if (retain && suffix.blocks.length && suffix.blocks[0]!.start < blocks[retain - 1]!.end) return;
  const htmlByBlockId = {...delta.htmlByBlockId};
  for (const block of blocks) {
    const html = oldHtml[block.id];
    if (html !== undefined) htmlByBlockId[block.id] = html;
  }
  return {projection: {...projection, ...suffix, blocks: blocks.concat(suffix.blocks)}, htmlByBlockId};
}

async function projectRevision(request: ProjectionJob['request'], queue: ProjectionQueue) {
  const {streamId, text, id, isStreaming} = request;
  const base = acknowledged.get(streamId);
  const append = base && text.startsWith(base.text);
  const wire = append ? {...request, base: base.id, text: text.slice(base.text.length)} : request;
  let response = await dispatchToWorker<WorkerProjectResponse | WorkerProjectDelta>(wire);
  if (projections.get(streamId) !== queue) throw SUPERSEDED;
  let reply = response.kind === 'delta' && append && response.streamId === streamId ? mergeDelta(base, response) : undefined;
  if (!reply && response.kind !== 'project') {
    // Restart, eviction or stale revision: retry from authoritative input exactly once.
    response = await dispatchToWorker<WorkerProjectResponse | WorkerProjectDelta>(request);
    if (projections.get(streamId) !== queue) throw SUPERSEDED;
  }
  if (response.kind === 'project') {
    reply = {projection: response.projection, htmlByBlockId: response.htmlByBlockId};
  }
  if (response.kind === 'resync' || !reply) return;
  if (isStreaming && response.streamId === streamId) {
    let htmlBytes = 0;
    for (const block of reply.projection.blocks) htmlBytes += 2 * (reply.htmlByBlockId[block.id]?.length ?? 0);
    acknowledged.set(streamId, {id, text, reply, htmlBytes});
  } else {
    acknowledged.delete(streamId);
  }
  return reply;
}

// A posted message cannot be withdrawn. Replace only unsent revisions, and let the
// active projection paint while the worker starts the newest available text.
async function drainProjections(streamId: string, queue: ProjectionQueue) {
  while (projections.get(streamId) === queue) {
    const job = queue.current;
    try {
      job.resolve(await projectRevision(job.request, queue));
    } catch (error) {
      if (isSuperseded(error)) job.reject(error);
      else job.resolve(undefined);
    }
    if (projections.get(streamId) !== queue) return;
    if (!queue.next) {
      projections.delete(streamId);
      scheduleIdleTeardown();
      return;
    }
    queue.current = queue.next;
    delete queue.next;
  }
}

export async function projectMarkdownInWorker(streamId: string, text: string, isStreaming: boolean): Promise<ProjectedReply | undefined> {
  if (typeof Worker !== 'function' || workerDisabled) return undefined;
  return new Promise((resolve, reject) => {
    const job: ProjectionJob = {request: {id: nextId++, kind: 'project', streamId, text, isStreaming}, resolve, reject};
    const active = projections.get(streamId);
    if (active) {
      active.next?.reject(SUPERSEDED);
      active.next = job;
      return;
    }
    const queue = {current: job};
    projections.set(streamId, queue);
    void drainProjections(streamId, queue);
  });
}

export function releaseMarkdownStream(streamId: string): void {
  acknowledged.delete(streamId);
  const queue = projections.get(streamId);
  projections.delete(streamId);
  if (queue) {
    queue.next?.reject(SUPERSEDED);
    queue.current.reject(SUPERSEDED);
    const active = pending.get(queue.current.request.id);
    if (active) {
      pending.delete(active.id);
      clearTimeout(active.timer);
      active.reject(SUPERSEDED);
    }
  }
  if (worker && !workerDisabled) {
    worker.postMessage({id: nextId++, kind: 'release', streamId} satisfies MarkdownWorkerRequest);
  }
  scheduleIdleTeardown();
}

export function releaseCodeCheckpoint(blockKey: string): void {
  preparing.delete(blockKey);
  acknowledgedCode.delete(blockKey);
  const key = `hl:${blockKey}`;
  const id = latestByKey.get(key);
  const active = id !== undefined ? pending.get(id) : undefined;
  if (active) {
    latestByKey.delete(key);
    pending.delete(active.id);
    clearTimeout(active.timer);
    active.reject(SUPERSEDED);
  }
  if (liveCheckpoints.delete(blockKey)) worker?.postMessage({id: nextId++, kind: 'releaseCheckpoint', blockKey} satisfies MarkdownWorkerRequest);
  scheduleIdleTeardown();
}

export function getCachedHighlight(code: string, language: string): HighlightLinesResult | undefined {
  return highlightCache.get(`${language}\u0000${code}`);
}

/** Off-main-thread incremental Shiki highlighting with 200-entry LRU cache, coalesced asset loading, and delta streaming. */
export async function highlightCodeInWorker(
  code: string,
  language: string,
  options: {isIncomplete?: boolean; blockKey?: string} = {},
): Promise<HighlightLinesResult | undefined> {
  const isIncomplete = options.isIncomplete ?? false;
  const cacheKey = `${language}\u0000${code}`;
  if (!isIncomplete) {
    const cached = highlightCache.get(cacheKey);
    if (cached) return cached;
  }
  if (typeof Worker !== 'function' || workerDisabled) return undefined;
  const id = nextId++;
  const {blockKey} = options;
  const supersedeKey = blockKey ? `hl:${blockKey}` : undefined;
  try {
    if (blockKey) preparing.set(blockKey, id);
    await ensureWorkerAssets(language);
    if (blockKey && preparing.get(blockKey) !== id) throw SUPERSEDED;
    if (!ensureWorker()) return undefined;
    if (blockKey && isIncomplete) liveCheckpoints.add(blockKey);

    const ack = blockKey ? acknowledgedCode.get(blockKey) : undefined;
    const canDelta = Boolean(ack && ack.lang === language && code.startsWith(ack.settledPrefix));
    const firstAssets = takePendingAssets(language);
    let response = await dispatchToWorker<WorkerHighlightResponse | WorkerHighlightResyncResponse>(
      {
        id,
        kind: 'highlight',
        ...(blockKey ? {blockKey} : {}),
        ...(canDelta && ack ? {base: ack.checkpointId, code: code.slice(ack.settledPrefix.length)} : {code}),
        language,
        isIncomplete,
        ...firstAssets,
      },
      supersedeKey,
    );

    let usedDelta = canDelta;
    if (response.kind === 'highlightResync') {
      if (blockKey) acknowledgedCode.delete(blockKey);
      usedDelta = false;
      const retryId = nextId++;
      if (!ensureWorker()) return undefined;
      response = await dispatchToWorker<WorkerHighlightResponse | WorkerHighlightResyncResponse>(
        {
          id: retryId,
          kind: 'highlight',
          ...(blockKey ? {blockKey} : {}),
          code,
          language,
          isIncomplete,
          ...takePendingAssets(language),
        },
        supersedeKey,
      );
    }
    if (response.kind !== 'highlight') return undefined;

    const delta = response.delta;
    let result = response.result;
    if (usedDelta && ack && delta && delta.base === ack.checkpointId && delta.retain >= 0 && delta.retain <= ack.settledLines.length) {
      result = {
        language: response.result.language,
        tokens: ack.settledLines.slice(0, delta.retain).concat(response.result.tokens),
      };
    }
    if (blockKey) {
      if (isIncomplete && delta) {
        acknowledgedCode.set(blockKey, {
          checkpointId: delta.checkpointId,
          lang: language,
          settledPrefix: code.slice(0, delta.settledPrefixLen),
          settledLines: result.tokens.slice(0, delta.settledCount),
        });
      } else {
        acknowledgedCode.delete(blockKey);
      }
    }
    if (!isIncomplete) highlightCache.set(cacheKey, result);
    return result;
  } catch (error) {
    if (isSuperseded(error)) throw error;
    return undefined;
  } finally {
    if (blockKey && preparing.get(blockKey) === id) preparing.delete(blockKey);
    scheduleIdleTeardown();
  }
}

export async function renderMathInWorker(tex: string, displayMode: boolean): Promise<string | undefined> {
  if (typeof Worker !== 'function' || workerDisabled) return undefined;
  const id = nextId++;
  try {
    return await dispatchToWorker<string>({id, kind: 'math', tex, displayMode});
  } catch {
    return undefined;
  }
}

/** Resets worker state and caches (for unit tests). */
export function terminateMarkdownWorker(): void {
  clearIdleTimer();
  for (const id of projections.keys()) releaseMarkdownStream(id);
  for (const item of pending.values()) {
    clearTimeout(item.timer);
    item.reject(SUPERSEDED);
  }
  pending.clear();
  latestByKey.clear();
  if (worker) {
    try { worker.terminate(); } catch {}
    worker = undefined;
  }
  sentThemes.clear();
  sentLangs.clear();
  restarts = 0;
  workerDisabled = false;
  highlightCache.clear();
  acknowledged.clear();
  acknowledgedCode.clear();
  preparing.clear();
  liveCheckpoints.clear();
  themePromises.clear();
  langPromises.clear();
}
