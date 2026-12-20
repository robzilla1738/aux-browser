// What an SSH Project's chats get from its host beyond files and commands, each as this Mac gives
// it for a local Project: the project's formatter after an edit, its language servers (spoken to over the host's
// connection by the same client), the nested AGENTS.md beside a file read, and the Project's own skills, agents and
// commands. A tool the host doesn't have is skipped quietly, as it is here. Each look at the host is one round trip.
import {createHash} from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {BUILTIN_FORMATTERS, DEFAULT_FORMATTER_TIMEOUT_MS, type FormatterDefinition} from '../formatter/index.ts';
import {programEnv, programLauncher} from '../launch.ts';
import {LspClient} from '../lsp/client.ts';
import {BUILTIN_LSP_SERVERS, createLspManager, packagedBin, serverBinary, type LspHost, type LspManager, type ServerBinary} from '../lsp/manager.ts';
import {shellQuote as q} from './config.ts';
import type {RemoteWriteOptions} from '../tools/common.ts';
import type {RemoteRun} from './remote-workspace.ts';

/** The host as these tools reach it (ssh/remote-workspace.ts gives it). */
export interface HostAccess {
  label: string;
  /** A `/bin/sh` script run there with the login PATH; ssh's own failures throw. */
  run(script: string, options?: {input?: Buffer | string; timeoutMs?: number; signal?: AbortSignal}): Promise<RemoteRun>;
  read(file: string): Promise<Buffer>;
  write(file: string, bytes: Buffer | string, options?: RemoteWriteOptions): Promise<void>;
  /** The ssh client's argv for a program on the host whose stdin and stdout are the client's, run in `cwd` there. */
  pipe(file: string, args: readonly string[], cwd: string): Promise<{file: string; args: string[]}>;
}

/** A host's answer cut at NULs, its last empty field dropped. */
const fields = (out: Buffer) => {
  const parts = out.toString('utf8').split('\0');
  return parts.at(-1) === '' ? parts.slice(0, -1) : parts;
};
const UTF8_BOM = '﻿';
/** How long a look that finds an installed program (or none) holds, as this Mac's language servers hold theirs. */
const PROGRAM_CACHE_MS = 60_000;

/** Prints the first folder from `$1` up to `$2` (or the root) that holds one of the names after them; fails when none does. */
const UP = 'up() { d=$1; s=$2; shift 2; while :; do for n in "$@"; do [ -e "$d/$n" ] && { printf %s "$d"; return 0; }; done; '
  + '[ "$d" = "$s" ] && return 1; p=$(dirname -- "$d"); [ "$p" = "$d" ] && return 1; d=$p; done; }';
/** Prints the first `node_modules/.bin/$3` from `$1` up to `$2` (or the root). */
const LOCAL_BIN = 'lb() { d=$1; s=$2; while :; do [ -x "$d/node_modules/.bin/$3" ] && { printf %s "$d/node_modules/.bin/$3"; return 0; }; '
  + '[ "$d" = "$s" ] && return 1; p=$(dirname -- "$d"); [ "$p" = "$d" ] && return 1; d=$p; done; }';
/** Prints the folder of npm package `$2` as a project at `$1` resolves it: under the nearest `node_modules` up from there. */
const PACKAGE = 'pk() { d=$1; while :; do [ -f "$d/node_modules/$2/package.json" ] && { printf %s "$d/node_modules/$2"; return 0; }; '
  + 'p=$(dirname -- "$d"); [ "$p" = "$d" ] && return 1; d=$p; done; }';
/** Prints the folder of the package program `$1` on the PATH belongs to: the nearest package.json up from its real file. */
const PROGRAM_PACKAGE = 'pp() { x=$(command -v "$1" 2>/dev/null) && [ -x "$x" ] && f=$(realpath -- "$x" 2>/dev/null || readlink -f -- "$x") || return 1; '
  + 'd=$(dirname -- "$f"); while :; do [ -f "$d/package.json" ] && { printf %s "$d"; return 0; }; p=$(dirname -- "$d"); [ "$p" = "$d" ] && return 1; d=$p; done; }';

