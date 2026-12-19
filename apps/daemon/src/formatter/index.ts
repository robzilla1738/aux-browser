/* See THIRD_PARTY.md for applicable source credits. */
import {randomBytes} from 'node:crypto';
import {accessSync, constants, existsSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import {supervisedProcesses} from '../code/processes.ts';
import {findProgram, programEnv, programLauncher, programPath} from '../launch.ts';

export const DEFAULT_FORMATTER_TIMEOUT_MS = 5_000;
const UTF8_BOM = '\uFEFF';

export interface FormatterDefinition {
  id: string;
  extensions: readonly string[];
  /** Command template: `$FILE` is replaced with the absolute path to format. */
  command: readonly string[];
  /** Optional local `node_modules/.bin/<name>` binary checked before PATH. */
  localBin?: string;
  /** Config files discovered via `findUp`; when `requireConfig` is true, at least one must exist. */
  configFiles?: readonly string[];
  /** Optional `package.json` key (e.g. `"prettier"`) that also enables this formatter. */
  packageJsonKey?: string;
  /** When true, only runs if a matching project config/marker or local binary exists (avoids reformatting unconfigured repos). */
  requireConfig?: boolean;
}

export interface FormatFileResult {
  formatted: boolean;
  formatter?: string;
  changed: boolean;
  content: string;
  mark: string;
  /** Why the formatter the file gets didn't format it (it couldn't start, failed or timed out). */
  error?: string;
}

const JS_TS_WEB_EXTS = ['.js', '.jsx', '.ts', '.tsx', '.mjs', '.cjs', '.mts', '.cts', '.json', '.jsonc', '.css', '.scss', '.html', '.md', '.yaml', '.yml'] as const;
const BIOME_EXTS = ['.js', '.jsx', '.ts', '.tsx', '.mjs', '.cjs', '.mts', '.cts', '.json', '.jsonc', '.css'] as const;

export const BUILTIN_FORMATTERS: readonly FormatterDefinition[] = [
  {
    id: 'oxfmt',
    extensions: JS_TS_WEB_EXTS,
    command: ['oxfmt', '$FILE'],
    localBin: 'oxfmt',
    configFiles: ['oxfmt.json', '.oxfmtrc.json', 'oxfmt.config.ts', 'oxfmt.config.mjs'],
    requireConfig: true,
  },
  {
    id: 'biome',
    extensions: BIOME_EXTS,
    command: ['biome', 'format', '--write', '$FILE'],
    localBin: 'biome',
    configFiles: ['biome.json', 'biome.jsonc'],
    requireConfig: true,
  },
  {
    id: 'prettier',
    extensions: JS_TS_WEB_EXTS,
    command: ['prettier', '--write', '$FILE'],
    localBin: 'prettier',
    configFiles: [
      '.prettierrc', '.prettierrc.json', '.prettierrc.yml', '.prettierrc.yaml',
      '.prettierrc.js', '.prettierrc.cjs', '.prettierrc.mjs', 'prettier.config.js',
      'prettier.config.cjs', 'prettier.config.mjs',
    ],
    packageJsonKey: 'prettier',
    requireConfig: true,
  },
  {
    id: 'ruff',
    extensions: ['.py', '.pyi'],
    command: ['ruff', 'format', '$FILE'],
    configFiles: ['ruff.toml', '.ruff.toml', 'pyproject.toml'],
    requireConfig: true,
  },
  {
    id: 'black',
    extensions: ['.py', '.pyi'],
    command: ['black', '--quiet', '$FILE'],
    configFiles: ['pyproject.toml', '.black'],
    requireConfig: true,
  },
  {
    id: 'gofmt',
    extensions: ['.go'],
    command: ['gofmt', '-w', '$FILE'],
    configFiles: ['go.mod'],
    requireConfig: true,
  },
  {
    id: 'rustfmt',
    extensions: ['.rs'],
    command: ['rustfmt', '$FILE'],
    configFiles: ['Cargo.toml', 'rustfmt.toml', '.rustfmt.toml'],
    requireConfig: true,
  },
  {
    id: 'clang-format',
    extensions: ['.c', '.cc', '.cpp', '.cxx', '.h', '.hh', '.hpp', '.m', '.mm'],
    command: ['clang-format', '-i', '$FILE'],
    configFiles: ['.clang-format', '_clang-format'],
    requireConfig: true,
  },
  {
    id: 'swift-format',
    extensions: ['.swift'],
    command: ['swift-format', 'format', '--in-place', '$FILE'],
    configFiles: ['.swift-format', 'Package.swift'],
    requireConfig: true,
  },
  {
    id: 'shfmt',
    extensions: ['.sh', '.bash', '.zsh'],
    command: ['shfmt', '-w', '$FILE'],
    configFiles: ['.editorconfig'],
    requireConfig: true,
  },
  {
    id: 'zigfmt',
    extensions: ['.zig'],
    command: ['zig', 'fmt', '$FILE'],
    configFiles: ['build.zig'],
    requireConfig: true,
  },
  {
    id: 'stylua',
    extensions: ['.lua'],
    command: ['stylua', '$FILE'],
    configFiles: ['stylua.toml', '.stylua.toml'],
    requireConfig: true,
  },
  {
    id: 'taplo',
    extensions: ['.toml'],
    command: ['taplo', 'fmt', '$FILE'],
    configFiles: ['taplo.toml', '.taplo.toml'],
    requireConfig: true,
  },
  {
    id: 'mix-format',
    extensions: ['.ex', '.exs'],
    command: ['mix', 'format', '$FILE'],
    configFiles: ['.formatter.exs'],
    requireConfig: true,
  },
  {
    id: 'dart-format',
    extensions: ['.dart'],
    command: ['dart', 'format', '$FILE'],
    configFiles: ['pubspec.yaml'],
    requireConfig: true,
  },
];

function isExecutable(file: string): boolean {
  try {
    accessSync(file, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function isInsideDir(dir: string, root: string): boolean {
  const rel = path.relative(root, dir);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/** Walks upward from `startDir` to `stopDir` (or filesystem root) looking for any file in `targets`. */
export function findUpAny(startDir: string, targets: readonly string[], stopDir?: string): string | undefined {
  let current = path.resolve(startDir);
  const boundary = stopDir ? path.resolve(stopDir) : undefined;
  if (boundary && !isInsideDir(current, boundary)) return undefined;
  while (true) {
    for (const target of targets) {
      const full = path.join(current, target);
      if (existsSync(full)) return full;
    }
    if (boundary && current === boundary) return undefined;
    if (!boundary && existsSync(path.join(current, '.git'))) return undefined;
    const parent = path.dirname(current);
    if (parent === current) return undefined;
    current = parent;
  }
}

function hasPackageJsonKey(startDir: string, key: string, stopDir?: string): string | undefined {
  const pkgPath = findUpAny(startDir, ['package.json'], stopDir);
  if (!pkgPath) return undefined;
  try {
    const parsed = JSON.parse(readFileSync(pkgPath, 'utf8')) as Record<string, unknown>;
    return Object.hasOwn(parsed, key) ? pkgPath : undefined;
  } catch {
    return undefined;
  }
}

function findLocalBin(startDir: string, binName: string, stopDir?: string): string | undefined {
  let current = path.resolve(startDir);
  const boundary = stopDir ? path.resolve(stopDir) : undefined;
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

interface ResolvedFormatter {
  id: string;
  executable: string;
  args: readonly string[];
  cwd: string;
}

export interface AutoFormatterOptions {
  formatters?: readonly FormatterDefinition[];
  timeoutMs?: number;
}

/** Runs a formatter to its end through the daemon's launcher, on the login PATH: its output, or why it gave none. */
async function runFormatter(resolved: ResolvedFormatter, args: readonly string[], {input, timeoutMs, signal}: {input?: string; timeoutMs: number; signal?: AbortSignal | undefined}):
  Promise<{stdout: string} | {error: string}> {
  const result = await supervisedProcesses(await programLauncher()).capture(resolved.executable, [...args],
    {cwd: resolved.cwd, env: await programEnv(), timeoutMs, maxBytes: 64 * 1024 * 1024, ...input !== undefined ? {input} : {}, ...signal ? {signal} : {}});
  if (result.exitCode === 0 && !result.error && !result.truncated) return {stdout: result.stdout};
  const said = result.stderr.split('\n').map(line => line.trim()).find(Boolean)?.slice(0, 300);
  if (result.exitCode === -1 && result.error) return {error: `${resolved.id} couldn’t run: ${result.error.message}`};
  return {error: `${resolved.id} failed: ${said ?? (result.truncated ? 'its output was too large' : `exit code ${result.exitCode}`)}`};
}

function resolveFormatterForFile(
  filePath: string,
  workspaceRoot: string,
  formatters: readonly FormatterDefinition[],
  searchPath: string,
): ResolvedFormatter | null {
  const ext = path.extname(filePath).toLowerCase();
  if (!ext) return null;
  const dir = path.dirname(filePath);
  for (const def of formatters) {
    if (!def.extensions.includes(ext)) continue;
    let configAnchor: string | undefined;
    if (def.configFiles?.length) configAnchor = findUpAny(dir, def.configFiles, workspaceRoot);
    if (!configAnchor && def.packageJsonKey) configAnchor = hasPackageJsonKey(dir, def.packageJsonKey, workspaceRoot);
    if (def.requireConfig && !configAnchor) continue;

    const baseCmd = def.command[0]!;
    const executable = (def.localBin ? findLocalBin(dir, def.localBin, workspaceRoot) : undefined) ?? findProgram(baseCmd, searchPath);
    if (!executable) continue;

    return {
      id: def.id,
      executable,
      args: def.command.slice(1),
      cwd: configAnchor ? path.dirname(configAnchor) : workspaceRoot,
    };
  }
  return null;
}

/** Formats an already-written UTF-8 file in place if a configured project formatter applies.
 * Preserves UTF-8 BOM (`\uFEFF`) and fails open (returns unchanged text, with `error` when the formatter failed). */
export async function formatFileAfterEdit(
  filePath: string,
  writtenText: string,
  options: {
    mark?: string;
    workspaceRoot?: string;
    write?: <R>(work: () => R) => R;
    signal?: AbortSignal;
    registry?: AutoFormatterOptions;
  } = {},
): Promise<FormatFileResult> {
  const absFile = path.resolve(filePath);
  const mark = options.mark ?? '';
  const workspaceRoot = options.workspaceRoot ?? path.dirname(absFile);
  const formatters = options.registry?.formatters ?? BUILTIN_FORMATTERS;
  const timeoutMs = options.registry?.timeoutMs ?? DEFAULT_FORMATTER_TIMEOUT_MS;
  const write = options.write ?? (<R>(work: () => R) => work());

  const resolved = resolveFormatterForFile(absFile, workspaceRoot, formatters, await programPath());
  if (!resolved) {
    return {formatted: false, changed: false, content: writtenText, mark};
  }

  // Strip BOM temporarily on disk if present so formatters that dislike BOM parse cleanly; restore afterwards.
  if (mark) {
    try {
      write(() => writeFileSync(absFile, writtenText, 'utf8'));
    } catch {
      return {formatted: false, changed: false, content: writtenText, mark};
    }
  }

  const args = resolved.args.map(arg => arg === '$FILE' ? absFile : arg);
  const ran = await runFormatter(resolved, args, {timeoutMs, signal: options.signal});

  if ('error' in ran) {
    // Restore BOM if we stripped it and the formatter failed.
    if (mark) {
      try { write(() => writeFileSync(absFile, mark + writtenText, 'utf8')); } catch {}
    }
    return {formatted: false, changed: false, content: writtenText, mark, error: ran.error};
  }

  try {
    const rawAfter = readFileSync(absFile, 'utf8');
    const afterHasBom = rawAfter.startsWith(UTF8_BOM);
    const cleanAfter = afterHasBom ? rawAfter.slice(UTF8_BOM.length) : rawAfter;
    if (mark && !afterHasBom) {
      write(() => writeFileSync(absFile, mark + cleanAfter, 'utf8'));
    }
    return {
      formatted: true,
      formatter: resolved.id,
      changed: cleanAfter !== writtenText,
      content: cleanAfter,
      mark,
    };
  } catch {
    return {formatted: false, changed: false, content: writtenText, mark};
  }
}

// ---- Text that isn't on disk yet (the Files editor's Format): the formatter the file would get, fed the
// text on stdin where the tool reads it, else run in place on a hidden copy beside the file, so its configuration
// and ignore rules are the file's own.
const STDIN_COMMANDS: Readonly<Record<string, readonly string[]>> = {
  oxfmt: ['--stdin-filepath', '$FILE'],
  biome: ['format', '--stdin-file-path=$FILE'],
  prettier: ['--stdin-filepath', '$FILE'],
  ruff: ['format', '--stdin-filename', '$FILE', '-'],
  black: ['--quiet', '--stdin-filename', '$FILE', '-'],
  gofmt: [],
  rustfmt: ['--emit', 'stdout'],
  'clang-format': ['--assume-filename=$FILE'],
  'swift-format': ['format', '--assume-filename', '$FILE'],
  shfmt: ['--filename', '$FILE'],
  zigfmt: ['fmt', '--stdin'],
  stylua: ['--stdin-filepath', '$FILE', '-'],
  taplo: ['fmt', '-'],
  'mix-format': ['format', '--stdin-filename', '$FILE', '-'],
};

/** The formatter a file would get here, by id, or null. */
export const formatterFor = async (filePath: string, workspaceRoot: string, formatters: readonly FormatterDefinition[] = BUILTIN_FORMATTERS): Promise<string | null> =>
  resolveFormatterForFile(path.resolve(filePath), workspaceRoot, formatters, await programPath())?.id ?? null;

/** Formats `text` as the content of `filePath` without writing that file. Unchanged text comes back when no formatter
 * applies, and with `error` when the one that applies couldn't format it; a UTF-8 BOM is kept. */
export async function formatText(
  filePath: string,
  text: string,
  options: {workspaceRoot?: string; signal?: AbortSignal; registry?: AutoFormatterOptions} = {},
): Promise<{formatted: boolean; formatter?: string; changed: boolean; content: string; error?: string}> {
  const absFile = path.resolve(filePath);
  const resolved = resolveFormatterForFile(absFile, options.workspaceRoot ?? path.dirname(absFile), options.registry?.formatters ?? BUILTIN_FORMATTERS, await programPath());
  const unchanged = {formatted: false, changed: false, content: text};
  if (!resolved) return unchanged;
  const timeoutMs = options.registry?.timeoutMs ?? DEFAULT_FORMATTER_TIMEOUT_MS;
  const mark = text.startsWith(UTF8_BOM) ? UTF8_BOM : '';
  const body = text.slice(mark.length);
  const stdin = STDIN_COMMANDS[resolved.id];
  let output: string;
  if (stdin) {
    const ran = await runFormatter(resolved, stdin.map(arg => arg.replace('$FILE', absFile)), {input: body, timeoutMs, signal: options.signal});
    if ('error' in ran) return {...unchanged, error: ran.error};
    output = ran.stdout;
  } else {
    const copy = path.join(path.dirname(absFile), `.aux-format-${randomBytes(4).toString('hex')}-${path.basename(absFile)}`);
    try {
      writeFileSync(copy, body, 'utf8');
      const ran = await runFormatter(resolved, resolved.args.map(arg => arg === '$FILE' ? copy : arg), {timeoutMs, signal: options.signal});
      if ('error' in ran) return {...unchanged, error: ran.error};
      output = readFileSync(copy, 'utf8');
    } catch (error) {
      return {...unchanged, error: `${resolved.id} couldn’t run: ${(error as Error).message}`};
    } finally {
      rmSync(copy, {force: true});
    }
  }
  const content = mark + output.replace(/^﻿/, '');
  return {formatted: true, formatter: resolved.id, changed: content !== text, content};
}
