/* See THIRD_PARTY.md for applicable source credits. */
import {readFileSync, statSync, unlinkSync} from 'node:fs';
import path from 'node:path';
import type {ConstrainedSamplingConfig} from '@earendil-works/pi-ai';
import {Type} from 'typebox';
import {formatDiagnosticsForTool, getLspManager, type LspFileDiagnostic} from '../lsp/manager.ts';
import {PATCH_GRAMMAR, PATCH_TOOL_NAME, patchToolText} from '../prompts/patch.ts';
import {chatRelative, remoteOf, resolveToolPath, text, type FileChange, type Tool, type ToolContext, type ToolResult} from './common.ts';
import {
  describeChange,
  editableBytes,
  editableText,
  endingsFor,
  ESCAPE_DRIFT_RULES,
  lineEnding,
  permittedPath,
  plain,
  postWriteFormatAndLsp,
  sharedFileMutex,
  touched,
  writeFileAtomicSync,
  type FileMutationOptions,
} from './files.ts';

export type Hunk = {type: 'add'; path: string; contents: string} | {type: 'delete'; path: string}
  | {type: 'update'; path: string; movePath?: string; chunks: Chunk[]};
interface Chunk {oldLines: string[]; newLines: string[]; changeContext?: string; endOfFile?: boolean}

const ADD = '*** Add File: ', DELETE = '*** Delete File: ', UPDATE = '*** Update File: ', MOVE = '*** Move to: ', EOF = '*** End of File';
const isBoundary = (line: string) => line === '*** End Patch' || line.startsWith(ADD) || line.startsWith(DELETE) || line.startsWith(UPDATE);
const invalid = (lineNumber: number, reason: string) => Error(`Invalid patch at line ${lineNumber}: ${reason}`);

