/* See THIRD_PARTY.md for applicable source credits. */
import {createHash} from 'node:crypto';
import type {Row} from './convert.ts';
import {attachmentsOf} from './attachment-images.ts';
import {handoffBudget, historyItems, selectHistory} from '../provider-cli/handoff.mjs';

export interface ModelRef {
  provider: string;
  modelId: string;
  api?: string | undefined;
}

export type TransitionKind = 'none' | 'same-provider-model' | 'api-to-api' | 'api-to-cli' | 'cli-to-api' | 'cli-to-cli';

export interface ModelHandoffRow {
  role: 'model-handoff';
  from: {provider: string; modelId: string};
  to: {provider: string; modelId: string};
  kind: Exclude<TransitionKind, 'none'>;
  mode: 'model-switch' | 'context-handoff';
  recoveredFromError?: true;
  timestamp: number;
}

const CLI_PROVIDER_IDS = new Set([
  'openai-codex', 'claude-code', 'cursor-cli', 'cursor-sdk', 'grok-cli', 'opencode-cli',
  'muse-cli', 'droid-cli', 'fx-cli', 'pi-cli', 'kiro-cli', 'antigravity-cli', 'copilot-cli',
  'gemini-cli', 'local-agent-cli',
]);
const NAMED_CODEX = /^openai-codex-login-[\da-f]{12}$/;
const SAFE_TOOL_CALL_ID = /^[a-zA-Z0-9_-]{1,64}$/;

export function isCliProvider(provider: string | undefined, api?: string | undefined): boolean {
  if (api === 'aux-provider-cli') return true;
  return typeof provider === 'string' && (CLI_PROVIDER_IDS.has(provider) || NAMED_CODEX.test(provider));
}

export function classifyModelTransition(from: ModelRef | undefined, to: ModelRef): TransitionKind {
  if (!from || (from.provider === to.provider && from.modelId === to.modelId)) return 'none';
  const fromCli = isCliProvider(from.provider, from.api);
  const toCli = isCliProvider(to.provider, to.api);
  if (fromCli && toCli) return 'cli-to-cli';
  if (!fromCli && toCli) return 'api-to-cli';
  if (fromCli && !toCli) return 'cli-to-api';
  return from.provider === to.provider ? 'same-provider-model' : 'api-to-api';
}

export interface LastAssistantModel extends ModelRef {
  failed: boolean;
  index: number;
}

/** The most recent assistant message carrying a provider/model stamp (including errored turns, so error recovery knows what failed). */
export function lastAssistantModel(messages: readonly Row[]): LastAssistantModel | undefined {
  for (let index = messages.length - 1; index >= 0; index--) {
    const row = messages[index]!;
    if (row.role !== 'assistant') continue;
    const provider = typeof row.provider === 'string' ? row.provider.trim() : '';
    const modelId = typeof row.model === 'string' ? row.model.trim() : '';
    if (!provider || !modelId) continue;
    return {
      provider,
      modelId,
      ...(typeof row.api === 'string' ? {api: row.api} : {}),
      failed: row.stopReason === 'error',
      index,
    };
  }
  return undefined;
}

/** Builds a durable `model-handoff` row when the chat is about to run on a different model than its last reply,
 * coalescing against any trailing handoff row already recorded for `target`. */
export function pendingHandoffRow(messages: readonly Row[], target: ModelRef, timestamp = Date.now()): ModelHandoffRow | undefined {
  const previous = lastAssistantModel(messages);
  if (!previous) return undefined;
  const kind = classifyModelTransition(previous, target);
  if (kind === 'none') return undefined;
  const lastHandoffIndex = messages.findLastIndex(row => row.role === 'model-handoff');
  if (lastHandoffIndex > previous.index) {
    const existing = messages[lastHandoffIndex] as Partial<ModelHandoffRow> | undefined;
    if (existing?.to?.provider === target.provider && existing.to.modelId === target.modelId) return undefined;
  }
  return {
    role: 'model-handoff',
    from: {provider: previous.provider, modelId: previous.modelId},
    to: {provider: target.provider, modelId: target.modelId},
    kind,
    mode: kind === 'api-to-cli' || kind === 'cli-to-api' || kind === 'cli-to-cli' ? 'context-handoff' : 'model-switch',
    ...(previous.failed ? {recoveredFromError: true} : {}),
    timestamp,
  };
}

