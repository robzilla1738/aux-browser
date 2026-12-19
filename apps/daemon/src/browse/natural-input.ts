
export interface InputClient {
  send(method: string, params?: Record<string, unknown>, sessionId?: string, options?: import('../browser/bound-actions.ts').DispatchOptions): Promise<unknown>;
  onEvent?(listener: (event: {method: string; params: unknown; sessionId?: string}) => void): () => void;
}
export const naturalInputEnabled = (env: NodeJS.ProcessEnv = process.env) => /^(1|true|on|yes)$/i.test(env.AUX_NATURAL_INPUT ?? '');

type Point = {x: number; y: number};
/** Randomness and time, given so tests can fix them. */
export interface Pace {random(): number; sleep(ms: number): Promise<void>; now(): number}
const realPace: Pace = {random: Math.random, sleep: ms => new Promise(resolve => setTimeout(resolve, ms)), now: () => performance.now()};

const between = (pace: Pace, low: number, high: number) => low + (high - low) * pace.random();
/** A standard normal sample (Box-Muller). */
const normal = (pace: Pace) => Math.sqrt(-2 * Math.log(1 - pace.random())) * Math.cos(2 * Math.PI * pace.random());

/** The points of one movement from `from` to `to`, the target itself left off (the real event lands there). */
export function movement(from: Point, to: Point, pace: Pace): {points: Point[]; gaps: number[]} {
  const dx = to.x - from.x, dy = to.y - from.y, distance = Math.hypot(dx, dy);
  if (distance < 2) return {points: [], gaps: []};
  const duration = Math.min(800, (70 + 90 * Math.log2(distance / 40 + 1)) * between(pace, 0.85, 1.2));
  // A cubic curve bowed to one side by 4% to 16% of the distance.
  const side = pace.random() < 0.5 ? -1 : 1, bow = side * distance * between(pace, 0.04, 0.16), nx = -dy / distance, ny = dx / distance;
  const c1 = {x: from.x + dx * 0.3 + nx * bow, y: from.y + dy * 0.3 + ny * bow}, c2 = {x: from.x + dx * 0.7 + nx * bow * 0.6, y: from.y + dy * 0.7 + ny * bow * 0.6};
  const bezier = (t: number) => {
    const u = 1 - t;
    return {x: u ** 3 * from.x + 3 * u * u * t * c1.x + 3 * u * t * t * c2.x + t ** 3 * to.x, y: u ** 3 * from.y + 3 * u * u * t * c1.y + 3 * u * t * t * c2.y + t ** 3 * to.y};
  };
  const points: Point[] = [], gaps: number[] = [];
  for (let elapsed = between(pace, 8, 17); elapsed < duration; elapsed += between(pace, 8, 17)) {
    const tau = elapsed / duration, eased = 10 * tau ** 3 - 15 * tau ** 4 + 6 * tau ** 5; // minimum jerk
    const fade = 1 - tau, at = bezier(eased);
    points.push({x: at.x + normal(pace) * 0.6 * fade, y: at.y + normal(pace) * 0.6 * fade});
    gaps.push(between(pace, 8, 17));
  }
  // Past 250 px, one move in five overshoots by 4 to 10 px and comes back in 4 to 7 steps.
  if (distance > 250 && pace.random() < 0.2) {
    const over = between(pace, 4, 10), past = {x: to.x + dx / distance * over, y: to.y + dy / distance * over}, steps = 4 + Math.floor(pace.random() * 4);
    points.push(past);
    gaps.push(between(pace, 8, 17));
    for (let step = 1; step < steps; step++) {
      points.push({x: past.x + (to.x - past.x) * step / steps, y: past.y + (to.y - past.y) * step / steps});
      gaps.push(between(pace, 8, 17));
    }
  }
  return {points, gaps};
}

