// Context usage breakdown calculator for `sessions.contextUsage` (agreed schema with @ui-qol).
// Categorizes a chat's active context into:
//   baseline | agents_md | skills | mcp | files | shell | media | conversation
// plus top heaviest items, window provenance, cache telemetry, and passive rate-limit headers.
import {retireSnapshots} from '../browse/retire.ts';
import {retireReads} from './retire-reads.ts';
import {compactionThreshold} from './permissions.ts';
import {EMPTY_MESSAGE_CONTROLS, filterExcludedRows, normalizeMessageControls, type MessageControls} from './compaction.ts';
import type {RouteCacheBehavior} from './cache-lifecycle.ts';
import type {RateLimitSnapshot} from '../models/rate-limits.ts';

export type ContextCategoryId =
  | 'baseline'
  | 'agents_md'
  | 'skills'
  | 'mcp'
  | 'files'
  | 'shell'
  | 'browser'
  | 'mac'
  | 'reasoning'
  | 'media'
  | 'conversation';

export type WindowSource = 'pinned' | 'catalog' | 'local' | 'fallback';

export interface ContextCategory {
  id: ContextCategoryId;
  label: string;
  tokens: number;
  share: number;
}

export interface ContextTopItem {
  category: ContextCategoryId;
  label: string;
  tokens: number;
  detail?: string;
}

export interface ContextUsageBreakdown {
  sessionId: string;
  provider: string;
  modelId: string;
  totalUsed: number;
  contextWindow: number;
  windowSource: WindowSource;
  autoCompactThreshold: number | null;
  estimated: true;
  measurement: {tokens: number; source: 'api' | 'cli' | 'stored'; timestamp: number | null} | null;
  revision: {messages: number; lastTimestamp: number | null};
  schemaSource: 'last-request' | 'active' | 'transcript';
  schemas: {name: string; tokens: number; server?: string}[];
  categories: ContextCategory[];
  topItems: ContextTopItem[];
  cache?: {
    lastCacheRead: number;
    lastCacheWrite: number;
    ttlMs: number;
    expiresAt: number | null;
    routeBehavior: RouteCacheBehavior;
    warmEligible: boolean;
    preExpiryCompactDue: boolean;
  };
  rateLimits?: {
    requestsRemaining?: number;
    requestsLimit?: number;
    requestsResetAt?: number;
    tokensRemaining?: number;
    tokensLimit?: number;
    tokensResetAt?: number;
    updatedAt: number;
  } | null;
  messageControls: MessageControls;
  capturedAt: number;
}

const CATEGORY_LABELS: Record<ContextCategoryId, string> = {
  baseline: 'Base prompt & core tools',
  agents_md: 'AGENTS.md & instructions',
  skills: 'Skills',
  mcp: 'MCP tools',
  files: 'Files & reads',
  shell: 'Shell & REPL',
  browser: 'Browser',
  mac: 'Mac',
  reasoning: 'Reasoning',
  media: 'Images & media',
  conversation: 'Conversation',
};

const FILE_TOOLS = new Set(['read_file', 'edit_file', 'write_file', 'apply_patch', 'rg', 'fd', 'download_file']);
const SHELL_TOOLS = new Set(['bash', 'bash_interact', 'bg_start', 'bg_status', 'bg_output', 'bg_kill', 'repl', 'mac_script', 'dev_server']);

const approxTokens = (text: string): number => text ? Math.ceil(text.length / 4) : 0;

function imagePartTokens(data: unknown): number {
  if (typeof data !== 'string' || !data.length) return 1000;
  // Standard vision models charge ~750-1600 tokens per image tile; scale smoothly with payload size.
  const bytes = Math.ceil(data.length * 0.75);
  return Math.max(256, Math.min(4096, Math.ceil(bytes / 750)));
}

function classifyToolCategory(toolName: string): ContextCategoryId {
  if (toolName.startsWith('browser_')) return 'browser';
  if (toolName.startsWith('mac_')) return 'mac';
  if (toolName.startsWith('mcp__')) return 'mcp';
  if (FILE_TOOLS.has(toolName)) return 'files';
  if (SHELL_TOOLS.has(toolName)) return 'shell';
  return 'conversation';
}

