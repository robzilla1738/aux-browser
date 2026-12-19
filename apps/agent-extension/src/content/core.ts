import {installRegistry, type ContentChrome, type ContentListener, type Feature, type FeatureContext, type StorageListener} from './registry.ts';
import {ARMED_MS, TAP_GAP_MS, enabledKinds, isHotkey, type Hotkey, type LassoSettings} from './taps.ts';
import {lassoSettingsKey} from '../platform/lasso-cache.ts';
import {LAST_BINDING_KEY} from '../platform/binding.ts';

export const LOGIN_HINT_KEY = 'aux.loginHint.v1';
export const CAPTURE_KEY = 'aux.capture.enabled.v2';
const SELECT_SETTLE_MS = 80;
const TRANSLATE_MESSAGES = new Set([
  'translate:page-start',
  'translate:page-cancel',
  'translate:page-dismiss',
  'translate:page-status',
  'translate:selection',
]);
const SINCE_VISIT_MESSAGES = new Set([
  'since-visit:track',
  'since-visit:untrack',
  'since-visit:command',
]);
const NEURAL_FILTER_MESSAGES = new Set([
  'neural-filter:sync',
  'neural-filter:disable',
]);
const SMART_PASTE_MESSAGES = new Set([
  'smart-paste:inspect-fallback',
  'smart-paste:apply',
  'smart-paste:undo',
]);
const AUDIO_BRAIN_MESSAGES = new Set([
  'audio-brain:media-state',
  'audio-brain:seek',
]);

type Point = {x: number; y: number};
type KeyEvent = {type: string; key: string; repeat?: boolean; altKey?: boolean; ctrlKey?: boolean; shiftKey?: boolean; metaKey?: boolean};
type MousePressEvent = {isTrusted: boolean; button: number; shiftKey: boolean; metaKey: boolean; x: number; y: number; preventDefault(): void};

/** The page as the core uses it; a test gives a small stand-in. */
export type Page = {
  isTopFrame: boolean;
  /** True on Google Docs documents, where text selection is drawn on canvas without DOM selectionchange events. */
  isDocs?: boolean;
  /** Whether an `<input type="password">` is focused (or `target` is one, when passed from `focusin`). */
  isPasswordField(target?: unknown): boolean;
  /** Whether text is selected now, in the document or in the focused field. */
  hasSelection(): boolean;
  /** What a press the page was held back from would have done to focus at a point: the field there focused with its
   * caret at the point, else the focusable element there focused, else focus let go. */
  focusAt(x: number, y: number): void;
  /** Passive unless `isPassive` is false; `onDocument` listens non-capturing on `document` instead of capturing `window`. */
  listen(type: string, listener: (event: never) => void, options?: {isPassive?: boolean; onDocument?: boolean}): () => void;
  timer(fire: () => void, ms: number): () => void;
  now(): number;
};

/** The account a last-binding record names (4.3 of extension-data-client.md). */
function accountOf(record: unknown): number | undefined {
  try {
    const accountId = typeof record === 'string' ? (JSON.parse(record) as {accountId?: unknown}).accountId : undefined;
    return typeof accountId === 'number' ? accountId : undefined;
  } catch {
    return undefined;
  }
}

