import type {Daemon} from '../platform/daemon.ts';
import {ago} from '../settings/pages/shared.ts';
import {plainMessage} from '../settings/toasts.ts';
import {t, uiLanguage} from '../strings/t.ts';
import {toolName, type ContinueRequest, type ToolId} from './tools.ts';
export {CONTINUE_EVENT, continueAddress, continueInTerminal, isTool, openContinueInAux, TERMINAL_EVENT, TOOL_IDS, TOOLS, toolName, toolOfProvider, type ContinueRequest, type ToolId} from './tools.ts';

// ---- The contract (common.md, "The Continue in Aux contract")

export type ToolSummary = {tool: ToolId; label: string; sessions: number; folders: number; error?: {reason: string}};
export type Folder = {key: string; path: string; name: string; worktrees: string[]; counts: Partial<Record<ToolId, number>>; total: number; lastActive: number; projectId?: string};
export type Scan = {state: 'ready' | 'scanning'; isolated?: boolean; tools: ToolSummary[]; folders: Folder[]};
export type SessionState = 'none' | 'inAux' | 'openElsewhere' | 'running';
export type NativeSession = {
  key: string;
  tool: ToolId;
  nativeId: string;
  title: string;
  firstPrompt?: string;
  cwd: string;
  folderKey: string;
  branch?: string;
  created: number;
  lastActive: number;
  turns: number;
  model?: string;
  via?: 't3';
  login?: string;
  state: SessionState;
  holder?: string;
  chatId?: string;
};
export type SessionPage = {sessions: NativeSession[]; cursor?: string};
export type ContinueMode = 'same' | 'copy' | 'follow';
export type ContinueWith = {provider: string; modelId: string};
export type Continued = {chats: {key: string; chatId: string; title: string}[]; failed: {key: string; reason: string}[]};
export type ResumeCommand = {tool: ToolId; nativeId: string; cwd: string; command: string};
export type SetupItem = {id: string; tool: ToolId; label: string; detail?: string; already: boolean};
export type SetupScan = {mcpServers: SetupItem[]; logins: SetupItem[]; t3Projects: SetupItem[]; providerKeys: SetupItem[]};
export type SetupResult = {imported: string[]; failed: {id: string; reason: string}[]};
/** A dropped session file: its path where the page knows it, else its bytes (an extension page is never told a dropped file's
 * path), which the daemon reads as it would the file. */
export type SessionFile = {path: string} | {file: {name: string; base64: string}};

/** The daemon's change notification on its event bus. */
export const CHANGED_EVENT = 'nativeSessions.changed';

export type NativeSessions = ReturnType<typeof nativeSessions>;
/** The namespace's procedures for one account. */
export function nativeSessions(daemon: Daemon, accountId: number) {
  const query = <Reply,>(path: string, input: object = {}, signal?: AbortSignal) => daemon.query(`nativeSessions.${path}`, {accountId, ...input}, signal) as Promise<Reply>;
  const mutate = <Reply,>(path: string, input: object) => daemon.mutate(`nativeSessions.${path}`, {accountId, ...input}) as Promise<Reply>;
  return {
    scan: (refresh = false, signal?: AbortSignal) => query<Scan>('scan', refresh ? {refresh} : {}, signal),
    list: (input: {folder?: string; tool?: ToolId; query?: string; cursor?: string; limit?: number}, signal?: AbortSignal) =>
      query<SessionPage>('list', Object.fromEntries(Object.entries(input).filter(([, value]) => value !== undefined && value !== '')), signal),
    read: (key: string, cursor?: string, signal?: AbortSignal) => query<{messages: unknown[]; cursor?: string; total: number}>('read', {key, ...(cursor ? {cursor} : {})}, signal),
    continue: (keys: readonly string[], mode: ContinueMode, model?: ContinueWith) => mutate<Continued>('continue', {keys, mode, ...(model ? {with: model} : {})}),
    handBack: (chatId: string, open: 'none' | 'terminal' | 'app' = 'none') => mutate<ResumeCommand>('handBack', {chatId, open}),
    resumeCommand: (chatId: string) => query<ResumeCommand>('resumeCommand', {chatId}),
    setup: () => query<SetupScan>('setup'),
    importSetup: (ids: readonly string[]) => mutate<SetupResult>('importSetup', {ids}),
    importFile: (file: SessionFile) => mutate<Continued>('importFile', file),
  };
}

