// Lazy per-repo LSP server manager with auto-detection, 7-minute idle shutdown, post-edit diagnostics,
// workspace/document symbol queries, hover lookup, and `globalThis.__auxLsp` bridge for Quick Open `@symbol`. This Mac's
// servers are found on the login shell's PATH and run through the daemon's launcher (launch.ts), as the formatter is.
import {accessSync, constants, existsSync, readFileSync, realpathSync, statSync} from 'node:fs';
import path from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {supervisedProcesses} from '../code/processes.ts';
import {findProgram, programEnv, programLauncher, programPath} from '../launch.ts';
import {LspClient, type LspDiagnostic, type LspHoverResponse, type LspRange, type LspRawSymbol} from './client.ts';

export const DEFAULT_LSP_IDLE_MS = 7 * 60_000; // 7 minutes (within 5–10m target)
export const DEFAULT_DIAGNOSTICS_WAIT_MS = 2_500;
export const DEFAULT_DIAGNOSTICS_SETTLE_MS = 250;

export interface LspServerSpec {
  id: string;
  extensions: readonly string[];
  languageIds: Readonly<Record<string, string>>;
  rootMarkers: readonly string[];
  /** Servers an npm package ships (TypeScript 7's `tsc --lsp`), tried in order before `candidates`: the copy the project
   * resolves (the nearest `node_modules/<name>` up from its root) or, with `onPath` and when the project has no copy, the
   * copy whose `bin` is on the login PATH; used when that copy's major version is at least `minMajor`. */
  packaged?: readonly {name: string; bin: string; args: readonly string[]; minMajor?: number; onPath?: boolean; pullDiagnostics?: true}[];
  /** Candidate commands in priority order (checked locally in node_modules/.bin first, then the login PATH).
   * `pullDiagnostics`: the server gives diagnostics only when asked (`textDocument/diagnostic`), not by publishing them. */
  candidates: readonly {command: string; args: readonly string[]; localBin?: string; xcrunTool?: string; pullDiagnostics?: true}[];
  initializationOptions?: Record<string, unknown>;
}

export interface LspSymbolMatch {
  name: string;
  kind: string;
  containerName?: string;
  /** Repo-relative path (matches `code.searchFiles`), falling back to absolute path if outside root. */
  path: string;
  relativePath: string;
  absolutePath: string;
  /** 1-based line number. */
  line: number;
  /** 0-based character offset. */
  character: number;
  endLine?: number;
  endCharacter?: number;
}

export interface LspHoverResult {
  contents: string;
  line?: number;
  character?: number;
}

export interface LspFileDiagnostic {
  severity: 'error' | 'warning' | 'info' | 'hint';
  line: number;
  character: number;
  /** Where it ends: 1-based line and character, as `line` and `character` count. */
  endLine?: number;
  endCharacter?: number;
  source?: string;
  code?: string | number;
  message: string;
}

/** A place a server pointed to (a definition or a reference): `path` is repo-relative when `inside` the repository. */
export interface LspLocation {
  path: string;
  absolutePath: string;
  inside: boolean;
  /** 1-based. */
  line: number;
  /** 0-based UTF-16 offset, as LSP counts. */
  character: number;
  endLine: number;
  endCharacter: number;
}

/** A language server that was found but couldn't start: its id, and what it or its start said. */
export interface LspStartFailure {
  server: string;
  reason: string;
}

/** A buffer's diagnostics: `fresh` is false when the server hadn't published for this text in time. */
export interface LspTextDiagnostics {
  server: string;
  fresh: boolean;
  diagnostics: LspFileDiagnostic[];
}

export interface LspTextEdit {
  range: LspRange;
  newText: string;
}

export interface LspFileTextEdits {
  path: string;
  absolutePath: string;
  inside: boolean;
  edits: LspTextEdit[];
}

export interface LspWorkspaceEditSummary {
  server: string;
  files: LspFileTextEdits[];
  totalEdits: number;
}

export interface LspCodeActionItem {
  index: number;
  title: string;
  kind?: string;
  isPreferred?: boolean;
  hasEdit: boolean;
  files: LspFileTextEdits[];
  /** Raw action retained for `codeAction/resolve` when the server defers edit materialization. */
  raw?: unknown;
}

export interface LspCallHierarchyItem {
  name: string;
  kind: string;
  detail?: string;
  path: string;
  absolutePath: string;
  inside: boolean;
  line: number;
  character: number;
  endLine: number;
  endCharacter: number;
}

export interface LspCallHierarchyCall {
  item: LspCallHierarchyItem;
  fromRanges: Array<{line: number; character: number; endLine: number; endCharacter: number}>;
}

export interface LspCallHierarchyResult {
  server: string;
  item: LspCallHierarchyItem;
  incoming: LspCallHierarchyCall[];
  outgoing: LspCallHierarchyCall[];
}

/** User-configurable custom LSP server entry (from `aux.json` `lsp` / `lspServers` or global Settings). */
export interface CustomLspServerConfig {
  id?: string;
  command?: string | readonly string[];
  args?: readonly string[];
  extensions?: readonly string[];
  languageIds?: Readonly<Record<string, string>>;
  rootMarkers?: readonly string[];
  initializationOptions?: Record<string, unknown>;
  pullDiagnostics?: boolean;
  localBin?: string;
  disabled?: boolean;
}

const SYMBOL_KIND_NAMES: Readonly<Record<number, string>> = {
  1: 'file', 2: 'module', 3: 'namespace', 4: 'package', 5: 'class', 6: 'method', 7: 'property',
  8: 'field', 9: 'constructor', 10: 'enum', 11: 'interface', 12: 'function', 13: 'variable',
  14: 'constant', 15: 'string', 16: 'number', 17: 'boolean', 18: 'array', 19: 'object',
  20: 'key', 21: 'null', 22: 'enumMember', 23: 'struct', 24: 'event', 25: 'operator', 26: 'typeParameter',
};

const SEVERITY_NAMES: Readonly<Record<number, LspFileDiagnostic['severity']>> = {
  1: 'error',
  2: 'warning',
  3: 'info',
  4: 'hint',
};

