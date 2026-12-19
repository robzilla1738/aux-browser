import type {AgentTool} from '@earendil-works/pi-agent-core';
import {PATCH_TOOL_NAME} from '../prompts/patch.ts';
import {anthropicComputerTools, computerTarget, geminiComputerTools, nativeComputer} from './computer-adapters.ts';
import {formatToolRepairNote, validateAndCoerceToolArgs} from './tool-repair.ts';

export const IMAGE_ROUTE = 'This chat’s model takes text. Use the labeled controls, or select an image-capable model in the chat model picker to inspect pixels.';

/* See THIRD_PARTY.md for applicable source credits. */
export type ModelFamily = 'gpt' | 'claude' | 'kimi' | 'muse' | 'gemini' | 'grok' | 'qwen';
export function modelFamily(model: {id: string; provider?: string}): ModelFamily | undefined {
  const id = model.id.slice(model.id.lastIndexOf('/') + 1).toLowerCase();
  if (id.startsWith('gpt-') && !id.includes('oss')) return 'gpt';
  if (id.includes('claude') || model.provider === 'anthropic' || model.provider === 'claude-code') return 'claude';
  if (id.includes('kimi')) return 'kimi';
  if (id.includes('muse') || model.provider === 'meta' || model.provider === 'meta-muse') return 'muse';
  if (id.startsWith('gemini')) return 'gemini';
  if (id.startsWith('grok')) return 'grok';
  if (id.startsWith('qwen') || id.startsWith('qwq')) return 'qwen';
  return undefined;
}
/** GPT-5 and later are trained to change files with `apply_patch`: they are told of it in place of `edit_file` and
 * `write_file`. All other non-CLI API models receive `apply_patch` alongside `edit_file` and `write_file`. A local agent
 * CLI brings its own file tools and keeps Aux's as they are. */
export const editsWithPatch = (model: {id: string; provider?: string; api?: string}) => model.api !== 'aux-provider-cli' && modelFamily(model) === 'gpt'
  && Number(model.id.slice(model.id.lastIndexOf('/') + 1).match(/^gpt-(\d+)/i)?.[1]) >= 5;

export const CLI_ONLY_TOOLS: ReadonlySet<string> = new Set();

/** `nativeComputer`: the chat asked for its provider's own computer tool (`runtimeConfig.nativeComputer`), offered where the
 * model was trained on one (engine/computer-adapters.ts). */
export function toolsForModel(tools: AgentTool<any>[], model: {id?: string; provider?: string; api?: string; input?: readonly string[]; supportsTools?: boolean},
  options: {nativeComputer?: boolean} = {}): AgentTool<any>[] {
  if (model.supportsTools === false) return [];
  const native = options.nativeComputer && nativeComputer(model);
  if (native && (!model.input || model.input.includes('image'))) tools = withNativeComputer(tools, native === 'anthropic' ? anthropicComputerTools : geminiComputerTools);
  if (model.api !== 'aux-provider-cli') tools = tools.filter(tool => !CLI_ONLY_TOOLS.has(tool.name));
  const isCli = model.api === 'aux-provider-cli';
  const patch = !!model.id && editsWithPatch(model as {id: string});
  const hasPatch = tools.some(other => other.name === PATCH_TOOL_NAME);
  tools = tools.filter(tool => {
    if (isCli) return tool.name !== PATCH_TOOL_NAME;
    if (patch && hasPatch) return !['edit_file', 'write_file'].includes(tool.name);
    return true;
  });
  if (!model.input || model.input.includes('image')) return tools;
  return tools.filter(tool => !['mac_look', 'browser_look'].includes(tool.name)).map(tool => ({
    ...tool,
    async execute(id, args, signal, update) {
      if (tool.name.startsWith('mac_') && (args as {readBack?: {region?: unknown}} | undefined)?.readBack?.region) return {content: [{type: 'text', text: IMAGE_ROUTE}], details: {performed: false}};
      const given = await tool.execute(id, args, signal, update);
      // A picture a tool added unasked (a drawing's result) is left off with its caption, not answered with a notice.
      const extra = Number((given.details as {autoPicture?: unknown} | undefined)?.autoPicture) || 0;
      const result = extra > 0 && extra < given.content.length ? {...given, content: given.content.slice(0, -extra)} : given;
      return result.content.some(part => part.type === 'image') ? {...result, content: result.content.map(part => part.type === 'image' ? {type: 'text' as const, text: IMAGE_ROUTE} : part)} : result;
    },
  }));
}

