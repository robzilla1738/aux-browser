// A message compared across models (the model menu's Compare, the daemon's `sessions.compare`): the group's chats as the
// compare view shows them, without a screen.
import type {Session} from '../session/store.ts';
import type {ComparedFailure} from '../session/store.ts';
import {recordedCost} from '../composer/context-meter.ts';
import type {Message} from '../messages.ts';
import type {Row} from '../rows.ts';
import {opener} from '../view/turns.ts';
import {t} from '../../strings/t.ts';

/** One of a group's chats, as `sessions.compareGroup` gives it: a list row with its compare place and branch. */
export type ComparedChat = {id: string; status: string; model?: {provider: string; modelId: string}; trigger: {compare: {id: string; index: number; plans?: boolean}}; branch?: string | null};

/** The group a chat was sent in, where it was one of several. */
export const compareGroupOf = (session: Pick<Session, 'trigger'> | undefined): string | undefined => session?.trigger?.compare?.id;

/** A column's state, by the chat's status and whether its run streams: working, waiting on the person, failed, stopped or done. */
export type ColumnState = 'working' | 'waiting' | 'failed' | 'stopped' | 'done';
export function columnState(status: string | undefined, isStreaming: boolean): ColumnState {
  if (status === 'suspended') return 'waiting';
  if (isStreaming || status === 'running') return 'working';
  if (status === 'errored' || status === 'aborted') return 'failed';
  return status === 'interrupted' ? 'stopped' : 'done';
}
export const STATE_WORDS: Readonly<Record<ColumnState, string>> = {working: t('Working'), waiting: t('Needs you'), failed: t('Failed'), stopped: t('Stopped'), done: t('Done')};

/** How long the chat has worked on the message: from it to the chat's last message, or to now while it works. */
export function workedMs(messages: readonly Message[], isWorking: boolean, now: number): number | undefined {
  const started = messages.find(message => message.role === 'user')?.timestamp;
  if (started === undefined) return undefined;
  return (isWorking ? now : (messages.at(-1)?.timestamp ?? started)) - started;
}

const usd = new Intl.NumberFormat(undefined, {style: 'currency', currency: 'USD', minimumFractionDigits: 2, maximumFractionDigits: 4});
/** What the chat cost, as the context meter counts it: the provider's charge, else the catalog's estimate (`~`). Nothing
 * when nothing was priced. */
export function costLabel(messages: readonly Message[]): string | undefined {
  const cost = recordedCost(messages);
  if (cost.apiReported !== undefined) return usd.format(cost.apiReported + cost.apiEstimated);
  const estimate = cost.apiEstimated + (cost.cliEstimated ?? 0);
  return estimate > 0 ? `~${usd.format(estimate)}` : undefined;
}

/** The message the group was sent: the first chat's first message, as its row shows it. */
export const promptOf = (rows: readonly Row[]): string | undefined => {
  const first = rows.find(row => row.type === 'user-message');
  return first?.type === 'user-message' ? first.text : undefined;
};
/** A column's rows: the message every column shares is shown once, over them all. The column's reply to it still opens
 * its turn from when the message was sent, as in the chat itself, so its fold says how long the model worked. */
export const answerRows = (rows: readonly Row[]): readonly Row[] => {
  const first = rows.findIndex(row => row.type === 'user-message');
  const prompt = rows[first];
  if (prompt?.type !== 'user-message') return rows;
  const rest = rows.slice(first + 1);
  const next = rest.findIndex(opener);
  const reply = rest.slice(0, next < 0 ? undefined : next).findIndex(row => row.type === 'assistant-activity');
  return [...rows.slice(0, first), ...rest.map((row, index) => index === reply ? {...row, startedAt: prompt.timestamp, opensTurn: true as const} : row)];
};

/** Branches are worth a line only where the chats are on different ones (each its own worktree). */
export const showsBranches = (chats: readonly ComparedChat[]): boolean => new Set(chats.map(chat => chat.branch ?? '')).size > 1;

/** The models a send could not start, kept for the group's view the page goes to next (the same document). */
const failures = new Map<string, readonly ComparedFailure[]>();
export const rememberFailures = (groupId: string, failed: readonly ComparedFailure[]) => void (failed.length ? failures.set(groupId, failed) : undefined);
export function takeFailures(groupId: string): readonly ComparedFailure[] {
  const failed = failures.get(groupId) ?? [];
  failures.delete(groupId);
  return failed;
}
