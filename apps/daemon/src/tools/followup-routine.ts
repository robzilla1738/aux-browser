// `suggest_followup_routine`: proposes an interactive one-time follow-up Routine card in the chat.
// Purely non-mutating: validates and normalizes the proposal so the user can schedule, adjust, or dismiss it.
import {Type} from 'typebox';
import {FOLLOWUP_ROUTINE_TOOL, FOLLOWUP_ROUTINE_TOOL_NAME} from '../prompts/aux-tools.ts';
import {resolveOneTimeRunAt} from '../services/wall-time.ts';
import {text, type Tool} from './common.ts';

export type FollowupPermissionMode = 'read-only' | 'guard' | 'full-access';

export interface FollowupRoutineInput {
  title: string;
  prompt: string;
  runAt: string;
  reason: string;
  url?: string;
  spaceId?: string;
  permissionMode?: FollowupPermissionMode;
}

export interface FollowupRoutineDetails {
  kind: 'followup-routine-suggestion';
  title: string;
  prompt: string;
  runAt: string;
  timezone: string;
  reason: string;
  url?: string;
  spaceId?: string;
  permissionMode?: FollowupPermissionMode;
  suggestedAt: string;
}

const P = FOLLOWUP_ROUTINE_TOOL.params;
const MAX_TITLE = 140;
const MAX_PROMPT = 20_000;
const MAX_REASON = 240;
const MIN_LEAD_MS = 30_000;

function formatInZone(date: Date, timeZone: string): string {
  try {
    return new Intl.DateTimeFormat('en-US', {
      timeZone,
      weekday: 'short',
      month: 'short',
      day: 'numeric',
      year: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
    }).format(date);
  } catch {
    return date.toISOString();
  }
}

function validateOptionalUrl(raw: string | undefined): string | undefined {
  const trimmed = raw?.trim();
  if (!trimmed) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error('url must be a valid http or https URL.');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('url must use http or https.');
  }
  return parsed.href;
}

export function createFollowupRoutineTool(options: {timeZone?: () => string | undefined; now?: () => number} = {}): Tool<FollowupRoutineInput> {
  const now = options.now ?? Date.now;
  return {
    name: FOLLOWUP_ROUTINE_TOOL_NAME,
    label: 'Suggest follow-up routine',
    description: FOLLOWUP_ROUTINE_TOOL.description,
    parameters: Type.Object({
      title: Type.String({minLength: 1, maxLength: MAX_TITLE, description: P.title}),
      prompt: Type.String({minLength: 1, maxLength: MAX_PROMPT, description: P.prompt}),
      runAt: Type.String({minLength: 1, maxLength: 64, description: P.runAt}),
      reason: Type.String({minLength: 1, maxLength: MAX_REASON, description: P.reason}),
      url: Type.Optional(Type.String({maxLength: 2048, description: P.url})),
      spaceId: Type.Optional(Type.String({maxLength: 128, description: P.spaceId})),
      permissionMode: Type.Optional(Type.Union([
        Type.Literal('read-only'),
        Type.Literal('guard'),
        Type.Literal('full-access'),
      ], {description: P.permissionMode})),
    }) as never,
    async execute(_toolCallId, input) {
      const title = input.title.trim();
      const prompt = input.prompt.trim();
      const reason = input.reason.trim();
      if (!title) throw new Error('title is required.');
      if (!prompt) throw new Error('prompt is required.');
      if (!reason) throw new Error('reason is required.');
      const url = validateOptionalUrl(input.url);
      const spaceId = input.spaceId?.trim() || undefined;
      const permissionMode = input.permissionMode;
      const timezone = options.timeZone?.()?.trim() || 'UTC';
      const currentMs = now();
      const scheduled = resolveOneTimeRunAt(input.runAt, timezone);
      if (scheduled.getTime() <= currentMs + MIN_LEAD_MS) {
        const currentLabel = formatInZone(new Date(currentMs), timezone);
        throw new Error(`runAt must be in the future (current time in ${timezone} is ${currentLabel}). Pass a future ISO date/time.`);
      }
      const runAt = scheduled.toISOString();
      const details: FollowupRoutineDetails = {
        kind: 'followup-routine-suggestion',
        title,
        prompt,
        runAt,
        timezone,
        reason,
        ...(url ? {url} : {}),
        ...(spaceId ? {spaceId} : {}),
        ...(permissionMode ? {permissionMode} : {}),
        suggestedAt: new Date(currentMs).toISOString(),
      };
      return text(
        `Follow-up routine card shown for "${title}" on ${formatInZone(scheduled, timezone)} (${timezone}). Nothing has been scheduled yet; the user can confirm, adjust the time, or dismiss it on the card.`,
        details as unknown as Record<string, unknown>,
      );
    },
  };
}