/** A local development page: http(s) on localhost, a .localhost, .local or .test name, or a private address. */
export function isLocalPage(address: string): boolean {
  let url: URL;
  try {
    url = new URL(address);
  } catch {
    return false;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return false;
  const host = url.hostname.replace(/^\[|\]$/g, '');
  return host === 'localhost' || /\.(localhost|local|test)$/.test(host) || /^(127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(host) || host === '::1' || /^f[cd]/i.test(host);
}

export function drawPointer(_unused: unknown, _point: {x: number; y: number; press: boolean}): boolean {
  return false;
}

/** The agent's client. `enabled`: true paces its input, false leaves the client as it is (exact events, for tests); unset,
 * the environment decides the pacing (naturalInputEnabled) and the rest of the wrapper stays. Web DOM pointer overlays are
 * disabled so no `<aux-pointer>` element or isolated world is ever injected into web pages. */
export function inputClient<C extends InputClient>(client: C, {enabled, pace = realPace}: {enabled?: boolean; pace?: Pace; drawPointer?: boolean} = {}): C {
  if (enabled === false) return client;
  const pacing = enabled ?? naturalInputEnabled();
  type Options = import('../browser/bound-actions.ts').DispatchOptions | undefined;
  type Tab = {queue: Promise<unknown>; pointer?: Point; aim?: {key: string; offset: Point}; lastKey?: number};
  const tabs = new Map<string, Tab>(), tabOf = (sessionId = '') => {
    let tab = tabs.get(sessionId);
    if (!tab) tabs.set(sessionId, tab = {queue: Promise.resolve()});
    return tab;
  };
  const raw = (method: string, params: Record<string, unknown> | undefined, sessionId?: string, options?: import('../browser/bound-actions.ts').DispatchOptions) =>
    client.send(method, params, sessionId, options);
  client.onEvent?.(({method, params, sessionId}) => {
    if (method === 'Target.detachedFromTarget') {
      const detached = (params as {sessionId?: string} | undefined)?.sessionId || sessionId;
      if (detached) tabs.delete(detached);
    }
  });
  /** A movement to `to`, its samples paced but never waiting longer for the reply (a background tab holds replies). The
   * first movement in a tab starts somewhere near in its viewport, which is read only then. */
  const travel = async (tab: Tab, sessionId: string | undefined, to: Point, buttons: Record<string, unknown>, options: Options) => {
    const viewport = tab.pointer ? undefined : await viewportOf(sessionId, options);
    const from = tab.pointer ?? {x: Math.max(0, Math.min(viewport!.x, to.x + between(pace, -260, 260))), y: Math.max(0, Math.min(viewport!.y, to.y + between(pace, -180, 180)))};
    const {points, gaps} = movement(from, to, pace);
    for (const [index, point] of points.entries()) {
      void raw('Input.dispatchMouseEvent', {type: 'mouseMoved', x: point.x, y: point.y, ...buttons}, sessionId, options).catch(() => undefined);
      await pace.sleep(gaps[index]!);
    }
  };
  const viewportOf = async (sessionId: string | undefined, options: Options): Promise<Point> => {
    const metrics = await raw('Page.getLayoutMetrics', {}, sessionId, options).catch(() => undefined) as {cssLayoutViewport?: {clientWidth: number; clientHeight: number}} | undefined;
    return {x: metrics?.cssLayoutViewport?.clientWidth ?? 1280, y: metrics?.cssLayoutViewport?.clientHeight ?? 800};
  };
  /** `options` (the caller's deadline and release, browser/bound-actions.ts) go with the event and every sample, read and
   * drawing it makes, so a page's dialog lets them all go. */
  async function paced(method: string, params: Record<string, unknown>, sessionId?: string, options?: Options): Promise<unknown> {
    const tab = tabOf(sessionId);
    if (method === 'Input.dispatchMouseEvent' && typeof params.x === 'number' && typeof params.y === 'number') {
      const type = String(params.type);
      // Direct input: the event as sent, at once.
      if (!pacing) {
        if (type !== 'mouseWheel') tab.pointer = {x: params.x, y: params.y};
        return raw(method, params, sessionId, options);
      }
      if (type === 'mouseWheel') {
        // A wheel of 40 px or more glides: 4 or more frames at about 60 Hz, eased out, the last the real event.
        const deltaX = Number(params.deltaX ?? 0), deltaY = Number(params.deltaY ?? 0), distance = Math.hypot(deltaX, deltaY);
        if (distance < 40) return raw(method, params, sessionId, options);
        const total = Math.min(550, 120 + 0.4 * distance) * between(pace, 0.85, 1.15), frames = Math.max(4, Math.round(total / 16.7));
        let sentX = 0, sentY = 0;
        for (let frame = 1; frame < frames; frame++) {
          const eased = 1 - (1 - frame / frames) ** 3, stepX = deltaX * eased - sentX, stepY = deltaY * eased - sentY;
          sentX += stepX;
          sentY += stepY;
          void raw(method, {...params, deltaX: stepX, deltaY: stepY}, sessionId, options).catch(() => undefined);
          await pace.sleep(total / frames);
        }
        return raw(method, {...params, deltaX: deltaX - sentX, deltaY: deltaY - sentY}, sessionId, options);
      }
      // Aim: a few pixels off centre, the same offset for the move, press and release on one target.
      const key = `${Math.round(params.x)}:${Math.round(params.y)}`;
      if (tab.aim?.key !== key) tab.aim = {key, offset: {x: normal(pace) * 2.2, y: normal(pace) * 1.6}};
      const target = {x: params.x + tab.aim.offset.x, y: params.y + tab.aim.offset.y}, buttons = {button: type === 'mouseMoved' ? params.button ?? 'none' : 'none', buttons: params.buttons ?? 0};
      const far = !tab.pointer || Math.hypot(tab.pointer.x - target.x, tab.pointer.y - target.y) > 2;
      if (type === 'mouseMoved' || far) await travel(tab, sessionId, target, buttons, options);
      if (type === 'mousePressed') await pace.sleep(between(pace, 40, 110));
      if (type === 'mouseReleased') await pace.sleep(between(pace, 55, 120));
      tab.pointer = target;
      return raw(method, {...params, x: target.x, y: target.y}, sessionId, options);
    }
    if (pacing && method === 'Input.dispatchKeyEvent' && (params.type === 'keyDown' || params.type === 'rawKeyDown')) {
      const now = pace.now();
      if (tab.lastKey !== undefined && now - tab.lastKey < 1000) await pace.sleep(between(pace, 30, 100));
      tab.lastKey = pace.now();
    }
    return raw(method, params, sessionId, options);
  }
  const wrapped = Object.create(client) as C;
  wrapped.send = async (method: string, params: Record<string, unknown> = {}, sessionId?: string, options?: import('../browser/bound-actions.ts').DispatchOptions) => {
    if (method === 'Page.enable') {
      // Chromium's EmulationHandler::SetFocusEmulationEnabled(true) calls IncrementCapturerCount(..., stay_hidden=false),
      // transitioning background agent tabs to Visibility::VISIBLE + hasFocus() === true (zero lifecycle contradiction,
      // non-zero outerWidth/Height, unthrottled timers, and instant Input.dispatchMouseEvent clicks).
      const [answer] = await Promise.all([
        raw(method, params, sessionId, options),
        raw('Emulation.setFocusEmulationEnabled', {enabled: true}, sessionId, options).catch(() => undefined),
      ]);
      return answer;
    }
    if (!method.startsWith('Input.')) return raw(method, params, sessionId, options);
    // A tab's commands stay in order: a press waits for the movement before it.
    const tab = tabOf(sessionId), run = tab.queue.then(() => paced(method, params, sessionId, options));
    tab.queue = run.catch(() => undefined);
    return run;
  };
  return wrapped;
}