// ── Formatter ──

interface HostFormatter {id: string; executable: string; args: readonly string[]; cwd: string}

/** The formatter a file gets on the host, as formatter/index.ts chooses one here: the first for its extension whose project
 * config (or `package.json` key) is found from its folder up to `root`, its `node_modules/.bin` program before PATH. */
async function hostFormatterFor(access: HostAccess, file: string, root: string, formatters: readonly FormatterDefinition[]): Promise<HostFormatter | null> {
  const ext = path.extname(file).toLowerCase(), dir = path.dirname(file), defs = formatters.filter(def => def.extensions.includes(ext));
  if (!ext || !defs.length) return null;
  const script = [UP, LOCAL_BIN, `dir=${q(dir)}; root=${q(root)}`, ...defs.map(def => [
    `a=$(up "$dir" "$root" ${(def.configFiles ?? []).map(q).join(' ')}) || a=`,
    def.packageJsonKey ? 'k=$(up "$dir" "$root" package.json) && j=$(cat -- "$k/package.json" 2>/dev/null) || { k=; j=; }' : 'k=; j=',
    def.localBin ? `b=$(lb "$dir" "$root" ${q(def.localBin)}) || b=` : 'b=',
    `c=$(command -v ${q(def.command[0]!)} 2>/dev/null) || c=`,
    'printf "%s\\0%s\\0%s\\0%s\\0%s\\0" "$a" "$k" "$j" "$b" "$c"'].join('\n'))].join('\n');
  const answer = fields((await access.run(script)).stdout);
  for (const [index, def] of defs.entries()) {
    const [anchor = '', pkgDir = '', pkgJson = '', localBin = '', onPath = ''] = answer.slice(index * 5, index * 5 + 5);
    let configDir = anchor;
    if (!configDir && def.packageJsonKey && pkgDir) {
      try {
        if (Object.hasOwn(JSON.parse(pkgJson) as object, def.packageJsonKey)) configDir = pkgDir;
      } catch {
        // A package.json that doesn't parse names no formatter.
      }
    }
    if (def.requireConfig && !configDir) continue;
    const executable = localBin || onPath;
    if (executable.startsWith('/')) return {id: def.id, executable, args: def.command.slice(1), cwd: configDir || root};
  }
  return null;
}

const formatters = new WeakMap<HostAccess, Map<string, {at: number; found: HostFormatter | null}>>();

/** The formatter a file gets on the host (`hostFormatterFor`), looked for again once PROGRAM_CACHE_MS old. */
export async function formatterOnHost(access: HostAccess, file: string, root: string, registry: readonly FormatterDefinition[] = BUILTIN_FORMATTERS): Promise<HostFormatter | null> {
  const cache = formatters.get(access) ?? new Map<string, {at: number; found: HostFormatter | null}>(), key = `${root}\0${path.dirname(file)}\0${path.extname(file).toLowerCase()}`;
  formatters.set(access, cache);
  const cached = cache.get(key);
  if (cached && Date.now() - cached.at < PROGRAM_CACHE_MS) return cached.found;
  const found = await hostFormatterFor(access, file, root, registry);
  cache.set(key, {at: Date.now(), found});
  return found;
}

