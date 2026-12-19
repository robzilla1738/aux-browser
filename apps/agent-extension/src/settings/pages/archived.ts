import type {PageDefinition} from '../search.ts';
import {plainText} from '../../chat/plain-text.ts';
import {t} from '../../strings/t.ts';

export const ARCHIVED: PageDefinition = {page: 'archived-chats', title: t('Archived chats'), sections: []};

export const PAGE_SIZE = 20;
const PREVIEW_CHARACTERS = 100;

/** A chat's preview item, as the page reads it (section 2). */
export type ChatPreview = {id: string; title: string; previewText?: string; updatedAt: string};

/** When a chat was last updated, short: "now", "5m", "2h", "3d", then weeks, months and years. */
export function shortAge(updatedAt: string, now: number): string {
  const minutes = Math.floor((now - Date.parse(updatedAt)) / 60_000);
  if (!(minutes >= 1)) return 'now';
  if (minutes < 60) return `${minutes}m`;
  if (minutes < 24 * 60) return `${Math.floor(minutes / 60)}h`;
  const days = Math.floor(minutes / (24 * 60));
  if (days < 7) return `${days}d`;
  if (days < 30) return `${Math.floor(days / 7)}w`;
  return days < 365 ? `${Math.floor(days / 30)}mo` : `${Math.floor(days / 365)}y`;
}

/** The page number in the address, from 1. */
export const pageNumber = (query: URLSearchParams): number => Math.max(1, Math.floor(Number(query.get('page'))) || 1);

/** One more than a page is asked for: the twenty-first only says a next page exists. */
export const requestFor = (accountId: number, page: number) => ({accountId, archived: 'only', cursor: (page - 1) * PAGE_SIZE, limit: PAGE_SIZE + 1});

export const pageOf = <Item,>(items: readonly Item[], page: number) => ({
  chats: items.slice(0, PAGE_SIZE),
  hasNext: items.length > PAGE_SIZE,
  /** An empty page past the first sends the address back to page 1. */
  goesToFirst: items.length === 0 && page > 1,
  showsControls: page > 1 || items.length > PAGE_SIZE,
});

/** A preview as plain text: Markdown's marks removed, cut at a hundred characters. */
export const plainPreview = (markdown: string): string => [...plainText(markdown)].slice(0, PREVIEW_CHARACTERS).join('');
