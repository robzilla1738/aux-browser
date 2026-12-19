import {t} from '../../strings/t.ts';

type Rect = {x: number; y: number; width: number; height: number};
export type SimulatorRotation = 0 | 90 | 180 | 270;
export type SimulatorBezel = {image: string; screenMask?: string; width: number; height: number; screen: Rect};
export type SimulatorPlatform = 'ios' | 'android';

export type DynamicTypeSize =
  | 'extra-small'
  | 'small'
  | 'medium'
  | 'large'
  | 'extra-large'
  | 'extra-extra-large'
  | 'extra-extra-extra-large'
  | 'accessibility-medium'
  | 'accessibility-large'
  | 'accessibility-extra-large'
  | 'accessibility-extra-extra-large'
  | 'accessibility-extra-extra-extra-large';

export const DYNAMIC_TYPE_SIZES: readonly {id: DynamicTypeSize; label: () => string; shortLabel: string}[] = [
  {id: 'extra-small', label: () => t('Extra Small'), shortLabel: 'XS'},
  {id: 'small', label: () => t('Small'), shortLabel: 'S'},
  {id: 'medium', label: () => t('Medium'), shortLabel: 'M'},
  {id: 'large', label: () => t('Large (Default)'), shortLabel: 'L'},
  {id: 'extra-large', label: () => t('Extra Large'), shortLabel: 'XL'},
  {id: 'extra-extra-large', label: () => t('2XL'), shortLabel: '2XL'},
  {id: 'extra-extra-extra-large', label: () => t('3XL'), shortLabel: '3XL'},
  {id: 'accessibility-medium', label: () => t('AX Medium'), shortLabel: 'AX1'},
  {id: 'accessibility-large', label: () => t('AX Large'), shortLabel: 'AX2'},
  {id: 'accessibility-extra-large', label: () => t('AX Extra Large'), shortLabel: 'AX3'},
  {id: 'accessibility-extra-extra-large', label: () => t('AX 2XL'), shortLabel: 'AX4'},
  {id: 'accessibility-extra-extra-extra-large', label: () => t('AX 3XL'), shortLabel: 'AX5'},
];

export const GPS_PRESETS: readonly {id: string; label: string; latitude: number; longitude: number}[] = [
  {id: 'sf', label: 'San Francisco', latitude: 37.7749, longitude: -122.4194},
  {id: 'cupertino', label: 'Cupertino', latitude: 37.3346, longitude: -122.009},
  {id: 'nyc', label: 'New York', latitude: 40.7128, longitude: -74.006},
  {id: 'london', label: 'London', latitude: 51.5074, longitude: -0.1278},
  {id: 'tokyo', label: 'Tokyo', latitude: 35.6762, longitude: 139.6503},
  {id: 'sydney', label: 'Sydney', latitude: -33.8688, longitude: 151.2093},
];

export const PUSH_PRESETS: readonly {id: string; label: () => string; payload: string}[] = [
  {
    id: 'alert',
    label: () => t('Alert'),
    payload: JSON.stringify({aps: {alert: {title: 'Test Notification', body: 'Sent from Aux Simulator Tools'}, sound: 'default', badge: 1}}, null, 2),
  },
  {
    id: 'badge',
    label: () => t('Badge'),
    payload: JSON.stringify({aps: {badge: 3, sound: 'default'}}, null, 2),
  },
  {
    id: 'silent',
    label: () => t('Silent'),
    payload: JSON.stringify({aps: {'content-available': 1}, source: 'aux-test'}, null, 2),
  },
];

