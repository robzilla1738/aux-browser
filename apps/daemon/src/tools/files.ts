import {isUtf8} from 'node:buffer';
import {randomBytes} from 'node:crypto';
import {closeSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, realpathSync, renameSync, rmSync, statSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import {createTwoFilesPatch} from 'diff';
import {Type} from 'typebox';
import {formatFileAfterEdit, type AutoFormatterOptions} from '../formatter/index.ts';
import {formatDiagnosticsForTool, getLspManager, type LspFileDiagnostic, type LspManager} from '../lsp/manager.ts';
import {previewLines, readTextWindow} from './read-text-window.ts';
import {chatRelative, formatSize, MAX_BYTES, MAX_LINES, remoteOf, resolveToolPath, text, type FileChange, type RemoteFiles, type Tool, type ToolContext, type ToolResult} from './common.ts';
import {MAX_MODEL_IMAGE_BYTES, isHeicHeader, type ModelImagePreparer} from './model-images.ts';

const OFFICE: Record<string, string> = {'.docx': 'docx', '.pptx': 'pptx', '.xlsx': 'xlsx', '.xlsm': 'xlsx'};
const NESTED_INSTRUCTION_FILES = ['AGENTS.md', 'CLAUDE.md'] as const;
const MAX_INSTRUCTION_BYTES = 64 * 1024;
const MAX_SIBLING_SCAN = 500;
const MAX_SUGGESTIONS = 3;

/** Deadlock-free sorted per-file async mutex preventing parallel edit/write/patch race overwrites. */
export class KeyedMutex {
  readonly #tails = new Map<string, Promise<void>>();

  async withLocks<R>(paths: readonly string[], work: () => Promise<R> | R): Promise<R> {
    const sorted = [...new Set(paths.map(item => path.resolve(item)))].sort();
    if (!sorted.length) return await work();
    const releases: (() => void)[] = [];
    for (const key of sorted) {
      const previous = this.#tails.get(key) ?? Promise.resolve();
      let release!: () => void;
      const current = new Promise<void>(resolve => { release = resolve; });
      const chain = previous.then(() => current);
      this.#tails.set(key, chain);
      await previous;
      releases.push(() => {
        release();
        if (this.#tails.get(key) === chain) this.#tails.delete(key);
      });
    }
    try {
      return await work();
    } finally {
      for (let i = releases.length - 1; i >= 0; i--) releases[i]!();
    }
  }
}

export const sharedFileMutex = new KeyedMutex();

/** Tracks `(mtimeMs, size)` for files read in a session so `edit_file` / `apply_patch` catch external on-disk modifications
 * before overwriting them. Never blocks editing a file that wasn't read first (Power, not nerfs). */
export class FileReadTracker {
  readonly #seen = new Map<string, {mtimeMs: number; size: number}>();

  recordRead(filePath: string): void {
    const key = path.resolve(filePath);
    const st = statSync(key, {throwIfNoEntry: false});
    if (st?.isFile()) this.#seen.set(key, {mtimeMs: st.mtimeMs, size: st.size});
  }

  recordWrite(filePath: string): void {
    this.recordRead(filePath);
  }

  forget(filePath: string): void {
    this.#seen.delete(path.resolve(filePath));
  }

  assertFresh(filePath: string, shown: string): void {
    const key = path.resolve(filePath);
    const prev = this.#seen.get(key);
    if (!prev) return;
    const st = statSync(key, {throwIfNoEntry: false});
    if (!st?.isFile()) return;
    if (Math.abs(st.mtimeMs - prev.mtimeMs) > 1 || st.size !== prev.size) {
      throw Error(`${shown} was modified on disk since you last read it. Call read_file on ${shown} again before editing so you do not overwrite external changes.`);
    }
  }
}

/** Writes UTF-8 content atomically via temp file + rename in the same directory so a failure never leaves half-written files. */
export function writeFileAtomicSync(filePath: string, content: string | Buffer, mode = 0o666): void {
  const dir = path.dirname(filePath);
  mkdirSync(dir, {recursive: true});
  const tmp = path.join(dir, `.aux-tmp-${randomBytes(6).toString('hex')}-${path.basename(filePath)}`);
  try {
    writeFileSync(tmp, content, {mode});
    renameSync(tmp, filePath);
  } catch (error) {
    rmSync(tmp, {force: true});
    throw error;
  }
}

export interface DiscoveredInstruction {
  path: string;
  relativePath: string;
  content: string;
  kind: 'AGENTS.md' | 'CLAUDE.md';
}

/** How much one read shows: 2,000 lines and 36,864 bytes by default, more for a model with a larger context (`readLimits`). */
export type ReadLimits = {maxLines: number; maxBytes: number};
export const DEFAULT_READ_LIMITS: ReadLimits = {maxLines: MAX_LINES, maxBytes: MAX_BYTES};
/** A read's limits for a model's context window (tokens): about 5% of it in bytes, never less than the defaults and at most
 * 256 KB, with the line count scaled the same way. */
export function readLimits(contextWindow?: number): ReadLimits {
  if (!(contextWindow && contextWindow > 0)) return DEFAULT_READ_LIMITS;
  const maxBytes = Math.min(262_144, Math.max(MAX_BYTES, Math.floor(contextWindow * 0.2)));
  return {maxBytes, maxLines: Math.round(MAX_LINES * maxBytes / MAX_BYTES)};
}

/** An image's type from its first bytes. */
export function sniffImage(head: Uint8Array): string | undefined {
  const at = (offset: number, ...bytes: number[]) => bytes.every((byte, index) => head[offset + index] === byte);
  if (at(0, 0x89, 0x50, 0x4e, 0x47)) return 'image/png';
  if (at(0, 0xff, 0xd8, 0xff)) return 'image/jpeg';
  if (at(0, 0x47, 0x49, 0x46, 0x38)) return 'image/gif';
  if (at(0, 0x52, 0x49, 0x46, 0x46) && at(8, 0x57, 0x45, 0x42, 0x50)) return 'image/webp';
  return undefined;
}

/** How much of a file is looked at to tell text from binary. */
const SNIFF_BYTES = 8192;
const BINARY_TYPES: [number, number[], string][] = [[0, [0x50, 0x4b, 0x03, 0x04], 'application/zip'], [0, [0x1f, 0x8b], 'application/gzip'],
  [0, [0x25, 0x50, 0x44, 0x46], 'application/pdf'], [0, [0x7f, 0x45, 0x4c, 0x46], 'ELF executable'], [0, [0xcf, 0xfa, 0xed, 0xfe], 'Mach-O executable'],
  [0, [0xca, 0xfe, 0xba, 0xbe], 'Mach-O universal binary'], [0, [0x00, 0x61, 0x73, 0x6d], 'application/wasm'], [0, [0x53, 0x51, 0x4c, 0x69, 0x74, 0x65], 'SQLite database'],
  [0, [0x62, 0x70, 0x6c, 0x69, 0x73, 0x74], 'binary property list'], [0, [0x28, 0xb5, 0x2f, 0xfd], 'application/zstd'], [0, [0xfd, 0x37, 0x7a, 0x58, 0x5a], 'application/x-xz'],
  [257, [0x75, 0x73, 0x74, 0x61, 0x72], 'application/x-tar']];

/** The text encodings `read_file` reads besides UTF-8, by their first bytes. */
export type TextEncoding = 'UTF-8' | 'UTF-16LE' | 'UTF-16BE' | 'Windows-1252';
/** Windows-1252's characters for 0x80-0x9F (Latin-1 has C1 controls there); the five it leaves undefined stay as they are. */
const CP1252 = '€\x81‚ƒ„…†‡ˆ‰Š‹Œ\x8dŽ\x8f\x90‘’“”•–—˜™š›œ\x9džŸ';
/** Whether a byte is a control character no text file has: not tab, line feed, form feed, carriage return or escape. */
const control = (byte: number) => byte < 0x20 && ![0x09, 0x0a, 0x0c, 0x0d, 0x1b].includes(byte);

export function textEncoding(head: Uint8Array, whole: boolean): TextEncoding | undefined {
  if (head[0] === 0xff && head[1] === 0xfe) return 'UTF-16LE';
  if (head[0] === 0xfe && head[1] === 0xff) return 'UTF-16BE';
  if (head.includes(0)) {
    const pairs = Math.floor(head.length / 2);
    let low = 0, high = 0;
    for (let i = 0; i < pairs * 2; i += 2) {
      if (head[i] !== 0 && head[i + 1] === 0) low++;
      else if (head[i] === 0 && head[i + 1] !== 0) high++;
    }
    return pairs && low >= pairs * 0.9 ? 'UTF-16LE' : pairs && high >= pairs * 0.9 ? 'UTF-16BE' : undefined;
  }
  let end = head.length;
  if (!whole) {
    // Drop a last character the sniff cut short: up to three continuation bytes after its lead byte.
    let back = 0;
    while (back < 3 && end - back > 0 && (head[end - 1 - back]! & 0xc0) === 0x80) back++;
    if (end - back > 0 && head[end - 1 - back]! >= 0xc0) end -= back + 1;
  }
  if (isUtf8(head.subarray(0, end))) return 'UTF-8';
  return head.filter(control).length <= head.length * 0.01 ? 'Windows-1252' : undefined;
}

/** A file in another encoding as UTF-8, without its byte-order mark. */
export function asUtf8(bytes: Buffer, encoding: Exclude<TextEncoding, 'UTF-8'>): Buffer {
  if (encoding === 'Windows-1252') return Buffer.from(Array.from(bytes, byte => byte >= 0x80 && byte <= 0x9f ? CP1252[byte - 0x80]! : String.fromCharCode(byte)).join(''));
  const even = bytes.subarray(0, bytes.length & ~1), units = encoding === 'UTF-16LE' ? even : Buffer.from(even).swap16();
  return Buffer.from(units.toString('utf16le').replace(/^\ufeff/, ''));
}

/** A page of a file in another encoding, which its first line names. */
const pageOf = (bytes: Buffer, encoding: Exclude<TextEncoding, 'UTF-8'>, args: {offset?: number; limit?: number; byte_offset?: number}, limits?: ReadLimits) =>
  `[Read as ${encoding} text.]\n${chooseLines(previewLines(asUtf8(bytes, encoding), true), Math.max(1, Math.ceil(args.offset ?? 1)), args.limit, limits, args.byte_offset)}`;

/** What `read_file` says of a binary file in place of its bytes: its type, size and how to look inside. */
export function describeBinary(head: Uint8Array, size: number, shown: string): string {
  const at = (offset: number, bytes: number[]) => bytes.every((byte, index) => head[offset + index] === byte);
  const extension = path.extname(shown).slice(1).toLowerCase();
  const type = BINARY_TYPES.find(([offset, bytes]) => at(offset, bytes))?.[2] ?? (extension ? `.${extension} file` : 'unknown type');
  const quoted = `'${shown.replace(/'/g, `'\\''`)}'`;
  return `Binary file (${type}, ${formatSize(size)}): ${shown}. Its bytes are not text, so they are not shown. Inspect it with bash, e.g. \`file ${quoted}\` or \`xxd ${quoted} | head -n 32\`.`;
}

/** A bounded page of the file. A continuation is addressed by line and by byte within that line. */
export async function readText(file: string, _shown: string, offset?: number, limit?: number, limits: ReadLimits = DEFAULT_READ_LIMITS, byteOffset?: number, signal?: AbortSignal): Promise<string> {
  const start = Math.max(1, Math.ceil(offset ?? 1));
  const window = await readTextWindow(file, start, byteOffset ?? 0, limits.maxBytes, signal);
  return chooseLines(window.lines, start, limit, limits, byteOffset, window);
}

/** Format complete lines and an optional bounded prefix. Only a window that reached EOF knows the exact total. */
export function chooseLines(lines: Iterable<Buffer | {prefix: Buffer}>, offset?: number, limit?: number, {maxLines, maxBytes}: ReadLimits = DEFAULT_READ_LIMITS, byteOffset?: number, window?: {complete: boolean; size: number}): string {
  const start = Math.max(1, offset ?? 1), wanted = limit === undefined ? Infinity : Math.max(0, limit), kept: string[] = [];
  let total = window ? start - 1 : 0, bytes = 0, stoppedBy: 'lines' | 'bytes' | undefined, taken = 0;
  let continuedAt: number | undefined;
  for (const part of lines) {
    total++;
    if (total < start) continue;
    if (taken >= wanted || stoppedBy) {
      if (window && !window.complete) break;
      continue;
    }
    const complete = Buffer.isBuffer(part), line = complete ? part : part.prefix;
    const cost = line.length + (kept.length ? 1 : 0);
    if (kept.length >= maxLines) stoppedBy = 'lines';
    else if (!kept.length && (byteOffset !== undefined || !complete || line.length > maxBytes)) {
      const from = window ? 0 : byteOffset ?? 0;
      if (from > line.length) throw Error(`Byte offset ${from} is beyond line ${total} (${line.length} bytes)`);
      if (from < line.length && (line[from]! & 0xc0) === 0x80) throw Error(`Byte offset ${byteOffset ?? 0} splits a UTF-8 character on line ${total}`);
      let end = Math.min(line.length, from + maxBytes);
      while (end < line.length && (line[end]! & 0xc0) === 0x80) end--;
      kept.push(line.subarray(from, end).toString('utf8'));
      continuedAt = !complete || end < line.length ? (window ? byteOffset ?? 0 : 0) + end : undefined;
      bytes = end - from;
      taken++;
      stoppedBy = 'bytes';
    } else if (!complete || bytes + cost > maxBytes) stoppedBy = 'bytes';
    else {
      kept.push(line.toString('utf8'));
      bytes += cost;
      taken++;
    }
  }
  if (start > total) throw Error(`Offset ${start} is beyond end of file (${total} lines total)`);
  const last = start + kept.length - 1, notes: string[] = [];
  if (continuedAt !== undefined) notes.push(`[Line ${start} continues: use offset=${start}, byte_offset=${continuedAt} to read the next part.]`);
  const uncounted = window && !window.complete;
  const of = uncounted ? `a ${formatSize(window.size)} file` : String(total);
  if (stoppedBy && continuedAt === undefined) notes.push(`[Showing lines ${start}-${last} of ${of}${stoppedBy === 'bytes' ? ` (${formatSize(maxBytes)} limit)` : ''}. Use offset=${last + 1} to continue.]`);
  else if (last < total && taken >= wanted) notes.push(uncounted ? `[More lines in file. Use offset=${last + 1} to continue.]` : `[${total - last} more lines in file. Use offset=${last + 1} to continue.]`);
  return kept.join('\n') + notes.map(note => `\n\n${note}`).join('');
}

export interface ReadFileOptions {
  /** Text of a PDF's pages, by Aux's native PDF binding. Without it a PDF is read as any other file. */
  pdfText?: (file: string) => Promise<string[]>;
  /** A HEIC or HEIF image as PNG bytes, by Aux's file utility. */
  toPng?: (file: string) => Promise<Buffer>;
  /** Cache-safe image bytes resized into the provider contract, when the product supplies its image pipeline. */
  prepareImage?: ModelImagePreparer;
  /** Told when a skill's own file is read, so the chat's tool state can record it. */
  onSkillRead?: (file: string, skill: {name?: string; icon?: string}) => void;
  /** How much one read shows, for the chat's model now (`readLimits`); the defaults without it. */
  limits?: () => ReadLimits;
  /** Workspace root boundary for repo-prefix reroot and dynamic nested AGENTS.md/CLAUDE.md discovery. */
  workspaceRoot?: string | undefined;
  /** Already-loaded instruction file paths so nested discovery skips duplicates. */
  knownInstructions?: ReadonlySet<string> | undefined;
  /** Emitted when reading a file inside a subdirectory discovers nested AGENTS.md/CLAUDE.md files. */
  onInstructionsDiscovered?: ((items: readonly DiscoveredInstruction[]) => void) | undefined;
  /** Shared per-chat tracker recording `(mtimeMs, size)` on read so edits catch stale files. */
  readTracker?: FileReadTracker | undefined;
}

export interface FileMutationOptions {
  workspaceRoot?: string | undefined;
  mutex?: KeyedMutex | undefined;
  /** Auto-format edited/written files when a configured project formatter applies (default true). */
  format?: boolean | undefined;
  formatterRegistry?: AutoFormatterOptions | undefined;
  /** Collect fresh LSP diagnostics after edits (pass `false` to disable, or a custom manager). */
  lsp?: LspManager | false | undefined;
  lspWaitMs?: number | undefined;
  /** Shared per-chat tracker for read-before-edit stale-mtime protection. */
  readTracker?: FileReadTracker | undefined;
}

/** The file a successful call read or wrote, as the tool found it (links followed, the case as it is on disk, as `meta`
 * compares it): the record `meta` lets a chat open wherever it is (namespaces/meta.ts). Only a call that succeeded reports it; a refused or failed one never does. */
export const touched = (file: string, access: 'read' | 'written') => {
  const location = realpathSync.native(file), {dev, ino, birthtimeMs} = statSync(location);
  return {auxFile: {path: location, access, identity: {dev, ino, birthtimeMs}}};
};

export async function permittedPath(context: ToolContext, given: string, mode: 'read' | 'write', callId: string, signal?: AbortSignal) {
  const requested = resolveToolPath(context, given);
  if (context.permittedFile) return context.permittedFile(mode, requested, callId, signal);
  await context.permit?.(mode, requested);
  return requested;
}

/** Typographic quotes, dashes and Unicode spaces (including macOS `U+202F` narrow no-break space) folded to plain ASCII. */
export const plain = (value: string) => value.replace(/[‘’‚‛]/g, "'").replace(/[“”„‟]/g, '"').replace(/[‐‑‒–—―−]/g, '-')
  .replace(/[\u00a0\u2000-\u200a\u202f\u205f\u3000]/g, ' ');

const canonicalName = (name: string) => plain(name.normalize('NFC')).toLowerCase();

function levenshtein(a: string, b: string): number {
  if (a === b) return 0;
  if (!a.length) return b.length;
  if (!b.length) return a.length;
  let prev = Array.from({length: b.length + 1}, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const curr = [i];
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      curr[j] = Math.min(prev[j]! + 1, curr[j - 1]! + 1, prev[j - 1]! + cost);
    }
    prev = curr;
  }
  return prev[b.length]!;
}

/** Suggests up to 3 genuinely close sibling filenames in `dir` when `missingName` is not found. */
export function suggestSiblingFiles(dir: string, missingName: string, limit = MAX_SUGGESTIONS): string[] {
  let entries: string[];
  try {
    entries = readdirSync(dir).slice(0, MAX_SIBLING_SCAN);
  } catch {
    return [];
  }
  const targetNorm = canonicalName(missingName);
  const targetStem = path.parse(targetNorm).name;
  if (!targetNorm) return [];

  const scored: {name: string; score: number}[] = [];
  for (const entry of entries) {
    if (entry.startsWith('.') && !missingName.startsWith('.')) continue;
    const norm = canonicalName(entry);
    if (norm === targetNorm) continue;
    const stem = path.parse(norm).name;
    const maxFullDist = targetNorm.length <= 5 ? 1 : Math.min(3, Math.floor(targetNorm.length * 0.3));
    const maxStemDist = targetStem.length <= 4 ? 1 : Math.min(2, Math.floor(targetStem.length * 0.35));

    const fullDist = levenshtein(targetNorm, norm);
    const stemDist = targetStem && stem ? levenshtein(targetStem, stem) : Infinity;
    const containsMatch = targetStem.length >= 4 && (norm.includes(targetStem) || (stem.length >= 4 && targetNorm.includes(stem)));

    if (fullDist <= maxFullDist) {
      scored.push({name: entry, score: fullDist});
    } else if (stemDist <= maxStemDist) {
      scored.push({name: entry, score: stemDist + 0.5});
    } else if (containsMatch) {
      scored.push({name: entry, score: 3 + Math.abs(norm.length - targetNorm.length) * 0.05});
    }
  }
  return scored
    .sort((a, b) => a.score - b.score || a.name.localeCompare(b.name))
    .slice(0, limit)
    .map(item => item.name);
}

/** Transparently recovers a missing `read_file` path via Unicode canonicalization (e.g. macOS `U+202F` screenshots)
 * or redundant repo-prefix reroot (`repoName/src/x.ts` when already inside `.../repoName`). */
function recoverMissingPath(
  context: ToolContext,
  requested: string,
  given: string,
  workspaceRoot?: string,
): {resolved: string; kind: 'unicode' | 'reroot'} | null {
  // 1. Unicode canonicalization in parent directory (solves macOS `U+202F` narrow no-break space screenshots, NFD/NFC).
  const dir = path.dirname(requested);
  const base = path.basename(requested);
  try {
    const entries = readdirSync(dir);
    const wanted = canonicalName(base);
    const matches = entries.filter(entry => entry !== base && canonicalName(entry) === wanted);
    if (matches.length === 1) {
      const candidate = path.join(dir, matches[0]!);
      if (statSync(candidate, {throwIfNoEntry: false})?.isFile()) {
        return {resolved: candidate, kind: 'unicode'};
      }
    }
  } catch {
    // Parent dir unreadable; try reroot next.
  }

  // 2. Repo-prefix reroot: e.g. cwd="/work/Aux", model passed "Aux/src/index.ts" -> "/work/Aux/src/index.ts".
  if (!path.isAbsolute(given)) {
    const cleaned = given.replace(/^(?:\.[\\/])+/, '');
    const parts = cleaned.split(/[\\/]/);
    const root = path.resolve(workspaceRoot ?? context.cwd);
    const rootName = path.basename(root);
    if (parts.length >= 2 && rootName && canonicalName(parts[0]!) === canonicalName(rootName)) {
      const stripped = parts.slice(1).join(path.sep);
      const rerooted = path.resolve(root, stripped);
      const rel = path.relative(root, rerooted);
      if (rel && !rel.startsWith('..') && !path.isAbsolute(rel) && statSync(rerooted, {throwIfNoEntry: false})?.isFile()) {
        return {resolved: rerooted, kind: 'reroot'};
      }
    }
  }

  return null;
}

/** Walks from `path.dirname(filePath)` up toward `workspaceRoot` (excluding `workspaceRoot` itself, whose instructions
 * are loaded at session start) to dynamically discover nested `AGENTS.md`/`CLAUDE.md` files. */
export function discoverNestedInstructions(
  filePath: string,
  workspaceRoot: string,
  known?: ReadonlySet<string>,
): DiscoveredInstruction[] {
  let realRoot: string;
  let realFile: string;
  try {
    realRoot = realpathSync(path.resolve(workspaceRoot));
    realFile = realpathSync(path.resolve(filePath));
  } catch {
    return [];
  }
  const relFromRoot = path.relative(realRoot, realFile);
  if (!relFromRoot || relFromRoot.startsWith('..') || path.isAbsolute(relFromRoot)) return [];

  const dirs: string[] = [];
  for (let current = path.dirname(realFile); current !== realRoot && current.startsWith(`${realRoot}${path.sep}`); current = path.dirname(current)) {
    dirs.push(current);
  }
  dirs.reverse(); // Shallowest nested directory first.

  const found: DiscoveredInstruction[] = [];
  const seen = new Set<string>();
  for (const dir of dirs) {
    for (const kind of NESTED_INSTRUCTION_FILES) {
      const candidate = path.join(dir, kind);
      const st = statSync(candidate, {throwIfNoEntry: false});
      if (!st?.isFile() || st.size > MAX_INSTRUCTION_BYTES) continue;
      let realCandidate: string;
      try {
        realCandidate = realpathSync(candidate);
      } catch {
        continue;
      }
      if (realCandidate === realFile) continue; // Reading the instruction file directly doesn't re-announce itself.
      if (seen.has(realCandidate) || known?.has(candidate) || known?.has(realCandidate)) continue;
      seen.add(realCandidate);
      try {
        const content = readFileSync(realCandidate, 'utf8');
        const relativePath = path.relative(realRoot, realCandidate).split(path.sep).join('/');
        found.push({path: realCandidate, relativePath, content, kind});
      } catch {
        // Unreadable file; skip cleanly.
      }
    }
  }
  return found;
}

export function createReadFileTool(context: ToolContext, options: ReadFileOptions = {}, description = ''): Tool<{path: string; offset?: number; limit?: number; byte_offset?: number}> {
  return {
    name: 'read_file', label: 'Read file', description,
    parameters: Type.Object({path: Type.String(), offset: Type.Optional(Type.Number()), limit: Type.Optional(Type.Number()), byte_offset: Type.Optional(Type.Integer({minimum: 0}))}),
    async execute(toolCallId, args, signal): Promise<ToolResult> {
      let file = await permittedPath(context, args.path, 'read', toolCallId, signal);
      const remote = remoteOf(context, file);
      if (remote) return readRemote(remote, file, args, options, options.workspaceRoot ?? context.cwd);
      let stat = statSync(file, {throwIfNoEntry: false});
      let recovery: {kind: 'unicode' | 'reroot'; path: string} | undefined;
      if (!stat) {
        const recovered = recoverMissingPath(context, file, args.path, options.workspaceRoot);
        if (recovered) {
          file = await permittedPath(context, recovered.resolved, 'read', toolCallId, signal);
          stat = statSync(file, {throwIfNoEntry: false});
          if (stat?.isFile()) recovery = {kind: recovered.kind, path: file};
        }
      }
      if (!stat) {
        const suggestions = suggestSiblingFiles(path.dirname(file), path.basename(file));
        const suffix = suggestions.length
          ? `\n\nDid you mean:\n${suggestions.map(name => `- ${path.dirname(args.path) === '.' ? name : path.posix.join(path.dirname(args.path).replace(/\\/g, '/'), name)}`).join('\n')}`
          : '';
        return text(`Error: file not found: ${args.path}${suffix}`);
      }
      if (!stat.isFile()) return text(`Error: not a file: ${args.path}`);

      const discovered = discoverNestedInstructions(file, options.workspaceRoot ?? context.cwd, options.knownInstructions);
      if (discovered.length) options.onInstructionsDiscovered?.(discovered);
      const extraDetails = {
        ...(recovery ? {recoveredFrom: args.path, recovery: recovery.kind} : {}),
        ...(discovered.length ? {discoveredInstructions: discovered} : {}),
      };

      const extension = path.extname(file).toLowerCase();
      if (OFFICE[extension]) return text(`Read the ${OFFICE[extension]} skill before handling this file.`);
      const descriptor = openSync(file, 'r');
      let head: Buffer;
      try {
        const sniff = Buffer.alloc(SNIFF_BYTES);
        head = sniff.subarray(0, readSync(descriptor, sniff, 0, SNIFF_BYTES, 0));
      } finally {
        closeSync(descriptor);
      }
      const sniffed = sniffImage(head), heicFile = (extension === '.heic' || extension === '.heif') && isHeicHeader(head);
      const mimeType = heicFile ? 'image/heic' : sniffed;
      if (mimeType) {
        if (options.prepareImage) {
          const prepared = await options.prepareImage(file, mimeType);
          if (prepared) return {content: [{type: 'text', text: `Read image file [${prepared.mimeType}]`}, {type: 'image', data: prepared.data, mimeType: prepared.mimeType}], details: {...extraDetails, ...touched(file, 'read')}};
          if (!heicFile && stat.size <= MAX_MODEL_IMAGE_BYTES) {
            const data = readFileSync(file);
            const confirmed = sniffImage(data);
            if (confirmed && data.length <= MAX_MODEL_IMAGE_BYTES) {
              return {content: [{type: 'text', text: `Read image file [${confirmed}]`}, {type: 'image', data: data.toString('base64'), mimeType: confirmed}], details: {...extraDetails, ...touched(file, 'read')}};
            }
          }
          if (heicFile && options.toPng) {
            const data = await options.toPng(file);
            if (data.length <= MAX_MODEL_IMAGE_BYTES) {
              return {content: [{type: 'text', text: 'Read image file [image/png]'}, {type: 'image', data: data.toString('base64'), mimeType: 'image/png'}], details: {...extraDetails, ...touched(file, 'read')}};
            }
          }
          return text(`Error: image could not be prepared for the model within its size limit: ${args.path}`);
        }
        const heic = heicFile && options.toPng, data = heic ? await options.toPng!(file) : readFileSync(file), type = heic ? 'image/png' : mimeType;
        return {content: [{type: 'text', text: `Read image file [${type}]`}, {type: 'image', data: data.toString('base64'), mimeType: type}], details: {...extraDetails, ...touched(file, 'read')}};
      }
      if (extension === '.pdf' && options.pdfText && head.subarray(0, 4).toString('latin1') === '%PDF') {
        const pages = await options.pdfText(file), joined = pages.map((page, index) => `--- Page ${index + 1} ---\n${page.replace(/\r\n?/g, '\n')}`).join('\n\n');
        return text(chooseLines(joined.split('\n').map(line => Buffer.from(line)), args.offset, args.limit, options.limits?.(), args.byte_offset), {...extraDetails, ...touched(file, 'read')});
      }
      const encoding = textEncoding(head, head.length === stat.size);
      if (!encoding) return text(describeBinary(head, stat.size, args.path), {...extraDetails, ...touched(file, 'read')});
      const readTracker = options.readTracker ?? context.readTracker;
      if (encoding !== 'UTF-8') {
        readTracker?.recordRead(file);
        return text(pageOf(readFileSync(file), encoding, args, options.limits?.()), {...extraDetails, ...touched(file, 'read')});
      }
      const details: Record<string, unknown> = {...extraDetails};
      if (path.basename(file) === 'SKILL.md') {
        const top = readFileSync(file, 'utf8').split('\n', 6), field = (name: string) => top.map(line => line.match(new RegExp(`^${name}:\\s*(.+?)\\s*$`))?.[1]).find(Boolean)?.replace(/^["']|["']$/g, '');
        const skill = {name: field('name'), icon: field('icon')};
        if (skill.name) details.skillName = skill.name;
        if (skill.icon) details.skillIcon = skill.icon;
        options.onSkillRead?.(file, {...(skill.name ? {name: skill.name} : {}), ...(skill.icon ? {icon: skill.icon} : {})});
      }
      readTracker?.recordRead(file);
      return text(await readText(file, args.path, args.offset, args.limit, options.limits?.(), args.byte_offset, signal), {...details, ...touched(file, 'read')});
    },
  };
}

/** `read_file` on the chat's SSH host: the same text, pages and images, read whole over the host's connection. */
async function readRemote(remote: RemoteFiles, file: string, args: {path: string; offset?: number; limit?: number; byte_offset?: number}, options: ReadFileOptions, root: string): Promise<ToolResult> {
  const stat = await remote.stat(file);
  if (!stat) return text(`Error: file not found: ${args.path}`);
  if (stat.type !== 'file') return text(`Error: not a file: ${args.path}`);
  // The nested AGENTS.md and CLAUDE.md beside it, found there as `discoverNestedInstructions` finds them here.
  const discovered = await remote.instructionsNear?.(file, root, options.knownInstructions, MAX_INSTRUCTION_BYTES).catch(() => []) ?? [];
  if (discovered.length) options.onInstructionsDiscovered?.(discovered);
  const found = discovered.length ? {discoveredInstructions: discovered} : {};
  const extension = path.extname(file).toLowerCase();
  if (OFFICE[extension]) return text(`Read the ${OFFICE[extension]} skill before handling this file.`);
  const bytes = await remote.read(file), image = sniffImage(bytes.subarray(0, 16));
  if (image) return bytes.length <= MAX_MODEL_IMAGE_BYTES
    ? {content: [{type: 'text', text: `Read image file [${image}]`}, {type: 'image', data: bytes.toString('base64'), mimeType: image}], details: {...found}}
    : text(`Error: image could not be prepared for the model within its size limit: ${args.path}`);
  const head = bytes.subarray(0, SNIFF_BYTES);
  const encoding = textEncoding(head, head.length === bytes.length);
  if (!encoding) return text(describeBinary(head, bytes.length, args.path), {...found, remoteHost: remote.label});
  if (encoding !== 'UTF-8') return text(pageOf(bytes, encoding, args, options.limits?.()), {...found, remoteHost: remote.label});
  const body = bytes.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf])) ? bytes.subarray(3) : bytes;
  return text(chooseLines(previewLines(body, true), Math.max(1, Math.ceil(args.offset ?? 1)), args.limit, options.limits?.(), args.byte_offset), {...found, remoteHost: remote.label});
}

