import {randomUUID} from 'node:crypto';
import path from 'node:path';
import type {Daemon} from '../daemon.ts';
import {nativeBinding} from '../native.ts';
import {bundledRecordingEncoder} from '../browse/recorder.ts';
import type {ContextTab, ReplBackgroundJob, ReplDisposeMode} from './session.ts';
import {ReplStateStore, sharedWarmReplLru} from './state-store.ts';
import type {Tool} from '../tools/common.ts';
import {accessOf} from '../engine/permissions.ts';
import {ensureTaskFolder, writeNewSessionFile} from '../tools/session-tmp.ts';
import {createImageBytesPreparer} from '../tools/model-images.ts';
import {directLauncher} from '../direct-launcher.ts';
import {toolTabFolderTitle} from '../browser/tool-folder.ts';
import type {DisplayedImage} from './sandbox.ts';

/** The rows whose attachments the person chose (engine/convert.ts reads the same ones). */
const USER_ATTACHMENT_ROWS: ReadonlySet<unknown> = new Set(['user-message-metadata', 'user', 'steering']);

type AttachmentRow = {role?: unknown; attachments?: unknown};
/** A tab the person chose in one attachment, with the browser's reference: a tab attached (the composer's tab chip is one), or
 * the page a selection came from. */
const chosenTab = (item: unknown) => {
  const {type, sourceTab} = (item ?? {}) as {type?: unknown; sourceTab?: unknown};
  const tab = (type === 'tab' ? item : type === 'selection' ? sourceTab : undefined) as {targetId?: unknown; url?: unknown; documentCapability?: unknown; unreachable?: unknown} | undefined;
  return tab && typeof tab.targetId === 'string' && tab.targetId && typeof tab.url === 'string' && tab.url && typeof tab.documentCapability === 'string'
    && tab.documentCapability && tab.unreachable !== true ? tab as {targetId: string; url: string; documentCapability: string} : undefined;
};
/** A chat's latest turn as its row has it (data/turns.ts): the message that began it (a first message's metadata row, then
 * its user row) and the steers sent during it. */
export interface LatestTurn {
  turnId?: string | null;
  jsonlReadOffset?: number;
  userMessage?: unknown;
  steeringMessages?: unknown;
}
/** The tab the person's newest message names, and a key for that message: the turn's last steer, else the message that began
 * it. The first tab it attached wins, as the prompt's note names it first. */
export function latestContextTab(turn: LatestTurn | undefined): {targetId: string; key: string} | undefined {
  if (!turn) return undefined;
  const steers = Array.isArray(turn.steeringMessages) ? turn.steeringMessages as AttachmentRow[] : [];
  const message = steers.length ? steers.slice(-1) : Array.isArray(turn.userMessage) ? turn.userMessage as AttachmentRow[] : [];
  const tab = message.filter(row => USER_ATTACHMENT_ROWS.has(row?.role) && Array.isArray(row.attachments))
    .flatMap(row => row.attachments as unknown[]).map(chosenTab).find(Boolean);
  return tab && {targetId: tab.targetId, key: `${turn.turnId ?? turn.jsonlReadOffset}:${steers.length}:${tab.targetId}`};
}

export const ADMISSION_REFUSED = 'The original regular browser account, session or window changed.';

/** The images a REPL step shows go to the model as `read_file`'s do (TOOL-4): through the daemon's one preparer for images
 * held in memory (tools/model-images.ts), which keeps none of them. */
const displayPreparers = new WeakMap<Daemon, ReturnType<typeof createImageBytesPreparer>>();
function displayPreparer(daemon: Daemon) {
  let prepare = displayPreparers.get(daemon);
  if (!prepare) displayPreparers.set(daemon, prepare = createImageBytesPreparer({launcher: daemon.launcher ?? directLauncher, tmpDir: path.join(daemon.config.controlHome, 'cache', 'model-images')}));
  return (image: DisplayedImage): Promise<DisplayedImage | undefined> => daemon.boundary.awaited(async () => {
    const made = await prepare(Buffer.from(image.data, 'base64'));
    return made && {data: made.data, mimeType: made.mimeType};
  });
}