export async function formatOnHost(access: HostAccess, file: string, text: string, {mark = '', root, signal, registry = BUILTIN_FORMATTERS, buffer = false}:
  {mark?: string; root: string; signal?: AbortSignal | undefined; registry?: readonly FormatterDefinition[]; buffer?: boolean}): Promise<{formatted: boolean; formatter?: string; content: string}> {
  const unchanged = {formatted: false, content: text};
  try {
    const found = await formatterOnHost(access, file, root, registry);
    if (!found) return unchanged;
    const seconds = Math.ceil(DEFAULT_FORMATTER_TIMEOUT_MS / 1000);
    // The copy: a new file of the same name's extension beside it, made only if no such file is there (noclobber), gone after.
    const copy = buffer ? path.posix.join(path.posix.dirname(file), `.aux-format-${createHash('sha256').update(`${file}\0${Date.now()}\0${Math.random()}`).digest('hex').slice(0, 12)}${path.extname(file)}`) : file;
    const args = found.args.map(arg => arg === '$FILE' ? copy : arg);
    // The formatter runs in its own group, ended by a timer of its own there when it runs too long. Both are reaped with
    // the shell's stderr closed off, so its "Terminated" report of either stays out of the answer.
    const script = [`f=${q(copy)}`, ...buffer ? ['trap \'rm -f -- "$f"\' EXIT', '( set -C; cat > "$f" ) || exit 4'] : [],
      ...mark ? ['t=$(mktemp) && tail -c +4 -- "$f" > "$t" && cat -- "$t" > "$f"; rm -f -- "$t"'] : [],
      `cd ${q(found.cwd)} || exit 4`, 'set -m', `${[found.executable, ...args].map(q).join(' ')} </dev/null >/dev/null 2>&1 &`, 'c=$!',
      `( sleep ${seconds}; kill -TERM -"$c" 2>/dev/null ) >/dev/null 2>&1 &`, 'k=$!', 'wait "$c" 2>/dev/null; s=$?', '{ kill -TERM -"$k"; wait "$k"; } 2>/dev/null',
      '[ "$s" = 0 ] || exit 4', 'cat -- "$f"'].join('\n');
    const result = await access.run(script, {timeoutMs: DEFAULT_FORMATTER_TIMEOUT_MS + 15_000, ...signal ? {signal} : {}, ...buffer ? {input: text} : {}});
    if (result.exitCode !== 0) {
      if (mark) await access.write(file, mark + text);
      return unchanged;
    }
    const after = result.stdout.toString('utf8'), clean = after.startsWith(UTF8_BOM) ? after.slice(1) : after;
    if (mark && !after.startsWith(UTF8_BOM)) await access.write(file, mark + clean);
    return {formatted: true, formatter: found.id, content: clean};
  } catch {
    return unchanged;
  }
}

// ── Language servers ──

/** This Mac's LSP manager looking at, and starting its servers on, the host: the servers it finds installed there, run over
 * the host's connection, their files the host's paths. */
