// The Files editor's services for the `code` namespace: the Project's formatter for unsaved text, format on
// save where the Project's editor settings ask for it, the language servers the agent already runs for the open buffer
// (diagnostics, hover, definition, references), and the problems a turn introduced. Every path given here is an absolute
// path inside the chat's repository; code.mjs checks that before calling.
import {readFileSync} from 'node:fs';
import path from 'node:path';
import {formatterFor, formatText} from '../formatter/index.ts';
import {BUILTIN_LSP_SERVERS, getLspManager, type LspFileDiagnostic, type LspLocation, type LspManager} from './manager.ts';

/** A problem as the Changes tab shows it: errors and warnings only. */
export type TurnProblem = Pick<LspFileDiagnostic, 'severity' | 'line' | 'character' | 'endLine' | 'endCharacter' | 'message' | 'source' | 'code'>;

const problemKey = (item: LspFileDiagnostic) => `${item.severity}\0${item.code ?? ''}\0${item.message}`;

/** What `after` has that `before` didn't: matched by severity, code and message (never by line, which a turn moves), as
 * many times as each was there before. Errors and warnings only. */
export function introducedProblems(before: readonly LspFileDiagnostic[], after: readonly LspFileDiagnostic[]): TurnProblem[] {
  const left = new Map<string, number>();
  for (const item of before) left.set(problemKey(item), (left.get(problemKey(item)) ?? 0) + 1);
  return after.filter(item => {
    if (item.severity !== 'error' && item.severity !== 'warning') return false;
    const count = left.get(problemKey(item)) ?? 0;
    if (count) left.set(problemKey(item), count - 1);
    return !count;
  });
}

/** JSON with comments and trailing commas (VS Code's and Zed's settings), as data; null when it doesn't parse. */
export function parseJsonc(text: string): unknown {
  let out = '';
  for (let at = 0; at < text.length; at++) {
    const char = text[at]!;
    if (char === '"') {
      const start = at;
      for (at++; at < text.length && text[at] !== '"'; at++) if (text[at] === '\\') at++;
      out += text.slice(start, at + 1);
    } else if (char === '/' && text[at + 1] === '/') {
      while (at < text.length && text[at] !== '\n') at++;
      out += '\n';
    } else if (char === '/' && text[at + 1] === '*') {
      at = text.indexOf('*/', at + 2);
      if (at < 0) break;
      at++;
    } else if (char === ',' && /^(?:\s|\/\/[^\n]*\n|\/\*[\s\S]*?\*\/)*[}\]]/.test(text.slice(at + 1))) {
      continue;
    } else out += char;
  }
  try {
    return JSON.parse(out);
  } catch {
    return null;
  }
}

// VS Code's language ids, for its `[language]` settings blocks.
const LANGUAGE_IDS: Readonly<Record<string, string>> = {
  ...Object.assign({}, ...BUILTIN_LSP_SERVERS.map(spec => spec.languageIds)),
  '.json': 'json', '.jsonc': 'jsonc', '.css': 'css', '.scss': 'scss', '.html': 'html', '.md': 'markdown', '.yaml': 'yaml', '.yml': 'yaml',
  '.sh': 'shellscript', '.toml': 'toml', '.lua': 'lua', '.zig': 'zig', '.dart': 'dart', '.ex': 'elixir', '.exs': 'elixir',
};

const settingsIn = (text: string | null): Record<string, unknown> => {
  const value = text === null ? null : parseJsonc(text);
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
};
const textOf = (file: string) => {
  try {
    return readFileSync(file, 'utf8');
  } catch {
    return null;
  }
};

/** Whether a Project's editor settings ask for formatting a file on save, from the texts of its `.vscode/settings.json` and
 * `.zed/settings.json` (null where there is none; read here or on an SSH host): VS Code's `editor.formatOnSave` (for the
 * file's language first), or Zed's `format_on_save`. Nothing else turns it on. */
export function formatOnSaveAsked(vscodeText: string | null, zedText: string | null, absFile: string): boolean {
  const vscode = settingsIn(vscodeText);
  const language = vscode[`[${LANGUAGE_IDS[path.extname(absFile).toLowerCase()] ?? ''}]`] as Record<string, unknown> | undefined;
  const asked = language?.['editor.formatOnSave'] ?? vscode['editor.formatOnSave'];
  if (typeof asked === 'boolean') return asked;
  return settingsIn(zedText).format_on_save === 'on';
}

/** Whether the Project's own editor settings here ask for formatting on save (`formatOnSaveAsked`). */
export const asksFormatOnSave = (root: string, absFile: string): boolean =>
  formatOnSaveAsked(textOf(path.join(root, '.vscode', 'settings.json')), textOf(path.join(root, '.zed', 'settings.json')), absFile);

type Blob = {text: string | null};
type ChangedFile = {path: string; from?: string; status: string; added: number | null};