interface ChatRow {
  id: string;
  createdAt: Date;
  incognito?: boolean;
  browserBinding?: unknown;
  permissionMode?: string;
  routineId?: string | null;
  channelRouteKey?: string | null;
  runtimeConfig?: Record<string, unknown> | null;
  toolState?: unknown;
  trigger?: {type?: string; headless?: boolean; controller?: string; source?: string} | null;
  status?: string;
}
const TURN_ENDED: ReadonlySet<string> = new Set(['idle', 'errored', 'interrupted', 'aborted']);
const headless = (chat: ChatRow) => !!chat.routineId || !!chat.channelRouteKey || chat.trigger?.type === 'routine' || chat.trigger?.type === 'channel' || chat.trigger?.headless === true;
export interface ChatRepl {
  readonly toolState: unknown;
  /** The chat's bound DevTools client, for the daemon's own reads through the chat's browser (websearch's fetch). */
  send(method: string, params?: Record<string, unknown>, sessionId?: string): Promise<unknown>;
  run(code: string, options?: {signal?: AbortSignal; toolCallId?: string; timeoutMs?: number; roomBytes?: number; completion?: boolean}): Promise<Awaited<ReturnType<Awaited<ReturnType<typeof import('./session.ts').createReplSession>>['run']>>>;
  /** The page the agent works in now, for the chat's live view (remote/live-view.ts); none without one. */
  currentPage(): import('../browser/world.ts').Page | null;
  /** Direct Browser-as-IDE console, network, screenshot-diff and preview error accessors. */
  getConsole?: import('./session.ts').ReplSession['getConsole'];
  getNetwork?: import('./session.ts').ReplSession['getNetwork'];
  networkAction?: import('./session.ts').ReplSession['networkAction'];
  diffScreenshot?: import('./session.ts').ReplSession['diffScreenshot'];
  getPreviewErrors?: import('./session.ts').ReplSession['getPreviewErrors'];
  clearPreviewErrors?: import('./session.ts').ReplSession['clearPreviewErrors'];
  releasePage(targetId: string): Promise<boolean>;
  /** Closes a tab the chat holds (a borrowed one is only let go), as the tab list's remove asks; false when it holds none. */
  closeTab(targetId: string): Promise<boolean>;
  /** websearch's read of a results page where it renders (tools/rendered-search.ts): a background agent tab, opened and
   * closed for the read, outside the chat's own tab list. */
  readSource(url: string, query: string, permit: (url: string) => void, signal?: AbortSignal, maxChars?: number): Promise<import('../browse/source-page.ts').SourcePage>;
  renderSearch(url: string, signal?: AbortSignal, showChallenge?: () => boolean, waitMs?: number): Promise<{url: string; results: import('../tools/websearch.ts').SearchResult[]; challenge: boolean; consent: boolean; shown?: boolean}>;
  /** webfetch's read of a page a plain fetch can't pass, where it renders (tools/rendered-search.ts `readRenderedPage`). */
  renderPage(url: string, permit: (url: string) => void, signal?: AbortSignal, showChallenge?: () => boolean): Promise<import('../tools/rendered-search.ts').PageRead>;
  /** The cookies the browser would send to an https address being fetched now (bound-actions.ts `cookiesFor`). */
  cookiesFor(url: string, crossSite?: boolean): Promise<string>;
  /** Runs host work with the running REPL step clock paused (e.g., an approval card raised by a nested `tools.*` call). */
  hold?<T>(work: () => Promise<T>): Promise<T>;
  dispose(mode?: ReplDisposeMode): Promise<void>;
  /** Whether this REPL can run nothing more, so the toolset opens a new one: it is closing, or its browser task ended (the
   * browser quit, or the worker closed the task itself: bound-actions.ts `TASK_CLOSING`). A step that was stopped or timed out doesn't count: the session starts a fresh interpreter for the next
   * step in place, keeping the chat's page and tabs (session.ts `renewIfStopped`). */
  interrupted(): boolean;
}

/** Active `ChatRepl` registry per daemon so IDE context panels (`code.contextConsole`, `code.contextNetwork`,
 * `code.previewErrors`) inspect live CDP capture buffers without spawning a new browser task. */
const liveChatRepls = new WeakMap<Daemon, Map<string, ChatRepl>>();
const liveReplKey = (accountId: number, chatId: string) => `${accountId}:${chatId}`;
export function getLiveChatRepl(daemon: Daemon, accountId: number, chatId: string): ChatRepl | undefined {
  return liveChatRepls.get(daemon)?.get(liveReplKey(accountId, chatId));
}

/** Opens the REPL for `chatId`, whose task folder is `sessionDir`; refused unless the chat has a route and this Mac's native
 * host gives its selected session. */
