// Pure schedule formatting, quick presets, and routine creation payload
// for `suggest_followup_routine` inline chat cards. No DOM.
import {ruleOf} from '../../settings/pages/schedule.ts';
import {t} from '../../strings/t.ts';
export {
  FOLLOWUP_TOOL_NAME,
  followupSearchText,
  followupSuggestionOf,
  isFollowupSuggestionStep,
  type FollowupPermissionMode,
  type FollowupSuggestion,
} from './followup-step.ts';
import type {FollowupPermissionMode} from './followup-step.ts';

export type QuickTimePreset = {
  id: 'tomorrow' | 'two-days' | 'next-week';
  label: string;
  at: Date;
};

const PAST_GRACE_MS = 30_000;

/** Whether a candidate run time is already in the past (or too close to now to schedule cleanly). */
export function isPastTime(at: Date, now = new Date()): boolean {
  return !Number.isFinite(at.getTime()) || at.getTime() <= now.getTime() + PAST_GRACE_MS;
}

function atLocalMorning(now: Date, daysAhead: number, hour = 9, minute = 0): Date {
  const target = new Date(now.getFullYear(), now.getMonth(), now.getDate() + daysAhead, hour, minute, 0, 0);
  return target;
}

/** Three calm one-tap rescheduling presets relative to `now` in local wall-clock time. */
export function quickTimePresets(now = new Date()): readonly QuickTimePreset[] {
  return [
    {id: 'tomorrow', label: t('Tomorrow 9 AM'), at: atLocalMorning(now, 1)},
    {id: 'two-days', label: t('In 2 days'), at: atLocalMorning(now, 2)},
    {id: 'next-week', label: t('Next week'), at: atLocalMorning(now, 7)},
  ];
}

/** Fallback future run time when opening an older chat whose original suggestion timestamp has passed. */
export function defaultFutureRunAt(now = new Date()): Date {
  return atLocalMorning(now, 1);
}

/** Human-friendly date and time, e.g. "Tomorrow at 9:00 AM" or "Thu, Dec 11 at 9:00 AM". */
export function formatFollowupDateTime(at: Date, now = new Date(), locale?: string): string {
  const timeText = at.toLocaleTimeString(locale, {hour: 'numeric', minute: '2-digit'});
  const dayStart = (value: Date) => new Date(value.getFullYear(), value.getMonth(), value.getDate()).getTime();
  const diffDays = Math.round((dayStart(at) - dayStart(now)) / 86_400_000);
  if (diffDays === 0) return t('Today at {1}', timeText);
  if (diffDays === 1) return t('Tomorrow at {1}', timeText);
  const dateText = at.toLocaleDateString(locale, {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    ...(at.getFullYear() !== now.getFullYear() ? {year: 'numeric'} : {}),
  });
  return t('{1} at {2}', dateText, timeText);
}

const pad2 = (value: number) => String(value).padStart(2, '0');

/** Formats a Date for `<input type="datetime-local">` in local wall-clock time (`YYYY-MM-DDTHH:mm`). */
export function toDateTimeLocalValue(at: Date): string {
  return `${at.getFullYear()}-${pad2(at.getMonth() + 1)}-${pad2(at.getDate())}T${pad2(at.getHours())}:${pad2(at.getMinutes())}`;
}

/** Parses `<input type="datetime-local">` (`YYYY-MM-DDTHH:mm`) as local wall-clock time. */
export function fromDateTimeLocalValue(value: string): Date | undefined {
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/.exec(value.trim());
  if (!match) return undefined;
  const [, year, month, day, hour, minute] = match;
  const parsed = new Date(Number(year), Number(month) - 1, Number(day), Number(hour), Number(minute), 0, 0);
  if (
    !Number.isFinite(parsed.getTime())
    || parsed.getFullYear() !== Number(year)
    || parsed.getMonth() !== Number(month) - 1
    || parsed.getDate() !== Number(day)
  ) {
    return undefined;
  }
  return parsed;
}

/** Whether two timestamps land on the same local minute (for highlighting matching quick-pick pills). */
export function isSameMinute(a: Date, b: Date): boolean {
  return Math.floor(a.getTime() / 60_000) === Math.floor(b.getTime() / 60_000);
}

/** One-time RRULE string accepted by Aux's daemon routine scheduler and sync codec. */
export function followupRRule(at: Date): string {
  return ruleOf({repeat: 'once', at});
}

/** Ensures the prompt includes the reference URL when one was supplied separately and not already present. */
export function promptWithReferenceUrl(prompt: string, url?: string): string {
  const cleanPrompt = prompt.trim();
  const cleanUrl = url?.trim();
  if (!cleanUrl || cleanPrompt.includes(cleanUrl)) return cleanPrompt;
  return `${cleanPrompt}\n\nReference URL: ${cleanUrl}`;
}

export type FollowupRoutineSessionContext = {
  projectId?: string | null;
  model?: {provider?: string; modelId?: string; thinkingLevel?: string; fastMode?: boolean} | null;
  permissionMode?: FollowupPermissionMode | null;
  browserBinding?: {profileId?: string; browserMode?: string} | null;
};

/** Builds a schema-valid `routines.create` payload for a one-time standalone follow-up routine. */
export function buildFollowupRoutineInput(params: {
  accountId: number;
  title: string;
  prompt: string;
  runAt: Date;
  permissionMode?: FollowupPermissionMode;
  session?: FollowupRoutineSessionContext;
  fallbackProfileId?: string;
}) {
  const {accountId, title, prompt, runAt, permissionMode, session, fallbackProfileId} = params;
  const cleanTitle = title.trim();
  const cleanPrompt = prompt.trim();
  const profileId = session?.browserBinding?.profileId || fallbackProfileId;
  const browserMode = session?.browserBinding?.browserMode === 'incognito' ? 'incognito' as const : 'default' as const;
  const rawModel = session?.model;
  const model = rawModel?.provider && rawModel?.modelId
    ? {
      provider: rawModel.provider,
      modelId: rawModel.modelId,
      thinkingLevel: rawModel.thinkingLevel ?? 'medium',
      fastMode: Boolean(rawModel.fastMode),
    }
    : undefined;
  const resolvedMode = permissionMode ?? session?.permissionMode ?? 'guard';
  return {
    accountId,
    environment: 'device' as const,
    type: 'standalone' as const,
    name: cleanTitle,
    prompt: cleanPrompt,
    rrule: followupRRule(runAt),
    projectId: session?.projectId ?? null,
    ...(profileId ? {browserBinding: {profileId, browserMode}} : {}),
    sessionConfig: {
      ...(model ? {model} : {}),
      permissionMode: resolvedMode,
      notificationsEnabled: true,
    },
  };
}