export function hostLspHost(access: HostAccess): LspHost {
  const known = lspHosts.get(access);
  if (known) return known;
  const binaries = new Map<string, {at: number; resolved: {command: string; args: readonly string[]} | null}>();
  const made: LspHost = {
    async findRoot(startDir, markers, stopAt) {
      const script = [`d=${q(startDir)}; s=${q(stopAt ?? '')}`, 'while :; do', `  for n in ${[...markers, '.git'].map(q).join(' ')}; do [ -e "$d/$n" ] && { printf %s "$d"; exit 0; }; done`,
        '  [ -n "$s" ] && [ "$d" = "$s" ] && exit 1', '  p=$(dirname -- "$d"); [ "$p" = "$d" ] && exit 1; d=$p', 'done'].join('\n');
      const result = await access.run(script);
      return result.exitCode === 0 && result.stdout.length ? result.stdout.toString('utf8') : null;
    },
    async hasAny(dir, names) {
      return (await access.run(`for n in ${names.map(q).join(' ')}; do [ -e ${q(dir)}/"$n" ] && exit 0; done; exit 1`)).exitCode === 0;
    },
    async readText(file) {
      try {
        return (await access.read(file)).toString('utf8');
      } catch {
        return null;
      }
    },
    async resolveBinary(spec, root, fresh = false) {
      const key = `${spec.id}\0${root}`, cached = binaries.get(key);
      if (cached && !fresh && Date.now() - cached.at < PROGRAM_CACHE_MS) return cached.resolved;
      // One look: each packaged server's package as the project resolves it (else, with `onPath`, as its program on the PATH
      // belongs to), printed with its package.json ('p', index, folder, text); then the first candidate found ('c', index,
      // program), as lsp/manager.ts chooses here.
      const packaged = spec.packaged ?? [];
      const script = [LOCAL_BIN, PACKAGE, PROGRAM_PACKAGE, `r=${q(root)}`, ...packaged.map((entry, index) =>
        `x=$(pk "$r" ${q(entry.name)})${entry.onPath ? ` || x=$(pp ${q(entry.bin)})` : ''} && { printf 'p\\0%s\\0%s\\0' ${index} "$x"; cat -- "$x/package.json"; printf '\\0'; }`),
      ...spec.candidates.map((candidate, index) => [
        ...candidate.localBin ? [`x=$(lb "$r" "" ${q(candidate.localBin)}) && { printf 'c\\0%s\\0%s' ${index} "$x"; exit 0; }`] : [],
        `x=$(command -v ${q(candidate.command)} 2>/dev/null) && [ -x "$x" ] && { printf 'c\\0%s\\0%s' ${index} "$x"; exit 0; }`,
        ...candidate.xcrunTool ? [`[ "$(uname -s)" = Darwin ] && x=$(xcrun --find ${q(candidate.xcrunTool)} 2>/dev/null) && [ -x "$x" ] && { printf 'c\\0%s\\0%s' ${index} "$x"; exit 0; }`] : [],
      ].join('\n')), 'exit 0'].join('\n');
      const answer = fields((await access.run(script)).stdout);
      let resolved: ServerBinary | null = null;
      for (let at = 0; at < answer.length && !resolved;) {
        if (answer[at] === 'p') {
          const entry = packaged[Number(answer[at + 1])], program = entry && packagedBin(answer[at + 2]!, answer[at + 3] ?? '', entry);
          if (program && (await access.run(`[ -x ${q(program)} ]`)).exitCode === 0) resolved = serverBinary(program, entry);
          at += 4;
        } else {
          const candidate = answer[at] === 'c' ? spec.candidates[Number(answer[at + 1])] : undefined;
          if (candidate && answer[at + 2]) resolved = serverBinary(answer[at + 2]!, candidate);
          at += 3;
        }
      }
      binaries.set(key, {at: Date.now(), resolved});
      return resolved;
    },
    async start(binary, root, spec) {
      const {file, args} = await access.pipe(binary.command, [...binary.args], root);
      // The client runs here (in this Mac's home, as the ssh client needs a folder), through the daemon's launcher; the server
      // and its files are the host's.
      return new LspClient({launcher: await programLauncher(), env: await programEnv(), command: file, args, cwd: os.homedir(), rootUri: pathToFileURL(root).href, processId: null,
        ...spec.initializationOptions ? {initializationOptions: spec.initializationOptions} : {}});
    },
  };
  lspHosts.set(access, made);
  return made;
}
const lspHosts = new WeakMap<HostAccess, LspHost>();

/** The language server the host has installed for a file, by its id (as `LspManager.serverFor` answers here), or null: found
 * from the file's folder up to `root`, its program looked for there. */
export async function languageServerOnHost(access: HostAccess, root: string, file: string): Promise<string | null> {
  const ext = path.extname(file).toLowerCase(), spec = BUILTIN_LSP_SERVERS.find(server => server.extensions.includes(ext));
  if (!spec) return null;
  const host = hostLspHost(access), workspaceRoot = await host.findRoot(path.posix.dirname(file), spec.rootMarkers, root) ?? root;
  return await host.resolveBinary(spec, workspaceRoot) ? spec.id : null;
}

/** The language servers of a host, as `getLspManager()` is this Mac's. */
export const hostLspManager = (access: HostAccess): LspManager => createLspManager({host: hostLspHost(access)});

// ── Nested instructions ──

export interface HostInstruction {path: string; relativePath: string; content: string; kind: 'AGENTS.md' | 'CLAUDE.md'}

