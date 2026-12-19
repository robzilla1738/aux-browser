import {isDeepStrictEqual} from 'node:util';
import type {Bindings} from '../bindings.ts';
import type {Daemon} from '../daemon.ts';
import {accessOf} from '../engine/permissions.ts';
import {chats, openChatRepl} from '../namespaces/chat-stores.ts';
import {computerUseBridge, macClient} from './index.ts';
import {liveObservation, selectedLiveTabInfo, type ListedTab, type LiveBrowserCommand, type LiveTarget} from './live-actions.ts';
import {liveCursor} from './live-cursor.ts';
import {openLivePanel} from './live-panel.ts';
import {liveVoice} from './live-voice.ts';
import {liveExecution} from './live-execution.ts';

type WindowClient = {
  request(name: 'act.windows', params: {bundleId: string | undefined}, options: {signal: AbortSignal}): Promise<{windows: LiveTarget[]}>;
};
type Anchor = {profileId: string; anchorTargetId: string; windowId: number; browserMode: 'default' | 'incognito'};
type LiveVoiceExtended = ReturnType<typeof liveVoice> & {
  prewarm?(): Promise<void> | void;
  cleanSpoken?(text: string): Promise<string> | string;
  cleanSpokenCommand?(text: string): Promise<string> | string;
};

const WINDOW_CACHE_TTL_MS = 250;
const panels = new WeakMap<Daemon, ReturnType<typeof openLivePanel>>();