const isForeignAssistant = (row: Row, target: {api: string; provider: string; id: string}): boolean => {
  if (row.role !== 'assistant') return false;
  const hasStamp = typeof row.provider === 'string' || typeof row.api === 'string' || typeof row.model === 'string';
  if (!hasStamp) return false;
  return (typeof row.provider === 'string' && row.provider !== target.provider)
    || (typeof row.api === 'string' && row.api !== target.api)
    || (typeof row.model === 'string' && row.model !== target.id);
};

const crossesProviderOrApi = (row: Row, target: {api: string; provider: string}): boolean =>
  (typeof row.provider === 'string' && row.provider !== target.provider)
  || (typeof row.api === 'string' && row.api !== target.api);

function normalizedToolCallId(original: string, sequence: number): string {
  const hash = createHash('sha256').update(original).digest('hex').slice(0, 12);
  return `tc_${sequence}_${hash}`;
}

/** Lossless cross-model sanitization for provider replay:
 * - Same-model history passes through byte-identically (preserving prompt caches and thinking signatures).
 * - Foreign assistant rows strip opaque thinking/redacted blocks and provider-specific signatures (`textSignature`,
 *   `thoughtSignature`, `thinkingSignature`) so target providers never reject foreign blocks or leak raw foreign CoT.
 * - Cross-provider/API tool call IDs that violate `^[a-zA-Z0-9_-]{1,64}$` (e.g. OpenAI Responses `call|fc` IDs or CLI IDs)
 *   are deterministically remapped across both `toolCall` and matching `toolResult` rows. */
export function sanitizeCrossModelMessages(rows: readonly Row[], target: {api: string; provider: string; id: string}): Row[] {
  if (!rows.some(row => isForeignAssistant(row, target))) return rows as Row[];
  const idMap = new Map<string, string>();
  let sequence = 0;
  const out: Row[] = [];
  for (const row of rows) {
    if (isForeignAssistant(row, target) && Array.isArray(row.content)) {
      const remapIds = crossesProviderOrApi(row, target);
      const cleaned: NonNullable<Row['content']> = [];
      for (const part of row.content) {
        if (part.type === 'thinking') continue;
        if (part.type === 'text') {
          const {textSignature: _sig, ...rest} = part as Record<string, unknown>;
          cleaned.push(rest as typeof part);
          continue;
        }
        if (part.type === 'toolCall') {
          const {thoughtSignature: _thought, ...rest} = part as Record<string, unknown>;
          let id = typeof part.id === 'string' ? part.id : '';
          if (remapIds && id && !SAFE_TOOL_CALL_ID.test(id)) {
            let mapped = idMap.get(id);
            if (!mapped) {
              mapped = normalizedToolCallId(id, ++sequence);
              idMap.set(id, mapped);
            }
            id = mapped;
          }
          cleaned.push({...rest, ...(id ? {id} : {})} as typeof part);
          continue;
        }
        cleaned.push(part);
      }
      if (!cleaned.length) continue;
      out.push({...row, content: cleaned});
      continue;
    }
    if (row.role === 'toolResult' && typeof row.toolCallId === 'string') {
      const mapped = idMap.get(row.toolCallId);
      out.push(mapped ? {...row, toolCallId: mapped} : row);
      continue;
    }
    out.push(row);
  }
  return out;
}

