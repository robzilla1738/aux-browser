import type {Bindings} from '../bindings.ts';
import type {Daemon} from '../daemon.ts';
import os from 'node:os';
import {eq} from 'drizzle-orm';
import {SessionTabTable} from '../data/schema/state.ts';
import {createSessionTabs} from '../browser/tabs.ts';
import {BROWSER_DEBUG_HOST} from '../browser/browser-cdp.ts';
import apcSchema from '../../../../vendor/aux-daemon/computer/apc-schema.json' with {type: 'json'};
import {cursorGlides} from './live-cursor.ts';
import {macClient} from './index.ts';
import {computerUseFactory} from './bridge.ts';
import {supervisedProcesses} from '../code/processes.ts';
import {typebox} from '../../../../vendor/aux-daemon/own-layer/packages/typebox.mjs';
import {directLauncher} from '../direct-launcher.ts';
import {computerPlaybooks} from './playbooks.ts';

type Session = {id: string; incognito?: boolean; browserBinding?: {profileId?: string; browserMode?: string; spaceId?: string} | null;
  toolState?: {memory?: {space?: string}}; permissionMode?: string | null; parentId?: string | null; routineId?: string | null; channelRouteKey?: string | null;
  trigger?: {type?: string; readOnly?: boolean; headless?: boolean} | null; runtimeConfig?: Record<string, unknown> | null};
export type ComputerContext = {accountId: number; session: Session; suspend(kind: string, toolCallId: string, request: unknown): Promise<unknown>; agentState: {readonly messages: unknown[]};
  /** One program run as the chat's `bash` runs a command (tools/shell.ts `runProgram`): `mac_script`'s way to run anything. */
  command?: (file: string, args: string[], options: {toolCallId: string; signal?: AbortSignal | undefined; timeoutMs?: number | undefined}) => Promise<import('../tools/shell.ts').ProgramRun>;
  /** The chat's temporary folder, which its sandboxed commands may read and write. */
  tmpDir?: string;
  /** The longest edge in pixels a picture of this shape reaches the chat's model at without the provider scaling it,
   * where Aux knows it (engine/picture-size.ts): pictures taken at most this size keep the model's points exact. */
  pictureEdge?: (width: number, height: number) => number | undefined};
type Server = {abort(accountId: number, chatId: string, stopStored: () => void): Promise<unknown>; steer(accountId: number, chatId: string, message: unknown): Promise<unknown>;
  isAttended(accountId: number, chatId: string): boolean; isRunning(accountId: number, chatId: string): boolean;
  /** Whether the chat is run from the user's phone: its latest message came from a paired phone and no Mac window shows it. */
  fromPhone(accountId: number, chatId: string): Promise<boolean>};

export const isHeadlessSessionTrigger = (trigger: Session['trigger']) => trigger?.type === 'routine' || trigger?.type === 'channel' || trigger?.headless === true;
export const isReadOnlySubagent = (session: Session) => session.trigger?.type === 'subagent' && session.trigger.readOnly === true;

const made = new WeakMap<Daemon, Promise<ReturnType<typeof assemble>>>();
/** The Mac tools' apps (finding, opening and bringing one forward: plutil, open), run through this daemon's own supervised
 * launcher (a direct spawn is refused by the native policy), with the system tools' PATH: plutil and open need nothing from
 * the login shell's. */
export function macApps(daemon: Daemon, create: typeof import('../aux-modules.ts')['createMacApps']) {
  const processes = supervisedProcesses(daemon.launcher ?? directLauncher);
  return create({run: async (file: string, args: string[]) => {
    const result = await processes.capture(file, args, {cwd: '/', env: {PATH: '/usr/bin:/bin:/usr/sbin:/sbin', HOME: process.env.HOME ?? '/'}, timeoutMs: 10_000});
    if (result.exitCode !== 0) throw new Error((result.stderr || result.error?.message || `${file.split('/').at(-1)} failed`).trim());
    return result;
  }});
}

/** The tools once a chat has made them, else undefined: nothing is loaded for a reader that only looks. */
export const loadedComputerTools = (daemon: Daemon) => made.get(daemon);

