/* See THIRD_PARTY.md for applicable source credits. */
import {createHash} from 'node:crypto';
import {existsSync, statSync} from 'node:fs';
import {mkdir, mkdtemp, readdir, rm, writeFile} from 'node:fs/promises';
import {homedir} from 'node:os';
import path from 'node:path';
import {TRPCError} from '@trpc/server';
import {z} from 'zod';
import {createProjectStore} from '../aux-modules.ts';
import type {Bindings} from '../bindings.ts';
import {sql} from 'drizzle-orm';
import type {ChatSpace} from '../chat-space.ts';
import type {Daemon} from '../daemon.ts';
import {chatContext} from '../data/chat-store.ts';
import {convertToLlm} from '../engine/convert.ts';
import {capture} from '../launch.ts';
import type {Core} from '../trpc/core.ts';
import type {ProcedureRecord} from '../trpc/placeholders.ts';
import {chatSyncStore, chats, loadedAgentServer, type ChatRow} from './chat-stores.ts';
import {providerCli} from './models.ts';
import {seedContext} from '../native-sessions/seed.ts';
import {followDelta, followQueue} from '../native-sessions/follow.ts';
import {ensureProjectForFolder, projectHolding} from './project-for-folder.ts';

export const NEEDS_BINDINGS = true;

type Message = Record<string, unknown> & {role: string; timestamp: number};
type Turn = {mark?: string; at: number; rows: Message[]};
type Entry = {nativeId: string; title?: string; cwd?: string; created?: number; lastActive?: number; model?: string; path?: string; sig?: string; data?: Record<string, unknown>};
type Store = {id: string; root: string; login?: string; loginId?: string; env?: Record<string, string>};
type Row = {key: string; tool: string; nativeId: string; title: string; firstPrompt?: string; cwd: string; folderKey: string; root: string; branch?: string;
  created: number; lastActive: number; turns: number; model?: string; via?: 't3'; login?: string; label: string; storeId: string; threadId?: string; runsOn?: string};
type Read = {turns: Turn[]; cwd?: string; entry: Entry; store: Store; tool: string; reader: {tool: string; provider?: string}};
type Catalog = {
  scan(options: {refresh?: boolean}): Promise<{state: 'ready' | 'scanning'; tools: {tool: string; label: string; sessions: number; folders: number; error?: {reason: string}}[]; rows: Row[]}>;
  settled(): Promise<unknown>; ready(): Promise<unknown>; rows(): Row[]; row(key: string): Row | undefined; filter(options: {folder?: string; tool?: string; query?: string}): Row[];
  read(key: string): Promise<Read>; owner(key: string, options?: {ours?(pid: number): Promise<boolean>; lastWriteAt?: number}): Promise<{state: 'none' | 'openElsewhere' | 'running'; holder?: string}>;
  command(key: string, options?: {fork?: boolean}): {argv: string[]; env?: Record<string, string>; cwd: string} | undefined;
  setup(): Promise<SetupFound[]>; stop(): void; watch(): Promise<void>;
  locate(key: string): {held: {id: string}; entry: Entry} | undefined;
};
type SetupFound = {id: string; kind: 'mcpServer' | 'login' | 't3Project' | 'providerKey'; tool: string; label: string; detail?: string; value: Record<string, unknown>};
type Native = {nativeId: string; cwd: string; nativeFile?: string; native: boolean; login?: string; loginFolder?: string; codexHome?: string; turns: unknown[]; sent: number};
type Cli = Omit<Awaited<ReturnType<typeof providerCli>>, 'addCodexLogin'> & {
  nativeAgent(providerId: string, modelId?: string): Promise<{file: string; args: string[]; env: Record<string, string>; auth?: string} | undefined>;
  attachNative(input: {providerId: string; chatId: string; nativeId: string; cwd: string; nativeFile?: string; turns: unknown[]; sent: number; login?: string; copy?: boolean}): Promise<void>;
  pendingNativeFollows(): {accountId: number; providerId: string; chatId: string}[];
  prepareNativeFollow(input: {accountId: number; providerId: string; chatId: string; previous: Native; at: number; rows: Message[]; turns: unknown[]; sent: number;
    replace: boolean; cwd: string; nativeFile?: string}): Promise<boolean>;
  recoverNativeFollow(providerId: string, chatId: string, rows: unknown[]): Promise<boolean>;
  nativeOf(providerId: string, chatId: string): Native | undefined;
  matchModel(providerId: string, nativeModel?: string): string;
  busy(chatId: string): boolean;
  release(providerId: string, chatId: string): Promise<void>;
  adoptClaudeLogin(folder: string): string;
  addCodexLogin(name: string, home?: string): {id: string};
  loginHomes(): {claude: {id: string; folder: string}[]; codex: {id: string; name: string; home?: string; mode?: string}[]};
  onNativeHeld(check: (providerId: string, nativeId: string, lastWriteAt?: number) => Promise<boolean>): void;
  localAgentFor?(modelId: string): {id: string; name: string; file: string; args: string[]} | undefined;
  handedBack(): {chatId: string; providerId: string; nativeId: string}[];
};
export type Origin = {tool: string; nativeId: string; key: string; continuedAt: number; created: number; follow: boolean; followedRevision?: string; copiedFrom?: string};

const TOOLS = ['claude', 'codex', 't3', 'opencode', 'cursor', 'grok', 'droid', 'pi', 'muse', 'gemini', 'copilot', 'kiro', 'antigravity'] as const;
const continueInput = z.object({keys: z.array(z.string().min(3).max(1024)).min(1), mode: z.enum(['same', 'copy', 'follow']).default('same'),
  with: z.object({provider: z.string().min(1).max(128), modelId: z.string().min(1).max(512)}).optional()});
/** A page of a transcript read, newest first. */
const READ_PAGE = 200;

const sha = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('base64url').slice(0, 26);
/** The chat a session continues as: `n_<sha256(account, source, nativeId)>`, the id sessions.importNative already gave
 * (source: the Aux provider the tool runs on); a copy has one of its own, so a session has at most one copy. */