export async function startLive(daemon: Daemon, bindings: Bindings, accountId: number, sessionId: string) {
  const store = chats(daemon, bindings);
  const chat = store.get(accountId, sessionId);
  if (!chat || chat.status === 'running' || chat.status === 'suspended') throw new Error('Start Slipstream from a new chat.');
  const anchor = chat.browserBinding as Anchor | null;
  const account = daemon.data.accounts.getAccount(accountId);
  if (!account) throw new Error('Account unavailable');
  const bridge = computerUseBridge(daemon);
  const owner = bridge.identity({id: accountId, createdAt: account.createdAt, ...anchor && {profileId: anchor.profileId}});
  const assertCurrent = () => {
    const current = store.get(accountId, sessionId);
    if (!current || !isDeepStrictEqual(current.browserBinding, anchor) || bridge.identity(owner).identity !== owner.identity) {
      throw new Error('The Slipstream session changed.');
    }
  };
  panels.get(daemon)?.close();
  const child = bridge.process(owner);
  const server = import('../namespaces/agent-server.ts').then(mod => mod.agentServer(daemon, bindings));
  const auxModules = import('../aux-modules.ts');
  const warmup = new AbortController();
  const voice = liveVoice(daemon, bindings, accountId, assertCurrent) as LiveVoiceExtended;

  const route = anchor ? {accountId, profileId: anchor.profileId, browserMode: anchor.browserMode} : undefined;
  const captureTarget = async (target: LiveTarget): Promise<LiveTarget> => {
    if (!route || target.bundleId !== 'dev.aux.browser') return target;
    assertCurrent();
    const reply = await daemon.bridge.runCommand({method: 'Aux.listTabs', params: {accountId, liveSelection: true}}, route) as {
      items: ListedTab[];
      selection?: {id: number; windowId: number};
    };
    if (!reply.selection) return {...target, browserTab: null};
    const {windowId} = reply.selection;
    const info = selectedLiveTabInfo(reply.items.filter(tab => tab.windowId === windowId), windowId);
    return {...target, browserTab: {...reply.selection, info}};
  };
  const resolveTabInfo = route ? async () => (await captureTarget({bundleId: 'dev.aux.browser'})).browserTab?.info : undefined;

  // Parallel startup prewarm: chat/REPL + provider CLI, active tab, Mac helper, and STT.
  void server.then(value => value.prewarm(accountId, sessionId, {live: warmup.signal})).catch(() => daemon.logger.warn('[Live] Chat prewarm failed.'));
  if (resolveTabInfo) void resolveTabInfo().catch(() => {});
  void Promise.resolve(voice.prewarm?.()).catch(() => {});
  const experimental = bindings.settings(accountId).get('experimental') as {computerUseApps?: boolean} | undefined;
  if (experimental?.computerUseApps && !chat.incognito) {
    void auxModules.then(modules => {
      if (warmup.signal.aborted) return;
      const client = macClient(daemon, accountId, modules) as {ready(signal: AbortSignal): Promise<unknown>};
      return client.ready(warmup.signal);
    }).catch(() => { /* First action retries helper startup. */ });
  }

  const windowCache = new Map<string, {at: number; windows: LiveTarget[]}>();
  const listWindows = async (bundleId: string | undefined, signal: AbortSignal) => {
    const client = macClient(daemon, accountId, await auxModules) as WindowClient;
    const listed = await client.request('act.windows', {bundleId}, {signal});
    if (bundleId) windowCache.set(bundleId, {at: Date.now(), windows: listed.windows});
    return listed.windows;
  };
  const matchesTarget = (windows: readonly LiveTarget[], target: LiveTarget) =>
    windows.some(win => win.bundleId === target.bundleId && win.pid === target.pid && win.windowId === target.windowId);

  const canProfileWindow = !chat.incognito && anchor?.browserMode !== 'incognito' && !!daemon.bridge.browserCdp;
  const browserCommand = (canProfileWindow || anchor) ? async (action: LiveBrowserCommand, signal: AbortSignal, target: LiveTarget) => {
    signal.throwIfAborted();
    assertCurrent();
    if (action === 'focus' || action === 'newTab') {
      if (!canProfileWindow) throw new Error('Browser window control is unavailable in this mode.');
      const {profileWindows} = await import('../browser/bound-actions.ts');
      const profileId = anchor?.profileId ?? owner.profileId;
      const cdp = await daemon.bridge.browserCdp!();
      const ensure = profileWindows({cdp: () => cdp, registry: daemon.data.accounts});
      signal.throwIfAborted();
      assertCurrent();
      await ensure(accountId, profileId, action === 'newTab' ? 'chrome://newtab/' : undefined, true);
      return;
    }
    if (!route || !target.browserTab) throw new Error('Choose an Aux tab and try again.');
    const {windowId, id: activeTabId} = target.browserTab;
    await daemon.bridge.runCommand({method: 'Aux.liveTab', params: {action, activeTabId}}, {...route, windowId}, {signal});
  } : undefined;

  const session = liveExecution({
    accountId, sessionId, server, assertCurrent,
    ...resolveTabInfo && {resolveTabInfo},
    ...browserCommand && {browserCommand},
    laneVersion() {
      const row = store.get(accountId, sessionId);
      if (!row) return '';
      return JSON.stringify([row.permissionMode, row.permission, row.toolState, row.model, row.runtimeConfig, row.browserBinding]);
    },
    async createLaneSession() {
      assertCurrent();
      const parent = store.get(accountId, sessionId);
      if (!parent) throw new Error('The Slipstream session changed.');
      const lane = store.insert(accountId, {
        parentId: sessionId,
        title: typeof parent.title === 'string' && parent.title ? parent.title : 'Slipstream',
        cwd: parent.cwd,
        model: parent.model,
        permissionMode: typeof parent.permissionMode === 'string' ? parent.permissionMode : 'guard',
        incognito: Boolean(parent.incognito),
        ephemeral: true,
        harnessId: parent.harnessId === 'coder' ? 'coder' : 'v1',
        ...(parent.browserBinding ? {browserBinding: parent.browserBinding} : {}),
        ...(parent.toolState ? {toolState: parent.toolState} : {}),
        ...(parent.runtimeConfig ? {runtimeConfig: parent.runtimeConfig} : {}),
        trigger: {type: 'user', source: 'slipstream-lane'},
      });
      if (parent.permission) store.update(accountId, lane.id, {permission: parent.permission});
      cursor.addLane(lane.id);
      return lane.id;
    },
    async prefetchSnapshot(tabId, signal) {
      assertCurrent();
      const repl = openChatRepl(daemon, accountId, sessionId);
      if (!repl || repl.interrupted()) return undefined;
      const step = liveObservation(tabId, {capture: false});
      const res = await repl.run(String(step.args.code), {signal, timeoutMs: 2_500});
      if (res.isError) return undefined;
      const tree = (res.details?.output ?? res.content.find(part => part.type === 'text')?.text ?? '').trim();
      return tree || undefined;
    },
    async prefetchWindows(bundleId, signal) {
      if (!experimental?.computerUseApps || chat.incognito) return;
      await listWindows(bundleId, signal);
    },
    canAct() {
      const row = store.get(accountId, sessionId);
      return !!row && accessOf({permissionMode: typeof row.permissionMode === 'string' ? row.permissionMode : null, toolState: row.toolState}) !== 'read-only';
    },
    async assertWindow(target, signal, opts) {
      if (!opts?.resumed && target.bundleId) {
        const cached = windowCache.get(target.bundleId);
        if (cached && Date.now() - cached.at < WINDOW_CACHE_TTL_MS && matchesTarget(cached.windows, target)) return;
      }
      const windows = await listWindows(target.bundleId, signal);
      if (!matchesTarget(windows, target)) {
        throw new Error('The selected window changed.');
      }
    },
  });
  const cursor = liveCursor(daemon, accountId, sessionId);
  session.captureTarget = captureTarget;
  const panel = openLivePanel(child, session, () => {
    cursor.close();
    warmup.abort();
    session.dispose?.();
    if (panels.get(daemon) === panel) panels.delete(daemon);
  }, cursor.change, voice);
  session.setDodge?.(panel.dodge);
  panels.set(daemon, panel);
  await panel.ready;
  return {started: true};
}