/** The daemon's Computer Use tools, made once. */
export function computerTools(daemon: Daemon, bindings: Bindings, server: Server) {
  let tools = made.get(daemon);
  if (!tools) made.set(daemon, tools = (async () => assemble(daemon, bindings, server, await import('../aux-modules.ts')))());
  return tools;
}

function assemble(daemon: Daemon, bindings: Bindings, server: Server, modules: typeof import('../aux-modules.ts')) {
  const {createComputerUse, createRenderer, daemonTransport, createMacApps, createMacTools, createMacScriptTool, createHandoffTool, settingsApprovals} = modules;
  const apps = macApps(daemon, createMacApps);
  const store = createSessionTabs({database: accountId => bindings.stateDb(accountId).$client, bus: daemon.bus});
  const tabs = (accountId: number) => bindings.stateDb(accountId).$client;
  const settings = (accountId: number) => bindings.settings(accountId);
  const experimental = (accountId: number) => (settings(accountId).get('experimental') ?? {}) as Record<string, unknown>;
  const t = {
    settings,
    isReadOnlySubagent, isHeadlessSessionTrigger,
    GlobalAgentSessionServer: server,
    get cdpHost() {
      const host = daemon.browserHost;
      return (typeof host === 'function' ? host() : host) ?? BROWSER_DEBUG_HOST;
    },
    // Absent outside Aux's native host: the transport then refuses before it contacts the browser.
    signInstallationChallenge: daemon.signWithInstallationKey,
    // The chat's session tabs (Computer Use's surfaces are rows with source `computer-use`).
    getSessionTab: (accountId: number, id: string) => tabs(accountId).prepare('SELECT * FROM session_tabs WHERE id = ?').get(id),
    getSessionTabByTargetId: (accountId: number, sessionId: string, targetId: string) => tabs(accountId).prepare('SELECT * FROM session_tabs WHERE session_id = ? AND target_id = ?').get(sessionId, targetId),
    insertSessionTab: (accountId: number, tab: {sessionId: string; targetId: string; url?: string; ownership: string; source: string; data?: unknown}) => store.insert(accountId, tab as never),
    updateSessionTab: (accountId: number, id: string, changes: Record<string, unknown>) => store.update(accountId, id, changes as never),
    removeSessionTab: (accountId: number, id: string) => store.remove(accountId, id),
    stateDb: bindings.stateDb, SessionTabTable, eq,
    AccountRegistry: daemon.data.accounts,
  };
  const playbooks = (accountId: number) => computerPlaybooks(daemon, accountId);
  const computer = createComputerUse({typebox, tools: t, playbooks, transport: daemonTransport(t), render: createRenderer(apcSchema), enabled: (accountId: number) => experimental(accountId).computerUse === true} as never);
  const playbookSpace = async ({accountId, session}: ComputerContext) => {
    const binding = session.browserBinding;
    const known = binding?.spaceId || session.toolState?.memory?.space;
    if (known) return known;
    if (!binding?.profileId) return 'home';
    if (binding.browserMode && binding.browserMode !== 'default') return;
    const resolved = await daemon.bridge.runCommand({method: 'Aux.memorySpace', params: {}}, {accountId, profileId: binding.profileId, browserMode: 'default'}).catch(() => null);
    const space = resolved as {how?: unknown; spaceId?: unknown} | null;
    return (space?.how === 'window' || space?.how === 'only') && typeof space.spaceId === 'string' ? space.spaceId : undefined;
  };
  const mac = createMacTools({typebox, tools: t, playbooks, playbookSpace, client: ({accountId}: {accountId: number}) => macClient(daemon, accountId, modules),
    stop: (context: ComputerContext) => server.abort(context.accountId, context.session.id, () => {}).catch(() => {}),
    approvals: settingsApprovals((accountId: number) => settings(accountId)), apps,
    onView: (accountId: number, sessionId: string) => void daemon.bus.emit('session:mac-view', {accountId, sessionId})
      .catch(error => daemon.logger.warn('[ComputerUse] Live view notification failed', {error})),
    animate: (context: ComputerContext) => cursorGlides(daemon, context.accountId, context.session.id, experimental(context.accountId).computerUseAnimate !== false),
    isRunning: ({accountId, session}: ComputerContext) => experimental(accountId).computerUseApps === true && server.isRunning(accountId, session.id),
    // From the phone, an app comes to the front before pointer or keyboard input; from the Mac it never does.
    fromPhone: ({accountId, session}: ComputerContext) => server.fromPhone(accountId, session.id),
  } as never);
  const handoff = createHandoffTool({typebox, tools: t,
    bringForward: (context: ComputerContext, where: unknown) => experimental(context.accountId).computerUseBringForward === true ? mac.bringForward(context, where) : false} as never);
  const macAllowed = (context: ComputerContext) => process.platform === 'darwin' && experimental(context.accountId).computerUseApps === true && computerUseFactory() !== null;
  // `mac_script` (D-1) needs no actuation helper: a Mac with the Mac tools turned on, and a chat that runs commands.
  const scriptAllowed = (context: ComputerContext) => process.platform === 'darwin' && experimental(context.accountId).computerUseApps === true && !!context.command;
  const script = (context: ComputerContext) => createMacScriptTool({typebox, command: context.command!, tmpDir: context.tmpDir ?? os.tmpdir(),
    resolveApp: async (name: string) => ((await apps.resolve(name)) as {matches: {path: string}[]}).matches[0]?.path ?? null});
  // A handshake that fails leaves a chat with no browser tools and nothing else to show for it, so each new reason is
  // logged by name (a missing installation key signer among them: the dev-ui-186 host run).
  let noted: string | undefined;
  const noteStatus = () => {
    const {status, detail} = computer.status() as {status: string; detail?: string};
    const key = status === 'ready' || status === 'unchecked' ? undefined : `${status}: ${detail ?? ''}`;
    if (key && key !== noted) daemon.logger.warn('[ComputerUse] The browser tools are not offered: the browser handshake failed', {status, detail});
    noted = key;
  };
  async function prepare(accountId: number) {
    await computer.prepare({accountId});
    noteStatus();
  }
  const stopWatching = daemon.bridge.onConnect?.(({accountId}) => {
    if (computer.status().status !== 'ready') void prepare(accountId).catch(error => daemon.logger.warn('[ComputerUse] Discovery failed', {error}));
  });
  if (stopWatching) daemon.onStop('computer-use', stopWatching);
  return {
    prepare,
    configurationKey: computer.configurationKey,
    retryUnavailable(accountId: number) {
      const {status} = computer.status();
      if (status === 'unchecked' || status === 'unreachable') return prepare(accountId);
    },
    forChat(context: ComputerContext): unknown[] {
      const browser = computer.tools(context) as unknown[], apps = macAllowed(context) ? mac(context) as unknown[] : [];
      return [...browser, ...apps, ...scriptAllowed(context) ? [script(context)] : [], ...browser.length || apps.length ? [handoff(context)] : []];
    },
    /** The chat's context was compacted (engine/session.ts `onCompacted`): what the model had read of its pages and windows
     * is gone from it, so each one's next result is the whole view or window again, not only what changed. Tools key a
     * chat by its id alone, as their contexts do. */
    forgetSeen(accountId: number, chatId: string): void {
      void import('../repl/session.ts').then(({forgetReplSeen}) => forgetReplSeen(accountId, chatId)).catch(() => undefined);
      (computer as {forgetSeen(sessionId: string): void}).forgetSeen(chatId);
      mac.forgetSeen(accountId, chatId);
    },
    releaseMacChat: (accountId: number, chatId: string) => mac.releaseChat(accountId, chatId),
    /** The chat's agent page it read last, background tab or headless, for the phone's live view. */
    watchable: (chatId: string) => (computer as {watchable(sessionId: string): {targetId: string; url: string; kind: string} | null}).watchable(chatId),
    ownedBrowserChats: (accountId: number): string[] => computer.ownedChats(accountId),
    /** A chat's owned session tabs: Computer Use's closed through the operator; the rest returned for the ordinary close. */
    closeChatTabs: (accountId: number, chatId: string, rows: {id: string; source?: string}[]) => computer.closeChatTabs(accountId, chatId, rows),
  };
}
