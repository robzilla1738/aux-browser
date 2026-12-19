import {mkdir, readFile} from 'node:fs/promises';
import path from 'node:path';
import {forgetSubjects, subjects} from '../../../../vendor/aux-daemon/memory/files.mjs';
import {rank, recallBudget} from '../../../../vendor/aux-daemon/memory/recall.mjs';
import {SPACES_DIR} from '../../../../vendor/aux-daemon/memory/spaces.mjs';
import {createMemoryFilesStore} from '../aux-modules.ts';
import type {Bindings} from '../bindings.ts';
import type {Daemon} from '../daemon.ts';
import * as memoryFiles from '../services/memory-files.ts';
import {text, type ToolResult} from '../tools/common.ts';
import {memoryCuration} from './curation.ts';
import {memoryManager, MemorySearchUnavailableError} from './index.ts';
import {memorySeedSettled} from './prepare.ts';
import {applyMemoryEdits, historyLines, listPages, sliceLines, toMemoryRelative} from './tool-helpers.ts';

export const NO_MATCH = 'No matching memories found in `memory/`.';
export const SKIPPED = 'The memory index is still getting ready, so this lookup could not run. Briefly mention that and continue the task. Skip further memory searches for this turn. If you need an essential fact, ask the user.';
export const NO_SPACE = "Aux can't tell yet which Space this chat is in, so it has no memory to use here. Carry on without it; memory will be available once the Space is known.";

/** Pages Aux maintains itself: read-only to `memory_write` (the Context Awareness day pages). */
export const isManagedPage = memoryFiles.isContextAwarenessMemoryPath;

type Session = {id: string; title?: string; trigger?: {type?: string} | null; [key: string]: unknown};
type Result = ToolResult & {isError?: boolean};
interface MemoryTool {name: string; label: string; description: string; parameters: never; execute(toolCallId: string, input: Record<string, unknown>): Promise<Result>}

/**
 * The three tools for one chat. `permit` is the chat's file check (a write to a memory page is a file write); `session`
 * reads the chat's row as it is now.
 */
