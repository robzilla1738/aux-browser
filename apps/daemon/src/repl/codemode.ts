// Unified `tools.<namespace>.<name>(args)` RPC bridge for CodeMode REPL execution:
// - Exposes chat tools under semantic namespaces (`files`, `search`, `shell`, `web`, `lsp`, `skills`, `memory`, `code`, `mcp.<server>`)
// - Budgeted catalog summary (`tools.catalog({maxChars?})`)
// - Stale-module mtime detector (`StaleModuleTracker`)
// - Silent nested-error surfacing (`toolErrorsSince` — catches errors even if script swallowed them)
import {statSync} from 'node:fs';
import path from 'node:path';
import type {Tool, ToolResult} from '../tools/common.ts';

export const DEFAULT_CATALOG_BUDGET_CHARS = 4_000;

export interface NestedToolError {
  seq: number;
  tool: string;
  message: string;
  at: number;
}

export interface StaleModuleNotice {
  file: string;
  previousMtimeMs: number;
  currentMtimeMs: number;
}

const NAMESPACE_MAP: Readonly<Record<string, {namespace: string; alias?: string}>> = {
  read_file: {namespace: 'files', alias: 'read'},
  edit_file: {namespace: 'files', alias: 'edit'},
  write_file: {namespace: 'files', alias: 'write'},
  apply_patch: {namespace: 'files', alias: 'patch'},
  rg: {namespace: 'search'},
  fd: {namespace: 'search'},
  websearch: {namespace: 'search'},
  session_search: {namespace: 'search'},
  bash: {namespace: 'shell'},
  bash_interact: {namespace: 'shell', alias: 'interact'},
  bg_start: {namespace: 'shell'},
  bg_monitor: {namespace: 'shell'},
  bg_status: {namespace: 'shell'},
  bg_list: {namespace: 'shell'},
  bg_kill: {namespace: 'shell'},
  webfetch: {namespace: 'web', alias: 'fetch'},
  download: {namespace: 'web'},
  lsp_symbols: {namespace: 'lsp', alias: 'symbols'},
  lsp_hover: {namespace: 'lsp', alias: 'hover'},
  lsp_definition: {namespace: 'lsp', alias: 'definition'},
  lsp_references: {namespace: 'lsp', alias: 'references'},
  lsp_diagnostics: {namespace: 'lsp', alias: 'diagnostics'},
  lsp_rename: {namespace: 'lsp', alias: 'rename'},
  lsp_code_actions: {namespace: 'lsp', alias: 'codeActions'},
  lsp_implementation: {namespace: 'lsp', alias: 'implementation'},
  lsp_call_hierarchy: {namespace: 'lsp', alias: 'callHierarchy'},
  browser_console: {namespace: 'browser', alias: 'console'},
  browser_network: {namespace: 'browser', alias: 'network'},
  browser_screenshot_diff: {namespace: 'browser', alias: 'screenshotDiff'},
  skill_manage: {namespace: 'skills', alias: 'manage'},
  memory_search: {namespace: 'memory', alias: 'search'},
  memory_read: {namespace: 'memory', alias: 'read'},
  memory_write: {namespace: 'memory', alias: 'write'},
  pull_request: {namespace: 'code'},
  issue: {namespace: 'code'},
  dev_server: {namespace: 'code'},
  simulator: {namespace: 'code'},
};

const FILE_READ_TOOLS = new Set(['read_file']);
const FILE_MUTATION_TOOLS = new Set(['edit_file', 'write_file', 'apply_patch']);

function classifyTool(name: string): {namespace: string; member: string; alias?: string} {
  const mapped = NAMESPACE_MAP[name];
  if (mapped) return {namespace: mapped.namespace, member: name, ...(mapped.alias ? {alias: mapped.alias} : {})};
  // MCP tools follow `mcp__<server>__<tool>` or `<server>__<tool>`.
  const mcpMatch = /^(?:mcp__)?([A-Za-z0-9_-]+)__([A-Za-z0-9_.-]+)$/.exec(name);
  if (mcpMatch) return {namespace: `mcp_${mcpMatch[1]!}`, member: mcpMatch[2]!};
  return {namespace: 'other', member: name};
}