/** The AGENTS.md and CLAUDE.md files in the folders between `root` and a file read there (`root`'s own excluded: the
 * prompt has it), shallowest first, as files.ts `discoverNestedInstructions` finds them here. */
export async function hostInstructionsNear(access: HostAccess, file: string, root: string, known: ReadonlySet<string> | undefined, maxBytes: number): Promise<HostInstruction[]> {
  const relative = path.relative(root, file);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) return [];
  const dirs: string[] = [];
  for (let at = path.dirname(file); at !== root && at.startsWith(`${root}/`); at = path.dirname(at)) dirs.unshift(at);
  const candidates = dirs.flatMap(dir => (['AGENTS.md', 'CLAUDE.md'] as const).map(kind => ({at: path.join(dir, kind), kind})))
    .filter(({at}) => at !== file && !known?.has(at));
  if (!candidates.length) return [];
  const script = candidates.map(({at}) => `f=${q(at)}; [ -f "$f" ] && [ "$(wc -c < "$f")" -le ${maxBytes} ] && { printf '%s\\0' "$f"; cat -- "$f"; printf '\\0'; }`).join('\n');
  const answer = fields((await access.run(`${script}\nexit 0`)).stdout), found: HostInstruction[] = [];
  for (let index = 0; index + 1 < answer.length; index += 2) {
    const at = answer[index]!;
    found.push({path: at, relativePath: path.relative(root, at), content: answer[index + 1]!, kind: path.basename(at) as HostInstruction['kind']});
  }
  return found;
}

// ── The Project's skills, agents and commands ──

/** A definition file on the host: its text, unless it is larger than `MAX_DEFINITION_BYTES` (then only its size). */
export interface HostDefinitionFile {path: string; size: number; text?: string}
export interface HostAgentFiles {
  /** The skills under the Project's `.agents/skills` (skills.ts `discover`: a folder's SKILL.md, or a loose `.md` at its top). */
  skills: {path: string; text: string}[];
  /** Each definition folder's markdown files (definitions.ts `markdownFiles`), by folder. */
  definitions: ReadonlyMap<string, HostDefinitionFile[]>;
  /** Changes when any of it does. */
  stamp: string;
}

/** One walk of the host for the Project's skills and its agents' and commands' folders. Folders are followed once each
 * (by their real path), dot entries and node_modules skipped; a definition folder, and what it holds, must resolve inside
 * the Project, its depth and count as definitions.ts reads them here. */
function agentFilesScript(folder: string, definitionDirs: readonly string[], {maxDefinitionBytes, maxDepth, maxFiles}: {maxDefinitionBytes: number; maxDepth: number; maxFiles: number}) {
  return [
    `base=$(cd ${q(folder)} 2>/dev/null && pwd -P) || exit 0`,
    'nl=\'\n\'; seen=$nl',
    // A folder's real path, once: fails for one seen before or (in a definition folder) outside the Project.
    'fresh() { r=$(cd "$1" 2>/dev/null && pwd -P) || return 1; case "$seen" in *"$nl$r$nl"*) return 1;; esac; seen="$seen$r$nl";'
      + ' [ "$2" = in ] || return 0; case "$r" in "$base"|"$base"/*) return 0;; esac; return 1; }',
    'skill() { printf "S\\0%s\\0" "$1"; cat -- "$1"; printf "\\0"; }',
    // skills.ts discover: below the top, a folder with a SKILL.md is that skill and is not looked into further.
    'skills() { fresh "$1" || return 0; if [ "$2" -gt 0 ] && [ -f "$1/SKILL.md" ]; then skill "$1/SKILL.md"; return 0; fi',
    '  for e in "$1"/*; do [ -e "$e" ] || continue; case "${e##*/}" in node_modules) continue;; esac',
    '    if [ -d "$e" ]; then skills "$e" $(($2 + 1)); elif [ "$2" -eq 0 ] && [ -f "$e" ]; then case "$e" in *.md) skill "$e";; esac; fi; done; }',
    'def() { z=$(wc -c < "$2" | tr -d " "); printf "D\\0%s\\0%s\\0%s\\0" "$1" "$2" "$z"; '
      + `[ "$z" -le ${maxDefinitionBytes} ] && cat -- "$2"; printf "\\0"; n=$((n + 1)); }`,
    // definitions.ts markdownFiles: every .md under the folder, its depth and count bounded as there.
    'defs() { [ "$n" -ge ' + maxFiles + ' ] && return 0; [ "$3" -gt ' + maxDepth + ' ] && return 0; fresh "$2" in || return 0',
    '  for e in "$2"/*; do [ -e "$e" ] || continue; [ "$n" -ge ' + maxFiles + ' ] && return 0; case "${e##*/}" in node_modules) continue;; esac',
    '    if [ -L "$e" ]; then t=$(readlink -f -- "$e" 2>/dev/null) || continue; case "$t" in "$base"|"$base"/*) ;; *) continue;; esac; fi',
    '    if [ -d "$e" ]; then defs "$1" "$e" $(($3 + 1)); elif [ -f "$e" ]; then case "$e" in *.md) def "$1" "$e";; esac; fi; done; }',
    `[ -d ${q(path.join(folder, '.agents', 'skills'))} ] && skills ${q(path.join(folder, '.agents', 'skills'))} 0`,
    ...definitionDirs.map(dir => `n=0; [ -d ${q(dir)} ] && defs ${q(dir)} ${q(dir)} 0`),
    'exit 0',
  ].join('\n');
}

