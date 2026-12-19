// Supervised Web Worker for off-main-thread Markdown block projection, KaTeX math rendering,
// and incremental Shiki syntax highlighting via @pierre/diffs's shared highlighter (lifting the 3,000-line cliff).
import {RenderCache, renderBudget, tokenBytes} from './render-cache.ts';
import {diffLanguage} from '../code/languages.ts';
import {cachedStaticBlockHtml, classifyBlockIsland, renderMathHtml} from './markdown-islands.ts';
import {PatchmarkStream, type PatchmarkProjection} from './patchmark-stream.ts';

export type HighlightToken = {
  content: string;
  light?: string;
  dark?: string;
};

export type HighlightLinesResult = {
  tokens: HighlightToken[][];
  language: string;
};

export type WorkerProjectDelta =
  | {kind: 'resync'; id: number}
  | {
      kind: 'delta';
      id: number;
      streamId: string;
      base: number;
      retain: number;
      suffix: Pick<PatchmarkProjection, 'blocks'> & Partial<PatchmarkProjection>;
      htmlByBlockId: Record<string, string>;
    };

export type WorkerProjectResponse = {
  streamId: string;
  id: number;
  kind: 'project';
  projection: PatchmarkProjection;
  htmlByBlockId: Record<string, string>;
};

export type WorkerHighlightDelta = {
  base?: number;
  retain: number;
  settledPrefixLen: number;
  settledCount: number;
  checkpointId: number;
};

export type WorkerHighlightResponse = {
  id: number;
  kind: 'highlight';
  result: HighlightLinesResult;
  delta?: WorkerHighlightDelta;
};

export type WorkerHighlightResyncResponse = {
  id: number;
  kind: 'highlightResync';
};

export type WorkerMathResponse = {
  id: number;
  kind: 'math';
  html: string;
};

export type WorkerErrorResponse = {
  id: number;
  kind: 'error';
  message: string;
};

export type MarkdownWorkerRequest =
  | {id: number; kind: 'project'; streamId: string; base?: number; text: string; isStreaming: boolean}
  | {id: number; kind: 'releaseCheckpoint'; blockKey: string}
  | {id: number; kind: 'release'; streamId: string}
  | {
      id: number;
      kind: 'highlight';
      blockKey?: string;
      base?: number;
      code: string;
      language: string;
      isIncomplete: boolean;
      resolvedLanguages?: unknown[];
      resolvedThemes?: unknown[];
    }
  | {id: number; kind: 'math'; tex: string; displayMode: boolean};

export type MarkdownWorkerResponse =
  | WorkerProjectDelta
  | WorkerProjectResponse
  | WorkerHighlightResponse
  | WorkerHighlightResyncResponse
  | WorkerMathResponse
  | WorkerErrorResponse;

/** Worker-side Shiki limits: generous off-thread cap (25k lines / 1.5 MB) to stop runaway memory without a 3k cliff. */
export const WORKER_HIGHLIGHT_LIMITS = {lines: 25_000, characters: 1_500_000} as const;

type WorkerHighlighter = Awaited<ReturnType<typeof import('@pierre/diffs').getSharedHighlighter>>;
type TokenResult = ReturnType<WorkerHighlighter['codeToTokens']>;
type LineCheckpoint = {
  id: number;
  prefix: string;
  prefixLen: number;
  settledCount: number;
  lines: HighlightToken[][];
  grammarState?: TokenResult['grammarState'];
};

const THEMES = ['github-light', 'github-dark'] as const;
const MAX_STREAMS = 32;
const MAX_CHECKPOINTS = 24;

type StreamBase = {stream: PatchmarkStream; id: number; text: string; projection: PatchmarkProjection};
const streams = new RenderCache<StreamBase>(MAX_STREAMS, renderBudget(16),
  (_, {text, projection}) => 6 * text.length + 224 * projection.blocks.length);
const checkpoints = new RenderCache<{lang: string; point: LineCheckpoint}>(MAX_CHECKPOINTS, renderBudget(12),
  (_, {point}) => tokenBytes(point.prefix, point.lines) + 256);
const highlighting = new Map<string, number>();
const loadedHighlighters = new Map<string, WorkerHighlighter>();
const loadingHighlighters = new Map<string, Promise<WorkerHighlighter>>();