function summarizeParameters(tool: Tool<any>): string {
  const schema = tool.parameters as {properties?: Record<string, unknown>; required?: readonly string[]} | undefined;
  if (!schema?.properties) return '';
  const req = new Set(schema.required ?? []);
  return Object.keys(schema.properties)
    .slice(0, 8)
    .map(key => `${key}${req.has(key) ? '' : '?'}`)
    .join(', ');
}

/** Builds a compact, character-budgeted catalog of `tools.<ns>.<name>(args)` signatures for prompts or `tools.catalog()`. */
export function buildToolCatalogSummary(tools: readonly Tool<any>[], maxChars = DEFAULT_CATALOG_BUDGET_CHARS): string {
  if (!tools.length) return 'No RPC tools attached.';
  const groups = new Map<string, string[]>();
  for (const tool of tools) {
    if (tool.name === 'repl') continue;
    const {namespace, member, alias} = classifyTool(tool.name);
    const params = summarizeParameters(tool);
    const entry = alias
      ? `${alias} (${member})(${params})`
      : `${member}(${params})`;
    let list = groups.get(namespace);
    if (!list) groups.set(namespace, list = []);
    list.push(entry);
  }
  const lines: string[] = ['Available CodeMode RPC tools (`await tools.<ns>.<fn>(args)`):'];
  let used = lines[0]!.length;
  for (const [namespace, entries] of [...groups.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    const line = `- tools.${namespace}: ${entries.join(', ')}`;
    if (used + line.length + 1 > maxChars) {
      lines.push(`… [catalog truncated at ${maxChars} chars]`);
      break;
    }
    lines.push(line);
    used += line.length + 1;
  }
  return lines.join('\n');
}

/** Tracks mtimes of files read or watched across REPL steps to flag stale on-disk changes. */
export class StaleModuleTracker {
  readonly #known = new Map<string, number>();

  observe(filePath: string): void {
    const resolved = path.resolve(filePath);
    const st = statSync(resolved, {throwIfNoEntry: false});
    if (st?.isFile()) this.#known.set(resolved, st.mtimeMs);
  }

  /** Updates expected mtime after a file was written by this session itself. */
  recordOwnWrite(filePath: string): void {
    this.observe(filePath);
  }

  /** Checks all observed files and returns those whose on-disk mtime changed externally since last observation. */
  checkStale(): StaleModuleNotice[] {
    const stale: StaleModuleNotice[] = [];
    for (const [file, prevMtime] of this.#known) {
      const st = statSync(file, {throwIfNoEntry: false});
      if (!st?.isFile()) continue;
      if (st.mtimeMs > prevMtime + 0.5) {
        stale.push({file, previousMtimeMs: prevMtime, currentMtimeMs: st.mtimeMs});
        this.#known.set(file, st.mtimeMs);
      }
    }
    return stale;
  }

  get trackedCount(): number {
    return this.#known.size;
  }
}

export interface CodeModeToolBridge {
  /** Global `tools` namespace object passed into QuickJS (`tools.files.read(...)`, `tools.search.rg(...)`, `tools.catalog()`). */
  readonly toolsGlobal: Record<string, unknown>;
  /** Current monotonic error sequence mark (capture before a step, pass to `errorsSince` after). */
  errorMark(): number;
  /** All nested tool errors recorded strictly after `mark` (including ones caught/swallowed inside the script). */
  errorsSince(mark: number): NestedToolError[];
  /** Checks tracked module/file mtimes and returns any externally modified files. */
  checkStaleModules(): StaleModuleNotice[];
  /** Manually observe a file path for stale-module detection. */
  observeFile(filePath: string): void;
  /** Budgeted catalog summary string. */
  catalog(maxChars?: number): string;
}

function unwrapToolResult(result: ToolResult): {text: string; isError: boolean; details?: Record<string, unknown>} {
  const joined = result.content
    .filter((part): part is {type: 'text'; text: string} => part.type === 'text')
    .map(part => part.text)
    .join('\n');
  return {
    text: joined,
    isError: result.isError === true,
    ...(result.details ? {details: result.details} : {}),
  };
}

/** Creates the unified `tools.<namespace>.<name>(args)` RPC bridge for a REPL session. */
export function createCodeModeToolBridge(
  tools: readonly Tool<any>[],
  options: {
    cwd?: string | undefined;
    signal?: (() => AbortSignal | undefined) | undefined;
    admit?: (() => void) | undefined;
  } = {},
): CodeModeToolBridge {
  const staleTracker = new StaleModuleTracker();
  const errorLog: NestedToolError[] = [];
  let errorSeq = 0;
  let callCounter = 0;

  const recordError = (toolName: string, message: string) => {
    errorSeq++;
    errorLog.push({seq: errorSeq, tool: toolName, message: message.slice(0, 400), at: Date.now()});
    if (errorLog.length > 100) errorLog.splice(0, errorLog.length - 100);
  };

  const trackPathArg = (toolName: string, args: unknown, isWrite: boolean) => {
    if (!args || typeof args !== 'object') return;
    const obj = args as {path?: unknown; file_path?: unknown};
    const raw = typeof obj.path === 'string' ? obj.path : typeof obj.file_path === 'string' ? obj.file_path : undefined;
    if (!raw) return;
    const resolved = path.isAbsolute(raw) ? raw : path.resolve(options.cwd ?? process.cwd(), raw);
    if (isWrite) staleTracker.recordOwnWrite(resolved);
    else staleTracker.observe(resolved);
  };

  const wrapTool = (tool: Tool<any>) => {
    return async (rawArgs: Record<string, unknown> = {}) => {
      options.admit?.();
      const args = tool.prepareArguments ? tool.prepareArguments(rawArgs) : rawArgs;
      const callId = `repl-rpc-${++callCounter}`;
      try {
        const result = await tool.execute(callId, args as never, options.signal?.());
        const unwrapped = unwrapToolResult(result);
        if (FILE_READ_TOOLS.has(tool.name) && !unwrapped.isError) trackPathArg(tool.name, args, false);
        if (FILE_MUTATION_TOOLS.has(tool.name) && !unwrapped.isError) trackPathArg(tool.name, args, true);
        if (unwrapped.isError) {
          recordError(tool.name, unwrapped.text || `${tool.name} returned an error`);
        }
        return unwrapped;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        recordError(tool.name, message);
        throw error;
      }
    };
  };

  const namespaces: Record<string, Record<string, unknown>> = {};
  const direct: Record<string, unknown> = {};

  for (const tool of tools) {
    if (tool.name === 'repl') continue;
    const fn = wrapTool(tool);
    const {namespace, member, alias} = classifyTool(tool.name);
    let group = namespaces[namespace];
    if (!group) namespaces[namespace] = group = {};
    group[member] = fn;
    if (alias && !(alias in group)) group[alias] = fn;
    direct[tool.name] = fn;
  }

  const catalog = (maxChars = DEFAULT_CATALOG_BUDGET_CHARS) => buildToolCatalogSummary(tools, maxChars);

  const toolsGlobal: Record<string, unknown> = {
    ...direct,
    ...namespaces,
    catalog: (opts?: {maxChars?: number}) => catalog(opts?.maxChars ?? DEFAULT_CATALOG_BUDGET_CHARS),
    watchFile: (filePath: string) => {
      const resolved = path.isAbsolute(filePath) ? filePath : path.resolve(options.cwd ?? process.cwd(), filePath);
      staleTracker.observe(resolved);
      return resolved;
    },
    staleFiles: () => staleTracker.checkStale(),
    recentErrors: (limit = 10) => errorLog.slice(-Math.max(1, Math.min(50, limit))),
  };

  return {
    toolsGlobal,
    errorMark: () => errorSeq,
    errorsSince: mark => errorLog.filter(entry => entry.seq > mark),
    checkStaleModules: () => staleTracker.checkStale(),
    observeFile: filePath => staleTracker.observe(filePath),
    catalog,
  };
}
