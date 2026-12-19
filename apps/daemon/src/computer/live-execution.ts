import {Type} from 'typebox';
import {randomUUID} from 'node:crypto';
import {parseLiveIntent, type LiveAction} from './live-intent.ts';
import type {AgentServer} from '../engine/server.ts';
import type {ChatSession} from '../engine/session.ts';
import {withLiveHighlights} from '../browser/live-highlight.ts';
import {withDirectInput} from '../browser/settle.ts';
import {isBatchableBrowserAction, liveBatchStep, liveMacObservation, liveObservation, liveStep, NO_MATCH, watchButton, type LiveBrowserCommand, type LiveStep, type LiveTarget} from './live-actions.ts';
import {buildSlipstreamGuidance, extractFinalAssistantText, formatSlipstreamReply, isIntermediateStreamDelta, isScreenDirectedAsk, isVisualPrompt, type LiveTabInfo} from './live-context.ts';
import type {LiveExecution, LiveProgress} from './live-panel.ts';

type SessionTools = Pick<AgentServer, 'startRun' | 'waitForIdle'>;
type LiveOptions = {
  accountId: number;
  sessionId: string;
  tabId?: string | undefined;
  resolveTab?(): Promise<string | undefined>;
  resolveTabInfo?(): Promise<LiveTabInfo | undefined>;
  createLaneSession?(): Promise<string>;
  /** Fingerprint of parent session permissions/model/config; changes evict cached child lanes. */
  laneVersion?(): string;
  prefetchSnapshot?(tabId: string, signal: AbortSignal): Promise<string | undefined>;
  prefetchWindows?(bundleId: string, signal: AbortSignal): Promise<void>;
  browserCommand?(action: LiveBrowserCommand, signal: AbortSignal, target: LiveTarget): Promise<void>;
  server: Promise<SessionTools>;
  assertCurrent(): void;
  canAct(): boolean;
  assertWindow(target: LiveTarget, signal: AbortSignal, options?: {resumed?: boolean}): Promise<void>;
};

const MAX_LANES = 8;
const TAB_CACHE_TTL_MS = 150;
const SNAPSHOT_CACHE_TTL_MS = 1_500;
const STREAM_THROTTLE_MS = 50;

// Describe only the input the tool dispatched, never a later site outcome. Keep entered
// values and arbitrary control labels out of assistant prose and future model instructions.
function receiptFor(action: LiveAction): string {
  switch (action.kind) {
    case 'track': return 'Sent the ' + action.direction + ' track command.';
    case 'activate': return 'Switched apps.';
    case 'appOp': return action.op === 'hide' ? 'Hid the app.' : 'Quit the app.';
    case 'windowOp': return 'Minimized the window.';
    case 'newTab': return 'Opened the tab.';
    case 'navigate': return action.direction === 'back' ? 'Navigated back.' : action.direction === 'forward' ? 'Navigated forward.' : 'Reloaded the page.';
    case 'tabOp': return action.op === 'close' ? 'Closed the tab.' : action.op === 'next' ? 'Switched to the next tab.' : action.op === 'previous' ? 'Switched to the previous tab.' : 'Reopened the closed tab.';
    case 'zoom': return action.op === 'in' ? 'Zoomed in.' : action.op === 'out' ? 'Zoomed out.' : 'Reset zoom.';
    case 'shortcut': return 'Sent the shortcut.';
    case 'compare': return action.choice.rank === 'price' ? 'Clicked the cheapest match.' : 'Clicked the fastest match.';
    case 'click': return action.role === 'link' ? 'Clicked the link.' : 'Clicked the button.';
    case 'point': return action.mark === 'circle' ? 'Circled the control.' : action.mark === 'underline' ? 'Underlined the control.' : 'Highlighted the control.';
    case 'fill': return 'Filled the field.';
    case 'select': return 'Selected the option.';
    case 'check': return action.checked ? 'Checked the box.' : 'Unchecked the box.';
    case 'focus': return 'Focused the field.';
    case 'type': return 'Sent the text input.';
    case 'key': return 'Sent the key press.';
    case 'scroll': return 'Sent the scroll command.';
  }
}

