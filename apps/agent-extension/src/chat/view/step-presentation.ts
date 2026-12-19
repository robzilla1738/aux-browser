// The expandable contents of a tool step, shared by the renderer and Find in Chat.
import {t} from '../../strings/t.ts';
import {textOf} from '../messages.ts';
import type {ToolStep} from '../rows.ts';
import {diffOf, patchedFiles, stepPath} from '../steps.ts';
import {ansiSpans, hasTerminalCodes} from './ansi.ts';
import {nameOf} from './changed-files.ts';
import {diffFiles} from './diff.ts';
import {isSpawn, subagentTitle} from './subagents.ts';
import {leadActionIndex, pageActionName, shellCommand, toolTitle} from './words.ts';

type Details = Record<string, unknown>;
const detailsOf = (step: ToolStep): Details => (step.result?.details && typeof step.result.details === 'object' ? step.result.details : {});
const text = (value: unknown): string => (typeof value === 'string' ? value : '');
export const hostOf = (url: string) => (URL.canParse(url) ? new URL(url).host : url);
const parsed = (raw: string): unknown => {
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
};


export type Result = {url: string; title: string; detail?: string};

/** Web search results: from the run's sources, else the result text's `results`. */
function searchResults(step: ToolStep): Result[] {
  const sources = detailsOf(step).sources;
  const raw = Array.isArray(sources) ? sources : ((parsed(textOf(step.result?.content ?? [])) as {results?: unknown[]} | undefined)?.results ?? []);
  return resultItems(raw).map(item => ({url: item.url, title: text(item.title)}));
}

function historyResults(step: ToolStep): Result[] {
  const items = detailsOf(step).items;
  const raw = Array.isArray(items) ? items : ((parsed(textOf(step.result?.content ?? [])) as {items?: unknown[]} | undefined)?.items ?? []);
  return resultItems(raw).map(item => ({url: item.url, title: text(item.title), ...(typeof item.lastVisitTime === 'number' && Number.isFinite(item.lastVisitTime)
    ? {detail: new Date(item.lastVisitTime).toLocaleString(undefined, {dateStyle: 'medium', timeStyle: 'short'})} : {})}));
}

function resultItems(raw: unknown) {
  return Array.isArray(raw) ? raw.filter((item): item is {url: string; title?: unknown; lastVisitTime?: unknown} =>
    item !== null && typeof item === 'object' && typeof item.url === 'string') : [];
}

/** The to-do summary: what changed, else how many there are (the list itself is the plan panel's, plan/PlanPanel.tsx). */
function todoSummary(details: Details): string {
  type Todo = {content?: string; status?: string};
  const now = (Array.isArray(details.updatedTodos) ? details.updatedTodos : []) as Todo[];
  const before = (Array.isArray(details.previousTodos) ? details.previousTodos : undefined) as Todo[] | undefined;
  const done = now.filter(todo => todo.status === 'completed').length;
  if (!before) return now.length ? t('{1} to-dos, {2} done', now.length, done) : t('Updated to-dos');
  const finished = now.filter(todo => todo.status === 'completed' && !before.some(old => old.content === todo.content && old.status === 'completed')).length;
  const added = now.filter(todo => !before.some(old => old.content === todo.content)).length;
  return [finished ? t('Completed {1}', finished) : '', added ? t('Added {1}', added) : ''].filter(Boolean).join(', ') || t('{1} to-dos, {2} done', now.length, done);
}

type Detail =
  | {kind: 'none'}
  | {kind: 'diff'; path: string; diff: string}
  | {kind: 'results'; results: Result[]; history?: boolean}
  | {kind: 'chips'; items: {name: string; title: string}[]}
  | {kind: 'note'; text: string; isPlan?: true}
  | {kind: 'handoff'; title: string; prompt: string; taskId: string}
  | {kind: 'output'; text: string; command?: string};

const details = new WeakMap<ToolStep, Detail>();
const isEdit = (name: string) => name === 'write_file' || name === 'edit_file' || name === 'apply_patch';

function changesOf(step: ToolStep): Detail {
  const diff = diffOf(step);
  const path = step.name === 'apply_patch' ? patchedFiles(step.arguments)[0] ?? '' : stepPath(step.arguments);
  return diff ? {kind: 'diff', path, diff} : {kind: 'none'};
}