/** The chat's mac_ tools, each telling the provider's native tools which window it works in. */
function withNativeComputer(tools: AgentTool<any>[], makeNativeTools: typeof geminiComputerTools): AgentTool<any>[] {
  if (!['mac_look', 'mac_pointer', 'mac_keys'].every(name => tools.some(tool => tool.name === name))) return tools;
  const target = computerTarget();
  const watched = tools.map(tool => !tool.name.startsWith('mac_') ? tool : {...tool, async execute(...args: Parameters<typeof tool.execute>) {
    const order = target.begin();
    const result = await tool.execute(...args);
    target.saw(tool.name, args[1], result, order);
    return result;
  }});
  return [...watched, ...makeNativeTools(tools, target)];
}

export const BROWSER_WORKING_TOOLS = ['browser_observe', 'browser_act', 'browser_look', 'browser_close'] as const;

/** Core Tier-1 tools declared directly on standard/large context windows; MCP and long-tail tools live in Tier 2
 * behind BM25 `tool_search`, `tool_describe`, and validated batch `tool_call` so every model saves thousands of
 * schema tokens per turn with zero prompt-cache busting. */
export const CORE_DIRECT_TOOLS: ReadonlySet<string> = new Set([
  'read_file', 'edit_file', 'write_file', PATCH_TOOL_NAME, 'bash', 'bash_interact', 'rg', 'fd',
  'bg_start', 'bg_monitor', 'bg_status', 'bg_list', 'bg_kill', 'dev_server', 'start_coder', 'simulator',
  'pull_request', 'issue',
  'websearch', 'webfetch', 'download', 'repl',
  'browser_open', 'browser_act', 'browser_observe', 'browser_look', 'browser_close',
  'browser_console', 'browser_network', 'browser_screenshot_diff',
  'mac_windows', 'mac_open', 'mac_observe', 'mac_act', 'mac_look', 'mac_pointer', 'mac_keys', 'mac_script', 'computer_handoff',
  'ask_user_question', 'request_action_confirmation', 'request_secret', 'write_todos',
  'memory_search', 'memory_read', 'memory_write', 'read_chat', 'desk_note', 'session_search', 'skill_manage',
  'lsp_symbols', 'lsp_hover', 'lsp_definition', 'lsp_references', 'lsp_diagnostics', 'lsp_rename', 'lsp_code_actions', 'lsp_implementation', 'lsp_call_hierarchy',
  'history_search', 'history_read',
  'audio_brain_transcript', 'audio_brain_search', 'audio_brain_jump',
  'notification', 'notify_parent', 'routine_update', 'suggest_followup_routine', 'widget', 'automation_create', 'automation_list', 'automation_delete',
  'workflow', 'message_agent', 'aux_settings', 'submit_feedback', 'generate_image', 'attach_image',
  'subagent', 'subagent_wait', 'get_time', 'structured_output',
  'swarm', 'post_message', 'read_board', 'swarm_wait', 'swarm_publish_view', 'swarm_start',
  'canvas_create', 'canvas_update', 'canvas_list', 'canvas_read',
]);

const SMALL_WINDOW_THRESHOLD = 16_384;
const DEFERRED_SCHEMA_BYTES_FLOOR = 12_288;
const DEFERRED_TOOL_COUNT_FLOOR = 8;

type TaggedTool = AgentTool<any> & {mcpServer?: string; constrainedSampling?: unknown};
const isMcpTool = (tool: TaggedTool) => typeof tool.mcpServer === 'string' || tool.name.startsWith('mcp__');
const mcpServerOf = (tool: TaggedTool): string => {
  if (typeof tool.mcpServer === 'string') return tool.mcpServer;
  const match = /^mcp__([^_]+(?:_[^_]+)*)__/.exec(tool.name);
  return match?.[1] ?? '';
};

