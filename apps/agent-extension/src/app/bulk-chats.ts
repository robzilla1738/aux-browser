import {t} from '../strings/t.ts';
import {titleMarks, type ChatItem} from './chat-row.ts';

export type Bulk = 'archive' | 'restore' | 'delete';
export const PROCEDURE: Record<Bulk, string> = {archive: 'sessions.archive', restore: 'sessions.unarchive', delete: 'sessions.delete'};

export type Held = {ids: ReadonlySet<string>; running: number; remote: number};
/** The chats an archive asks about before it goes: one still running (the row's Running pill) and one started from
 * Remote Control (its Remote badge). A chat that is both counts as each, and once among the ids. */
export function heldBack(chats: readonly ChatItem[]): Held {
  const running = chats.filter(chat => chat.status === 'running');
  const remote = chats.filter(chat => titleMarks(chat).isRemote);
  return {ids: new Set([...running, ...remote].map(chat => chat.id)), running: running.length, remote: remote.length};
}

/** How many are running and how many are from Remote Control, a sentence each. */
const heldWords = ({running, remote}: Pick<Held, 'running' | 'remote'>): string[] => [
  ...(running === 1 ? [t('1 selected chat is still running.')] : running ? [t('{1} selected chats are still running.', running)] : []),
  ...(remote === 1 ? [t('1 selected chat was started from Remote Control.')] : remote ? [t('{1} selected chats were started from Remote Control.', remote)] : []),
];

/** Archiving asks only when a chosen chat is held back: the others can go without them, or all can go. */
export function archiveQuestion(chats: readonly ChatItem[]): {title: string; description: string; others: ChatItem[]} | undefined {
  const held = heldBack(chats);
  if (!held.ids.size) return undefined;
  return {title: chats.length === 1 ? t('Archive chat?') : t('Archive {1} chats?', chats.length), description: heldWords(held).join(' '), others: chats.filter(chat => !held.ids.has(chat.id))};
}

/** Whether a deletion here waits to reach the other Macs: an Aux account whose Chats sync is off or paused (accounts-sync.md
 * 6.0b), which the question then says. */
export async function deletedLater(env: {accountId: string; daemon: {query(path: string, input?: object): Promise<unknown>}}) {
  const accountId = Number(env.accountId);
  const [account, overview] = await Promise.all([env.daemon.query('accounts.get', {accountId}), env.daemon.query('sync.overview', {accountId})]).catch(() => []);
  return (account as {mode?: string} | undefined)?.mode === 'cloud' && (overview as {progress?: {chats?: {status?: string}}} | undefined)?.progress?.chats?.status === 'off';
}
/** The sentence that says so. */
export const laterWords = (count: number) => count === 1 ? t('It’s also deleted from your other Macs when Chats sync is back on.') : t('They’re also deleted from your other Macs when Chats sync is back on.');

/** Deleting always asks, and says too which of the chats are running or from Remote Control, and when the deletion reaches
 * the other Macs only once Chats sync is on again (`later`). */
export const deleteQuestion = (count: number, held: Pick<Held, 'running' | 'remote'> = {running: 0, remote: 0}, later = false) => ({
  title: count === 1 ? t('Delete chat?') : t('Delete {1} chats?', count),
  description: [count === 1 ? t('This will permanently delete this chat and its messages.') : t('This will permanently delete these chats and their messages.'), ...heldWords(held), ...later ? [laterWords(count)] : []].join(' '),
  action: t('Delete'),
});

const DONE: Record<Bulk, (count: number) => string> = {
  archive: count => (count === 1 ? t('Archived 1 chat') : t('Archived {1} chats', count)),
  restore: count => (count === 1 ? t('Restored 1 chat') : t('Restored {1} chats', count)),
  delete: count => (count === 1 ? t('Deleted 1 chat') : t('Deleted {1} chats', count)),
};
const FAILED: Record<Bulk, (count: number) => string> = {
  archive: count => (count === 1 ? t('Could not archive chat.') : t('Could not archive {1} chats.', count)),
  restore: count => (count === 1 ? t('Could not unarchive chat.') : t('Could not unarchive {1} chats.', count)),
  delete: count => (count === 1 ? t('Could not delete chat.') : t('Could not delete {1} chats.', count)),
};
/** One or two skipped chats are named; more are counted. */
const skippedWords = (titles: readonly string[]): string =>
  titles.length > 2 ? t('Skipped {1} chats that are running or from Remote Control.', titles.length) : t('Skipped {1}.', new Intl.ListFormat(undefined, {type: 'conjunction'}).format(titles.map(title => `“${title}”`)));

/** What is said once the requests are back: how many were done, with the chats left out on purpose, and how many could not be. */
export function outcomeWords(bulk: Bulk, outcome: {done: number; failed: number; skipped?: readonly string[]}): {success?: {title: string; description?: string}; failure?: string} {
  return {
    ...(outcome.done ? {success: {title: DONE[bulk](outcome.done), ...(outcome.skipped?.length ? {description: skippedWords(outcome.skipped)} : {})}} : {}),
    ...(outcome.failed ? {failure: FAILED[bulk](outcome.failed)} : {}),
  };
}