/** One line of a file, for a reference's row: trimmed, and cut where a row can't show more. */
const lineOf = (texts: Map<string, string[] | null>, file: string, line: number) => {
  if (!texts.has(file)) {
    try {
      texts.set(file, readFileSync(file, 'utf8').split('\n'));
    } catch {
      texts.set(file, null);
    }
  }
  return (texts.get(file)?.[line - 1] ?? '').trim().slice(0, 240);
};

export function createEditorServices(lsp: LspManager = getLspManager()) {
  // A turn's problems, kept per comparison (the turn's checkpoint and the working tree's snapshot): asked again only when
  // either moves.
  const problems = new Map<string, Promise<{files: {path: string; problems: TurnProblem[]}[]}>>();
  const relative = (root: string, absFile: string) => path.relative(root, absFile).split(path.sep).join('/');
  return {
    /** What the editor can offer for a file: its formatter, whether saving formats, and its language server, or the one
     * installed for it that couldn't start and why (`languageServerUnavailable`). */
    tools: async (root: string, absFile: string) => {
      const file = relative(root, absFile);
      const [formatter, languageServer, languageServerUnavailable] = await Promise.all([formatterFor(absFile, root), lsp.serverFor(root, file), lsp.unavailable(root, file)]);
      return {formatter, formatOnSave: asksFormatOnSave(root, absFile), languageServer, ...languageServerUnavailable ? {languageServerUnavailable} : {}};
    },
    /** The text through the Project's formatter; a formatter that couldn't format it is the error the editor shows. */
    format: async (root: string, absFile: string, text: string) => {
      const result = await formatText(absFile, text, {workspaceRoot: root});
      if (result.error) throw new Error(result.error);
      return {text: result.content, formatter: result.formatter ?? null, changed: result.changed};
    },
    /** The text to save: formatted first when the Project asks for it. A formatter that couldn't format it leaves the text
     * as it is, saved, with `formatError` for the editor to show. */
    formatOnSave: async (root: string, absFile: string, text: string) => {
      if (!asksFormatOnSave(root, absFile)) return {text, formatter: null};
      const result = await formatText(absFile, text, {workspaceRoot: root});
      return {text: result.content, formatter: result.formatted ? result.formatter ?? null : null, ...result.error ? {formatError: result.error} : {}};
    },
    /** The buffer's diagnostics; with no server, `unavailable` is the one installed that couldn't start and why, if any. */
    diagnostics: async (root: string, absFile: string, text: string) => {
      const file = relative(root, absFile), answer = await lsp.diagnoseText(root, file, text);
      if (answer) return answer;
      const unavailable = await lsp.unavailable(root, file);
      return {server: null, fresh: true, diagnostics: [], ...unavailable ? {unavailable} : {}};
    },
    hover: async (root: string, absFile: string, text: string, line: number, character: number) =>
      ({contents: (await lsp.hover(root, relative(root, absFile), line, character, {text}))?.contents ?? null}),
    definition: async (root: string, absFile: string, text: string, line: number, character: number) =>
      (await lsp.definition(root, relative(root, absFile), line, character, {text})) ?? {server: null, locations: [] as LspLocation[]},
    references: async (root: string, absFile: string, text: string, line: number, character: number) => {
      const answer = await lsp.references(root, relative(root, absFile), line, character, {text});
      if (!answer) return {server: null, locations: []};
      // The open file's rows read its buffer, the others what is on disk.
      const texts = new Map<string, string[] | null>([[absFile, text.split('\n')]]);
      return {server: answer.server, locations: answer.locations.map(place => ({...place, text: lineOf(texts, place.absolutePath, place.line)}))};
    },
    /** The errors and warnings a turn's changes brought into each changed file (its text now against its text when the
     * turn started), for files a language server here handles. */
    turnProblems(root: string, comparison: {from: string; to: string; files: readonly ChangedFile[]}, read: (specs: string[]) => Promise<Blob[]>) {
      const key = `${root}\0${comparison.from}\0${comparison.to}`;
      let answer = problems.get(key);
      if (!answer) {
        answer = (async () => {
          const served = await Promise.all(comparison.files.map(async file => file.status !== 'deleted' && file.added !== null && !!await lsp.serverFor(root, file.path)));
          const files = comparison.files.filter((_, index) => served[index]);
          const blobs = await read(files.flatMap(file => [`${comparison.from}:${file.from ?? file.path}`, `${comparison.to}:${file.path}`]));
          const versions = files.flatMap((file, index) => {
            const after = blobs[index * 2 + 1]?.text;
            return typeof after === 'string' ? [{path: file.path, before: file.status === 'added' ? null : blobs[index * 2]?.text ?? null, after}] : [];
          });
          const diagnosed = await lsp.diagnoseVersions(root, versions);
          return {files: versions.flatMap(({path: file}) => {
            const found = diagnosed.get(file), introduced = found ? introducedProblems(found.before, found.after) : [];
            return introduced.length ? [{path: file, problems: introduced}] : [];
          })};
        })();
        problems.set(key, answer);
        answer.catch(() => problems.delete(key));
        while (problems.size > 16) problems.delete(problems.keys().next().value!);
      }
      return answer;
    },
  };
}

export type EditorServices = ReturnType<typeof createEditorServices>;
