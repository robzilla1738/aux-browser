import {TRPCError} from '@trpc/server';
import {z} from 'zod';
import {createCliNamespace} from '../aux-modules.ts';
import {cliBinding} from '../browser/cli-binding.ts';
import {createSessionTabs} from '../browser/tabs.ts';
import {normalizeToolController, toolTabFolderTitle} from '../browser/tool-folder.ts';
import type {Daemon} from '../daemon.ts';
import {toolText} from '../prompts/index.ts';
import {collectImmediateSkills, isAuxSkill} from '../skills/settings.ts';
import {REMEMBERED_RUNS_PER_SESSION} from '../skills/skills.ts';
import type {Core} from '../trpc/core.ts';
import type {ProcedureRecord} from '../trpc/placeholders.ts';
import {mkdirSync} from 'node:fs';
import path from 'node:path';
import type {Bindings} from '../bindings.ts';
import {nanoid} from '../ids.ts';
import {chats} from './chat-stores.ts';
import {openRepls} from '../lifecycle/live.ts';
import {openChatRepl} from '../repl/chat-host.ts';
import type {ReplDisposeMode, ReplParts} from '../repl/session.ts';
import {TabsNotClosed} from '../repl/tabs-not-closed.ts';
import {createPermissions, hasPermission, type AccessMode, type PermissionConfig} from '../engine/permissions.ts';
import {createResultBudget, RESULT_BUDGET_BYTES} from '../tools/common.ts';
import {codeProcedures} from './cli-code.ts';
import {projectTaskProcedures} from './cli-project-tasks.ts';
import {threadOrchestrationProcedures} from './cli-threads.ts';
import {MAX_TIMEOUT_MS, MIN_TIMEOUT_MS} from '../tools/shell.ts';
import {writeNewSessionTmpFile} from '../tools/session-tmp.ts';

export const NEEDS_BINDINGS = true;

export {ADMISSION_REFUSED} from '../repl/chat-host.ts';
const IDLE_CLOSE_MS = 30 * 60_000;
/** A close that left tabs open is tried again after this, doubled each time up to IDLE_CLOSE_MS. */
const CLOSE_RETRY_MS = 60_000;
export const CLI_SKILL_NAMES: ReadonlySet<string> = new Set(['aux', 'google-accounts', 'google-docs', 'google-gmail', 'google-search', 'google-sheets', 'linkedin', 'Messages', 'notion', 'slack', 'youtube']);

interface ReplSession {
  accountId: number;
  accountCreatedAt: number | undefined;
  sessionDir: string;
  runs: Map<string, Promise<unknown>>;
  readonly toolState: unknown;
  cleanupTimer?: NodeJS.Timeout;
  /** Closes that left tabs open, in a row: the next try waits longer. */
  closeFailures?: number;
  activeRuns: number;
  run(code: string, timeoutMs?: number): Promise<unknown>;
  cancel(): void;
  dispose(mode?: ReplDisposeMode): Promise<void>;
}
type CliReplCloseMode = ReplDisposeMode | 'cancel-owned-tabs';

/** A CLI step's whole reply, what it printed and `aux eval`'s answer together, is at most this, a chat step's result budget:
 * under the browser's 64 KB reply, with room for the fields the browser adds. */
export const EVAL_ANSWER_BYTES = RESULT_BUDGET_BYTES;
const PARTS = ['error', 'value', 'console', 'notes'] as const;

/** The longest start of `text` whose JSON is at most `bytes`, cut at a line break when that keeps more than half. */
function startOf(text: string, bytes: number): string {
  let low = 0, high = Math.min(text.length, Math.max(0, bytes));
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (Buffer.byteLength(JSON.stringify(text.slice(0, middle))) <= bytes) low = middle;
    else high = middle - 1;
  }
  const start = text.slice(0, low).replace(/[\uD800-\uDBFF]$/, ''), line = start.lastIndexOf('\n');
  return line > start.length / 2 ? start.slice(0, line) : start;
}

