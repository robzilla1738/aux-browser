// A routine's proactive triggers (`routines.getTriggers`, `routines.setTriggers`): a webhook, a file watch, git events
// and channel delivery. Every `.min(1)` field the daemon checks is left out when empty, and a sub-trigger that is off
// without its required fields is sent as null, so a save is never refused for a blank field.
import {t} from '../../strings/t.ts';

export type Platform = 'slack' | 'telegram' | 'discord';
export type GitEvent = 'commit' | 'branch' | 'merge';
export type ChannelDelivery = {enabled: boolean; connectionId: string; transportThreadId: string; transportChannelId?: string; platform?: Platform};
export type Triggers = {
  routineId: string;
  webhook: {enabled: boolean; secret: string | null; url: string};
  fileWatch: {enabled: boolean; cwd: string; patterns: string[]; debounceMs: number} | null;
  gitEvent: {enabled: boolean; cwd: string; events: GitEvent[]; pollIntervalMs: number} | null;
  channelDelivery: ChannelDelivery | null;
};

export type ChannelDraft = {enabled: boolean; connectionId: string; threadId: string; channelId: string; platform: Platform | ''};
export type Draft = {
  webhook: boolean;
  fileWatch: {enabled: boolean; cwd: string; patterns: string; debounceMs: string};
  gitEvent: {enabled: boolean; cwd: string; events: GitEvent[]; pollSeconds: string};
  channel: ChannelDraft;
};

export const GIT_EVENTS: readonly GitEvent[] = ['commit', 'branch', 'merge'];
export const DEBOUNCE_MS = {min: 50, max: 300_000, fallback: 1500};
export const POLL_MS = {min: 250, max: 3_600_000};
const PLATFORMS: readonly string[] = ['slack', 'telegram', 'discord'];

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

/** The daemon's reply, or null for one from before triggers (a stand-in's null, anything without a webhook). */
export const triggersOf = (value: unknown): Triggers | null => (isObject(value) && isObject(value.webhook) && typeof value.webhook.url === 'string' ? (value as Triggers) : null);

export const channelDraftOf = (delivery: ChannelDelivery | null): ChannelDraft => ({
  enabled: delivery?.enabled ?? false,
  connectionId: delivery?.connectionId ?? '',
  threadId: delivery?.transportThreadId ?? '',
  channelId: delivery?.transportChannelId ?? '',
  platform: delivery?.platform ?? '',
});

export const draftOf = (triggers: Triggers): Draft => ({
  webhook: triggers.webhook.enabled,
  fileWatch: {enabled: triggers.fileWatch?.enabled ?? false, cwd: triggers.fileWatch?.cwd ?? '', patterns: (triggers.fileWatch?.patterns ?? []).join(', '), debounceMs: String(triggers.fileWatch?.debounceMs ?? DEBOUNCE_MS.fallback)},
  gitEvent: {enabled: triggers.gitEvent?.enabled ?? false, cwd: triggers.gitEvent?.cwd ?? '', events: triggers.gitEvent?.events ?? ['commit'], pollSeconds: triggers.gitEvent ? String(triggers.gitEvent.pollIntervalMs / 1000) : ''},
  channel: channelDraftOf(triggers.channelDelivery),
});

/** Globs typed with commas or one a line. */
export const patternsOf = (text: string): string[] => text.split(/[,\n]/).map(each => each.trim()).filter(Boolean);

/** A whole number of milliseconds within bounds, nothing for an empty field (the daemon's default), NaN for one out of them. */
const msOf = (text: string, bounds: {min: number; max: number}, scale = 1): number | undefined => {
  if (!text.trim()) return undefined;
  const value = Math.round(Number(text.trim()) * scale);
  return Number.isInteger(value) && value >= bounds.min && value <= bounds.max ? value : NaN;
};
const debounceOf = (draft: Draft) => msOf(draft.fileWatch.debounceMs, DEBOUNCE_MS);
const pollOf = (draft: Draft) => msOf(draft.gitEvent.pollSeconds, POLL_MS, 1000);

/** Channel delivery as the daemon takes it, shared with the heartbeat: null when it has no connection and thread. */
export function channelDeliveryInput(draft: ChannelDraft): ChannelDelivery | null {
  const connectionId = draft.connectionId.trim();
  const transportThreadId = draft.threadId.trim();
  const transportChannelId = draft.channelId.trim();
  if (!connectionId || !transportThreadId) return null;
  return {enabled: draft.enabled, connectionId, transportThreadId, ...(transportChannelId ? {transportChannelId} : {}), ...(draft.platform ? {platform: draft.platform} : {})};
}

export const whyChannelNotValid = (draft: ChannelDraft): string | undefined =>
  !draft.enabled ? undefined : !draft.connectionId.trim() ? t('Choose a channel connection.') : !draft.threadId.trim() ? t('Enter a thread or chat ID.') : draft.platform && !PLATFORMS.includes(draft.platform) ? t('Choose a platform.') : undefined;

export function whyNotValid(draft: Draft): string | undefined {
  const {fileWatch, gitEvent} = draft;
  if (fileWatch.enabled && !fileWatch.cwd.trim()) return t('Enter the folder to watch.');
  if (Number.isNaN(debounceOf(draft))) return t('Debounce must be a whole number from {1} to {2} ms.', DEBOUNCE_MS.min, DEBOUNCE_MS.max);
  if (gitEvent.enabled && !gitEvent.cwd.trim()) return t('Enter the repository path.');
  if (gitEvent.enabled && !gitEvent.events.length) return t('Choose at least one git event.');
  if (Number.isNaN(pollOf(draft))) return t('Poll interval must be from {1} to {2} seconds.', POLL_MS.min / 1000, POLL_MS.max / 1000);
  return whyChannelNotValid(draft.channel);
}

export function triggersInput(accountId: unknown, routineId: string, draft: Draft) {
  const {fileWatch, gitEvent} = draft;
  const watchCwd = fileWatch.cwd.trim();
  const gitCwd = gitEvent.cwd.trim();
  const debounceMs = debounceOf(draft);
  const pollIntervalMs = pollOf(draft);
  return {
    accountId,
    routineId,
    webhook: {enabled: draft.webhook},
    fileWatch: watchCwd ? {enabled: fileWatch.enabled, cwd: watchCwd, patterns: patternsOf(fileWatch.patterns), ...(debounceMs === undefined ? {} : {debounceMs})} : null,
    gitEvent: gitCwd && gitEvent.events.length ? {enabled: gitEvent.enabled, cwd: gitCwd, events: GIT_EVENTS.filter(event => gitEvent.events.includes(event)), ...(pollIntervalMs === undefined ? {} : {pollIntervalMs})} : null,
    channelDelivery: channelDeliveryInput(draft.channel),
  };
}

export const isDirty = (draft: Draft, saved: Triggers): boolean => JSON.stringify(draft) !== JSON.stringify(draftOf(saved));

/** How many triggers are on, for the card's summary. */
export const activeCount = (triggers: Triggers): number =>
  [triggers.webhook.enabled, triggers.fileWatch?.enabled, triggers.gitEvent?.enabled, triggers.channelDelivery?.enabled].filter(Boolean).length;

export const MASK = '••••••••••••••••';