const agentFiles = new WeakMap<HostAccess, Map<string, {at: number; files: HostAgentFiles}>>();
/** How long one look at the Project's agent files serves, as skills.ts holds a folder's index here: a turn's prompt, its
 * tools and its agents share it. */
export const AGENT_FILES_CACHE_MS = 5_000;

/** The Project's skills, agents and commands on the host, looked at again once AGENT_FILES_CACHE_MS old. */
export async function hostAgentFiles(access: HostAccess, folder: string, definitionDirs: readonly string[], limits: {maxDefinitionBytes: number; maxDepth: number; maxFiles: number}): Promise<HostAgentFiles> {
  const cache = agentFiles.get(access) ?? new Map<string, {at: number; files: HostAgentFiles}>(), key = `${folder}\0${definitionDirs.join('\0')}`, cached = cache.get(key);
  agentFiles.set(access, cache);
  if (cached && Date.now() - cached.at < AGENT_FILES_CACHE_MS) return cached.files;
  const result = await access.run(agentFilesScript(folder, definitionDirs, limits), {timeoutMs: 60_000});
  const answer = fields(result.stdout), skills: HostAgentFiles['skills'] = [], definitions = new Map<string, HostDefinitionFile[]>();
  for (let index = 0; index < answer.length;) {
    if (answer[index] === 'S') {
      skills.push({path: answer[index + 1]!, text: answer[index + 2] ?? ''});
      index += 3;
    } else if (answer[index] === 'D') {
      const [dir, file, size, text] = answer.slice(index + 1, index + 5) as [string, string, string, string | undefined];
      definitions.set(dir, [...definitions.get(dir) ?? [], {path: file, size: Number(size), ...Number(size) <= limits.maxDefinitionBytes ? {text: text ?? ''} : {}}]);
      index += 5;
    } else break;
  }
  const files = {skills, definitions, stamp: createHash('sha256').update(result.stdout).digest('hex')};
  cache.set(key, {at: Date.now(), files});
  return files;
}

/** Settings changed the Project's skills on the host (ssh/remote-skills.ts): the next look reads them again. */
export const forgetHostAgentFiles = (access: HostAccess): void => void agentFiles.delete(access);

/** The last look at the Project's agent files, for a caller that can't wait for the host; undefined before the first. */
export const lastHostAgentFiles = (access: HostAccess, folder: string, definitionDirs: readonly string[]): HostAgentFiles | undefined =>
  agentFiles.get(access)?.get(`${folder}\0${definitionDirs.join('\0')}`)?.files;