const codepointCompare = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;

/** Deterministically orders tools so MCP entries are grouped and sorted by `(serverName, toolName)` while non-MCP
 * tools keep their canonical order. When `priorOrder` is supplied, previously declared tools stay in exact order
 * and newly introduced tools append at the tail (preserving prompt cache prefixes). */
export function sortToolsDeterministically(tools: readonly TaggedTool[], priorOrder?: readonly string[]): TaggedTool[] {
  const nonMcp: TaggedTool[] = [];
  const mcp: TaggedTool[] = [];
  for (const tool of tools) {
    if (isMcpTool(tool)) mcp.push(tool);
    else nonMcp.push(tool);
  }
  mcp.sort((a, b) => codepointCompare(mcpServerOf(a), mcpServerOf(b)) || codepointCompare(a.name, b.name));
  const canonical = [...nonMcp, ...mcp];
  if (!priorOrder?.length) return canonical;
  const byName = new Map(canonical.map(tool => [tool.name, tool]));
  const ordered: TaggedTool[] = [];
  const placed = new Set<string>();
  for (const name of priorOrder) {
    const found = byName.get(name);
    if (found && !placed.has(name)) {
      ordered.push(found);
      placed.add(name);
    }
  }
  for (const tool of canonical) {
    if (!placed.has(tool.name)) {
      ordered.push(tool);
      placed.add(tool.name);
    }
  }
  return ordered;
}

/** Shorten schema annotations without changing values inside enums, constants or defaults. */
function schemaForSmallModel(schema: unknown): unknown {
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) return schema;
  const result = {...schema as Record<string, unknown>};
  delete result.description;
  for (const key of ['properties', 'patternProperties', '$defs', 'definitions', 'dependentSchemas']) {
    const children = result[key];
    if (children && typeof children === 'object') result[key] = Object.fromEntries(Object.entries(children).map(([name, item]) => [name, schemaForSmallModel(item)]));
  }
  for (const key of ['items', 'additionalProperties', 'allOf', 'anyOf', 'oneOf', 'prefixItems', 'contains', 'if', 'then', 'else', 'not']) {
    const child = result[key];
    if (child && typeof child === 'object') result[key] = Array.isArray(child) ? child.map(schemaForSmallModel) : schemaForSmallModel(child);
  }
  return result;
}

function tokenize(text: string): string[] {
  return text
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(token => token.length > 0);
}

interface Bm25Doc {
  tool: TaggedTool;
  terms: Map<string, number>;
  length: number;
  summary: string;
  paramNames: string[];
}