export async function memoryTools(daemon: Daemon, bindings: Bindings, {accountId, session, permit}: {accountId: number; session(): Session; permit(mode: 'write', absolute: string): void}) {
  const curation: {
    toolScope(context: object): Promise<{scope: {prefix: string; home?: boolean; closed?: boolean}; root: string}>;
    search(accountId: number, accountRoot: string, scope: object, options: object): Promise<{path: string; line: number; lineEnd?: number; title: string; date?: string; excerpt: string}[]>;
  } = await memoryCuration(daemon, bindings);
  const files = memoryFiles.createMemoryFiles({controlHome: daemon.config.controlHome, taskHome: daemon.config.taskHome, boundary: daemon.boundary});
  const store: {
    writeMemoryPage(accountRoot: string, page: string, update: (current: string | null) => string | undefined, history: object): Promise<{change?: {status: string; addedLines: number; removedLines: number}} | undefined>;
  } = createMemoryFilesStore({stores: {memoryFiles: {...memoryFiles, ...files}}});
  const accountRoot = daemon.data.paths.accountTaskRoot(accountId), manager = memoryManager(daemon).forAccount(accountId);
  const context = () => ({accountId, accountRoot, session: session()});
  const hidden = () => {
    const chat = session();
    return chat.trigger?.type === 'onboarding';
  };
  /** The chat's own Space's folder, made if this is the first thing kept there. */
  const own = async () => {
    const found = await curation.toolScope(context());
    if (found.scope.closed) throw new Error(NO_SPACE);
    if (!found.scope.home) await mkdir(found.root, {recursive: true});
    return found;
  };
  /** Other Spaces' memory is under `spaces/` in the home Space's folder; it is not this chat's to see. */
  const elsewhere = (scope: {home?: boolean}, relative: string) => !!scope.home && (relative === SPACES_DIR || relative.startsWith(`${SPACES_DIR}/`));
  const tool = (name: string, label: string, execute: MemoryTool['execute']): MemoryTool => ({name, label, description: '', parameters: undefined as never, execute});

  return {
    memory_search: tool('memory_search', 'Memory search', async (_id, input) => {
      if (hidden()) return text(NO_MATCH, {results: []});
      const {queries: rawQueries, max_results: maxResults = 5, from, to} = input as {queries: string[]; max_results?: number; from?: string; to?: string};
      const seenQueries = new Set<string>();
      const queries = (Array.isArray(rawQueries) ? rawQueries : []).map(query => String(query).trim()).filter(query => {
        const key = query.toLowerCase();
        if (!key || seenQueries.has(key)) return false;
        seenQueries.add(key);
        return true;
      });
      if (!queries.length) return text(NO_MATCH, {results: []});
      const range = from || to ? {from, to} : undefined, skipped = text(SKIPPED, {results: [], skipped: 'indexing'});
      const {scope, root} = await curation.toolScope(context());
      if (scope.closed) return text(NO_SPACE, {results: []});
      let results;
      try {
        // The index answers while it builds: what it already holds is found. Only an empty answer from an index still being
        // built says the lookup could not run, since the page may not be in it yet.
        results = (await curation.search(accountId, accountRoot, scope, {queries, maxResults, range, excludeContextAwareness: true})).filter(result => !isManagedPage(result.path));
        if (!results.length && manager.indexing) return skipped;
      } catch (error) {
        if (!(error instanceof MemorySearchUnavailableError)) throw error;
        return {...text(`Memory search is unavailable: ${error.message}`, {results: [], unavailable: {message: error.message}}), isError: true};
      }
      const known = await subjects(root).catch(() => []);
      const windowTokens = (session().contextWindow as {totalTokens?: number} | undefined)?.totalTokens;
      const ranked = (rank(results as never, {queries: queries as never, root, subjects: known as never, maxResults, budget: recallBudget(windowTokens)}) as {page?: unknown; section?: unknown; confirmed?: boolean; path: string; line: number; lineEnd?: number; title: string; date?: string; excerpt: string}[])
        .map(({page: _page, section: _section, confirmed, ...result}) => (confirmed ? {...result, confirmed} : result));
      const shown = ranked.map((result, index) => `${index + 1}. ${path.relative(root, result.path).split(path.sep).join('/')}#L${result.line}${result.lineEnd !== undefined && result.lineEnd > result.line ? `-L${result.lineEnd}` : ''} — ${result.title}${result.date ? ` (${result.date})` : range ? ' (undated)' : ''}${'confirmed' in result && result.confirmed ? ' [confirmed by the user]' : ''}\n${result.excerpt}`);
      return text(shown.join('\n\n') || NO_MATCH, {results: ranked});
    }),
    memory_read: tool('memory_read', 'Memory read', async (_id, input) => {
      const {scope, root} = await own(), given = String(input.path ?? ''), relative = given.trim() ? toMemoryRelative(root, given) : '';
      const notFound = () => text(`Not found: ${relative}`);
      if (elsewhere(scope, relative) || isManagedPage(scope.prefix + relative)) return notFound();
      if (!relative.toLowerCase().endsWith('.md')) {
        const listing = await listPages(path.join(root, relative), relative);
        return text(scope.home ? listing.split('\n').filter(line => !line.startsWith(`${SPACES_DIR}/`)).join('\n') || `No memory pages under ${relative || '/'}.` : listing);
      }
      const body = await readFile(path.join(root, relative), 'utf8').catch(() => null);
      if (body === null) return notFound();
      if (!body) return text(`${relative} is empty.`);
      // Lines are numbered as the file is, as memory_search's are, so a search hit's line and a read's "Continue with offset
      // N" both point at the same line; History's lines are counted but left out unless asked for.
      return text(sliceLines(body, input.offset as number | undefined, input.limit as number | undefined, input.history ? undefined : historyLines(body)));
    }),
    memory_write: tool('memory_write', 'Memory write', async (_id, input) => {
      const {append, edits, content} = input as {append?: string; edits?: {oldText: string; newText: string}[]; content?: string};
      if ([append, edits, content].filter(value => value !== undefined).length !== 1) throw new Error('Provide exactly one of append, edits, or content.');
      const {scope, root} = await own(), relative = toMemoryRelative(root, String(input.path ?? ''));
      if (!relative.endsWith('.md')) throw new Error('Memory pages must be .md files.');
      if (elsewhere(scope, relative)) throw new Error("That folder is another Space's memory.");
      if (isManagedPage(scope.prefix + relative)) throw new Error('Context Awareness pages are managed by Aux.');
      permit('write', path.join(root, relative));
      const chat = session();
      const {change} = await store.writeMemoryPage(accountRoot, scope.prefix + relative, current => {
        if (content !== undefined) return content;
        if (edits !== undefined) {
          if (current === null) throw new Error(`Not found: ${relative}`);
          return applyMemoryEdits(current, edits);
        }
        const day = /^episodic\/(\d{4}-\d{2}-\d{2})\.md$/.exec(relative)?.[1], base = current?.trim() ? current : day ? `# ${day}\n\n` : '';
        return `${base.replace(/\n*$/, base ? '\n\n' : '')}${String(append).trim()}\n`;
      }, {trigger: 'agent', sessionId: chat.id, sessionTitle: chat.title}) ?? {};
      if (change) forgetSubjects(root);
      return text(change ? `${change.status} ${relative} (+${change.addedLines} -${change.removedLines})` : `No change: ${relative}`);
    }),
  };
}

const NAMES = [['memory_search', 'Memory search'], ['memory_read', 'Memory read'], ['memory_write', 'Memory write']] as const;
/** The three tools for the toolset, made at once: each loads the memory tools with its first call (and again after a
 * failed load). `permit` is the toolset's file check. */
export function chatMemoryTools(daemon: Daemon, bindings: Bindings | (() => Promise<Bindings>), chat: {accountId: number; session(): Session}) {
  return (permit: (mode: 'write', absolute: string) => void): Record<string, MemoryTool> => {
    let made: ReturnType<typeof memoryTools> | undefined;
    const load = () => made ??= (async () => memoryTools(daemon, typeof bindings === 'function' ? await bindings() : bindings, {...chat, permit}))().catch(error => {
      made = undefined;
      throw error;
    });
    return Object.fromEntries(NAMES.map(([name, label]) => [name, {name, label, description: '', parameters: undefined as never,
      // The bundled memory first (prepare.ts): a call made while it is prepared waits; a failed seed is the tool's error.
      execute: async (toolCallId: string, input: Record<string, unknown>) => {
        await memorySeedSettled(daemon);
        return (await load())[name].execute(toolCallId, input);
      }}]));
  };
}