/* See THIRD_PARTY.md for applicable source credits. */
export function quoteSlashCommands(text: string): string {
  return text.replace(/(^|\n)([ \t]*)\//g, '$1$2/\u2060');
}

export interface BriefTodo {
  content?: string;
  text?: string;
  title?: string;
  status?: string;
}

export interface BriefTab {
  title?: string;
  url?: string;
}

export interface PortableBriefInput {
  from?: ModelRef | undefined;
  to?: ModelRef | undefined;
  recoveredFromError?: boolean | undefined;
  cwd?: string | undefined;
  planMode?: boolean | undefined;
  todos?: readonly BriefTodo[] | undefined;
  tabs?: readonly BriefTab[] | undefined;
}

/** Extracts concise tab references from recent user/metadata attachments (newest first, deduplicated). */
export function recentAttachedTabs(messages: readonly Row[], limit = 6): BriefTab[] {
  const seen = new Set<string>();
  const tabs: BriefTab[] = [];
  for (let index = messages.length - 1; index >= 0 && tabs.length < limit; index--) {
    const row = messages[index]!;
    if (row.role !== 'user' && row.role !== 'user-message-metadata') continue;
    for (const attachment of attachmentsOf(row)) {
      if (attachment.type !== 'tab' && attachment.type !== 'selection') continue;
      const url = typeof attachment.url === 'string' ? attachment.url.trim() : '';
      const title = typeof attachment.title === 'string' ? attachment.title.trim() : typeof attachment.name === 'string' ? attachment.name.trim() : '';
      const key = url || title;
      if (!key || seen.has(key)) continue;
      seen.add(key);
      tabs.push({...(title ? {title} : {}), ...(url ? {url} : {})});
      if (tabs.length >= limit) break;
    }
  }
  return tabs;
}

/** Extracts incomplete todos from a chat's stored `toolState`. */
export function openTodosOf(toolState: unknown, limit = 12): BriefTodo[] {
  if (!toolState || typeof toolState !== 'object') return [];
  const state = toolState as {todos?: unknown; todo?: {todos?: unknown}};
  const list = Array.isArray(state.todos) ? state.todos : Array.isArray(state.todo?.todos) ? state.todo.todos : [];
  const open: BriefTodo[] = [];
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const todo = item as BriefTodo;
    if (todo.status === 'completed' || todo.status === 'done' || todo.status === 'cancelled') continue;
    const label = (todo.content ?? todo.text ?? todo.title ?? '').trim();
    if (!label) continue;
    open.push({content: label, ...(todo.status ? {status: todo.status} : {})});
    if (open.length >= limit) break;
  }
  return open;
}

/** Concise, high-signal structured situational context for CLI handoffs (only non-empty sections). */
export function buildPortableContextBrief(input: PortableBriefInput): string {
  const lines: string[] = [];
  if (input.from && input.to && (input.from.provider !== input.to.provider || input.from.modelId !== input.to.modelId)) {
    const reason = input.recoveredFromError ? ' (previous model was unavailable or errored; pick up seamlessly)' : '';
    lines.push(`Context handoff: continuing from ${input.from.provider}/${input.from.modelId} to ${input.to.provider}/${input.to.modelId}${reason}.`);
  }
  const cwd = input.cwd?.trim();
  if (cwd) lines.push(`Workspace: ${cwd}`);
  if (input.planMode) lines.push('Mode: Plan mode is active (research and plan only; do not modify files yet).');
  const openTodos = (input.todos ?? []).filter(todo => todo.status !== 'completed' && todo.status !== 'done' && todo.status !== 'cancelled');
  if (openTodos.length) {
    lines.push('Open tasks:');
    for (const todo of openTodos) {
      const label = (todo.content ?? todo.text ?? todo.title ?? '').trim();
      if (!label) continue;
      lines.push(`- [${todo.status === 'in_progress' ? 'in progress' : 'open'}] ${label}`);
    }
  }
  if (input.tabs?.length) {
    lines.push('Referenced browser tabs:');
    for (const tab of input.tabs) {
      const label = tab.title && tab.url ? `${tab.title} (${tab.url})` : tab.title || tab.url;
      if (label) lines.push(`- ${label}`);
    }
  }
  return lines.join('\n');
}

/** Deterministic, zero-LLM portable handoff summary used as a graceful fallback when switching to a smaller-window
 * API model and LLM summarization fails or cannot fit (never calls the old/unavailable model). */
export function buildDeterministicHandoffSummary(messages: readonly Row[], targetContextWindow: number): string {
  const window = Number.isFinite(targetContextWindow) && targetContextWindow > 0 ? targetContextWindow : 128_000;
  // Reserve at least half the target window for kept recent turns, tools, instructions, and the reply.
  const summaryBudget = Math.max(4_000, Math.floor(handoffBudget({window: Math.floor(window * 0.5)}) * 0.85));
  const toolBytes = Math.max(256, Math.min(2_000, Math.floor(summaryBudget / 8)));
  const items = historyItems(messages as never[], {toolBytes});
  if (!items.length) return 'Continuing conversation from a prior model session.';
  const kept = selectHistory(items, summaryBudget) as {index: number; role: string; text: string}[];
  const omitted = items.length - kept.length;
  const header = omitted > 0
    ? `Portable context handoff (${kept.length} of ${items.length} earlier messages preserved):`
    : `Portable context handoff (${kept.length} earlier messages preserved):`;
  const body = kept.map(item => `[${item.index}] ${item.role}: ${item.text}`).join('\n\n');
  return `${header}\n\n${body}`;
}