export function evalAnswer(parts: ReplParts, {imagesOmitted, elapsedMs}: {imagesOmitted: number; elapsedMs: number}, save: (json: string) => string, bytes = EVAL_ANSWER_BYTES) {
  const whole = {ok: parts.error === undefined, ...'value' in parts ? {value: parts.value} : {}, console: parts.console,
    ...parts.error === undefined ? {} : {error: parts.error}, notes: parts.notes, imagesOmitted, elapsedMs};
  const json = JSON.stringify(whole), fullBytes = Buffer.byteLength(json);
  if (fullBytes <= bytes) return {...whole, truncated: false};
  const answer: Record<string, unknown> = {ok: whole.ok, imagesOmitted, elapsedMs, truncated: true, cut: [], fullBytes, fullResultPath: save(json)};
  const cut: string[] = [];
  for (const [index, part] of PARTS.entries()) {
    if (!(part in whole)) continue;
    const value = whole[part as keyof typeof whole];
    // Room left, as if every part were named in `cut`, keeping room for the text parts after this one to be at least empty.
    const later = PARTS.slice(index + 1).filter(next => next !== 'value' && next in whole).map(next => `,${JSON.stringify(next)}:""`).join('');
    const left = bytes - Buffer.byteLength(JSON.stringify({...answer, cut: PARTS}) + `,${JSON.stringify(part)}:` + later);
    if (Buffer.byteLength(JSON.stringify(value)) <= left) answer[part] = value;
    else {
      cut.push(part);
      if (part !== 'value') answer[part] = startOf(value as string, left);
    }
  }
  return {...answer, cut};
}

