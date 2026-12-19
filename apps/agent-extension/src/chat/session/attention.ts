// The attention reporter (chat-shell.md, "Attention reporter"): tells the daemon which chat this page shows and whether
// the person can see it, so a run there isn't also announced, on the Mac or on the phone
// (`uiAttention.reportAgentManagerSessionAttention`). The daemon forgets a surface 60 s after its last report, so a visible
// page reports again every 20 s.
import type {Daemon} from '../../platform/daemon.ts';

export const ATTENTION_HEARTBEAT_MS = 20_000;

export type AttentionReport = {surfaceId: string; focused: boolean; visible: boolean; sessionId?: string; sequence: number};

type Source = {
  send(report: AttentionReport): Promise<unknown>;
  chatId(): string | undefined;
  visible(): boolean;
  focused(): boolean;
};

/** What the page reports: on each change, and again (`heartbeat`) while it can be seen. */
export function attentionReporter({send, chatId, visible, focused}: Source, surfaceId: string = crypto.randomUUID()) {
  let sequence = 0, last: string | undefined;
  const report = (again: boolean) => {
    const isVisible = visible(), sessionId = chatId();
    const state = {focused: isVisible && focused(), visible: isVisible, ...sessionId ? {sessionId} : {}};
    const key = JSON.stringify(state);
    if (!again && key === last) return;
    last = key;
    void send({surfaceId, ...state, sequence: ++sequence}).catch(() => {});
  };
  return {
    update: () => report(false),
    heartbeat: () => (visible() ? report(true) : undefined),
  };
}

type Windows = {
  getCurrent(): Promise<{id?: number; focused: boolean}>;
  onFocusChanged: {addListener(listener: (windowId: number) => void): void};
};

/** Starts the page's reporter. Focused means the page's browser window is in front, which is how a side panel beside the
 * page it reads is seen; a page with no window of its own (Mini) goes by its document's focus. Call `update` when the
 * chat it shows changes. */
export function startAttention(daemon: Pick<Daemon, 'binding' | 'mutate'>, chatId: () => string | undefined) {
  let windowFocused = false, isGone = false;
  let heartbeatTimer: ReturnType<typeof setInterval> | undefined;
  const isVisible = () => !isGone && document.visibilityState === 'visible';
  const reporter = attentionReporter({
    send: async report => daemon.mutate('uiAttention.reportAgentManagerSessionAttention', {accountId: (await daemon.binding()).accountId, ...report}),
    chatId,
    visible: isVisible,
    focused: () => windowFocused || document.hasFocus(),
  });
  const syncHeartbeat = () => {
    if (isVisible()) {
      heartbeatTimer ??= setInterval(reporter.heartbeat, ATTENTION_HEARTBEAT_MS);
    } else if (heartbeatTimer !== undefined) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = undefined;
    }
  };
  const windows = (globalThis as {chrome?: {windows?: Windows}}).chrome?.windows;
  if (windows?.onFocusChanged) {
    void windows.getCurrent().then(current => {
      windowFocused = current.focused;
      windows.onFocusChanged.addListener(windowId => {
        windowFocused = current.id !== undefined && windowId === current.id;
        reporter.update();
      });
      reporter.update();
    }, () => {});
  }
  for (const event of ['focus', 'blur']) addEventListener(event, reporter.update);
  addEventListener('pagehide', () => { isGone = true; syncHeartbeat(); reporter.update(); });
  addEventListener('pageshow', () => { isGone = false; syncHeartbeat(); reporter.update(); });
  document.addEventListener('visibilitychange', () => { syncHeartbeat(); reporter.update(); });
  syncHeartbeat();
  reporter.update();
  return reporter;
}