export function formatRecordingDuration(ms: number): string {
  const totalSeconds = Math.max(0, Math.floor(ms / 1000));
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${minutes}:${String(seconds).padStart(2, '0')}`;
}

/** Validate an Apple Push Notification JSON string before submitting to simctl push. */
export function validatePushPayload(text: string): {ok: true; targetBundle?: string} | {ok: false; error: string} {
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch { return {ok: false, error: t('Payload must be valid JSON.')}; }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return {ok: false, error: t('Payload must be a JSON object.')};
  }
  const obj = parsed as Record<string, unknown>;
  if (!obj.aps || typeof obj.aps !== 'object' || Array.isArray(obj.aps)) {
    return {ok: false, error: t('Payload must contain an "aps" object.')};
  }
  if (new TextEncoder().encode(JSON.stringify(obj)).byteLength > 4096) {
    return {ok: false, error: t('Payload must be 4096 bytes or less.')};
  }
  const targetBundle = typeof obj['Simulator Target Bundle'] === 'string' && obj['Simulator Target Bundle'].trim()
    ? obj['Simulator Target Bundle'].trim()
    : undefined;
  return targetBundle ? {ok: true, targetBundle} : {ok: true};
}

type Size = {width: number; height: number};

/** AXe live frames use the portrait framebuffer. simctl PNGs and AXe input coordinates use the oriented display. */
export function simulatorVideoRotation(raster: Size | undefined, capture?: Size & {rotation?: SimulatorRotation | null}): SimulatorRotation {
  if (!raster || !capture || raster.width > raster.height) return 0;
  if (capture.width > capture.height) return capture.rotation === 90 ? 90 : 270;
  return capture.rotation === 180 ? 180 : 0;
}

/** Xcode's artwork is portrait; simctl's captured pixels are already upright in the device's current orientation. */
export function simulatorLayout(displayWidth: number, displayHeight: number, tablet: boolean, bezel?: SimulatorBezel | null, nativeRotation?: SimulatorRotation | null) {
  const landscape = displayWidth > displayHeight;
  const short = Math.min(displayWidth, displayHeight);
  const long = Math.max(displayWidth, displayHeight);
  const inset = short * (tablet ? 0.04 : 0.024);
  const portrait = bezel ?? {
    width: short + 2 * inset, height: long + 2 * inset,
    screen: {x: inset, y: inset, width: short, height: long},
  };
  const {width, height, screen} = portrait;
  if (!landscape) {
    if (nativeRotation !== 180) return {width, height, screen, rotation: 0};
    return {width, height, screen: {...screen, x: width - screen.x - screen.width, y: height - screen.y - screen.height}, rotation: 180};
  }
  const clockwise = nativeRotation === 90;
  return {
    width: height, height: width, rotation: clockwise ? 90 : 270,
    screen: {
      x: clockwise ? height - screen.y - screen.height : screen.y,
      y: clockwise ? screen.x : width - screen.x - screen.width,
      width: screen.height, height: screen.width,
    },
  };
}

/** Map a client pointer coordinate into [0, 1] device screen coordinates, accounting for optional aspect-fit letterboxing. */
export function displayPoint(
  clientX: number,
  clientY: number,
  rect: Pick<DOMRect, 'left' | 'top' | 'width' | 'height'>,
  contentAspect?: number,
) {
  if (rect.width <= 0 || rect.height <= 0) return {x: 0, y: 0};
  let left = rect.left;
  let top = rect.top;
  let width = rect.width;
  let height = rect.height;
  if (contentAspect && contentAspect > 0) {
    const boxAspect = width / height;
    if (Math.abs(boxAspect - contentAspect) > 0.005) {
      if (boxAspect > contentAspect) {
        const fitted = height * contentAspect;
        left += (width - fitted) / 2;
        width = fitted;
      } else {
        const fitted = width / contentAspect;
        top += (height - fitted) / 2;
        height = fitted;
      }
    }
  }
  return {
    x: Math.min(1, Math.max(0, (clientX - left) / width)),
    y: Math.min(1, Math.max(0, (clientY - top) / height)),
  };
}

/** Decide whether a pointer movement was a tap, quick flick/swipe, or deliberate drag. */
export function classifyPointerGesture(distancePx: number, durationMs: number): 'tap' | 'swipe' | 'drag' {
  if (distancePx < 5) return 'tap';
  return durationMs >= 320 ? 'drag' : 'swipe';
}

const SIMULATOR_KEYS = new Set(['Backspace', 'Delete', 'Enter', 'Escape', 'ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End']);

/** Translate the keyboard proxy's keys to simulator input, leaving navigation keys alone until input is captured. */
export function simulatorKey({key, metaKey, ctrlKey, altKey, shiftKey, isComposing}: Pick<KeyboardEvent, 'key' | 'metaKey' | 'ctrlKey' | 'altKey' | 'shiftKey' | 'isComposing'>, captured: boolean) {
  if (isComposing || ctrlKey) return undefined;
  if (!metaKey && !altKey && shiftKey && key === 'Escape' && captured) return {kind: 'release'} as const;
  if (!metaKey && !altKey && !shiftKey && key === 'Enter' && !captured) return {kind: 'capture'} as const;
  let send: string | undefined;
  if (metaKey && !altKey && !shiftKey) {
    const lower = key.toLowerCase();
    if (lower === 'a') send = 'SelectAll';
    else if (lower === 'c') send = 'Copy';
    else if (lower === 'z') send = 'Undo';
    else if (key === 'Backspace') send = 'DeleteToLineStart';
  } else if (metaKey && shiftKey && !altKey && key.toLowerCase() === 'z') {
    send = 'Redo';
  } else if (altKey && !metaKey && !shiftKey && key === 'Backspace') {
    send = 'DeletePreviousWord';
  } else if (!metaKey && !altKey && key === 'Tab' && captured) {
    send = shiftKey ? 'BackTab' : 'Tab';
  } else if (!metaKey && !altKey && !shiftKey && SIMULATOR_KEYS.has(key)) {
    send = key;
  }
  return send ? {kind: 'send', key: send} as const : undefined;
}

type Input = {action: string; args: Record<string, unknown>};

/** Text arriving while a tap or another burst is in flight stays in order with the user's next gesture. */
export function simulatorInputs(send: (input: Input) => Promise<void>, failed: (error: unknown) => void, idle: () => void) {
  const pending: Input[] = [];
  let running = false;
  let closed = false;
  async function drain() {
    if (running || closed) return;
    running = true;
    while (!closed && pending.length) {
      const input = pending.shift()!;
      try {
        await send(input);
      } catch (error) {
        pending.length = 0;
        if (!closed) failed(error);
        break;
      }
    }
    running = false;
    if (!closed) idle();
  }
  return {
    push(action: string, args: Record<string, unknown> = {}) {
      if (closed) return;
      if (action === 'type' && typeof args.text === 'string') {
        // The daemon accepts up to 256 UTF-16 units. Never split a surrogate pair.
        for (const char of args.text) {
          const tail = pending.at(-1);
          if (tail?.action === 'type' && typeof tail.args.text === 'string' && tail.args.text.length + char.length <= 256) tail.args.text += char;
          else pending.push({action, args: {text: char}});
        }
      } else pending.push({action, args});
      void drain();
    },
    get busy() { return running; },
    close() { closed = true; pending.length = 0; },
  };
}
