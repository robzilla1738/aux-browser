import type {StringName} from './strings.ts';

/** In ⌘1 to ⌘6 order. Other tools (Continue in Aux) comes last, so the first five keep their numbers. */
export const SCOPES = ['tabs', 'history', 'bookmarks', 'chats', 'actions', 'sessions'] as const;
/** Incognito omits history and chats so ⌘1–⌘3 match only private-safe categories. */
export const INCOGNITO_SCOPES = ['tabs', 'bookmarks', 'actions'] as const;
export type Scope = (typeof SCOPES)[number];

export const scopesFor = (incognito?: boolean): readonly Scope[] => (incognito ? INCOGNITO_SCOPES : SCOPES);

export const SCOPE_TITLES: Record<Scope, StringName> = {tabs: 'scopeTabs', history: 'sectionHistory', bookmarks: 'sectionBookmarks', chats: 'scopeChats', actions: 'scopeActions', sessions: 'scopeOtherTools'};

export const scopeShortcut = (scope: Scope, incognito?: boolean) => `⌘${scopesFor(incognito).indexOf(scope) + 1}`;

/** The scope ⌘ and a digit chooses, with no other modifier. */
export function scopeForKey(press: {key: string; metaKey: boolean; ctrlKey: boolean; altKey: boolean; shiftKey: boolean}, incognito?: boolean): Scope | undefined {
  if (!press.metaKey || press.ctrlKey || press.altKey || press.shiftKey || !/^[1-9]$/.test(press.key)) return undefined;
  return scopesFor(incognito)[Number(press.key) - 1];
}