let baseHighlighterPromise: Promise<WorkerHighlighter> | undefined;
const attachedThemes = new Set<string>();
const attachedLanguages = new Set<string>();

async function loadWorkerHighlighter(
  lang: string,
  resolvedLanguages?: unknown[],
  resolvedThemes?: unknown[],
): Promise<WorkerHighlighter | undefined> {
  const diffs = await import('@pierre/diffs');
  const inWorker = typeof document === 'undefined' && typeof self !== 'undefined' && typeof (globalThis as {WorkerGlobalScope?: unknown}).WorkerGlobalScope === 'function';
  if (!inWorker && !resolvedLanguages?.length && !resolvedThemes?.length) {
    // Node/non-worker path (unit tests): resolve directly via @pierre/diffs.
    const existing = loadedHighlighters.get(lang);
    if (existing) return existing;
    let pending = loadingHighlighters.get(lang);
    if (!pending) {
      pending = diffs
        .getSharedHighlighter({themes: [...THEMES], langs: [lang as never], preferredHighlighter: 'shiki-js'})
        .then(highlighter => {
          loadedHighlighters.set(lang, highlighter);
          loadingHighlighters.delete(lang);
          return highlighter;
        });
      pending.catch(() => {
        loadingHighlighters.delete(lang);
      });
      loadingHighlighters.set(lang, pending);
    }
    return await pending;
  }

  // Dedicated browser Web Worker path: initialize empty Shiki core and attach pre-resolved themes/grammars sent from main thread.
  baseHighlighterPromise ??= diffs.getSharedHighlighter({themes: [], langs: [], preferredHighlighter: 'shiki-js'});
  const highlighter = await baseHighlighterPromise;
  if (resolvedThemes?.length) {
    diffs.attachResolvedThemes(resolvedThemes as never, highlighter);
    for (const theme of resolvedThemes) {
      const name = typeof theme === 'string' ? theme : (theme as {name?: string})?.name;
      if (name) attachedThemes.add(name);
    }
  }
  if (resolvedLanguages?.length) {
    diffs.attachResolvedLanguages(resolvedLanguages as never, highlighter);
    for (const item of resolvedLanguages) {
      const name = (item as {name?: string})?.name;
      if (name) attachedLanguages.add(name);
    }
  }
  if (!attachedThemes.has(THEMES[0]) || !attachedThemes.has(THEMES[1]) || !attachedLanguages.has(lang)) {
    return undefined;
  }
  return highlighter;
}

function withinWorkerLimits(code: string, priorChars = 0, priorLines = 0): boolean {
  if (priorChars + code.length > WORKER_HIGHLIGHT_LIMITS.characters) return false;
  let lines = priorLines + 1;
  if (lines > WORKER_HIGHLIGHT_LIMITS.lines) return false;
  for (let at = code.indexOf('\n'); at >= 0; at = code.indexOf('\n', at + 1)) {
    if (++lines > WORKER_HIGHLIGHT_LIMITS.lines) return false;
  }
  return true;
}

function plainTokens(code: string): HighlightToken[][] {
  return code.split('\n').map(line => (line ? [{content: line}] : []));
}

function simplifyLines(rawLines: TokenResult['tokens']): HighlightToken[][] {
  return rawLines.map(line =>
    line.map(token => {
      const htmlStyle = (token as {htmlStyle?: Record<string, string>}).htmlStyle;
      const light = htmlStyle?.color ?? token.color;
      const dark = htmlStyle?.['--shiki-dark'];
      return {
        content: token.content,
        ...(light ? {light} : {}),
        ...(dark ? {dark} : {}),
      };
    }),
  );
}