/** Browser results include page observations for the model. The activity card uses the action outcome. */
function browserFailure(step: ToolStep): string | undefined {
  const detail = detailsOf(step);
  if (step.name === 'browser_open' && typeof detail.handle === 'string') return t('The tab opened. Aux couldn’t read the page.');
  if (!['browser_act', 'browser_observe', 'browser_look', 'browser_close'].includes(step.name)) return undefined;
  const handle = text(step.arguments.handle);
  const result = textOf(step.result?.content ?? []);
  const trimmed = unwrappedOutput(result).trim();
  if (trimmed === 'surface-unknown'
    || /^Surface \S+ is no longer open in the browser \(the tab closed or reset\)\. Open a new tab with browser_open\.$/.test(trimmed)
    || (handle && trimmed === `No open surface ${handle} in this chat. Open one with browser_open.`))
    return t('The browser tab isn’t available to this chat.');
  if (step.name !== 'browser_act' || !Array.isArray(detail.steps)) return undefined;
  const failure = detail.steps.find(item => item && ['failed', 'refused', 'declined', 'cancelled'].includes(item.status));
  if (failure?.status === 'declined') return t('You declined this action.');
  const reason = failureReason(failure);
  // The step is titled by its first action; a later one that failed is named, so "Press Escape +1" doesn't read as the key failing.
  const name = typeof failure?.index === 'number' && failure.index !== leadActionIndex(step.arguments) ? pageActionName(step.arguments, failure.index) : undefined;
  return name ? t('{1}: {2}', name, reason) : reason;
}

type FailedAction = {index?: unknown; type?: unknown; dispatched?: unknown; error?: {code?: unknown; detail?: unknown}};
/** Why a page action didn't go, in plain words. */
function failureReason(failure: FailedAction | undefined): string {
  const code = failure?.error?.code;
  if ((code === 'not-interactable' || code === 'no-effect') && failure?.type === 'scroll') return t('The page can’t scroll any further that way.');
  switch (code) {
    case 'covered': return t('Something else on the page stayed in front of it.');
    case 'surface-unknown': return t('The browser tab isn’t available to this chat.');
    case 'stale-ref':
    case 'target-moved': return t('The page changed before Aux could act, so nothing was done.');
    case 'navigation': return failure?.dispatched === false ? t('The page went to another site before Aux could act, so nothing was done.') : t('The page changed while Aux was working.');
    case 'not-interactable': return t('That control isn’t ready to interact with right now.');
    case 'no-effect': return t('The action didn’t change the page.');
    case 'not-found': return t('Aux couldn’t find that element on the page.');
    case 'expectation-unmet': return t('The page didn’t reach the expected state after the action.');
    case 'timeout': return t('The page didn’t respond in time.');
    case 'blocked-origin': return t('Aux can’t act on that site in this tab.');
    case 'blocked-policy': return t('Aux isn’t allowed to do that on this page.');
    case 'invalid-action':
    case 'invalid-params': return t('The action parameters weren’t valid for this control.');
    case 'unsupported': return t('This browser build doesn’t support that action.');
    case 'paused': return t('You took over the tab, so Aux paused.');
    case 'session-closed': return t('The browser session closed before the action finished.');
    default: return t('Aux couldn’t finish the browser action.');
  }
}

function bodiesOf(step: ToolStep): Detail {
  const hasCommand = (step.name === 'bash' || step.name === 'bash_interact') && typeof step.arguments.command === 'string';
  if (step.state === 'waiting') {
    if (hasCommand) return {kind: 'output', command: shellCommand(step.arguments.command), text: ''};
    if (isEdit(step.name)) {
      const changes = changesOf(step);
      if (changes.kind !== 'none') return changes;
    }
    return {kind: 'output', text: JSON.stringify(step.arguments)};
  }
  const output = (): Detail => {
    const result = [step, ...step.interactions].map(part => textOf(part.result?.content ?? [])).filter(Boolean).join('\n');
    if (hasCommand) return {kind: 'output', command: shellCommand(step.arguments.command), text: result};
    return result ? {kind: 'output', text: result} : {kind: 'none'};
  };
  if (step.state === 'error') {
    const failure = browserFailure(step);
    return failure ? {kind: 'output', text: failure} : output();
  }
  switch (step.name) {
    case 'read_file':
      return {kind: 'none'};
    case 'write_file':
    case 'edit_file':
    case 'apply_patch':
      return changesOf(step);
    case 'websearch':
    case 'browsing_history_search':
    case 'history_search': {
      const history = step.name !== 'websearch';
      const results = history ? historyResults(step) : searchResults(step);
      return results.length ? {kind: 'results', results, history} : output();
    }
    case 'memory_search': {
      const detail = detailsOf(step);
      if (detail.skipped === 'indexing') return {kind: 'note', text: t('Skipped memory search — memory setup in progress')};
      const results = (Array.isArray(detail.results) ? detail.results : []) as {path?: unknown; excerpt?: unknown; text?: unknown}[];
      return results.length ? {
        kind: 'chips', items: results.map(item => ({
          name: text(item?.path).split('/').at(-1)?.replace(/\.md$/, '') || t('Memory'),
          title: text(item?.excerpt) || text(item?.text),
        })),
      } : {kind: 'note', text: t('No memories matched.')};
    }
    case 'write_todos':
      return {kind: 'note', text: todoSummary(detailsOf(step)), isPlan: true};
    case 'start_coder':
      return {kind: 'handoff', title: text(detailsOf(step).title) || text(step.arguments.description) || t('Aux Code'),
        prompt: text(step.arguments.prompt), taskId: text(detailsOf(step).taskId)};
    default:
      return output();
  }
}

