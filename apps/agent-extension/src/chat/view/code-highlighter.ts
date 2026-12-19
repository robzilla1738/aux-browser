// Code syntax highlighting: Shiki's github-light and github-dark on the shared @pierre/diffs highlighter
// for synchronous main-thread calls (<=3,000 lines), and off-main-thread Web Worker Shiki via
// markdown-worker-client.ts for large blocks (lifting the 3,000-line cliff up to 25,000 lines / 1.5 MB).
import type {CodeHighlighterPlugin, HighlightOptions} from 'streamdown';
import {diffLanguage, HIGHLIGHTED_LANGUAGES} from '../code/languages.ts';
import {getCachedHighlight, highlightCodeInWorker, isSuperseded} from './markdown-worker-client.ts';
import type {HighlightLinesResult, HighlightToken} from './markdown.worker.ts';

export type {HighlightLinesResult, HighlightToken};

type Highlighter = Awaited<ReturnType<typeof import('@pierre/diffs').getSharedHighlighter>>;
type Result = ReturnType<Highlighter['codeToTokens']>;
type Checkpoint = {prefix: string; result: Result};

const THEMES = ['github-light', 'github-dark'] as const;
const NAMES = Object.entries(HIGHLIGHTED_LANGUAGES).flatMap(([id, aliases]) => [id, ...aliases]);
const loaded = new Map<string, Highlighter>();
const loading = new Map<string, Promise<Highlighter>>();

/** The highlighter with a language's grammar, loaded once. */
function load(lang: string): Promise<Highlighter> {
  let pending = loading.get(lang);
  if (!pending) {
    pending = import('@pierre/diffs').then(({getSharedHighlighter}) => getSharedHighlighter({themes: [...THEMES], langs: [lang as never]})).then(highlighter => {
      loaded.set(lang, highlighter);
      return highlighter;
    });
    pending.catch(() => loading.delete(lang));
    loading.set(lang, pending);
  }
  return pending;
}

/** The language code is coloured in: one Aux carries, else plain. */
export const codeLanguage = (language: string): string => diffLanguage(language.trim().toLowerCase());

/** Main-thread synchronous colouring guard: keeps synchronous highlighting bounded while the Web Worker handles larger files. */
export const COLOURED_UP_TO = {characters: 150_000, lines: 3_000};
/** Off-main-thread worker colouring ceiling (lifts the 3,000-line cliff without risking runaway memory). */
export const WORKER_COLOURED_UP_TO = {characters: 1_500_000, lines: 25_000} as const;

function withinBounds(code: string, bounds: {characters: number; lines: number}): boolean {
  if (code.length > bounds.characters) return false;
  let lines = 1;
  for (let at = code.indexOf('\n'); at >= 0; at = code.indexOf('\n', at + 1)) if (++lines > bounds.lines) return false;
  return true;
}

export function isColoured(code: string): boolean {
  return withinBounds(code, COLOURED_UP_TO);
}

export function isWorkerColoured(code: string): boolean {
  return withinBounds(code, WORKER_COLOURED_UP_TO);
}

const plainLanguage = (code: string, language: string) => (isColoured(code) ? codeLanguage(language) : 'text');

/** Code's tokens in both themes, at once when its grammar is loaded; else undefined, and `ready` is called once it is. */
export function codeTokens(code: string, language: string, ready?: () => void): Result | undefined {
  const lang = plainLanguage(code, language);
  if (lang === 'text') return undefined;
  const highlighter = loaded.get(lang);
  if (highlighter) return highlighter.codeToTokens(code, themeOptions(lang));
  void load(lang).then(() => ready?.(), () => {});
  return undefined;
}

const themeOptions = (lang: string) => ({lang: lang as Parameters<Highlighter['codeToTokens']>[1]['lang'], themes: {light: THEMES[0], dark: THEMES[1]}});

function toStreamdownResult(lines: HighlightLinesResult): Result {
  return {
    tokens: lines.tokens.map(line =>
      line.map(token => ({
        content: token.content,
        offset: 0,
        ...(token.light ? {color: token.light} : {}),
        ...(token.light || token.dark
          ? {htmlStyle: {...(token.light ? {color: token.light} : {}), ...(token.dark ? {'--shiki-dark': token.dark} : {})}}
          : {}),
      })),
    ),
    fg: 'inherit',
    bg: 'transparent',
  } as unknown as Result;
}

function fromStreamdownResult(result: Result, language: string): HighlightLinesResult {
  return {
    language,
    tokens: result.tokens.map(line =>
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
    ),
  };
}

/**
 * Off-main-thread syntax highlighting with graceful main-thread fallback when Web Workers are unavailable.
 * Supports up to 25,000 lines / 1.5 MB off-thread (lifting the 3,000-line cliff).
 */
export async function highlightLinesAsync(
  code: string,
  language: string,
  options: {isIncomplete?: boolean; blockKey?: string} = {},
): Promise<HighlightLinesResult | undefined> {
  const lang = codeLanguage(language);
  if (lang === 'text' || !isWorkerColoured(code)) return undefined;
  if (!options.isIncomplete) {
    const cached = getCachedHighlight(code, lang);
    if (cached) return cached;
  }
  if (typeof Worker === 'function') {
    try {
      const workerResult = await highlightCodeInWorker(code, lang, options);
      if (workerResult) return workerResult;
    } catch (error) {
      if (isSuperseded(error)) throw error;
    }
  }
  if (!isColoured(code)) return undefined;
  const highlighter = loaded.get(lang) ?? (await load(lang).catch(() => undefined));
  if (!highlighter) return undefined;
  const result = appendCode(highlighter, code, lang, options.isIncomplete ?? false);
  return fromStreamdownResult(result, lang);
}

