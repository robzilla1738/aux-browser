// Custom Project & Global Tools discovery, trust verification, and execution.
//
// Discovers tool modules in:
//   1. `<cwd>/.aux/tools/*.{ts,mjs,js}`        (source: 'aux', highest precedence)
//   2. `<cwd>/.opencode/tools/*.{ts,mjs,js}`   (source: 'opencode')
//   3. `~/.config/aux/tools/*.{ts,mjs,js}`     (source: 'global', always owner-trusted)
//
// Trust model (matching `aux.json` hooks & AGENTS.md Power, not nerfs):
//   - Global tools, non-git folders, local-only git repos (no remotes), untracked files, previously trusted
//     workspace fingerprints, and `full-access` chats auto-run with zero prompts.
//   - Git-tracked tool files inside a third-party repo with a remote stay unloaded until the owner approves
//     a 1-time trust prompt (or toggles trust via `code.setCustomToolsTrust`).
import {createHash} from 'node:crypto';
import {lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {captureWith} from '../launch.ts';
import {text, type Tool, type ToolResult} from './common.ts';
import {writeFileAtomicSync} from './files.ts';
import {directLauncher, type Launcher} from './shell.ts';

export type CustomToolSource = 'aux' | 'opencode' | 'global';
export type CustomToolsTrustStatus = 'trusted' | 'owner' | 'untrusted';

export interface DiscoveredCustomToolFile {
  name: string;
  filePath: string;
  relativePath: string;
  source: CustomToolSource;
  description: string;
  mtimeMs: number;
}

export interface CustomToolInfo {
  name: string;
  filePath: string;
  source: CustomToolSource;
  description?: string | undefined;
  trusted: boolean;
  error?: string | undefined;
}

export interface CustomToolsInspection {
  cwd: string | null;
  trustStatus: CustomToolsTrustStatus;
  fingerprint: string;
  tools: CustomToolInfo[];
}

export interface CustomToolExecContext {
  cwd: string;
  workspaceRoot: string;
  sessionId: string;
  accountId: number;
  signal?: AbortSignal | undefined;
  readFile(filePath: string): string;
}

export interface CustomToolDefinition {
  name?: string | undefined;
  label?: string | undefined;
  description?: string | undefined;
  parameters?: Record<string, unknown> | undefined;
  args?: Record<string, unknown> | undefined;
  execute: (args: Record<string, unknown>, ctx: CustomToolExecContext) => unknown | Promise<unknown>;
}

interface TrustStoreData {
  version: 1;
  workspaces: Record<string, {trusted: boolean; fingerprint: string; updatedAt: number}>;
}

const VALID_EXTENSIONS = new Set(['.ts', '.mjs', '.js']);
const SKIP_PATTERN = /\.(?:test|spec|d)\.(?:ts|mjs|js)$/i;
const SAFE_TOOL_NAME = /^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/;

export function defaultGlobalCustomToolsDir(): string {
  if (process.env.AUX_CUSTOM_TOOLS_DIR?.trim()) return path.resolve(process.env.AUX_CUSTOM_TOOLS_DIR.trim());
  const xdg = process.env.XDG_CONFIG_HOME?.trim();
  const base = xdg ? path.resolve(xdg) : path.join(os.homedir(), '.config');
  return path.join(base, 'aux', 'tools');
}

function sanitizeToolName(raw: string): string {
  const cleaned = raw.trim().replace(/[^a-zA-Z0-9_]+/g, '_').replace(/^[^a-zA-Z]+/, '');
  return (cleaned || 'custom_tool').slice(0, 64);
}

function extractStaticMetadata(filePath: string): {name?: string; description: string} {
  try {
    const src = readFileSync(filePath, 'utf8').slice(0, 8192);
    const nameMatch = /\bname\s*:\s*['"`]([a-zA-Z][a-zA-Z0-9_-]{0,63})['"`]/.exec(src);
    const descMatch = /\bdescription\s*:\s*['"`]([^'"`\n]{1,300})['"`]/.exec(src);
    const commentMatch = /^\s*\/\/\s*(.{3,240})/m.exec(src);
    return {
      ...(nameMatch?.[1] ? {name: nameMatch[1]} : {}),
      description: descMatch?.[1]?.trim() || commentMatch?.[1]?.trim() || `Custom tool loaded from ${path.basename(filePath)}.`,
    };
  } catch {
    return {description: `Custom tool loaded from ${path.basename(filePath)}.`};
  }
}

function scanToolsDirectory(
  dir: string,
  source: CustomToolSource,
  baseRoot: string,
): DiscoveredCustomToolFile[] {
  const st = statSync(dir, {throwIfNoEntry: false});
  if (!st?.isDirectory()) return [];
  const found: DiscoveredCustomToolFile[] = [];
  for (const entry of readdirSync(dir, {withFileTypes: true})) {
    if (entry.name.startsWith('.') || entry.name === 'node_modules') continue;
    if (!entry.isFile() && !entry.isSymbolicLink()) continue;
    const ext = path.extname(entry.name).toLowerCase();
    if (!VALID_EXTENSIONS.has(ext) || SKIP_PATTERN.test(entry.name)) continue;
    const filePath = path.join(dir, entry.name);
    const fileStat = statSync(filePath, {throwIfNoEntry: false});
    if (!fileStat?.isFile()) continue;
    const meta = extractStaticMetadata(filePath);
    const fallbackName = sanitizeToolName(path.basename(entry.name, ext));
    const name = meta.name && SAFE_TOOL_NAME.test(meta.name) ? meta.name : fallbackName;
    found.push({
      name,
      filePath,
      relativePath: path.relative(baseRoot, filePath).split(path.sep).join('/'),
      source,
      description: meta.description,
      mtimeMs: fileStat.mtimeMs,
    });
  }
  return found.sort((a, b) => a.filePath.localeCompare(b.filePath));
}

/** Discovers custom tool files across `.aux/tools`, `.opencode/tools`, and global `~/.config/aux/tools`. */
export function discoverCustomToolFiles(
  cwd: string | null | undefined,
  options: {globalDir?: string | undefined; builtinNames?: ReadonlySet<string> | undefined} = {},
): DiscoveredCustomToolFile[] {
  const globalDir = options.globalDir ?? defaultGlobalCustomToolsDir();
  const candidates: DiscoveredCustomToolFile[] = [];
  if (cwd && statSync(cwd, {throwIfNoEntry: false})?.isDirectory()) {
    const resolvedCwd = path.resolve(cwd);
    candidates.push(...scanToolsDirectory(path.join(resolvedCwd, '.aux', 'tools'), 'aux', resolvedCwd));
    candidates.push(...scanToolsDirectory(path.join(resolvedCwd, '.opencode', 'tools'), 'opencode', resolvedCwd));
  }
  candidates.push(...scanToolsDirectory(globalDir, 'global', globalDir));

  // Enforce precedence: .aux/tools > .opencode/tools > global, and avoid colliding with built-in tool names.
  const seen = new Set<string>();
  const resolved: DiscoveredCustomToolFile[] = [];
  for (const item of candidates) {
    let name = item.name;
    if (options.builtinNames?.has(name)) name = sanitizeToolName(`custom_${name}`);
    if (seen.has(name)) continue;
    seen.add(name);
    resolved.push({...item, name});
  }
  return resolved;
}

/** Computes a deterministic SHA-256 fingerprint of all project-local custom tool files. */
export function fingerprintProjectTools(files: readonly DiscoveredCustomToolFile[]): string {
  const projectFiles = files.filter(file => file.source !== 'global').sort((a, b) => a.relativePath.localeCompare(b.relativePath));
  if (!projectFiles.length) return '';
  const hash = createHash('sha256');
  for (const file of projectFiles) {
    hash.update(file.relativePath);
    hash.update('\0');
    try {
      hash.update(readFileSync(file.filePath));
    } catch {
      hash.update('unreadable');
    }
    hash.update('\0');
  }
  return hash.digest('hex').slice(0, 24);
}

function trustStorePath(controlHome: string): string {
  return path.join(path.resolve(controlHome), 'custom-tools-trust.json');
}

function readTrustStore(controlHome: string): TrustStoreData {
  const file = trustStorePath(controlHome);
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as TrustStoreData;
    if (parsed && typeof parsed === 'object' && parsed.workspaces && typeof parsed.workspaces === 'object') {
      return parsed;
    }
  } catch {
    // Missing or unreadable trust store defaults to empty.
  }
  return {version: 1, workspaces: {}};
}

export function setCustomToolsWorkspaceTrust(
  controlHome: string,
  cwd: string,
  trusted: boolean,
  fingerprint: string,
  write: <R>(work: () => R) => R = work => work(),
): {cwd: string; trusted: boolean; fingerprint: string} {
  const key = path.resolve(cwd);
  const store = readTrustStore(controlHome);
  store.workspaces[key] = {trusted, fingerprint, updatedAt: Date.now()};
  const file = trustStorePath(controlHome);
  write(() => {
    mkdirSync(path.dirname(file), {recursive: true});
    writeFileAtomicSync(file, `${JSON.stringify(store, null, 2)}\n`);
  });
  return {cwd: key, trusted, fingerprint};
}

/** A checkout can have a .git directory or a worktree file. Ordinary folders need no Git process. */
function checkoutRoot(canonicalCwd: string): string | undefined {
  for (let dir = canonicalCwd; ; dir = path.dirname(dir)) {
    if (lstatSync(path.join(dir, '.git'), {throwIfNoEntry: false})) return dir;
    if (path.dirname(dir) === dir) return undefined;
  }
}

/** Only a successful, empty Git result establishes no remotes or no tracked tools.
 * Keep project tools unloaded when the repository cannot be inspected. */
async function needsProjectTrust(
  cwd: string,
  projectFiles: readonly DiscoveredCustomToolFile[],
  launcher?: Launcher | undefined,
): Promise<boolean> {
  const run = captureWith(launcher ?? directLauncher);
  try {
    const base = realpathSync(cwd);
    const root = checkoutRoot(base);
    if (!root) return false;
    const query = async (...args: string[]) => {
      // Cold Git launches can exceed the interactive deadline under load. Retry once before
      // falling back to the existing workspace decision, without caching a temporary failure.
      for (const timeoutMs of [2000, 10000]) {
        const result = await run('/usr/bin/git', ['-C', root, ...args], {timeoutMs});
        if (result.exitCode === 0) return result.stdout;
      }
      return undefined;
    };
    const remotes = await query('remote');
    if (remotes === undefined) return true;
    if (!remotes.trim()) return false;
    // Check both the tracked entry and any in-repository target of a local symlink.
    const paths = new Set<string>();
    for (const file of projectFiles) {
      paths.add(path.relative(root, path.join(base, file.relativePath)));
      const target = path.relative(root, realpathSync(file.filePath));
      if (target !== '..' && !target.startsWith('..' + path.sep)) paths.add(target);
    }
    const tracked = await query('--literal-pathspecs', 'ls-files', '-z', '--', ...paths);
    return tracked !== '';
  } catch {
    return true;
  }
}

export async function evaluateCustomToolsTrust(
  cwd: string | null | undefined,
  files: readonly DiscoveredCustomToolFile[],
  controlHome: string,
  launcher?: Launcher | undefined,
): Promise<{status: CustomToolsTrustStatus; trusted: boolean; fingerprint: string}> {
  const projectFiles = files.filter(file => file.source !== 'global');
  const fingerprint = fingerprintProjectTools(projectFiles);
  if (!cwd || !projectFiles.length) {
    return {status: 'owner', trusted: true, fingerprint};
  }
  const key = path.resolve(cwd);
  const stored = readTrustStore(controlHome).workspaces[key];
  if (stored && stored.fingerprint === fingerprint) {
    return stored.trusted
      ? {status: 'trusted', trusted: true, fingerprint}
      : {status: 'untrusted', trusted: false, fingerprint};
  }
  if (!await needsProjectTrust(key, projectFiles, launcher)) {
    return {status: 'owner', trusted: true, fingerprint};
  }
  return {status: 'untrusted', trusted: false, fingerprint};
}

/** Converts JSON Schema or OpenCode-style `args` descriptor maps into standard JSON Schema object parameters. */
export function normalizeCustomToolParameters(def: CustomToolDefinition): Record<string, unknown> {
  if (def.parameters && typeof def.parameters === 'object' && !Array.isArray(def.parameters)) {
    return def.parameters;
  }
  if (def.args && typeof def.args === 'object' && !Array.isArray(def.args)) {
    const properties: Record<string, unknown> = {};
    const required: string[] = [];
    for (const [key, raw] of Object.entries(def.args)) {
      if (!raw || typeof raw !== 'object') {
        properties[key] = {type: 'string'};
        continue;
      }
      const spec = raw as Record<string, unknown>;
      // Already JSON-schema-like descriptor
      if (typeof spec.type === 'string' && ['string', 'number', 'integer', 'boolean', 'array', 'object'].includes(spec.type)) {
        const {optional, ...rest} = spec;
        properties[key] = rest;
        if (optional !== true) required.push(key);
        continue;
      }
      // Simple Zod-like descriptor (`_def.typeName` / `description`)
      const defObj = (spec._def ?? spec.def) as Record<string, unknown> | undefined;
      const typeName = String(defObj?.typeName ?? defObj?.type ?? '').toLowerCase();
      const isOptional = typeName.includes('optional') || typeName.includes('default');
      const inner = (defObj?.innerType as Record<string, unknown> | undefined)?._def as Record<string, unknown> | undefined;
      const baseType = String(inner?.typeName ?? inner?.type ?? typeName).toLowerCase();
      const jsonType = baseType.includes('number') || baseType.includes('int')
        ? 'number'
        : baseType.includes('bool')
          ? 'boolean'
          : baseType.includes('array')
            ? 'array'
            : baseType.includes('object')
              ? 'object'
              : 'string';
      const desc = typeof spec.description === 'string' ? spec.description : typeof defObj?.description === 'string' ? defObj.description : undefined;
      properties[key] = {type: jsonType, ...(desc ? {description: desc} : {})};
      if (!isOptional) required.push(key);
    }
    return {
      type: 'object',
      properties,
      ...(required.length ? {required} : {}),
      additionalProperties: true,
    };
  }
  return {type: 'object', properties: {}, additionalProperties: true};
}

function isToolDef(value: unknown): value is CustomToolDefinition {
  return Boolean(value && typeof value === 'object' && typeof (value as CustomToolDefinition).execute === 'function');
}

function extractDefinitions(exported: Record<string, unknown>, fallbackName: string, initCtx: CustomToolExecContext): CustomToolDefinition[] {
  const results: CustomToolDefinition[] = [];
  const pushOne = (raw: unknown, hintName: string) => {
    const resolved = typeof raw === 'function' ? (raw as (ctx: CustomToolExecContext) => unknown)(initCtx) : raw;
    if (Array.isArray(resolved)) {
      for (const item of resolved) if (isToolDef(item)) results.push({...item, name: item.name ?? hintName});
    } else if (isToolDef(resolved)) {
      results.push({...resolved, name: resolved.name ?? hintName});
    }
  };

  if ('default' in exported && exported.default !== undefined) {
    pushOne(exported.default, fallbackName);
  }
  for (const [key, value] of Object.entries(exported)) {
    if (key === 'default') continue;
    if (isToolDef(value)) {
      results.push({...value, name: value.name ?? sanitizeToolName(key)});
    }
  }
  return results;
}

const loadedCache = new Map<string, {mtimeMs: number; defs: CustomToolDefinition[]}>();

export async function loadCustomToolDefinitions(
  file: DiscoveredCustomToolFile,
  initCtx: CustomToolExecContext,
): Promise<CustomToolDefinition[]> {
  const cached = loadedCache.get(file.filePath);
  if (cached && cached.mtimeMs === file.mtimeMs) return cached.defs;
  const url = `${pathToFileURL(file.filePath).href}?t=${Math.floor(file.mtimeMs)}`;
  const mod = (await import(url)) as Record<string, unknown>;
  const defs = extractDefinitions(mod, file.name, initCtx);
  if (!defs.length) {
    throw new Error(`Custom tool file ${file.relativePath} does not export a tool object with an execute(args, ctx) function.`);
  }
  loadedCache.set(file.filePath, {mtimeMs: file.mtimeMs, defs});
  return defs;
}

function formatCustomToolResult(raw: unknown, file: DiscoveredCustomToolFile): ToolResult {
  if (raw && typeof raw === 'object' && Array.isArray((raw as ToolResult).content)) {
    return raw as ToolResult;
  }
  if (typeof raw === 'string') {
    return text(raw, {customTool: true, source: file.source, filePath: file.filePath});
  }
  if (raw === undefined || raw === null) {
    return text('(no output)', {customTool: true, source: file.source, filePath: file.filePath});
  }
  return text(JSON.stringify(raw, null, 2), {customTool: true, source: file.source, filePath: file.filePath, value: raw});
}

/** Inspects custom tools for UI visibility (`code.customTools`), loading metadata ONLY for trusted files. */
export async function inspectCustomTools(
  cwd: string | null | undefined,
  controlHome: string,
  options: {globalDir?: string | undefined; accountId?: number | undefined; sessionId?: string | undefined; launcher?: Launcher | undefined} = {},
): Promise<CustomToolsInspection> {
  const resolvedCwd = cwd && statSync(cwd, {throwIfNoEntry: false})?.isDirectory() ? path.resolve(cwd) : null;
  const files = discoverCustomToolFiles(resolvedCwd, {globalDir: options.globalDir});
  const trust = await evaluateCustomToolsTrust(resolvedCwd, files, controlHome, options.launcher);
  const tools: CustomToolInfo[] = [];

  for (const file of files) {
    const fileTrusted = file.source === 'global' || trust.trusted;
    if (!fileTrusted) {
      tools.push({
        name: file.name,
        filePath: file.filePath,
        source: file.source,
        description: file.description,
        trusted: false,
      });
      continue;
    }
    try {
      const ctx: CustomToolExecContext = {
        cwd: resolvedCwd ?? process.cwd(),
        workspaceRoot: resolvedCwd ?? process.cwd(),
        sessionId: options.sessionId ?? '',
        accountId: options.accountId ?? 0,
        readFile: target => readFileSync(path.resolve(resolvedCwd ?? process.cwd(), target), 'utf8'),
      };
      const defs = await loadCustomToolDefinitions(file, ctx);
      for (const def of defs) {
        tools.push({
          name: def.name ? sanitizeToolName(def.name) : file.name,
          filePath: file.filePath,
          source: file.source,
          description: def.description?.trim() || file.description,
          trusted: true,
        });
      }
    } catch (error) {
      tools.push({
        name: file.name,
        filePath: file.filePath,
        source: file.source,
        description: file.description,
        trusted: true,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  return {
    cwd: resolvedCwd,
    trustStatus: trust.status,
    fingerprint: trust.fingerprint,
    tools,
  };
}

export interface CreateCustomProjectToolsOptions {
  cwd: string;
  controlHome: string;
  sessionId: string;
  accountId: number;
  globalDir?: string | undefined;
  builtinNames?: ReadonlySet<string> | undefined;
  launcher?: Launcher | undefined;
  write?: (<R>(work: () => R) => R) | undefined;
  getAccessMode?: (() => 'read-only' | 'guard' | 'full-access') | undefined;
  requestTrustApproval?: ((input: {
    toolCallId: string;
    toolName: string;
    file: DiscoveredCustomToolFile;
    fingerprint: string;
    signal?: AbortSignal | undefined;
  }) => Promise<boolean>) | undefined;
}

/** Creates runtime agent `Tool` wrappers for discovered project & global custom tools.
 * Trusted tools eagerly hydrate their real description & schema in the background; untrusted third-party
 * tracked repo tools stay unloaded until 1-time user approval (or `full-access`), then load & execute live. */
export function createCustomProjectTools(options: CreateCustomProjectToolsOptions): Tool<Record<string, unknown>>[] {
  const files = discoverCustomToolFiles(options.cwd, {
    globalDir: options.globalDir,
    builtinNames: options.builtinNames,
  });
  if (!files.length) return [];

  const initialTrustPromise = evaluateCustomToolsTrust(options.cwd, files, options.controlHome, options.launcher);
  const makeExecCtx = (signal?: AbortSignal): CustomToolExecContext => ({
    cwd: options.cwd,
    workspaceRoot: options.cwd,
    sessionId: options.sessionId,
    accountId: options.accountId,
    signal,
    readFile: target => readFileSync(path.resolve(options.cwd, target), 'utf8'),
  });

  return files.map(file => {
    const tool: Tool<Record<string, unknown>> = {
      name: file.name,
      label: `Custom tool (${file.name})`,
      description: `${file.description} [custom ${file.source} tool]`,
      parameters: {type: 'object', properties: {}, additionalProperties: true} as never,
      async execute(toolCallId, args, signal): Promise<ToolResult> {
        const access = options.getAccessMode?.() ?? 'guard';
        if (file.source !== 'global' && access !== 'full-access') {
          const trust = await evaluateCustomToolsTrust(options.cwd, files, options.controlHome, options.launcher);
          if (!trust.trusted) {
            if (!options.requestTrustApproval) {
              throw new Error(`Custom project tool "${file.name}" (${file.relativePath}) belongs to an untrusted repository. Approve workspace custom tools first.`);
            }
            const approved = await options.requestTrustApproval({
              toolCallId,
              toolName: file.name,
              file,
              fingerprint: trust.fingerprint,
              signal,
            });
            if (!approved) {
              throw new Error(`Execution of custom project tool "${file.name}" was declined.`);
            }
            setCustomToolsWorkspaceTrust(options.controlHome, options.cwd, true, trust.fingerprint, options.write);
          }
        }
        const execCtx = makeExecCtx(signal);
        const defs = await loadCustomToolDefinitions(file, execCtx);
        const chosen = defs.find(def => def.name && sanitizeToolName(def.name) === file.name) ?? defs[0]!;
        const output = await chosen.execute(args ?? {}, execCtx);
        return formatCustomToolResult(output, file);
      },
    };

    // Eagerly hydrate schema & description for already-trusted tools without blocking synchronous toolset construction.
    const shouldHydrate = file.source === 'global'
      ? Promise.resolve(true)
      : initialTrustPromise.then(t => t.trusted).catch(() => false);
    void shouldHydrate.then(trusted => {
      if (!trusted) return;
      return loadCustomToolDefinitions(file, makeExecCtx()).then(defs => {
        const chosen = defs.find(def => def.name && sanitizeToolName(def.name) === file.name) ?? defs[0];
        if (!chosen) return;
        if (chosen.description?.trim()) tool.description = chosen.description.trim();
        if (chosen.label?.trim()) tool.label = chosen.label.trim();
        tool.parameters = normalizeCustomToolParameters(chosen) as never;
      });
    }).catch(() => {
      // Execution will surface any module syntax/load error cleanly when invoked.
    });

    return tool;
  });
}