async function highlightCode(
  id: number,
  code: string,
  language: string,
  isIncomplete: boolean,
  blockKey?: string,
  base?: number,
  resolvedLanguages?: unknown[],
  resolvedThemes?: unknown[],
): Promise<WorkerHighlightResponse | WorkerHighlightResyncResponse> {
  const lang = diffLanguage(language.trim().toLowerCase());
  const saved = blockKey ? checkpoints.get(blockKey) : undefined;
  if (base !== undefined) {
    if (!blockKey || !saved || saved.lang !== lang || saved.point.id !== base) {
      return {id, kind: 'highlightResync'};
    }
    const {prefixLen: prevPrefixLen, settledCount: prevSettledCount} = saved.point;
    if (lang === 'text' || !withinWorkerLimits(code, prevPrefixLen, prevSettledCount)) {
      return {id, kind: 'highlightResync'};
    }
    const highlighter = await loadWorkerHighlighter(lang, resolvedLanguages, resolvedThemes);
    if (!highlighter) {
      return {id, kind: 'highlightResync'};
    }
    const themeOpts = {
      lang: lang as Parameters<WorkerHighlighter['codeToTokens']>[1]['lang'],
      themes: {light: THEMES[0], dark: THEMES[1]},
    };
    let grammarState = saved.point.grammarState;
    let added: HighlightToken[][] = [];
    let advanceLen = 0;
    const lastNewline = code.lastIndexOf('\n') + 1;
    if (isIncomplete && lastNewline > 0) {
      const chunk = highlighter.codeToTokens(code.slice(0, lastNewline), {...themeOpts, ...(grammarState ? {grammarState} : {})});
      added = simplifyLines(chunk.tokens);
      added.pop();
      grammarState = chunk.grammarState;
      advanceLen = lastNewline;
    }
    const tail = highlighter.codeToTokens(code.slice(advanceLen), {...themeOpts, ...(grammarState ? {grammarState} : {})});
    const suffixTokens = added.length ? [...added, ...simplifyLines(tail.tokens)] : simplifyLines(tail.tokens);
    const settledPrefixLen = prevPrefixLen + advanceLen;
    const settledCount = prevSettledCount + added.length;
    if (isIncomplete && highlighting.get(blockKey) === id) {
      checkpoints.set(blockKey, {
        lang,
        point: {id, prefix: '', prefixLen: settledPrefixLen, settledCount, lines: [], ...(grammarState ? {grammarState} : {})},
      });
    }
    return {
      id,
      kind: 'highlight',
      result: {tokens: suffixTokens, language: lang},
      delta: {base, retain: prevSettledCount, settledPrefixLen, settledCount, checkpointId: id},
    };
  }

  if (lang === 'text' || !withinWorkerLimits(code)) {
    return {id, kind: 'highlight', result: {tokens: plainTokens(code), language: 'text'}};
  }
  const highlighter = await loadWorkerHighlighter(lang, resolvedLanguages, resolvedThemes);
  if (!highlighter) {
    return {id, kind: 'highlight', result: {tokens: plainTokens(code), language: 'text'}};
  }
  const themeOpts = {
    lang: lang as Parameters<WorkerHighlighter['codeToTokens']>[1]['lang'],
    themes: {light: THEMES[0], dark: THEMES[1]},
  };
  const usable = saved && saved.lang === lang && saved.point.lines.length === saved.point.settledCount && code.startsWith(saved.point.prefix)
    ? saved.point
    : undefined;

  if (!usable && !isIncomplete) {
    const out = highlighter.codeToTokens(code, themeOpts);
    return {id, kind: 'highlight', result: {tokens: simplifyLines(out.tokens), language: lang}};
  }

  let prefix = usable?.prefix ?? '';
  let settledLines = usable?.lines ?? [];
  let grammarState = usable?.grammarState;

  const lastNewline = code.lastIndexOf('\n') + 1;
  if (isIncomplete && lastNewline > prefix.length) {
    const chunk = highlighter.codeToTokens(code.slice(prefix.length, lastNewline), {...themeOpts, ...(grammarState ? {grammarState} : {})});
    const added = simplifyLines(chunk.tokens);
    added.pop();
    settledLines = [...settledLines, ...added];
    grammarState = chunk.grammarState;
    prefix = code.slice(0, lastNewline);
  }

  const tail = highlighter.codeToTokens(code.slice(prefix.length), {...themeOpts, ...(grammarState ? {grammarState} : {})});
  const tokens = settledLines.length ? [...settledLines, ...simplifyLines(tail.tokens)] : simplifyLines(tail.tokens);

  if (isIncomplete && blockKey && highlighting.get(blockKey) === id) {
    checkpoints.set(blockKey, {
      lang,
      point: {id, prefix, prefixLen: prefix.length, settledCount: settledLines.length, lines: settledLines, ...(grammarState ? {grammarState} : {})},
    });
  }
  return {
    id,
    kind: 'highlight',
    result: {tokens, language: lang},
    ...(isIncomplete && blockKey ? {delta: {retain: 0, settledPrefixLen: prefix.length, settledCount: settledLines.length, checkpointId: id}} : {}),
  };
}