/** The patch's file operations, in order; an error names the line that is wrong. */
export function parsePatch(patchText: string): Hunk[] {
  // A patch sent as a shell heredoc (`cat <<'EOF' ... EOF`) is its body.
  const body = patchText.trim().match(/^(?:cat\s+)?<<(['"]?)(\w+)\1\s*\n([\s\S]*?)\n\2\s*$/)?.[3] ?? patchText.trim();
  const lines = body.split('\n').map(line => line.endsWith('\r') ? line.slice(0, -1) : line);
  if (lines[0]?.trim() !== '*** Begin Patch') throw Error('The first line of the patch must be \'*** Begin Patch\'.');
  const end = lines.length - 1;
  if (end < 1 || lines[end]!.trim() !== '*** End Patch') throw Error('The last line of the patch must be \'*** End Patch\'.');
  const hunks: Hunk[] = [];
  for (let index = 1; index < end;) {
    const header = lines[index]!.trim();
    if (header.startsWith(ADD)) {
      const filePath = header.slice(ADD.length).trim(), content: string[] = [];
      for (index++; index < end && !isBoundary(lines[index]!.trim()); index++) {
        if (!lines[index]!.startsWith('+')) throw invalid(index + 1, `every line of Add File '${filePath}' starts with '+'; got '${lines[index]!.trim()}'.`);
        content.push(lines[index]!.slice(1));
      }
      hunks.push({type: 'add', path: filePath, contents: content.join('\n')});
    } else if (header.startsWith(DELETE)) {
      const filePath = header.slice(DELETE.length).trim(), next = lines[index + 1]?.trim();
      if (index + 1 < end && next !== undefined && !isBoundary(next)) throw invalid(index + 2, `Delete File '${filePath}' has no lines after it; got '${next}'.`);
      hunks.push({type: 'delete', path: filePath});
      index++;
    } else if (header.startsWith(UPDATE)) {
      const filePath = header.slice(UPDATE.length).trim();
      let next = index + 1, movePath: string | undefined;
      while (lines[next]?.trimEnd() === EOF) next++;
      const move = lines[next]?.trimEnd();
      if (move === MOVE.trimEnd() || move?.startsWith(MOVE)) {
        movePath = move.slice(MOVE.length).trim();
        if (!movePath) throw invalid(next + 1, `the Move to of '${filePath}' names no file.`);
        next++;
      }
      const parsed = parseUpdate(lines, next, end, filePath, index);
      hunks.push({type: 'update', path: filePath, ...movePath ? {movePath} : {}, chunks: parsed.chunks});
      index = parsed.next;
    } else throw invalid(index + 1, `'${header}' is not a file header. Each operation starts with '${ADD}<path>', '${DELETE}<path>' or '${UPDATE}<path>'.`);
  }
  if (!hunks.length) throw Error('The patch is empty: it has no file operations.');
  return hunks;
}

function parseUpdate(lines: readonly string[], start: number, end: number, filePath: string, header: number): {chunks: Chunk[]; next: number} {
  const chunks: Chunk[] = [], unexpected = (line: string) => `'${line}' is not a patch line. Every line of a change starts with ' ' (kept), '-' (removed) or '+' (added).`;
  let index = start, afterEnd = false;
  for (; index < end; index++) {
    const line = lines[index]!, trimmed = line.trimEnd(), marker = trimmed === '@@' || trimmed.startsWith('@@ ');
    if (afterEnd) {
      if (trimmed === '') continue;
      if (marker) afterEnd = false;
      else if (isBoundary(trimmed)) break;
      else throw invalid(index + 1, `a change starts with '@@'; got '${line}'.`);
    }
    if (trimmed === EOF) {
      const chunk = chunks.at(-1);
      if (chunk && !chunk.oldLines.length && !chunk.newLines.length) throw invalid(index + 1, 'the change before End of File has no lines.');
      if (chunk) chunk.endOfFile = afterEnd = true;
      continue;
    }
    if (isBoundary(trimmed)) break;
    if (marker) {
      const previous = chunks.at(-1);
      if (previous && !previous.oldLines.length && !previous.newLines.length) throw invalid(index + 1, unexpected(line));
      chunks.push({oldLines: [], newLines: [], ...trimmed === '@@' ? {} : {changeContext: trimmed.slice(3)}});
      continue;
    }
    if (!chunks.length) chunks.push({oldLines: [], newLines: []});
    const chunk = chunks.at(-1)!, kind = line[0], rest = line.slice(1);
    if (line === '' || kind === ' ') {
      chunk.oldLines.push(rest);
      chunk.newLines.push(rest);
    } else if (kind === '-') chunk.oldLines.push(rest);
    else if (kind === '+') chunk.newLines.push(rest);
    else throw invalid(index + 1, chunk.oldLines.length || chunk.newLines.length ? `a change starts with '@@'; got '${line}'.` : unexpected(line));
  }
  if (!chunks.length) throw invalid(header + 1, `Update File '${filePath}' has no changes.`);
  const last = chunks.at(-1)!;
  if (!last.oldLines.length && !last.newLines.length) throw invalid(index + 1, `the last change of '${filePath}' has no lines.`);
  return {chunks, next: index};
}

// Where a change's lines are: exactly, then with trailing whitespace, any surrounding whitespace, and typographic characters ignored.
const COMPARE: readonly ((a: string, b: string) => boolean)[] = [(a, b) => a === b, (a, b) => a.trimEnd() === b.trimEnd(), (a, b) => a.trim() === b.trim(),
  (a, b) => plain(a.trim()) === plain(b.trim())];
function seekAll(lines: readonly string[], pattern: readonly string[], start: number, atEnd = false): number[] {
  if (!pattern.length) return [];
  const fits = (offset: number, same: (a: string, b: string) => boolean) => pattern.every((line, index) => same(lines[offset + index]!, line));
  for (const same of COMPARE) {
    if (atEnd) {
      const offset = lines.length - pattern.length;
      if (offset >= start && fits(offset, same)) return [offset];
    } else {
      const matches: number[] = [];
      for (let offset = start; offset <= lines.length - pattern.length; offset++) {
        if (fits(offset, same)) matches.push(offset);
      }
      if (matches.length) return matches;
    }
  }
  return [];
}
function seek(lines: readonly string[], pattern: readonly string[], start: number, atEnd = false) {
  return seekAll(lines, pattern, start, atEnd)[0] ?? -1;
}

/** Applies update chunks with optional conservative escape-drift auto-correction metadata. */
export function updatedTextWithMeta(source: string, chunks: readonly Chunk[], shown: string): {output: string; escapeDriftNotes: string[]} {
  const parts = source.match(/[^\n]*\n|[^\n]+$/g) ?? [];
  const texts = parts.map(part => part.replace(/\r?\n$/, '')), endings = parts.map(part => part.slice(part.replace(/\r?\n$/, '').length));
  const fallback = lineEnding(source, '\n'), replacements: [start: number, remove: number, insert: string[]][] = [];
  const escapeDriftNotes: string[] = [];
  let from = 0;
  for (const chunk of chunks) {
    if (chunk.changeContext) {
      let context = seek(texts, [chunk.changeContext], from);
      if (context === -1) {
        for (const rule of ESCAPE_DRIFT_RULES) {
          if (!rule.applies(chunk.changeContext)) continue;
          const repaired = rule.transform(chunk.changeContext);
          const hits = seekAll(texts, [repaired], from);
          if (hits.length === 1) {
            context = hits[0]!;
            escapeDriftNotes.push(`${shown} context auto-corrected ${rule.name}`);
            break;
          }
        }
      }
      if (context === -1) throw Error(`Could not find '${chunk.changeContext}' in ${shown}.`);
      from = context + 1;
    }
    // Added lines alone go after their `@@` context line; with none, or marked End of File, at the end (as Codex's).
    if (!chunk.oldLines.length) {
      replacements.push([chunk.changeContext && !chunk.endOfFile ? from : texts.length, 0, chunk.newLines]);
      continue;
    }
    let {oldLines, newLines} = chunk;
    let hits = seekAll(texts, oldLines, from, chunk.endOfFile);
    if (!hits.length && oldLines.at(-1) === '') {
      oldLines = oldLines.slice(0, -1);
      if (newLines.at(-1) === '') newLines = newLines.slice(0, -1);
      hits = seekAll(texts, oldLines, from, chunk.endOfFile);
    }
    if (hits.length > 1) {
      throw Error(`Ambiguous patch hunk in ${shown}: matched ${hits.length} locations (lines ${hits.map(i => i + 1).join(', ')}). Include more surrounding context lines or an '@@ <context>' header so it matches uniquely.`);
    }
    let found = hits[0] ?? -1;
    // Conservative escape-drift auto-correction on miss (only when repaired lines occur unambiguously once).
    if (found === -1) {
      const joinedOld = oldLines.join('\n');
      for (const rule of ESCAPE_DRIFT_RULES) {
        if (!rule.applies(joinedOld)) continue;
        const repairedOld = oldLines.map(line => rule.applies(line) ? rule.transform(line) : line);
        const repairedHits = seekAll(texts, repairedOld, from, chunk.endOfFile);
        if (repairedHits.length === 1) {
          found = repairedHits[0]!;
          newLines = newLines.map(line => rule.applies(line) ? rule.transform(line) : line);
          escapeDriftNotes.push(`${shown} hunk auto-corrected ${rule.name}`);
          break;
        }
      }
    }
    if (found === -1) throw Error(chunk.oldLines.every(line => line === '')
      ? `Could not find ${chunk.oldLines.length === 1 ? 'the blank line' : `${chunk.oldLines.length} blank lines in a row`} the patch expects in ${shown}.`
      : `Could not find these lines in ${shown}; read the file and copy them as they are:\n${chunk.oldLines.join('\n')}`);
    replacements.push([found, oldLines.length, newLines]);
    from = found + oldLines.length;
  }
  const lines = texts.map((line, index) => ({line, ending: endings[index]!}));
  // Applied from the end; of two at one line the later change goes first, so the earlier one's lines stay above it.
  for (const [start, remove, insert] of replacements.reverse().sort((a, b) => b[0] - a[0])) {
    const given = endingsFor(texts.slice(start, start + remove), endings.slice(start, start + remove), insert, fallback);
    lines.splice(start, remove, ...insert.map((line, index) => ({line, ending: given[index]!})));
  }
  // Only the file's last line may go without a line break.
  return {
    output: lines.map(({line, ending}, index) => line + (ending || index === lines.length - 1 ? ending : fallback)).join(''),
    escapeDriftNotes,
  };
}

/** A file's text with an Update's changes applied. */
export function updatedText(source: string, chunks: readonly Chunk[], shown: string): string {
  return updatedTextWithMeta(source, chunks, shown).output;
}

/** The files a patch names (each as given), for the gate's write requests; none when it cannot be read. */
export function patchPaths(patchText: unknown): string[] {
  if (typeof patchText !== 'string') return [];
  try {
    return [...new Set(parsePatch(patchText).flatMap(hunk => [hunk.path, ...hunk.type === 'update' && hunk.movePath ? [hunk.movePath] : []]))];
  } catch {
    return [];
  }
}

type Planned = {shown: string; file: string; before: string; after: string | null; mark: string; existed: boolean};

/** `overwrite` is the coding harness's variant, as `write_file`'s: an Add may replace a file, and a file may be deleted or moved. */
export function createApplyPatchTool(
  context: ToolContext,
  {overwrite = false, ...mutationOptions}: {overwrite?: boolean} & FileMutationOptions = {},
): Tool<{input: string}> & {constrainedSampling: ConstrainedSamplingConfig} {
  const {description, params} = patchToolText({overwrite});
  const mutex = mutationOptions.mutex ?? sharedFileMutex;
  return {
    name: PATCH_TOOL_NAME, label: 'Apply patch', description,
    parameters: Type.Object({input: Type.String({description: params.input})}),
    constrainedSampling: {type: 'grammar', variants: {openai_lark: PATCH_GRAMMAR}},
    async execute(toolCallId, {input}, signal): Promise<ToolResult> {
      const hunks = parsePatch(input);
      // Acquire sorted locks across all target & move paths before reading/mutating to eliminate parallel edit races.
      const targetLockPaths = [...new Set(hunks.flatMap(hunk => [
        resolveToolPath(context, hunk.path),
        ...(hunk.type === 'update' && hunk.movePath ? [resolveToolPath(context, hunk.movePath)] : []),
      ]))];

      const readTracker = mutationOptions.readTracker ?? context.readTracker;
      return mutex.withLocks(targetLockPaths, async () => {
        const planned = new Map<string, Planned>();
        const escapeDriftNotes: string[] = [];
        const refuse = (what: string): never => { throw Error(`${what} is not possible in this chat. Change an existing file with an Update; to remove or rename one, ask the user.`); };
        // The file as this patch has left it so far: a later operation on the same file sees the earlier ones.
        const current = async (given: string) => {
          const requested = resolveToolPath(context, given), known = planned.get(requested);
          if (known) return known;
          const file = await permittedPath(context, given, 'write', toolCallId, signal), remote = remoteOf(context, file);
          const stat = remote ? await remote.stat(file) : statSync(file, {throwIfNoEntry: false});
          if (stat && !('isFile' in stat ? stat.isFile() : stat.type === 'file')) throw Error(`Not a file: ${given}`);
          if (stat && !remote) readTracker?.assertFresh(file, given);
          const read = !stat ? {mark: '', text: ''} : remote ? editableBytes(await remote.read(file), given) : editableText(file, given);
          const entry: Planned = {shown: given, file, before: read.text, after: stat ? read.text : null, mark: read.mark, existed: !!stat};
          planned.set(requested, entry);
          return entry;
        };
        for (const hunk of hunks) {
          const entry = await current(hunk.path);
          if (hunk.type === 'add') {
            if (entry.after !== null && !overwrite) throw Error(`${hunk.path} already exists. Change it with '${UPDATE}${hunk.path}'.`);
            entry.after = hunk.contents.endsWith('\n') || hunk.contents === '' ? hunk.contents : `${hunk.contents}\n`;
            continue;
          }
          if (entry.after === null) throw Error(`File not found: ${hunk.path}.${hunk.type === 'update' ? ` Make a new file with '${ADD}${hunk.path}'.` : ''}`);
          if (hunk.type === 'delete') {
            if (!overwrite) refuse('Deleting a file');
            entry.after = null;
            continue;
          }
          const updated = updatedTextWithMeta(entry.after, hunk.chunks, hunk.path);
          escapeDriftNotes.push(...updated.escapeDriftNotes);
          if (!hunk.movePath) {
            entry.after = updated.output;
            continue;
          }
          if (!overwrite) refuse('Moving a file');
          const target = await current(hunk.movePath);
          if (target === entry) {
            entry.after = updated.output;
            continue;
          }
          if (target.after !== null) throw Error(`${hunk.movePath} already exists: a file is not moved over another.`);
          entry.after = null;
          target.after = updated.output;
          target.mark = entry.mark;
        }
        const changes = [...planned.values()].filter(entry => entry.existed ? entry.after !== entry.before : entry.after !== null);
        if (!changes.length) throw Error('The patch made no change: every file is as it was.');
        // Snapshot raw bytes for rollback if any write or delete fails partway through a multi-file patch.
        const appliedRollbacks: Array<{entry: Planned; remote: ReturnType<typeof remoteOf>; originalBytes: Buffer | null}> = [];
        const local = changes.filter(entry => !remoteOf(context, entry.file));
        const remoteChanges = changes.filter(entry => !!remoteOf(context, entry.file));
        try {
          for (const entry of remoteChanges) {
            const remote = remoteOf(context, entry.file)!;
            const originalBytes = entry.existed ? Buffer.from(entry.mark + entry.before, 'utf8') : null;
            appliedRollbacks.push({entry, remote, originalBytes});
            await (entry.after === null ? remote.remove(entry.file) : remote.write(entry.file, entry.mark + entry.after));
          }
          if (local.length) await (context.awaited ?? (async work => work()))(() => {
            for (const entry of local) {
              const originalBytes = entry.existed ? readFileSync(entry.file) : null;
              appliedRollbacks.push({entry, remote: undefined, originalBytes});
              if (entry.after === null) unlinkSync(entry.file);
              else writeFileAtomicSync(entry.file, entry.mark + entry.after);
            }
          });
        } catch (writeError) {
          for (let i = appliedRollbacks.length - 1; i >= 0; i--) {
            const snap = appliedRollbacks[i]!;
            try {
              if (snap.remote) {
                if (snap.originalBytes === null) await snap.remote.remove(snap.entry.file);
                else await snap.remote.write(snap.entry.file, snap.originalBytes);
              } else if (snap.originalBytes === null) {
                unlinkSync(snap.entry.file);
              } else {
                writeFileAtomicSync(snap.entry.file, snap.originalBytes);
              }
            } catch {
              // Best-effort rollback for remaining files.
            }
          }
          throw writeError;
        }

        const formattedBy: Record<string, string> = {};
        const diagBlocks: string[] = [];
        const allDiagnostics: Record<string, LspFileDiagnostic[]> = {};
        const formatOnlyOptions: FileMutationOptions = {...mutationOptions, lsp: false};
        for (const entry of changes) {
          if (entry.after === null) {
            if (!remoteOf(context, entry.file)) readTracker?.forget(entry.file);
            continue;
          }
          const post = await postWriteFormatAndLsp(entry.file, entry.after, entry.mark, context, formatOnlyOptions, signal);
          entry.after = post.content;
          if (!remoteOf(context, entry.file)) readTracker?.recordWrite(entry.file);
          if (post.formattedBy) formattedBy[entry.shown] = post.formattedBy;
        }

        if (mutationOptions.lsp !== false) {
          const workspaceRoot = mutationOptions.workspaceRoot ?? context.cwd;
          const byManager = new Map<NonNullable<Exclude<FileMutationOptions['lsp'], false>>, Planned[]>();
          for (const entry of changes) {
            const remote = remoteOf(context, entry.file);
            const mgr = remote ? remote.lsp : mutationOptions.lsp ?? getLspManager();
            if (!mgr) continue;
            let list = byManager.get(mgr);
            if (!list) byManager.set(mgr, list = []);
            list.push(entry);
          }
          for (const [mgr, group] of byManager) {
            if (mgr.notifyFilesChanged) {
              const diagMap = await mgr.notifyFilesChanged(
                group.map(entry => ({filePath: entry.file, content: entry.after})),
                {
                  root: workspaceRoot,
                  ...(mutationOptions.lspWaitMs !== undefined ? {waitMs: mutationOptions.lspWaitMs} : {}),
                  ...(signal ? {signal} : {}),
                },
              ).catch(() => new Map<string, LspFileDiagnostic[]>());
              for (const entry of group) {
                if (entry.after === null) continue;
                const diags = diagMap.get(path.resolve(entry.file)) ?? [];
                if (diags.length) {
                  allDiagnostics[entry.shown] = diags;
                  const block = formatDiagnosticsForTool(entry.shown, diags);
                  if (block) diagBlocks.push(block);
                }
              }
            } else {
              for (const entry of group) {
                if (entry.after === null) {
                  await mgr.notifyFileDeleted?.(entry.file, {root: workspaceRoot}).catch(() => {});
                  continue;
                }
                const diags = await mgr.notifyFileChanged(entry.file, entry.after, {
                  root: workspaceRoot,
                  ...(mutationOptions.lspWaitMs !== undefined ? {waitMs: mutationOptions.lspWaitMs} : {}),
                  ...(signal ? {signal} : {}),
                }).catch(() => []);
                if (diags.length) {
                  allDiagnostics[entry.shown] = diags;
                  const block = formatDiagnosticsForTool(entry.shown, diags);
                  if (block) diagBlocks.push(block);
                }
              }
            }
          }
        }

        const filesChanged: FileChange[] = [], diffs: string[] = [];
        let firstChangedLine: number | undefined;
        for (const entry of changes) {
          const change = describeChange(entry.before, entry.after ?? '', entry.shown), relative = chatRelative(context, entry.file);
          diffs.push(change.diff);
          firstChangedLine ??= entry.after === null ? undefined : change.firstChangedLine;
          // As write_file's (deliberate-differences D6): a file made is `created`; one deleted is in the diff only.
          if (relative && entry.after !== null) filesChanged.push(entry.existed ? {type: 'updated', path: relative, linesAdded: change.linesAdded, linesDeleted: change.linesDeleted} : {type: 'created', path: relative});
        }
        const writtenEntries = changes.filter(entry => entry.after !== null);
        const written = writtenEntries[0];
        const touchedLocal = writtenEntries.filter(entry => !remoteOf(context, entry.file)).map(entry => touched(entry.file, 'written').auxFile);
        const summary = ['Success. Updated the following files:', ...changes.map(entry => `${entry.after === null ? 'D' : entry.existed ? 'M' : 'A'} ${entry.shown}`)].join('\n');
        const driftNote = escapeDriftNotes.length ? `[Note: Escape drift auto-corrected (${escapeDriftNotes.join('; ')}); use literal characters on future patches.]` : '';
        const message = [summary, driftNote, ...diagBlocks].filter(Boolean).join('\n\n');
        return text(message, {
          diff: diffs.join(''),
          ...firstChangedLine ? {firstChangedLine} : {},
          ...filesChanged.length ? {filesChanged} : {},
          ...Object.keys(formattedBy).length ? {formattedBy} : {},
          ...escapeDriftNotes.length ? {escapeDriftCorrected: true} : {},
          ...Object.keys(allDiagnostics).length ? {diagnostics: allDiagnostics} : {},
          ...written ? remoteOf(context, written.file) ? {remoteHost: context.remote!.label} : {auxFile: touchedLocal[0]} : {},
          ...touchedLocal.length > 1 ? {auxFiles: touchedLocal} : {},
        });
      });
    },
  };
}
