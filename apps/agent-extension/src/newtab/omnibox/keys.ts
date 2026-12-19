import {directAddress, isInternal, opensDirectly, queryText} from './address.ts';
import {OPTIMISTIC, type Match} from './match.ts';
import {scopeOf} from './scopes.ts';

export type Mode = 'search' | 'ask';
export type TabState = {mode: Mode; hasText: boolean; hasScope: boolean; hasCompletion: boolean; isArmed: boolean};
export type TabResult = {switchTo?: Mode; acceptsCompletion?: true; arms?: true};

/** What Tab does. It never leaves the field; with text the first press arms and the second switches. */
export function tabPress({mode, hasText, hasScope, hasCompletion, isArmed}: TabState): TabResult {
  const other: Mode = mode === 'search' ? 'ask' : 'search';
  const isBlank = mode === 'search' ? !hasText && !hasScope : !hasText;
  if (isBlank || isArmed) return {switchTo: other};
  return {arms: true, ...(mode === 'search' && hasCompletion ? {acceptsCompletion: true as const} : {})};
}

export type EnterState = {
  text: string;
  rows: readonly Match[];
  /** The text the browser's rows answer. */
  answeredFor: string | undefined;
  /** A row chosen with the arrows; a row under the pointer does not count. */
  keyboardRow: number | undefined;
  selectedTopSite: Match | undefined;
  /** Whether the browser can still answer for this input. */
  canWaitForAddress?: boolean;
  /** Inline completion was removed with Backspace. */
  isCompletionRemoved: boolean;
};
export type EnterResult = {kind: 'nothing'} | {kind: 'navigate'; url: string} | {kind: 'open'; line: number; match: Match} | {kind: 'scope'; line: number; match: Match} | {kind: 'wait'};

export const ENTER_WAIT_MS = 10_000;

const opening = (line: number, match: Match, typed: string): EnterResult => {
  if (scopeOf(match, typed)) return {kind: 'scope', line, match};
  return opensDirectly(match.destinationUrl) ? {kind: 'navigate', url: match.destinationUrl} : {kind: 'open', line, match};
};

/** What Enter opens (7.6, steps 1 to 6). `wait` means the browser has not answered for this text yet. */
export function enterPress(state: EnterState): EnterResult {
  const text = queryText(state.text);
  if (!text) return state.selectedTopSite?.destinationUrl ? {kind: 'navigate', url: state.selectedTopSite.destinationUrl} : {kind: 'nothing'};
  if (state.keyboardRow !== undefined && state.rows[state.keyboardRow]) return opening(state.keyboardRow, state.rows[state.keyboardRow]!, state.text);
  const address = directAddress(state.text);
  if (address) {
    if (/^https?:/i.test(state.text.trim()) || isInternal(state.text) || address.startsWith('http:')) return {kind: 'navigate', url: address};
    if (state.answeredFor !== text && state.canWaitForAddress) return {kind: 'wait'};
    const destination = URL.parse(address);
    const known = state.answeredFor === text && state.rows.find(row => {
      if (row.isSearchType || !row.destinationUrl) return false;
      const saved = URL.parse(row.destinationUrl);
      return saved && /^https?:$/.test(saved.protocol) && saved.host === destination?.host &&
        saved.pathname === destination.pathname && saved.search === destination.search && saved.hash === destination.hash;
    });
    return {kind: 'navigate', url: known && known.destinationUrl?.startsWith('http:') ? known.destinationUrl : address};
  }
  if (state.answeredFor !== text) return {kind: 'wait'};
  const answered = state.rows.map((match, line) => ({match, line})).filter(({match}) => match.type !== OPTIMISTIC);
  const exactSearch = state.isCompletionRemoved ? answered.find(({match}) => match.isSearchType && (match.fillIntoEdit ?? match.contents) === text) : undefined;
  const firstInternal = isInternal(text) ? answered.find(({match}) => match.destinationUrl !== undefined && isInternal(match.destinationUrl)) : undefined;
  const chosen = exactSearch ?? (isInternal(text) ? firstInternal : answered[0]);
  return chosen ? opening(chosen.line, chosen.match, state.text) : {kind: 'nothing'};
}
