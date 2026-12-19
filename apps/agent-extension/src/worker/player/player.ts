
import type {CaptureTones, Tone} from '../../chat/live-view/capture-tones.ts';

export const PORT = 'aux.tab-preview.stream';
export const LIMITS = {width: 960, height: 600, frameRate: 24, firstFrameMs: 5_000, retryMs: 2_000, toneEveryMs: 350};

export type Options = {parentOrigin: string; targetId: string; title: string; analyzeTopTone: boolean; fitViewport?: boolean};
export type FrameSize = {width: number; height: number};
type Capture = {stop(): void; onEnded(listener: () => void, signal: AbortSignal): void};

export type PlayerDeps = {
  options: Options;
  /** Posts to the card, at its origin. */
  toCard(message: object): void;
  connect(): {post(message: object): void; onMessage(listener: (message: unknown) => void): void; onDisconnect(listener: () => void): void};
  /** The tab's stream for a stream id, at most 960 × 600 and 24 frames a second. */
  media(streamId: string): Promise<Capture>;
  /** Shows the stream; resolves when its first frame is drawn. */
  show(stream: Capture, signal: AbortSignal): Promise<FrameSize | void>;
  /** Hides the video, optionally retaining a painted frame in memory. Returns whether one remains visible. */
  hide(keepFrame?: boolean): boolean | void;
  captureTones(): CaptureTones;
  isDocumentVisible(): boolean;
  timer(fire: () => void, ms: number): () => void;
};

/** Only the card may talk to the player: its own window and the origin it was opened by. */
export const isFromCard = (event: {source: unknown; origin: string; data: unknown}, card: {window: unknown; origin: string}) =>
  event.source === card.window && event.origin === card.origin && typeof event.data === 'object' && event.data !== null;

export function createPlayer(deps: PlayerDeps) {
  let isLive = false;
  let port: ReturnType<PlayerDeps['connect']> | undefined;
  let stream: Capture | undefined;
  let captureLifetime: AbortController | undefined;
  let attempt = 0;
  let cancelRetry = () => {};
  let cancelFirstFrame = () => {};
  let cancelTone = () => {};
  const state: {visible: boolean; topTone: Tone | null; bottomTone?: Tone; frame?: FrameSize} = {visible: false, topTone: null};
  let lastVisible: boolean | undefined;

  const wanted = () => isLive && deps.isDocumentVisible();

  function render(next: Partial<typeof state>) {
    const before = JSON.stringify(state);
    Object.assign(state, next);
    const {visible, topTone, bottomTone, frame} = state;
    if (JSON.stringify(state) !== before) deps.toCard({type: 'aux.tab-preview.render-state', visible, topTone, ...(bottomTone ? {bottomTone} : {}), ...(frame ? {frame} : {})});
  }

  function stopStream() {
    cancelFirstFrame();
    cancelTone();
    captureLifetime?.abort();
    captureLifetime = undefined;
    const hasStill = deps.hide(deps.options.fitViewport) === true;
    stream?.stop();
    stream = undefined;
    if (!hasStill) render({visible: false, topTone: null, bottomTone: undefined, frame: undefined});
  }

  function retryLater() {
    cancelRetry();
    cancelRetry = deps.timer(() => wanted() && port?.post({type: 'retry'}), LIMITS.retryMs);
  }

  function sampleTone() {
    const {top, bottom} = deps.captureTones();
    if (top || bottom) render({topTone: top ?? null, bottomTone: bottom});
    cancelTone = deps.timer(sampleTone, LIMITS.toneEveryMs);
  }

  function recover(mine: number) {
    if (mine !== attempt) return;
    attempt++;
    stopStream();
    if (wanted()) retryLater();
  }

  async function play(streamId: string) {
    const mine = ++attempt;
    cancelRetry();
    stopStream();
    const lifetime = captureLifetime = new AbortController();
    // One deadline for acquiring the stream and drawing its first frame.
    cancelFirstFrame = deps.timer(() => recover(mine), LIMITS.firstFrameMs);
    try {
      const given = await deps.media(streamId);
      if (mine !== attempt || !wanted()) return given.stop();
      stream = given;
      given.onEnded(() => recover(mine), lifetime.signal);
      lifetime.signal.throwIfAborted();
      const frame = await deps.show(given, lifetime.signal);
      if (mine !== attempt) return;
      cancelFirstFrame();
      render({visible: true, ...(deps.options.fitViewport && frame ? {frame} : {})});
      if (deps.options.analyzeTopTone) sampleTone();
    } catch {
      recover(mine);
    }
  }

  function onPortMessage(message: unknown) {
    const {type, streamId, reason} = (message ?? {}) as {type?: string; streamId?: unknown; reason?: unknown};
    if (type === 'stream-id' && typeof streamId === 'string' && wanted()) return void play(streamId);
    if (type !== 'fallback') return;
    attempt++;
    cancelRetry();
    stopStream();
    if (reason === 'closed' || reason === 'target-unavailable') {
      deps.toCard({type: 'aux.tab-preview.closed', targetId: deps.options.targetId});
      return;
    }
    // A newly registered target may not be enumerable yet. A confirmed closed tab waits for a new target.
    if (reason === 'capture-failed' || reason === 'no-tab') retryLater();
  }

  /** The visible state the worker hears: on every change only. */
  function tellVisibility() {
    const visible = wanted();
    if (visible === lastVisible) return;
    lastVisible = visible;
    if (visible && !port) return subscribe();
    port?.post({type: 'visibility', visible});
    if (!visible) {
      attempt++;
      cancelRetry();
      stopStream();
    }
  }

  function subscribe() {
    port = deps.connect();
    port.onMessage(onPortMessage);
    port.onDisconnect(() => {
      port = undefined;
      attempt++;
      stopStream();
      cancelRetry();
      if (wanted()) cancelRetry = deps.timer(() => { if (wanted() && !port) subscribe(); }, LIMITS.retryMs);
    });
    lastVisible = wanted();
    port.post({type: 'subscribe', targetId: deps.options.targetId, visible: lastVisible});
  }

  return {
    start() {
      subscribe();
      deps.toCard({type: 'aux.tab-preview.ready'});
    },
    /** `{type: "aux.tab-preview.visibility", live}` from the card. */
    cardSays(message: {type?: unknown; live?: unknown}) {
      if (message.type !== 'aux.tab-preview.visibility') return;
      isLive = message.live === true;
      tellVisibility();
    },
    /** A playing tab may resize without changing its target. */
    frameSizeChanged(frame: FrameSize) {
      if (deps.options.fitViewport && stream && state.visible) render({frame});
    },
    /** The player's own document was shown or hidden. */
    documentVisibilityChanged: tellVisibility,
  };
}
