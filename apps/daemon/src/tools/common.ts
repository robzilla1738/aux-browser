import {fitReads} from '../../../../vendor/aux-daemon/computer/delivery.mjs';
import {realpathSync} from 'node:fs';
import path from 'node:path';
import type {TSchema} from 'typebox';
import {writeNewSessionTmpFile} from './session-tmp.ts';

export type ToolContent = {type: 'text'; text: string} | {type: 'image'; data: string; mimeType: string};
export interface ToolResult {
  content: ToolContent[];
  /** For the UI and later code; stored with the result and never sent to the model. */
  details?: Record<string, unknown>;
  isError?: boolean;
  terminate?: boolean;
  /** Ends the run after this call's batch, whatever else the batch held (engine/session.ts): `park` unless a message is
   * waiting for the chat, `stop` even then (what waits stays queued for its next run). */
  endTurn?: 'park' | 'stop';
}
export interface Tool<Args = Record<string, unknown>> {
  name: string;
  label: string;
  description: string;
  parameters: TSchema;
  /** `sequential` runs every call of the batch it is in one after another (the agent loop's rule). */
  executionMode?: 'sequential' | 'parallel';
  /** Adjusts the model's arguments before they are checked against `parameters` (the agent loop's hook). */
  prepareArguments?(args: unknown): Args;
  execute(toolCallId: string, args: Args, signal?: AbortSignal, onUpdate?: (partial: ToolResult) => void): Promise<ToolResult>;
}

/** A file a tool made or changed inside the chat's folder. */
export interface FileChange {
  type: 'created' | 'updated';
  /** Relative to the chat's folder, `/`-separated. */
  path: string;
  linesAdded?: number;
  linesDeleted?: number;
}

/** The files of a chat whose working folder is on an SSH host (ssh/remote-workspace.ts): the file tools read and write
 * there, with the exact bytes and an atomic write, everywhere but the chat's own folders and memory, which stay here. */
/** What a host write checks first: that the real path is inside `within`, and that the file there is still `expect` (its
 * sha256; null: no file there). Either refusal is `HostWriteRefused` (ssh/remote-workspace.ts). */
export interface RemoteWriteOptions {within?: string; expect?: string | null}

export interface RemoteFiles {
  /** The host as the person named it, for messages. */
  label: string;
  stat(file: string): Promise<{type: 'file' | 'directory' | 'other'; size: number} | undefined>;
  read(file: string): Promise<Buffer>;
  /** Writes the whole file or nothing (a cut-off transfer leaves it as it was); `options` refuse it first. */
  write(file: string, bytes: Buffer | string, options?: RemoteWriteOptions): Promise<void>;
  remove(file: string): Promise<void>;
  /** Formats a file just written there with the project's formatter, as `formatFileAfterEdit` does here. */
  format?(file: string, text: string, options: {mark?: string; root: string; signal?: AbortSignal | undefined}): Promise<{formatted: boolean; formatter?: string; content: string}>;
  /** The host's language servers. */
  readonly lsp?: import('../lsp/manager.ts').LspManager;
  /** The nested AGENTS.md and CLAUDE.md beside a file read there, as `discoverNestedInstructions` finds them here. */
  instructionsNear?(file: string, root: string, known: ReadonlySet<string> | undefined, maxBytes: number): Promise<{path: string; relativePath: string; content: string; kind: 'AGENTS.md' | 'CLAUDE.md'}[]>;
}

export interface FileReadTrackerLike {
  recordRead(filePath: string): void;
  recordWrite(filePath: string): void;
  forget(filePath: string): void;
  assertFresh(filePath: string, shown: string): void;
}

