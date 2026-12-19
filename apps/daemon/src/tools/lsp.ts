// Agent-callable LSP tools (`lsp_symbols`, `lsp_hover`, `lsp_definition`, `lsp_references`, `lsp_diagnostics`,
// `lsp_implementation`, `lsp_rename`, `lsp_code_actions`, `lsp_call_hierarchy`) backed by the lazy per-repo LSP manager.
import {randomBytes} from 'node:crypto';
import {readFileSync, renameSync, rmSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import {Type} from 'typebox';
import {
  formatDiagnosticsForTool,
  getLspManager,
  type LspFileTextEdits,
  type LspLocation,
  type LspManager,
  type LspTextEdit,
} from '../lsp/manager.ts';
import {remoteOf, text, type Tool, type ToolContext, type ToolResult} from './common.ts';
import {permittedPath, sharedFileMutex} from './files.ts';

export interface LspToolsOptions {
  manager?: LspManager;
  workspaceRoot?: string;
  readTracker?: ToolContext['readTracker'];
}

/** The servers for a path: an SSH Project's host's for its files there (ssh/remote-tooling.ts), this Mac's otherwise. */
const managerFor = (context: ToolContext, options: LspToolsOptions, file: string): LspManager =>
  options.manager ?? remoteOf(context, file)?.lsp ?? getLspManager();

/** Converts a 0-based `(line, character)` LSP position into a UTF-16 string index within `content`. */
function offsetAt(content: string, line: number, character: number): number {
  let currentLine = 0;
  let index = 0;
  while (currentLine < line && index < content.length) {
    const nl = content.indexOf('\n', index);
    if (nl === -1) return content.length;
    index = nl + 1;
    currentLine++;
  }
  const lineEnd = content.indexOf('\n', index);
  const limit = lineEnd === -1 ? content.length : (lineEnd > index && content[lineEnd - 1] === '\r' ? lineEnd - 1 : lineEnd);
  return Math.min(limit, index + Math.max(0, character));
}

/** Applies LSP `TextEdit[]` in reverse document order without shifting earlier offsets. */
export function applyLspTextEdits(content: string, edits: readonly LspTextEdit[]): string {
  const ordered = [...edits].sort((a, b) =>
    (b.range.end.line - a.range.end.line)
    || (b.range.end.character - a.range.end.character)
    || (b.range.start.line - a.range.start.line)
    || (b.range.start.character - a.range.start.character));
  let updated = content;
  for (const edit of ordered) {
    const start = offsetAt(updated, edit.range.start.line, edit.range.start.character);
    const end = offsetAt(updated, edit.range.end.line, edit.range.end.character);
    if (end < start) continue;
    updated = updated.slice(0, start) + edit.newText + updated.slice(end);
  }
  return updated;
}

function writeAtomicSync(filePath: string, content: string): void {
  const dir = path.dirname(filePath);
  const tmp = path.join(dir, `.aux-lsp-tmp-${randomBytes(6).toString('hex')}-${path.basename(filePath)}`);
  try {
    writeFileSync(tmp, content, 'utf8');
    renameSync(tmp, filePath);
  } catch (error) {
    rmSync(tmp, {force: true});
    throw error;
  }
}

/** Atomically applies multi-file LSP `WorkspaceEdit` text edits with permission checks, rollback on error, and batched LSP sync. */
async function applyWorkspaceFileEdits(
  context: ToolContext,
  manager: LspManager,
  root: string,
  files: readonly LspFileTextEdits[],
  toolCallId: string,
  signal?: AbortSignal,
  readTracker?: ToolContext['readTracker'],
): Promise<{applied: Array<{path: string; editCount: number}>; diagnostics: string[]}> {
  const tracker = readTracker ?? context.readTracker;
  // Check write permission for EVERY target file before mutating any file on disk.
  const permittedTargets: Array<{file: LspFileTextEdits; targetPath: string}> = [];
  for (const file of files) {
    const targetPath = await permittedPath(context, file.absolutePath, 'write', toolCallId, signal);
    permittedTargets.push({file, targetPath});
  }

  const write = context.write ?? (<R>(work: () => R) => work());
  const applied: Array<{path: string; editCount: number}> = [];
  const writtenForLsp: Array<{filePath: string; content: string}> = [];

  await sharedFileMutex.withLocks(permittedTargets.map(item => item.targetPath), async () => {
    const snapshots: Array<{targetPath: string; remote: ReturnType<typeof remoteOf>; original: Buffer}> = [];
    try {
      for (const {file, targetPath} of permittedTargets) {
        const remote = remoteOf(context, targetPath);
        const raw = remote ? await remote.read(targetPath) : readFileSync(targetPath);
        const textBefore = raw.toString('utf8');
        const hasBom = textBefore.startsWith('\uFEFF');
        let nextFull = applyLspTextEdits(textBefore, file.edits);
        if (hasBom && !nextFull.startsWith('\uFEFF')) nextFull = `\uFEFF${nextFull}`;
        if (nextFull === textBefore) continue;
        snapshots.push({targetPath, remote, original: raw});
        if (remote) {
          await remote.write(targetPath, nextFull);
        } else {
          write(() => writeAtomicSync(targetPath, nextFull));
          tracker?.recordWrite(targetPath);
        }
        applied.push({path: file.path, editCount: file.edits.length});
        writtenForLsp.push({filePath: targetPath, content: nextFull});
      }
    } catch (error) {
      // Roll back every file written before the failure.
      for (let i = snapshots.length - 1; i >= 0; i--) {
        const snap = snapshots[i]!;
        try {
          if (snap.remote) await snap.remote.write(snap.targetPath, snap.original);
          else {
            write(() => writeAtomicSync(snap.targetPath, snap.original.toString('utf8')));
            tracker?.recordWrite(snap.targetPath);
          }
        } catch {
          // Best-effort rollback.
        }
      }
      throw error;
    }
  });

  const diagnostics: string[] = [];
  if (writtenForLsp.length && manager.notifyFilesChanged) {
    const diagMap = await manager.notifyFilesChanged(writtenForLsp, {root, signal}).catch(() => new Map());
    for (const [absPath, items] of diagMap) {
      const shown = path.relative(root, absPath).split(path.sep).join('/') || absPath;
      const block = formatDiagnosticsForTool(shown, items);
      if (block) diagnostics.push(block);
    }
  }
  return {applied, diagnostics};
}

function formatLocations(locations: readonly LspLocation[], limit = 100): string[] {
  const shown = locations.slice(0, limit);
  const lines = shown.map(loc => `- ${loc.path}:${loc.line}:${loc.character + 1}`);
  if (locations.length > limit) lines.push(`- … (+${locations.length - limit} more)`);
  return lines;
}

export function createLspSymbolsTool(
  context: ToolContext,
  options: LspToolsOptions = {},
): Tool<{query?: string; path?: string; limit?: number}> {
  return {
    name: 'lsp_symbols',
    label: 'LSP symbols',
    description: 'Query workspace symbols (`query`) or a file outline (`path`) using an installed Language Server (TypeScript, Python, Rust, Go, Swift, C/C++, Ruby, Java, Kotlin, Elixir, PHP, Terraform, Svelte, Vue, Astro, or custom servers in `aux.json`).',
    parameters: Type.Object({
      query: Type.Optional(Type.String({description: 'Workspace symbol search query.'})),
      path: Type.Optional(Type.String({description: 'File path for document outline symbols.'})),
      limit: Type.Optional(Type.Integer({minimum: 1, maximum: 200, description: 'Maximum symbols to return (default 50).'})),
    }),
    async execute(toolCallId, args, signal): Promise<ToolResult> {
      const root = options.workspaceRoot ?? context.cwd;
      const limit = Math.min(200, Math.max(1, args.limit ?? 50));
      if (args.path?.trim()) {
        const resolved = await permittedPath(context, args.path.trim(), 'read', toolCallId, signal);
        const symbols = (await managerFor(context, options, resolved).documentSymbols(root, resolved, {signal})).slice(0, limit);
        if (!symbols.length) {
          return text(`No LSP document symbols available for ${args.path} (server unavailable or file has no symbols).`, {
            path: args.path, symbols: [],
          });
        }
        const lines = [
          `Document symbols in ${args.path} (${symbols.length}):`,
          ...symbols.map(sym => `- [${sym.kind}] ${sym.containerName ? `${sym.containerName}.` : ''}${sym.name} (line ${sym.line}:${sym.character + 1})`),
        ];
        return text(lines.join('\n'), {path: args.path, symbols});
      }

      const query = args.query?.trim() ?? '';
      if (!query) throw new Error('lsp_symbols requires either `query` (workspace search) or `path` (document outline).');
      const symbols = await managerFor(context, options, root).workspaceSymbols(root, query, {limit, signal});
      if (!symbols.length) {
        return text(`No workspace symbols found for ${JSON.stringify(query)} (no matching symbols or no language server installed).`, {
          query, symbols: [],
        });
      }
      const lines = [
        `Workspace symbols matching ${JSON.stringify(query)} (${symbols.length}):`,
        ...symbols.map(sym => `- [${sym.kind}] ${sym.containerName ? `${sym.containerName}.` : ''}${sym.name} — ${sym.relativePath}:${sym.line}:${sym.character + 1}`),
      ];
      return text(lines.join('\n'), {query, symbols});
    },
  };
}

export function createLspHoverTool(
  context: ToolContext,
  options: LspToolsOptions = {},
): Tool<{path: string; line: number; character?: number}> {
  return {
    name: 'lsp_hover',
    label: 'LSP hover',
    description: 'Inspect type signatures and documentation at a 1-based line and 0-based character offset using the workspace Language Server.',
    parameters: Type.Object({
      path: Type.String({description: 'File path to inspect.'}),
      line: Type.Integer({minimum: 1, description: '1-based line number.'}),
      character: Type.Optional(Type.Integer({minimum: 0, description: '0-based character offset on the line (default 0).'})),
    }),
    async execute(toolCallId, args, signal): Promise<ToolResult> {
      const root = options.workspaceRoot ?? context.cwd;
      const resolved = await permittedPath(context, args.path, 'read', toolCallId, signal);
      const result = await managerFor(context, options, resolved).hover(root, resolved, args.line, args.character ?? 0, {signal});
      const shown = path.relative(root, resolved) || args.path;
      if (!result) {
        return text(`No hover information at ${shown}:${args.line}:${(args.character ?? 0) + 1} (no symbol at position or language server unavailable).`, {
          path: shown, line: args.line, character: args.character ?? 0, hover: null,
        });
      }
      return text(`Hover at ${shown}:${args.line}:${(args.character ?? 0) + 1}:\n\n${result.contents}`, {
        path: shown, line: args.line, character: args.character ?? 0, hover: result,
      });
    },
  };
}

export function createLspDefinitionTool(
  context: ToolContext,
  options: LspToolsOptions = {},
): Tool<{path: string; line: number; character?: number}> {
  return {
    name: 'lsp_definition',
    label: 'LSP definition',
    description: 'Jump to the definition location(s) of the symbol at a 1-based line and 0-based character offset using the workspace Language Server.',
    parameters: Type.Object({
      path: Type.String({description: 'File path containing the symbol.'}),
      line: Type.Integer({minimum: 1, description: '1-based line number.'}),
      character: Type.Optional(Type.Integer({minimum: 0, description: '0-based character offset on the line (default 0).'})),
    }),
    async execute(toolCallId, args, signal): Promise<ToolResult> {
      const root = options.workspaceRoot ?? context.cwd;
      const resolved = await permittedPath(context, args.path, 'read', toolCallId, signal);
      const character = args.character ?? 0;
      const result = await managerFor(context, options, resolved).definition(root, resolved, args.line, character, {signal});
      const shown = path.relative(root, resolved) || args.path;
      if (!result || !result.locations.length) {
        return text(`No definition found at ${shown}:${args.line}:${character + 1} (no symbol or language server unavailable).`, {
          path: shown, line: args.line, character, locations: [], server: result?.server ?? null,
        });
      }
      const lines = [
        `Definition(s) for ${shown}:${args.line}:${character + 1} (${result.locations.length}, via ${result.server}):`,
        ...formatLocations(result.locations),
      ];
      return text(lines.join('\n'), {path: shown, line: args.line, character, server: result.server, locations: result.locations});
    },
  };
}

export function createLspReferencesTool(
  context: ToolContext,
  options: LspToolsOptions = {},
): Tool<{path: string; line: number; character?: number; limit?: number}> {
  return {
    name: 'lsp_references',
    label: 'LSP references',
    description: 'Find all workspace references to the symbol at a 1-based line and 0-based character offset using the workspace Language Server.',
    parameters: Type.Object({
      path: Type.String({description: 'File path containing the symbol.'}),
      line: Type.Integer({minimum: 1, description: '1-based line number.'}),
      character: Type.Optional(Type.Integer({minimum: 0, description: '0-based character offset on the line (default 0).'})),
      limit: Type.Optional(Type.Integer({minimum: 1, maximum: 500, description: 'Maximum references to return (default 100).'})),
    }),
    async execute(toolCallId, args, signal): Promise<ToolResult> {
      const root = options.workspaceRoot ?? context.cwd;
      const resolved = await permittedPath(context, args.path, 'read', toolCallId, signal);
      const character = args.character ?? 0;
      const limit = Math.min(500, Math.max(1, args.limit ?? 100));
      const result = await managerFor(context, options, resolved).references(root, resolved, args.line, character, {signal});
      const shown = path.relative(root, resolved) || args.path;
      if (!result || !result.locations.length) {
        return text(`No references found at ${shown}:${args.line}:${character + 1} (no symbol or language server unavailable).`, {
          path: shown, line: args.line, character, locations: [], server: result?.server ?? null,
        });
      }
      const lines = [
        `References for ${shown}:${args.line}:${character + 1} (${result.locations.length}, via ${result.server}):`,
        ...formatLocations(result.locations, limit),
      ];
      return text(lines.join('\n'), {
        path: shown, line: args.line, character, server: result.server,
        locations: result.locations.slice(0, limit), total: result.locations.length,
      });
    },
  };
}

export function createLspDiagnosticsTool(
  context: ToolContext,
  options: LspToolsOptions = {},
): Tool<{path: string; severity?: 'all' | 'error' | 'warning'}> {
  return {
    name: 'lsp_diagnostics',
    label: 'LSP diagnostics',
    description: 'Pull live type errors, warnings, and hints for a file from the workspace Language Server.',
    parameters: Type.Object({
      path: Type.String({description: 'File path to check.'}),
      severity: Type.Optional(Type.Union([Type.Literal('all'), Type.Literal('error'), Type.Literal('warning')], {
        description: 'Filter diagnostics by severity (default "all").',
      })),
    }),
    async execute(toolCallId, args, signal): Promise<ToolResult> {
      const root = options.workspaceRoot ?? context.cwd;
      const resolved = await permittedPath(context, args.path, 'read', toolCallId, signal);
      const remote = remoteOf(context, resolved);
      const fileText = remote ? (await remote.read(resolved)).toString('utf8') : readFileSync(resolved, 'utf8');
      const result = await managerFor(context, options, resolved).diagnoseText(root, resolved, fileText, {signal});
      const shown = path.relative(root, resolved) || args.path;
      if (!result) {
        return text(`No language server available for ${shown}.`, {path: shown, server: null, fresh: false, diagnostics: []});
      }
      const filtered = args.severity === 'error'
        ? result.diagnostics.filter(d => d.severity === 'error')
        : args.severity === 'warning'
          ? result.diagnostics.filter(d => d.severity === 'error' || d.severity === 'warning')
          : result.diagnostics;
      if (!filtered.length) {
        return text(`No diagnostics for ${shown} (via ${result.server}${result.fresh ? '' : ', server timed out'}).`, {
          path: shown, server: result.server, fresh: result.fresh, diagnostics: [],
        });
      }
      const lines = [
        `Diagnostics for ${shown} (${filtered.length}, via ${result.server}):`,
        ...filtered.slice(0, 100).map(d => {
          const code = d.code !== undefined ? ` (${d.source ? `${d.source} ` : ''}${d.code})` : d.source ? ` (${d.source})` : '';
          return `- ${d.severity.toUpperCase()} ${shown}:${d.line}:${d.character}${code}: ${d.message}`;
        }),
      ];
      return text(lines.join('\n'), {path: shown, server: result.server, fresh: result.fresh, diagnostics: filtered});
    },
  };
}

export function createLspImplementationTool(
  context: ToolContext,
  options: LspToolsOptions = {},
): Tool<{path: string; line: number; character?: number}> {
  return {
    name: 'lsp_implementation',
    label: 'LSP implementation',
    description: 'Find concrete implementation location(s) for an interface, trait, protocol, or abstract method at a 1-based line and 0-based character offset.',
    parameters: Type.Object({
      path: Type.String({description: 'File path containing the interface or abstract symbol.'}),
      line: Type.Integer({minimum: 1, description: '1-based line number.'}),
      character: Type.Optional(Type.Integer({minimum: 0, description: '0-based character offset on the line (default 0).'})),
    }),
    async execute(toolCallId, args, signal): Promise<ToolResult> {
      const root = options.workspaceRoot ?? context.cwd;
      const resolved = await permittedPath(context, args.path, 'read', toolCallId, signal);
      const character = args.character ?? 0;
      const manager = managerFor(context, options, resolved);
      const result = manager.implementation
        ? await manager.implementation(root, resolved, args.line, character, {signal})
        : null;
      const shown = path.relative(root, resolved) || args.path;
      if (!result || !result.locations.length) {
        return text(`No implementations found at ${shown}:${args.line}:${character + 1} (no symbol or language server unavailable).`, {
          path: shown, line: args.line, character, locations: [], server: result?.server ?? null,
        });
      }
      const lines = [
        `Implementation(s) for ${shown}:${args.line}:${character + 1} (${result.locations.length}, via ${result.server}):`,
        ...formatLocations(result.locations),
      ];
      return text(lines.join('\n'), {path: shown, line: args.line, character, server: result.server, locations: result.locations});
    },
  };
}

export function createLspRenameTool(
  context: ToolContext,
  options: LspToolsOptions = {},
): Tool<{path: string; line: number; character?: number; new_name: string; dry_run?: boolean}> {
  return {
    name: 'lsp_rename',
    label: 'LSP rename',
    description: 'Semantically rename a symbol across the workspace via the Language Server (`textDocument/rename`). Set `dry_run: true` to preview affected files without writing.',
    parameters: Type.Object({
      path: Type.String({description: 'File path containing the symbol to rename.'}),
      line: Type.Integer({minimum: 1, description: '1-based line number.'}),
      character: Type.Optional(Type.Integer({minimum: 0, description: '0-based character offset on the line (default 0).'})),
      new_name: Type.String({minLength: 1, description: 'New identifier name.'}),
      dry_run: Type.Optional(Type.Boolean({description: 'Preview edits without modifying files on disk.'})),
    }),
    async execute(toolCallId, args, signal): Promise<ToolResult> {
      const root = options.workspaceRoot ?? context.cwd;
      const resolved = await permittedPath(context, args.path, 'read', toolCallId, signal);
      const character = args.character ?? 0;
      const manager = managerFor(context, options, resolved);
      const shown = path.relative(root, resolved) || args.path;
      if (!manager.rename) {
        return text(`LSP rename is unavailable for ${shown}.`, {path: shown, renamed: false, files: []});
      }
      const summary = await manager.rename(root, resolved, args.line, character, args.new_name, {signal});
      if (!summary || !summary.files.length) {
        return text(`No rename edits returned for ${shown}:${args.line}:${character + 1} (symbol may not be renameable or server unavailable).`, {
          path: shown, line: args.line, character, newName: args.new_name, renamed: false, files: [],
        });
      }
      if (args.dry_run) {
        const lines = [
          `Dry-run rename to ${JSON.stringify(args.new_name)} (${summary.totalEdits} edit(s) across ${summary.files.length} file(s), via ${summary.server}):`,
          ...summary.files.map(f => `- ${f.path}: ${f.edits.length} edit(s)`),
        ];
        return text(lines.join('\n'), {dryRun: true, server: summary.server, totalEdits: summary.totalEdits, files: summary.files.map(f => ({path: f.path, edits: f.edits.length}))});
      }
      const {applied, diagnostics} = await applyWorkspaceFileEdits(context, manager, root, summary.files, toolCallId, signal, options.readTracker);
      const lines = [
        `Renamed symbol to ${JSON.stringify(args.new_name)} (${summary.totalEdits} edit(s) across ${applied.length} file(s), via ${summary.server}):`,
        ...applied.map(f => `- ${f.path}: ${f.editCount} edit(s)`),
        ...(diagnostics.length ? ['', ...diagnostics] : []),
      ];
      return text(lines.join('\n'), {
        renamed: true,
        server: summary.server,
        newName: args.new_name,
        totalEdits: summary.totalEdits,
        files: applied,
      });
    },
  };
}

export function createLspCodeActionsTool(
  context: ToolContext,
  options: LspToolsOptions = {},
): Tool<{path: string; line: number; character?: number; end_line?: number; end_character?: number; only?: string[]; apply_index?: number}> {
  return {
    name: 'lsp_code_actions',
    label: 'LSP code actions',
    description: 'List available Language Server quick fixes and refactors at a line/range, or apply one by passing its 1-based `apply_index`.',
    parameters: Type.Object({
      path: Type.String({description: 'File path to inspect.'}),
      line: Type.Integer({minimum: 1, description: '1-based start line number.'}),
      character: Type.Optional(Type.Integer({minimum: 0, description: '0-based start character offset (default 0).'})),
      end_line: Type.Optional(Type.Integer({minimum: 1, description: '1-based end line number (default same as `line`).'})),
      end_character: Type.Optional(Type.Integer({minimum: 0, description: '0-based end character offset (default same as `character`).'})),
      only: Type.Optional(Type.Array(Type.String(), {description: 'Optional LSP CodeActionKind filter (e.g. ["quickfix", "source.organizeImports"]).'})),
      apply_index: Type.Optional(Type.Integer({minimum: 1, description: '1-based index of the code action to apply atomically.'})),
    }),
    async execute(toolCallId, args, signal): Promise<ToolResult> {
      const root = options.workspaceRoot ?? context.cwd;
      const resolved = await permittedPath(context, args.path, 'read', toolCallId, signal);
      const startChar = args.character ?? 0;
      const endLine = args.end_line ?? args.line;
      const endChar = args.end_character ?? startChar;
      const manager = managerFor(context, options, resolved);
      const shown = path.relative(root, resolved) || args.path;
      if (!manager.codeActions) {
        return text(`LSP code actions are unavailable for ${shown}.`, {path: shown, actions: []});
      }
      const result = await manager.codeActions(root, resolved, args.line, startChar, endLine, endChar, {
        only: args.only,
        resolveIndex: args.apply_index,
        signal,
      });
      if (!result || !result.actions.length) {
        return text(`No code actions available at ${shown}:${args.line}:${startChar + 1}.`, {
          path: shown, line: args.line, character: startChar, server: result?.server ?? null, actions: [],
        });
      }
      if (args.apply_index !== undefined) {
        const chosen = result.actions.find(item => item.index === args.apply_index);
        if (!chosen) {
          throw new Error(`Invalid apply_index ${args.apply_index}: available actions are 1..${result.actions.length}.`);
        }
        if (!chosen.hasEdit || !chosen.files.length) {
          throw new Error(`Code action #${chosen.index} (${JSON.stringify(chosen.title)}) does not provide workspace text edits to apply.`);
        }
        const {applied, diagnostics} = await applyWorkspaceFileEdits(context, manager, root, chosen.files, toolCallId, signal, options.readTracker);
        const lines = [
          `Applied code action #${chosen.index}: ${chosen.title} (${applied.length} file(s), via ${result.server}):`,
          ...applied.map(f => `- ${f.path}: ${f.editCount} edit(s)`),
          ...(diagnostics.length ? ['', ...diagnostics] : []),
        ];
        return text(lines.join('\n'), {applied: true, action: chosen.title, server: result.server, files: applied});
      }

      const lines = [
        `Code actions at ${shown}:${args.line}:${startChar + 1} (${result.actions.length}, via ${result.server}):`,
        ...result.actions.map(item =>
          `${item.index}. ${item.title}${item.kind ? ` [${item.kind}]` : ''}${item.isPreferred ? ' (preferred)' : ''}${item.hasEdit ? '' : ' (command/resolve required)'}`),
      ];
      return text(lines.join('\n'), {
        path: shown,
        server: result.server,
        actions: result.actions.map(({raw: _raw, ...rest}) => rest),
      });
    },
  };
}

export function createLspCallHierarchyTool(
  context: ToolContext,
  options: LspToolsOptions = {},
): Tool<{path: string; line: number; character?: number; direction?: 'incoming' | 'outgoing' | 'both'}> {
  return {
    name: 'lsp_call_hierarchy',
    label: 'LSP call hierarchy',
    description: 'Inspect incoming callers and/or outgoing callees of a function or method via the Language Server.',
    parameters: Type.Object({
      path: Type.String({description: 'File path containing the function or method.'}),
      line: Type.Integer({minimum: 1, description: '1-based line number.'}),
      character: Type.Optional(Type.Integer({minimum: 0, description: '0-based character offset on the line (default 0).'})),
      direction: Type.Optional(Type.Union([Type.Literal('incoming'), Type.Literal('outgoing'), Type.Literal('both')], {
        description: 'Whether to fetch incoming callers, outgoing callees, or both (default "both").',
      })),
    }),
    async execute(toolCallId, args, signal): Promise<ToolResult> {
      const root = options.workspaceRoot ?? context.cwd;
      const resolved = await permittedPath(context, args.path, 'read', toolCallId, signal);
      const character = args.character ?? 0;
      const direction = args.direction ?? 'both';
      const manager = managerFor(context, options, resolved);
      const shown = path.relative(root, resolved) || args.path;
      const result = manager.callHierarchy
        ? await manager.callHierarchy(root, resolved, args.line, character, {direction, signal})
        : null;
      if (!result) {
        return text(`No call hierarchy item at ${shown}:${args.line}:${character + 1} (not a callable symbol or server unsupported).`, {
          path: shown, line: args.line, character, item: null, incoming: [], outgoing: [],
        });
      }
      const lines: string[] = [
        `Call hierarchy for [${result.item.kind}] ${result.item.name} (${result.item.path}:${result.item.line}:${result.item.character + 1}, via ${result.server}):`,
      ];
      if (direction !== 'outgoing') {
        lines.push(`Incoming callers (${result.incoming.length}):`);
        lines.push(...(result.incoming.length
          ? result.incoming.map(call => `- [${call.item.kind}] ${call.item.name} — ${call.item.path}:${call.item.line}:${call.item.character + 1}`)
          : ['- (none)']));
      }
      if (direction !== 'incoming') {
        lines.push(`Outgoing callees (${result.outgoing.length}):`);
        lines.push(...(result.outgoing.length
          ? result.outgoing.map(call => `- [${call.item.kind}] ${call.item.name} — ${call.item.path}:${call.item.line}:${call.item.character + 1}`)
          : ['- (none)']));
      }
      return text(lines.join('\n'), {
        server: result.server,
        item: result.item,
        incoming: result.incoming,
        outgoing: result.outgoing,
      });
    },
  };
}

export function createLspTools(context: ToolContext, options: LspToolsOptions = {}): Tool<any>[] {
  return [
    createLspSymbolsTool(context, options),
    createLspHoverTool(context, options),
    createLspDefinitionTool(context, options),
    createLspReferencesTool(context, options),
    createLspDiagnosticsTool(context, options),
    createLspImplementationTool(context, options),
    createLspRenameTool(context, options),
    createLspCodeActionsTool(context, options),
    createLspCallHierarchyTool(context, options),
  ];
}