function describeAction(action: LiveAction): string {
  switch (action.kind) {
    case 'type': return 'Type ' + action.text;
    case 'key': return 'Press ' + action.key;
    case 'shortcut': return 'Press ' + action.keys;
    case 'scroll': return 'Scroll ' + action.direction + (action.amount ? ' ' + action.amount : '');
    case 'compare': return action.request;
    case 'newTab': return action.url ? 'Open ' + action.url : 'Open a new tab';
    case 'navigate': return action.direction === 'back' ? 'Go back' : action.direction === 'forward' ? 'Go forward' : 'Reload';
    case 'tabOp': return action.op === 'close' ? 'Close tab' : action.op === 'next' ? 'Next tab' : action.op === 'previous' ? 'Previous tab' : 'Reopen closed tab';
    case 'zoom': return action.op === 'in' ? 'Zoom in' : action.op === 'out' ? 'Zoom out' : 'Reset zoom';
    case 'track': return 'Play the ' + action.direction + ' track' + (action.app ? ' in ' + action.app : '');
    case 'activate': return 'Switch to ' + action.app;
    case 'appOp': return (action.op === 'hide' ? 'Hide ' : 'Quit ') + action.app;
    case 'windowOp': return 'Minimize window';
    case 'fill': return `Fill ${action.label} with ${action.value}`;
    case 'select': return `Select ${action.value} from ${action.label}`;
    case 'check': return (action.checked ? 'Check ' : 'Uncheck ') + action.label;
    case 'focus': return 'Focus ' + action.label;
    case 'point': return 'Show me ' + action.label;
    case 'click': return 'Click ' + action.label;
  }
}

const BROWSER_COMMAND_SCHEMA = Type.Object({
  action: Type.Union([
    Type.Literal('focus'),
    Type.Literal('newTab'),
    Type.Literal('closeTab'),
    Type.Literal('nextTab'),
    Type.Literal('previousTab'),
  ]),
});

/** Runs Slipstream steps and LLM turns across concurrent lanes so fast local actions, parallel
 * questions, and explicit corrections never stall behind an unrelated turn or a cancelled unwind. */