export function toolBody(step: ToolStep): Detail {
  const known = details.get(step);
  if (known) return known;
  const body = bodiesOf(step);
  details.set(step, body);
  return body;
}

/** The keys a result is sometimes wrapped under, alone, around the text that is the result (a CLI's MCP answer as
 * `{"content": "<the tool's JSON>"}`). */
const WRAPPERS = ['content', 'text', 'output', 'result'];
const isJsonText = (text: string) => /^\s*[[{]/.test(text);

/** A result's text out of the wrappers around it: a lone `content`/`text`/`output`/`result` string, or MCP's text parts,
 * as JSON text one level in, read until what is left is the result itself. */
export function unwrappedOutput(text: string): string {
  for (let depth = 0; depth < 4 && isJsonText(text); depth++) {
    const value = parsed(text.trim());
    const keys = value && typeof value === 'object' && !Array.isArray(value) ? Object.keys(value) : [];
    const inner = keys.length === 1 && WRAPPERS.includes(keys[0]!) ? (value as Record<string, unknown>)[keys[0]!] : undefined;
    const parts = Array.isArray(inner) && inner.length && inner.every(part => part && typeof part === 'object' && (part as {type?: unknown}).type === 'text' && typeof (part as {text?: unknown}).text === 'string')
      ? inner.map(part => (part as {text: string}).text).join('\n') : undefined;
    const next = typeof inner === 'string' ? inner : parts;
    if (next === undefined) break;
    text = next;
  }
  return text;
}

/** A result that is JSON, as its value, for laying out as names and values; undefined for any other text. */
export function structuredOutput(text: string): object | undefined {
  const inner = unwrappedOutput(text);
  if (!isJsonText(inner)) return undefined;
  const value = parsed(inner.trim());
  return value && typeof value === 'object' ? value : undefined;
}

/** A JSON value as the lines its layout shows, for Find: each name beside its value. */
export function dataText(value: unknown, name = ''): string[] {
  const prefix = name ? `${name} ` : '';
  if (value === null || typeof value !== 'object') return [`${prefix}${String(value)}`];
  const entries = Array.isArray(value) ? value.map(item => ['', item] as const) : Object.entries(value);
  return [...(name ? [name] : []), ...entries.flatMap(([key, item]) => dataText(item, key))];
}

const ERROR_LINE_LIMIT = 240;
/** Trailing daemon annotations (`[Aux] ...`), untrusted page dumps, or JS stack frames that belong under Details. */
const ERROR_TAIL_LINE = /^(?:\[Aux\]\s|<page-content\b|<system[-_]message\b|\s+at\s+\S)/;
const SHELL_EXIT_LINE = /^\[exit code (-?\d+)\]$/m;
const SANDBOX_REFUSAL_LINE = /Operation not permitted|not permitted by sandbox|deny\(\d+\) |Sandbox: /;

/** A completed shell command's non-zero exit code when it exited normally (not timed out, killed by signal, or refused
 * by the sandbox), read from `details.exitCode` or legacy `[exit code N]` output text. */
export function shellExitCode(step: ToolStep): number | undefined {
  if (step.name !== 'bash' && step.name !== 'bash_interact') return undefined;
  if (step.state === 'running' || step.state === 'waiting') return undefined;
  const info = detailsOf(step);
  if (info.timedOut === true || info.status === 'killed' || (typeof info.signal === 'string' && info.signal)) return undefined;
  const output = [step, ...step.interactions].map(part => textOf(part.result?.content ?? [])).filter(Boolean).join('\n');
  if (step.state === 'error' && SANDBOX_REFUSAL_LINE.test(output)) return undefined;
  if (typeof info.exitCode === 'number' && Number.isSafeInteger(info.exitCode) && info.exitCode !== 0) return info.exitCode;
  const match = SHELL_EXIT_LINE.exec(output);
  if (!match) return undefined;
  const code = Number(match[1]);
  return Number.isSafeInteger(code) && code !== 0 ? code : undefined;
}

/** A failed step's error in words: the lead error line (or JSON error message), with leading error classes (`Error:
 * TabNotAttachedError:`) left out and trailing output, stack traces and `[Aux]` page notes kept under Details. */
export function errorWords(text: string): string {
  const inner = unwrappedOutput(text).trim();
  const value = isJsonText(inner) ? parsed(inner) as Record<string, unknown> | undefined : undefined;
  const nested = value?.error && typeof value.error === 'object' ? (value.error as Record<string, unknown>).message : undefined;
  const raw = [value?.message, value?.error, nested].find((each): each is string => typeof each === 'string' && !!each.trim()) ?? inner;
  const lines = raw.split(/\r?\n/);
  let lead = '';
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (ERROR_TAIL_LINE.test(line)) break;
    const stripped = trimmed.replace(/^(?:(?:[A-Z][A-Za-z]*)?Error:\s*)+/, '').trim();
    if (stripped) {
      lead = stripped;
      break;
    }
  }
  const source = lead || raw.trim().replace(/^(?:(?:[A-Z][A-Za-z]*)?Error:\s*)+/, '').trim() || raw.trim();
  const capped = source.length > ERROR_LINE_LIMIT ? `${source.slice(0, ERROR_LINE_LIMIT - 1).trimEnd()}…` : source;
  // Preserve leading lowercase JS dotted/call identifiers (`page.waitForTimeout ...`) as written; capitalize plain prose.
  return capped && !/^[a-z][\w$]*[.(]/.test(capped) ? capped[0]!.toUpperCase() + capped.slice(1) : capped;
}

export type StepErrorView = {words: string; detail: string; hasMore: boolean};

/** How a failed non-command tool step renders: a crisp headline (`words`) and optional full details under `Details`.
 * Prefers structured `details.error` / `output` / `notes` when the tool supplies them (e.g. `repl`), while keeping
 * `browser_*` human-readable outcomes self-contained without exposing model observations. */
export function stepErrorView(step: ToolStep, rawText: string): StepErrorView {
  const trimmed = rawText.trim();
  if (browserFailure(step) !== undefined) return {words: errorWords(trimmed), detail: trimmed, hasMore: false};
  const info = detailsOf(step);
  const structuredError = text(info.error).trim();
  if (structuredError) {
    const words = errorWords(structuredError);
    const parts = [structuredError, text(info.output).trim(), text(info.notes).trim()].filter(Boolean);
    const detail = parts.join('\n\n') || trimmed;
    return {words, detail, hasMore: detail !== words};
  }
  const words = errorWords(trimmed);
  const unwrapped = unwrappedOutput(trimmed).trim();
  return {words, detail: trimmed, hasMore: unwrapped.toLowerCase() !== words.toLowerCase() && trimmed !== words};
}

export function formattedOutput(text: string): string {
  const inner = unwrappedOutput(text);
  const trimmed = inner.trim();
  if (!/^[[{]/.test(trimmed)) return inner;
  try {
    return JSON.stringify(JSON.parse(trimmed), null, 2);
  } catch {
    return inner;
  }
}

export const visibleOutput = (text: string): string => hasTerminalCodes(text) ? ansiSpans(text).map(span => span.text).join('') : text;

/** Whether a tool step renders a collapsible detail body when opened (matches StepDetails.tsx without importing it). */
export function hasStepDetail(step: ToolStep): boolean {
  return Boolean(step.result?.outputOmitted) || toolBody(step).kind !== 'none';
}

/** Search the text a tool actually shows, without its hidden input, structured result or tooltip. */
export function searchableToolText(step: ToolStep): string[] {
  if (isSpawn(step)) return [subagentTitle(step)];
  const body = toolBody(step);
  if (body.kind === 'handoff') return [body.title, body.prompt];
  const {action, detail} = toolTitle(step);
  const title = [action, detail];
  switch (body.kind) {
    case 'none': return title;
    case 'diff': return [...title, ...diffFiles(body.diff, body.path).flatMap(file => [nameOf(file.path),
      file.path.slice(0, file.path.lastIndexOf('/') + 1), ...file.lines.map(line => line.text)])];
    case 'results': return [...title, ...body.results.flatMap(result => [result.title || result.url, hostOf(result.url), result.detail ?? ''])];
    case 'chips': return [...title, ...body.items.map(item => item.name)];
    case 'note': return [...title, body.text];
    case 'output': {
      if (step.state === 'error' && body.command === undefined) {
        const view = stepErrorView(step, body.text);
        const detail = visibleOutput(formattedOutput(view.detail));
        return [...title, view.words, ...(view.hasMore && detail !== view.words ? [detail] : [])];
      }
      const value = body.command === undefined ? structuredOutput(body.text) : undefined;
      const lines = value ? dataText(value) : [visibleOutput(formattedOutput(body.text))];
      return [...title, body.command ?? '', ...lines];
    }
  }
}