export const BUILTIN_LSP_SERVERS: readonly LspServerSpec[] = [
  {
    id: 'typescript',
    extensions: ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs'],
    languageIds: {
      '.ts': 'typescript', '.tsx': 'typescriptreact', '.mts': 'typescript', '.cts': 'typescript',
      '.js': 'javascript', '.jsx': 'javascriptreact', '.mjs': 'javascript', '.cjs': 'javascript',
    },
    rootMarkers: ['tsconfig.json', 'jsconfig.json', 'package.json'],
    // TypeScript 7 is native and has no tsserver.js, which typescript-language-server needs: its own `tsc --lsp --stdio`
    // serves it (as `tsgo` does in its preview, @typescript/native-preview), and publishes no diagnostics, only answers for
    // them. The project's TypeScript decides; a global one only when the project has none.
    packaged: [
      {name: 'typescript', bin: 'tsc', args: ['--lsp', '--stdio'], minMajor: 7, onPath: true, pullDiagnostics: true},
      {name: '@typescript/native-preview', bin: 'tsgo', args: ['--lsp', '--stdio'], pullDiagnostics: true},
    ],
    candidates: [
      {command: 'typescript-language-server', args: ['--stdio'], localBin: 'typescript-language-server'},
      {command: 'tsgo', args: ['--lsp', '--stdio'], pullDiagnostics: true},
    ],
  },
  {
    id: 'python',
    extensions: ['.py', '.pyi'],
    languageIds: {'.py': 'python', '.pyi': 'python'},
    rootMarkers: ['pyproject.toml', 'pyrightconfig.json', 'setup.py', 'requirements.txt'],
    candidates: [
      {command: 'basedpyright-langserver', args: ['--stdio']},
      {command: 'pyright-langserver', args: ['--stdio'], localBin: 'pyright-langserver'},
    ],
  },
  {
    id: 'rust',
    extensions: ['.rs'],
    languageIds: {'.rs': 'rust'},
    rootMarkers: ['Cargo.toml'],
    candidates: [{command: 'rust-analyzer', args: []}],
  },
  {
    id: 'go',
    extensions: ['.go'],
    languageIds: {'.go': 'go'},
    rootMarkers: ['go.mod'],
    candidates: [{command: 'gopls', args: ['serve']}],
  },
  {
    id: 'swift',
    extensions: ['.swift'],
    languageIds: {'.swift': 'swift'},
    rootMarkers: ['Package.swift'],
    candidates: [{command: 'sourcekit-lsp', args: [], xcrunTool: 'sourcekit-lsp'}],
  },
  {
    id: 'clangd',
    extensions: ['.c', '.cc', '.cpp', '.cxx', '.h', '.hh', '.hpp', '.m', '.mm'],
    languageIds: {
      '.c': 'c', '.h': 'c', '.cc': 'cpp', '.cpp': 'cpp', '.cxx': 'cpp',
      '.hh': 'cpp', '.hpp': 'cpp', '.m': 'objective-c', '.mm': 'objective-cpp',
    },
    rootMarkers: ['compile_commands.json', 'CMakeLists.txt', '.clangd'],
    candidates: [{command: 'clangd', args: ['--background-index=false']}],
  },
  {
    id: 'ruby',
    extensions: ['.rb', '.rake', '.gemspec'],
    languageIds: {'.rb': 'ruby', '.rake': 'ruby', '.gemspec': 'ruby'},
    rootMarkers: ['Gemfile', '.ruby-version'],
    candidates: [
      {command: 'ruby-lsp', args: []},
      {command: 'solargraph', args: ['stdio']},
    ],
  },
  {
    id: 'java',
    extensions: ['.java'],
    languageIds: {'.java': 'java'},
    rootMarkers: ['pom.xml', 'build.gradle', 'build.gradle.kts', 'settings.gradle', 'settings.gradle.kts'],
    candidates: [{command: 'jdtls', args: []}],
  },
  {
    id: 'kotlin',
    extensions: ['.kt', '.kts'],
    languageIds: {'.kt': 'kotlin', '.kts': 'kotlin'},
    rootMarkers: ['build.gradle.kts', 'build.gradle', 'settings.gradle.kts', 'pom.xml'],
    candidates: [{command: 'kotlin-language-server', args: []}],
  },
  {
    id: 'elixir',
    extensions: ['.ex', '.exs'],
    languageIds: {'.ex': 'elixir', '.exs': 'elixir'},
    rootMarkers: ['mix.exs'],
    candidates: [
      {command: 'elixir-ls', args: []},
      {command: 'lexical', args: ['server']},
    ],
  },
  {
    id: 'php',
    extensions: ['.php'],
    languageIds: {'.php': 'php'},
    rootMarkers: ['composer.json'],
    candidates: [
      {command: 'intelephense', args: ['--stdio'], localBin: 'intelephense'},
      {command: 'phpactor', args: ['language-server']},
    ],
  },
  {
    id: 'terraform',
    extensions: ['.tf', '.tfvars'],
    languageIds: {'.tf': 'terraform', '.tfvars': 'terraform-vars'},
    rootMarkers: ['.terraform.lock.hcl', 'main.tf', 'versions.tf'],
    candidates: [{command: 'terraform-ls', args: ['serve']}],
  },
  {
    id: 'svelte',
    extensions: ['.svelte'],
    languageIds: {'.svelte': 'svelte'},
    rootMarkers: ['svelte.config.js', 'svelte.config.ts', 'package.json'],
    candidates: [{command: 'svelteserver', args: ['--stdio'], localBin: 'svelteserver'}],
  },
  {
    id: 'vue',
    extensions: ['.vue'],
    languageIds: {'.vue': 'vue'},
    rootMarkers: ['nuxt.config.ts', 'nuxt.config.js', 'vite.config.ts', 'package.json'],
    candidates: [{command: 'vue-language-server', args: ['--stdio'], localBin: 'vue-language-server'}],
  },
  {
    id: 'astro',
    extensions: ['.astro'],
    languageIds: {'.astro': 'astro'},
    rootMarkers: ['astro.config.mjs', 'astro.config.ts', 'astro.config.js', 'package.json'],
    candidates: [{command: 'astro-ls', args: ['--stdio'], localBin: 'astro-ls'}],
  },
];