export function create(core: Core, daemon: Daemon, bindings: Bindings): ProcedureRecord {
  const replSessions = new Map<string, ReplSession>();
  const toolTabSessions = new Map<string, string>();
  openRepls.set(daemon, replSessions);
  const accounts = daemon.data.accounts, store = chats(daemon, bindings);
  const sessionTabs = createSessionTabs({database: id => daemon.data.stateSqlite(id), bus: daemon.bus});
  /** The account the CLI started with: still there, and not replaced since (its creation time). */
  const assertAccountInstance = (account: {createdAt: number} | undefined, accountCreatedAt: number | undefined) => {
    if (!account) throw new TRPCError({code: 'NOT_FOUND', message: 'Account not found'});
    if (accountCreatedAt !== undefined && account.createdAt !== accountCreatedAt)
      throw new TRPCError({code: 'CONFLICT', message: 'The Aux account changed since this aux command started. Start a new aux command.'});
    return account;
  };
  const accountInstanceProcedure = core.accountProcedure.input(z.object({accountCreatedAt: z.number().int().nonnegative().optional()}))
    .use(({ctx, input, next}) => {
      assertAccountInstance(accounts.getAccount(ctx.accountId) as {createdAt: number} | undefined, input.accountCreatedAt);
      return next({ctx: {...ctx, accountCreatedAt: input.accountCreatedAt}});
    });
  const binding = cliBinding(daemon);
  const getCliReplSession = (id: string, accountId: number, accountCreatedAt?: number) => {
    const session = replSessions.get(id);
    if (!session || session.accountId !== accountId || accountCreatedAt !== undefined && session.accountCreatedAt !== accountCreatedAt) throw Error('REPL session not found');
    return session;
  };
  const closeCliReplSession = async (id: string, mode?: CliReplCloseMode) => {
    const session = replSessions.get(id);
    if (!session) return;
    clearTimeout(session.cleanupTimer);
    if (mode === 'cancel-owned-tabs') session.cancel();
    try {
      await session.dispose(mode === 'cancel-owned-tabs' ? 'close-owned-tabs' : mode);
      clearTimeout(session.cleanupTimer);
    } catch (error) {
      // Only tabs it could not close keep the session, closed again later the same way (or by the CLI's own close, or the
      // stop's); any other failure came after every cleanup step was tried, so nothing is left to retry.
      if (!(error instanceof TabsNotClosed)) replSessions.delete(id);
      else {
        const wait = Math.min(IDLE_CLOSE_MS, CLOSE_RETRY_MS * 2 ** (session.closeFailures = (session.closeFailures ?? 0) + 1) / 2);
        session.cleanupTimer = setTimeout(() => void closeCliReplSession(id, mode).catch(warnClose(id)), wait).unref();
      }
      throw error;
    }
    replSessions.delete(id);
  };
  const warnClose = (id: string) => (error: unknown) => daemon.logger.warn('[CLI] The REPL session did not close cleanly', {sessionId: id, error});
  const scheduleIdleCleanup = (id: string) => setTimeout(() => void closeCliReplSession(id).catch(warnClose(id)), IDLE_CLOSE_MS).unref();
  daemon.onStop('exec', async () => void await Promise.all([...replSessions.keys()].map(id => closeCliReplSession(id, 'cancel-owned-tabs'))));

  const record = createCliNamespace({accountProcedure: core.accountProcedure, publicProcedure: core.publicProcedure, cli: {
    accountInstanceProcedure, assertAccountInstance, AccountRegistry: accounts, sendCommandToExtension: (command: {method: string}, route: object) => daemon.bridge.runCommand(command, route),
    listCliBrowserProfiles: binding.listCliBrowserProfiles, resolveCliBrowserBinding: binding.resolveCliBrowserBinding,
    async openCliToolTab(ctx: {accountId: number}, bound: {profileId: string; windowId: number; anchorTargetId?: string}, {url, controller}: {url: string; controller: string}) {
      const normalized = normalizeToolController(controller);
      if (!normalized) return undefined;
      const groupTitle = toolTabFolderTitle(normalized);
      const key = `${ctx.accountId}:${bound.profileId}:${bound.windowId}:${normalized}`;
      let holderId = toolTabSessions.get(key);
      const existing = holderId ? store.get(ctx.accountId, holderId) : undefined;
      const existingBinding = existing?.browserBinding as {profileId?: string; windowId?: number; browserMode?: string} | null | undefined;
      const existingController = (existing?.trigger as {controller?: unknown} | null | undefined)?.controller;
      if (!existing || existingBinding?.profileId !== bound.profileId || existingBinding?.windowId !== bound.windowId || (existingBinding?.browserMode ?? 'default') !== 'default' || existingController !== normalized) {
        holderId = nanoid();
        store.insert(ctx.accountId, {
          id: holderId,
          title: `${normalized} Tabs`,
          trigger: {type: 'user', source: 'cli', controller: normalized},
          ephemeral: true,
          incognito: false,
          browserBinding: {profileId: bound.profileId, browserMode: 'default', windowId: bound.windowId},
        });
        toolTabSessions.set(key, holderId);
      }
      const created = await daemon.bridge.runCommand(
        {method: 'Aux.createAgentTab', params: {url, groupTitle, ...bound.anchorTargetId ? {anchorTargetId: bound.anchorTargetId} : {}}},
        {accountId: ctx.accountId, profileId: bound.profileId, browserMode: 'default', windowId: bound.windowId, auxOwner: `${ctx.accountId}:${holderId}`, timeoutMs: 20_000} as never,
      ) as {tabId: number; targetId: string; windowId: number};
      daemon.boundary.sync(() => {
        sessionTabs.insert(ctx.accountId, {sessionId: holderId!, ownership: 'owned', source: 'open_tab', targetId: created.targetId, url, data: {title: url}});
        store.update(ctx.accountId, holderId!, {activeTabTargetId: created.targetId});
      });
      return {ok: true, url, profile: {id: bound.profileId}, windowId: created.windowId, tabId: created.tabId, targetId: created.targetId, controller: normalized, groupTitle};
    },
    // The REPL runs the browse module, as the chat's repl tool says (engine/toolset.ts).
    replDescription: toolText('repl', {repl: {browseModule: true}}).description,
    listCliSkills: async (accountId: number) => collectImmediateSkills(path.join(daemon.data.paths.accountTaskRoot(accountId), 'skills'))
      .filter(skill => skill.enabled && CLI_SKILL_NAMES.has(skill.name) && isAuxSkill(skill.metadata ?? {})).sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0),
    async createCliReplSession(id: string, accountId: number, accountCreatedAt: number | undefined, profileId: string | undefined, controller?: string): Promise<ReplSession> {
      const bound = await binding.resolveCliBrowserBinding(accountId, profileId);
      const normalizedController = normalizeToolController(controller);
      const sessionDir = path.join(daemon.data.paths.accountTaskRoot(accountId), 'sessions', id);
      daemon.boundary.sync(() => mkdirSync(sessionDir, {recursive: true}));
      const chat = store.insert(accountId, {id, title: normalizedController ? `${normalizedController} REPL` : 'Aux CLI REPL', trigger: {type: 'user', source: 'cli', ...normalizedController ? {controller: normalizedController} : {}}, ephemeral: true, incognito: false, cwd: sessionDir,
        browserBinding: {profileId: bound.profileId, browserMode: 'default', windowId: bound.windowId}});
      try {
        const cancellation = new AbortController();
        const permissions = createPermissions(daemon.config);
        const current = () => {
          const row = store.get(accountId, chat.id);
          if (!row) throw new Error('The original CLI chat is unavailable.');
          const mode = (row.permissionMode ?? 'guard') as AccessMode;
          return {mode, permission: permissions.resolvePermission({accountRoot: daemon.data.paths.accountTaskRoot(accountId), permissionMode: mode,
            accountPermission: bindings.settings(accountId).get('permission') as PermissionConfig,
            sessionPermission: row.permission as PermissionConfig | undefined})};
        };
        const permitFile = (mode: 'read' | 'write', absolute: string) => {
          if (hasPermission(current().permission, {type: 'file', path: absolute, mode}) !== 'allow')
            throw new Error(`Permission denied: ${mode === 'read' ? 'reading' : 'writing'} ${absolute} is not allowed for this chat.`);
        };
        const open = () => openChatRepl(daemon, store, accountId, chat.id, sessionDir, {...daemon.launcher ? {launcher: daemon.launcher} : {},
          permit: permitFile,
          permitOutside: async (_toolCallId, absolute, mode) => permitFile(mode, absolute),
        permitTab: async (_toolCallId, {url}) => {
          const {mode, permission} = current(), host = new URL(url).host, said = hasPermission({...permission, rules: {...permission.rules, default: 'ask'}}, {type: 'browser', action: 'read', url});
          if (said === 'deny') throw new Error(`Permission denied: this session may not read ${host} in the browser, so the user's tab there stays unattached.`);
          if (mode === 'guard' && said !== 'allow') throw new Error(`Attaching the user's tab on ${host} needs their yes, and a CLI session can't ask. Ask them to attach it in a chat, or allow reading ${host} for the session.`);
        }});
        let repl = await open();
        return {accountId, accountCreatedAt, sessionDir, runs: new Map(), activeRuns: 0,
          get toolState() {
            return repl.toolState;
          },
          run: async (code: string, timeoutMs?: number) => {
            // A REPL whose browser task ended (the browser quit, or the worker closed the task) can run nothing more: the
            // next run opens a fresh one, as a chat's toolset does (engine/toolset.ts), with this session's chat and folder.
            if (repl.interrupted()) {
              const ended = repl;
              repl = await open();
              void ended.dispose().catch(error => daemon.logger.warn('[CLI] An ended REPL did not close cleanly', {sessionId: id, error}));
            }
            const toolCallId = nanoid(), {parts, ...result} = await repl.run(code, {toolCallId, signal: cancellation.signal, roomBytes: RESULT_BUDGET_BYTES, completion: true, ...timeoutMs === undefined ? {} : {timeoutMs}});
            const write = <T>(work: () => T) => daemon.boundary.sync(work);
            // One budget for the whole reply, which carries the step's text twice (as printed, and apart in `eval`), measured
            // as sent (JSON): `eval` takes what the text leaves, and at least half; the text then has what `eval` left.
            const printed = result.content.flatMap(part => part.type === 'text' ? [part.text] : []).join('\n');
            const escaping = Buffer.byteLength(JSON.stringify(printed)) - Buffer.byteLength(printed);
            const answer = parts && evalAnswer(parts, {imagesOmitted: result.content.filter(part => part.type === 'image').length, elapsedMs: result.details.elapsedMs},
              json => write(() => writeNewSessionTmpFile(sessionDir, `eval-result-${toolCallId.replace(/[^A-Za-z0-9_-]/g, '_')}.json`, json)),
              Math.max(RESULT_BUDGET_BYTES / 2, RESULT_BUDGET_BYTES - Buffer.byteLength(printed) - escaping));
            const left = RESULT_BUDGET_BYTES - (answer ? Buffer.byteLength(JSON.stringify(answer)) : 0) - escaping;
            return {...createResultBudget({taskDir: sessionDir, write}, Math.max(0, left), {absolute: true})
              .fit('repl', toolCallId, {...result, details: {...result.details}}), ...answer ? {eval: answer} : {}};
          },
          cancel: () => cancellation.abort(new DOMException('The CLI REPL was cancelled.', 'AbortError')),
          async dispose(mode) {
            await repl.dispose(mode);
            const keepLineage = (mode ?? 'keep-tabs') === 'keep-tabs'
              && sessionTabs.list(accountId, chat.id).some(row => row.ownership === 'owned');
            if (!keepLineage) store.remove(accountId, chat.id);
          }};
      } catch (error) {
        store.remove(accountId, chat.id);
        throw error;
      }
    },
    replSessions, getCliReplSession, closeCliReplSession, rememberedRuns: REMEMBERED_RUNS_PER_SESSION,
    scheduleIdleCleanup, minTimeoutMs: MIN_TIMEOUT_MS, maxTimeoutMs: MAX_TIMEOUT_MS,
    async runInCliReplSession(session: ReplSession, id: string, code: string, timeoutMs?: number) {
      clearTimeout(session.cleanupTimer);
      session.activeRuns++;
      try {
        return await session.run(code, timeoutMs);
      } finally {
        if (--session.activeRuns === 0 && replSessions.get(id) === session) session.cleanupTimer = scheduleIdleCleanup(id);
      }
    },
  }}) as ProcedureRecord;
  return {...record, ...projectTaskProcedures(core, daemon, bindings), ...threadOrchestrationProcedures(core, daemon, bindings), ...codeProcedures(core, daemon, bindings)} as ProcedureRecord;
}