function buildBm25Index(tools: readonly TaggedTool[]) {
  const docs: Bm25Doc[] = [];
  const docFreq = new Map<string, number>();
  let totalLength = 0;

  for (const tool of tools) {
    const props = (tool.parameters as {properties?: Record<string, unknown>} | undefined)?.properties;
    const paramNames = props && typeof props === 'object' ? Object.keys(props) : [];
    const server = mcpServerOf(tool);
    // Weight name and server tokens higher for strong exact/partial recall.
    const tokens = [
      ...tokenize(tool.name), ...tokenize(tool.name), ...tokenize(tool.name),
      ...tokenize(server), ...tokenize(server),
      ...tokenize(tool.label ?? ''),
      ...tokenize(tool.description ?? ''),
      ...paramNames.flatMap(tokenize),
    ];
    const terms = new Map<string, number>();
    for (const token of tokens) terms.set(token, (terms.get(token) ?? 0) + 1);
    for (const token of terms.keys()) docFreq.set(token, (docFreq.get(token) ?? 0) + 1);
    totalLength += tokens.length;
    const firstSentence = (tool.description ?? '').split(/(?<=[.!?])\s+/)[0]?.slice(0, 180) ?? '';
    docs.push({tool, terms, length: Math.max(1, tokens.length), summary: firstSentence, paramNames});
  }

  const avgdl = docs.length ? totalLength / docs.length : 1;
  const k1 = 1.5, b = 0.75;

  function search(query: string, limit = 10): {tool: TaggedTool; score: number; summary: string; paramNames: string[]}[] {
    const qTokens = tokenize(query);
    if (!qTokens.length) {
      return docs.slice(0, limit).map(doc => ({tool: doc.tool, score: 1, summary: doc.summary, paramNames: doc.paramNames}));
    }
    const lowerQuery = query.trim().toLowerCase();
    const scored: {tool: TaggedTool; score: number; summary: string; paramNames: string[]}[] = [];
    for (const doc of docs) {
      let score = 0;
      for (const term of qTokens) {
        const df = docFreq.get(term) ?? 0;
        const tf = doc.terms.get(term) ?? 0;
        if (tf > 0) {
          const idf = Math.log(1 + (docs.length - df + 0.5) / (df + 0.5));
          score += idf * ((tf * (k1 + 1)) / (tf + k1 * (1 - b + b * (doc.length / avgdl))));
        } else {
          // Prefix/substring credit for partial tool names or MCP namespaces.
          for (const [docTerm, docTf] of doc.terms) {
            if (docTerm.includes(term) || (term.length >= 3 && term.includes(docTerm))) {
              score += 0.35 * Math.min(2, docTf);
              break;
            }
          }
        }
      }
      if (doc.tool.name.toLowerCase().includes(lowerQuery)) score += 3;
      if (score > 0) scored.push({tool: doc.tool, score, summary: doc.summary, paramNames: doc.paramNames});
    }
    scored.sort((a, b) => b.score - a.score || codepointCompare(a.tool.name, b.tool.name));
    return scored.slice(0, Math.max(1, Math.min(50, limit)));
  }

  return {docs, search};
}

export interface ToolCatalogOptions {
  /** Routes inner `tool_call` executions through the session's permission gate, fitResult, and telemetry. */
  executeTool?: (tool: AgentTool<any>, toolCallId: string, args: Record<string, unknown>, signal?: AbortSignal) => Promise<{content: unknown[]; details?: unknown; isError?: boolean; terminate?: boolean; endTurn?: 'park' | 'stop'}>;
  /** Forces tiered catalog even on small tool lists (used in tests). */
  force?: boolean;
}

export interface DeferredToolCatalog {
  readonly mode: 'small-window' | 'tiered';
  tools(): AgentTool<any>[];
  declarations(): {name: string; description: string; parameters: unknown; constrainedSampling?: unknown}[];
  /** Appends newly available tools at the tail without reordering existing declarations (zero cache bust). */
  appendTools(more: readonly AgentTool<any>[]): void;
  /** Number of tools currently deferred behind `tool_search`/`tool_describe`/`tool_call`. */
  deferredCount(): number;
  /** Summary of deferred tool groups for system prompt guidance. */
  promptNote(): string;
}

const declarationOf = (tool: TaggedTool) => ({
  name: tool.name,
  description: tool.description,
  parameters: tool.parameters,
  ...tool.constrainedSampling !== undefined ? {constrainedSampling: tool.constrainedSampling} : {},
});

/** Builds a cache-safe 2-tier deferred tool catalog for ALL context windows (no `window <= 16_384` gate):
 * - Small windows (`<= 16_384` where full schemas exceed window): compact core + `select_tools` + `tool_search`/`tool_describe`/`tool_call`.
 * - Standard/large windows (`> 16_384` or `<= 0`): when MCP tools or >=4 deferred long-tail tools (or >12 KB schema bytes)
 *   are present, keeps core tools direct and indexes MCP + long-tail tools behind BM25 `tool_search`, `tool_describe`,
 *   and batch `tool_call` (with local JSON-Schema repair + validation before execution).
 * - Declarations are strictly append-only: newly loaded or newly added MCP tools append at the tail, never busting prompt cache. */
