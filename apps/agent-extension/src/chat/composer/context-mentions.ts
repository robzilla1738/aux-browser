// What `@` offers as context beyond tabs and files, and what `/` offers from MCP servers: the working tree's diff, staged
// changes, commits, code symbols, the chat's browser console and network, MCP resources (daemon `code.context*`,
// `code.searchFiles`, `code.file`, `mcp.listResources`, `mcp.readResource`) and MCP prompts (`mcp.listPrompts`,
// `mcp.getPrompt`). Each row gathers its context only when it is chosen, as one file attachment.
import type {Daemon} from '../../platform/daemon.ts';
import {t} from '../../strings/t.ts';
import type {Attachment} from '../messages.ts';
import {textFile} from './attachments.ts';
import type {ContextMentionKind, MenuItem} from './menus.ts';

/** The daemon and the chat a context row reads from; the account is the binding's where the page did not give it. */
export type ContextScope = {daemon: Pick<Daemon, 'query' | 'binding'>; accountId?: number | undefined; sessionId?: string | undefined};
type Gathered = Attachment | {error: string};

export const CONTEXT_CACHE_MS = 5_000;
/** The lines read around a symbol's line, on each side. */
const SYMBOL_CONTEXT_LINES = 40;

async function ask<Reply>(scope: ContextScope, path: string, input: object = {}): Promise<Reply> {
  const accountId = scope.accountId ?? (await scope.daemon.binding()).accountId;
  return (await scope.daemon.query(path, {accountId, ...(scope.sessionId ? {sessionId: scope.sessionId} : {}), ...input})) as Reply;
}