export const chatIdOf = (accountId: number, source: string, nativeId: string, copy = false) => `n_${sha(copy ? [accountId, source, nativeId, 'copy'] : [accountId, source, nativeId])}`;
const quote = (part: string) => /^[\w@%+=:,./-]+$/.test(part) ? part : `'${part.replaceAll("'", `'\\''`)}'`;
/** A command as the person types it: the environment it needs first. */
const commandLine = ({argv, env}: {argv: string[]; env?: Record<string, string>}) =>
  [...Object.entries(env ?? {}).map(([name, value]) => `${name}=${quote(value)}`), ...argv.map(quote)].join(' ');
const isFolder = (folder: string | undefined): folder is string => { try { return !!folder && statSync(folder).isDirectory(); } catch { return false; } };

/** The native turn map's records for a chat's rows (native-history.mjs): each native turn as the session saw it, measured
 * on what a turn is given (the transcript as convert.ts turns it into model messages, from its latest compaction on).
 * Turns before the latest compaction never stand again, as in the tool itself, so they get none. */
export async function seedTurns(rows: readonly Message[], turns: readonly Turn[], model: {provider: string; id: string}) {
  const {prefixDigests} = await import('../provider-cli/native-history.mjs') as {prefixDigests(messages: readonly unknown[]): string[]};
  const context = (convertToLlm(chatContext(rows.map((msg, index) => ({id: String(index), msg}))) as never, {model: {api: 'aux-provider-cli', provider: model.provider, id: model.id, input: ['text', 'image']}}) as Message[])
    .filter(message => message.role !== 'system');
  return seedContext(context, turns, prefixDigests(context));
}

/** Whether `pid` is a process Aux started, as the Claude Code Aux keeps running on a chat between its turns is: in the
 * group of a program the provider CLIs' launcher started, or below one (a CLI runs in the group its launcher's watchdog
 * leads). Its group and parents come from the process table (libproc in Aux, else lsof through Aux's own launcher). */
export async function auxStarted(pid: number): Promise<boolean> {
  const {liveChildren} = await import('../provider-cli/process.mjs') as {liveChildren(): number[]};
  const groups = new Set(liveChildren());
  if (!groups.size || !Number.isSafeInteger(pid) || pid <= 1) return false;
  if (groups.has(pid)) return true;
  const {processTable} = await import('../../../../vendor/aux-daemon/namespaces/code-status.mjs') as {processTable(): Promise<Map<number, {ppid: number; pgid: number}>>};
  const table = await processTable();
  const seen = new Set<number>();
  for (let at = pid; at > 1 && !seen.has(at);) {
    seen.add(at);
    const row = table.get(at);
    if (!row) return false;
    if (groups.has(row.pgid) || groups.has(row.ppid)) return true;
    at = row.ppid;
  }
  return false;
}

type OnChange = (stores?: string[], ids?: ReadonlySet<string>) => void | Promise<void>;
const catalogs = new WeakMap<Daemon, Promise<{catalog: Catalog; listeners: Set<OnChange>}>>();
/** One item's failure in a batch that still answers: logged with its cause, and its message kept for the person. */
function failure(daemon: Daemon, what: string, item: Record<string, string>, error: unknown) {
  daemon.logger.warn(`[native-sessions] ${what}`, {...item, error});
  return error instanceof Error ? error.message : String(error);
}

function catalogOf(daemon: Daemon) {
  let made = catalogs.get(daemon);
  if (!made) catalogs.set(daemon, made = (async () => {
    const [{createCatalog}, cli] = await Promise.all([import('../native-sessions/catalog.mjs'), providerCli(daemon) as unknown as Promise<Cli>]);
    const {acp} = await import('../native-sessions/readers/index.mjs') as {acp: {providers: Record<string, string>}};
    const listeners = new Set<OnChange>();
    const catalog = createCatalog({
      ctx: () => ({home: homedir(), env: process.env, runRoot: daemon.config.agentCliRunRoot, auxLogins: cli.loginHomes()}),
      agentOf: (tool: string) => cli.nativeAgent(acp.providers[tool]!),
      cacheFile: path.join(daemon.config.cacheHome, 'native-sessions.jsonl'),
      log: daemon.logger,
      changed: (stores?: string[], ids?: ReadonlySet<string>) => {
        for (const accountId of daemon.data.accounts.allAccountIds()) void daemon.bus.emit('nativeSessions.changed', {accountId, ...stores ? {stores} : {}});
        // A listener's work is the daemon's: none starts once it stops, and one that fails is logged, never left unhandled.
        if (daemon.shuttingDown) return;
        for (const listener of listeners) void Promise.resolve(listener(stores, ids)).catch(error => daemon.logger.warn?.('[native-sessions] a change listener failed', error?.message));
      },
    }) as Catalog;
    // A turn on a session the tool still holds forks it instead (Follow's "takes over when the tool lets go"), so two
    // writers never share a session. Aux's own process on it (the CLI it kept running after the chat's last turn) is not
    // the tool holding it: counted, every turn after the first would fork.
    cli.onNativeHeld(async (providerId, nativeId, lastWriteAt) => {
      const tool = (await import('../provider-cli/aux-daemon.mjs') as {cliIdOf(provider: string): string | undefined}).cliIdOf(providerId);
      if (!tool) return false;
      await catalog.ready();
      return (await catalog.owner(`${tool}:${nativeId}`, {ours: auxStarted, ...lastWriteAt ? {lastWriteAt} : {}})).state !== 'none';
    });
    daemon.onStop('native-sessions', () => catalog.stop());
    return {catalog, listeners};
  })());
  return made;
}

const services = new WeakMap<Daemon, ReturnType<typeof makeService>>();
/** Continue in Aux's work for this daemon (the namespace's procedures, and sessions.importNative). */
export function nativeSessionsService(daemon: Daemon, bindings: Bindings) {
  let service = services.get(daemon);
  if (!service) services.set(daemon, service = makeService(daemon, bindings));
  return service;
}

async function makeService(daemon: Daemon, bindings: Bindings) {
  const store = chats(daemon, bindings), sync = chatSyncStore(daemon, bindings);
  const cli = () => providerCli(daemon) as unknown as Promise<Cli>;
  const {catalog, listeners} = await catalogOf(daemon);
  const {labelOf, providerOf} = await import('../native-sessions/catalog.mjs') as {labelOf(tool: string): string; providerOf(tool: string): string | undefined};
  const {rowsOf} = await import('../native-sessions/rows.mjs') as {rowsOf(turns: readonly Turn[]): Message[]};
  const {inPool} = await import('../native-sessions/files.mjs') as {inPool<T>(items: readonly T[], work: (item: T) => Promise<void>, parallel?: number): Promise<void>};
  const {readerOf} = await import('../native-sessions/readers/index.mjs') as {readerOf(tool: string): {tool: string; provider?: string; read(entry: Entry, store: Store, ctx: object): Promise<{turns: Turn[]; cwd?: string}>; resume(entry: Entry, store: Store): {argv: string[]; env?: Record<string, string>; cwd: string}} | undefined};
  const working = new Map<string, Promise<unknown>>();
  const serial = <T>(key: string, work: () => Promise<T>): Promise<T> => {
    const previous = working.get(key) ?? Promise.resolve();
    const started = previous.then(work, work).finally(() => {
      if (working.get(key) === started) working.delete(key);
    });
    working.set(key, started);
    return started;
  };
  const originOf = (chat: ChatRow | undefined) => (chat?.trigger as {type?: string; origin?: Origin} | null | undefined)?.type === 'continued'
    ? (chat!.trigger as {origin: Origin}).origin : undefined;
  const projectsOf = (accountId: number, space?: ChatSpace) => (createProjectStore(bindings).list(accountId) as {id: string; name: string; workspacePath: string; additionalFolders?: string[]; archivedAt?: unknown}[])
    .filter(project => !space || space.hasProject(project.id));
  const existingChat = (accountId: number, id: string, space?: ChatSpace) => {
    const chat = store.get(accountId, id);
    if (chat && space && !space.includes(id)) throw new TRPCError({code: 'NOT_FOUND', message: 'Session not found'});
    return chat;
  };

  /** The provider and login a session continues on: a named Codex home's or Claude config folder's own, taken as an Aux
   * login when Aux has none yet. */
  async function providerFor(tool: string, read: Read) {
    const base = providerOf(tool);
    if (!base) return {provider: undefined, login: undefined};
    const home = read.store.env?.CODEX_HOME, config = read.store.env?.CLAUDE_CONFIG_DIR;
    if (tool === 'codex' && home) return {provider: read.store.loginId ?? (await cli()).addCodexLogin(path.basename(home).replace(/^\./, ''), home).id, login: undefined};
    if (tool === 'claude' && config) return {provider: base, login: read.store.loginId ?? (await cli()).adoptClaudeLogin(config)};
    return {provider: base, login: undefined};
  }

  /** The rows a native session adds to a chat, its replies marked as the provider the chat continues it on. */
  const ownRows = (rows: readonly Message[], provider: string) => rows.map(row => row.role === 'assistant' ? {...row, provider} : row);

  /** The native history for the turns that a continuation or a Follow append covers. */
  async function nativeSeed(provider: string, read: Read, rows: Message[], turns: readonly Turn[]) {
    /* See THIRD_PARTY.md for applicable source credits. */
    if (!isFolder(read.cwd) || read.tool === 't3') return;
    const model = (await cli()).matchModel(provider, read.entry.model);
    const seeded = await seedTurns(rows, turns, {provider, id: model});
    return {...seeded, cwd: read.cwd, ...read.tool === 'pi' && read.entry.path ? {nativeFile: read.entry.path} : {}};
  }

  /** Adds the native turns made since the chat last took them (Follow, and Continue again). */
  async function catchUp(accountId: number, chat: ChatRow, read: Read, provider: string) {
    const chatId = chat.id, runtime = await cli();
    if (runtime.busy(chatId)) return false;
    const existing = await store.listAllMessageRows(accountId, chatId) as {id: string; msg: Message}[];
    const messages = existing.map(row => row.msg);
    // A previous append can already be present while its native history still needs saving.
    if (!await runtime.recoverNativeFollow(provider, chatId, messages)) return false;
    const native = runtime.nativeOf(provider, chatId);
    // A chat that went on in a fork of its own (it was written to while the tool held the session) no longer follows it.
    if (native && native.nativeId !== read.entry.nativeId) return true;
    const marks = new Set((native?.turns ?? []).flatMap(turn => (turn as {native?: string}).native ? [(turn as {native: string}).native] : []));
    const {added, rows, extended} = followDelta(messages, read.turns, marks);
    if (!added.length) return true;
    const own = ownRows(rows, provider);
    const after = native ? [...messages, ...own] : messages;
    const history = native && await nativeSeed(provider, read, after, added);
    if (native && history) {
      // Only replace the exact unfinished turn. A handed-back chat can own earlier turns absent from this file.
      const previous = native.turns.at(-1) as {given?: number; digest?: string} | undefined;
      const first = history.turns[0];
      const replace = !!(extended && previous && first && previous.given === first.given && previous.digest === first.digest);
      if (!await runtime.prepareNativeFollow({accountId, providerId: provider, chatId, previous: native, at: messages.length, rows: own, ...history, replace})) return false;
    }
    if (runtime.busy(chatId) || daemon.shuttingDown) return false;
    // Only the new rows are written: the transcript grows as a live chat's does, and the agent takes them up.
    await store.appendMessages(accountId, chatId, own);
    void loadedAgentServer(daemon)?.reloadLoadedAgentSession(accountId, chatId)?.catch(() => {});
    store.update(accountId, chatId, {updatedAt: new Date(own.reduce((at, row) => Math.max(at, row.timestamp), 0))});
    return !history || runtime.recoverNativeFollow(provider, chatId, after);
  }

  /** The chat a session continues as, made: in its folder's Project, with its original times, its transcript after a
   * `session-origin` row, and the native session bound (whatever model the chat goes on with, so switching back resumes
   * it natively), unless it is a file's whose session this Mac's tool doesn't have (`bindNative: false`). */
  async function land(accountId: number, {chatSpace, chatId, key, tool, provider, login, read, title, mode, follow = false, chosen, bindNative = true}: {chatSpace?: ChatSpace | undefined; chatId: string; key: string; tool: string;
    provider: string; login?: string | undefined; read: Read; title: string; mode: 'same' | 'copy' | 'follow'; follow?: boolean; chosen?: {provider: string; modelId: string} | undefined; bindNative?: boolean}) {
    const copy = mode === 'copy', nativeId = read.entry.nativeId;
    const now = Date.now(), created = read.entry.created ?? read.turns[0]?.at ?? now;
    const origin: Origin = {tool, nativeId, key, continuedAt: now, created, follow, ...follow && read.entry.sig ? {followedRevision: sha([catalog.locate(key)?.held.id, read.entry.sig])} : {}, ...copy ? {copiedFrom: nativeId} : {}};
    const native = ownRows(rowsOf(read.turns), provider);
    const first = Math.min(created, native[0]?.timestamp ?? created);
    const rows: Message[] = [{role: 'session-origin', tool, sessionId: nativeId, date: created, mode: copy ? 'copy' : 'same', follow, continuedAt: now, timestamp: first - 1}, ...native];
    const folder = isFolder(read.cwd) ? read.cwd : undefined;
    const project = folder ? (await ensureProjectForFolder(bindings, daemon, accountId, folder, chatSpace)).project : undefined;
    const model = chosen ?? {provider, modelId: (await cli()).matchModel(provider, read.entry.model)};
    const lastAt = native.at(-1)?.timestamp ?? read.entry.lastActive ?? now;
    store.insert(accountId, {id: chatId,
      ...chatSpace && {browserBinding: {profileId: chatSpace.profileId, spaceId: chatSpace.spaceId, browserMode: 'default'}},
      ...project ? {projectId: project.id} : {}, ...folder ? {cwd: folder} : {}, title,
      model: {provider: model.provider, modelId: model.modelId, thinkingLevel: 'medium', fastMode: false}, trigger: {type: 'continued', origin},
      createdAt: new Date(first), updatedAt: new Date(Math.max(lastAt, read.entry.lastActive ?? 0)), readAt: new Date(now)});
    sync.rewriteRows(accountId, chatId, rows.map((msg, index) => ({id: `native-${index}`, msg})) as never);
    const history = bindNative && await nativeSeed(provider, read, rows, read.turns);
    if (history) await (await cli()).attachNative({providerId: provider, chatId, nativeId, ...history, ...login ? {login} : {}, copy});
  }

  /** One session continued in Aux: `{key, chatId, title}`. */
  async function continueOne(accountId: number, key: string, mode: 'same' | 'copy' | 'follow', chosen?: {provider: string; modelId: string}, chatSpace?: ChatSpace) {
    const read = await catalog.read(key) as Read;
    const row = catalog.row(key), tool = key.slice(0, key.indexOf(':')), nativeId = read.entry.nativeId;
    /* See THIRD_PARTY.md for applicable source credits. */
    const runsOn = row?.runsOn ?? tool;
    const {provider, login} = await providerFor(runsOn, read);
    if (!provider) throw new Error(`${labelOf(runsOn)} chats can't run in Aux.`);
    const source = providerOf(runsOn) ?? provider, copy = mode === 'copy';
    const chatId = chatIdOf(accountId, source, nativeId, copy);
    return serial(`${accountId}:${chatId}`, async () => {
      const existing = existingChat(accountId, chatId, chatSpace);
      const title = row?.title ?? read.entry.title ?? labelOf(tool);
      if (existing) {
        if (!copy) await catchUp(accountId, existing, read, provider);
        return {key, chatId, title: String(existing.title ?? title)};
      }
      // A continued session is followed (the plan's default), so turns made in the tool come back; a Copy goes its own way.
      await land(accountId, {chatSpace, chatId, key, tool, provider, login, read, title, mode, follow: !copy, chosen});
      return {key, chatId, title};
    });
  }

  /** Follow: the turns a session's tool makes come into its chat as the tool's store changes, for every chat continued
   * from a tool (but a Copy, a fork of its own) and every chat handed back to one, one begun in Aux too. */
  const followedAt = new Map<string, string>();
  const queue = followQueue(error => daemon.logger.warn('[native-sessions] follow failed', {error}));
  const unsubscribe = daemon.bus.on('session:status-changed', ({data}) => {
    const {accountId, sessionId, to} = data as {accountId: number; sessionId: string; to: string};
    if (to !== 'running') {
      queue.ready(`${accountId}:${sessionId}`);
      queue.ready(`recover:${accountId}:${sessionId}`);
    }
  });
  daemon.boundary.registerProducerStop(() => { unsubscribe(); queue.stop(); });
  const follow: OnChange = async (stores, ids) => {
    const {cliIdOf} = await import('../provider-cli/aux-daemon.mjs') as {cliIdOf(provider: string): string | undefined};
    const handedBack = (await cli()).handedBack();
    // The stop may have begun while the CLI layer loaded: the chats' data is closing.
    if (daemon.shuttingDown) return;
    for (const accountId of daemon.data.accounts.allAccountIds()) {
      const continued = (daemon.data.stateSqlite(accountId).prepare("SELECT id FROM sessions WHERE json_extract(trigger, '$.type') = 'continued' AND json_extract(trigger, '$.origin.follow') = 1")
        .all() as {id: string}[]).flatMap(({id}) => { const origin = originOf(store.get(accountId, id)); return origin ? [{chatId: id, key: origin.key, tool: origin.tool}] : []; });
      const back = handedBack.flatMap(({chatId, providerId, nativeId}) => {
        const tool = cliIdOf(providerId);
        return tool && store.get(accountId, chatId) ? [{chatId, key: `${tool}:${nativeId}`, tool}] : [];
      });
      for (const {chatId, key, tool} of [...continued, ...back]) {
        const found = catalog.locate(key), seen = `${accountId}:${chatId}`;
        if (!found || (stores && !stores.includes(found.held.id)) || (ids && !ids.has(found.entry.nativeId))) continue;
        queue.request(seen, () => serial(seen, async () => {
          if (daemon.shuttingDown) return true;
          const chat = store.get(accountId, chatId), current = catalog.locate(key);
          if (!chat || !current) return true;
          const origin = originOf(chat);
          const revision = sha([current.held.id, current.entry.sig ?? current.entry]);
          if ((followedAt.get(seen) ?? origin?.followedRevision) === revision) return true;
          if ((await cli()).busy(chatId)) return false;
          const read = await catalog.read(key), {provider} = await providerFor(tool, read);
          if (!provider || daemon.shuttingDown) return true;
          if (!await catchUp(accountId, chat, read, provider)) return false;
          const fresh = store.get(accountId, chatId), trigger = fresh?.trigger as Record<string, unknown> | undefined;
          if (origin?.follow && originOf(fresh)?.key === key && !daemon.shuttingDown)
            store.update(accountId, chatId, {trigger: {...trigger, origin: {...origin, followedRevision: revision}}});
          followedAt.set(seen, revision);
          return true;
        }));
      }
    }
  };
  listeners.add(follow);

  /** The tool and native session behind an Aux chat, and the command that resumes it there. */
  async function resumeOf(accountId: number, chatId: string) {
    const chat = store.get(accountId, chatId);
    if (!chat) throw new TRPCError({code: 'NOT_FOUND', message: 'That chat is no longer here.'});
    const origin = originOf(chat), {cliIdOf} = await import('../provider-cli/aux-daemon.mjs') as {cliIdOf(provider: string): string | undefined};
    const model = chat.model as {provider?: string; modelId?: string} | undefined;
    const current = model?.provider ?? '';
    const candidates = [...new Set([current, ...origin ? [providerOf(origin.tool)] : []].filter((value): value is string => !!value))];
    for (const provider of candidates) {
      const cliInstance = await cli();
      const native = cliInstance.nativeOf(provider, chatId), tool = cliIdOf(provider);
      if (!native || !tool) continue;
      const env = {...native.loginFolder ? {CLAUDE_CONFIG_DIR: native.loginFolder} : {}, ...native.codexHome ? {CODEX_HOME: native.codexHome} : {}};
      if (tool === 'fx') {
        const argv = ['fx', 'session', 'resume', native.nativeId];
        return {provider, resume: {tool, nativeId: native.nativeId, cwd: native.cwd, command: commandLine({argv, env})}};
      }
      if (tool === 'local') {
        const localAgent = model?.modelId ? cliInstance.localAgentFor?.(model.modelId) : undefined;
        if (!localAgent) continue;
        // Strip ACP server transport flags so Hand-Back launches the interactive CLI in the chat's workspace.
        const interactiveArgs = localAgent.args.filter(arg => !['acp', '--acp', '--stdio', '--experimental-acp'].includes(arg));
        const argv = [localAgent.file, ...interactiveArgs];
        return {provider, resume: {tool, nativeId: native.nativeId, cwd: native.cwd, command: commandLine({argv, env})}};
      }
      const nativeFile = native.nativeFile ?? (tool === 'pi' ? await piSession(native.cwd, native.nativeId) : undefined);
      const entry: Entry = {nativeId: native.nativeId, cwd: native.cwd, ...nativeFile ? {path: nativeFile} : {}};
      const reader = readerOf(tool) as {resume(entry: Entry, store: Store): {argv: string[]; env?: Record<string, string>; cwd: string}} & {tools?: string[]; resume(tool: string, entry: Entry): {argv: string[]; cwd: string}} | undefined;
      if (!reader) continue;
      const command = reader.tools ? reader.resume(tool as never, entry as never) : reader.resume(entry, {id: 'chat', root: '', ...Object.keys(env).length ? {env} : {}});
      return {provider, resume: {tool, nativeId: native.nativeId, cwd: command.cwd || native.cwd, command: commandLine({argv: command.argv, env: {...env, ...(command as {env?: Record<string, string>}).env}})}};
    }
    throw new TRPCError({code: 'BAD_REQUEST', message: 'This chat has no session in another tool yet.'});
  }
  /** The file of a Pi session Aux made, in the chat's run folder. */
  async function piSession(runDir: string, id: string) {
    const folder = path.join(runDir, '.pi-sessions'), name = (await readdir(folder).catch(() => [] as string[])).find(each => each.includes(id));
    return name ? path.join(folder, name) : undefined;
  }

  async function continueKeys(accountId: number, keys: readonly string[], mode: 'same' | 'copy' | 'follow', chosen?: {provider: string; modelId: string}, chatSpace?: ChatSpace) {
    await catalog.scan({});
    if (keys.some(key => !catalog.row(key))) await catalog.settled();
    const done: {key: string; chatId: string; title: string}[] = [], failed: {key: string; reason: string}[] = [];
    for (const key of keys) {
      try { done.push(await continueOne(accountId, key, mode, chosen, chatSpace)); } catch (error) { failed.push({key, reason: failure(daemon, 'A session could not continue in Aux', {key, mode}, error)}); }
    }
    return {chats: done, failed};
  }

  /** A transcript file dropped on Aux: a Claude Code `.jsonl`, a Codex rollout (`.jsonl` or `.jsonl.zst`), or an
   * `opencode session export`. A session this Mac's tool still has continues as that session; any other comes in whole as a
   * chat of its own on that tool. */
  async function importFile(accountId: number, file: string, chatSpace?: ChatSpace) {
    const {detectFile} = await import('../native-sessions/import-file.mjs') as {detectFile(file: string): Promise<{tool: string; nativeId: string; cwd?: string; read(): Promise<{turns: Turn[]; cwd?: string; entry: Entry}>}>};
    const found = await detectFile(file);
    await catalog.scan({});
    await catalog.settled();
    const key = `${found.tool}:${found.nativeId}`;
    if (catalog.row(key)) return continueKeys(accountId, [key], 'same', undefined, chatSpace);
    const read = await found.read(), provider = providerOf(found.tool)!;
    const chatId = `n_${sha([accountId, 'file', createHash('sha256').update(JSON.stringify(rowsOf(read.turns).map(row => row.timestamp))).digest('hex')])}`;
    return serial(`${accountId}:${chatId}`, async () => {
      const title = read.entry.title ?? path.basename(file), existing = existingChat(accountId, chatId, chatSpace);
      if (!existing) await land(accountId, {chatSpace, chatId, key, tool: found.tool, provider, read: {...read, store: {id: 'file', root: ''}, tool: found.tool, reader: {tool: found.tool}},
        title, mode: 'copy', bindNative: false});
      return {chats: [{key, chatId, title: String(existing?.title ?? title)}], failed: []};
    });
  }

  /** The setup items, each with whether Aux already has it. */
  async function setupItems(accountId: number, ctx: {chatSpace?: ChatSpace | undefined}) {
    const [found, caller, logins] = await Promise.all([catalog.setup(), callerOf(ctx), cli().then(each => each.loginHomes())]);
    const servers = new Set(Object.keys((await caller.settings.get({accountId, key: 'mcp'}) as {servers?: Record<string, unknown>} | undefined)?.servers ?? {}));
    const folders = new Set([...logins.claude.map(login => login.folder), ...logins.codex.flatMap(login => login.home ? [login.home] : [])]);
    const projects = projectsOf(accountId, ctx.chatSpace);
    const already = async (item: SetupFound) => item.kind === 'mcpServer' ? servers.has(mcpName(String(item.value.name ?? item.label)))
      : item.kind === 'providerKey' ? (await caller.models.getCredentialStatus({accountId, providerId: String(item.value.provider)})).exists
      : item.kind === 'login' ? folders.has(String(item.value.folder)) : !!projectHolding(projects, String(item.value.folder));
    return Promise.all(found.map(async item => ({item, already: await already(item)})));
  }
  const mcpName = (name: string) => name.replace(/[^A-Za-z0-9_-]/g, '-').slice(0, 32) || 'server';
  const callerOf = async (ctx: object) => {
    const api = await daemon.api();
    return api.core.createCallerFactory(api.router)(ctx as never) as unknown as {
      settings: {get(input: {accountId: number; key: string}): Promise<unknown>};
      models: {getCredentialStatus(input: {accountId: number; providerId: string}): Promise<{exists: boolean}>;
        setCredential(input: {accountId: number; providerId: string; credential: {type: 'api_key'; key: string}}): Promise<unknown>};
      mcp: {saveServer(input: Record<string, unknown>): Promise<unknown>};
    };
  };
  async function importItem(accountId: number, ctx: {chatSpace?: ChatSpace | undefined}, item: SetupFound) {
    const value = item.value;
    switch (item.kind) {
      case 'mcpServer': {
        const caller = await callerOf(ctx), name = mcpName(String(value.name ?? item.label));
        const server = value.transport === 'stdio'
          ? {enabled: true, transport: 'stdio', command: String(value.command), args: (value.args as string[] | undefined) ?? [], env: (value.env as Record<string, string> | undefined) ?? {}}
          : {enabled: true, transport: 'streamable-http', url: String(value.url),
            auth: value.headers && Object.keys(value.headers).length ? {type: 'headers', headers: value.headers} : {type: 'auto'}};
        await caller.mcp.saveServer({accountId, name, server});
        return;
      }
      case 'providerKey': {
        const caller = await callerOf(ctx);
        await caller.models.setCredential({accountId, providerId: String(value.provider), credential: {type: 'api_key', key: String(value.key)}});
        return;
      }
      case 'login': {
        const folder = String(value.folder);
        if (value.tool === 'claude') (await cli()).adoptClaudeLogin(folder);
        else (await cli()).addCodexLogin(path.basename(folder).replace(/^\./, ''), folder);
        return;
      }
      case 't3Project': {
        const folder = String(value.folder), {project, created} = await ensureProjectForFolder(bindings, daemon, accountId, folder, ctx.chatSpace);
        if (created && value.name) createProjectStore(bindings).update(accountId, project.id, {name: String(value.name)});
        /* See THIRD_PARTY.md for applicable source credits. */
        const scripts = (Array.isArray(value.scripts) ? value.scripts as {name?: unknown; command?: unknown; runOnWorktreeCreate?: unknown}[] : [])
          .filter(script => typeof script?.name === 'string' && typeof script.command === 'string')
          .map(({name, command, runOnWorktreeCreate}) => ({name, command, ...runOnWorktreeCreate === true ? {runOnWorktreeCreate: true} : {}}));
        if (scripts.length && !['aux.json', 't3.json'].some(file => existsSync(path.join(folder, file))))
          await writeFile(path.join(folder, 'aux.json'), `${JSON.stringify({scripts}, null, 2)}\n`, {flag: 'wx'});
        return;
      }
    }
  }

  /** An ACP agent's session continued from the agent's own list in `cwd` (sessions.importNative): the same chat id as
   * before (`source` is the provider, or a local agent's model), its whole transcript as the agent replays it. */
  async function continueFromAgent(accountId: number, input: {providerId: string; modelId: string; nativeSessionId: string; cwd: string; cursor?: string | undefined}, chatSpace?: ChatSpace) {
    const source = input.providerId === 'local-agent-cli' ? input.modelId : input.providerId, chatId = chatIdOf(accountId, source, input.nativeSessionId);
    const existing = existingChat(accountId, chatId, chatSpace);
    if (existing) return existing;
    return serial(`${accountId}:${chatId}`, async () => {
      const imported = existingChat(accountId, chatId, chatSpace);
      if (imported) return imported;
      const listed = await (await cli()).nativeSessions(input) as {canResume: boolean; sessions: {sessionId: string; title: string; cwd: string}[]};
      const native = listed.sessions.find(row => row.sessionId === input.nativeSessionId && row.cwd === input.cwd);
      if (!listed.canResume || !native) throw new TRPCError({code: 'NOT_FOUND', message: 'This agent did not offer that saved session in the chosen folder.'});
      const agent = await (await cli()).nativeAgent(input.providerId, input.modelId);
      if (!agent) throw new TRPCError({code: 'NOT_FOUND', message: 'This ACP agent is not available on this Mac.'});
      const {default: acp} = await import('../native-sessions/readers/acp.mjs') as {default: {read(tool: string, entry: Entry, agent: object, options?: {provider?: string}): Promise<{turns: Turn[]; cwd?: string}>}};
      const {cliIdOf} = await import('../provider-cli/aux-daemon.mjs') as {cliIdOf(provider: string): string | undefined};
      const tool = cliIdOf(input.providerId) ?? 'local', entry: Entry = {nativeId: input.nativeSessionId, cwd: input.cwd, title: native.title};
      const {turns} = await acp.read(tool, entry, agent, {provider: input.providerId});
      const read: Read = {turns, cwd: input.cwd, entry, store: {id: 'acp', root: ''}, tool, reader: {tool}};
      await land(accountId, {chatSpace, chatId, key: `${tool}:${input.nativeSessionId}`, tool, provider: input.providerId, read, title: native.title || 'Imported agent session', mode: 'same',
        chosen: {provider: input.providerId, modelId: input.modelId}});
      return store.get(accountId, chatId)!;
    });
  }

  // The source file may already have moved or disappeared. Only the persisted chat can tell us
  // whether an interrupted append landed. Serialize this with Follow, independently of its watcher.
  const runtime = await cli();
  for (const {accountId, providerId, chatId} of runtime.pendingNativeFollows()) {
    const key = `${accountId}:${chatId}`;
    queue.request(`recover:${key}`, () => serial(key, async () => {
      if (daemon.shuttingDown || !daemon.data.accounts.allAccountIds().includes(accountId) || !store.get(accountId, chatId)) return true;
      if (runtime.busy(chatId)) return false;
      const saved = await store.listAllMessageRows(accountId, chatId);
      return daemon.shuttingDown || runtime.recoverNativeFollow(providerId, chatId, saved.map(row => row.msg));
    }));
  }
  // Follow goes on across restarts: the stores the saved catalog holds are watched from the start.
  void catalog.watch().then(() => follow()).catch(error => daemon.logger.warn?.('[native-sessions] the stores could not be watched', error?.message));

  return {catalog, store, cli, continueKeys, continueFromAgent, resumeOf, importFile, setupItems, importItem, projectsOf, providerOf, rowsOf, inPool};
}

