import type {Match} from './match.ts';

export const SCOPE_IDS = ['bookmark', 'gemini', 'history', 'tabs'] as const;
export type ScopeId = (typeof SCOPE_IDS)[number];

/** The scope a keyword names: lower-cased, with `bookmarks` read as `bookmark`. */
export function scopeNamed(keyword: string | undefined): ScopeId | undefined {
  const name = keyword?.replace(/^@/, '').toLowerCase();
  return SCOPE_IDS.find(id => id === (name === 'bookmarks' ? 'bookmark' : name));
}

/** An `@` at the start or after a space, then letters, digits, `_` or `-`. */
const KEYWORD = /(?:^|\s)@([A-Za-z0-9_-]+)/;

/** A match that is a scope's row: the scope, and the name it shows. */
export function scopeRow(match: Match): {id: ScopeId; name: string} | undefined {
  const keyword = [match.contents, match.keywordChipHint, match.fillIntoEdit, match.a11yLabel, match.description].map(text => KEYWORD.exec(text ?? '')?.[1]).find(found => found !== undefined);
  const id = scopeNamed(keyword);
  if (!id) return undefined;
  const name = (match.description ?? '').replace(new RegExp(`^@${keyword} - | - @${keyword}$`, 'i'), '').trim();
  return !name || name.startsWith('@') || name.startsWith('Google Search') ? undefined : {id, name};
}

/** The scope a row starts. A keyword typed without `@` also counts when the row's chip hint is set and its fill text begins with it. */
export function scopeOf(match: Match, typed = ''): ScopeId | undefined {
  const row = scopeRow(match);
  if (row) return row.id;
  const word = /^\S+/.exec(typed.trim())?.[0].toLowerCase();
  const typedScope = word?.startsWith('@') ? undefined : scopeNamed(word);
  return typedScope && match.keywordChipHint && match.fillIntoEdit?.toLowerCase().startsWith(word!) ? typedScope : undefined;
}

/** A keyword followed by a space, with that scope's row in the list, starts the scope: the row, and the query left in the field. */
export function typedScope(text: string, rows: readonly Match[]): {line: number; query: string} | undefined {
  const [, keyword, query] = /^(@\S+) (.*)$/s.exec(text) ?? [];
  const scope = scopeNamed(keyword);
  const line = scope ? rows.findIndex(row => scopeOf(row) === scope) : -1;
  return line < 0 ? undefined : {line, query: query!};
}