/** Where a chat's tools work. */
export interface ToolContext {
  /** The chat's working folder (`sessions.cwd`). */
  cwd: string;
  /** Set when that folder is on an SSH host: every path outside the chat's own folders and memory is the host's. */
  remote?: RemoteFiles;
  /** The chat's task folder: `artifacts`, `attachments`, `tmp`. */
  taskDir: string;
  /** The account's memory folder. */
  memoryDir: string;
  /** The gate: throws when the resolved path may not be read or written. Asked before a tool touches the path. */
  permit?: (access: 'read' | 'write', absolutePath: string) => void | Promise<void>;
  /** A native file tool resolves a one-use approval to its canonical target. */
  permittedFile?: (mode: 'read' | 'write', path: string, toolCallId: string, signal?: AbortSignal) => Promise<string>;
  /** Admits a file write (the write boundary's `sync`); run as it is when not given (tests). */
  write?: <R>(work: () => R) => R;
  awaited?: <R>(work: () => R | Promise<R>) => Promise<R>;
  /** Admits a written stream (the write boundary's `outputStream`). */
  stream?: <S extends {end(): unknown; once(event: 'close' | 'error', listener: (error?: unknown) => void): unknown}>(open: () => S) => S;
  /** Shared per-chat file read/write tracker so multi-tool edits (`read_file`, `edit_file`, `apply_patch`, `lsp_rename`, `lsp_code_actions`) keep mtime state synchronized. */
  readTracker?: FileReadTrackerLike | undefined;
}

export const text = (value: string, details: Record<string, unknown> = {}): ToolResult => ({content: [{type: 'text', text: value}], details});

export const MAX_LINES = 2000, MAX_BYTES = 36_864;

