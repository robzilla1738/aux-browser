// The Files editor's services (lsp/editor.ts) for a file on an SSH host: the host's formatter for
// unsaved text, format on save where the Project's own editor settings there ask for it, and the host's language servers
// for the open buffer (diagnostics, hover, definition, references), as the agent's own tools use them there
// (remote-tooling.ts). Nothing is offered where the host has none installed. Every path given here is an absolute path on
// the host inside the folder `root`; the callers check that before calling.
import path from 'node:path';
import {formatOnSaveAsked} from '../lsp/editor.ts';
import type {LspLocation, LspManager} from '../lsp/manager.ts';
import {formatOnHost, formatterOnHost, languageServerOnHost, type HostAccess} from './remote-tooling.ts';

export function createHostEditor(access: HostAccess, lsp: () => LspManager) {
  const relative = (root: string, file: string) => path.posix.relative(root, file);
  const textOf = async (file: string) => {
    try {
      return (await access.read(file)).toString('utf8');
    } catch {
      return null;
    }
  };
  const asks = async (root: string, file: string) => formatOnSaveAsked(...await Promise.all([textOf(path.posix.join(root, '.vscode', 'settings.json')),
    textOf(path.posix.join(root, '.zed', 'settings.json'))]), file);
  return {
    /** What the editor can offer for a file: the host's formatter for it, whether saving formats, and its language server,
     * or the one installed there that couldn't start and why (`languageServerUnavailable`), as lsp/editor.ts answers here. */
    tools: async (root: string, file: string) => {
      const [formatter, formatOnSave, installed, languageServerUnavailable] = await Promise.all([formatterOnHost(access, file, root), asks(root, file),
        languageServerOnHost(access, root, file), lsp().unavailable(root, relative(root, file))]);
      return {formatter: formatter?.id ?? null, formatOnSave, languageServer: languageServerUnavailable ? null : installed,
        ...languageServerUnavailable ? {languageServerUnavailable} : {}};
    },
    format: async (root: string, file: string, text: string) => {
      const result = await formatOnHost(access, file, text, {root, buffer: true});
      return {text: result.content, formatter: result.formatter ?? null, changed: result.content !== text};
    },
    /** The text to save: formatted first when the Project asks for it. */
    formatOnSave: async (root: string, file: string, text: string) => {
      if (!await asks(root, file)) return {text, formatter: null};
      const result = await formatOnHost(access, file, text, {root, buffer: true});
      return {text: result.content, formatter: result.formatted ? result.formatter ?? null : null};
    },
    /** The buffer's diagnostics; with no server, `unavailable` is the one installed that couldn't start and why, if any. */
    diagnostics: async (root: string, file: string, text: string) => {
      const answer = await lsp().diagnoseText(root, relative(root, file), text);
      if (answer) return answer;
      const unavailable = await lsp().unavailable(root, relative(root, file));
      return {server: null, fresh: true, diagnostics: [], ...unavailable ? {unavailable} : {}};
    },
    hover: async (root: string, file: string, text: string, line: number, character: number) =>
      ({contents: (await lsp().hover(root, relative(root, file), line, character, {text}))?.contents ?? null}),
    definition: async (root: string, file: string, text: string, line: number, character: number) =>
      (await lsp().definition(root, relative(root, file), line, character, {text})) ?? {server: null, locations: [] as LspLocation[]},
    references: async (root: string, file: string, text: string, line: number, character: number) => {
      const answer = await lsp().references(root, relative(root, file), line, character, {text});
      if (!answer) return {server: null, locations: []};
      // The open file's rows read its buffer, the others each file as it is on the host (read once).
      const texts = new Map<string, Promise<string[] | null>>([[file, Promise.resolve(text.split('\n'))]]);
      const lines = (other: string) => texts.get(other) ?? texts.set(other, textOf(other).then(read => read?.split('\n') ?? null)).get(other)!;
      return {server: answer.server, locations: await Promise.all(answer.locations.map(async place =>
        ({...place, text: ((await lines(place.absolutePath))?.[place.line - 1] ?? '').trim().slice(0, 240)})))};
    },
  };
}

export type HostEditor = ReturnType<typeof createHostEditor>;