// Completed fences have a bounded LRU. A live checkpoint belongs to the visible highlight result,
// and can be collected when that result leaves the renderer.
const completed = new Map<string, {result: Result; cost: number}>();
const live = new Map<WeakRef<Checkpoint>, string>();
const visible = new WeakMap<Result, Checkpoint>();
const MAX_RESULTS = 100;
const TOTAL_COST = 200_000;
const MAX_CHECKPOINTS = 12;
let totalCost = 0;
const costOf = (code: string, result: Result) =>
  Math.ceil(code.length / 32) + result.tokens.reduce((cost, line) => cost + 1 + line.length, 0);

function keep(key: string, result: Result) {
  const cost = costOf(key, result);
  if (cost > TOTAL_COST) return;
  if (completed.has(key)) return;
  while (completed.size >= MAX_RESULTS || totalCost + cost > TOTAL_COST) {
    const oldest = completed.keys().next().value!;
    totalCost -= completed.get(oldest)!.cost;
    completed.delete(oldest);
  }
  completed.set(key, {result, cost});
  totalCost += cost;
}

function continueAt(code: string, lang: string): Checkpoint | undefined {
  let best: {point: Checkpoint; reference: WeakRef<Checkpoint>} | undefined;
  for (const [reference, language] of live) {
    const point = reference.deref();
    if (!point) live.delete(reference);
    else if (lang === language && (best?.point.prefix.length ?? 0) < point.prefix.length && code.startsWith(point.prefix)) {
      best = {point, reference};
    }
  }
  if (best) live.delete(best.reference);
  return best?.point;
}

function appendCode(highlighter: Highlighter, code: string, lang: string, streaming: boolean): Result {
  const point = continueAt(code, lang);
  if (!point && !streaming) return highlighter.codeToTokens(code, themeOptions(lang));
  let prefix = point?.prefix ?? '';
  let settled = point?.result;
  const end = code.lastIndexOf('\n') + 1;
  const tokenize = (from: number, to?: number, previous?: Result) => {
    const result = highlighter.codeToTokens(code.slice(from, to), {...themeOptions(lang), grammarState: previous?.grammarState});
    for (const line of result.tokens) for (const token of line) token.offset += from;
    return result;
  };
  // Only complete lines can be reused. Carry Shiki's grammar state across the cut for multiline strings and comments.
  if (streaming && end > prefix.length) {
    const added = tokenize(prefix.length, end, settled);
    added.tokens.pop();
    settled = {...added, tokens: [...(settled?.tokens ?? []), ...added.tokens]};
    prefix = code.slice(0, end);
  }
  const tail = tokenize(prefix.length, undefined, settled);
  if (!settled) return tail;
  const result = {...tail, tokens: [...settled.tokens, ...tail.tokens]};
  if (streaming) {
    const checkpoint = {prefix, result: settled};
    visible.set(result, checkpoint);
    live.set(new WeakRef(checkpoint), lang);
    if (live.size > MAX_CHECKPOINTS) live.delete(live.keys().next().value!);
  }
  return result;
}

export const codeHighlighter: CodeHighlighterPlugin = {
  name: 'shiki',
  type: 'code-highlighter',
  getSupportedLanguages: () => NAMES,
  getThemes: () => [...THEMES],
  supportsLanguage: language => codeLanguage(language) !== 'text',
  highlight({code, language, isIncomplete = false}: HighlightOptions, callback?: (result: Result) => void): Result | null {
    const targetLang = codeLanguage(language);
    // When running in a browser with Web Workers, oversized blocks (3k..25k lines) highlight asynchronously off-thread.
    if (targetLang !== 'text' && !isColoured(code) && isWorkerColoured(code) && typeof Worker === 'function' && callback) {
      const cached = getCachedHighlight(code, targetLang);
      if (cached) return toStreamdownResult(cached);
      void highlightCodeInWorker(code, targetLang, {isIncomplete}).then(
        res => (res ? callback(toStreamdownResult(res)) : undefined),
        () => {},
      );
      return null;
    }
    const lang = plainLanguage(code, language);
    if (lang === 'text') return {
      tokens: code.split('\n').map(content => [{content, offset: 0, color: 'inherit'}]),
      fg: 'inherit', bg: 'transparent',
    };
    const key = lang + '\n' + code;
    const known = completed.get(key);
    if (known) {
      completed.delete(key);
      completed.set(key, known);
      return known.result;
    }
    const highlight = (highlighter: Highlighter) => {
      const result = appendCode(highlighter, code, lang, isIncomplete);
      if (!isIncomplete) keep(key, result);
      return result;
    };
    const highlighter = loaded.get(lang);
    if (highlighter) return highlight(highlighter);
    void load(lang).then(available => callback?.(highlight(available)), () => {});
    return null;
  },
};
