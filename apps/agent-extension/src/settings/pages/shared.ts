import type {CollectionDocument, CollectionItem, CollectionKind} from '../../../../shared/collection.ts';
import {plainMessage} from '../toasts.ts';
import {t, uiLanguage} from '../../strings/t.ts';

/** `held`: why the service refused this Mac's latest changes to the link, until they change. `keptBy`: the Mac that keeps the
 * link up to date, when it's another one (its name, when known). `followers`, `opens` and `recentOpens` (the last 7 days):
 * the link's reach, as the service counts it for its owner (opens of its page, shown as views); null while it doesn't count. */
export type SharedRow = {id: string; url: string; kind: CollectionKind; title: string; icon: string; itemCount: number; updatedAt: string; live: boolean; sourceHere: boolean | null;
  held: string | null; keptBy: {name: string | null} | null; followers: number | null; opens: number | null; recentOpens: number | null};
export type FollowingRow = {id: string; collectionId: string; url: string; title: string; icon: string; kind: CollectionKind; target: {kind: 'space' | 'folder'; spaceName: string | null}; updatedAt: string; state: 'following' | 'stopped'};
export type SharedList = {signedIn: boolean; shared: SharedRow[]; following: FollowingRow[]};
export type Preview = {id: string; url: string; revision: number; updatedAt: string; document: CollectionDocument; itemCount: number; following: string | null};
export type Added = {spaceId: string; entryId?: string; followingId?: string};

const KINDS: Record<CollectionKind, string> = {space: t('Space'), folder: t('Folder'), tabs: t('Tabs')};
export const kindOf = (kind: CollectionKind) => KINDS[kind];
export const links = (count: number) => (count === 1 ? t('1 link') : t('{1} links', count));
const number = (count: number) => new Intl.NumberFormat(uiLanguage()).format(count);
export const followers = (count: number) => (count === 1 ? t('1 follower') : t('{1} followers', number(count)));
export const views = (count: number) => (count === 1 ? t('1 view') : t('{1} views', number(count)));
/** The row menu's line on a link's recent reach. */
export const recentViews = (count: number) =>
  count === 0 ? t('No views in the last 7 days') : count === 1 ? t('1 view in the last 7 days') : t('{1} views in the last 7 days', number(count));

/** "2 minutes ago", "yesterday", in the reader's language. */
export function ago(iso: string, now: number): string {
  const at = Date.parse(iso);
  if (Number.isNaN(at)) return '';
  // A time ahead of this Mac's clock (another Mac's, or the service's) is now.
  const seconds = Math.min(0, Math.round((at - now) / 1000)), size = Math.abs(seconds);
  const [value, unit]: [number, Intl.RelativeTimeFormatUnit] = size < 60 ? [0, 'second'] : size < 3600 ? [Math.round(seconds / 60), 'minute'] : size < 86_400 ? [Math.round(seconds / 3600), 'hour'] : size < 30 * 86_400 ? [Math.round(seconds / 86_400), 'day'] : [Math.round(seconds / (30 * 86_400)), 'month'];
  return new Intl.RelativeTimeFormat(uiLanguage(), {numeric: 'auto'}).format(value, unit);
}

/** Who keeps a link up to date, when it's another Mac: by its name, or as another Mac. */
export const keptByText = (keptBy: {name: string | null}) => (keptBy.name ? t('Kept up to date by {1}', keptBy.name) : t('Kept up to date by another Mac'));

/** The line under a collection the account shares: "Space · 12 links · 3 followers · 40 views · Updated 2 minutes ago", and
 * that its source isn't here or that another Mac keeps it up to date. A count of none says nothing, so a new link's line
 * stays as it was until someone follows or opens it. */
export function describeShared(row: SharedRow, now: number): string {
  const when = ago(row.updatedAt, now);
  const parts = [kindOf(row.kind), links(row.itemCount)];
  if (row.followers) parts.push(followers(row.followers));
  if (row.opens) parts.push(views(row.opens));
  parts.push(row.live ? t('Updated {1}', when) : t('Shared {1}', when));
  if (row.live && row.keptBy) parts.push(keptByText(row.keptBy));
  else if (row.live && row.sourceHere === false) parts.push(t('Not on this Mac'));
  return parts.join(' · ');
}