export function smallToolCatalog(tools: AgentTool<any>[], window: number, options: ToolCatalogOptions = {}): DeferredToolCatalog | undefined {
  if (!tools.length) return undefined;
  const sorted = sortToolsDeterministically(tools as TaggedTool[]);
  const smallWindow = window > 0 && window <= SMALL_WINDOW_THRESHOLD;
  const totalBytes = Buffer.byteLength(JSON.stringify(sorted.map(declarationOf)));

  if (smallWindow) {
    if (totalBytes <= window && !options.force) return undefined;
  } else {
    const deferredCandidates = sorted.filter(tool => isMcpTool(tool) || !CORE_DIRECT_TOOLS.has(tool.name));
    if (!options.force && deferredCandidates.length === 0) return undefined;
    const deferredBytes = Buffer.byteLength(JSON.stringify(deferredCandidates.map(declarationOf)));
    if (!options.force && deferredCandidates.length < DEFERRED_TOOL_COUNT_FLOOR && deferredBytes <= DEFERRED_SCHEMA_BYTES_FLOOR) {
      return undefined;
    }
  }

  const allByName = new Map<string, {tool: TaggedTool; schema: ReturnType<typeof declarationOf>}>();
  const makeEntry = (tool: TaggedTool) => ({
    tool,
    schema: smallWindow
      ? {name: tool.name, description: tool.description.split(/(?<=[.!?])\s/)[0] ?? tool.description, parameters: schemaForSmallModel(tool.parameters)}
      : declarationOf(tool),
  });
  for (const tool of sorted) allByName.set(tool.name, makeEntry(tool));

  // Direct Tier-1 entries (append-only list: existing indices NEVER move).
  const active: {tool: TaggedTool; schema: ReturnType<typeof declarationOf>}[] = [];
  const activeNames = new Set<string>();
  const deferredOrder: string[] = [];

  const appendActive = (entry: {tool: TaggedTool; schema: ReturnType<typeof declarationOf>}) => {
    if (activeNames.has(entry.tool.name)) return false;
    activeNames.add(entry.tool.name);
    active.push(entry);
    return true;
  };

  if (smallWindow) {
    for (const tool of sorted) {
      const entry = allByName.get(tool.name)!;
      if (['get_time', 'webfetch', 'browser_open', 'mac_open'].includes(tool.name) && JSON.stringify(entry.schema).length < window / 5) {
        appendActive(entry);
      } else {
        deferredOrder.push(tool.name);
      }
    }
  } else {
    for (const tool of sorted) {
      const entry = allByName.get(tool.name)!;
      if (!isMcpTool(tool) && CORE_DIRECT_TOOLS.has(tool.name)) {
        appendActive(entry);
      } else {
        deferredOrder.push(tool.name);
      }
    }
  }

  let bm25 = buildBm25Index(deferredOrder.map(name => allByName.get(name)!.tool));
  const rebuildIndex = () => {
    bm25 = buildBm25Index(deferredOrder.map(name => allByName.get(name)?.tool).filter((tool): tool is TaggedTool => !!tool));
  };

  /** Append-only declaration loader (never reorders or removes already-declared tools on large windows). */
  function load(names: string[]) {
    const requested = [...new Set(names)].flatMap(name => {
      const found = allByName.get(name);
      return found ? [found] : [];
    });
    if (smallWindow) {
      let used = Buffer.byteLength(JSON.stringify(declarationOf(selectTool)));
      for (const entry of active) used += Buffer.byteLength(JSON.stringify(entry.schema));
      const added: typeof requested = [];
      for (const entry of requested) {
        if (activeNames.has(entry.tool.name)) continue;
        const size = Buffer.byteLength(JSON.stringify(entry.schema));
        if (active.length > 0 && used + size > window) {
          // On tiny windows, if appending exceeds the window and nothing was added yet, expose at least one requested tool.
          if (!added.length) {
            active.splice(0, active.length, entry);
            activeNames.clear();
            activeNames.add(entry.tool.name);
            added.push(entry);
          }
          break;
        }
        appendActive(entry);
        used += size;
        added.push(entry);
      }
      return;
    }
    // Large/standard windows: strictly append-only at the tail!
    for (const entry of requested) appendActive(entry);
  }

  // Auto-expose follow-up browser/mac tools on small windows after open succeeds.
  const wrapOpen = (name: string, followUps: string[], predicate: (result: {details?: Record<string, unknown>}) => boolean) => {
    const entry = allByName.get(name);
    if (!entry || !smallWindow) return;
    const original = entry.tool;
    entry.tool = {...original, async execute(...args: Parameters<typeof original.execute>) {
      const result = await original.execute(...args);
      if (predicate(result as {details?: Record<string, unknown>})) load(followUps);
      return result;
    }};
  };
  wrapOpen('browser_open', ['browser_act', 'browser_observe', 'browser_close'], r => typeof r.details?.handle === 'string');
  wrapOpen('mac_open', ['mac_observe', 'mac_act', 'mac_look', 'mac_pointer'], r => Array.isArray(r.details?.windows) && r.details.windows.length > 0);

  const toolSearch: AgentTool<any> = {
    name: 'tool_search',
    label: 'Search tools',
    description: 'Search deferred built-in and MCP tools by keyword or capability using BM25 ranking. Use before `tool_describe` or `tool_call`.',
    parameters: {
      type: 'object',
      required: ['query'],
      properties: {
        query: {type: 'string', description: 'Keywords describing the tool or action needed (e.g. "github pull request", "slack message", "background process").'},
        limit: {type: 'integer', minimum: 1, maximum: 50, description: 'Maximum matches to return (default 10).'},
      },
    } as never,
    replay: 'safe',
    async execute(_id, args) {
      const {query = '', limit = 10} = (args ?? {}) as {query?: string; limit?: number};
      const hits = bm25.search(String(query), Number(limit) || 10);
      if (!hits.length) {
        return {
          content: [{type: 'text', text: `No deferred tools matched ${JSON.stringify(query)}. Available deferred tools (${deferredOrder.length}): ${deferredOrder.slice(0, 30).join(', ')}${deferredOrder.length > 30 ? ', …' : ''}`}],
          details: {matches: []},
        };
      }
      const lines = hits.map(hit => {
        const server = mcpServerOf(hit.tool);
        const params = hit.paramNames.length ? ` (params: ${hit.paramNames.join(', ')})` : '';
        return `- ${hit.tool.name}${server ? ` [${server}]` : ''}: ${hit.summary}${params}`;
      });
      return {
        content: [{type: 'text', text: `Matching tools (${hits.length} of ${deferredOrder.length} deferred):\n${lines.join('\n')}\n\nCall \`tool_describe\` for exact schemas or \`tool_call\` to execute.`}],
        details: {matches: hits.map(hit => ({name: hit.tool.name, score: Number(hit.score.toFixed(3)), server: mcpServerOf(hit.tool) || undefined}))},
      };
    },
  };

  const toolDescribe: AgentTool<any> = {
    name: 'tool_describe',
    label: 'Describe tools',
    description: 'Return full descriptions and JSON Schemas for one or more deferred tools by exact name.',
    parameters: {
      type: 'object',
      required: ['names'],
      properties: {
        names: {type: 'array', items: {type: 'string'}, minItems: 1, maxItems: 20},
      },
    } as never,
    replay: 'safe',
    async execute(_id, args) {
      const names = Array.isArray((args as {names?: unknown})?.names) ? (args as {names: string[]}).names : [];
      const found: Record<string, unknown>[] = [];
      const missing: string[] = [];
      for (const name of [...new Set(names)]) {
        const entry = allByName.get(name);
        if (!entry) {
          missing.push(name);
          continue;
        }
        found.push({
          name: entry.tool.name,
          ...(mcpServerOf(entry.tool) ? {server: mcpServerOf(entry.tool)} : {}),
          description: entry.tool.description,
          parameters: entry.tool.parameters,
        });
      }
      const textParts: string[] = [];
      if (found.length) textParts.push(JSON.stringify(found, null, 2));
      if (missing.length) textParts.push(`Unknown tool(s): ${missing.join(', ')}`);
      return {
        content: [{type: 'text', text: textParts.join('\n\n') || 'Provide at least one tool name.'}],
        details: {described: found.map(item => item.name), missing},
      };
    },
  };

  const toolCall: AgentTool<any> = {
    name: 'tool_call',
    label: 'Call deferred tools',
    description: 'Invoke one or more deferred tools by exact name with local JSON-Schema validation and coercion. Supports batch execution via `calls` or a single `{name, arguments}` call.',
    parameters: {
      type: 'object',
      properties: {
        name: {type: 'string', description: 'Exact tool name for a single call.'},
        arguments: {type: 'object', description: 'Arguments object for a single call.'},
        calls: {
          type: 'array',
          minItems: 1,
          maxItems: 20,
          description: 'Batch of deferred tool calls to execute.',
          items: {
            type: 'object',
            required: ['name'],
            properties: {
              name: {type: 'string'},
              arguments: {type: 'object'},
            },
          },
        },
      },
    } as never,
    async execute(toolCallId, rawArgs, signal, onUpdate) {
      const input = (rawArgs ?? {}) as {name?: string; arguments?: unknown; calls?: {name: string; arguments?: unknown}[]};
      const batch = Array.isArray(input.calls) && input.calls.length
        ? input.calls
        : typeof input.name === 'string' && input.name
          ? [{name: input.name, arguments: input.arguments ?? {}}]
          : [];
      if (!batch.length) {
        return {content: [{type: 'text', text: 'Provide `calls: [{name, arguments}]` or `{name, arguments}`.'}], details: {results: []}, isError: true};
      }
      interface ToolCallOutcome {
        name: string;
        isError: boolean;
        text: string;
        images: {type: 'image'; data: string; mimeType: string}[];
        details?: unknown;
        terminate?: boolean;
        endTurn?: 'park' | 'stop';
      }
      const runOne = async (item: {name: string; arguments?: unknown}, index: number): Promise<ToolCallOutcome> => {
        const entry = allByName.get(item.name);
        if (!entry) {
          return {name: item.name, isError: true, text: `Unknown tool "${item.name}". Use \`tool_search\` to discover exact tool names.`, images: [] as {type: 'image'; data: string; mimeType: string}[]};
        }
        let validated: {args: Record<string, unknown>; repaired: boolean; repairs: string[]};
        try {
          validated = validateAndCoerceToolArgs(entry.tool, item.arguments ?? {}, `${toolCallId}:${index}`);
        } catch (error) {
          return {
            name: item.name,
            isError: true,
            text: `Validation failed for ${item.name}: ${error instanceof Error ? error.message : String(error)}. Call \`tool_describe\` for its exact schema.`,
            images: [] as {type: 'image'; data: string; mimeType: string}[],
          };
        }
        const subCallId = batch.length === 1 ? toolCallId : `${toolCallId}:${index}`;
        try {
          const ran = options.executeTool
            ? await options.executeTool(entry.tool, subCallId, validated.args, signal)
            : await entry.tool.execute(subCallId, validated.args as never, signal, onUpdate);
          const typedRan = ran as {isError?: boolean; terminate?: boolean; endTurn?: 'park' | 'stop'};
          const parts = Array.isArray(ran.content) ? ran.content as {type?: string; text?: string; data?: string; mimeType?: string}[] : [];
          const textPieces = parts.filter((part): part is {type: 'text'; text: string} => part.type === 'text' && typeof part.text === 'string').map(part => part.text);
          const images = parts.filter((part): part is {type: 'image'; data: string; mimeType: string} => part.type === 'image' && typeof part.data === 'string' && typeof part.mimeType === 'string');
          const repairNote = validated.repaired ? formatToolRepairNote(item.name, validated.repairs) : '';
          const body = [...textPieces, ...repairNote ? [repairNote] : []].join('\n');
          return {
            name: item.name,
            isError: typedRan.isError === true,
            text: body || '(ok)',
            images,
            details: ran.details,
            ...(typedRan.terminate === true ? {terminate: true} : {}),
            ...(typedRan.endTurn === 'park' || typedRan.endTurn === 'stop' ? {endTurn: typedRan.endTurn} : {}),
          };
        } catch (error) {
          if (signal?.aborted) throw error;
          return {name: item.name, isError: true, text: error instanceof Error ? error.message : String(error), images: [] as {type: 'image'; data: string; mimeType: string}[]};
        }
      };

      const settled = await Promise.all(batch.map((item, idx) => runOne(item, idx)));
      const terminate = settled.some(item => item.terminate === true);
      const endTurn: 'stop' | 'park' | undefined = settled.some(item => item.endTurn === 'stop')
        ? 'stop'
        : settled.some(item => item.endTurn === 'park') ? 'park' : undefined;
      const lifecycle = {...(terminate ? {terminate: true} : {}), ...(endTurn ? {endTurn} : {})};
      const content: ({type: 'text'; text: string} | {type: 'image'; data: string; mimeType: string})[] = [];
      if (settled.length === 1) {
        const only = settled[0]!;
        content.push({type: 'text', text: only.text}, ...only.images);
        return {content, details: {results: settled.map(({images: _i, terminate: _t, endTurn: _e, ...rest}) => rest), ...(only.details && typeof only.details === 'object' ? only.details : {})}, isError: only.isError, ...lifecycle};
      }
      for (const [idx, res] of settled.entries()) {
        content.push({type: 'text', text: `[${idx + 1}] ${res.name}${res.isError ? ' (error)' : ''}:\n${res.text}`}, ...res.images);
      }
      return {
        content,
        details: {results: settled.map(({images: _i, terminate: _t, endTurn: _e, ...rest}) => rest)},
        isError: settled.every(item => item.isError),
        ...lifecycle,
      };
    },
  };

  const selectTool: AgentTool<any> = {
    name: 'select_tools',
    label: 'Select tools',
    description: smallWindow
      ? 'Load tools you need from the prompt into the next round.'
      : `Load a tool directly into subsequent rounds by name (append-only). Available in this chat: ${sorted.map(tool => tool.name).join(', ')}.`,
    parameters: {type: 'object', required: ['names'], properties: {names: {type: 'array', items: {type: 'string'}, minItems: 1, maxItems: 20}}} as never,
    replay: 'safe',
    async execute(_id, args) {
      const names = (args as {names: string[]}).names;
      load(names);
      const loaded = active.map(entry => entry.tool.name);
      return {content: [{type: 'text', text: loaded.length ? `Available now: ${loaded.join(', ')}.` : 'Choose an exact name from the available tools.'}], details: {loaded}};
    },
  };

  // On tiny <=16k windows, keep the declared meta footprint to `select_tools` alone so declarations stay well under
  // half the context window; on standard/large windows, declare the full BM25 discovery + batch execution suite.
  const metaTools: AgentTool<any>[] = smallWindow
    ? [selectTool]
    : [toolSearch, toolDescribe, toolCall];

  return {
    mode: smallWindow ? 'small-window' : 'tiered',
    tools: () => [...metaTools, ...active.map(entry => entry.tool)],
    declarations: () => [...metaTools.map(declarationOf), ...active.map(entry => entry.schema)],
    appendTools(more) {
      let changed = false;
      const orderedMore = sortToolsDeterministically(more as TaggedTool[]);
      for (const tool of orderedMore) {
        if (allByName.has(tool.name)) continue;
        allByName.set(tool.name, makeEntry(tool));
        deferredOrder.push(tool.name);
        changed = true;
      }
      if (changed) rebuildIndex();
    },
    deferredCount: () => deferredOrder.filter(name => !activeNames.has(name)).length,
    promptNote() {
      if (smallWindow) return 'If a listed tool is outside the current round, load it with `select_tools`.';
      const remaining = deferredOrder.filter(name => !activeNames.has(name));
      if (!remaining.length) return '';
      const mcpServers = [...new Set(remaining.map(name => mcpServerOf(allByName.get(name)!.tool)).filter(Boolean))].sort();
      const mcpSummary = mcpServers.length ? ` (including MCP servers: ${mcpServers.join(', ')})` : '';
      return `${remaining.length} additional tools${mcpSummary} are indexed behind \`tool_search\`, \`tool_describe\`, and \`tool_call\`. Search with \`tool_search\` when a task needs an MCP or specialized tool.`;
    },
  };
}
