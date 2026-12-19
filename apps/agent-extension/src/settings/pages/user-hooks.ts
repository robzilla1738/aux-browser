// Settings › Developers › Lifecycle hooks: the owner's shell commands and webhooks on agent events (`sessions.getHooks`,
// `sessions.setHooks`, `sessions.setHookWorkspaceTrust`).
import {t} from '../../strings/t.ts';

export const HOOK_EVENTS = ['PreToolUse', 'PostToolUse', 'SessionStart', 'Stop', 'SubagentStop'] as const;
export type UserHookEvent = (typeof HOOK_EVENTS)[number];
export type UserHookRule = {id: string; event: UserHookEvent; name?: string; matcher?: string; command?: string; url?: string; headers?: Record<string, string>; timeoutMs?: number; enabled?: boolean};
export type TrustedWorkspace = {path: string; trusted: boolean; updatedAt: number};
export type HooksReply = {globalHooks: UserHookRule[]; projectHooks: UserHookRule[]; projectFile: string | null; workspaceRoot: string | null; trustStatus: 'owner' | 'trusted' | 'untrusted' | 'prompt' | 'none'; trustedWorkspaces: TrustedWorkspace[]};

export const DEFAULT_TIMEOUT_S = 30;
export const MIN_TIMEOUT_S = 1;
export const MAX_TIMEOUT_S = 300;

export type HookDraft = {event: UserHookEvent; name: string; matcher: string; kind: 'command' | 'url'; command: string; url: string; headers: string; timeout: string; enabled: boolean};

export const isToolEvent = (event: UserHookEvent): boolean => event === 'PreToolUse' || event === 'PostToolUse';

const headersText = (headers: Record<string, string> | undefined): string => Object.entries(headers ?? {}).map(([key, value]) => `${key}: ${value}`).join('\n');

export const draftOf = (rule?: UserHookRule): HookDraft => ({
  event: rule?.event ?? 'PreToolUse',
  name: rule?.name ?? '',
  matcher: rule?.matcher ?? '',
  kind: rule?.url && !rule.command ? 'url' : 'command',
  command: rule?.command ?? '',
  url: rule?.url ?? '',
  headers: headersText(rule?.headers),
  timeout: String(rule?.timeoutMs === undefined ? DEFAULT_TIMEOUT_S : rule.timeoutMs / 1000),
  enabled: rule?.enabled !== false,
});

/** `Key: Value` per line; blank lines are skipped. A line without a key and a colon is an error, by its number. */
export function parseHeaders(text: string): {headers: Record<string, string>} | {line: number} {
  const headers: Record<string, string> = {};
  const lines = text.split('\n');
  for (const [index, line] of lines.entries()) {
    if (!line.trim()) continue;
    const colon = line.indexOf(':');
    const key = line.slice(0, colon).trim();
    if (colon < 1 || !key) return {line: index + 1};
    headers[key] = line.slice(colon + 1).trim();
  }
  return {headers};
}

/** What keeps the draft from being saved, said in the dialog; nothing when it can be. */
export function hookProblem(draft: HookDraft): string | undefined {
  if (draft.kind === 'command' && !draft.command.trim()) return t('Enter a command to run.');
  if (draft.kind === 'url') {
    const url = URL.parse(draft.url.trim());
    if (!url || (url.protocol !== 'http:' && url.protocol !== 'https:')) return t('Enter an http or https URL.');
    const parsed = parseHeaders(draft.headers);
    if ('line' in parsed) return t('Header line {1} needs the form Key: Value.', parsed.line);
  }
  if (draft.matcher.trim()) {
    try {
      new RegExp(draft.matcher.trim());
    } catch {
      return t('The matcher is not a valid regular expression.');
    }
  }
  const seconds = Number(draft.timeout);
  if (!draft.timeout.trim() || !Number.isFinite(seconds) || seconds < MIN_TIMEOUT_S || seconds > MAX_TIMEOUT_S) return t('Timeout must be {1} to {2} seconds.', MIN_TIMEOUT_S, MAX_TIMEOUT_S);
  return undefined;
}

/** The rule a valid draft saves as; empty fields are left out. */
export function ruleOf(draft: HookDraft, id: string): UserHookRule {
  const name = draft.name.trim(), matcher = draft.matcher.trim(), seconds = Number(draft.timeout);
  const action = draft.kind === 'command'
    ? {command: draft.command.trim()}
    : (() => {
        const parsed = parseHeaders(draft.headers);
        const headers = 'headers' in parsed && Object.keys(parsed.headers).length ? {headers: parsed.headers} : {};
        return {url: draft.url.trim(), ...headers};
      })();
  return {id, event: draft.event, ...(name ? {name} : {}), ...(matcher ? {matcher} : {}), ...action, ...(seconds === DEFAULT_TIMEOUT_S ? {} : {timeoutMs: Math.round(seconds * 1000)}), enabled: draft.enabled};
}

export const hookTitle = (rule: UserHookRule): string => rule.name || rule.event;

/** The rule's event and matcher, beside its title. */
export const hookTag = (rule: UserHookRule): string => [rule.name ? rule.event : '', rule.matcher ?? ''].filter(Boolean).join(' · ');

/** What it runs, and its timeout where it is not the default. */
export const hookLine = (rule: UserHookRule): string => {
  const timeout = rule.timeoutMs !== undefined && rule.timeoutMs !== DEFAULT_TIMEOUT_S * 1000 ? t('{1}s', rule.timeoutMs / 1000) : '';
  return [rule.command ?? rule.url ?? '', timeout].filter(Boolean).join(' · ');
};

export const withHook = (hooks: readonly UserHookRule[], rule: UserHookRule): UserHookRule[] => (hooks.some(each => each.id === rule.id) ? hooks.map(each => (each.id === rule.id ? rule : each)) : [...hooks, rule]);
export const withoutHook = (hooks: readonly UserHookRule[], id: string): UserHookRule[] => hooks.filter(each => each.id !== id);