/** The line under a followed collection: where it is and when it last changed, or that it is no longer shared. */
export function describeFollowing(row: FollowingRow, now: number): string {
  const where = row.target.kind === 'space' ? t('Space') : row.target.spaceName ? t('Folder in {1}', row.target.spaceName) : t('Folder');
  return [where, row.state === 'stopped' ? t('No longer shared') : t('Updated {1}', ago(row.updatedAt, now))].join(' · ');
}

export const stopQuestion = (title: string) => ({
  title: t('Stop sharing “{1}”?', title),
  description: t('The link stops working for everyone.'),
  action: t('Stop Sharing'),
});
export const unfollowQuestion = (title: string) => ({
  title: t('Stop following “{1}”?', title),
  description: t('Its links stay in your sidebar as your own, and the owner’s changes no longer arrive.'),
  action: t('Stop Following'),
});

/** The daemon's refusal of a share or a stop, in the reader's words. */
export function refusal(reason: string, message: string): string {
  switch (reason) {
    case 'signed-out': return t('Sign in to Aux to share.');
    case 'not-found': return t('This is no longer in the sidebar.');
    case 'empty': return t('There are no links to share here yet.');
    default: return message;
  }
}

/** A collection's own mark: a Space's emoji. A sidebar symbol (`glyph:…`) has no web form, and none is none. */
export const markOf = (icon: string) => (icon && !icon.startsWith('glyph:') ? icon : '');

/** Why a shared link can't be shown, from the daemon's refusal (its tRPC code). */
export function previewFailure(error: unknown): string {
  switch ((error as {code?: unknown})?.code) {
    case 'NOT_FOUND': return t('This link doesn’t lead to a shared collection.');
    case 'PRECONDITION_FAILED': return t('Its owner stopped sharing this.');
    case 'UNPROCESSABLE_CONTENT': return t('This shared collection can’t be read.');
    case 'SERVICE_UNAVAILABLE': return t('Couldn’t reach Aux. Check your connection and try again.');
    default: return plainMessage(error, t('Couldn’t reach Aux. Check your connection and try again.'));
  }
}

export type PreviewRow = {key: string; type: 'link' | 'folder'; title: string; url?: string; host?: string; count?: number; depth: number};

/** The first rows of a collection, pinned items first, each folder followed by its own first rows, for the Add dialog. */
export function previewRows(document: Pick<CollectionDocument, 'pinned' | 'items'>, limit = 8): {rows: PreviewRow[]; more: number} {
  const rows: PreviewRow[] = [];
  let total = 0;
  const countLinks = (items: CollectionItem[]): number => items.reduce((sum, item) => sum + (item.type === 'link' ? 1 : countLinks(item.children)), 0);
  const visit = (items: CollectionItem[], depth: number) => {
    for (const item of items) {
      total++;
      if (rows.length < limit) {
        if (item.type === 'link') {
          const host = URL.canParse(item.url) ? new URL(item.url).hostname.replace(/^www\./, '') : item.url;
          rows.push({key: item.key, type: 'link', title: item.title || host, url: item.url, host, depth});
        } else rows.push({key: item.key, type: 'folder', title: item.title || t('Untitled folder'), count: countLinks(item.children), depth});
      }
      if (item.type === 'folder') visit(item.children, depth + 1);
    }
  };
  visit([...document.pinned, ...document.items], 0);
  return {rows, more: total - rows.length};
}

/** What an add did, for its toast. */
export function addedSummary(title: string, destination: {kind: 'space'} | {kind: 'folder'; spaceName: string}, follow: boolean): string {
  const added = destination.kind === 'space' ? t('Added “{1}” as a new Space.', title) : t('Added “{1}” to {2}.', title, destination.spaceName);
  return follow ? `${added} ${t('The owner’s changes will appear here.')}` : added;
}