export async function openChatRepl(daemon: Daemon, store: {get(accountId: number, chatId: string): ChatRow | undefined; update(accountId: number, chatId: string, fields: object): unknown;
  listAllMessageRows(accountId: number, chatId: string): Promise<{msg: Record<string, unknown>}[]>; getLatestTurn(accountId: number, chatId: string): LatestTurn | undefined}, accountId: number, chatId: string, sessionDir: string,
  {confirm, permit, permitOutside, permitTab, alwaysAllowed, grantAlways, launcher, releaseIdle, replaced, codeTools, cwd, promoteOnTimeout, onBackgroundTimeout, onBackgroundComplete}: {confirm?: (toolCallId: string, card: unknown, signal: AbortSignal) => Promise<unknown>;
    releaseIdle?: ((targetId: string) => Promise<void>) | undefined;
    permit?: ((mode: 'read' | 'write', absolute: string) => void | Promise<void>) | undefined;
    permitOutside?: ((toolCallId: string, file: string, mode: 'read' | 'write', signal: AbortSignal) => Promise<void>) | undefined;
    permitTab?: ((toolCallId: string, tab: {targetId: string; url: string; title: string}, signal: AbortSignal) => Promise<void>) | undefined;
    alwaysAllowed?: ((grant: {kind: 'action' | 'network'; host: string}) => boolean) | undefined;
    grantAlways?: ((grant: {kind: 'action' | 'network'; host: string}) => void) | undefined;
    launcher?: import('../tools/shell.ts').Launcher | undefined;
    /** It replaces the chat's REPL whose browser task ended (`interrupted`). */
    replaced?: boolean | undefined;
    /** Unified CodeMode RPC tools exposed under `tools.<namespace>.<name>(args)`. */
    codeTools?: readonly Tool<any>[] | undefined;
    cwd?: string | undefined;
    promoteOnTimeout?: boolean | undefined;
    onBackgroundTimeout?: ((job: ReplBackgroundJob) => void) | undefined;
    onBackgroundComplete?: ((job: ReplBackgroundJob) => void) | undefined} = {}): Promise<ChatRepl> {
  const {accounts} = daemon.data, chat = store.get(accountId, chatId);
  const route = chat?.browserBinding as {profileId?: string; browserMode?: string; windowId?: number} | null | undefined;
  if (!chat || !route?.profileId || !Number.isInteger(route.windowId) || (route.browserMode ?? 'default') !== 'default') throw new Error(ADMISSION_REFUSED);
  const {profileId, windowId} = route as {profileId: string; windowId: number};
  const {externalOwners, selectedAccountIdentity} = await import('../auth/external-owner.ts');
  // The chat's task folder first: the native host refuses a chat without it (a REPL may open on a chat not yet run).
  ensureTaskFolder(daemon, accountId, chatId);
  const selected = daemon.selectedSessions?.capture(accountId, chatId, selectedAccountIdentity(accounts, externalOwners(accounts), accountId, profileId));
  if (!selected) throw new Error(ADMISSION_REFUSED);
  let tab: import('../browser/bound-actions.ts').BoundCdp | undefined, files: import('./files.ts').ReplFiles | undefined;
  try {
    const start = accounts.requireAccount(accountId), began = JSON.stringify([accountId, profileId, 'default', windowId]);
    // Before every host operation: the same account, chat, route and native session, and the session's folder is the chat's.
    const admit = () => {
      const account = accounts.getAccount(accountId), row = store.get(accountId, chatId), now = row?.browserBinding as typeof route;
      const same = !!account && account.createdAt === start.createdAt && account.incarnationId === start.incarnationId && !!row && row.createdAt.getTime() === chat.createdAt.getTime()
        && Number.isInteger(now?.windowId) && JSON.stringify([accountId, now?.profileId, now?.browserMode ?? 'default', now?.windowId]) === began;
      if (!same) throw new Error(ADMISSION_REFUSED);
      try {
        selected.assertCurrent();
      } catch {
        throw new Error(ADMISSION_REFUSED);
      }
      if (path.resolve(selected.taskDir) !== path.resolve(sessionDir)) throw new Error(ADMISSION_REFUSED);
    };
    const [{createBoundCdp, askFirstCard, NOT_TASK_TAB}, {observeTargetNative}, {createReplSession, PREVIEW_NEEDS_CHAT, CLOSING_MESSAGE}, {askFirstClient}, {askFirstContext}, {followInstead, Refusal}] = await Promise.all([
      import('../browser/bound-actions.ts'), import('../browser/aux-actor-observe.ts'), import('./session.ts'), import('../agent/ask-first/client.ts'), import('../agent/ask-first/chat.ts'), import('../agent/ask-first/rules.ts')]);
    const {createSessionTabs} = await import('../browser/tabs.ts');
    const sessionTabs = createSessionTabs({database: id => daemon.data.stateSqlite(id), bus: daemon.bus});
    const controller = (() => {
      if (typeof chat.trigger?.controller === 'string' && chat.trigger.controller.trim()) return chat.trigger.controller.trim();
      for (const entry of sessionTabs.lineage(accountId, [chatId])) {
        const candidate = (entry.trigger as {controller?: unknown} | null)?.controller;
        if (typeof candidate === 'string' && candidate.trim()) return candidate.trim();
      }
      return undefined;
    })();
    const groupTitle = controller ? toolTabFolderTitle(controller) : undefined;
    tab = await createBoundCdp({bridge: daemon.bridge, registry: accounts, chat: () => store.get(accountId, chatId) as never, accountId, profileId, chatId, windowId,
      ...groupTitle ? {groupTitle} : {},
      // The chat's own agent tabs (its owned rows: a tab browser_open made, one an earlier REPL of the chat opened) are its
      // REPL's to drive too, not only the ones this REPL opened (709 refused them: TabNotAttachedError).
      agentTabFor: targetId => {
        admit();
        return sessionTabs.getByTargetId(accountId, chatId, targetId)?.ownership === 'owned';
      },
      referenceFor: async targetId => {
        admit();
        const rows = await store.listAllMessageRows(accountId, chatId);
        admit();
        // Only this chat's user attachments carry the person's native selection. IDs, anchors and model/tool output do not. They
        // are where the conversion reads them (engine/convert.ts): a first message's metadata row, a later message's own user
        // row (the chat socket folds them in), a steer's row.
        for (const {msg} of rows.toReversed()) {
          if (!USER_ATTACHMENT_ROWS.has(msg.role) || !Array.isArray(msg.attachments)) continue;
          for (const item of msg.attachments.toReversed()) {
            // A tab attached, or the page a selection came from (its `sourceTab`), each with the browser's reference.
            const tab = chosenTab(item);
            if (tab?.targetId === targetId) return {targetId, url: tab.url, documentCapability: tab.documentCapability};
          }
        }
        return undefined;
      },
      // The person's tab the agent named in the running step: the chat's access mode decides, the step's clock held while a
      // card waits. Outside a step nothing names it, and it stays refused as before.
      ...permitTab ? {personTabFor: async (tab: {targetId: string; url: string; title: string}) => {
        admit();
        const owner = step;
        if (!owner) throw new Error(NOT_TASK_TAB);
        await holdStep(() => permitTab(owner.toolCallId, tab, owner.signal));
        admit();
      }} : {},
      noteUntracked: () => daemon.boundary.noteUntracked(),
      // The chat's row changes as the store tells of it: an update (its browser binding) or its deletion.
      chatChanges: bump => {
        const offs = ['session:updated', 'session:deleted', 'session:created'].map(name => daemon.bus.on(name, ({data}) => {
          if (data?.accountId === accountId && data?.sessionId === chatId) bump();
        }));
        return () => { for (const off of offs) off(); };
      }});
    let step: {stepId: string; toolCallId: string; signal: AbortSignal} | undefined, cards: Promise<unknown> = Promise.resolve();
    let replSession: import('./session.ts').ReplSession | undefined;
    const holdStep = <T>(work: () => Promise<T>) => replSession ? replSession.hold(work) : work();
    const askCard = <T>(work: (owner: NonNullable<typeof step>) => Promise<T>, signal?: AbortSignal): Promise<T | undefined> => {
      const owner = step;
      const asked = holdStep(() => cards.then(() => {
        if (!owner || !step || step.toolCallId !== owner.toolCallId || (signal && owner.signal !== signal)) return undefined;
        owner.signal.throwIfAborted();
        const done = askFirstCard(`${accountId}:${chatId}`);
        return work(owner).finally(done);
      }));
      cards = asked.catch(() => undefined);
      return asked;
    };
    const guarded = askFirstClient(tab as never, askFirstContext({raw: tab as never, sessionDir, boundary: daemon.boundary,
      chat: () => {
        const row = store.get(accountId, chatId);
        return row && {finalConfirm: row.runtimeConfig?.finalConfirm === true, readOnly: accessOf(row) === 'read-only', headless: headless(row)};
      },
      step: () => step,
      onIllegalWatch: (from, event) => daemon.logger.warn('[AskFirst] Illegal session watch move', {accountId, chatId, from, event}),
      ...confirm ? {suspend: (card: {id?: string}, signal?: AbortSignal) =>
        askCard(owner => confirm(owner.toolCallId, card, owner.signal), signal)} : {},
      ...alwaysAllowed ? {alwaysAllowed} : {},
      ...grantAlways ? {grantAlways} : {},
    }));
    const notify = (title: string, message: string) => daemon.bridge.runCommand({method: 'Aux.showNotification', params: {title, message, type: 'basic', requireInteraction: true}},
      {accountId, profileId, browserMode: 'default', windowId});
    const {createReplFiles} = await import('./files.ts');
    files = createReplFiles({scope: selected.files, taskDir: sessionDir, admit, toolCallId: () => step?.signal.aborted ? undefined : step?.toolCallId,
      directTmp: () => {
        const row = store.get(accountId, chatId);
        return !!row && accessOf(row) === 'full-access';
      },
      ...permit ? {permit: (access: import('./files.ts').FileAccess) => permit(access.mode, access.path)} : {},
      ...permitOutside ? {permitOutside: (access: import('./files.ts').FileAccess) => {
        if (!step || step.toolCallId !== access.toolCallId) throw new Error(ADMISSION_REFUSED);
        return permitOutside(access.toolCallId, access.path, access.mode, step.signal);
      }} : {}});
    // The signed app owns the encoder. A plain development daemon may use its login PATH.
    const launch = launcher ? {launcher, loginPath: async () => (await import('../mcp/mcp.ts')).launcherHost(launcher).loginShellPath?.(),
      ...nativeBinding() ? {bundledFfmpeg: bundledRecordingEncoder(process.execPath)} : {}} : undefined;
    const readPick = async (id: string) => ((await daemon.bridge.runCommand({method: 'Aux.readPick', params: {id}}, {accountId, profileId, browserMode: 'default', windowId})) as {pick?: unknown} | undefined)?.pick as never;
    const write = <T>(work: () => T) => daemon.boundary.sync(work);
    /** The chat's own row for a tab: one this REPL opened, one an earlier REPL of the chat opened (taken back after a restart),
     * one `browser_open` made. A tab the person lent has none. */
    const ownedRow = (targetId: string) => {
      const row = sessionTabs.getByTargetId(accountId, chatId, targetId);
      return row?.ownership === 'owned' ? row : undefined;
    };
    const tabs = {
      keepResearchTab(targetId: string, url: string) {
        try {
          admit();
          if (!ownedRow(targetId)) write(() => sessionTabs.insert(accountId, {
            sessionId: chatId, ownership: 'owned', source: 'open_tab', targetId, url, data: {},
          }));
          return true;
        } catch (error) {
          daemon.logger.warn('[REPL] Could not retain research tab', {chatId, error});
          return false;
        }
      },
      async opened(page: {targetId: string; url(): string; title(): Promise<string>; viewportSize(): Promise<unknown>}) {
        const [title, viewport] = await Promise.all([page.title().catch(() => ''), page.viewportSize().catch(() => undefined)]);
        try {
          write(() => sessionTabs.insert(accountId, {sessionId: chatId, ownership: 'owned', source: 'open_tab', targetId: page.targetId, url: page.url(), data: {title, ...viewport ? {viewport} : {}}}));
          write(() => store.update(accountId, chatId, {activeTabTargetId: page.targetId}));
        } catch (error) {
          daemon.logger.warn('[REPL] The opened tab was not recorded', {chatId, error: error instanceof Error ? error.message : String(error)});
        }
      },
      async navigated(page: {targetId: string; url(): string; title(): Promise<string>}) {
        const url = page.url();
        if (!url || url === 'about:blank') return;
        const current = ownedRow(page.targetId);
        if (!current) return;
        const title = await page.title().catch(() => '');
        const existingTitle = typeof current.data?.title === 'string' ? current.data.title : '';
        if (current.url === url && (!title || title === existingTitle)) return;
        write(() => sessionTabs.update(accountId, current.id, {url, data: {...current.data, ...title ? {title} : {}}}));
      },
      async snapshotTaken(page: {targetId: string; url(): string; title(): Promise<string>}, snapshot: {tree: string}) {
        const title = await page.title().catch(() => '');
        const current = ownedRow(page.targetId);
        if (current) write(() => sessionTabs.update(accountId, current.id, {url: page.url(), data: {...current.data, ...title ? {title} : {}, snapshot: JSON.stringify({tree: snapshot.tree})}}));
      },
      // The row goes with the tab, and with it the chat's active tab: a later REPL takes back no tab that is gone.
      closed(targetId: string) {
        const row = ownedRow(targetId);
        if (row) write(() => sessionTabs.remove(accountId, row.id));
        const active = (store.get(accountId, chatId) as {activeTabTargetId?: string | null} | undefined)?.activeTabTargetId;
        if (active === targetId) write(() => store.update(accountId, chatId, {activeTabTargetId: null}));
      },
    };
    // Each message can select a new page once in this REPL. A fresh task first takes the chat's own page back when it has one.
    type ContextState = {repl?: {contextKey?: string; releasedContextKey?: string}};
    const contextState = () => (store.get(accountId, chatId)?.toolState ?? {}) as ContextState;
    const updateContext = (fields: NonNullable<ContextState['repl']>) => write(() => {
      const state = contextState();
      store.update(accountId, chatId, {toolState: {...state, repl: {...state.repl, ...fields}}});
    });
    let handledContext: string | undefined;
    const contextTab = (): ContextTab | undefined => {
      admit();
      const named = latestContextTab(store.getLatestTurn(accountId, chatId));
      const state = contextState().repl;
      if (!named || handledContext === named.key || state?.releasedContextKey === named.key) return undefined;
      const restore = state?.contextKey === named.key;
      return {targetId: named.targetId, restore, taken: outcome => {
        handledContext = named.key;
        if (outcome === 'declined') updateContext({releasedContextKey: named.key});
        else if (!restore) updateContext({contextKey: named.key});
      }};
    };
    const contextReleased = (targetId: string) => {
      admit();
      const named = latestContextTab(store.getLatestTurn(accountId, chatId));
      if (named?.targetId === targetId) updateContext({releasedContextKey: named.key});
    };
    // Else the chat's own tab it last worked in, falling back to any other live owned tab newest-first.
    const chatTab = () => {
      admit();
      const id = (store.get(accountId, chatId) as {activeTabTargetId?: string | null} | undefined)?.activeTabTargetId;
      return id && ownedRow(id) ? id : undefined;
    };
    const chatTabs = () => {
      admit();
      const ordered: string[] = [];
      const active = (store.get(accountId, chatId) as {activeTabTargetId?: string | null} | undefined)?.activeTabTargetId;
      if (active && ownedRow(active)) ordered.push(active);
      const owned = sessionTabs.list(accountId, chatId).filter(row => row.ownership === 'owned').reverse();
      for (const row of owned) if (!ordered.includes(row.targetId)) ordered.push(row.targetId);
      return ordered;
    };
    const preview = async (url: string) => {
      await (await daemon.api()).warm(['code']);
      const code = (globalThis as {__auxCode?: {requestPreview(accountId: number, chatId: string, url: string): {url: string}}}).__auxCode;
      if (!code) throw new Error(PREVIEW_NEEDS_CHAT);
      return code.requestPreview(accountId, chatId, url);
    };
    const sites = confirm ? {
      asksFirst: () => {
        const row = store.get(accountId, chatId);
        return !!row && row.runtimeConfig?.finalConfirm === true && accessOf(row) !== 'read-only' && !headless(row);
      },
      confirm: async ({reason}: {reason: string}) => {
        if (!step || step.signal.aborted) return false;
        const answer = await askCard(async owner => {
          const id = `${owner.toolCallId}_confirm_${randomUUID().replaceAll('-', '')}`;
          let artifact;
          const page = replSession?.currentPage();
          const png = page ? await page.screenshot().catch(() => undefined) : undefined;
          if (png) {
            const file = await daemon.boundary.awaited(async () => writeNewSessionFile(sessionDir, ['artifacts', '.confirm'], `confirm-${id.slice(-12)}.png`, png));
            artifact = {type: 'screenshot', path: file, alt: 'The page as it is now'};
          }
          owner.signal.throwIfAborted();
          return await confirm(owner.toolCallId, {id, title: 'Confirm before Aux continues', message: reason, ...artifact ? {artifact} : {}}, owner.signal) as {verdict?: string; instruction?: string} | undefined;
        });
        if (answer?.verdict === 'confirm') return true;
        const instruction = (answer?.verdict === 'deny' || answer?.verdict === 'cancel') && typeof answer.instruction === 'string' && answer.instruction ? answer.instruction : undefined;
        if (instruction) throw new Refusal(followInstead(instruction));
        return false;
      },
    } : undefined;
    const observeNative = daemon.signWithInstallationKey && daemon.bridge.browserCdp
      ? async (targetId: string) => observeTargetNative(await daemon.bridge.browserCdp!(), targetId, {partition: JSON.stringify(['repl', accountId, profileId, windowId, chatId])})
      : undefined;
    // Lazy browser-level AuxActor console client: attaches `cdp.onEvent` before sending `AuxActor.watchConsole`
    // so neither `page.console` nor `browser_console` ever wakes V8's inspector (`Runtime.enable`), and never opens
    // a browser CDP socket on tabs that never read console.
    const actorConsole = daemon.signWithInstallationKey && daemon.bridge.browserCdp
      ? (() => {
        let attachedCdp: Promise<import('../browser/browser-cdp.ts').BrowserCdp> | undefined;
        const listeners = new Set<(event: {method: string; params: unknown; sessionId?: string}) => void>();
        let stopBrowser: (() => void) | undefined;
        const connect = () => {
          if (!attachedCdp) {
            attachedCdp = daemon.bridge.browserCdp!().then(cdp => {
              if (!listeners.size) {
                attachedCdp = undefined;
                return cdp;
              }
              stopBrowser ??= cdp.onEvent(event => {
                if (event.method !== 'AuxActor.consoleMessage') return;
                for (const fn of [...listeners]) fn(event);
              });
              return cdp;
            }, error => {
              attachedCdp = undefined;
              throw error;
            });
          }
          return attachedCdp;
        };
        return {
          async send(method: string, params?: Record<string, unknown>) {
            const cdp = await connect();
            return cdp.send(method, params);
          },
          onEvent(listener: (event: {method: string; params: unknown; sessionId?: string}) => void) {
            listeners.add(listener);
            return () => {
              listeners.delete(listener);
              if (!listeners.size) {
                stopBrowser?.();
                stopBrowser = undefined;
                attachedCdp = undefined;
              }
            };
          },
        };
      })()
      : undefined;
    let stateStore: ReplStateStore | undefined;
    if (!chat.incognito && typeof daemon.data?.stateSqlite === 'function') {
      try {
        const sqlite = daemon.data.stateSqlite(accountId);
        if (sqlite && (!('isOpen' in sqlite) || (sqlite as {isOpen?: boolean}).isOpen !== false)) {
          stateStore = new ReplStateStore(sqlite as never, write);
        }
      } catch {
        // State DB unavailable (e.g. shutting down); continue without persistence.
      }
    }
    let previewEmitTimer: ReturnType<typeof setTimeout> | undefined;
    let pendingPreviewEvent: {targetId: string; totalCount: number; latestSeq: number} | undefined;
    const onPreviewError = (event: {targetId: string; totalCount: number; latestSeq: number}) => {
      pendingPreviewEvent = event;
      if (previewEmitTimer) return;
      previewEmitTimer = setTimeout(() => {
        previewEmitTimer = undefined;
        const latest = pendingPreviewEvent;
        pendingPreviewEvent = undefined;
        if (!latest || closing) return;
        void daemon.bus.emit('session:preview-errors', {
          accountId,
          sessionId: chatId,
          targetId: latest.targetId,
          totalCount: latest.totalCount,
          latestSeq: latest.latestSeq,
        }).catch(() => undefined);
      }, 200);
      previewEmitTimer.unref?.();
    };
    const repl = await createReplSession({tab: guarded as never, admit, notify, readPick, releaseIdle, files, tabs: tabs as never, preview, prepareImage: displayPreparer(daemon), contextTab, contextReleased, chatTab, chatTabs, replaced,
      ...observeNative ? {observeNative} : {}, ...actorConsole ? {actorConsole} : {}, ...sites ? {sites} : {}, ...launch ? {launch} : {},
      ...(codeTools ? {codeTools} : {}), ...(cwd ? {cwd} : {}),
      ...(stateStore ? {stateStore, stateSessionId: `${accountId}:${chatId}`, warmLru: sharedWarmReplLru} : {}),
      ...(promoteOnTimeout !== undefined ? {promoteOnTimeout} : {}),
      ...(onBackgroundTimeout ? {onBackgroundTimeout} : {}),
      ...(onBackgroundComplete ? {onBackgroundComplete} : {}),
      onPreviewError,
    });
    replSession = repl;
    // The chat's turn ends when its status leaves live work: the agent's dialogs left unanswered are dismissed then. A CLI
    // REPL's chat makes no turns, so it never moves.
    let status = chat.status;
    const offTurns = daemon.bus.on('session:updated', ({data}) => {
      if (data?.accountId !== accountId || data?.sessionId !== chatId) return;
      const was = status;
      status = (data.session as {status?: string} | undefined)?.status ?? status;
      if (!TURN_ENDED.has(was ?? '') && TURN_ENDED.has(status ?? '')) void repl.endTurn()?.catch(() => undefined);
    });
    // Runs are serialised per session.
    let queue: Promise<unknown> = Promise.resolve(), disposal: Promise<void> | undefined, release: Promise<void> | undefined, closing = false;
    const ownedTab = tab, ownedFiles = files;
    const research = {...ownedTab, keepResearchTab: tabs.keepResearchTab};
    const chatRepl: ChatRepl = {
      get toolState() {
        return repl.state();
      },
      send: (method, params, sessionId) => ownedTab.send(method, params, sessionId),
      run(code, {toolCallId, ...options} = {}) {
        if (closing) return Promise.reject(new Error(CLOSING_MESSAGE));
        const run = queue.then(async () => {
          const lifetime = new AbortController();
          const signal = options.signal ? AbortSignal.any([options.signal, lifetime.signal]) : lifetime.signal;
          const finish = () => lifetime.abort(new Error('The browser step ended before its action was confirmed.'));
          step = toolCallId ? {stepId: randomUUID(), toolCallId, signal} : undefined;
          try {
            return await repl.run(code, {...options, onStepEnd: finish});
          } finally {
            finish();
            step = undefined;
          }
        });
        queue = run.catch(() => undefined);
        return run;
      },
      currentPage: () => (closing ? null : repl.currentPage()),
      getConsole: options => repl.getConsole(options),
      getNetwork: options => repl.getNetwork(options),
      networkAction: options => repl.networkAction(options),
      diffScreenshot: options => repl.diffScreenshot(options),
      getPreviewErrors: options => repl.getPreviewErrors(options),
      clearPreviewErrors: targetId => repl.clearPreviewErrors(targetId),
      releasePage: targetId => repl.releasePage(targetId),
      closeTab: targetId => repl.closeTab(targetId),
      async readSource(url, query, permit, signal, maxChars) {
        const clean = await (await import('../tools/rendered-search.ts')).trackBackgroundRead(ownedTab, url);
        const shown = new Set([url]);
        try {
          const source = await repl.readSource(url, query, permit, signal, maxChars);
          shown.add(source.url);
          return source;
        } finally { await clean(shown); }
      },
      cookiesFor: (url, crossSite) => ownedTab.cookiesFor(url, crossSite),
      hold: work => repl.hold(work),
      interrupted: () => closing || (ownedTab as {closed?: boolean}).closed === true,
      renderSearch: async (url, signal, showChallenge, waitMs) => (await import('../tools/rendered-search.ts')).readRenderedSearch(research, url, (await import('../tools/websearch.ts')).PER_QUERY,
        {signal, showChallenge, ...waitMs ? {waitMs} : {}}),
      renderPage: async (url, permit, signal, showChallenge) => (await import('../tools/rendered-search.ts')).readRenderedPage(research, url, {signal, showChallenge, permit}),
      dispose(mode) {
        closing = true;
        if (previewEmitTimer) {
          clearTimeout(previewEmitTimer);
          previewEmitTimer = undefined;
        }
        const map = liveChatRepls.get(daemon);
        if (map?.get(liveReplKey(accountId, chatId)) === chatRepl) map.delete(liveReplKey(accountId, chatId));
        return disposal ??= (async () => {
          offTurns();
          await queue;
          await repl.dispose(mode);
          await ownedFiles.close();
          await (release ??= Promise.resolve().then(() => selected.close?.()));
        })().catch(error => {
          disposal = undefined;
          throw error;
        });
      },
    };
    let map = liveChatRepls.get(daemon);
    if (!map) liveChatRepls.set(daemon, map = new Map());
    map.set(liveReplKey(accountId, chatId), chatRepl);
    return chatRepl;
  } catch (error) {
    const cleanups: unknown[] = [];
    for (const step of [() => files?.close(), () => tab?.close(), () => selected.close?.()]) {
      try { await step(); } catch (cleanup) { cleanups.push(cleanup); }
    }
    if (cleanups.length) {
      daemon.boundary.noteUntracked();
      throw new AggregateError([error, ...cleanups], 'The browser REPL could not start or finish cleanup. Native custody retained.');
    }
    throw error;
  }
}