/* See THIRD_PARTY.md for applicable source credits. */

const CRLF = '\r\n';
type Span = {start: number; end: number; baseIndent?: string; searchIndent?: string};

const occurrences = (content: string, search: string): Span[] => {
  const found: Span[] = [];
  for (let at = content.indexOf(search); at !== -1; at = content.indexOf(search, at + search.length)) found.push({start: at, end: at + search.length});
  return found;
};

/** Conservative escape-drift transforms (Hermes `escape_drift_autocorrect.py`; MIT): only invoked on miss, and
 * accepted strictly when the repaired `oldText` occurs unambiguously (once) in the file. */
export const ESCAPE_DRIFT_RULES: readonly {name: string; applies: (s: string) => boolean; transform: (s: string) => string}[] = [
  {
    name: 'spurious quote escapes (\\\' / \\")',
    applies: s => /\\['"]/.test(s),
    transform: s => s.replace(/\\(['"])/g, '$1'),
  },
  {
    name: 'doubled backslashes (\\\\)',
    applies: s => s.includes('\\\\'),
    transform: s => s.replace(/\\\\/g, '\\'),
  },
  {
    name: 'doubled backslashes and quote escapes',
    applies: s => s.includes('\\\\') && /\\['"]/.test(s),
    transform: s => s.replace(/\\\\/g, '\\').replace(/\\(['"])/g, '$1'),
  },
];

/** Where `search` matches whole lines of `content` (LF), ignoring trailing whitespace and typographic characters. */
function lineOccurrences(content: string, search: string): Span[] {
  const trailingNewline = search.endsWith('\n'), key = (line: string) => plain(line.trimEnd());
  const wanted = search.split('\n').map(key);
  if (trailingNewline) wanted.pop();
  const lines = [...content.matchAll(/[^\n]*(?:\n|$)/g)].filter(match => match[0] !== '').map(match => {
    const newline = match[0].endsWith('\n'), text = newline ? match[0].slice(0, -1) : match[0];
    return {start: match.index, end: match.index + match[0].length, contentEnd: match.index + text.length, key: key(text), newline};
  });
  const found: Span[] = [];
  lines.forEach((line, index) => {
    const actual = lines.slice(index, index + wanted.length), last = actual.at(-1);
    if (!last || actual.length !== wanted.length || actual.some((item, offset) => item.key !== wanted[offset]) || (trailingNewline && !last.newline)) return;
    const span = {start: line.start, end: trailingNewline ? last.end : last.contentEnd};
    if (!found.some(match => match.end > span.start && match.start < span.end)) found.push(span);
  });
  return found;
}

/** The dominant line ending of a text, or `fallback` when neither is. */
export const lineEnding = (text: string, fallback: string) => {
  const crlf = text.split(CRLF).length - 1, lf = text.split('\n').length - 1 - crlf;
  return crlf === lf ? fallback : crlf > lf ? CRLF : '\n';
};

/** For each line of `after`, the index of the `before` line it keeps (longest common subsequence) or, between kept lines,
 * the one it takes the place of; undefined for a line with no counterpart. */
function alignLines(before: readonly string[], after: readonly string[]): (number | undefined)[] {
  const width = after.length + 1, table = new Uint32Array((before.length + 1) * width);
  for (let i = before.length - 1; i >= 0; i--) for (let j = after.length - 1; j >= 0; j--)
    table[i * width + j] = before[i] === after[j] ? table[(i + 1) * width + j + 1]! + 1 : Math.max(table[(i + 1) * width + j]!, table[i * width + j + 1]!);
  const result: (number | undefined)[] = [], gap = {before: [] as number[], after: [] as number[]};
  const flush = () => {
    gap.after.forEach((j, k) => (result[j] = gap.before[k]));
    gap.before = [];
    gap.after = [];
  };
  let i = 0, j = 0;
  while (i < before.length && j < after.length) {
    if (before[i] === after[j]) {
      flush();
      result[j++] = i++;
    } else if (table[(i + 1) * width + j]! >= table[i * width + j + 1]!) gap.before.push(i++);
    else gap.after.push(j++);
  }
  while (i < before.length) gap.before.push(i++);
  while (j < after.length) gap.after.push(j++);
  flush();
  return result;
}

/** The ending of each of `after`'s lines (its last included) taken from the `before` line it keeps or replaces, else `fallback`. */
export function endingsFor(before: readonly string[], endings: readonly string[], after: readonly string[], fallback: string): string[] {
  const key = (line: string) => plain(line.trimEnd()), source = alignLines(before.map(key), after.map(key));
  return after.map((_, index) => endings[source[index]!] ?? fallback);
}

/** The replacement's lines joined with line endings taken from the region it replaces: unchanged lines keep their bytes
 * even in a file with mixed endings, and only lines beyond the region's take `fallback`. */
const withRegionEndings = (region: string, replacement: string, fallback: string) => {
  const endings = [...region.matchAll(/\r?\n/g)].map(match => match[0]), after = replacement.split('\n');
  const given = endingsFor(region.split(/\r?\n/), endings, after, fallback);
  return after.map((line, index) => index === after.length - 1 ? line : line + given[index]).join('');
};

/** Number of sorted positions strictly before `offset`. */
const countBefore = (positions: readonly number[], offset: number) => {
  let low = 0, high = positions.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (positions[middle]! < offset) low = middle + 1;
    else high = middle;
  }
  return low;
};

const HINT_LINES = 12, HINT_LINE_LENGTH = 200;
/** A hint for an `oldText` that was not found, so the next try can succeed without reading the file again. */
export function missHint(source: string, oldText: string, newText: string): string | undefined {
  const view = source.replaceAll(CRLF, '\n'), replacement = newText.replaceAll(CRLF, '\n');
  if (replacement.trim().length >= 20 && plain(view).includes(plain(replacement))) return 'newText is already in the file, so this edit may already be applied.';
  const key = (line: string) => plain(line).replace(/\s+/g, ' ').trim(), distinct = (line: string) => /[\p{L}\p{N}]/u.test(line);
  const lines = view.split('\n'), search = oldText.replaceAll(CRLF, '\n').split('\n'), positions = new Map<string, number[]>();
  lines.forEach((line, index) => {
    const value = key(line);
    if (distinct(value)) positions.set(value, [...positions.get(value) ?? [], index]);
  });
  const votes = new Map<number, number>();
  const wanted = search.filter((line, offset) => {
    const value = key(line);
    if (!distinct(value)) return false;
    for (const index of positions.get(value) ?? []) votes.set(index - offset, (votes.get(index - offset) ?? 0) + 1);
    return true;
  }).length;
  const [start, count] = [...votes].reduce((best, vote) => vote[1] > best[1] ? vote : best, [0, 0]);
  if (count === 0 || count * 2 < wanted) return undefined;
  const matched = search.flatMap((line, offset) => {
    const value = key(line), index = start + offset;
    return value !== '' && index >= 0 && index < lines.length && key(lines[index]!) === value ? [index] : [];
  });
  const from = matched[0]!, to = Math.min(matched.at(-1)! + 1, from + HINT_LINES);
  return ['The closest lines in the file:', ...lines.slice(from, to).map((line, index) => `${from + index + 1}: ${line.length > HINT_LINE_LENGTH ? `${line.slice(0, HINT_LINE_LENGTH)}…` : line}`)].join('\n');
}

/** A file's text for rewriting: refused when it is not UTF-8, since decoding would replace every byte that is not; its
 * byte-order mark apart. */
export function editableText(file: string, shown: string): {mark: string; text: string} {
  return editableBytes(readFileSync(file), shown);
}

export function editableBytes(bytes: Buffer, shown: string): {mark: string; text: string} {
  if (!isUtf8(bytes)) throw Error(`Unable to edit ${shown}: the file is not valid UTF-8. It was left unchanged, because rewriting it as text would replace every byte that is not UTF-8; change it with a tool that keeps its bytes, or convert it to UTF-8 first.`);
  const raw = bytes.toString('utf8'), mark = raw.startsWith('﻿') ? '﻿' : '';
  return {mark, text: raw.slice(mark.length)};
}

function lineRanges(content: string): {start: number; end: number; contentEnd: number; newline: boolean}[] {
  const ranges: {start: number; end: number; contentEnd: number; newline: boolean}[] = [];
  for (const match of content.matchAll(/[^\n]*(?:\n|$)/g)) {
    if (match[0] === '') continue;
    const newline = match[0].endsWith('\n');
    const textLength = newline ? match[0].length - 1 : match[0].length;
    ranges.push({start: match.index, end: match.index + match[0].length, contentEnd: match.index + textLength, newline});
  }
  return ranges;
}

/** Indentation-flexible block match: finds spans where every line matches after stripping a constant base indentation
 * shift across the block, returning each span plus the matched block's base indentation prefix so replacements re-indent cleanly. */
function indentFlexOccurrences(source: string, search: string): {start: number; end: number; baseIndent: string; searchIndent: string}[] {
  const trailingNewline = search.endsWith('\n'), rawWanted = (trailingNewline ? search.slice(0, -1) : search).split('\n');
  if (rawWanted.every(line => line.trim() === '')) return [];
  const leadingWs = (line: string) => /^[\t ]*/.exec(line)![0];
  const nonEmptyWanted = rawWanted.filter(line => line.trim() !== '');
  const minWantedIndent = nonEmptyWanted.reduce((best, line) => {
    const ws = leadingWs(line);
    return ws.length < best.length ? ws : best;
  }, leadingWs(nonEmptyWanted[0]!));
  const wantedRel = rawWanted.map(line => line.trim() === '' ? '' : plain(line.slice(minWantedIndent.length).trimEnd()));
  const lines = lineRanges(source);
  const found: {start: number; end: number; baseIndent: string; searchIndent: string}[] = [];
  for (let i = 0; i <= lines.length - rawWanted.length; i++) {
    const slice = lines.slice(i, i + rawWanted.length);
    const last = slice.at(-1)!;
    if (trailingNewline && !last.newline) continue;
    const rawActual = slice.map(item => source.slice(item.start, item.contentEnd));
    const nonEmptyActual = rawActual.filter(line => line.trim() !== '');
    if (!nonEmptyActual.length) continue;
    const minActualIndent = nonEmptyActual.reduce((best, line) => {
      const ws = leadingWs(line);
      return ws.length < best.length ? ws : best;
    }, leadingWs(nonEmptyActual[0]!));
    let matches = true;
    for (let j = 0; j < rawWanted.length; j++) {
      const actualLine = rawActual[j]!;
      if (rawWanted[j]!.trim() === '') {
        if (actualLine.trim() !== '') { matches = false; break; }
        continue;
      }
      if (!actualLine.startsWith(minActualIndent)) { matches = false; break; }
      if (plain(actualLine.slice(minActualIndent.length).trimEnd()) !== wantedRel[j]) { matches = false; break; }
    }
    if (!matches) continue;
    const span = {start: slice[0]!.start, end: trailingNewline ? last.end : last.contentEnd, baseIndent: minActualIndent, searchIndent: minWantedIndent};
    if (!found.some(match => match.end > span.start && match.start < span.end)) found.push(span);
  }
  return found;
}

function reindentReplacement(replacement: string, searchIndent: string, targetIndent: string): string {
  if (searchIndent === targetIndent) return replacement;
  return replacement.split('\n').map(line => {
    if (line.trim() === '') return line;
    if (searchIndent && line.startsWith(searchIndent)) return targetIndent + line.slice(searchIndent.length);
    return targetIndent + line.replace(/^[\t ]*/, m => m.slice(Math.min(m.length, searchIndent.length)));
  }).join('\n');
}

/** Applies edits to a file's text with optional conservative escape-drift auto-correction, indentation-flexible matching, and `replaceAll`. */
export function applyEditsWithMeta(
  source: string,
  edits: readonly {oldText: string; newText: string; replaceAll?: boolean}[],
  appendText?: string,
  hint = false,
  options: {replaceAll?: boolean} = {},
): {output: string; escapeDriftNotes: string[]; replacementCount: number} {
  if (appendText !== undefined && edits.length) throw Error('appendText cannot be combined with edits: use one or the other.');
  if (appendText !== undefined && appendText === '') throw Error('appendText is empty: there is nothing to append.');
  if (appendText === undefined && !edits.length) throw Error('edits is empty: give at least one {oldText, newText}, or appendText.');
  const fileEnding = lineEnding(source, '\n');
  if (appendText !== undefined) return {output: source + appendText.replaceAll(CRLF, '\n').replaceAll('\n', fileEnding), escapeDriftNotes: [], replacementCount: 1};
  edits.forEach((edit, index) => {
    if (edit.oldText === '') throw Error(`edits[${index}].oldText is empty: give the exact text to replace.`);
  });
  const view = source.replaceAll(CRLF, '\n'), removed = [...source.matchAll(/\r\n/g)].map((match, index) => match.index - index);
  let plainView: string | undefined;
  const mapSpans = <T extends {start: number; end: number}>(spans: T[]) =>
    spans.map(span => ({...span, start: span.start + countBefore(removed, span.start), end: span.end + countBefore(removed, span.end)}));
  const inView = (oldText: string): {start: number; end: number; baseIndent?: string; searchIndent?: string}[] => {
    const search = oldText.replaceAll(CRLF, '\n'), exact = occurrences(view, search);
    if (exact.length) return mapSpans(exact);
    const folded = occurrences(plainView ??= plain(view), plain(search));
    if (folded.length) return mapSpans(folded);
    const lineHits = lineOccurrences(view, search);
    if (lineHits.length) return mapSpans(lineHits);
    return mapSpans(indentFlexOccurrences(view, search));
  };
  const escapeDriftNotes: string[] = [];
  const located: {start: number; end: number; index: number; text: string}[] = [];
  edits.forEach((edit, index) => {
    const replaceAll = edit.replaceAll ?? options.replaceAll ?? false;
    const endingsOnly = edit.oldText.replaceAll('\r', '') === edit.newText.replaceAll('\r', '');
    let found = endingsOnly ? occurrences(source, edit.oldText) : inView(edit.oldText);
    let effectiveNewText = edit.newText;

    // Conservative escape-drift auto-correction on miss (only when unambiguous: exactly 1 match, or replaceAll).
    if (!found.length && !endingsOnly) {
      for (const rule of ESCAPE_DRIFT_RULES) {
        if (!rule.applies(edit.oldText)) continue;
        const repairedOld = rule.transform(edit.oldText);
        if (repairedOld === edit.oldText) continue;
        const repairedHits = inView(repairedOld);
        if (repairedHits.length === 1 || (replaceAll && repairedHits.length > 0)) {
          found = repairedHits;
          effectiveNewText = rule.applies(edit.newText) ? rule.transform(edit.newText) : edit.newText;
          escapeDriftNotes.push(`edits[${index}] auto-corrected ${rule.name}`);
          break;
        }
      }
    }

    if (!found.length) {
      const near = hint ? missHint(source, edit.oldText, edit.newText) : undefined;
      throw Error(`edits[${index}].oldText was not found in the file. It must match the file's text exactly, including leading whitespace and blank lines.${near ? `\n\n${near}` : ''}`);
    }
    if (found.length > 1 && !replaceAll) throw Error(`edits[${index}].oldText is not unique: it occurs ${found.length} times. Add surrounding lines until it occurs once, or set replaceAll: true.`);
    for (const hit of found) {
      const region = source.slice(hit.start, hit.end);
      const rawNew = hit.baseIndent !== undefined && hit.searchIndent !== undefined
        ? reindentReplacement(effectiveNewText.replaceAll(CRLF, '\n'), hit.searchIndent, hit.baseIndent)
        : effectiveNewText.replaceAll(CRLF, '\n');
      located.push({
        start: hit.start,
        end: hit.end,
        index,
        text: endingsOnly ? effectiveNewText : withRegionEndings(region, rawNew, lineEnding(region, fileEnding)),
      });
    }
  });
  located.sort((a, b) => a.start - b.start);
  for (let index = 1; index < located.length; index++) {
    if (located[index]!.start < located[index - 1]!.end) throw Error(`edits[${located[index - 1]!.index}] and edits[${located[index]!.index}] overlap: merge them into one edit.`);
  }
  let output = source;
  for (const edit of located.toReversed()) output = output.slice(0, edit.start) + edit.text + output.slice(edit.end);
  if (output === source) throw Error('The edit made no change: newText is the same as the text it replaces. Line endings follow the file; to change them, write \\r in oldText or newText.');
  return {output, escapeDriftNotes, replacementCount: located.length};
}

/** Applies edits to a file's text, line endings as they are. */
export function applyEdits(source: string, edits: readonly {oldText: string; newText: string; replaceAll?: boolean}[], appendText?: string, hint = false, options: {replaceAll?: boolean} = {}): string {
  return applyEditsWithMeta(source, edits, appendText, hint, options).output;
}

export function describeChange(before: string, after: string, shown: string) {
  const diff = createTwoFilesPatch(shown, shown, before, after, undefined, undefined, {context: 3, stripTrailingCr: true});
  const a = before.split(/\r?\n/), b = after.split(/\r?\n/);
  let firstChangedLine = 1;
  while (firstChangedLine <= a.length && a[firstChangedLine - 1] === b[firstChangedLine - 1]) firstChangedLine++;
  const body = diff.split('\n').slice(4), linesAdded = body.filter(line => line.startsWith('+')).length, linesDeleted = body.filter(line => line.startsWith('-')).length;
  return {diff, firstChangedLine, linesAdded, linesDeleted};
}

/** Whether the chat may read a file, asked without a card: the closest lines of a missed edit show what it holds. */
export const mayRead = async (context: ToolContext, file: string) => {
  try {
    await context.permit?.('read', file);
    return true;
  } catch {
    return false;
  }
};

/** Runs post-write auto-formatter (preserving BOM) and collects fresh LSP diagnostics (fail-open). */
export async function postWriteFormatAndLsp(
  file: string,
  writtenText: string,
  mark: string,
  context: ToolContext,
  options: FileMutationOptions,
  signal?: AbortSignal,
): Promise<{content: string; formattedBy?: string; diagnostics: LspFileDiagnostic[]}> {
  const workspaceRoot = options.workspaceRoot ?? context.cwd, remote = remoteOf(context, file);
  let content = writtenText;
  let formattedBy: string | undefined;

  // On an SSH host the project's own formatter and language servers run there (ssh/remote-tooling.ts).
  if (options.format !== false && remote) {
    const formatted = await remote.format?.(file, writtenText, {mark, root: workspaceRoot, signal});
    if (formatted?.formatted) {
      content = formatted.content;
      formattedBy = formatted.formatter;
    }
  } else if (options.format !== false) {
    const formatted = await formatFileAfterEdit(file, writtenText, {
      mark,
      workspaceRoot,
      ...(context.write ? {write: context.write} : {}),
      ...(signal ? {signal} : {}),
      ...(options.formatterRegistry ? {registry: options.formatterRegistry} : {}),
    });
    if (formatted.formatted) {
      content = formatted.content;
      formattedBy = formatted.formatter;
    }
  }

  let diagnostics: LspFileDiagnostic[] = [];
  if (options.lsp !== false) {
    const manager = remote ? remote.lsp : options.lsp ?? getLspManager();
    diagnostics = await manager?.notifyFileChanged(file, content, {
      root: workspaceRoot,
      ...(options.lspWaitMs !== undefined ? {waitMs: options.lspWaitMs} : {}),
      ...(signal ? {signal} : {}),
    }).catch(() => []) ?? [];
  }

  return {content, ...(formattedBy ? {formattedBy} : {}), diagnostics};
}

export function createEditFileTool(
  context: ToolContext,
  descriptionOrOptions: string | FileMutationOptions = '',
  maybeOptions: FileMutationOptions = {},
): Tool<{path: string; edits?: {oldText: string; newText: string; replaceAll?: boolean}[]; appendText?: string; replaceAll?: boolean}> {
  const description = typeof descriptionOrOptions === 'string' ? descriptionOrOptions : '';
  const options: FileMutationOptions = typeof descriptionOrOptions === 'string' ? maybeOptions : descriptionOrOptions;
  const mutex = options.mutex ?? sharedFileMutex;
  return {
    name: 'edit_file', label: 'Edit file', description,
    parameters: Type.Object({
      path: Type.String(),
      edits: Type.Optional(Type.Array(Type.Object({oldText: Type.String(), newText: Type.String(), replaceAll: Type.Optional(Type.Boolean())}))),
      appendText: Type.Optional(Type.String()),
      replaceAll: Type.Optional(Type.Boolean()),
    }),
    async execute(toolCallId, args, signal): Promise<ToolResult> {
      const file = await permittedPath(context, args.path, 'write', toolCallId, signal), remote = remoteOf(context, file);
      const readTracker = options.readTracker ?? context.readTracker;
      return mutex.withLocks([file], async () => {
        if ((remote ? (await remote.stat(file))?.type !== 'file' : !statSync(file, {throwIfNoEntry: false})?.isFile())) throw Error(`File not found: ${args.path}. edit_file changes a file that exists; write_file creates one.`);
        if (!remote) readTracker?.assertFresh(file, args.path);
        const {mark, text: original} = remote ? editableBytes(await remote.read(file), args.path) : editableText(file, args.path);
        const {output, escapeDriftNotes, replacementCount} = applyEditsWithMeta(original, args.edits ?? [], args.appendText, await mayRead(context, file), args.replaceAll !== undefined ? {replaceAll: args.replaceAll} : {});
        if (remote) await remote.write(file, mark + output);
        else await (context.awaited ?? (async work => work()))(() => writeFileAtomicSync(file, mark + output));
        // On an SSH host the project's formatter and language servers are the host's: no local pass.
        const post = await postWriteFormatAndLsp(file, output, mark, context, options, signal);
        if (!remote) readTracker?.recordWrite(file);
        const change = describeChange(original, post.content, args.path), relative = chatRelative(context, file);
        const filesChanged: FileChange[] | undefined = relative ? [{type: 'updated', path: relative, linesAdded: change.linesAdded, linesDeleted: change.linesDeleted}] : undefined;
        const baseMsg = args.appendText !== undefined ? `Successfully appended to ${args.path}.` : `Successfully replaced ${replacementCount} block(s) in ${args.path}.`;
        const diagBlock = formatDiagnosticsForTool(args.path, post.diagnostics);
        const driftNote = escapeDriftNotes.length ? `[Note: Escape drift auto-corrected (${escapeDriftNotes.join('; ')}); use literal characters on future edits.]` : '';
        const message = [baseMsg, driftNote, diagBlock].filter(Boolean).join('\n\n');
        return text(message, {
          diff: change.diff,
          firstChangedLine: change.firstChangedLine,
          ...(filesChanged ? {filesChanged} : {}),
          ...('formattedBy' in post && post.formattedBy ? {formattedBy: post.formattedBy} : {}),
          ...(escapeDriftNotes.length ? {escapeDriftCorrected: true} : {}),
          ...(post.diagnostics.length ? {diagnostics: post.diagnostics} : {}),
          ...remote ? {remoteHost: remote.label} : touched(file, 'written'),
        });
      });
    },
  };
}

export const writeFileArguments = (args: unknown) => {
  const given = (args && typeof args === 'object' ? args : {}) as {file_path?: unknown; path?: unknown; [key: string]: unknown};
  if (given.file_path !== undefined || typeof given.path !== 'string') return given as {file_path: string; content: string};
  const {path: filePath, ...rest} = given;
  return {...rest, file_path: filePath} as {file_path: string; content: string};
};
/** `overwrite` is the coding harness's variant; the default refuses a file that exists. */
export function createWriteFileTool(
  context: ToolContext,
  {overwrite = false, ...mutationOptions}: {overwrite?: boolean} & FileMutationOptions = {},
  description = '',
): Tool<{file_path: string; content: string}> {
  const mutex = mutationOptions.mutex ?? sharedFileMutex;
  return {
    name: 'write_file', label: 'Write file', description,
    parameters: Type.Object({file_path: Type.String(), content: Type.String()}),
    prepareArguments: writeFileArguments,
    async execute(toolCallId, args, signal): Promise<ToolResult> {
      const file = await permittedPath(context, args.file_path, 'write', toolCallId, signal), remote = remoteOf(context, file);
      return mutex.withLocks([file], async () => {
        const found = remote ? await remote.stat(file) : statSync(file, {throwIfNoEntry: false});
        if (found && ('isDirectory' in found ? found.isDirectory() : found.type === 'directory')) throw Error(`Error: path points to a directory '${args.file_path}'`);
        const existing = !!found;
        if (existing && !overwrite) throw Error(`Error: file already exists at '${args.file_path}'. cannot overwrite`);
        const mark = args.content.startsWith('﻿') ? '﻿' : '';
        const cleanBody = args.content.slice(mark.length);
        if (remote) await remote.write(file, args.content);
        else await (context.awaited ?? (async work => work()))(() => writeFileAtomicSync(file, args.content));
        const post = await postWriteFormatAndLsp(file, cleanBody, mark, context, mutationOptions, signal);
        if (!remote) (mutationOptions.readTracker ?? context.readTracker)?.recordWrite(file);
        const relative = chatRelative(context, file);
        const diagBlock = formatDiagnosticsForTool(args.file_path, post.diagnostics);
        const message = [`Successfully wrote '${args.file_path}'`, diagBlock].filter(Boolean).join('\n\n');
        // As today's (deliberate-differences D6): only a new file is listed as changed; an overwritten one is not.
        return text(message, {
          ...relative && !existing ? {filesChanged: [{type: 'created', path: relative}] satisfies FileChange[]} : {},
          ...('formattedBy' in post && post.formattedBy ? {formattedBy: post.formattedBy} : {}),
          ...(post.diagnostics.length ? {diagnostics: post.diagnostics} : {}),
          ...remote ? {remoteHost: remote.label} : touched(file, 'written'),
        });
      });
    },
  };
}