function classifySystemSection(heading: string): ContextCategoryId {
  const lower = heading.toLowerCase();
  if (lower.includes('skill')) return 'skills';
  if (lower.includes('agents.md') || lower.includes('soul.md') || lower.includes('memory') || lower.includes('instruction') || lower.includes('project context') || lower.includes('user.md')) {
    return 'agents_md';
  }
  return 'baseline';
}

export interface ComputeContextUsageInput {
  sessionId: string;
  provider: string;
  modelId: string;
  contextWindow: number;
  windowSource?: WindowSource | undefined;
  schemaSource?: ContextUsageBreakdown['schemaSource'];
  reportedUsedTokens?: number | undefined;
  autoCompactThreshold?: number | null | undefined;
  systemPrompt?: string | undefined;
  tools?: readonly {name: string; description?: string; parameters?: unknown; mcpServer?: string}[] | undefined;
  messages: readonly Record<string, unknown>[];
  cache?: ContextUsageBreakdown['cache'] | undefined;
  rateLimits?: RateLimitSnapshot | undefined;
  messageControls?: MessageControls | undefined;
  now?: number;
}

/** Build a structured context usage breakdown for the Context Breakdown panel & `sessions.contextUsage`. */
export function computeContextUsage(input: ComputeContextUsageInput): ContextUsageBreakdown {
  const totals: Record<ContextCategoryId, number> = {
    baseline: 0,
    agents_md: 0,
    skills: 0,
    mcp: 0,
    files: 0,
    shell: 0,
    browser: 0, mac: 0, reasoning: 0, media: 0,
    conversation: 0,
  };
  const items: ContextTopItem[] = [];

  const add = (category: ContextCategoryId, tokens: number, label?: string, detail?: string) => {
    if (tokens <= 0) return;
    totals[category] += tokens;
    if (label) items.push({category, label, tokens, ...(detail ? {detail} : {})});
  };

  // 1. System prompt sections.
  const sysPrompt = input.systemPrompt
    ?? (typeof input.messages[0]?.content === 'string' && input.messages[0]?.role === 'system' ? String(input.messages[0].content) : '');
  if (sysPrompt) {
    const sections = sysPrompt.split(/\n\n(?=## )/);
    for (let i = 0; i < sections.length; i++) {
      const section = sections[i]!;
      const heading = i === 0 && !section.startsWith('## ') ? 'Base system prompt' : section.split('\n', 1)[0]!.replace(/^#+\s*/, '');
      const cat = i === 0 && !section.startsWith('## ') ? 'baseline' : classifySystemSection(heading);
      add(cat, approxTokens(section), heading);
    }
  }

  // 2. Declared tool schemas (split between core baseline tools and MCP tools).
  const tools = input.tools ?? (Array.isArray(input.messages[0]?.toolsAdded) ? input.messages[0].toolsAdded as NonNullable<ComputeContextUsageInput['tools']> : []);
  const schemas: ContextUsageBreakdown['schemas'] = [];
  let coreToolsTokens = 0;
  let coreToolCount = 0;
  const mcpServerTokens = new Map<string, number>();
  for (const tool of tools) {
    const tok = approxTokens(`${tool.name}${tool.description ?? ''}${JSON.stringify(tool.parameters ?? {})}`);
    if (tool.mcpServer || tool.name.startsWith('mcp__')) {
      const server = tool.mcpServer ?? /^mcp__([^_]+(?:_[^_]+)*)__/.exec(tool.name)?.[1] ?? 'mcp';
      schemas.push({name: tool.name, tokens: tok, server});
      mcpServerTokens.set(server, (mcpServerTokens.get(server) ?? 0) + tok);
    } else {
      schemas.push({name: tool.name, tokens: tok});
      coreToolsTokens += tok;
      coreToolCount += 1;
    }
  }
  if (coreToolsTokens > 0) add('baseline', coreToolsTokens, `Core tool schemas (${coreToolCount})`);
  for (const [server, tok] of mcpServerTokens) {
    add('mcp', tok, `MCP server: ${server}`, 'tool schemas');
  }

  // 3. Messages in active context (excluding user-excluded turns).
  const controls = input.messageControls ? normalizeMessageControls(input.messageControls) : {pinned: [...EMPTY_MESSAGE_CONTROLS.pinned], excluded: [...EMPTY_MESSAGE_CONTROLS.excluded]};
  const excludedSet = controls.excluded.length ? new Set(controls.excluded) : undefined;
  const visibleMessages = filterExcludedRows(input.messages, excludedSet);
  const callArgsById = new Map<string, {name: string; detail?: string}>();
  const active = retireSnapshots(retireReads(visibleMessages));
  for (const msg of active) {
    const role = String(msg.role ?? '');
    if (role === 'system') continue;
    if (role === 'compaction' || role === 'branch-summary') {
      const summary = String(msg.summary ?? '');
      add('conversation', approxTokens(summary), role === 'compaction' ? 'Compaction summary' : 'Branch summary');
      continue;
    }
    if (role === 'system-message') {
      const kind = String(msg.kind ?? '');
      const text = typeof msg.content === 'string' ? msg.content : JSON.stringify(msg.content ?? '');
      if (kind === 'instructions_update') add('agents_md', approxTokens(text), 'Instructions update');
      else add('conversation', approxTokens(text), kind || 'System notice');
      continue;
    }
    if (role === 'assistant') {
      const content = msg.content;
      if (typeof content === 'string') {
        add('conversation', approxTokens(content));
      } else if (Array.isArray(content)) {
        for (const part of content as Array<Record<string, unknown>>) {
          if (part.type === 'text' && typeof part.text === 'string') {
            add('conversation', approxTokens(part.text));
          } else if (part.type === 'thinking' && typeof part.thinking === 'string') {
            add('reasoning', approxTokens(part.thinking));
          } else if (part.type === 'toolCall') {
            const name = String(part.name ?? 'tool');
            const id = String(part.id ?? '');
            const args = (part.arguments ?? {}) as Record<string, unknown>;
            const detail = typeof args.path === 'string' ? args.path
              : typeof args.file_path === 'string' ? args.file_path
                : typeof args.command === 'string' ? args.command.slice(0, 60)
                  : undefined;
            if (id) callArgsById.set(id, {name, ...(detail ? {detail} : {})});
            const tok = approxTokens(`${name}:${JSON.stringify(args)}`);
            add(classifyToolCategory(name), tok);
          }
        }
      }
      continue;
    }
    if (role === 'toolResult') {
      const toolName = String(msg.toolName ?? 'tool');
      const callInfo = typeof msg.toolCallId === 'string' ? callArgsById.get(msg.toolCallId) : undefined;
      const cat = classifyToolCategory(toolName);
      const content = msg.content;
      let textTok = 0;
      let mediaTok = 0;
      if (typeof content === 'string') {
        textTok = approxTokens(content);
      } else if (Array.isArray(content)) {
        for (const part of content as Array<Record<string, unknown>>) {
          if (part.type === 'text' && typeof part.text === 'string') textTok += approxTokens(part.text);
          else if (part.type === 'image') mediaTok += imagePartTokens(part.data);
        }
      }
      if (textTok > 0) add(cat, textTok, `${toolName}${callInfo?.detail ? `: ${callInfo.detail}` : ''}`);
      if (mediaTok > 0) add('media', mediaTok, `Image from ${toolName}`);
      continue;
    }
    if (role === 'user') {
      const content = msg.content;
      if (typeof content === 'string') {
        add('conversation', approxTokens(content));
      } else if (Array.isArray(content)) {
        for (const part of content as Array<Record<string, unknown>>) {
          if (part.type === 'text' && typeof part.text === 'string') add('conversation', approxTokens(part.text));
          else if (part.type === 'image') add('media', imagePartTokens(part.data), 'Attached image');
        }
      }
      const attachments = Array.isArray(msg.attachments) ? msg.attachments as Array<Record<string, unknown>> : [];
      for (const att of attachments) {
        if (att.type === 'skill') add('skills', approxTokens(JSON.stringify(att)), `Skill attachment: ${String(att.name ?? 'skill')}`);
        else if (att.type === 'file') add('files', approxTokens(JSON.stringify(att)), `Attached file: ${String(att.path ?? att.name ?? 'file')}`);
      }
    }
  }

  const estimatedTotal = (Object.values(totals) as number[]).reduce((sum, n) => sum + n, 0);
  // A report belongs to a previous request. Never rescale current content to it,
  // or equate a CLI's cumulative bill with its point-in-time context usage.
  const measured = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value >= 0;
  let measurement: ContextUsageBreakdown['measurement'] = measured(input.reportedUsedTokens) ?
    {tokens: input.reportedUsedTokens, source: 'stored', timestamp: null} : null;
  for (let i = active.length - 1; i >= 0; i--) {
    const msg = active[i]!;
    if (msg.role === 'compaction') break;
    if (msg.role !== 'assistant' || msg.provider !== input.provider || msg.model !== input.modelId ||
        msg.stopReason === 'error' || msg.stopReason === 'aborted') continue;
    const cli = msg.api === 'aux-provider-cli' || msg.auxContext != null;
    const tokens = cli ? (msg.auxContext as {used?: number} | undefined)?.used : (msg.usage as {totalTokens?: number} | undefined)?.totalTokens;
    if (!measured(tokens)) continue;
    measurement = {tokens, source: cli ? 'cli' : 'api', timestamp: measured(msg.timestamp) ? msg.timestamp : null};
    break;
  }
  const last = active.at(-1)?.timestamp;
  const denominator = Math.max(1, estimatedTotal);
  const categoryIds = Object.keys(CATEGORY_LABELS) as ContextCategoryId[];
  const categories: ContextCategory[] = categoryIds.map(id => ({
    id, label: CATEGORY_LABELS[id], tokens: totals[id], share: totals[id] / denominator,
  }));
  const topItems = items.sort((a, b) => b.tokens - a.tokens).slice(0, 10);

  const contextWindow = Math.max(0, input.contextWindow);
  const autoCompactThreshold = input.autoCompactThreshold !== undefined
    ? input.autoCompactThreshold
    : (contextWindow > 0 ? compactionThreshold(contextWindow) : null);

  return {
    sessionId: input.sessionId,
    provider: input.provider,
    modelId: input.modelId,
    totalUsed: estimatedTotal,
    measurement,
    revision: {messages: active.length, lastTimestamp: measured(last) ? last : null},
    schemas,
    schemaSource: input.schemaSource ?? (input.tools ? 'active' : 'transcript'),
    contextWindow,
    windowSource: input.windowSource ?? (contextWindow > 0 ? 'catalog' : 'fallback'),
    autoCompactThreshold,
    estimated: true,
    categories,
    topItems,
    ...(input.cache ? {cache: input.cache} : {}),
    rateLimits: input.rateLimits
      ? {
        ...(input.rateLimits.requestsRemaining !== undefined ? {requestsRemaining: input.rateLimits.requestsRemaining} : {}),
        ...(input.rateLimits.requestsLimit !== undefined ? {requestsLimit: input.rateLimits.requestsLimit} : {}),
        ...(input.rateLimits.requestsResetAt !== undefined ? {requestsResetAt: input.rateLimits.requestsResetAt} : {}),
        ...(input.rateLimits.tokensRemaining !== undefined ? {tokensRemaining: input.rateLimits.tokensRemaining} : {}),
        ...(input.rateLimits.tokensLimit !== undefined ? {tokensLimit: input.rateLimits.tokensLimit} : {}),
        ...(input.rateLimits.tokensResetAt !== undefined ? {tokensResetAt: input.rateLimits.tokensResetAt} : {}),
        updatedAt: input.rateLimits.updatedAt,
      }
      : null,
    messageControls: controls,
    capturedAt: input.now ?? Date.now(),
  };
}
