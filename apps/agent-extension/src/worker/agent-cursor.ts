import type {CursorAction, MouseButton} from '../content/agent-cursor-motion.ts';
import type {AgentCursorMessage} from '../content/agent-cursor.ts';

export type CursorTabInfo = {
  id?: number;
  windowId: number;
  active?: boolean;
  url?: string;
  pendingUrl?: string;
};

export type CursorWindowInfo = {
  id?: number;
  focused?: boolean;
  state?: string;
  type?: string;
};

export type AgentCursorDeps = {
  sendToTab(tabId: number, message: AgentCursorMessage): Promise<unknown>;
  ensureCore?(tabId: number): Promise<unknown>;
  getTab(tabId: number): Promise<CursorTabInfo | undefined>;
  getWindows(): Promise<CursorWindowInfo[]>;
  getActiveTab?(windowId: number): Promise<CursorTabInfo | undefined>;
  getZoom?(tabId: number): Promise<number | undefined>;
  timer?(fire: () => void, ms: number): () => void;
};

export type AgentCursorCommand = {
  targetId?: unknown;
  kind?: unknown;
  x?: unknown;
  y?: unknown;
  button?: unknown;
  clickCount?: unknown;
  buttons?: unknown;
  deltaX?: unknown;
  deltaY?: unknown;
  animate?: unknown;
};

export function isInjectableCursorUrl(url: string | undefined): boolean {
  return typeof url === 'string' && /^(?:https?|file):\/\//i.test(url);
}

function normalizeButton(value: unknown): MouseButton {
  return value === 'right' || value === 'middle' ? value : 'left';
}

function normalizeClickCount(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 1 ? Math.floor(value) : 1;
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

/** Maps a CDP method + params into a CursorAction, or null if unrelated. */
export function cursorActionFromCdp(method: string, params: Record<string, unknown>): CursorAction | null {
  if (method === 'Input.dispatchMouseEvent') {
    const x = finiteNumber(params.x);
    const y = finiteNumber(params.y);
    if (x === undefined || y === undefined) return null;
    const type = String(params.type ?? '');
    const buttons = finiteNumber(params.buttons);
    if (type === 'mouseMoved') return {kind: 'move', x, y, ...(buttons !== undefined ? {buttons} : {})};
    if (type === 'mousePressed') {
      return {
        kind: 'press',
        x,
        y,
        button: normalizeButton(params.button),
        clickCount: normalizeClickCount(params.clickCount),
        ...(buttons !== undefined ? {buttons} : {}),
      };
    }
    if (type === 'mouseReleased') {
      return {
        kind: 'release',
        x,
        y,
        button: normalizeButton(params.button),
        clickCount: normalizeClickCount(params.clickCount),
      };
    }
    if (type === 'mouseWheel') {
      return {
        kind: 'scroll',
        x,
        y,
        deltaX: finiteNumber(params.deltaX) ?? 0,
        deltaY: finiteNumber(params.deltaY) ?? 0,
      };
    }
    return null;
  }
  if (method === 'Input.insertText') return {kind: 'type'};
  if (method === 'Input.dispatchKeyEvent') {
    const type = String(params.type ?? '');
    return type === 'keyDown' || type === 'rawKeyDown' ? {kind: 'type'} : null;
  }
  if (method === 'Page.navigate' || method === 'Page.reload') return {kind: 'navigate'};
  return null;
}

/** Parses an incoming Aux.agentCursor command payload into a CursorAction, or null if invalid. */
export function parseCursorAction(params: AgentCursorCommand): {action: CursorAction; animate?: boolean} | null {
  const animate = typeof params.animate === 'boolean' ? params.animate : undefined;
  const x = finiteNumber(params.x);
  const y = finiteNumber(params.y);
  const buttons = finiteNumber(params.buttons);
  switch (params.kind) {
    case 'move':
      return x !== undefined && y !== undefined ? {action: {kind: 'move', x, y, ...(buttons !== undefined ? {buttons} : {})}, animate} : null;
    case 'press':
      return x !== undefined && y !== undefined
        ? {action: {kind: 'press', x, y, button: normalizeButton(params.button), clickCount: normalizeClickCount(params.clickCount), ...(buttons !== undefined ? {buttons} : {})}, animate}
        : null;
    case 'release':
      return x !== undefined && y !== undefined
        ? {action: {kind: 'release', x, y, button: normalizeButton(params.button), clickCount: normalizeClickCount(params.clickCount)}, animate}
        : null;
    case 'click':
      return x !== undefined && y !== undefined
        ? {action: {kind: 'click', x, y, button: normalizeButton(params.button), clickCount: normalizeClickCount(params.clickCount)}, animate}
        : null;
    case 'focus':
      return x !== undefined && y !== undefined ? {action: {kind: 'focus', x, y}, animate} : null;
    case 'type':
      return {action: {kind: 'type', ...(x !== undefined && y !== undefined ? {x, y} : {})}, animate};
    case 'scroll':
      return {
        action: {
          kind: 'scroll',
          ...(x !== undefined && y !== undefined ? {x, y} : {}),
          deltaX: finiteNumber(params.deltaX) ?? 0,
          deltaY: finiteNumber(params.deltaY) ?? 0,
        },
        animate,
      };
    case 'navigate':
      return {action: {kind: 'navigate'}, animate};
    case 'hide':
      return {action: {kind: 'hide'}, animate};
    default:
      return null;
  }
}

/** Disabled no-op cursor controller: never sends tab IPC, injects scripts, or delays screenshots. */
export function createAgentCursor(_deps?: AgentCursorDeps) {
  return {
    async send(_tabId: number, _action: CursorAction, _animate?: boolean) {},
    hide(_tabId: number) {},
    async suspend(_tabId: number) {},
    resume(_tabId: number) {},
    async aroundScreenshot<T>(_tabId: number, run: () => Promise<T>): Promise<T> {
      return run();
    },
    async handleTargetCommand(
      _params: AgentCursorCommand,
      _targetOfTab?: (tabId: number) => Promise<string | undefined>,
    ): Promise<{ok: true; shown: boolean}> {
      return {ok: true, shown: false};
    },
    isShown: (_tabId: number) => false,
    onCdpDispatch(_tabId: number, _method: string, _params: Record<string, unknown>) {},
    onTabActivated(_tabId: number, _windowId: number) {},
    onTabUpdated(_tabId: number, _change: {url?: string; status?: string}, _tab?: CursorTabInfo) {},
    onTabRemoved(_tabId: number) {},
    onTabReplaced(_addedTabId: number, _removedTabId: number) {},
    onWindowFocusChanged(_windowId: number) {},
    onWindowRemoved(_windowId: number) {},
    onZoomChange(_tabId: number, _zoomFactor: number) {},
    setAnimate(_enabled: boolean) {},
  };
}

export type AgentCursor = ReturnType<typeof createAgentCursor>;
