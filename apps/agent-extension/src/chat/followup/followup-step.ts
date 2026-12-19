// Lightweight, zero-dependency step predicate and payload parser for `suggest_followup_routine`,
// kept separate from the UI card so transcript parsing (`rows.ts` / `turns.ts`) adds negligible
// bytes to first-paint bundles such as `aux-minipopup.html`.
import type {Step, ToolStep} from '../rows.ts';

export const FOLLOWUP_TOOL_NAME = 'suggest_followup_routine';

export type FollowupPermissionMode = 'read-only' | 'guard' | 'full-access';

export type FollowupSuggestion = {
  toolCallId: string;
  title: string;
  prompt: string;
  runAt: Date;
  runAtIso: string;
  timezone?: string;
  reason: string;
  url?: string;
  spaceId?: string;
  permissionMode?: FollowupPermissionMode;
  suggestedAt?: string;
};

const VALID_PERMISSIONS: ReadonlySet<string> = new Set(['read-only', 'guard', 'full-access']);
const trimmed = (value: unknown): string => (typeof value === 'string' ? value.trim() : '');

function parseDate(value: unknown): Date | undefined {
  if (typeof value !== 'string' || !value.trim()) return undefined;
  const parsed = new Date(value.trim());
  return Number.isFinite(parsed.getTime()) ? parsed : undefined;
}

function parsePermissionMode(value: unknown): FollowupPermissionMode | undefined {
  return typeof value === 'string' && VALID_PERMISSIONS.has(value) ? (value as FollowupPermissionMode) : undefined;
}

/** Extracts a validated follow-up routine proposal from a completed `suggest_followup_routine` tool step. */
export function followupSuggestionOf(step: ToolStep): FollowupSuggestion | undefined {
  if (step.name !== FOLLOWUP_TOOL_NAME || step.state !== 'done') return undefined;
  const details = step.result?.details && typeof step.result.details === 'object' ? step.result.details : {};
  const args = step.arguments ?? {};
  const title = trimmed(details.title) || trimmed(args.title);
  const prompt = trimmed(details.prompt) || trimmed(args.prompt);
  const reason = trimmed(details.reason) || trimmed(args.reason);
  const runAt = parseDate(details.runAt) ?? parseDate(args.runAt);
  if (!title || !prompt || !runAt) return undefined;
  const url = trimmed(details.url) || trimmed(args.url) || undefined;
  const spaceId = trimmed(details.spaceId) || trimmed(args.spaceId) || undefined;
  const timezone = trimmed(details.timezone) || undefined;
  const permissionMode = parsePermissionMode(details.permissionMode) ?? parsePermissionMode(args.permissionMode);
  const suggestedAt = trimmed(details.suggestedAt) || undefined;
  return {
    toolCallId: step.id,
    title,
    prompt,
    runAt,
    runAtIso: runAt.toISOString(),
    reason,
    ...(timezone ? {timezone} : {}),
    ...(url ? {url} : {}),
    ...(spaceId ? {spaceId} : {}),
    ...(permissionMode ? {permissionMode} : {}),
    ...(suggestedAt ? {suggestedAt} : {}),
  };
}

export function isFollowupSuggestionStep(step: Step): boolean {
  return step.kind === 'tool' && followupSuggestionOf(step) !== undefined;
}

/** Find-in-chat searchable text for a follow-up routine card. */
export function followupSearchText(step: ToolStep): string[] {
  const suggestion = followupSuggestionOf(step);
  if (!suggestion) return [];
  return [suggestion.title, suggestion.reason, suggestion.prompt, suggestion.url ?? ''].filter(Boolean);
}
