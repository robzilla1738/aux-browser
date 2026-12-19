
export type BrowserCursorKind = 'move' | 'press' | 'release' | 'click' | 'focus' | 'type' | 'scroll' | 'navigate' | 'hide' | 'suspend' | 'resume';

export type BrowserCursorEvent = {
  targetId: string;
  kind: BrowserCursorKind;
  x?: number;
  y?: number;
  button?: 'left' | 'right' | 'middle';
  clickCount?: number;
  buttons?: number;
  deltaX?: number;
  deltaY?: number;
  animate?: boolean;
};

export type BrowserCursorBridge = {
  runCommand(command: {method: string; params: Record<string, unknown>}, route: Record<string, unknown>, options?: {timeoutMs?: number}): Promise<unknown>;
};

const CURSOR_COMMAND_TIMEOUT_MS = 1200;

/** Builds a clean `Aux.agentCursor` params record with only defined finite fields. */
export function cursorCommandParams(event: BrowserCursorEvent): Record<string, unknown> {
  const params: Record<string, unknown> = {targetId: event.targetId, kind: event.kind};
  if (typeof event.x === 'number' && Number.isFinite(event.x)) params.x = event.x;
  if (typeof event.y === 'number' && Number.isFinite(event.y)) params.y = event.y;
  if (event.button === 'left' || event.button === 'right' || event.button === 'middle') params.button = event.button;
  if (typeof event.clickCount === 'number' && Number.isFinite(event.clickCount) && event.clickCount >= 1) params.clickCount = Math.floor(event.clickCount);
  if (typeof event.buttons === 'number' && Number.isFinite(event.buttons)) params.buttons = event.buttons;
  if (typeof event.deltaX === 'number' && Number.isFinite(event.deltaX)) params.deltaX = event.deltaX;
  if (typeof event.deltaY === 'number' && Number.isFinite(event.deltaY)) params.deltaY = event.deltaY;
  if (typeof event.animate === 'boolean') params.animate = event.animate;
  return params;
}

/** Creates a fire-and-forget cursor emitter bound to one profile/window bridge route. */
export function createBrowserCursorEmitter(options: {
  bridge: BrowserCursorBridge;
  route: Record<string, unknown>;
  animate?: () => boolean;
}) {
  const send = (event: BrowserCursorEvent, awaited = false): Promise<void> | void => {
    if (!event.targetId) return;
    const animate = event.animate ?? options.animate?.();
    const params = cursorCommandParams(animate === undefined ? event : {...event, animate});
    const run = options.bridge
      .runCommand({method: 'Aux.agentCursor', params}, options.route, {timeoutMs: CURSOR_COMMAND_TIMEOUT_MS})
      .then(() => undefined, () => undefined);
    return awaited ? run : void run;
  };
  return {
    emit(event: BrowserCursorEvent) {
      send(event, false);
    },
    async suspend(targetId: string) {
      await send({targetId, kind: 'suspend'}, true);
    },
    resume(targetId: string) {
      send({targetId, kind: 'resume'}, false);
    },
    hide(targetId: string) {
      send({targetId, kind: 'hide'}, false);
    },
  };
}

/** Maps a Computer Use `AuxActor.act` action + resolved target point into a BrowserCursorEvent. */
export function cursorEventForActorAction(
  targetId: string,
  action: {
    type?: string;
    button?: string;
    clickCount?: number;
    target?: {point?: {x?: number; y?: number}};
    from?: {point?: {x?: number; y?: number}};
    to?: {point?: {x?: number; y?: number}};
    direction?: string;
    distance?: number;
  },
  resolvedPoint?: {x: number; y: number} | null,
): BrowserCursorEvent | null {
  if (!targetId) return null;
  const point = resolvedPoint ?? (
    typeof action.target?.point?.x === 'number' && typeof action.target?.point?.y === 'number'
      ? {x: action.target.point.x, y: action.target.point.y}
      : null
  );
  const button = action.button === 'right' || action.button === 'middle' ? action.button : 'left';
  switch (action.type) {
    case 'click':
      return point ? {targetId, kind: 'click', x: point.x, y: point.y, button, clickCount: action.clickCount ?? 1} : null;
    case 'hover':
      return point ? {targetId, kind: 'move', x: point.x, y: point.y} : null;
    case 'type':
    case 'select':
      return point ? {targetId, kind: 'focus', x: point.x, y: point.y} : {targetId, kind: 'type'};
    case 'key':
      return {targetId, kind: 'type'};
    case 'scroll': {
      const dist = typeof action.distance === 'number' && Number.isFinite(action.distance) ? action.distance : 240;
      const deltaX = action.direction === 'left' ? -dist : action.direction === 'right' ? dist : 0;
      const deltaY = action.direction === 'up' ? -dist : action.direction === 'down' ? dist : 0;
      return {targetId, kind: 'scroll', ...(point ? {x: point.x, y: point.y} : {}), deltaX, deltaY};
    }
    case 'drag': {
      const dest = typeof action.to?.point?.x === 'number' && typeof action.to?.point?.y === 'number'
        ? {x: action.to.point.x, y: action.to.point.y}
        : point;
      return dest ? {targetId, kind: 'click', x: dest.x, y: dest.y} : null;
    }
    case 'navigate':
    case 'back':
    case 'forward':
      return {targetId, kind: 'navigate'};
    default:
      return null;
  }
}