export async function create(core: Core, daemon: Daemon, bindings: Bindings): Promise<ProcedureRecord> {
  const {catalog, store, cli, continueKeys, resumeOf, importFile, setupItems, importItem, projectsOf, providerOf, rowsOf, inPool} = await nativeSessionsService(daemon, bindings);
  const keyInput = z.string().min(3).max(1024);
  // Keep the owner's external inventory, excluding sessions already continued in another Space.
  const visibleRows = ({accountId, chatSpace}: {accountId: number; chatSpace?: ChatSpace | undefined}) => {
    if (!chatSpace) return () => true;
    const hidden = new Set(bindings.stateDb(accountId).all<{id: string}>(sql`select id from sessions where id glob 'n_*' and not ${chatSpace.condition}`).map(row => row.id));
    return (row: Row) => !hidden.has(chatIdOf(accountId, providerOf(row.runsOn ?? row.tool) ?? row.tool, row.nativeId));
  };
  return {
    inventory: core.accountProcedure.input(z.object({refresh: z.boolean().optional()})).query(async ({ctx, input}) => {
      const {state, tools} = await catalog.scan({refresh: input.refresh === true});
      // Use the catalog's metadata. Checking who owns a session (which can launch lsof) belongs to Continue.
      const {auxSessions} = await import('../data/local-sessions.ts');
      const aux = auxSessions(bindings.stateDb(ctx.accountId), ctx.chatSpace);
      const existing = new Set(aux.map(row => row.chatId));
      const local = catalog.rows().filter(visibleRows(ctx)).flatMap(row => {
        const provider = providerOf(row.runsOn ?? row.tool) ?? row.tool;
        if (existing.has(chatIdOf(ctx.accountId, provider, row.nativeId))) return [];
        return [{source: row.via ?? row.tool, key: row.key, title: row.title || row.nativeId,
          model: row.model, folder: row.folderKey, turns: row.turns, lastActive: row.lastActive}];
      });
      return {state, tools, sessions: [...aux, ...local]};
    }),
    scan: core.accountProcedure.input(z.object({refresh: z.boolean().optional()})).query(async ({ctx, input}) => {
      const {state, tools} = await catalog.scan({refresh: input.refresh === true}), projects = projectsOf(ctx.accountId, ctx.chatSpace);
      const folders = new Map<string, {key: string; path: string; name: string; worktrees: Set<string>; counts: Record<string, number>; total: number; lastActive: number; projectId?: string}>();
      for (const row of catalog.rows().filter(visibleRows(ctx))) {
        const folder = folders.get(row.folderKey) ?? {key: row.folderKey, path: row.folderKey, name: path.basename(row.folderKey) || row.folderKey, worktrees: new Set(), counts: {}, total: 0, lastActive: 0};
        if (row.root && row.root !== row.folderKey) folder.worktrees.add(row.root);
        folder.counts[row.tool] = (folder.counts[row.tool] ?? 0) + 1;
        folder.total++;
        folder.lastActive = Math.max(folder.lastActive, row.lastActive);
        folders.set(row.folderKey, folder);
      }
      // The development launcher isolates session files even when a CLI is on PATH.
      const isolated = process.env.AUX_DEVELOPMENT_HOME === homedir();
      return {state, tools, isolated, folders: [...folders.values()].sort((a, b) => b.lastActive - a.lastActive).map(({worktrees, ...folder}) => {
        const project = path.isAbsolute(folder.key) ? projectHolding(projects, folder.key) : undefined;
        return {...folder, worktrees: [...worktrees], ...project ? {projectId: project.id} : {}};
      })};
    }),
    list: core.accountProcedure.input(z.object({folder: z.string().max(4096).optional(), tool: z.enum(TOOLS).optional(), query: z.string().max(1000).optional(),
      cursor: z.string().max(32).optional(), limit: z.number().int().min(1).max(10_000).optional()})).query(async ({ctx, input}) => {
      await catalog.scan({});
      const matched = catalog.filter({...input.folder ? {folder: input.folder} : {}, ...input.tool ? {tool: input.tool} : {}, ...input.query ? {query: input.query} : {}}).filter(visibleRows(ctx));
      const from = Number(input.cursor ?? 0) || 0, limit = input.limit ?? 100, page = matched.slice(from, from + limit);
      const sessions: Record<string, unknown>[] = [];
      // The tools' own signs are read for the page shown only, a few at a time (some ask lsof).
      await inPool(page, async ({root: _root, label: _label, storeId: _store, threadId: _thread, runsOn, ...row}) => {
        const chatId = chatIdOf(ctx.accountId, providerOf(runsOn ?? row.tool) ?? row.tool, row.nativeId);
        if (store.get(ctx.accountId, chatId)) { sessions.push({...row, state: 'inAux', chatId}); return; }
        const owner = await catalog.owner(row.key);
        sessions.push({...row, state: owner.state, ...owner.holder ? {holder: owner.holder} : {}});
      }, 8);
      sessions.sort((a, b) => Number(b.lastActive) - Number(a.lastActive));
      return {sessions, ...from + limit < matched.length ? {cursor: String(from + limit)} : {}};
    }),
    read: core.accountProcedure.input(z.object({key: keyInput, cursor: z.string().max(32).optional()})).query(async ({ctx, input}) => {
      await catalog.scan({});
      if (!catalog.row(input.key)) await catalog.settled();
      const row = catalog.row(input.key);
      if (row && !visibleRows(ctx)(row)) throw new TRPCError({code: 'NOT_FOUND', message: 'Session not found'});
      const read = await catalog.read(input.key) as Read, messages = rowsOf(read.turns);
      // Newest first: a page ends where the one before it began.
      const end = input.cursor === undefined ? messages.length : Math.max(0, Math.min(messages.length, Number(input.cursor) || 0)), start = Math.max(0, end - READ_PAGE);
      return {messages: messages.slice(start, end), ...start > 0 ? {cursor: String(start)} : {}, total: messages.length};
    }),
    continue: core.accountProcedure.input(continueInput).mutation(({ctx, input}) => continueKeys(ctx.accountId, input.keys, input.mode, input.with, ctx.chatSpace)),
    // Going back (§1.4): `open` 'terminal' is Continue in Terminal (the page types the command into the chat's Terminal
    // tab), 'app' opens it in the person's own terminal app (a `.command` file, which macOS gives to the app they chose).
    handBack: core.accountProcedure.input(z.object({chatId: z.string().min(1).max(256), open: z.enum(['none', 'terminal', 'app']).default('none')})).mutation(async ({ctx, input}) => {
      const {provider, resume} = await resumeOf(ctx.accountId, input.chatId);
      // Aux lets go of the session first, so two writers never touch it.
      await (await cli()).release(provider, input.chatId);
      if (input.open === 'app') {
        const folder = await mkdtemp(path.join(daemon.config.cacheHome, 'aux-hand-back-')), script = path.join(folder, `${resume.tool}.command`);
        await writeFile(script, `#!/bin/sh\nrm -rf ${quote(folder)}\ncd ${quote(resume.cwd)} && ${resume.command}\n`, {mode: 0o700});
        const opened = await capture(daemon, '/usr/bin/open', [script]);
        if (opened.exitCode !== 0) { await rm(folder, {recursive: true, force: true}); throw new TRPCError({code: 'INTERNAL_SERVER_ERROR', message: 'Aux could not open your terminal app.'}); }
      }
      return resume;
    }),
    resumeCommand: core.accountProcedure.input(z.object({chatId: z.string().min(1).max(256)})).query(async ({ctx, input}) => (await resumeOf(ctx.accountId, input.chatId)).resume),
    setup: core.accountProcedure.query(async ({ctx}) => {
      const items = await setupItems(ctx.accountId, ctx);
      const of = (kind: SetupFound['kind']) => items.filter(({item}) => item.kind === kind)
        .map(({item, already}) => ({id: item.id, tool: item.tool, label: item.label, ...item.detail ? {detail: item.detail} : {}, already}));
      return {mcpServers: of('mcpServer'), logins: of('login'), t3Projects: of('t3Project'), providerKeys: of('providerKey')};
    }),
    importSetup: core.accountProcedure.input(z.object({ids: z.array(z.string().min(1).max(4096)).min(1)})).mutation(async ({ctx, input}) => {
      const items = new Map((await catalog.setup()).map(item => [item.id, item]));
      const imported: string[] = [], failed: {id: string; reason: string}[] = [];
      for (const id of input.ids) {
        const item = items.get(id);
        if (!item) { failed.push({id, reason: 'That item is no longer on this Mac.'}); continue; }
        try { await importItem(ctx.accountId, ctx, item); imported.push(id); } catch (error) { failed.push({id, reason: failure(daemon, 'A setup item could not be imported', {id, kind: item.kind}, error)}); }
      }
      return {imported, failed};
    }),
    importFile: core.accountProcedure.input(z.union([z.object({path: z.string().min(1).max(4096)}),
      z.object({file: z.object({name: z.string().min(1).max(1024), base64: z.string().min(1)})})])).mutation(async ({ctx, input}) => {
      if ('path' in input) {
        if (!path.isAbsolute(input.path) || !existsSync(input.path)) throw new TRPCError({code: 'BAD_REQUEST', message: 'That file is no longer there.'});
        // A transcript is a file: a pipe or a device would hold the read open, or never end.
        if (!statSync(input.path).isFile()) throw new TRPCError({code: 'BAD_REQUEST', message: 'That isn’t a session file.'});
        return importFile(ctx.accountId, input.path, ctx.chatSpace);
      }
      await mkdir(daemon.config.cacheHome, {recursive: true});
      const folder = await mkdtemp(path.join(daemon.config.cacheHome, 'aux-dropped-'));
      try {
        const file = path.join(folder, path.basename(input.file.name));
        await writeFile(file, Buffer.from(input.file.base64, 'base64'), {mode: 0o600});
        return await importFile(ctx.accountId, file, ctx.chatSpace);
      } finally { await rm(folder, {recursive: true, force: true}); }
    }),
  } as unknown as ProcedureRecord;
}