function isInsideDir(dir: string, root: string): boolean {
  const rel = path.relative(root, dir);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function normalizeCustomEntry(id: string, raw: CustomLspServerConfig): {spec?: LspServerSpec; disabled?: boolean; id: string} | null {
  const cleanId = id.trim();
  if (!cleanId) return null;
  if (raw.disabled === true) return {id: cleanId, disabled: true};
  const commandParts = Array.isArray(raw.command)
    ? raw.command.filter((part): part is string => typeof part === 'string' && part.length > 0)
    : typeof raw.command === 'string' && raw.command.trim()
      ? [raw.command.trim()]
      : [];
  const cmd = commandParts[0];
  const args = [
    ...commandParts.slice(1),
    ...(Array.isArray(raw.args) ? raw.args.filter((a): a is string => typeof a === 'string') : []),
  ];
  const extensions = Array.isArray(raw.extensions)
    ? raw.extensions
        .filter((ext): ext is string => typeof ext === 'string' && ext.trim().length > 0)
        .map(ext => (ext.startsWith('.') ? ext.toLowerCase() : `.${ext.toLowerCase()}`))
    : [];
  if (!cmd || !extensions.length) return null;
  const languageIds: Record<string, string> = {};
  for (const ext of extensions) {
    const customLang = raw.languageIds?.[ext] ?? raw.languageIds?.[ext.slice(1)];
    languageIds[ext] = typeof customLang === 'string' && customLang.trim() ? customLang.trim() : cleanId;
  }
  const rootMarkers = Array.isArray(raw.rootMarkers)
    ? raw.rootMarkers.filter((m): m is string => typeof m === 'string' && m.trim().length > 0)
    : [];
  return {
    id: cleanId,
    spec: {
      id: cleanId,
      extensions,
      languageIds,
      rootMarkers,
      candidates: [{
        command: cmd,
        args,
        ...(typeof raw.localBin === 'string' && raw.localBin.trim() ? {localBin: raw.localBin.trim()} : {}),
        ...(raw.pullDiagnostics ? {pullDiagnostics: true as const} : {}),
      }],
      ...(raw.initializationOptions && typeof raw.initializationOptions === 'object' ? {initializationOptions: raw.initializationOptions} : {}),
    },
  };
}

/** Parses custom LSP server config from a parsed `aux.json` or settings object (`lsp` map and/or `lspServers` array). */
export function parseCustomLspConfig(raw: unknown): {overrides: LspServerSpec[]; disabled: Set<string>} {
  const overrides: LspServerSpec[] = [];
  const disabled = new Set<string>();
  if (!raw || typeof raw !== 'object') return {overrides, disabled};
  const record = raw as {lsp?: unknown; lspServers?: unknown};
  const ingest = (id: string, entry: unknown) => {
    if (!entry || typeof entry !== 'object') return;
    const normalized = normalizeCustomEntry(id, entry as CustomLspServerConfig);
    if (!normalized) return;
    if (normalized.disabled) disabled.add(normalized.id);
    else if (normalized.spec) overrides.push(normalized.spec);
  };
  if (record.lsp && typeof record.lsp === 'object' && !Array.isArray(record.lsp)) {
    for (const [id, entry] of Object.entries(record.lsp as Record<string, unknown>)) ingest(id, entry);
  }
  if (Array.isArray(record.lspServers)) {
    for (const entry of record.lspServers) {
      if (entry && typeof entry === 'object' && typeof (entry as {id?: unknown}).id === 'string') {
        ingest((entry as {id: string}).id, entry);
      }
    }
  }
  return {overrides, disabled};
}

let globalCustomServers: readonly LspServerSpec[] = [];
let globalDisabledServers: ReadonlySet<string> = new Set();

/** Registers user-configured global custom LSP servers (from Aux Settings) merged with built-in and `aux.json` servers. */
export function setGlobalCustomLspServers(config: unknown): void {
  const parsed = parseCustomLspConfig(config);
  globalCustomServers = parsed.overrides;
  globalDisabledServers = parsed.disabled;
}

const auxJsonLspCache = new Map<string, {stamp: string; parsed: {overrides: LspServerSpec[]; disabled: Set<string>}}>();

/** Reads and mtime-caches custom LSP server definitions from `<workspaceRoot>/aux.json` (if present). */
export function readWorkspaceLspConfig(workspaceRoot: string): {overrides: LspServerSpec[]; disabled: Set<string>} {
  const file = path.join(path.resolve(workspaceRoot), 'aux.json');
  const st = statSync(file, {throwIfNoEntry: false});
  if (!st?.isFile()) {
    auxJsonLspCache.delete(file);
    return {overrides: [], disabled: new Set()};
  }
  const stamp = `${st.mtimeMs}:${st.size}`;
  const cached = auxJsonLspCache.get(file);
  if (cached?.stamp === stamp) return cached.parsed;
  let parsed = {overrides: [] as LspServerSpec[], disabled: new Set<string>()};
  try {
    parsed = parseCustomLspConfig(JSON.parse(readFileSync(file, 'utf8')));
  } catch {
    // Malformed aux.json fails open.
  }
  auxJsonLspCache.set(file, {stamp, parsed});
  return parsed;
}

function isExecutable(file: string): boolean {
  try {
    accessSync(file, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function findLocalNodeBin(startDir: string, binName: string, stopAt?: string): string | undefined {
  let current = path.resolve(startDir);
  const boundary = stopAt ? path.resolve(stopAt) : undefined;
  if (boundary && !isInsideDir(current, boundary)) return undefined;
  while (true) {
    const candidate = path.join(current, 'node_modules', '.bin', binName);
    if (isExecutable(candidate)) return candidate;
    if (boundary && current === boundary) return undefined;
    const parent = path.dirname(current);
    if (parent === current) return undefined;
    current = parent;
  }
}

/** The folder of npm package `name` as a project at `startDir` resolves it: under the nearest `node_modules` up from there. */
function findProjectPackage(startDir: string, name: string): string | undefined {
  for (let current = path.resolve(startDir); ; current = path.dirname(current)) {
    const dir = path.join(current, 'node_modules', name);
    if (existsSync(path.join(dir, 'package.json'))) return dir;
    if (path.dirname(current) === current) return undefined;
  }
}

/** The folder of the package an installed program belongs to: the nearest `package.json` up from where its file really is. */
function packageOfProgram(file: string): string | undefined {
  let current: string;
  try {
    current = path.dirname(realpathSync(file));
  } catch {
    return undefined;
  }
  for (; ; current = path.dirname(current)) {
    if (existsSync(path.join(current, 'package.json'))) return current;
    if (path.dirname(current) === current) return undefined;
  }
}

export type PackagedServer = NonNullable<LspServerSpec['packaged']>[number];

/** Where `entry`'s program is in the package at `dir`, from its `package.json` text, when that package is `entry.name` at
 * `entry.minMajor` or later; the program file isn't checked. Shared with SSH hosts (ssh/remote-tooling.ts). */
export function packagedBin(dir: string, manifestText: string, entry: PackagedServer): string | undefined {
  let manifest: {name?: unknown; version?: unknown; bin?: unknown};
  try {
    manifest = JSON.parse(manifestText) as typeof manifest;
  } catch {
    return undefined;
  }
  const major = typeof manifest.version === 'string' ? Number.parseInt(manifest.version, 10) : Number.NaN;
  if (manifest.name !== entry.name || (entry.minMajor !== undefined && !(major >= entry.minMajor))) return undefined;
  const bin = manifest.bin && typeof manifest.bin === 'object' ? (manifest.bin as Record<string, unknown>)[entry.bin] : undefined;
  return typeof bin === 'string' ? path.posix.resolve(dir, bin) : undefined;
}

/** `entry`'s program in the package at `dir` here, when it is the package `entry` asks for and its program can run. */
function packagedProgram(dir: string, entry: PackagedServer): string | undefined {
  let manifestText: string;
  try {
    manifestText = readFileSync(path.join(dir, 'package.json'), 'utf8');
  } catch {
    return undefined;
  }
  const program = packagedBin(dir, manifestText, entry);
  return program && isExecutable(program) ? program : undefined;
}

function findUpProjectRoot(startDir: string, markers: readonly string[], stopAt?: string): string | null {
  let current = path.resolve(startDir);
  const boundary = stopAt ? path.resolve(stopAt) : undefined;
  if (boundary && !isInsideDir(current, boundary)) return null;
  while (true) {
    if (markers.some(marker => existsSync(path.join(current, marker)))) return current;
    if (existsSync(path.join(current, '.git'))) return current;
    if (boundary && current === boundary) return null;
    const parent = path.dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

function findUpRoot(startDir: string, markers: readonly string[], fallback: string): string {
  return findUpProjectRoot(startDir, markers, fallback) ?? path.resolve(fallback);
}

export type ServerBinary = {command: string; args: readonly string[]; pullDiagnostics?: true};
export const serverBinary = (command: string, from: {args: readonly string[]; pullDiagnostics?: true}): ServerBinary =>
  ({command, args: from.args, ...from.pullDiagnostics ? {pullDiagnostics: true} : {}});

/** The server installed for `spec` under `workspaceRoot`, looked for on `searchPath`, or null. */
async function findServerBinary(spec: LspServerSpec, workspaceRoot: string, searchPath: string): Promise<ServerBinary | null> {
  for (const entry of spec.packaged ?? []) {
    const onPath = entry.onPath ? findProgram(entry.bin, searchPath) : undefined;
    const dir = findProjectPackage(workspaceRoot, entry.name) ?? (onPath && packageOfProgram(onPath));
    const program = dir && packagedProgram(dir, entry);
    if (program) return serverBinary(program, entry);
  }
  for (const candidate of spec.candidates) {
    const found = (candidate.localBin ? findLocalNodeBin(workspaceRoot, candidate.localBin) : undefined) ?? findProgram(candidate.command, searchPath);
    if (found) return serverBinary(found, candidate);
    if (candidate.xcrunTool && process.platform === 'darwin') {
      const asked = await supervisedProcesses(await programLauncher()).capture('/usr/bin/xcrun', ['--find', candidate.xcrunTool], {cwd: '/', env: await programEnv(), timeoutMs: 2_000});
      const tool = asked.exitCode === 0 ? asked.stdout.trim() : '';
      if (tool && isExecutable(tool)) return serverBinary(tool, candidate);
    }
  }
  return null;
}

/** How long a server lookup, and a server that couldn't start, stand before they are looked at again. */
const RECHECK_MS = 60_000;

/** The server for `spec` under `workspaceRoot` (`findServerBinary`), as found in the last RECHECK_MS unless `fresh`. */
async function resolveServerBinary(spec: LspServerSpec, workspaceRoot: string, binCache: Map<string, {at: number; resolved: ServerBinary | null}>, fresh = false): Promise<ServerBinary | null> {
  const searchPath = await programPath();
  const cacheKey = `${spec.id}::${workspaceRoot}\0${searchPath}`;
  const cached = binCache.get(cacheKey);
  if (cached && !fresh && Date.now() - cached.at < RECHECK_MS) return cached.resolved;
  const resolved = await findServerBinary(spec, workspaceRoot, searchPath);
  binCache.set(cacheKey, {at: Date.now(), resolved});
  return resolved;
}

/** Where a manager's servers run and how it looks at that machine's files: this Mac (`localLspHost`), or an SSH Project's
 * host (ssh/remote-lsp.ts), where each look is one round trip. */
export interface LspHost {
  /** The nearest folder from `startDir` up holding a marker or `.git` (no further than `stopAt`), or null. */
  findRoot(startDir: string, markers: readonly string[], stopAt?: string): Promise<string | null>;
  /** Whether `dir` holds any of `names`. */
  hasAny(dir: string, names: readonly string[]): Promise<boolean>;
  /** A file's text, or null when it can't be read. */
  readText(file: string): Promise<string | null>;
  /** The installed server for a language under `root`, or null when none is. `fresh`: looked for again, not as a recent
   * look found it (its server couldn't start, so a new install is seen at once). */
  resolveBinary(spec: LspServerSpec, root: string, fresh?: boolean): Promise<ServerBinary | null>;
  /** A client for that server, its workspace `root` (not yet initialized). */
  start(binary: ServerBinary, root: string, spec: LspServerSpec): Promise<LspClient>;
}

const localLspHost = (binCache: Map<string, {at: number; resolved: ServerBinary | null}>, maxOpenDocuments?: number): LspHost => ({
  findRoot: async (startDir, markers, stopAt) => findUpProjectRoot(startDir, markers, stopAt),
  hasAny: async (dir, names) => names.some(name => existsSync(path.join(dir, name))),
  async readText(file) {
    try {
      return readFileSync(file, 'utf8');
    } catch {
      return null;
    }
  },
  resolveBinary: (spec, root, fresh) => resolveServerBinary(spec, root, binCache, fresh),
  start: async (binary, root, spec) => new LspClient({launcher: await programLauncher(), env: await programEnv(), command: binary.command, args: binary.args, cwd: root,
    rootUri: pathToFileURL(root).href,
    ...(spec.initializationOptions ? {initializationOptions: spec.initializationOptions} : {}),
    ...(maxOpenDocuments !== undefined ? {maxOpenDocuments} : {}),
  }),
});

function extractHoverText(contents: unknown): string {
  if (typeof contents === 'string') return contents.trim();
  if (!contents || typeof contents !== 'object') return '';
  if (Array.isArray(contents)) {
    return contents.map(item => extractHoverText(item)).filter(Boolean).join('\n\n').trim();
  }
  const obj = contents as {kind?: unknown; value?: unknown; language?: unknown};
  if (typeof obj.value === 'string') {
    if (typeof obj.language === 'string' && obj.language) return `\`\`\`${obj.language}\n${obj.value}\n\`\`\``;
    return obj.value.trim();
  }
  return '';
}

function uriToAbsolute(uri: string): string {
  try {
    return uri.startsWith('file://') ? fileURLToPath(uri) : uri;
  } catch {
    return uri;
  }
}

function toSymbolMatches(root: string, raw: readonly LspRawSymbol[], defaultUri?: string, container?: string): LspSymbolMatch[] {
  const results: LspSymbolMatch[] = [];
  const absRoot = path.resolve(root);
  for (const sym of raw) {
    if (!sym || typeof sym.name !== 'string') continue;
    const uri = sym.location?.uri ?? defaultUri;
    const range = sym.location?.range ?? sym.selectionRange ?? sym.range;
    if (!uri || !range) continue;
    const absolutePath = uriToAbsolute(uri);
    const rel = path.relative(absRoot, absolutePath).split(path.sep).join('/');
    const relativePath = rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? rel : absolutePath;
    const containerName = sym.containerName ?? container;
    results.push({
      name: sym.name,
      kind: SYMBOL_KIND_NAMES[sym.kind] ?? 'symbol',
      ...(containerName ? {containerName} : {}),
      path: relativePath,
      relativePath,
      absolutePath,
      line: range.start.line + 1,
      character: range.start.character,
      endLine: range.end.line + 1,
      endCharacter: range.end.character,
    });
    if (Array.isArray(sym.children) && sym.children.length) {
      results.push(...toSymbolMatches(root, sym.children, uri, sym.name));
    }
  }
  return results;
}

export function normalizeDiagnostics(items: readonly LspDiagnostic[]): LspFileDiagnostic[] {
  return items
    .filter(item => item && typeof item.message === 'string' && item.range?.start)
    .map(item => ({
      severity: SEVERITY_NAMES[item.severity ?? 1] ?? 'error',
      line: item.range.start.line + 1,
      character: item.range.start.character + 1,
      ...(item.range.end ? {endLine: item.range.end.line + 1, endCharacter: item.range.end.character + 1} : {}),
      ...(item.source ? {source: item.source} : {}),
      ...(item.code !== undefined ? {code: item.code} : {}),
      message: item.message.trim(),
    }));
}

/** A definition or references answer (`Location`, `Location[]` or `LocationLink[]`) as places, relative to `root`. */
export function toLocations(root: string, result: unknown): LspLocation[] {
  const absRoot = path.resolve(root);
  return (Array.isArray(result) ? result : result ? [result] : []).flatMap(item => {
    const link = item as {uri?: string; range?: LspRange; targetUri?: string; targetSelectionRange?: LspRange; targetRange?: LspRange};
    const uri = link.targetUri ?? link.uri, range = link.targetSelectionRange ?? link.targetRange ?? link.range;
    if (typeof uri !== 'string' || !range?.start) return [];
    const absolutePath = uriToAbsolute(uri), rel = path.relative(absRoot, absolutePath).split(path.sep).join('/');
    const inside = !!rel && !rel.startsWith('..') && !path.isAbsolute(rel);
    return [{path: inside ? rel : absolutePath, absolutePath, inside, line: range.start.line + 1, character: range.start.character,
      endLine: (range.end ?? range.start).line + 1, endCharacter: (range.end ?? range.start).character}];
  });
}

/** Formats errors and warnings cleanly for appending right into `edit_file`/`write_file`/`apply_patch` tool output. */
export function formatDiagnosticsForTool(shownPath: string, diagnostics: readonly LspFileDiagnostic[], maxItems = 20): string {
  const actionable = diagnostics.filter(diag => diag.severity === 'error' || diag.severity === 'warning');
  if (!actionable.length) return '';
  const errors = actionable.filter(d => d.severity === 'error').length;
  const warnings = actionable.filter(d => d.severity === 'warning').length;
  const header = `[LSP diagnostics for ${shownPath}: ${errors} error(s), ${warnings} warning(s)]`;
  const lines = actionable.slice(0, maxItems).map(diag => {
    const tag = diag.severity.toUpperCase();
    const code = diag.code !== undefined ? ` (${diag.source ? `${diag.source} ` : ''}${diag.code})` : diag.source ? ` (${diag.source})` : '';
    return `- ${tag} ${shownPath}:${diag.line}:${diag.character}${code}: ${diag.message}`;
  });
  if (actionable.length > maxItems) lines.push(`- … (+${actionable.length - maxItems} more diagnostic(s))`);
  return [header, ...lines].join('\n');
}

/** Extracts normalized per-file edits from an LSP `WorkspaceEdit` (`changes` or `documentChanges`). */
export function parseWorkspaceEdit(root: string, raw: unknown): {files: LspFileTextEdits[]; totalEdits: number} {
  if (!raw || typeof raw !== 'object') return {files: [], totalEdits: 0};
  const absRoot = path.resolve(root);
  const byUri = new Map<string, LspTextEdit[]>();
  const addEdits = (uri: string, edits: unknown) => {
    if (!Array.isArray(edits)) return;
    let list = byUri.get(uri);
    if (!list) byUri.set(uri, list = []);
    for (const item of edits) {
      const edit = item as {range?: LspRange; newText?: unknown};
      if (edit?.range?.start && edit.range.end && typeof edit.newText === 'string') {
        list.push({range: edit.range, newText: edit.newText});
      }
    }
  };
  const ws = raw as {changes?: Record<string, unknown>; documentChanges?: unknown[]};
  if (Array.isArray(ws.documentChanges)) {
    for (const change of ws.documentChanges) {
      const docEdit = change as {textDocument?: {uri?: unknown}; edits?: unknown};
      if (typeof docEdit?.textDocument?.uri === 'string' && Array.isArray(docEdit.edits)) {
        addEdits(docEdit.textDocument.uri, docEdit.edits);
      }
    }
  } else if (ws.changes && typeof ws.changes === 'object') {
    for (const [uri, edits] of Object.entries(ws.changes)) addEdits(uri, edits);
  }
  const files: LspFileTextEdits[] = [];
  let totalEdits = 0;
  for (const [uri, edits] of byUri) {
    if (!edits.length) continue;
    const absolutePath = uriToAbsolute(uri);
    const rel = path.relative(absRoot, absolutePath).split(path.sep).join('/');
    const inside = !!rel && !rel.startsWith('..') && !path.isAbsolute(rel);
    files.push({path: inside ? rel : absolutePath, absolutePath, inside, edits});
    totalEdits += edits.length;
  }
  return {files, totalEdits};
}

function toCallHierarchyItem(root: string, raw: unknown): LspCallHierarchyItem | null {
  if (!raw || typeof raw !== 'object') return null;
  const item = raw as {name?: unknown; kind?: unknown; detail?: unknown; uri?: unknown; range?: LspRange; selectionRange?: LspRange};
  const range = item.selectionRange ?? item.range;
  if (typeof item.name !== 'string' || typeof item.uri !== 'string' || !range?.start) return null;
  const absRoot = path.resolve(root);
  const absolutePath = uriToAbsolute(item.uri);
  const rel = path.relative(absRoot, absolutePath).split(path.sep).join('/');
  const inside = !!rel && !rel.startsWith('..') && !path.isAbsolute(rel);
  return {
    name: item.name,
    kind: SYMBOL_KIND_NAMES[Number(item.kind)] ?? 'symbol',
    ...(typeof item.detail === 'string' && item.detail ? {detail: item.detail} : {}),
    path: inside ? rel : absolutePath,
    absolutePath,
    inside,
    line: range.start.line + 1,
    character: range.start.character,
    endLine: (range.end ?? range.start).line + 1,
    endCharacter: (range.end ?? range.start).character,
  };
}

export interface LspManagerOptions {
  servers?: readonly LspServerSpec[];
  customServers?: unknown;
  idleTimeoutMs?: number;
  sweepIntervalMs?: number;
  diagnosticsWaitMs?: number;
  diagnosticsSettleMs?: number;
  maxOpenDocuments?: number;
  /** Optional override for binary resolution (useful in tests). */
  resolveBinary?: (spec: LspServerSpec, workspaceRoot: string) => ServerBinary | null;
  /** The machine the servers run on: this Mac unless given (an SSH Project's host). */
  host?: LspHost;
}

interface ManagedServer {
  key: string;
  spec: LspServerSpec;
  workspaceRoot: string;
  client: LspClient;
  ready: Promise<LspClient>;
  lastUsedAt: number;
}

export interface LspManager {
  notifyFileChanged(
    filePath: string,
    content: string,
    options?: {root?: string | undefined; waitMs?: number | undefined; settleMs?: number | undefined; signal?: AbortSignal | undefined},
  ): Promise<LspFileDiagnostic[]>;
  /** Closes a deleted file on any already-running LSP server (sends `textDocument/didClose`, never spawns a server). */
  notifyFileDeleted?(
    filePath: string,
    options?: {root?: string | undefined},
  ): Promise<void>;
  /** Batched post-patch LSP sync: syncs all modified/added files and closes all deleted files before awaiting diagnostics per server. */
  notifyFilesChanged?(
    files: readonly {filePath: string; content: string | null}[],
    options?: {root?: string | undefined; waitMs?: number | undefined; settleMs?: number | undefined; signal?: AbortSignal | undefined},
  ): Promise<Map<string, LspFileDiagnostic[]>>;
  workspaceSymbols(root: string, query: string, options?: {limit?: number | undefined; signal?: AbortSignal | undefined}): Promise<LspSymbolMatch[]>;
  documentSymbols(root: string, filePath: string, options?: {signal?: AbortSignal | undefined}): Promise<LspSymbolMatch[]>;
  /** `text` is the file's unsaved text (the Files editor's buffer); without it, the file on disk. */
  hover(root: string, filePath: string, line: number, character: number, options?: {text?: string | undefined; signal?: AbortSignal | undefined}): Promise<LspHoverResult | null>;
  /** The server that would answer for a file here, by id, or null when none is installed for its language or the installed
   * one couldn't start (`unavailable` says why). */
  serverFor(root: string, filePath: string): Promise<string | null>;
  /** The server for a file here that couldn't start, and why, until it is tried again (its install changed, or a minute
   * passed); null otherwise. */
  unavailable(root: string, filePath: string): Promise<LspStartFailure | null>;
  /** The servers answering for `root` (running or starting), and those that couldn't start there: what `workspaceSymbols`
   * last had to ask. */
  workspaceServers(root: string): {running: string[]; unavailable: LspStartFailure[]};
  /** Diagnostics for `text` as the file's content; null when no server handles the file. */
  diagnoseText(root: string, filePath: string, text: string, options?: {waitMs?: number | undefined; signal?: AbortSignal | undefined}): Promise<LspTextDiagnostics | null>;
  definition(root: string, filePath: string, line: number, character: number, options?: {text?: string | undefined; signal?: AbortSignal | undefined}): Promise<{server: string; locations: LspLocation[]} | null>;
  references(root: string, filePath: string, line: number, character: number, options?: {text?: string | undefined; signal?: AbortSignal | undefined}): Promise<{server: string; locations: LspLocation[]} | null>;
  implementation?(root: string, filePath: string, line: number, character: number, options?: {text?: string | undefined; signal?: AbortSignal | undefined}): Promise<{server: string; locations: LspLocation[]} | null>;
  rename?(root: string, filePath: string, line: number, character: number, newName: string, options?: {text?: string | undefined; signal?: AbortSignal | undefined}): Promise<LspWorkspaceEditSummary | null>;
  codeActions?(
    root: string,
    filePath: string,
    startLine: number,
    startCharacter: number,
    endLine: number,
    endCharacter: number,
    options?: {text?: string | undefined; only?: readonly string[] | undefined; resolveIndex?: number | undefined; signal?: AbortSignal | undefined},
  ): Promise<{server: string; actions: LspCodeActionItem[]} | null>;
  callHierarchy?(
    root: string,
    filePath: string,
    line: number,
    character: number,
    options?: {direction?: 'incoming' | 'outgoing' | 'both' | undefined; text?: string | undefined; signal?: AbortSignal | undefined},
  ): Promise<LspCallHierarchyResult | null>;
  /** Diagnostics for each file's text `before` (null: it didn't exist) and `after`, every file of a server moved to its
   * `before` text together, then to its `after` text, so each side is diagnosed as a whole. Files no server handles, or
   * whose server didn't publish in time, are left out. The server sees the files as they are on disk again after. */
  diagnoseVersions(root: string, files: readonly {path: string; before: string | null; after: string}[], options?: {waitMs?: number | undefined}): Promise<Map<string, {server: string; before: LspFileDiagnostic[]; after: LspFileDiagnostic[]}>>;
  activeServerCount(): number;
  sweepIdle(now?: number): Promise<number>;
  shutdownAll(): Promise<void>;
}

export function createLspManager(options: LspManagerOptions = {}): LspManager {
  const baseSpecs = options.servers ?? BUILTIN_LSP_SERVERS;
  const optionCustom = parseCustomLspConfig(options.customServers);
  const idleTimeoutMs = Math.max(10, options.idleTimeoutMs ?? DEFAULT_LSP_IDLE_MS);
  const sweepIntervalMs = Math.max(10, options.sweepIntervalMs ?? Math.min(60_000, idleTimeoutMs));
  const defaultWaitMs = options.diagnosticsWaitMs ?? DEFAULT_DIAGNOSTICS_WAIT_MS;
  const defaultSettleMs = options.diagnosticsSettleMs ?? DEFAULT_DIAGNOSTICS_SETTLE_MS;
  const binCache = new Map<string, {at: number; resolved: ServerBinary | null}>();
  const pool = new Map<string, ManagedServer>();
  const keyOf = (spec: LspServerSpec, workspaceRoot: string) => `${spec.id}::${path.resolve(workspaceRoot)}`;
  // A server that couldn't start twice running, by key: background work (checks after a write, symbol search) doesn't start
  // the same program again until RECHECK_MS passes, so it doesn't respawn one that fails; a request from someone in the
  // editor tries again at once. Its reason is what the editor shows.
  const failures = new Map<string, {spec: LspServerSpec; root: string; program: string; reason: string; at: number}>();
  const host = options.host ?? localLspHost(binCache, options.maxOpenDocuments);
  /** The server installed for `spec` under `root`, looked for again while its last start there failed. */
  const resolve = (spec: LspServerSpec, root: string) =>
    options.resolveBinary ? Promise.resolve(options.resolveBinary(spec, root)) : host.resolveBinary(spec, root, failures.has(keyOf(spec, root)));
  /** A root as the host names it, or `fallback` itself when no marker is found up to it. */
  const rootFor = async (startDir: string, markers: readonly string[], fallback: string) => await host.findRoot(startDir, markers, fallback) ?? path.resolve(fallback);
  let sweepTimer: NodeJS.Timeout | undefined;
  let closed = false;

  /** Effective server specs for `workspaceRoot`, merging `aux.json`, `options.customServers`, global settings, and built-ins. */
  const specsForRoot = (workspaceRoot?: string): LspServerSpec[] => {
    const ws = workspaceRoot && !options.host ? readWorkspaceLspConfig(workspaceRoot) : {overrides: [], disabled: new Set<string>()};
    const disabled = new Set<string>([...globalDisabledServers, ...optionCustom.disabled, ...ws.disabled]);
    const byId = new Map<string, LspServerSpec>();
    // Priority: workspace aux.json > manager options.customServers > global settings > baseSpecs.
    for (const list of [ws.overrides, optionCustom.overrides, globalCustomServers, baseSpecs]) {
      for (const spec of list) {
        if (disabled.has(spec.id) || byId.has(spec.id)) continue;
        byId.set(spec.id, spec);
      }
    }
    return [...byId.values()];
  };

  const findSpecForFile = (filePath: string, workspaceRoot?: string): LspServerSpec | undefined => {
    const ext = path.extname(filePath).toLowerCase();
    return specsForRoot(workspaceRoot).find(spec => spec.extensions.includes(ext));
  };

  const ensureSweep = () => {
    if (sweepTimer || closed) return;
    sweepTimer = setInterval(() => {
      void sweepIdle();
    }, sweepIntervalMs);
    sweepTimer.unref?.();
  };

  const starting = new Map<string, Promise<LspClient | null>>();
  // Servers that give diagnostics only when asked (`pullDiagnostics`).
  const pulls = new WeakSet<LspClient>();
  const programOf = (binary: ServerBinary) => [binary.command, ...binary.args].join('\0');
  const failureOf = (key: string, binary?: ServerBinary | null) => {
    const failed = failures.get(key);
    if (!failed || Date.now() - failed.at >= RECHECK_MS || (binary && programOf(binary) !== failed.program)) return null;
    return failed;
  };
  /** The running server for `spec` under `workspaceRoot`, started if need be; `asked`: for someone in the editor, so it is
   * tried even while its last start's failure holds back background work. */
  const acquireClient = async (spec: LspServerSpec, workspaceRoot: string, asked = false): Promise<LspClient | null> => {
    if (closed) return null;
    const key = keyOf(spec, workspaceRoot);
    const existing = pool.get(key);
    if (existing && existing.client.isAlive) {
      existing.lastUsedAt = Date.now();
      try {
        return await existing.ready;
      } catch {
        pool.delete(key);
        return null;
      }
    }
    if (existing) pool.delete(key);
    // Finding and starting a server waits on its host: callers asking meanwhile share the one start.
    const pending = starting.get(key);
    if (pending) return pending;
    const start = (async () => {
      const binary = await resolve(spec, workspaceRoot).catch(() => null);
      if (!binary || closed || (!asked && failureOf(key, binary))) return null;
      /** One start: the initialized server, null when the manager closed meanwhile; throws why it couldn't start. */
      const launch = async () => {
        const client = await host.start(binary, workspaceRoot, spec);
        if (closed) {
          await client.shutdown().catch(() => {});
          return null;
        }
        if (binary.pullDiagnostics) pulls.add(client);
        const ready = client.initialize().then(() => client);
        pool.set(key, {key, spec, workspaceRoot, client, ready, lastUsedAt: Date.now()});
        ensureSweep();
        try {
          return await ready;
        } catch (error) {
          pool.delete(key);
          await client.shutdown().catch(() => {});
          throw error;
        }
      };
      // A start can fail once on a busy machine: it is tried again before it counts as failed.
      let reason: unknown;
      for (let attempt = 0; attempt < 2 && !closed; attempt++) {
        try {
          const client = await launch();
          if (client) failures.delete(key);
          return client;
        } catch (error) {
          reason = error;
        }
      }
      if (closed) return null;
      failures.set(key, {spec, root: path.resolve(workspaceRoot), program: programOf(binary), reason: reason instanceof Error ? reason.message : String(reason), at: Date.now()});
      return null;
    })();
    starting.set(key, start);
    try {
      return await start;
    } finally {
      if (starting.get(key) === start) starting.delete(key);
    }
  };

  /** The server a file here gets: null when none handles or is installed for it, else its spec and, while it isn't tried
   * again, why it couldn't start. */
  const lookUp = async (root: string, filePath: string): Promise<{spec: LspServerSpec; failure: LspStartFailure | null} | null> => {
    const absFile = path.resolve(root, filePath), spec = findSpecForFile(absFile, root);
    if (!spec) return null;
    if (options.host) {
      // Another machine's servers are known once started or failed: looking there is a round trip this answer waits for
      // only after a failed start, to see whether a new install replaced the program that failed.
      const inside = (serverRoot: string) => absFile.startsWith(`${serverRoot}${path.sep}`);
      if ([...pool.values()].some(entry => entry.spec === spec && entry.client.isAlive && inside(entry.workspaceRoot))) return {spec, failure: null};
      const [key, failed] = [...failures.entries()].find(([at, entry]) => entry.spec === spec && inside(entry.root) && failureOf(at)) ?? [];
      if (!key || !failed) return null;
      const binary = await resolve(spec, failed.root).catch(() => null);
      if (!binary) return null;
      return {spec, failure: failureOf(key, binary) && {server: spec.id, reason: failed.reason}};
    }
    const workspaceRoot = findUpRoot(path.dirname(absFile), spec.rootMarkers, root);
    const binary = await resolve(spec, workspaceRoot);
    if (!binary) return null;
    const failed = failureOf(keyOf(spec, workspaceRoot), binary);
    return {spec, failure: failed && {server: spec.id, reason: failed.reason}};
  };

  // ---- The Files editor's buffer: its text is the server's only while one request about it runs.
  type Doc = {spec: LspServerSpec; client: LspClient; absFile: string; uri: string; languageId: string};
  /** The server for a file with its URI and language; `asked` as `acquireClient` takes it. */
  const documentOf = async (root: string, filePath: string, asked = false): Promise<Doc | null> => {
    const absFile = path.resolve(root, filePath);
    const spec = findSpecForFile(absFile, root);
    const client = spec && await acquireClient(spec, await rootFor(path.dirname(absFile), spec.rootMarkers, root), asked);
    if (!spec || !client) return null;
    return {spec, client, absFile, uri: pathToFileURL(absFile).href, languageId: spec.languageIds[path.extname(absFile).toLowerCase()] ?? spec.id};
  };
  // One piece of buffer work per server at a time, so no request reads another's text.
  const locks = new WeakMap<LspClient, Promise<unknown>>();
  const exclusive = <T>(client: LspClient, work: () => Promise<T>): Promise<T> => {
    const run = (locks.get(client) ?? Promise.resolve()).then(work, work);
    locks.set(client, run.catch(() => {}));
    return run;
  };
  /** The diagnostics for the text last synced to `uri`: asked for where the server only answers (`fresh` false when it
   * didn't in time), else as it publishes them (`LspClient.syncedDiagnostics`). */
  const diagnosticsOf = async (client: LspClient, uri: string, waitMs: number, opts: {signal?: AbortSignal | undefined; settleMs?: number} = {}) => {
    if (!pulls.has(client)) return client.syncedDiagnostics(uri, waitMs, opts);
    const report = await client.request('textDocument/diagnostic', {textDocument: {uri}}, waitMs, opts.signal).catch(() => null) as {items?: unknown} | null;
    return Array.isArray(report?.items) ? {items: report.items as LspDiagnostic[], fresh: true} : {items: [], fresh: false};
  };
  const diskText = (absFile: string) => host.readText(absFile);
  /** Gives the server the file as it is on disk again, so the agent's checks never read an unsaved buffer. */
  const backToDisk = async (doc: Doc) => {
    const disk = await diskText(doc.absFile);
    if (disk !== null) doc.client.syncDocument(doc.uri, doc.languageId, disk, {save: false});
  };
  /** Runs `work` while the server sees `text` (or the file on disk) for the file; null when no server handles it. */
  const withText = async <T>(root: string, filePath: string, text: string | undefined, work: (doc: Doc) => Promise<T>): Promise<{server: string; value: T} | null> => {
    const doc = await documentOf(root, filePath, true);
    if (!doc) return null;
    return exclusive(doc.client, async () => {
      doc.client.syncDocument(doc.uri, doc.languageId, text ?? await diskText(doc.absFile) ?? '', {save: false});
      try {
        return {server: doc.spec.id, value: await work(doc)};
      } finally {
        await backToDisk(doc);
      }
    });
  };
  const locate = (method: string, params: object) =>
    async (root: string, filePath: string, line: number, character: number, opts: {text?: string | undefined; signal?: AbortSignal | undefined} = {}) => {
      const answer = await withText(root, filePath, opts.text, doc => doc.client.request(method,
        {textDocument: {uri: doc.uri}, position: {line: Math.max(0, line - 1), character: Math.max(0, character)}, ...params}, 8_000, opts.signal).catch(() => null));
      return answer && {server: answer.server, locations: toLocations(root, answer.value)};
    };

  const sweepIdle = async (now = Date.now()): Promise<number> => {
    const expired: ManagedServer[] = [];
    for (const entry of pool.values()) {
      if (!entry.client.isAlive || now - entry.lastUsedAt >= idleTimeoutMs) {
        pool.delete(entry.key);
        expired.push(entry);
      }
    }
    if (pool.size === 0 && sweepTimer) {
      clearInterval(sweepTimer);
      sweepTimer = undefined;
    }
    await Promise.allSettled(expired.map(entry => entry.client.shutdown()));
    return expired.length;
  };

  return {
    async notifyFileChanged(filePath, content, opts = {}) {
      const absFile = path.resolve(filePath);
      const spec = findSpecForFile(absFile, opts.root);
      if (!spec) return [];
      const workspaceRoot = await host.findRoot(path.dirname(absFile), spec.rootMarkers, opts.root);
      if (!workspaceRoot) return [];
      const client = await acquireClient(spec, workspaceRoot);
      if (!client) return [];
      const uri = pathToFileURL(absFile).href;
      const ext = path.extname(absFile).toLowerCase();
      const languageId = spec.languageIds[ext] ?? spec.id;
      return exclusive(client, async () => {
        client.syncDocument(uri, languageId, content);
        return normalizeDiagnostics((await diagnosticsOf(client, uri, opts.waitMs ?? defaultWaitMs, {
          signal: opts.signal,
          settleMs: opts.settleMs ?? defaultSettleMs,
        })).items);
      });
    },

    async notifyFileDeleted(filePath, opts = {}) {
      const absFile = path.resolve(filePath);
      const spec = findSpecForFile(absFile, opts.root);
      if (!spec) return;
      const uri = pathToFileURL(absFile).href;
      for (const entry of pool.values()) {
        if (entry.spec.id !== spec.id || !entry.client.isAlive) continue;
        if (absFile === entry.workspaceRoot || absFile.startsWith(`${entry.workspaceRoot}${path.sep}`)) {
          await exclusive(entry.client, async () => {
            entry.client.closeDocument(uri);
          });
        }
      }
    },

    async notifyFilesChanged(files, opts = {}) {
      const results = new Map<string, LspFileDiagnostic[]>();
      if (!files.length) return results;
      type BatchedItem = {absFile: string; uri: string; languageId: string; content: string | null};
      const grouped = new Map<LspClient, BatchedItem[]>();
      const waitMs = opts.waitMs ?? defaultWaitMs;
      const settleMs = opts.settleMs ?? defaultSettleMs;

      for (const item of files) {
        const absFile = path.resolve(item.filePath);
        const spec = findSpecForFile(absFile, opts.root);
        if (!spec) continue;
        const uri = pathToFileURL(absFile).href;
        const ext = path.extname(absFile).toLowerCase();
        const languageId = spec.languageIds[ext] ?? spec.id;
        let client: LspClient | null = null;
        if (item.content === null) {
          // For deleted files, notify any already-running server without spawning a new one.
          const running = [...pool.values()].find(entry => entry.spec.id === spec.id && entry.client.isAlive
            && (absFile === entry.workspaceRoot || absFile.startsWith(`${entry.workspaceRoot}${path.sep}`)));
          client = running?.client ?? null;
        } else {
          const workspaceRoot = await host.findRoot(path.dirname(absFile), spec.rootMarkers, opts.root);
          if (workspaceRoot) client = await acquireClient(spec, workspaceRoot);
        }
        if (!client) continue;
        let list = grouped.get(client);
        if (!list) grouped.set(client, list = []);
        list.push({absFile, uri, languageId, content: item.content});
      }

      await Promise.all([...grouped.entries()].map(([client, batch]) => exclusive(client, async () => {
        for (const entry of batch) {
          if (entry.content === null) client.closeDocument(entry.uri);
          else client.syncDocument(entry.uri, entry.languageId, entry.content);
        }
        await Promise.all(batch.filter(entry => entry.content !== null).map(async entry => {
          const diag = await diagnosticsOf(client, entry.uri, waitMs, {signal: opts.signal, settleMs});
          results.set(entry.absFile, normalizeDiagnostics(diag.items));
        }));
      })));

      return results;
    },

    async workspaceSymbols(root, query, opts = {}) {
      const absRoot = path.resolve(root);
      const limit = Math.max(1, opts.limit ?? 50);
      // Prefer already-running servers for this root; otherwise start any spec whose root marker exists in `root`.
      const matchingSpecs: LspServerSpec[] = [];
      for (const entry of pool.values()) {
        if (entry.client.isAlive && (entry.workspaceRoot === absRoot || absRoot.startsWith(`${entry.workspaceRoot}${path.sep}`))) {
          if (!matchingSpecs.includes(entry.spec)) matchingSpecs.push(entry.spec);
        }
      }
      if (!matchingSpecs.length) {
        for (const spec of specsForRoot(absRoot)) {
          if (spec.rootMarkers.length && await host.hasAny(absRoot, spec.rootMarkers)) {
            matchingSpecs.push(spec);
          }
        }
      }
      if (!matchingSpecs.length) return [];

      const collected: LspSymbolMatch[] = [];
      await Promise.all(matchingSpecs.map(async spec => {
        const client = await acquireClient(spec, absRoot);
        if (!client) return;
        try {
          const response = await client.request('workspace/symbol', {query}, 4_000, opts.signal);
          if (Array.isArray(response)) {
            collected.push(...toSymbolMatches(absRoot, response as LspRawSymbol[]));
          }
        } catch {
          // Fail-open per server.
        }
      }));
      return collected.slice(0, limit);
    },

    async documentSymbols(root, filePath, opts = {}) {
      const doc = await documentOf(root, filePath, false);
      if (!doc) return [];
      const content = await host.readText(doc.absFile);
      if (content == null) return [];
      return exclusive(doc.client, async () => {
        try {
          doc.client.syncDocument(doc.uri, doc.languageId, content, {save: false});
          const response = await doc.client.request('textDocument/documentSymbol', {textDocument: {uri: doc.uri}}, 4_000, opts.signal);
          if (!Array.isArray(response)) return [];
          return toSymbolMatches(root, response as LspRawSymbol[], doc.uri);
        } catch {
          return [];
        }
      });
    },

    async hover(root, filePath, line, character, opts = {}) {
      const answer = await withText(root, filePath, opts.text, doc => (doc.client.request('textDocument/hover',
        {textDocument: {uri: doc.uri}, position: {line: Math.max(0, line - 1), character: Math.max(0, character)}}, 4_000, opts.signal) as Promise<LspHoverResponse | null>).catch(() => null));
      const response = answer?.value, text = response?.contents ? extractHoverText(response.contents) : '';
      if (!response || !text) return null;
      return {
        contents: text,
        ...(response.range?.start ? {line: response.range.start.line + 1, character: response.range.start.character} : {}),
      };
    },

    async serverFor(root, filePath) {
      const found = await lookUp(root, filePath);
      return found && !found.failure ? found.spec.id : null;
    },

    async unavailable(root, filePath) {
      return (await lookUp(root, filePath))?.failure ?? null;
    },

    workspaceServers(root) {
      const absRoot = path.resolve(root), covers = (serverRoot: string) => serverRoot === absRoot || absRoot.startsWith(`${serverRoot}${path.sep}`);
      const running = new Set([...pool.values()].filter(entry => entry.client.isAlive && covers(entry.workspaceRoot)).map(entry => entry.spec.id));
      for (const key of starting.keys()) {
        const at = key.indexOf('::');
        if (covers(key.slice(at + 2))) running.add(key.slice(0, at));
      }
      const unavailable = [...failures.entries()].flatMap(([key, failed]) =>
        covers(failed.root) && !running.has(failed.spec.id) && failureOf(key) ? [{server: failed.spec.id, reason: failed.reason}] : []);
      return {running: [...running], unavailable};
    },

    async diagnoseText(root, filePath, text, opts = {}) {
      const answer = await withText(root, filePath, text, doc =>
        diagnosticsOf(doc.client, doc.uri, opts.waitMs ?? 4_000, {signal: opts.signal, settleMs: 250}));
      return answer && {server: answer.server, fresh: answer.value.fresh, diagnostics: normalizeDiagnostics(answer.value.items)};
    },

    definition: locate('textDocument/definition', {}),
    references: locate('textDocument/references', {context: {includeDeclaration: true}}),
    implementation: locate('textDocument/implementation', {}),

    async rename(root, filePath, line, character, newName, opts = {}) {
      const position = {line: Math.max(0, line - 1), character: Math.max(0, character)};
      const answer = await withText(root, filePath, opts.text, async doc => {
        const raw = await doc.client.request('textDocument/rename', {
          textDocument: {uri: doc.uri},
          position,
          newName,
        }, 10_000, opts.signal);
        return parseWorkspaceEdit(root, raw);
      });
      return answer && {server: answer.server, ...answer.value};
    },

    async codeActions(root, filePath, startLine, startCharacter, endLine, endCharacter, opts = {}) {
      const range: LspRange = {
        start: {line: Math.max(0, startLine - 1), character: Math.max(0, startCharacter)},
        end: {line: Math.max(0, endLine - 1), character: Math.max(0, endCharacter)},
      };
      const answer = await withText(root, filePath, opts.text, async doc => {
        const currentDiags = doc.client.getDiagnostics(doc.uri).filter(diag => {
          const dEnd = diag.range?.end ?? diag.range?.start;
          const dStart = diag.range?.start;
          if (!dStart || !dEnd) return false;
          return dEnd.line >= range.start.line && dStart.line <= range.end.line;
        });
        const context: Record<string, unknown> = {diagnostics: currentDiags};
        if (opts.only?.length) context.only = [...opts.only];
        const raw = await doc.client.request('textDocument/codeAction', {
          textDocument: {uri: doc.uri},
          range,
          context,
        }, 8_000, opts.signal).catch(() => null);
        if (!Array.isArray(raw)) return [] as LspCodeActionItem[];
        const items: LspCodeActionItem[] = [];
        for (let i = 0; i < raw.length; i++) {
          let entry = raw[i] as {title?: unknown; kind?: unknown; isPreferred?: unknown; edit?: unknown; command?: unknown};
          if (!entry || typeof entry.title !== 'string') continue;
          if (opts.resolveIndex === items.length + 1 && !entry.edit) {
            const resolved = await doc.client.request('codeAction/resolve', entry, 5_000, opts.signal).catch(() => null);
            if (resolved && typeof resolved === 'object') entry = resolved as typeof entry;
          }
          const parsed = parseWorkspaceEdit(root, entry.edit);
          items.push({
            index: items.length + 1,
            title: String(entry.title ?? ''),
            ...(typeof entry.kind === 'string' && entry.kind ? {kind: entry.kind} : {}),
            ...(entry.isPreferred === true ? {isPreferred: true} : {}),
            hasEdit: parsed.totalEdits > 0,
            files: parsed.files,
            raw: entry,
          });
        }
        return items;
      });
      return answer && {server: answer.server, actions: answer.value};
    },

    async callHierarchy(root, filePath, line, character, opts = {}) {
      const direction = opts.direction ?? 'both';
      const position = {line: Math.max(0, line - 1), character: Math.max(0, character)};
      const answer = await withText(root, filePath, opts.text, async doc => {
        const prepared = await doc.client.request('textDocument/prepareCallHierarchy', {
          textDocument: {uri: doc.uri},
          position,
        }, 8_000, opts.signal).catch(() => null);
        const firstRaw = Array.isArray(prepared) ? prepared[0] : prepared;
        const item = toCallHierarchyItem(root, firstRaw);
        if (!item) return null;
        const mapRanges = (ranges: unknown) => (Array.isArray(ranges) ? ranges : []).flatMap(r => {
          const range = r as LspRange | undefined;
          if (!range?.start) return [];
          return [{
            line: range.start.line + 1,
            character: range.start.character,
            endLine: (range.end ?? range.start).line + 1,
            endCharacter: (range.end ?? range.start).character,
          }];
        });
        const [rawIncoming, rawOutgoing] = await Promise.all([
          direction === 'outgoing'
            ? Promise.resolve([])
            : doc.client.request('callHierarchy/incomingCalls', {item: firstRaw}, 8_000, opts.signal).catch(() => []),
          direction === 'incoming'
            ? Promise.resolve([])
            : doc.client.request('callHierarchy/outgoingCalls', {item: firstRaw}, 8_000, opts.signal).catch(() => []),
        ]);
        const incoming: LspCallHierarchyCall[] = (Array.isArray(rawIncoming) ? rawIncoming : []).flatMap(entry => {
          const call = entry as {from?: unknown; fromRanges?: unknown};
          const fromItem = toCallHierarchyItem(root, call?.from);
          return fromItem ? [{item: fromItem, fromRanges: mapRanges(call.fromRanges)}] : [];
        });
        const outgoing: LspCallHierarchyCall[] = (Array.isArray(rawOutgoing) ? rawOutgoing : []).flatMap(entry => {
          const call = entry as {to?: unknown; fromRanges?: unknown};
          const toItem = toCallHierarchyItem(root, call?.to);
          return toItem ? [{item: toItem, fromRanges: mapRanges(call.fromRanges)}] : [];
        });
        return {item, incoming, outgoing};
      });
      return answer?.value ? {server: answer.server, ...answer.value} : null;
    },

    async diagnoseVersions(root, files, opts = {}) {
      const waitMs = opts.waitMs ?? 10_000;
      const found = (await Promise.all(files.map(async file => ({file, doc: await documentOf(root, file.path)}))))
        .filter((entry): entry is {file: typeof files[number]; doc: Doc} => !!entry.doc);
      const servers = new Map<LspClient, typeof found>();
      for (const entry of found) servers.set(entry.doc.client, [...servers.get(entry.doc.client) ?? [], entry]);
      const results = new Map<string, {server: string; before: LspFileDiagnostic[]; after: LspFileDiagnostic[]}>();
      await Promise.all([...servers].map(([client, group]) => exclusive(client, async () => {
        // A file the turn added keeps its text while the others are as they were: nothing it says was there before.
        const side = async (textOf: (file: typeof files[number]) => string | null) => {
          for (const {file, doc} of group) {
            const text = textOf(file);
            if (text !== null) client.syncDocument(doc.uri, doc.languageId, text, {save: false});
          }
          return Promise.all(group.map(({file, doc}) => textOf(file) === null ? {items: [], fresh: true} : diagnosticsOf(client, doc.uri, waitMs, {settleMs: 400})));
        };
        try {
          const before = await side(file => file.before), after = await side(file => file.after);
          group.forEach(({file, doc}, index) => {
            if (before[index]!.fresh && after[index]!.fresh) {
              results.set(file.path, {server: doc.spec.id, before: normalizeDiagnostics(before[index]!.items), after: normalizeDiagnostics(after[index]!.items)});
            }
          });
        } finally {
          await Promise.all(group.map(({doc}) => backToDisk(doc)));
        }
      })));
      return results;
    },

    activeServerCount: () => pool.size,
    sweepIdle,
    async shutdownAll() {
      closed = true;
      if (sweepTimer) {
        clearInterval(sweepTimer);
        sweepTimer = undefined;
      }
      const all = [...pool.values()];
      pool.clear();
      // A server still starting stops itself once started (`acquireClient` sees `closed`).
      await Promise.allSettled([...all.map(entry => entry.client.shutdown()), ...starting.values()]);
    },
  };
}

let sharedManager: LspManager | undefined;

export function getLspManager(): LspManager {
  sharedManager ??= createLspManager();
  return sharedManager;
}

export function queryDocumentSymbols(
  root: string,
  filePath: string,
  options?: {signal?: AbortSignal | undefined},
): Promise<LspSymbolMatch[]> {
  return getLspManager().documentSymbols(root, filePath, options);
}

export function queryHover(
  root: string,
  filePath: string,
  line: number,
  character: number,
  options?: {signal?: AbortSignal | undefined},
): Promise<LspHoverResult | null> {
  return getLspManager().hover(root, filePath, line, character, options);
}

export function notifyLspFileChanged(
  filePath: string,
  content: string,
  options?: {root?: string | undefined; waitMs?: number | undefined; signal?: AbortSignal | undefined},
): Promise<LspFileDiagnostic[]> {
  return getLspManager().notifyFileChanged(filePath, content, options);
}

/** Exposes the daemon-wide LSP bridge on `globalThis.__auxLsp` for `vendor/aux-daemon/namespaces/code-files.mjs` Quick Open
 * `@symbol`, and which servers answered it (`workspaceServers`), so an empty answer can say there is no server. */
export function registerGlobalLspBridge(manager: LspManager = getLspManager()): void {
  (globalThis as Record<string, unknown>).__auxLsp = {
    workspaceSymbols: (root: string, query: string, limit?: number) =>
      manager.workspaceSymbols(root, query, limit === undefined ? undefined : {limit}),
    workspaceServers: (root: string) => manager.workspaceServers(root),
    documentSymbols: (root: string, filePath: string) => manager.documentSymbols(root, filePath),
    hover: (root: string, filePath: string, line: number, character: number) =>
      manager.hover(root, filePath, line, character),
  };
}

registerGlobalLspBridge();