// A projection replaces the suffix after an acknowledged prefix. Always include the
// previous live tail: its HTML eligibility changes as soon as it stops being last.
function project(request: Extract<MarkdownWorkerRequest, {kind: 'project'}>): WorkerProjectResponse | WorkerProjectDelta {
  const {streamId, id, isStreaming, base} = request;
  const previous = base === undefined ? undefined : streams.get(streamId);
  if (base !== undefined && previous?.id !== base) return {id, kind: 'resync'};
  const stream = previous?.stream ?? new PatchmarkStream();
  const text = previous ? previous.text + request.text : request.text;
  const projection = stream.project(text, isStreaming);
  if (isStreaming) streams.set(streamId, {stream, id, text, projection});
  else streams.delete(streamId);

  const prior = previous?.projection;
  let retain = 0;
  if (prior) {
    while (retain < prior.blocks.length - 1 && prior.blocks[retain] === projection.blocks[retain]) retain++;
  }
  const htmlByBlockId: Record<string, string> = {};
  const lastIndex = projection.blocks.length - 1;
  for (let i = retain; i <= lastIndex; i++) {
    const block = projection.blocks[i]!;
    const route = classifyBlockIsland(block, isStreaming && i === lastIndex);
    if (route === 'static-html' || route === 'math') htmlByBlockId[block.id] = cachedStaticBlockHtml(block);
  }
  if (!prior || base === undefined) return {id, streamId, kind: 'project', projection, htmlByBlockId};
  const {footnotes, footnoteNumbers, referenceDefinitions} = projection;
  return {
    id, streamId, kind: 'delta', base, retain, htmlByBlockId,
    suffix: {
      blocks: projection.blocks.slice(retain),
      ...(footnotes === prior.footnotes ? {} : {footnotes}),
      ...(footnoteNumbers === prior.footnoteNumbers ? {} : {footnoteNumbers}),
      ...(referenceDefinitions === prior.referenceDefinitions ? {} : {referenceDefinitions}),
    },
  };
}

export async function handleMarkdownWorkerRequest(request: MarkdownWorkerRequest): Promise<MarkdownWorkerResponse | undefined> {
  if (request.kind === 'release') {
    streams.delete(request.streamId);
    return undefined;
  }
  if (request.kind === 'math') {
    return {id: request.id, kind: 'math', html: renderMathHtml(request.tex, request.displayMode)};
  }
  if (request.kind === 'releaseCheckpoint') {
    highlighting.delete(request.blockKey);
    checkpoints.delete(request.blockKey);
    return undefined;
  }
  if (request.kind === 'highlight') {
    const {id, blockKey} = request;
    if (blockKey) highlighting.set(blockKey, id);
    try {
      return await highlightCode(id, request.code, request.language, request.isIncomplete, blockKey, request.base,
        request.resolvedLanguages, request.resolvedThemes);
    } finally {
      if (blockKey && highlighting.get(blockKey) === id) {
        highlighting.delete(blockKey);
        if (!request.isIncomplete) checkpoints.delete(blockKey);
      }
    }
  }
  return project(request);
}

// Only register global worker message loop when running inside a DedicatedWorkerGlobalScope.
if (typeof self !== 'undefined' && typeof (self as unknown as {postMessage?: unknown}).postMessage === 'function' && typeof document === 'undefined') {
  self.addEventListener('message', (event: MessageEvent<MarkdownWorkerRequest>) => {
    const req = event.data;
    void handleMarkdownWorkerRequest(req).then(
      response => {
        if (response) self.postMessage(response);
      },
      (error: unknown) => {
        self.postMessage({
          id: req.id,
          kind: 'error',
          message: error instanceof Error ? error.message : String(error),
        } satisfies WorkerErrorResponse);
      },
    );
  });
}