// ---- The ways in (plan 1.2): the events and the address are in tools.ts, which a page's first paint can carry.

/** The sheet an address asks for (`continue=1` and what goes with it), if it asks for one. */
export function continueRequestOf(hash: string): ContinueRequest | undefined {
  const params = new URLSearchParams(hash.split('?')[1] ?? '');
  if (params.get('continue') !== '1') return undefined;
  const value = (name: string) => params.get(name) || undefined;
  return Object.fromEntries((['folder', 'tool', 'session'] as const).flatMap(name => (value(name) ? [[name, value(name)]] : []))) as ContinueRequest;
}
/** The address without the sheet's part, once the sheet closes. */
export function withoutContinue(hash: string): string {
  const [path = '', query = ''] = hash.replace(/^#/, '').split('?');
  const params = new URLSearchParams(query);
  for (const name of ['continue', 'folder', 'tool', 'session']) params.delete(name);
  return params.size ? `${path}?${params}` : path;
}

/** A web page's drop the browser holds for this page (`drop=`, aux_dropped_session.cc): its token, never a file. The browser
 * gives it once, so the page drops it from the address at once (withoutDrop) and takes the files (takeDropped). */
export function droppedOf(hash: string): string | undefined {
  const token = new URLSearchParams(hash.split('?')[1] ?? '').get('drop') ?? '';
  return /^[0-9A-F]{32}$/.test(token) ? token : undefined;
}
export function withoutDrop(hash: string): string {
  const [path = '', query = ''] = hash.replace(/^#/, '').split('?');
  const params = new URLSearchParams(query);
  params.delete('drop');
  return params.size ? `${path}?${params}` : path;
}
/** The paths of a drop's session files, taken from the browser by its token through Aux's private API
 * (auxBrowserPreferences.takeDroppedSessions): good once, for a minute. None for any other token, or where the browser can't. */
export async function takeDropped(take: ((token: string) => Promise<unknown>) | undefined, token: string): Promise<string[]> {
  if (!take || !/^[0-9A-F]{32}$/.test(token)) return [];
  const paths = await take(token).catch(() => []);
  return Array.isArray(paths) ? paths.filter((path): path is string => typeof path === 'string' && path.startsWith('/')) : [];
}

// ---- The sheet's rules

/** The folders in the sheet's order: the current Project's first, then the most lately used. */
export const orderedFolders = (folders: readonly Folder[], projectId?: string | null): Folder[] =>
  [...folders].sort((a, b) => Number(!!projectId && b.projectId === projectId) - Number(!!projectId && a.projectId === projectId) || b.lastActive - a.lastActive);

/** The folder a request names, by its key, its path or one of its worktrees. */
export const folderFor = (folders: readonly Folder[], named: string | undefined): Folder | undefined =>
  named === undefined ? undefined : folders.find(folder => folder.key === named || folder.path === named || folder.worktrees.includes(named));

/** The tools that used a folder, most sessions first. */
export const folderTools = (folder: Folder): ToolId[] =>
  (Object.entries(folder.counts) as [ToolId, number][]).filter(([, count]) => count > 0).sort((a, b) => b[1] - a[1]).map(([tool]) => tool);

/** Whether a session is held by its tool right now: Continue offers Follow or Copy for it (plan 1.3), never refuses it. */
export const isHeldElsewhere = (session: Pick<NativeSession, 'state'>): boolean => session.state === 'openElsewhere' || session.state === 'running';

/** The calls Continue makes: the chosen sessions in the mode chosen, except the ones their tool still holds, which follow it
 * (Aux shows them live and takes over when the tool lets go) unless they were set to be copied. Copy instead copies all. */
export function continueBatches(chosen: readonly NativeSession[], mode: 'same' | 'copy', held: ReadonlyMap<string, 'follow' | 'copy'>): {mode: ContinueMode; keys: string[]}[] {
  const modeOf = (session: NativeSession): ContinueMode => (mode === 'copy' ? 'copy' : isHeldElsewhere(session) ? held.get(session.key) ?? 'follow' : 'same');
  const batches = new Map<ContinueMode, string[]>();
  for (const session of chosen) batches.set(modeOf(session), [...(batches.get(modeOf(session)) ?? []), session.key]);
  return [...batches].map(([each, keys]) => ({mode: each, keys}));
}
/** The answers of several calls as one. */
export const joined = (answers: readonly Continued[]): Continued => ({chats: answers.flatMap(each => each.chats), failed: answers.flatMap(each => each.failed)});

/** What the person is told once Continue is done: the one chat opens in place of a toast where `opensOne` (a page that
 * shows chats), else a toast says how many continued, with Show for the Chats page. */
export function outcome(result: Continued, opensOne = true): {opens?: string; toast?: {kind: 'success' | 'error'; title: string; description?: string; showsChats: boolean}} {
  const [one] = result.chats, failed = result.failed.length, count = result.chats.length;
  if (count === 1 && !failed && opensOne) return {opens: one!.chatId};
  if (!failed) return {toast: {kind: 'success', title: count === 1 ? t('1 session continued in Aux') : t('{1} sessions continued in Aux', count), showsChats: true}};
  const description = plainMessage(new Error(result.failed[0]!.reason), '') || undefined;
  if (!count) return {toast: {kind: 'error', title: failed === 1 ? t('The session couldn’t continue in Aux') : t('{1} sessions couldn’t continue in Aux', failed), ...(description ? {description} : {}), showsChats: false}};
  return {toast: {kind: 'error', title: t('{1} of {2} sessions continued in Aux', count, count + failed), ...(description ? {description} : {}), showsChats: true}};
}

/** The button: "Continue 3 sessions", or "Copy 3 sessions" when the originals stay as they were; with none chosen it acts on
 * the session previewed. */
export function primaryLabel(count: number, mode: 'same' | 'copy'): string {
  if (mode === 'copy') return count === 0 ? t('Copy this session') : count === 1 ? t('Copy 1 session') : t('Copy {1} sessions', count);
  return count === 0 ? t('Continue this session') : count === 1 ? t('Continue 1 session') : t('Continue {1} sessions', count);
}

const number = (count: number) => new Intl.NumberFormat(uiLanguage()).format(count);
export const sessionCount = (count: number): string => (count === 1 ? t('1 session') : t('{1} sessions', number(count)));
export const turnCount = (count: number): string => (count === 1 ? t('1 turn') : t('{1} turns', number(count)));
/** "Claude Code · 141 sessions in 69 folders", as setup lists each tool. */
export const toolLine = (tool: ToolSummary): string =>
  tool.folders === 1 ? t('{1} in 1 folder', sessionCount(tool.sessions)) : t('{1} in {2} folders', sessionCount(tool.sessions), number(tool.folders));

/** A row's second line: its branch, when it was last used, its turns and its model. */
export const sessionDetails = (session: NativeSession, now: number): string[] =>
  [session.branch, ago(new Date(session.lastActive).toISOString(), now), turnCount(session.turns), session.model].filter((part): part is string => !!part);

/** What a row says at its right, or nothing: In Aux, Open in Codex, Running. */
export function stateLabel(session: NativeSession): string | undefined {
  if (session.state === 'inAux') return t('In Aux');
  if (session.state === 'running') return t('Running');
  if (session.state === 'openElsewhere') return t('Open in {1}', session.holder || toolName(session.tool));
  return undefined;
}

/** A session's title, or its first prompt, or its id. */
export const sessionTitle = (session: Pick<NativeSession, 'title' | 'firstPrompt' | 'nativeId'>): string => session.title.trim() || session.firstPrompt?.trim() || session.nativeId;

/** "Nov 14", or with its year when it is not this year's: the date in the transcript's "Continued from" row. */
export function shortDate(at: number, now = Date.now()): string {
  const date = new Date(at);
  return new Intl.DateTimeFormat(uiLanguage(), {month: 'short', day: 'numeric', ...(date.getFullYear() === new Date(now).getFullYear() ? {} : {year: 'numeric'})}).format(date);
}

/** A file that may be a session another tool wrote: a Claude Code transcript or a Codex rollout (`.jsonl`, `.jsonl.zst`),
 * or an `opencode session export` (`.json`). Which tool wrote it is the daemon's to read. */
export const isSessionFile = (name: string): boolean => /\.(jsonl|jsonl\.zst|json)$/i.test(name);
