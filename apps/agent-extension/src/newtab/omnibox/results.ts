import {isInternal, queryText, shownAddress} from './address.ts';
import {arranged} from './arrange.ts';
import {OPTIMISTIC, optimisticRow, rowKey, rowWords, WHAT_YOU_TYPED, type Match} from './match.ts';
import {scopeRow} from './scopes.ts';

export type Answer = {input: string; matches: readonly Match[]};
export type Field = {text: string; hasScope: boolean};
export type Decision = {kind: 'drop'} | {kind: 'skip'} | {kind: 'show'; rows: Match[]} | {kind: 'hold'; rows: Match[]; ms: number};

const SAME_FIRST_HOLD_MS = 8;
const OTHER_FIRST_HOLD_MS = 32;

const isInternalUrl = (url: string | undefined) => url !== undefined && isInternal(url);
const sameMatch = (a: Match, b: Match) => a === b || JSON.stringify(a) === JSON.stringify(b);

/** The rows of an answer as they are listed: only matches with words to show (a row is never an icon alone), and for
 * an internal address only those that lead to internal pages, shown as aux://. */
export function listed(answer: Answer, field: Field): Match[] {
  const matches = answer.matches.filter(match => rowWords(match)[0] !== '');
  // In a scope the browser's list is the scope's own; outside one the page arranges it (7.2a).
  if (!isInternal(field.text)) return field.hasScope ? matches : arranged(matches, queryText(field.text));
  return matches
    .filter(match => isInternalUrl(match.destinationUrl))
    .map(match => ({...match, ...(match.contents ? {contents: shownAddress(match.contents)} : {}), ...(match.fillIntoEdit ? {fillIntoEdit: shownAddress(match.fillIntoEdit)} : {})}));
}

export function withOptimistic(showing: readonly Match[], field: Field): Match[] {
  const text = queryText(field.text);
  if (!text || field.hasScope || isInternal(text)) return [...showing];
  const isTypedRow = (row: Match) => row.type === OPTIMISTIC || row.type === WHAT_YOU_TYPED;
  const at = showing.findIndex(isTypedRow);
  if (at < 0) return showing.length ? [...showing] : [optimisticRow(text)];
  return showing.map((row, index) => (index === at ? optimisticRow(text, row.description || undefined) : row));
}

/** `next` in the order `before` shows the same items: each item still there keeps its place against the others still
 * there, and what is new follows them in `next`'s own order. */
export function steadied<Item>(before: readonly Item[], next: readonly Item[], keyOf: (item: Item) => string): Item[] {
  const was = new Map(before.map((item, index) => [keyOf(item), index]));
  const kept = next.filter(item => was.has(keyOf(item))).sort((a, b) => was.get(keyOf(a))! - was.get(keyOf(b))!);
  return [...kept, ...next.filter(item => !was.has(keyOf(item)))];
}

/** What makes a row the same result from one answer to the next while its words change under the typing: the typed
 * text's own row is one row, a page is its address and a search is its words. */
const resultKey = (row: Match): string =>
  row.type === OPTIMISTIC || row.type === WHAT_YOU_TYPED ? 'typed' : row.isSearchType ? `search\n${(row.contents ?? '').trim().toLowerCase()}` : `page\n${row.destinationUrl ?? rowKey(row)}`;

/** The list's parts as arranged (7.2a): the scopes, the first row, the person's own pages, then the searches. */
const partOf = (row: Match, isFirst: boolean) => (scopeRow(row) ? 'scope' : isFirst ? 'first' : row.isSearchType ? 'search' : 'page');

export function steady(showing: readonly Match[], rows: readonly Match[]): Match[] {
  const firstAt = rows.findIndex(row => !scopeRow(row));
  const parts: {part: string; rows: Match[]}[] = [];
  rows.forEach((row, index) => {
    const part = partOf(row, index === firstAt);
    if (parts.at(-1)?.part === part) parts.at(-1)!.rows.push(row);
    else parts.push({part, rows: [row]});
  });
  return parts.flatMap(({part, rows: those}) => (part === 'page' || part === 'search' ? steadied(showing, those, resultKey) : those));
}

/** What to do with an answer, given what is showing. */
export function decide(showing: readonly Match[], answer: Answer, field: Field): Decision {
  const text = queryText(field.text);
  // An answer for text no longer in the field; and, with the field empty, the field's own completion row
  // is not listed (top sites are).
  if (answer.input !== text || (!text && !field.hasScope)) return {kind: 'drop'};
  const rows = field.hasScope || isInternal(text) ? listed(answer, field) : steady(showing, listed(answer, field));
  const [first, showingFirst] = [rows[0] && rowKey(rows[0]), showing[0] && rowKey(showing[0])];
  const isSameFirst = first !== undefined && first === showingFirst;
  const isSameRows = rows.length === showing.length && rows.every((row, index) => sameMatch(row, showing[index]!));
  if (isSameRows) return {kind: 'skip'};
  if (rows.length < showing.length) return {kind: 'hold', rows, ms: isSameFirst ? SAME_FIRST_HOLD_MS : OTHER_FIRST_HOLD_MS};
  return {kind: 'show', rows};
}

/** The rows to draw, keeping the object of every row that did not change, so its component is not drawn again. */
export function sharing(before: readonly Match[], rows: readonly Match[]): Match[] {
  const known = new Map(before.map(row => [rowKey(row), row]));
  return rows.map(row => {
    const same = known.get(rowKey(row));
    return same && sameMatch(same, row) ? same : row;
  });
}

/** The next selection for ↓ or ↑: after the last row no row, then the first; the same upward. */
export function stepped(selected: number | undefined, count: number, direction: 1 | -1): number | undefined {
  if (!count) return undefined;
  if (selected === undefined) return direction === 1 ? 0 : count - 1;
  const next = selected + direction;
  return next < 0 || next >= count ? undefined : next;
}

/** Where the selection lands after the selected row is deleted: the row that took its place, else the last, else none. */
export const afterDelete = (selected: number, countAfter: number): number | undefined => (countAfter === 0 ? undefined : Math.min(selected, countAfter - 1));