/** `scope` is where the registry lives: the isolated world's global object, or a test's own. */
export function startCore(chrome: ContentChrome, page: Page, scope: object = globalThis): (() => void) | undefined {
  // Section 2: only the top frame of a tab acts.
  if (!page.isTopFrame) return undefined;

  const clear = (stops: (() => void)[]) => stops.splice(0).forEach(stop => stop());
  const pt = (event: Point): Point => ({x: event.x, y: event.y});
  const on = page.listen;
  const onDoc = (type: string, listener: (event: never) => void) => on(type, listener, {onDocument: true});
  const {local, onChanged: storageChanged} = chrome.storage;
  const {onMessage: messageEvent} = chrome.runtime;
  const features = new Map<string, Promise<Feature>>();
  const loginStops: (() => void)[] = [];
  const armStops: (() => void)[] = [];
  const heldStops: (() => void)[] = [];
  const watchStops: (() => void)[] = [];
  const releaseStops: (() => void)[] = [];
  const dragStops: (() => void)[] = [];
  let isDisposed = false;
  let stopMenu: (() => void) | undefined;
  let stopSettle: (() => void) | undefined;
  const registry = installRegistry(() => {
    isDisposed = true;
    stopMenu?.();
    stopSettle?.();
    messageEvent.removeListener(onMessage);
    storageChanged.removeListener(onChanged);
    for (const stops of [loginStops, armStops, heldStops, watchStops, releaseStops, dragStops]) clear(stops);
    for (const feature of features.values()) void feature.then(loaded => loaded.dispose(), () => {});
  }, scope);

  const send = (message: object) => chrome.runtime.sendMessage(message).catch(() => undefined);
  const localValue = (key: string) => local.get(key).then(stored => stored[key]);
  const context: FeatureContext = {chrome, send};

  /** A feature, injected by the worker the first time it is wanted. */
  function feature(name: string): Promise<Feature> {
    let loading = features.get(name);
    if (!loading) {
      loading = send({type: 'aux-content:load', feature: name}).then(() => {
        const start = registry.starters.get(name);
        if (!start || isDisposed) throw new Error(`Content feature ${name} did not load.`);
        return start(context);
      });
      features.set(name, loading);
      loading.catch(() => features.delete(name));
    }
    return loading;
  }

  // 1. Login hint: checked lazily when a password field is focused (or already autofocused),
  // eliminating per-page storage reads, DOM querySelector walks, and the 3 s recheck timer.
  const reportLogin = () => {
    clear(loginStops);
    void localValue(LOGIN_HINT_KEY).then(seen => {
      if (!isDisposed && seen === undefined) void send({type: 'aux-login-form-seen'});
    }, () => {});
  };
  if (page.isPasswordField()) reportLogin();
  else loginStops.push(on('focusin', (event: {target?: unknown}) => page.isPasswordField(event.target) && reportLogin()));

  // 2 and 3. Messages from the worker: the zoom indicator, translation, since last visit.
  let menuAt: Point | undefined;
  stopMenu = on('contextmenu', (event: Point) => void (menuAt = pt(event)));
  const onMessage: ContentListener = (message, sender, respond) => {
    // Only the worker sends page commands; ignore messages from tabs/content scripts so core.js in
    // another context never races or hijacks page→worker requests.
    if ((sender as {tab?: unknown} | null | undefined)?.tab) return false;
    const {type, zoomFactor} = (message ?? {}) as {type?: string; zoomFactor?: number};
    const relayFeature = (name: string, wake?: string, idleOk = true) => {
      if (wake !== undefined && type !== wake && !features.has(name)) {
        respond({ok: idleOk});
        return false;
      }
      void feature(name).then(loaded => (loaded.message as (given: unknown) => unknown)(message)).then(respond, () => respond({ok: false}));
      return true;
    };
    if (type === 'current-zoom-indicator:show') void feature('zoom').then(loaded => (loaded.show as (factor?: number) => void)(zoomFactor), () => {});
    else if (type !== undefined && TRANSLATE_MESSAGES.has(type)) {
      void feature('translate').then(loaded => (loaded.message as (given: unknown, at: unknown) => Promise<unknown>)(message, menuAt)).then(respond, failure => respond({token: (message as {token?: string}).token, errorMessage: String(failure)}));
      return true;
    } else if (type !== undefined && SINCE_VISIT_MESSAGES.has(type)) return relayFeature('since-visit', 'since-visit:track', false);
    else if (type !== undefined && NEURAL_FILTER_MESSAGES.has(type)) return relayFeature('neural-filter', 'neural-filter:sync');
    else if (type !== undefined && SMART_PASTE_MESSAGES.has(type)) return relayFeature('smart-paste');
    else if (type !== undefined && AUDIO_BRAIN_MESSAGES.has(type)) return relayFeature('audio-brain');
    else if (type?.startsWith('aux-cursor:')) {
      respond({ok: true});
      return false;
    }
    else if (type?.startsWith('aux-repro:')) return relayFeature('repro-recorder', 'aux-repro:start');
    else if (type?.startsWith('aux-teach:')) return relayFeature('teach', 'aux-teach:activate');
    else return false;
    respond({ok: true});
    return false;
  };
  messageEvent.addListener(onMessage);

  // 4. Capture's ⇧⌘ drag, unless capture is switched off: the preference pre-warms on first Shift/Meta keydown or
  // ⇧⌘ viewport entry, and the non-passive mousedown listener attaches ONLY once capture is confirmed on and while
  // both Shift and Meta remain held (so capture-off never calls preventDefault() or focusAt()).
  let captureOn: boolean | undefined;
  let captureRead: Promise<boolean> | undefined;
  let captureArmed = false;

  const readCapture = () =>
    captureRead ??= localValue(CAPTURE_KEY).then(
      value => !isDisposed && ((captureOn ??= value !== false) || (disarm(), sync(), false)),
      () => ((captureRead = undefined), false),
    );

  const disarm = () => { captureArmed = false; clear(armStops); if (!tapDown) clear(releaseStops); };

  function armCapture() {
    if (captureOn === false || captureArmed || isDisposed) return;
    if (!armStops.length) {
      watchRelease();
      armStops.push(onDoc('pointerleave', disarm));
      if (captureOn === undefined) return void readCapture().then(enabled => enabled && armStops.length && armCapture());
    }
    if (captureOn !== true) return;
    captureArmed = true;
    armStops.push(
      on('mousedown', (event: MousePressEvent) => {
        clear(heldStops);
        if (!event.isTrusted || event.button !== 0 || !event.shiftKey || !event.metaKey) return;
        event.preventDefault();
        const at = pt(event);
        heldStops.push(
          on('mouseup', (up: {button: number}) => { clear(heldStops); if (up.button === 0) page.focusAt(at.x, at.y); }),
          on('pointercancel', () => clear(heldStops)),
        );
        void send({type: 'capture:press'});
      }, {isPassive: false}),
    );
  }

  // 5. Selection and Lasso: settings load lazily on the first finished selection or modifier double-tap.
  let accountId: number | undefined;
  let current: LassoSettings | undefined;
  let kinds = {text: true, lasso: true};
  let hotkey: Hotkey | undefined;
  let selection: Feature | undefined;
  let settingsGen = 0;
  let settingsRead: Promise<boolean> | undefined;
  let tapDown = false;
  let tapKey: Hotkey | undefined;
  let lastTapAt = -Infinity;
  let dragPress: Point | undefined;

  const resetTaps = () => { tapDown = false; tapKey = undefined; lastTapAt = -Infinity; if (!armStops.length) clear(releaseStops); };
  const cancelSettle = () => { stopSettle?.(); stopSettle = undefined; };
  const clearDrag = () => { cancelSettle(); dragPress = undefined; clear(dragStops); };
  const watchRelease = () => {
    if (releaseStops.length || isDisposed) return;
    releaseStops.push(
      on('keyup', onKeyUp),
      on('blur', () => { resetTaps(); disarm(); }),
    );
  };

  function apply(next: LassoSettings | undefined) {
    current = next;
    kinds = enabledKinds(next);
    hotkey = next?.hotkey ?? 'Alt';
    resetTaps();
    (selection?.configure as ((given: unknown, account: number | undefined) => void) | undefined)?.(next, accountId);
    sync();
  }

  function loadSettings(): Promise<boolean> {
    if (accountId !== undefined) return Promise.resolve(true);
    if (!settingsRead) {
      const gen = ++settingsGen;
      settingsRead = send({type: 'lasso:get-settings'}).then(reply => {
        settingsRead = undefined;
        const answer = reply as {ok?: boolean; accountId?: number; settings?: LassoSettings} | undefined;
        if (isDisposed || gen !== settingsGen || answer?.ok !== true || typeof answer.accountId !== 'number') return false;
        accountId = answer.accountId;
        apply(answer.settings);
        return true;
      });
    }
    return settingsRead;
  }

  const handOver = (method: 'arm' | 'look', arg?: unknown) => void feature('selection').then(loaded => {
    if (isDisposed) return;
    if (selection !== loaded) { selection = loaded; apply(current); }
    (loaded[method] as (given?: unknown) => void)(arg);
  }, () => {});

  const onSelect = (drag?: {press: Point; release: Point}) => {
    if (!selection && page.hasSelection()) {
      void loadSettings().then(ok => ok && !selection && kinds.text && page.hasSelection() && handOver('look', drag));
    }
  };

  const finishDrag = (event: Point) => {
    const drag = dragPress && {press: dragPress, release: pt(event)};
    clearDrag();
    onSelect(drag);
  };

  // Watch pointermove/pointerup only once a selection begins (selectstart or non-collapsed selectionchange):
  // button/link clicks never fire either event, while a mouse drag is caught on the very first pointermove so
  // selection.ts never mounts mid-drag or spams partial selections.
  function watchDrag() {
    if (dragStops.length || isDisposed) return;
    dragStops.push(
      on('pointermove', (event: Point & {buttons?: number}) => {
        if (!((event.buttons ?? 0) & 1)) return void (!stopSettle && clearDrag());
        dragPress ??= pt(event);
        cancelSettle();
      }),
      on('pointerup', finishDrag),
      on('pointercancel', clearDrag),
    );
  }

  function onSelectionChange() {
    cancelSettle();
    if (!page.hasSelection()) return;
    watchDrag();
    if (!dragPress) stopSettle = page.timer(() => { clearDrag(); onSelect(); }, SELECT_SETTLE_MS);
  }

  function onKeyDown(event: KeyEvent) {
    const key = event.key;
    if (captureOn === undefined && (key === 'Shift' || key === 'Meta')) void readCapture();
    if (event.shiftKey && event.metaKey) { resetTaps(); armCapture(); return; }
    if (!kinds.lasso) return;
    if (
      (hotkey ? key !== hotkey : !isHotkey(key))
      || (tapDown && tapKey !== key)
      || (event.altKey && key !== 'Alt')
      || (event.shiftKey && key !== 'Shift')
      || (event.ctrlKey && key !== 'Control')
      || (event.metaKey && key !== 'Meta')
    ) {
      if (tapKey) resetTaps();
      return;
    }
    if (event.repeat) return;
    if (tapKey !== key) { lastTapAt = -Infinity; tapKey = key as Hotkey; }
    tapDown = true;
    watchRelease();
  }

  function onKeyUp(event: KeyEvent) {
    if (!event.shiftKey || !event.metaKey) disarm();
    if (tapDown && kinds.lasso && event.key === tapKey) {
      tapDown = false;
      const key = tapKey;
      const now = page.now();
      if (now - lastTapAt <= TAP_GAP_MS) {
        resetTaps();
        void loadSettings().then(ok => ok && kinds.lasso && hotkey === key && handOver('arm', now + ARMED_MS));
      } else lastTapAt = now;
    }
    if (!armStops.length && !tapDown) clear(releaseStops);
  }

  function sync() {
    clear(watchStops);
    if (kinds.text && !selection) {
      watchStops.push(...(page.isDocs
        ? [
            on('pointerdown', (event: Point) => void (dragPress = pt(event))),
            on('pointerup', finishDrag),
            on('keyup', () => onSelect()),
          ]
        : [onDoc('selectstart', watchDrag), onDoc('selectionchange', onSelectionChange)]));
    } else clearDrag();
    if (kinds.lasso || captureOn !== false) {
      watchStops.push(on('keydown', onKeyDown));
      if (captureOn !== false) watchStops.push(onDoc('pointerenter', (event: {shiftKey?: boolean; metaKey?: boolean}) => event.shiftKey && event.metaKey && armCapture()));
    } else {
      resetTaps();
      disarm();
    }
  }
  sync();

  const onChanged: StorageListener = (changes, area) => {
    if (area !== 'local') return;
    if (changes[LOGIN_HINT_KEY]?.newValue !== undefined) clear(loginStops);
    if (changes[CAPTURE_KEY]) {
      captureOn = changes[CAPTURE_KEY].newValue !== false;
      if (!captureOn) { clear(heldStops); disarm(); }
      sync();
    }
    const settings = accountId === undefined ? undefined : changes[lassoSettingsKey(accountId)];
    if (settings) { settingsGen++; apply(settings.newValue as LassoSettings | undefined); }
    if (changes[LAST_BINDING_KEY] && accountOf(changes[LAST_BINDING_KEY].newValue) !== accountId) {
      settingsGen++;
      accountId = current = hotkey = settingsRead = undefined;
      kinds = {text: true, lasso: true};
      if (selection) void loadSettings();
      else sync();
    }
  };
  storageChanged.addListener(onChanged);

  return registry.dispose;
}