const file = (name: string, text: string): Attachment => textFile(text, `context:${name}:${crypto.randomUUID()}`, name);
const fileName = (text: string) => text.replace(/[\\/:*?"<>|\s]+/g, '-');
const when = (time: unknown) => {
  const at = new Date(time as string | number);
  return Number.isNaN(at.getTime()) ? String(time ?? '') : at.toISOString();
};

/** What a typed `@` query asks for live, and what follows its word: `@commits`, `@commits:fix`, `@symbols:render`, `@mcp:docs`. */
export type ContextQuery = {kind: 'commits' | 'symbols' | 'mcp'; query: string};
export function contextQueryOf(query: string): ContextQuery | undefined {
  const match = /^(commits?|symbols?|sym|mcp)(?:[:/=.-]([\s\S]*))?$/i.exec(query);
  if (!match) return undefined;
  const word = match[1]!.toLowerCase();
  return {kind: word.startsWith('commit') ? 'commits' : word === 'mcp' ? 'mcp' : 'symbols', query: match[2] ?? ''};
}

type DiffReply = {scope: string; files: {path: string; status: string; additions: number; deletions: number}[]; stat: string; diff: string; truncated: boolean};
type Commit = {sha: string; shortSha: string; subject: string; author: string; date: string; relativeDate: string};
type CommitsReply = {branch: string; commits: Commit[]; detail?: {sha: string; message: string; stat: string; diff: string; truncated: boolean}};
type SymbolHit = {name: string; kind?: string; path: string; line: number; character?: number; containerName?: string};
type SearchReply = {files?: {path: string}[]; symbols?: SymbolHit[]};
type FileReply = {path: string; text?: string; binary?: boolean; tooLarge?: boolean; missing?: boolean};
type ConsoleEntry = {id: string; type: string; source: string; text: string; time: unknown; url?: string; line?: number; column?: number; stack?: unknown};
type ConsoleReply = {available: boolean; targetId: string; url: string; entries: ConsoleEntry[]; errorCount: number; warningCount: number};
type NetworkEntry = {requestId: string; method: string; url: string; type: string; status: number; mimeType: string; size: number; ms: number; failed?: string | boolean};
type NetworkReply = {available: boolean; targetId: string; url: string; capturing: boolean; entries: NetworkEntry[]; failedCount: number};
type Resource = {server: string; uri: string; name: string; title?: string; description?: string; mimeType?: string; size?: number};
type ResourceContents = {uri: string; mimeType?: string; text?: string; blob?: string};
type Prompt = {server: string; name: string; title?: string; description?: string; arguments?: {name: string; description?: string; required?: boolean}[]};

async function diffFile(scope: ContextScope, isStaged: boolean): Promise<Gathered> {
  const reply = await ask<DiffReply>(scope, 'code.contextDiff', {scope: isStaged ? 'staged' : 'all'});
  if (!reply.diff.trim()) return {error: isStaged ? t('Nothing is staged.') : t('There are no uncommitted changes.')};
  return file(isStaged ? 'staged-diff.diff' : 'git-diff.diff', [reply.stat, reply.diff].filter(Boolean).join('\n\n'));
}

async function consoleFile(scope: ContextScope): Promise<Gathered> {
  const reply = await ask<ConsoleReply>(scope, 'code.contextConsole');
  if (!reply.available) return {error: t('This chat has no browser tab to read.')};
  if (!reply.entries.length) return {error: t('The browser console is empty.')};
  const place = (entry: ConsoleEntry) => (entry.url ? ` (${[entry.url, entry.line, entry.column].filter(part => part !== undefined).join(':')})` : '');
  const stack = (entry: ConsoleEntry) => (entry.stack ? `\n${typeof entry.stack === 'string' ? entry.stack : JSON.stringify(entry.stack, null, 2)}` : '');
  const lines = reply.entries.map(entry => `${when(entry.time)} [${entry.type}] ${entry.text}${place(entry)}${stack(entry)}`);
  return file('browser-console.log', [`${reply.url} · ${t('{1} errors', reply.errorCount)} · ${t('{1} warnings', reply.warningCount)}`, ...lines].join('\n'));
}

async function networkFile(scope: ContextScope): Promise<Gathered> {
  const reply = await ask<NetworkReply>(scope, 'code.contextNetwork');
  if (!reply.available) return {error: t('This chat has no browser tab to read.')};
  if (!reply.entries.length) return {error: t('No network requests were captured.')};
  const lines = reply.entries.map(entry => {
    const status = typeof entry.failed === 'string' && entry.failed ? `FAILED (${entry.failed})` : entry.failed ? 'FAILED' : entry.status;
    return [entry.method, status, entry.url, entry.type, entry.mimeType, `${entry.size} B`, `${Math.round(entry.ms)} ms`].filter(part => part !== undefined && part !== '').join(' ');
  });
  return file('browser-network.log', [`${reply.url} · ${t('{1} failed', reply.failedCount)}`, ...lines].join('\n'));
}

async function commitFile(scope: ContextScope, commit: Commit): Promise<Gathered> {
  const {detail} = await ask<CommitsReply>(scope, 'code.contextCommits', {sha: commit.sha});
  if (!detail) return {error: t('That commit is no longer in this repository.')};
  return file(`commit-${commit.shortSha}.diff`, [`commit ${detail.sha}`, `Author: ${commit.author}`, `Date: ${commit.date}`, '', detail.message.trim(), '', detail.stat, '', detail.diff].join('\n'));
}

async function symbolFile(scope: ContextScope, symbol: SymbolHit): Promise<Gathered> {
  const reply = await ask<FileReply>(scope, 'code.file', {path: symbol.path});
  if (reply.text === undefined) return {error: reply.missing ? t('{1} no longer exists.', symbol.path) : t('{1} can’t be read as text.', symbol.path)};
  const lines = reply.text.split('\n'), at = Math.max(0, symbol.line - 1);
  const from = Math.max(0, at - SYMBOL_CONTEXT_LINES), to = Math.min(lines.length, at + SYMBOL_CONTEXT_LINES + 1);
  return file(`symbol-${fileName(symbol.name)}.txt`, [`${symbol.path}:${from + 1}-${to}${symbol.kind ? ` (${symbol.kind} ${symbol.name})` : ''}`, '', ...lines.slice(from, to)].join('\n'));
}

async function resourceFile(scope: ContextScope, resource: Resource): Promise<Gathered> {
  const {contents} = await ask<{contents: ResourceContents[]}>(scope, 'mcp.readResource', {server: resource.server, uri: resource.uri});
  const name = fileName(resource.name || resource.uri.split('/').filter(Boolean).at(-1) || 'resource');
  const texts = contents.flatMap(each => (each.text !== undefined ? [each.text] : []));
  if (texts.length) return file(/\.\w+$/.test(name) ? name : `${name}.txt`, texts.join('\n\n'));
  const blob = contents.find(each => each.blob);
  if (!blob?.blob) return {error: t('This resource is empty.')};
  return {id: `context:${name}:${crypto.randomUUID()}`, type: 'file', name, mimeType: blob.mimeType ?? resource.mimeType ?? 'application/octet-stream', data: blob.blob};
}

export type ContextMentions = {
  /** The rows `@` shows as it opens: each gathers its context when chosen, or narrows the list to live rows. */
  quick: readonly MenuItem[];
  commits(query: string): Promise<MenuItem[]>;
  symbols(query: string): Promise<MenuItem[]>;
  /** The connected MCP servers' resources, kept five seconds. */
  resources(): Promise<MenuItem[]>;
};

const gathering = (kind: ContextMentionKind, attach: () => Promise<Gathered>): MenuItem['contextMention'] => ({kind, attach});

/** A chat's context rows (`scope.sessionId` set): what `@` offers besides tabs, files, models and chats. */
export function contextMentions(scope: ContextScope, now: () => number = Date.now): ContextMentions {
  const group = t('Context');
  let kept: {at: number; items: Promise<MenuItem[]>} | undefined;
  return {
    quick: [
      {id: 'context:diff', name: 'diff', group, detail: t('Working tree diff'), contextMention: gathering('diff', () => diffFile(scope, false))},
      {id: 'context:staged', name: 'staged', group, detail: t('Staged diff'), contextMention: gathering('staged', () => diffFile(scope, true))},
      {id: 'context:commits', name: 'commits', group, detail: t('Recent commits'), narrows: 'commits:'},
      {id: 'context:symbols', name: 'symbols', group, detail: t('Code symbols'), narrows: 'symbols:'},
      {id: 'context:console', name: 'console', group, detail: t('Browser console'), contextMention: gathering('console', () => consoleFile(scope))},
      {id: 'context:network', name: 'network', group, detail: t('Browser network'), contextMention: gathering('network', () => networkFile(scope))},
      {id: 'context:mcp', name: 'mcp', group, detail: t('MCP resources'), narrows: 'mcp:'},
    ],
    async commits(query) {
      const {commits} = await ask<CommitsReply>(scope, 'code.contextCommits', {limit: 30, ...(query ? {query} : {})});
      return commits.map(commit => ({
        id: `commit:${commit.sha}`, name: `${commit.shortSha} ${commit.subject}`, group: t('Commits'), detail: [commit.author, commit.relativeDate].filter(Boolean).join(' · '),
        contextMention: gathering('commit', () => commitFile(scope, commit)),
      }));
    },
    async symbols(query) {
      const {symbols = []} = await ask<SearchReply>(scope, 'code.searchFiles', {query: `@${query}`, limit: 30});
      return symbols.map(symbol => ({
        id: `symbol:${symbol.path}:${symbol.line}:${symbol.name}`, name: symbol.name, group: t('Symbols'), detail: [symbol.kind, `${symbol.path}:${symbol.line}`].filter(Boolean).join(' · '),
        contextMention: gathering('symbol', () => symbolFile(scope, symbol)),
      }));
    },
    resources() {
      if (kept && now() - kept.at < CONTEXT_CACHE_MS) return kept.items;
      const items = ask<{resources: Resource[]}>(scope, 'mcp.listResources').then(({resources}) => resources.map(resource => ({
        id: `mcp-resource:${resource.server}:${resource.uri}`, name: resource.title || resource.name, group: t('MCP resources'), detail: `${resource.server} · ${resource.uri}`,
        keywords: `${resource.server} ${resource.name} ${resource.uri} ${resource.description ?? ''}`,
        contextMention: gathering('mcp-resource', () => resourceFile(scope, resource)),
      })), () => []);
      kept = {at: now(), items};
      return items;
    },
  };
}

/** The connected MCP servers' prompts for the `/` list, kept five seconds; a daemon without them lists none. */
export function mcpPromptList(scope: ContextScope, now: () => number = Date.now): () => Promise<MenuItem[]> {
  let kept: {at: number; items: Promise<MenuItem[]>} | undefined;
  return () => {
    if (kept && now() - kept.at < CONTEXT_CACHE_MS) return kept.items;
    const items = ask<{prompts: Prompt[]}>(scope, 'mcp.listPrompts').then(({prompts}) => prompts.map((prompt): MenuItem => ({
      id: `mcp-prompt:${prompt.server}:${prompt.name}`, name: prompt.title || prompt.name, group: t('MCP prompts'),
      detail: [prompt.server, prompt.description].filter(Boolean).join(' · '), keywords: `${prompt.server} ${prompt.name} ${prompt.description ?? ''}`,
      mcpPrompt: {
        ...prompt,
        load: async args => ({text: (await ask<{text: string}>(scope, 'mcp.getPrompt', {server: prompt.server, name: prompt.name, ...(args ? {arguments: args} : {})})).text}),
      },
    })), () => []);
    kept = {at: now(), items};
    return items;
  };
}