export function liveExecution(options: LiveOptions): LiveExecution {
  const {accountId, sessionId} = options;
  // Resolve once per spoken or typed instruction. Never retarget a batch or a watch mid-flight.
  const selected = new WeakMap<AbortSignal, Promise<LiveTabInfo | undefined>>();

  let cachedTab: {info: LiveTabInfo | undefined; at: number} | undefined;
  let tabInflight: Promise<LiveTabInfo | undefined> | undefined;
  let cachedSnapshot: {tabId: string; tree: string; at: number} | undefined;
  let snapshotInflight: {tabId: string; promise: Promise<string | undefined>; controller: AbortController} | undefined;
  let windowsInflight: AbortController | undefined;

  let dodgeCallback: ((hide: boolean) => void) | undefined;
  let dodgeDepth = 0;

  async function withDodge<T>(work: () => Promise<T>): Promise<T> {
    if (!dodgeCallback) return work();
    if (++dodgeDepth === 1) dodgeCallback(true);
    try {
      return await work();
    } finally {
      if (--dodgeDepth === 0) dodgeCallback?.(false);
    }
  }

  function resolveTabInfoCached(): Promise<LiveTabInfo | undefined> {
    if (!options.resolveTabInfo && !options.resolveTab) {
      return Promise.resolve(options.tabId ? {targetId: options.tabId} : undefined);
    }
    if (cachedTab && Date.now() - cachedTab.at < TAB_CACHE_TTL_MS) return Promise.resolve(cachedTab.info);
    if (tabInflight) return tabInflight;
    const fetchInfo = options.resolveTabInfo
      ? options.resolveTabInfo()
      : options.resolveTab!().then(id => (id ? {targetId: id} : undefined));
    const req = fetchInfo
      .then(info => {
        cachedTab = {info, at: Date.now()};
        return info;
      })
      .finally(() => {
        if (tabInflight === req) tabInflight = undefined;
      });
    tabInflight = req;
    return req;
  }

  function tabInfoFor(target: LiveTarget, signal: AbortSignal): Promise<LiveTabInfo | undefined> {
    if (target.bundleId !== 'dev.aux.browser' || (!options.resolveTabInfo && !options.resolveTab)) {
      return Promise.resolve(options.tabId ? {targetId: options.tabId} : undefined);
    }
    signal.throwIfAborted();
    if (target.browserTab !== undefined) return Promise.resolve(target.browserTab?.info);
    let tab = selected.get(signal);
    if (!tab) selected.set(signal, tab = resolveTabInfoCached());
    return tab;
  }

  async function tabFor(target: LiveTarget, signal: AbortSignal): Promise<string | undefined> {
    return (await tabInfoFor(target, signal))?.targetId;
  }

  function invalidateSnapshot(tabId?: string) {
    if (!tabId || cachedSnapshot?.tabId === tabId) cachedSnapshot = undefined;
    if (snapshotInflight && (!tabId || snapshotInflight.tabId === tabId)) {
      snapshotInflight.controller.abort();
      snapshotInflight = undefined;
    }
  }

  // Parallel lane sessions: primary sessionId first; allocate reusable child lane sessions when busy.
  // Cached lanes carry the parent's permission/model fingerprint so settings changes evict stale lanes.
  const busySessions = new Set<string>();
  const lanePool: Array<{id: string; version: string | undefined}> = [];
  const laneTails = new Map<string, Promise<void>>();
  let creatingLanes = 0;

  async function reserveLane(preferSeparate: boolean): Promise<{laneId: string; release?: () => void}> {
    const version = options.laneVersion?.();
    for (let i = lanePool.length - 1; i >= 0; i--) {
      const entry = lanePool[i]!;
      if (!busySessions.has(entry.id) && entry.version !== version) lanePool.splice(i, 1);
    }
    const releaseLane = (entry: {id: string; version: string | undefined}) => () => {
      busySessions.delete(entry.id);
      if (options.laneVersion && entry.version !== options.laneVersion()) {
        const idx = lanePool.indexOf(entry);
        if (idx >= 0) lanePool.splice(idx, 1);
      }
    };
    if (!preferSeparate && !busySessions.has(sessionId)) {
      busySessions.add(sessionId);
      return {laneId: sessionId, release: () => busySessions.delete(sessionId)};
    }
    const idleLane = lanePool.find(entry => !busySessions.has(entry.id) && entry.version === version);
    if (idleLane) {
      busySessions.add(idleLane.id);
      return {laneId: idleLane.id, release: releaseLane(idleLane)};
    }
    if (options.createLaneSession && lanePool.length + creatingLanes < MAX_LANES) {
      creatingLanes++;
      try {
        const laneId = await options.createLaneSession();
        const entry = {id: laneId, version: options.laneVersion?.() ?? version};
        lanePool.push(entry);
        busySessions.add(laneId);
        return {laneId, release: releaseLane(entry)};
      } finally {
        creatingLanes--;
      }
    }
    if (preferSeparate && !busySessions.has(sessionId)) {
      busySessions.add(sessionId);
      return {laneId: sessionId, release: () => busySessions.delete(sessionId)};
    }
    // Pool exhausted or single-session test harness: queue on primary sessionId.
    return {laneId: sessionId};
  }

  async function turn<T>(
    signal: AbortSignal,
    target: LiveTarget,
    tabId: string | undefined,
    work: (agent: ChatSession) => Promise<T>,
    preferSeparate = false,
  ): Promise<T> {
    signal.throwIfAborted();
    const {laneId, release} = await reserveLane(preferSeparate);
    const prior = laneTails.get(laneId) ?? Promise.resolve();
    const task = prior.then(async () => {
      const server = await options.server;
      const check = () => { signal.throwIfAborted(); options.assertCurrent(); };
      check();
      let active: Promise<T> | undefined;
      await server.startRun(accountId, laneId, agent => {
        check();
        const stop = () => agent.interrupt();
        signal.addEventListener('abort', stop, {once: true});
        const run = () => work(agent);
        const job = tabId && target.bundleId === 'dev.aux.browser' ? withLiveHighlights(tabId, () => {
          check();
          if (!options.canAct()) throw new Error('Computer access changed.');
        }, run) : run();
        active = job.finally(() => signal.removeEventListener('abort', stop));
        return active;
      });
      if (!active) throw new Error('Slipstream could not start this turn.');
      try {
        const result = await active;
        check();
        return result;
      } finally {
        await server.waitForIdle(accountId, laneId);
      }
    });
    const settled = task.then(() => {}, () => {}).finally(() => {
      if (laneTails.get(laneId) === settled) laneTails.delete(laneId);
      release?.();
    });
    laneTails.set(laneId, settled);
    return task;
  }

  const dispatch = async (
    step: LiveStep,
    description: string,
    target: LiveTarget,
    signal: AbortSignal,
    progress?: LiveProgress,
    receipt?: string,
    preferSeparate = false,
  ) => turn(signal, target, step.name === 'repl' ? await tabFor(target, signal) : undefined, async agent => {
    const browser = step.name === 'slipstream_browser' ? options.browserCommand : undefined;
    if (!options.canAct() || !agent.tools.some(tool => tool.name === (browser ? 'repl' : step.name))) return 'unresolved' as const;
    signal.throwIfAborted();
    options.assertCurrent();
    const callId = randomUUID();
    const check = () => {
      signal.throwIfAborted();
      options.assertCurrent();
      if (!options.canAct()) throw new Error('Computer access changed.');
    };
    let result: 'done' | 'unresolved' | undefined;
    let problem: string | undefined;
    let wasSuspended = false;
    await agent.prompt({role: 'user', content: description, timestamp: Date.now()}, {
      // Browser chrome is outside both the page debugger and Mac automation. Offer only
      // this one local command in this turn. The normal hooks, permissions and receipt still run.
      tools: browser ? [{
        name: step.name, label: 'Slipstream by Aux', description: 'Bring Aux forward or control browser tabs.',
        parameters: BROWSER_COMMAND_SCHEMA,
        async execute(id, args: {action: LiveBrowserCommand}, stopped) {
          check();
          if (id !== callId || args.action !== step.args.action) throw new Error('The browser command changed.');
          await browser(args.action, stopped ? AbortSignal.any([signal, stopped]) : signal, target);
          cachedTab = undefined;
          return {content: [{type: 'text', text: receipt ?? 'Done'}], details: {}};
        },
      }] as typeof agent.tools : agent.tools.map(tool => tool.name !== step.name ? tool : {
        ...tool,
        async execute(...args: Parameters<typeof tool.execute>) {
          const run = () => tool.execute(...args);
          if (args[0] !== callId) return run();
          check();
          if (tool.name === 'repl') return withDirectInput(check, run);
          if (tool.name === 'mac_open') {
            const {withExactLabel} = await import('../aux-modules.ts');
            check();
            return withExactLabel(run);
          }
          // Re-verify the target window; resumed approval turns always check live state.
          await options.assertWindow(target, signal, {resumed: wasSuspended});
          check();
          if (tool.name !== 'mac_act') return run();
          const {withExactLabel} = await import('../aux-modules.ts');
          check();
          const aliases = step.track ? [step.track + ' song', 'skip ' + step.track, step.track] : [];
          return withDodge(() => withExactLabel(run, aliases));
        },
      }),
      check,
      onStatus(status) {
        if (status === 'suspended') {
          wasSuspended = true;
          progress?.('Review in Mini');
        }
      },
      liveStep: {...step, callId, complete(response) {
        if (response.isError) {
          // A missing exact control can use the model, but never retry an input
          // once the helper could have dispatched it.
          if (step.track && (response.details as {liveUnresolved?: boolean} | undefined)?.liveUnresolved) {
            result = 'unresolved';
            return;
          }
          const text = response.content.find(part => part.type === 'text')?.text;
          if (text && (step.name === 'mac_open' || browser)) problem = text;
          return;
        }
        const details = response.details as {liveUnresolved?: boolean; output?: string; result?: {performed?: boolean}} | undefined;
        if (step.name === 'mac_open' && details?.result?.performed === false) return;
        if ((step.name === 'mac_open' && details?.liveUnresolved) || (step.name === 'repl' && details?.output === NO_MATCH)) {
          result = 'unresolved';
          return;
        }
        result = 'done';
        return receipt;
      }},
    });
    if (agent.status === 'suspended') throw new Error('Review this action in Mini.');
    if (!result) throw new Error(problem || 'Action not confirmed. Check the Slipstream chat.');
    return result;
  }, preferSeparate);

  async function resolveFreshSnapshot(tabId: string, signal: AbortSignal): Promise<string | undefined> {
    if (cachedSnapshot && cachedSnapshot.tabId === tabId && Date.now() - cachedSnapshot.at < SNAPSHOT_CACHE_TTL_MS) {
      return cachedSnapshot.tree;
    }
    if (snapshotInflight && snapshotInflight.tabId === tabId) {
      const aborted = Promise.withResolvers<undefined>();
      const onAbort = () => aborted.resolve(undefined);
      signal.addEventListener('abort', onAbort, {once: true});
      try {
        const tree = await Promise.race([snapshotInflight.promise.catch(() => undefined), aborted.promise]);
        if (tree && !signal.aborted && cachedSnapshot?.tabId === tabId && Date.now() - cachedSnapshot.at < SNAPSHOT_CACHE_TTL_MS) {
          return tree;
        }
      } finally {
        signal.removeEventListener('abort', onAbort);
      }
    }
    return undefined;
  }

  return {
    setDodge(callback) {
      dodgeCallback = callback;
    },
    dispose() {
      snapshotInflight?.controller.abort();
      snapshotInflight = undefined;
      windowsInflight?.abort();
      windowsInflight = undefined;
      cachedTab = undefined;
      cachedSnapshot = undefined;
      dodgeCallback = undefined;
    },
    prefetch(target) {
      if (target.bundleId === 'dev.aux.browser') {
        const selection = target.browserTab === undefined ? resolveTabInfoCached() : Promise.resolve(target.browserTab?.info);
        void selection.then(info => {
          const tabId = info?.targetId;
          if (!tabId || !options.prefetchSnapshot || busySessions.has(sessionId)) return;
          if (cachedSnapshot?.tabId === tabId && Date.now() - cachedSnapshot.at < 500) return;
          if (snapshotInflight?.tabId === tabId) return;
          snapshotInflight?.controller.abort();
          const controller = new AbortController();
          const promise = options.prefetchSnapshot(tabId, controller.signal)
            .then(tree => {
              if (!controller.signal.aborted && tree) cachedSnapshot = {tabId, tree, at: Date.now()};
              return tree;
            })
            .catch(() => undefined)
            .finally(() => {
              if (snapshotInflight?.controller === controller) snapshotInflight = undefined;
            });
          snapshotInflight = {tabId, promise, controller};
        }).catch(() => {});
        return;
      }
      if (target.bundleId && options.prefetchWindows) {
        windowsInflight?.abort();
        const controller = new AbortController();
        windowsInflight = controller;
        void options.prefetchWindows(target.bundleId, controller.signal).catch(() => {});
      }
    },
    async perform(action, target, signal, progress) {
      const tabId = action.kind === 'track' || action.kind === 'activate' || action.kind === 'appOp' || (action.kind === 'newTab' && !action.url) || (action.kind === 'tabOp' && action.op !== 'reopen')
        ? undefined
        : await tabFor(target, signal);
      const step = liveStep(action, target, tabId);
      if (!step) return 'unresolved';
      if (tabId) invalidateSnapshot(tabId);
      if (action.kind === 'newTab' || action.kind === 'tabOp') cachedTab = undefined;
      return dispatch(step, describeAction(action), target, signal, progress, receiptFor(action));
    },
    async performBatch(actions, target, signal, progress) {
      if (actions.length === 0) return 'done';
      if (actions.length === 1) return this.perform(actions[0]!, target, signal, progress);
      const tabId = target.bundleId === 'dev.aux.browser' ? await tabFor(target, signal) : undefined;
      const batchStep = liveBatchStep(actions, target, tabId);
      if (batchStep) {
        if (tabId) invalidateSnapshot(tabId);
        const description = actions.map(describeAction).join('; ');
        const receipt = actions.map(receiptFor).join(' ');
        return dispatch(batchStep, description, target, signal, progress, receipt);
      }
      // Mixed or non-REPL sequence: coalesce consecutive batchable browser runs.
      let applied = false;
      for (let i = 0; i < actions.length; ) {
        signal.throwIfAborted();
        if (target.bundleId === 'dev.aux.browser' && tabId && isBatchableBrowserAction(actions[i]!)) {
          let end = i + 1;
          while (end < actions.length && isBatchableBrowserAction(actions[end]!)) end++;
          const slice = actions.slice(i, end);
          const step = slice.length > 1 ? liveBatchStep(slice, target, tabId) : liveStep(slice[0]!, target, tabId);
          if (!step) {
            if (!applied) return 'unresolved';
            throw new Error('The selected target changed. Stopped before the next action.');
          }
          invalidateSnapshot(tabId);
          const res = await dispatch(step, slice.map(describeAction).join('; '), target, signal, progress, slice.map(receiptFor).join(' '));
          if (res === 'unresolved') {
            if (!applied) return 'unresolved';
            throw new Error('The selected target changed. Stopped before the next action.');
          }
          applied = true;
          i = end;
          continue;
        }
        const res = await this.perform(actions[i]!, target, signal, progress);
        if (res === 'unresolved') {
          if (!applied) return 'unresolved';
          throw new Error('The selected target changed. Stopped before the next action.');
        }
        applied = true;
        i++;
      }
      return 'done';
    },
    async watch(action, target, signal, progress) {
      const tabId = await tabFor(target, signal);
      if (!tabId || target.bundleId !== 'dev.aux.browser') return 'unresolved';
      invalidateSnapshot(tabId);
      // Run watches on a separate lane when available so primary sessionId stays free for commands.
      return dispatch(watchButton(tabId, action), 'Keep clicking ' + action.label + ' whenever it changes', target, signal, progress, undefined, true);
    },
    async ask(text, target, signal, progress) {
      const intent = parseLiveIntent(text);
      const wantsAction = intent.kind === 'actions' || intent.kind === 'watch';
      const app = intent.kind === 'actions' && (intent.actions[0]?.kind === 'activate' || intent.actions[0]?.kind === 'appOp');
      const tabInfo = await tabInfoFor(target, signal);
      const tabId = tabInfo?.targetId;
      return turn(signal, target, tabId, async agent => {
        if (wantsAction && !options.canAct()) throw new Error('This chat is read only. Choose Auto or Full access in Mini to act.');
        if (app && target.bundleId !== 'dev.aux.browser' && !agent.tools.some(tool => tool.name === 'mac_open')) throw new Error('Mac actions are unavailable. Check Settings → Computer Use → Work in Mac apps and start Slipstream again.');
        const from = agent.messages.length;
        let streamed = '';
        let streamContentIndex: number | undefined;
        let lastStreamAt = 0;
        let streamTimer: ReturnType<typeof setTimeout> | undefined;
        let sawToolInTurn = false;
        const resetStream = () => {
          streamed = '';
          streamContentIndex = undefined;
          if (streamTimer) { clearTimeout(streamTimer); streamTimer = undefined; }
        };
        const flushStream = () => {
          if (streamTimer) { clearTimeout(streamTimer); streamTimer = undefined; }
          const preview = formatSlipstreamReply(streamed);
          if (!signal.aborted && preview) {
            lastStreamAt = Date.now();
            progress(preview);
          }
        };
        const unsubscribe = agent.subscribe(event => {
          if (event.type === 'tool_execution_start') {
            sawToolInTurn = true;
            resetStream();
            progress('Working…');
            return;
          }
          if (event.type === 'message_start') {
            resetStream();
            return;
          }
          if (event.type === 'message_update') {
            const aev = (event as {assistantMessageEvent?: {type?: string; delta?: unknown; contentIndex?: number; partial?: {content?: readonly {type?: string; textSignature?: unknown}[]}}}).assistantMessageEvent;
            if (aev?.type === 'toolcall_start') {
              sawToolInTurn = true;
              resetStream();
              progress('Working…');
              return;
            }
            if (aev?.type === 'text_delta' && typeof aev.delta === 'string' && aev.delta.length > 0) {
              if (isIntermediateStreamDelta(aev.partial, aev.contentIndex)) {
                if (!sawToolInTurn) progress('Working…');
                return;
              }
              if (aev.contentIndex !== undefined && aev.contentIndex !== streamContentIndex) {
                streamed = '';
                streamContentIndex = aev.contentIndex;
              }
              streamed += aev.delta;
              if (!signal.aborted) {
                const elapsed = Date.now() - lastStreamAt;
                if (lastStreamAt === 0 || elapsed >= STREAM_THROTTLE_MS) flushStream();
                else if (!streamTimer) {
                  streamTimer = setTimeout(flushStream, STREAM_THROTTLE_MS - elapsed);
                  streamTimer.unref?.();
                }
              }
            }
          }
        });
        try {
          // Resolve screen-directed requests with a fresh, permission-checked observation in
          // the same run. Ordinary questions never attach the current page just for being open.
          const inAux = target.bundleId === 'dev.aux.browser';
          const capture = isVisualPrompt(text);
          const screenDirected = isScreenDirectedAsk(text, {hasSelectedText: Boolean(target.selectedText)});
          const hasRepl = agent.tools.some(tool => tool.name === 'repl');
          const hasMacObserve = agent.tools.some(tool => tool.name === 'mac_observe');
          const hasMacLook = agent.tools.some(tool => tool.name === 'mac_look');

          const wantsBrowserObserve = (screenDirected || (wantsAction && !app)) && !!tabId && inAux && hasRepl;
          const wantsMacObserve = !inAux && !!target.windowId && (screenDirected || (wantsAction && !app)) && (hasMacObserve || (capture && hasMacLook));

          const observe: LiveStep | undefined = wantsBrowserObserve
            ? liveObservation(tabId!, {capture})
            : wantsMacObserve
              ? liveMacObservation(target.windowId!, {capture, useLookTool: capture && !hasMacObserve})
              : undefined;
          const observationId = randomUUID();
          const prefetchedTree = wantsBrowserObserve && !capture ? await resolveFreshSnapshot(tabId!, signal) : undefined;
          const tools = observe && (wantsMacObserve || prefetchedTree !== undefined || capture)
            ? agent.tools.map(tool => tool.name !== observe.name ? tool : {
              ...tool,
              async execute(...args: Parameters<typeof tool.execute>) {
                if (args[0] !== observationId) {
                  if (tool.name === 'repl') invalidateSnapshot(tabId);
                  return tool.execute(...args);
                }
                if (prefetchedTree !== undefined) {
                  return {content: [{type: 'text' as const, text: prefetchedTree}], details: {output: prefetchedTree, prefetched: true}};
                }
                if (wantsMacObserve) {
                  await options.assertWindow(target, signal);
                  return capture ? withDodge(() => tool.execute(...args)) : tool.execute(...args);
                }
                return withDodge(() => tool.execute(...args));
              },
            })
            : undefined;
          await agent.prompt({role: 'user', content: text, timestamp: Date.now()}, {
            ...(tools ? {tools} : {}),
            ...observe && {liveStep: {...observe, callId: observationId, continueWithModel: true, complete() {}}},
            system: buildSlipstreamGuidance(target, tabInfo, screenDirected || wantsAction), check: options.assertCurrent,
            onStatus(status) { if (status === 'suspended') progress('Review in Mini'); },
          });
          if (agent.status === 'suspended') return 'Review in chat';
          if (agent.status !== 'idle') throw new Error('Check the Slipstream chat');
          const last = agent.messages.slice(from).findLast(message => message.role === 'assistant');
          const toolResults = agent.messages.slice(from).filter(message => message.role === 'toolResult');
          if (wantsAction && !toolResults.some(message => message.role === 'toolResult' && !message.isError && message.toolCallId !== observationId)) {
            throw new Error('No action confirmed. Try the exact app or control name, or open Mini for details.');
          }
          if (last?.role !== 'assistant') return 'See chat';
          return extractFinalAssistantText(last) || 'See chat';
        } finally {
          if (streamTimer) clearTimeout(streamTimer);
          unsubscribe();
        }
      });
    },
  };
}