/** A size as tools write it: `0B`, `1023B`, `1.0KB`, `1.5KB`, `1.0MB`. */
export function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes}B`;
  return bytes < 1024 * 1024 ? `${(bytes / 1024).toFixed(1)}KB` : `${(bytes / (1024 * 1024)).toFixed(1)}MB`;
}

const inside = (root: string, target: string) => {
  const relative = path.relative(root, target);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
};
/** The real location of a path whose last parts may not exist yet. */
function realish(target: string): string {
  for (let existing = target, rest: string[] = []; ; rest.unshift(path.basename(existing)), existing = path.dirname(existing)) {
    try {
      return path.join(realpathSync(existing), ...rest);
    } catch {
      if (path.dirname(existing) === existing) return target;
    }
  }
}

/** The one rule for a path a tool is given: `artifacts`, `attachments` and `tmp` are the chat's own folders, `memory`
 * is the account's memory, anything else relative is against the working folder, and an absolute path is taken as
 * given. A path into the chat's folders or memory may not leave them, by `..` or through a link. */
export function resolveToolPath(context: ToolContext, given: string): string {
  if (path.isAbsolute(given)) return path.normalize(given);
  given = given.replace(/^(?:\.[\\/])+/, '');
  const [first] = given.split(/[\\/]/);
  const confined = (root: string, relative: string) => {
    const resolved = path.resolve(root, relative);
    if (!inside(root, resolved) || !inside(realish(root), realish(resolved))) throw Error(`Path escapes its folder: ${given}`);
    return resolved;
  };
  if (first === 'artifacts' || first === 'attachments' || first === 'tmp') return confined(context.taskDir, given);
  if (first === 'memory') return confined(context.memoryDir, given.slice('memory'.length).replace(/^[\\/]+/, ''));
  return path.resolve(context.cwd, given);
}

/** The host's files when `file` is on the chat's SSH host: anything but the chat's own folders and memory. */
export const remoteOf = (context: Pick<ToolContext, 'remote' | 'taskDir' | 'memoryDir'>, file: string): RemoteFiles | undefined =>
  context.remote && !inside(context.taskDir, file) && !inside(context.memoryDir, file) ? context.remote : undefined;

/** The path as `filesChanged` names it, when the file is inside the chat's folder. */
export function chatRelative(context: ToolContext, absolute: string): string | undefined {
  return inside(context.taskDir, absolute) && absolute !== context.taskDir ? path.relative(context.taskDir, absolute).split(path.sep).join('/') : undefined;
}

export interface Truncation {
  content: string;
  truncated: boolean;
  truncatedBy: 'lines' | 'bytes' | null;
  totalLines: number;
  outputLines: number;
  outputBytes: number;
  /** The first line alone is over the byte limit: nothing is kept, and the caller says so. */
  firstLineExceedsLimit: boolean;
}

/** Keeps the head of a text: at most 2,000 lines and 36,864 bytes, whole lines only. */
export function truncateHead(value: string, {maxLines = MAX_LINES, maxBytes = MAX_BYTES}: {maxLines?: number; maxBytes?: number} = {}): Truncation {
  const lines = value.split('\n'), totalBytes = Buffer.byteLength(value);
  if (lines.length <= maxLines && totalBytes <= maxBytes) return {content: value, truncated: false, truncatedBy: null, totalLines: lines.length, outputLines: lines.length, outputBytes: totalBytes, firstLineExceedsLimit: false};
  if (Buffer.byteLength(lines[0]!) > maxBytes) return {content: '', truncated: true, truncatedBy: 'bytes', totalLines: lines.length, outputLines: 0, outputBytes: 0, firstLineExceedsLimit: true};
  const kept: string[] = [];
  let bytes = 0, by: 'lines' | 'bytes' = 'lines';
  for (const line of lines) {
    if (kept.length >= maxLines) break;
    const size = Buffer.byteLength(line) + (kept.length ? 1 : 0);
    if (bytes + size > maxBytes) {
      by = 'bytes';
      break;
    }
    kept.push(line);
    bytes += size;
  }
  return {content: kept.join('\n'), truncated: true, truncatedBy: by, totalLines: lines.length, outputLines: kept.length, outputBytes: bytes, firstLineExceedsLimit: false};
}

export const RESULT_BUDGET_BYTES = 40_960, PREVIEW_BYTES = 4096, SMALL_RESULT_BYTES = 1024, LAST_LINE_BYTES = 512, MAX_RESULT_BUDGET_BYTES = 1_048_576;
/** One assistant message's tool-result budget for a model's context window (tokens): about a quarter of the window (a byte
 * per token is about a quarter of a token's text), at least 40 KB and at most 1 MB. */
export const resultBudgetFor = (contextWindow?: number): number =>
  contextWindow && contextWindow > 0 ? Math.min(MAX_RESULT_BUDGET_BYTES, Math.max(RESULT_BUDGET_BYTES, Math.floor(contextWindow))) : RESULT_BUDGET_BYTES;

const textOf = (content: readonly ToolContent[]) => content.filter(part => part.type === 'text').map(part => part.text).join('\n');

export function createResultBudget(context: Pick<ToolContext, 'taskDir' | 'write'>, budget = RESULT_BUDGET_BYTES, {absolute = false}: {absolute?: boolean} = {}) {
  let used = 0;
  return {
    get used() { return used; },
    fit(toolName: string, toolCallId: string, result: ToolResult): ToolResult {
      const {contextContent, ...details} = result.details ?? {};
      const sent = Buffer.byteLength(Array.isArray(contextContent) ? textOf(contextContent as ToolContent[]) : textOf(result.content));
      if (used + sent <= budget || sent <= SMALL_RESULT_BYTES) {
        used += sent;
        fitReads(details.reads, false);
        return result;
      }
      const full = textOf(result.content), size = Buffer.byteLength(full);
      const file = (context.write ?? (work => work()))(() => writeNewSessionTmpFile(context.taskDir, `${toolName}-result-${toolCallId.replace(/[^A-Za-z0-9_-]/g, '_')}.txt`, full));
      const room = Math.max(SMALL_RESULT_BYTES, Math.min(Math.max(PREVIEW_BYTES, Math.floor(budget / 10)), budget - used));
      let preview = Buffer.from(full).subarray(0, room).toString('utf8').replace(/�$/, '');
      const lineEnd = preview.lastIndexOf('\n');
      // Cut at a line break when that keeps more than half.
      if (lineEnd > preview.length / 2) preview = preview.slice(0, lineEnd);
      const lastLine = full.trimEnd().split('\n').at(-1) ?? '';
      const parts = [absolute ? `[Output too large for one answer: ${formatSize(size)}. The full text is in ${file}; read it in parts.]`
        : `[Output too large for this turn: ${formatSize(size)}. The full text is in tmp/${path.basename(file)}; read it with read_file and offset/limit.]`, preview];
      if (Buffer.byteLength(preview) < size) parts.push('[… more follows in the file]');
      const outputRanges = [{start: 0, end: preview.length}];
      if (lastLine && Buffer.byteLength(lastLine) <= LAST_LINE_BYTES && !preview.includes(lastLine)) {
        parts.push(lastLine);
        const end = full.trimEnd().length;
        outputRanges.push({start: end - lastLine.length, end});
      }
      const shortened = parts.join('\n');
      used += Buffer.byteLength(shortened);
      fitReads(details.reads, true);
      return {...result, content: [{type: 'text', text: shortened}, ...result.content.filter(part => part.type === 'image')], details: {...details, fullOutputPath: file, fullOutputBytes: size, ...Array.isArray(details.reads) ? {outputRanges} : {}}};
    },
  };
}
