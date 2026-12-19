import type {Match} from './match.ts';

/** A match's address without its scheme: host, path, query and fragment, the path left out when it is "/". */
function withoutScheme(url: string | undefined): string | undefined {
  if (!url || !URL.canParse(url)) return undefined;
  const {host, pathname, search, hash} = new URL(url);
  return host ? `${host}${pathname === '/' ? '' : pathname}${search}${hash}` : undefined;
}

/**
 * The whole text the field would hold if the completion were accepted, or nothing. The candidates, in order:
 * what the browser says belongs in the field, the first match's fill text, its address without scheme, and
 * each of those without a leading "www."; the first that begins with exactly what was typed, and is longer.
 */
export function inlineCompletion(typed: string, browserText: string | undefined, first: Match | undefined): string | undefined {
  if (!typed) return undefined;
  const candidates = [browserText, first?.fillIntoEdit, withoutScheme(first?.destinationUrl)].filter(candidate => candidate !== undefined);
  return [...candidates, ...candidates.map(candidate => candidate.replace(/^www\./i, ''))].find(candidate => candidate.length > typed.length && candidate.startsWith(typed));
}

/** What a row chosen from the keyboard shows in the field, in place of what was typed. The browser sends "" for a fill
 * text a match does not have, which is no fill text. */
export const rowText = (typed: string, match: Match): string => match.fillIntoEdit || `${typed}${match.inlineAutocompletion ?? ''}`;

export type CompletionGate = {isFocused: boolean; isComposing: boolean; hasScope: boolean; selectedRow: number | undefined; isPrevented: boolean};

/** Completion is drawn only in a focused, single-line field with no row but the first selected, outside a scope and a composition. */
export const canComplete = (typed: string, gate: CompletionGate): boolean => gate.isFocused && !gate.isComposing && !gate.hasScope && !gate.isPrevented && !typed.includes('\n') && (gate.selectedRow === undefined || gate.selectedRow === 0);

/** Backspace at the end removed the completion: it stays off until the text grows. */
export const staysPrevented = (wasPrevented: boolean, before: string, after: string): boolean => wasPrevented && after.length <= before.length;
