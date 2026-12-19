import assert from 'node:assert/strict';
import {test} from 'node:test';
import {enabledKinds} from './taps.ts';
import {CAPTURE_KEY, LOGIN_HINT_KEY, startCore, type Page} from './core.ts';
import {batches, codeOf, cutSentence, ERRORS, sourceLanguage, statusSync} from './translate-plan.ts';
import {createFrameHost, decodeData, encodeData, frameAddress, framePage, HOST_KEY, HOST_PORT, randomId, type FrameMessage} from './frame-host.ts';
import {isTransparentColor} from './since-visit.ts';
import {areaInside, curvePath, describeRegion, handlePosition, isEnclosed, isInside, isLoop, isNewPoint, isWithin, LOOP, placementOf, popupPosition, samplePath, samplePoints, smoothPath, type Point} from './geometry.ts';
import {currentRegistry, type ContentChrome, type ContentListener, type Feature, type StorageListener} from './registry.ts';
import {ARMED_MS, NO_TAPS, tap, TAP_GAP_MS, type TapState} from './taps.ts';
import {LAST_BINDING_KEY} from '../platform/binding.ts';

const settle = async () => {
  for (let turn = 0; turn < 5; turn++) await new Promise(resolve => setImmediate(resolve));
};

// ---- The core (section 2)

function page(options: {isTopFrame?: boolean; isDocs?: boolean; answers?: Record<string, (attempt: number) => unknown>; local?: Record<string, unknown>} = {}) {
  const scope = {};
  const sent: Record<string, unknown>[] = [];
  const storageGets: (string | string[])[] = [];
  const focused: {x: number; y: number}[] = [];
  const listeners = new Map<string, Set<(event: never) => void>>();
  const listenerMeta = new Map<(event: never) => void, {type: string; isPassive: boolean; onDocument: boolean}>();
  const messageListeners = new Set<ContentListener>();
  const storageListeners = new Set<StorageListener>();
  const timers = new Set<{at: number; fire: () => void}>();
  const features: Record<string, {calls: unknown[][]; disposed: boolean}> = {};
  const attempts: Record<string, number> = {};
  const state = {now: 0, isPasswordFocused: false, hasSelection: false};
  let storageFail = false;
  const chrome: ContentChrome = {
    runtime: {
      id: 'ext',
      getURL: path => `chrome-extension://ext/${path}`,
      async sendMessage(message) {
        const {type, feature} = message as {type: string; feature?: string};
        sent.push(message as Record<string, unknown>);
        if (type === 'aux-content:load' && feature) {
          // As the worker does: the feature's file runs in this world and registers itself.
          const record: {calls: unknown[][]; disposed: boolean} = {calls: [], disposed: false};
          features[feature] = record;
          const record_ = (name: string) => (...args: unknown[]) => void record.calls.push([name, ...args]);
          currentRegistry(scope)!.define(feature, (): Feature => ({dispose: () => void (record.disposed = true), show: record_('show'), configure: record_('configure'), look: record_('look'), arm: record_('arm'), message: async (...args: unknown[]) => (record.calls.push(['message', ...args]), {token: 'answered'})}));
          return {ok: true};
        }
        attempts[type] = (attempts[type] ?? 0) + 1;
        return options.answers?.[type]?.(attempts[type]);
      },
      onMessage: {addListener: listener => void messageListeners.add(listener), removeListener: listener => void messageListeners.delete(listener)},
    },
    storage: {
      local: {
        get: async keys => {
          storageGets.push(keys);
          if (storageFail) throw new Error('storage unavailable');
          return Object.fromEntries([keys].flat().filter(key => options.local && key in options.local).map(key => [key, options.local![key]]));
        },
      },
      onChanged: {addListener: listener => void storageListeners.add(listener), removeListener: listener => void storageListeners.delete(listener)},
    },
  };
  const fake: Page = {
    isTopFrame: options.isTopFrame ?? true,
    isDocs: options.isDocs,
    isPasswordField: target => (target === undefined ? state.isPasswordFocused : (target as {type?: string} | null)?.type === 'password'),
    hasSelection: () => state.hasSelection,
    focusAt: (x, y) => void focused.push({x, y}),
    listen(type, listener, listenOptions) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type)!.add(listener);
      listenerMeta.set(listener, {type, isPassive: listenOptions?.isPassive ?? true, onDocument: listenOptions?.onDocument ?? false});
      return () => {
        listeners.get(type)?.delete(listener);
        listenerMeta.delete(listener);
      };
    },
    timer(fire, ms) {
      const entry = {at: state.now + ms, fire};
      timers.add(entry);
      return () => void timers.delete(entry);
    },
    now: () => state.now,
  };
  const start = () => startCore(chrome, fake, scope);
  return {
    chrome, sent, storageGets, features, state, start, focused,
    setStorageFail: (fail: boolean) => void (storageFail = fail),
    pendingTimers: () => timers.size,
    advance(ms: number) {
      state.now += ms;
      for (const entry of [...timers]) {
        if (entry.at <= state.now && timers.delete(entry)) entry.fire();
      }
    },
    listening: () => [...listeners].filter(([, set]) => set.size).map(([type]) => type).sort(),
    nonPassive: () => [...listenerMeta.values()].filter(meta => !meta.isPassive).map(meta => meta.type).sort(),
    documentListeners: () => [...listenerMeta.values()].filter(meta => meta.onDocument).map(meta => meta.type).sort(),
    fire: (type: string, event: object = {}) => [...(listeners.get(type) ?? [])].forEach(listener => listener(event as never)),
    message: (message: object, sender: object = {}) => {
      let reply: unknown;
      for (const listener of messageListeners) listener(message, sender, given => (reply = given));
      return reply;
    },
    dispatch: (message: object, sender: object = {}) => {
      let replied = false;
      let reply: unknown;
      const results: Array<boolean | undefined> = [];
      for (const listener of messageListeners) {
        results.push(listener(message, sender, given => {
          replied = true;
          reply = given;
        }));
      }
      return {results, replied, reply};
    },
    /** As `message`, for a listener that answers later. */
    asked: (message: object, sender: object = {}) => new Promise<unknown>(resolve => messageListeners.forEach(listener => listener(message, sender, resolve))),
    storageChanged: (changes: Record<string, {newValue?: unknown}>) => storageListeners.forEach(listener => listener(changes, 'local')),
    counts: () => ({message: messageListeners.size, storage: storageListeners.size}),
    types: () => sent.map(message => message.type),
  };
}

const CAPTURE_OFF = {[CAPTURE_KEY]: false};
const settingsAnswer = (settings: object) => ({'lasso:get-settings': () => ({ok: true, accountId: 7, settings})});

test('in a sub-frame the script does nothing', async () => {
  const world = page({isTopFrame: false});
  assert.equal(world.start(), undefined);
  await settle();
  assert.deepEqual([world.sent, world.storageGets, world.listening(), world.counts()], [[], [], [], {message: 0, storage: 0}]);
});

test('an ordinary page load sends zero IPCs, zero storage reads, and attaches zero non-passive listeners', async () => {
  const world = page({answers: settingsAnswer({textSelectionEnabled: true, lassoSelectionEnabled: true})});
  world.start();
  await settle();
  assert.deepEqual(world.sent, [], 'no runtime.sendMessage on idle page load');
  assert.deepEqual(world.storageGets, [], 'no storage.local.get on idle page load');
  assert.deepEqual(world.nonPassive(), [], 'no non-passive listeners at idle');
  assert.equal(world.pendingTimers(), 0, 'no timers scheduled at idle');
  assert.deepEqual(world.listening(), ['contextmenu', 'focusin', 'keydown', 'pointerenter', 'selectionchange', 'selectstart']);
  assert.deepEqual(world.documentListeners(), ['pointerenter', 'selectionchange', 'selectstart']);
  // Ordinary typing and clicks do not attach keyup/blur/pointermove or send IPCs.
  world.fire('keydown', {type: 'keydown', key: 'a'});
  world.fire('focusin', {target: {type: 'text'}});
  world.fire('selectionchange');
  await settle();
  assert.deepEqual([world.sent, world.storageGets, world.pendingTimers(), world.listening()], [[], [], 0, ['contextmenu', 'focusin', 'keydown', 'pointerenter', 'selectionchange', 'selectstart']]);
});

test('a new page uses Lasso settings changed by the daemon while Settings was closed', async () => {
  const world = page({answers: settingsAnswer({textSelectionEnabled: true, lassoSelectionEnabled: false}), local: {
    ...CAPTURE_OFF, [LAST_BINDING_KEY]: JSON.stringify({accountId: 7}), 'aux.lasso.v2:7': {textSelectionEnabled: false, lassoSelectionEnabled: false},
  }});
  world.start();
  await settle();
  assert.deepEqual(world.types(), [], 'nothing asked until the person selects text');
  world.state.hasSelection = true;
  world.fire('selectionchange');
  world.advance(80);
  await settle();
  assert.deepEqual(world.types().filter(type => type === 'lasso:get-settings').length, 1);
  assert.ok(world.features.selection, 'fresh daemon settings override stale local cache');
});

test('a sign-in form is reported lazily when a password field is focused (or already focused), and never when already known', async () => {
  const world = page();
  world.start();
  await settle();
  assert.deepEqual([world.types(), world.storageGets], [[], []], 'no storage read or IPC before password focus');
  world.fire('focusin', {target: {type: 'email'}});
  await settle();
  assert.deepEqual([world.types(), world.storageGets], [[], []], 'non-password focus does nothing');
  world.fire('focusin', {target: {type: 'password'}});
  await settle();
  assert.equal(world.types().filter(type => type === 'aux-login-form-seen').length, 1);
  assert.ok(!world.listening().includes('focusin'), 'focusin listener detaches after first password field');

  // Autofocused password field at document_idle is reported immediately without attaching focusin.
  const auto = page();
  auto.state.isPasswordFocused = true;
  auto.start();
  await settle();
  assert.equal(auto.types().filter(type => type === 'aux-login-form-seen').length, 1);
  assert.ok(!auto.listening().includes('focusin'));

  // When already known in storage, focusing a password field never sends the worker message.
  const known = page({local: {[LOGIN_HINT_KEY]: {seenAt: 1}}});
  known.start();
  known.fire('focusin', {target: {type: 'password'}});
  await settle();
  assert.ok(!known.types().includes('aux-login-form-seen'));

  // Another tab setting the login hint key detaches focusin on open tabs.
  const synced = page();
  synced.start();
  assert.ok(synced.listening().includes('focusin'));
  synced.storageChanged({[LOGIN_HINT_KEY]: {newValue: true}});
  assert.ok(!synced.listening().includes('focusin'));
});

test('the zoom feature is loaded by the first zoom message, once', async () => {
  const world = page();
  world.start();
  assert.deepEqual(world.message({type: 'current-zoom-indicator:show', zoomFactor: 1.25}), {ok: true});
  assert.equal(world.message({type: 'something-else'}), undefined);
  world.message({type: 'current-zoom-indicator:show', zoomFactor: 1.5});
  await settle();
  assert.equal(world.types().filter(type => type === 'aux-content:load').length, 1);
  assert.deepEqual(world.features.zoom!.calls, [['show', 1.25], ['show', 1.5]]);
});

test('text selection: keyboard selectionchange settles after 80 ms, mouse drag waits until pointerup with press/release, and Google Docs keeps pointer/key triggers', async () => {
  const world = page({answers: settingsAnswer({textSelectionEnabled: true, lassoSelectionEnabled: false})});
  world.start();
  world.storageChanged({[CAPTURE_KEY]: {newValue: false}});
  await settle();
  assert.deepEqual(world.listening(), ['contextmenu', 'focusin', 'keydown', 'selectionchange', 'selectstart']);
  world.fire('selectionchange');
  await settle();
  assert.equal(world.features.selection, undefined, 'collapsed selectionchange loads nothing and sends no IPC');
  assert.deepEqual(world.types(), []);

  // Keyboard selection settles after 80 ms (and cancels cleanly if collapsed before settling).
  world.state.hasSelection = true;
  world.fire('selectionchange');
  world.advance(50);
  await settle();
  assert.equal(world.features.selection, undefined, 'does not load before the 80 ms settle window');
  world.state.hasSelection = false;
  world.fire('selectionchange');
  world.advance(100);
  await settle();
  assert.equal(world.features.selection, undefined, 'collapsing before settle cancels handover');
  assert.deepEqual(world.types(), []);

  world.state.hasSelection = true;
  world.fire('selectionchange');
  world.advance(80);
  await settle();
  assert.deepEqual(world.features.selection!.calls, [['configure', {textSelectionEnabled: true, lassoSelectionEnabled: false}, 7], ['look', undefined]]);
  assert.deepEqual(world.listening(), ['contextmenu', 'focusin'], 'the feature owns text selection and disabled lasso drops keydown');

  // Mouse drag never loads selection.ts mid-drag (even across a long pause or passing through empty selection)
  // and passes the exact drag press/release points only on pointerup.
  const dragged = page({answers: settingsAnswer({textSelectionEnabled: true, lassoSelectionEnabled: false})});
  dragged.start();
  dragged.storageChanged({[CAPTURE_KEY]: {newValue: false}, [LOGIN_HINT_KEY]: {newValue: true}});
  dragged.fire('selectstart');
  dragged.fire('selectionchange'); // empty selectionchange right after selectstart must not drop drag tracking
  dragged.fire('pointermove', {x: 10, y: 12, buttons: 1});
  dragged.state.hasSelection = true;
  dragged.fire('selectionchange');
  dragged.advance(500);
  await settle();
  assert.equal(dragged.features.selection, undefined, 'never loads mid-drag even after 500 ms');
  assert.deepEqual(dragged.types(), [], 'zero IPCs while mouse button is still held');
  // Dragging back through empty and out again still holds off until pointerup.
  dragged.state.hasSelection = false;
  dragged.fire('selectionchange');
  dragged.state.hasSelection = true;
  dragged.fire('selectionchange');
  dragged.advance(500);
  await settle();
  assert.equal(dragged.features.selection, undefined);
  dragged.fire('pointerup', {x: 90, y: 40});
  await settle();
  assert.deepEqual(dragged.features.selection!.calls, [
    ['configure', {textSelectionEnabled: true, lassoSelectionEnabled: false}, 7],
    ['look', {press: {x: 10, y: 12}, release: {x: 90, y: 40}}],
  ]);
  assert.deepEqual(dragged.listening(), ['contextmenu'], 'temporary drag listeners detach on pointerup');

  // Input/textarea drag (no selectstart on document) cancels settle on first pointermove(buttons:1) and waits for pointerup.
  const fieldDrag = page({answers: settingsAnswer({textSelectionEnabled: true, lassoSelectionEnabled: false})});
  fieldDrag.start();
  fieldDrag.storageChanged({[CAPTURE_KEY]: {newValue: false}, [LOGIN_HINT_KEY]: {newValue: true}});
  fieldDrag.state.hasSelection = true;
  fieldDrag.fire('selectionchange');
  fieldDrag.advance(20);
  fieldDrag.fire('pointermove', {x: 20, y: 25, buttons: 1});
  fieldDrag.advance(500);
  await settle();
  assert.equal(fieldDrag.features.selection, undefined, 'pointermove(buttons:1) cancels settle timer mid-drag');
  fieldDrag.fire('pointercancel');
  assert.deepEqual(fieldDrag.listening(), ['contextmenu', 'keydown', 'selectionchange', 'selectstart'], 'pointercancel cleans up drag listeners');

  // Google Docs draws its own selection without DOM selectionchange events, so it keeps pointer/key triggers.
  const docs = page({isDocs: true, answers: settingsAnswer({textSelectionEnabled: true, lassoSelectionEnabled: false})});
  docs.start();
  docs.storageChanged({[CAPTURE_KEY]: {newValue: false}});
  assert.deepEqual(docs.listening(), ['contextmenu', 'focusin', 'keydown', 'keyup', 'pointerdown', 'pointerup']);
  docs.state.hasSelection = true;
  docs.fire('pointerdown', {x: 10, y: 10});
  docs.fire('pointerup', {x: 90, y: 40});
  await settle();
  assert.deepEqual(docs.features.selection!.calls, [['configure', {textSelectionEnabled: true, lassoSelectionEnabled: false}, 7], ['look', {press: {x: 10, y: 10}, release: {x: 90, y: 40}}]]);
});

test('switching features off in Settings removes listeners in an open tab, and on again restores them', async () => {
  const world = page({answers: settingsAnswer({textSelectionEnabled: true, lassoSelectionEnabled: true})});
  world.start();
  world.storageChanged({[CAPTURE_KEY]: {newValue: false}, [LOGIN_HINT_KEY]: {newValue: true}});
  // Trigger lazy settings fetch via a selection with textSelectionEnabled: true.
  world.state.hasSelection = true;
  world.fire('selectionchange');
  world.advance(80);
  await settle();
  assert.deepEqual(world.listening(), ['contextmenu', 'keydown'], 'selection owns text; keydown stays for lasso');
  world.storageChanged({'aux.lasso.v2:7': {newValue: {textSelectionEnabled: false, lassoSelectionEnabled: false}}});
  assert.deepEqual(world.listening(), ['contextmenu']);
  world.storageChanged({'aux.lasso.v2:8': {newValue: {textSelectionEnabled: true, lassoSelectionEnabled: true}}});
  assert.deepEqual(world.listening(), ['contextmenu'], "another account's settings are not this page's");
  world.storageChanged({'aux.lasso.v2:7': {newValue: {enabled: false, textSelectionEnabled: true, lassoSelectionEnabled: true}}});
  assert.deepEqual(world.listening(), ['contextmenu'], 'the older single switch turns both off');
  world.storageChanged({'aux.lasso.v2:7': {newValue: {lassoSelectionEnabled: true, textSelectionEnabled: false}}});
  assert.deepEqual(world.listening(), ['contextmenu', 'keydown']);
});

test('when text selection is turned off in Settings, selecting text does not load the feature and removes selectionchange', async () => {
  const world = page({answers: settingsAnswer({textSelectionEnabled: false, lassoSelectionEnabled: false})});
  world.start();
  world.storageChanged({[CAPTURE_KEY]: {newValue: false}, [LOGIN_HINT_KEY]: {newValue: true}});
  world.state.hasSelection = true;
  world.fire('selectionchange');
  world.advance(80);
  await settle();
  assert.equal(world.features.selection, undefined);
  assert.deepEqual(world.listening(), ['contextmenu']);
});

test('a page the worker could not answer retries on later interaction once the profile resolves, and follows account changes', async () => {
  let account: number | undefined;
  const world = page({answers: {'lasso:get-settings': () => (account === undefined ? {ok: false} : {ok: true, accountId: account, settings: {textSelectionEnabled: true, lassoSelectionEnabled: true}})}});
  world.start();
  world.storageChanged({[CAPTURE_KEY]: {newValue: false}, [LOGIN_HINT_KEY]: {newValue: true}});
  world.state.hasSelection = true;
  world.fire('selectionchange');
  world.advance(80);
  await settle();
  assert.equal(world.features.selection, undefined, 'unanswered settings ask loads nothing');

  account = 7;
  world.storageChanged({lastResolvedProfileAccount: {newValue: JSON.stringify({accountId: 7})}});
  world.fire('selectionchange');
  world.advance(80);
  await settle();
  assert.ok(world.features.selection, 'once resolved, interaction loads selection');
  assert.deepEqual(world.listening(), ['contextmenu', 'keydown']);

  // Signed in elsewhere: active selection refreshes immediately and follows account 8 from then on.
  account = 8;
  world.storageChanged({lastResolvedProfileAccount: {newValue: JSON.stringify({accountId: 8})}});
  await settle();
  const off = {textSelectionEnabled: false, lassoSelectionEnabled: false};
  world.storageChanged({'aux.lasso.v2:7': {newValue: off}});
  assert.deepEqual(world.listening(), ['contextmenu', 'keydown'], "the old account's settings are no longer this page's");
  world.storageChanged({'aux.lasso.v2:8': {newValue: off}});
  assert.deepEqual(world.listening(), ['contextmenu']);
});

test('a double tap of the hotkey alone arms Lasso for 10 s; wrong modifier fetches settings once and chords never count as taps', async () => {
  const world = page({answers: settingsAnswer({lassoSelectionEnabled: true, hotkey: 'Shift'})});
  world.start();
  await settle();
  const press = (key: string) => (world.fire('keydown', {type: 'keydown', key}), world.fire('keyup', {type: 'keyup', key}));
  press('Alt');
  assert.deepEqual(world.types(), [], 'a single tap sends no IPC');
  press('Alt');
  await settle();
  assert.equal(world.features.selection, undefined, 'not the configured key');
  assert.equal(world.types().filter(type => type === 'lasso:get-settings').length, 1);

  press('Shift');
  world.state.now += 100;
  press('Shift');
  await settle();
  assert.deepEqual(world.features.selection!.calls.at(-1), ['arm', 100 + ARMED_MS]);
  assert.ok(!world.listening().includes('keyup'), 'keyup detaches once modifier is released');

  press('Shift');
  press('Shift');
  await settle();
  assert.equal(world.features.selection!.calls.filter(([method]) => method === 'arm').length, 2);

  // Two-modifier chords (e.g. Alt+Shift) before settings load never record a lone tap on either modifier.
  for (const withModFlags of [true, false]) {
    const twoMod = page({answers: settingsAnswer({lassoSelectionEnabled: true, hotkey: 'Shift'})});
    twoMod.start();
    twoMod.fire('keydown', {type: 'keydown', key: 'Alt', ...(withModFlags ? {altKey: true} : {})});
    twoMod.fire('keydown', {type: 'keydown', key: 'Shift', ...(withModFlags ? {altKey: true, shiftKey: true} : {})});
    twoMod.fire('keyup', {type: 'keyup', key: 'Shift', ...(withModFlags ? {altKey: true} : {})});
    twoMod.fire('keyup', {type: 'keyup', key: 'Alt'});
    twoMod.state.now += 100;
    twoMod.fire('keydown', {type: 'keydown', key: 'Shift', ...(withModFlags ? {shiftKey: true} : {})});
    twoMod.fire('keyup', {type: 'keyup', key: 'Shift'});
    await settle();
    assert.equal(twoMod.features.selection, undefined, `Alt+Shift chord + single Shift must not arm (flags=${withModFlags})`);
    assert.deepEqual(twoMod.types(), [], `no settings IPC from Alt+Shift chord + single Shift (flags=${withModFlags})`);
  }

  // Pressing a ⇧⌘ chord never triggers a Lasso double-tap on Meta or Shift.
  const chord = page({answers: settingsAnswer({lassoSelectionEnabled: true, hotkey: 'Meta'})});
  chord.start();
  for (let i = 0; i < 2; i++) {
    chord.fire('keydown', {type: 'keydown', key: 'Shift', shiftKey: true, metaKey: false});
    chord.fire('keydown', {type: 'keydown', key: 'Meta', shiftKey: true, metaKey: true});
    chord.fire('keyup', {type: 'keyup', key: 'Meta', shiftKey: true, metaKey: false});
    chord.fire('keyup', {type: 'keyup', key: 'Shift', shiftKey: false, metaKey: false});
  }
  await settle();
  assert.equal(chord.features.selection, undefined, '⇧⌘ chord is not a lone hotkey double-tap');
  assert.deepEqual(chord.nonPassive(), [], 'capture disarms after ⇧⌘ release');
});

test('a second injection disposes the first: its listeners and features', async () => {
  const world = page({answers: settingsAnswer({textSelectionEnabled: true, lassoSelectionEnabled: false})});
  world.start();
  world.message({type: 'current-zoom-indicator:show', zoomFactor: 2});
  await settle();
  assert.deepEqual(world.counts().message, 1);
  world.start();
  await settle();
  assert.equal(world.features.zoom!.disposed, true);
  assert.deepEqual([world.counts().message, world.counts().storage], [1, 1], 'only the new instance listens');
  assert.deepEqual(world.listening(), ['contextmenu', 'focusin', 'keydown', 'pointerenter', 'selectionchange', 'selectstart']);
});

test("capture: non-passive mousedown arms only after capture is confirmed on while ⇧⌘ is held, disarms on release, and capture-off never calls preventDefault or focusAt", async () => {
  const world = page({answers: settingsAnswer({enabled: false})});
  world.start();
  world.storageChanged({[LOGIN_HINT_KEY]: {newValue: true}});
  await settle();
  assert.deepEqual(world.nonPassive(), [], 'no non-passive mousedown while ⇧⌘ is not held');
  assert.ok(!world.listening().includes('mousedown'));

  // Pressing Shift pre-warms the capture preference so subsequent ⇧⌘ arms immediately.
  world.fire('keydown', {type: 'keydown', key: 'Shift', shiftKey: true, metaKey: false});
  await settle();
  assert.deepEqual(world.storageGets, [CAPTURE_KEY], 'first Shift/Meta pre-warms capture preference');
  world.fire('keydown', {type: 'keydown', key: 'Meta', shiftKey: true, metaKey: true});
  assert.deepEqual(world.nonPassive(), ['mousedown']);
  assert.ok(world.listening().includes('keyup'));

  let held = 0;
  const press = (keys: object) => world.fire('mousedown', {isTrusted: true, button: 0, shiftKey: true, metaKey: true, x: 5, y: 6, preventDefault: () => void held++, ...keys});
  press({isTrusted: false});
  press({shiftKey: false});
  press({metaKey: false});
  press({button: 2});
  press({});
  await settle();
  assert.deepEqual([world.sent.filter(message => message.type === 'capture:press'), held], [[{type: 'capture:press'}], 1], "only the person's primary ⇧⌘ press");
  assert.deepEqual(Object.keys(world.features), [], 'and no feature loads for it');

  // A ⇧⌘-click the page gets the mouseup of is given the focus the held press would have; one the browser took over, not.
  world.fire('mouseup', {button: 0});
  assert.ok(!world.listening().includes('mouseup'), 'mouseup detaches immediately after completing');
  press({});
  world.fire('pointercancel');
  world.fire('mouseup', {button: 0});
  assert.deepEqual(world.focused, [{x: 5, y: 6}]);

  // Releasing ⇧⌘ immediately disarms mousedown, pointerleave, keyup, and blur.
  world.fire('keyup', {type: 'keyup', key: 'Meta', shiftKey: true, metaKey: false});
  assert.deepEqual(world.nonPassive(), []);
  assert.ok(!world.listening().includes('mousedown'));

  // Entering the viewport while already holding ⇧⌘ also arms capture and disarms on pointerleave or blur.
  world.fire('pointerenter', {shiftKey: true, metaKey: true});
  assert.deepEqual(world.nonPassive(), ['mousedown']);
  world.fire('pointerleave');
  assert.deepEqual(world.nonPassive(), []);
  world.fire('keydown', {type: 'keydown', key: 'Meta', shiftKey: true, metaKey: true});
  assert.deepEqual(world.nonPassive(), ['mousedown']);
  world.fire('blur');
  assert.deepEqual(world.nonPassive(), []);
  assert.ok(!world.listening().includes('keyup'));

  // Releasing pointer before async capture preference resolves never leaks a mousedown listener.
  const raced = page();
  raced.start();
  raced.fire('pointerenter', {shiftKey: true, metaKey: true});
  raced.fire('pointerleave');
  await settle();
  assert.deepEqual(raced.nonPassive(), []);

  // Storage read failure fails closed without looping and retries on the next chord.
  const flaky = page();
  flaky.setStorageFail(true);
  flaky.start();
  flaky.fire('keydown', {type: 'keydown', key: 'Meta', shiftKey: true, metaKey: true});
  await settle();
  assert.equal(flaky.storageGets.length, 1, 'no retry loop on storage error');
  assert.deepEqual(flaky.nonPassive(), []);
  flaky.fire('keyup', {type: 'keyup', key: 'Meta', shiftKey: false, metaKey: false});
  flaky.setStorageFail(false);
  flaky.fire('keydown', {type: 'keydown', key: 'Meta', shiftKey: true, metaKey: true});
  await settle();
  assert.deepEqual(flaky.nonPassive(), ['mousedown'], 'recovers cleanly once storage succeeds');

  // Switching capture off removes pointerenter and refuses to arm.
  world.storageChanged({[CAPTURE_KEY]: {newValue: false}});
  await settle();
  world.fire('keydown', {type: 'keydown', key: 'Meta', shiftKey: true, metaKey: true});
  assert.deepEqual(world.nonPassive(), []);
  assert.ok(!world.listening().includes('pointerenter'));

  // Fresh page with CAPTURE_KEY already false in storage NEVER calls preventDefault, NEVER calls focusAt,
  // and NEVER sends capture:press — even on an immediate ⇧⌘+mousedown before storage resolves.
  const disabled = page({local: CAPTURE_OFF});
  disabled.start();
  let disabledPrevented = 0;
  disabled.fire('keydown', {type: 'keydown', key: 'Meta', shiftKey: true, metaKey: true});
  disabled.fire('mousedown', {isTrusted: true, button: 0, shiftKey: true, metaKey: true, x: 2, y: 3, preventDefault: () => void disabledPrevented++});
  disabled.fire('mouseup', {button: 0});
  await settle();
  assert.equal(disabledPrevented, 0, 'capture-off must never call preventDefault()');
  assert.deepEqual(disabled.focused, [], 'capture-off must never call focusAt()');
  assert.deepEqual(disabled.sent.filter(message => message.type === 'capture:press'), []);
  assert.deepEqual(disabled.nonPassive(), []);
  // Still inert on subsequent ⇧⌘ presses after storage settled.
  disabled.fire('keydown', {type: 'keydown', key: 'Meta', shiftKey: true, metaKey: true});
  disabled.fire('mousedown', {isTrusted: true, button: 0, shiftKey: true, metaKey: true, x: 2, y: 3, preventDefault: () => void disabledPrevented++});
  assert.equal(disabledPrevented, 0);
  assert.deepEqual(disabled.nonPassive(), []);
});

test("translation messages load the feature and are answered with its reply, with where the menu was opened", async () => {
  const world = page({local: CAPTURE_OFF});
  world.start();
  world.fire('contextmenu', {x: 40, y: 50});
  assert.deepEqual(await world.asked({type: 'translate:page-start', token: 't1', targetLanguage: 'fr'}), {token: 'answered'});
  assert.deepEqual(world.features.translate!.calls, [['message', {type: 'translate:page-start', token: 't1', targetLanguage: 'fr'}, {x: 40, y: 50}]]);
});

test('"since last visit" loads only when a page is tracked; other messages to an untracked page answer no', async () => {
  const world = page({local: CAPTURE_OFF});
  world.start();
  assert.deepEqual(world.message({type: 'since-visit:command', command: 'toggle'}), {ok: false});
  assert.deepEqual(world.message({type: 'since-visit:untrack'}), {ok: false});
  assert.equal(world.features['since-visit'], undefined);
  await world.asked({type: 'since-visit:track'});
  assert.deepEqual(await world.asked({type: 'since-visit:command', command: 'next'}), {token: 'answered'});
  assert.deepEqual(await world.asked({type: 'since-visit:untrack'}), {token: 'answered'});
  assert.deepEqual(world.features['since-visit']!.calls, [
    ['message', {type: 'since-visit:track'}],
    ['message', {type: 'since-visit:command', command: 'next'}],
    ['message', {type: 'since-visit:untrack'}],
  ]);
});

test('core ignores page-to-worker messages, unknown prefixes, and any message sent from a tab', async () => {
  const world = page({local: CAPTURE_OFF});
  world.start();

  // Page→worker and unknown prefixed messages must return false without responding or loading features.
  for (const type of [
    'since-visit:visit',
    'since-visit:seen',
    'since-visit:state',
    'since-visit:bogus-probe',
    'translate:toast-change-languages',
    'translate:toast-close',
    'translate:bogus-probe',
  ]) {
    assert.deepEqual(world.dispatch({type}), {results: [false], replied: false, reply: undefined}, `${type} without tab sender`);
    assert.deepEqual(world.dispatch({type}, {tab: {id: 1}}), {results: [false], replied: false, reply: undefined}, `${type} with tab sender`);
  }

  // Even legitimate worker→page commands must be ignored when sender.tab is present.
  for (const message of [
    {type: 'current-zoom-indicator:show', zoomFactor: 1.25},
    {type: 'translate:page-start', token: 't1', targetLanguage: 'fr'},
    {type: 'translate:page-cancel', token: 't1'},
    {type: 'translate:page-dismiss'},
    {type: 'translate:page-status', targetLanguage: 'fr', status: 'translating'},
    {type: 'translate:selection', targetLanguage: 'fr', selectionText: 'hi'},
    {type: 'since-visit:track'},
    {type: 'since-visit:untrack'},
    {type: 'since-visit:command', command: 'toggle'},
  ]) {
    assert.deepEqual(world.dispatch(message, {tab: {id: 2}}), {results: [false], replied: false, reply: undefined}, `${message.type} from a tab`);
  }
  await settle();
  assert.deepEqual(world.features, {}, 'ignored messages never load any feature');

  // Every allowlisted worker→page translate message routes cleanly when sender has no tab.
  const translateMessages = [
    {type: 'translate:page-start', token: 't1', targetLanguage: 'fr'},
    {type: 'translate:page-cancel', token: 't1'},
    {type: 'translate:page-dismiss'},
    {type: 'translate:page-status', targetLanguage: 'fr', status: 'translating'},
    {type: 'translate:selection', targetLanguage: 'fr', selectionText: 'hi'},
  ];
  for (const message of translateMessages) {
    assert.deepEqual(await world.asked(message), {token: 'answered'}, `${message.type} from worker`);
  }
  assert.equal(world.features.translate!.calls.length, translateMessages.length);

  // Even after since-visit is loaded, page→worker messages are still ignored without responding.
  await world.asked({type: 'since-visit:track'});
  for (const type of ['since-visit:visit', 'since-visit:seen', 'since-visit:state']) {
    assert.deepEqual(world.dispatch({type}), {results: [false], replied: false, reply: undefined}, `${type} after track`);
  }
  assert.deepEqual(world.features['since-visit']!.calls, [['message', {type: 'since-visit:track'}]]);
});

// ---- Translation's arithmetic (section 6)

test('the source language is the one given, else detected, else the document\'s, and must be one of the 39', () => {
  assert.equal(sourceLanguage('zh-TW', 'en', 'fr'), 'zh-Hant');
  assert.equal(sourceLanguage(undefined, 'nb', 'fr'), 'no');
  assert.equal(sourceLanguage(undefined, 'xx', 'pt-BR'), 'pt');
  assert.throws(() => sourceLanguage(undefined, 'xx', undefined), {message: ERRORS.undetected});
  assert.throws(() => sourceLanguage('xx', 'en', 'en'), {message: ERRORS.undetected}, 'a named language outside the list is not replaced by a guess');
  assert.equal(ERRORS.unsupported('en', 'kn'), 'Chrome Translator does not support en to kn.');
});

test('batches hold at most 20 units and about 1,000 characters, closing before the unit that would pass either', () => {
  const unit = (length: number) => ({text: 'x'.repeat(length)});
  assert.deepEqual(batches(Array.from({length: 45}, () => unit(5))).map(batch => batch.length), [20, 20, 5]);
  assert.deepEqual(batches([unit(600), unit(300), unit(200), unit(50)]).map(batch => batch.map(entry => entry.text.length)), [[600, 300], [200, 50]]);
  assert.deepEqual(batches([unit(3000), unit(10)]).map(batch => batch.length), [1, 1], 'a unit longer than the limit is a batch of its own');
  assert.deepEqual(batches([]), []);
});

test("a sentence's translation is cut around its parts: longest first, ignoring case, nearest their old place, never overlapping; a part not found is missing", () => {
  // "Read the <a>red book</a> <b>today</b>" → German puts "heute" first.
  assert.deepEqual(cutSentence('Lies heute das rote Buch', [{text: 'rote Buch', position: 0.3}, {text: 'heute', position: 0.8}]), {pieces: [{text: 'Lies '}, {text: 'heute', part: 1}, {text: ' das '}, {text: 'rote Buch', part: 0}], missing: []});
  assert.deepEqual(cutSentence('a b a', [{text: 'a', position: 0}, {text: 'a', position: 1}]).pieces, [{text: 'a', part: 0}, {text: ' b '}, {text: 'a', part: 1}], 'the same words twice: each at the place nearest its own');
  assert.deepEqual(cutSentence('Lies das ROTE Buch', [{text: 'rote buch', position: 0.5}]).pieces, [{text: 'Lies das '}, {text: 'ROTE Buch', part: 0}], 'case is ignored, and the translation keeps its own');
  assert.deepEqual(cutSentence('Click "Save now" to keep it', [{text: 'Save, now', position: 0.2}]).pieces[1], {text: 'Save now', part: 0}, 'a looser match lets punctuation differ between the words');
  assert.deepEqual(cutSentence('Lies das rote Buch', [{text: 'roten Buches', position: 0.5}]), {pieces: [{text: 'Lies das rote Buch'}], missing: [0]});
  assert.deepEqual(cutSentence('book book', [{text: 'book', position: 0}, {text: 'book book', position: 0}]).pieces, [{text: 'book book', part: 1}], 'the longer part goes first and takes the words');
});

// ---- Taps (5b)

test('a tap is a press and release of the hotkey with no other key; two within 700 ms are a double tap', () => {
  const run = (events: [type: string, key: string, at: number][]) => {
    let state: TapState = NO_TAPS;
    return events.map(([type, key, at]) => {
      const next = tap(state, 'Alt', {type, key}, at);
      state = next.state;
      return next.isDouble;
    });
  };
  assert.deepEqual(run([['keydown', 'Alt', 0], ['keyup', 'Alt', 50], ['keydown', 'Alt', 300], ['keyup', 'Alt', 350]]), [false, false, false, true]);
  assert.deepEqual(run([['keydown', 'Alt', 0], ['keyup', 'Alt', 50], ['keydown', 'Alt', 800], ['keyup', 'Alt', 50 + TAP_GAP_MS + 1]]).at(-1), false, 'too slow');
  assert.deepEqual(run([['keydown', 'Alt', 0], ['keydown', 'Tab', 10], ['keyup', 'Tab', 20], ['keyup', 'Alt', 50], ['keydown', 'Alt', 100], ['keyup', 'Alt', 150]]).at(-1), false, 'Alt+Tab is not a tap');
  assert.deepEqual(run([['keydown', 'Alt', 0], ['keyup', 'Alt', 50], ['keydown', 'a', 60], ['keyup', 'a', 70], ['keydown', 'Alt', 100], ['keyup', 'Alt', 150]]).at(-1), false, 'another key between the taps');
  assert.deepEqual(run([['keydown', 'Alt', 0], ['keyup', 'Alt', 1], ['keydown', 'Alt', 2], ['keyup', 'Alt', 3], ['keydown', 'Alt', 4], ['keyup', 'Alt', 5]]), [false, false, false, true, false, false], 'a third tap starts over');
});

// ---- Placement and loops (5a, 5b)

test('placement follows the drag, else the direction of the selection', () => {
  const at = (x: number, y: number) => ({x, y});
  assert.equal(placementOf({press: at(100, 100), release: at(50, 40)}, false), 'top-left');
  assert.equal(placementOf({press: at(100, 100), release: at(40, 100)}, false), 'top-left');
  assert.equal(placementOf({press: at(100, 100), release: at(140, 100)}, true), 'bottom-right');
  assert.equal(placementOf({press: at(100, 100), release: at(100, 100)}, true), 'top-left', 'a click gives no hint');
  assert.equal(placementOf(undefined, false), 'bottom-right');
});

test('the handle sits at the chosen end, and it and the popup stay 16 from the viewport edges', () => {
  const anchor = {left: 200, top: 300, right: 420, bottom: 320};
  const viewport = {width: 1000, height: 700};
  assert.deepEqual(handlePosition(anchor, 'top-left', 32, viewport), {x: 176, y: 276});
  assert.deepEqual(handlePosition(anchor, 'bottom-right', 32, viewport), {x: 412, y: 312});
  assert.deepEqual(handlePosition({left: 0, top: 0, right: 10, bottom: 10}, 'top-left', 32, viewport), {x: 16, y: 16});
  assert.deepEqual(handlePosition({left: 990, top: 690, right: 1000, bottom: 700}, 'bottom-right', 32, viewport), {x: 968, y: 668});
  assert.deepEqual(popupPosition(anchor, {width: 336, height: 300}, viewport), {x: 180, y: 334});
  assert.deepEqual(popupPosition({left: 900, top: 600, right: 950, bottom: 650}, {width: 336, height: 300}, viewport), {x: 648, y: 384});
});

test('a loop needs four points, 16 by 16 and some area; its samples are the path and a grid inside it', () => {
  const square: Point[] = [{x: 0, y: 0}, {x: 100, y: 0}, {x: 100, y: 100}, {x: 0, y: 100}];
  assert.equal(isLoop(square), true);
  assert.equal(isLoop(square.slice(0, 3)), false);
  assert.equal(isLoop([{x: 0, y: 0}, {x: 10, y: 0}, {x: 10, y: 10}, {x: 0, y: 10}]), false);
  assert.equal(areaInside([...square].reverse()), 10_000, 'either way round');
  assert.equal(isLoop([{x: 0, y: 0}, {x: 50, y: 51}, {x: 100, y: 100}, {x: 51, y: 50}]), false, 'a straight swipe encloses nothing');
  assert.equal(isNewPoint({x: 0, y: 0}, {x: 1, y: 1}), false);
  assert.equal(isNewPoint({x: 0, y: 0}, {x: 2, y: 0}), true);
  assert.equal(samplePath([{x: 0.2, y: 0}, {x: 0.4, y: 0.1}, {x: 50, y: 50}]), undefined, 'two distinct pixels');
  assert.deepEqual(samplePath([...square, {x: 0.3, y: 99.8}])?.length, 4, 'points on the same pixel are one');
  const samples = samplePoints(square);
  assert.deepEqual(samples.slice(0, 2), [{x: 0, y: 0}, {x: 0, y: 100}], 'every third point of the path, and its last');
  const grid = samples.slice(2);
  assert.equal(grid.length, 16, 'spacing max(24, sqrt(area / 64)) = 24 over 100 px');
  assert.ok(grid.every(point => isInside(point, square)));
});

test('the stroke is resampled every 4 px and softened: an open one ends at the pointer, a closed one runs back to its start', () => {
  const stairs: Point[] = Array.from({length: 41}, (_, index) => ({x: index, y: Math.floor(index / 2)}));
  const open = smoothPath(stairs, false);
  assert.deepEqual([open[0], open.at(-1)], [{x: 0, y: 0}, {x: 40, y: 20}], 'the ends stay where the pointer was');
  const gaps = open.slice(1).map((point, index) => Math.hypot(point.x - open[index]!.x, point.y - open[index]!.y));
  assert.ok(gaps.every(gap => gap < LOOP.smoothGap + 0.5), 'no long straight chords');
  const turns = open.slice(2).map((point, index) => Math.abs(Math.atan2(point.y - open[index + 1]!.y, point.x - open[index + 1]!.x) - Math.atan2(open[index + 1]!.y - open[index]!.y, open[index + 1]!.x - open[index]!.x)));
  assert.ok(Math.max(...turns) < 0.2, 'whole-pixel steps become an even line');
  const sparse: Point[] = [{x: 0, y: 0}, {x: 100, y: 0}, {x: 100, y: 100}, {x: 0, y: 100}];
  const closed = smoothPath(sparse, true);
  assert.equal(closed.length, 100, 'four 100 px sides, a point every 4 px, the closing side included');
  assert.ok(closed.every(point => point.x >= 0 && point.x <= 100 && point.y >= 0 && point.y <= 100));
  assert.ok(isInside({x: 50, y: 50}, closed) && !isInside({x: 0.5, y: 0.5}, closed), 'its corners are rounded off, as drawn');
  assert.deepEqual(smoothPath([{x: 3, y: 4}], false), [{x: 3, y: 4}]);
});

test('the drawn line is a Catmull-Rom curve through the points, closed with Z when the loop is', () => {
  assert.equal(curvePath([], false), '');
  assert.equal(curvePath([{x: 0, y: 0}, {x: 10.004, y: 5}], false), 'M0 0L10 5');
  assert.equal(curvePath([{x: 0, y: 0}, {x: 6, y: 0}, {x: 12, y: 6}], false), 'M0 0C1 0 4 -1 6 0C8 1 11 5 12 6');
  const square: Point[] = [{x: 0, y: 0}, {x: 60, y: 0}, {x: 60, y: 60}, {x: 0, y: 60}];
  const closed = curvePath(square, true);
  assert.equal(closed.match(/C/g)?.length, 4, 'one curve per side, the closing side too');
  assert.ok(closed.startsWith('M0 0C10 -10 ') && closed.endsWith(' 0 0Z'));
});

test('a point is inside where the loop winds round it, so a stroke that overlaps itself still holds the overlap', () => {
  const twice: Point[] = [{x: 0, y: 0}, {x: 100, y: 0}, {x: 100, y: 100}, {x: 0, y: 100}, {x: 0, y: 10}, {x: 90, y: 10}, {x: 90, y: 90}, {x: 10, y: 90}, {x: 10, y: 0}];
  assert.equal(isInside({x: 50, y: 50}, twice), true, 'gone round twice');
  assert.equal(isInside({x: 5, y: 50}, twice), true);
  assert.equal(isInside({x: 150, y: 50}, twice), false);
});

test('what was circled: an element at least half inside the loop\'s box', () => {
  const loop = {left: 100, top: 100, right: 400, bottom: 300};
  assert.equal(isWithin({left: 110, top: 110, right: 390, bottom: 290}, loop), true, 'a card');
  assert.equal(isWithin({left: 90, top: 120, right: 410, bottom: 310}, loop), true, 'a card the loop cut a little');
  assert.equal(isWithin({left: 0, top: 90, right: 1000, bottom: 320}, loop), false, 'the row the card sits in');
  assert.equal(isWithin({left: 0, top: 0, right: 0, bottom: 0}, loop), false);
});

test('an element counts when it overlaps the loop by 8% of itself and a corner, its centre or the path is inside', () => {
  const loop: Point[] = [{x: 100, y: 100}, {x: 300, y: 100}, {x: 300, y: 300}, {x: 100, y: 300}];
  assert.equal(isEnclosed({left: 150, top: 150, right: 250, bottom: 250}, loop), true);
  assert.equal(isEnclosed({left: 250, top: 250, right: 400, bottom: 400}, loop), true, 'a corner inside, 11% overlap');
  assert.equal(isEnclosed({left: 290, top: 290, right: 1000, bottom: 1000}, loop), false, 'under 8% of its own area');
  assert.equal(isEnclosed({left: 0, top: 0, right: 1000, bottom: 1000}, loop), false, 'a page-wide container holds the loop but only 4% of it is under it');
  assert.equal(isEnclosed({left: 400, top: 400, right: 500, bottom: 500}, loop), false);
});

test('a region is summarized by its largest image, else by counts; no text at all is no selection', () => {
  const picture = {selector: 'img:nth-of-type(1)', tagName: 'img', alt: 'A red bicycle', src: 'https://x.example/bike.jpg', area: 9000};
  const thumb = {selector: 'img:nth-of-type(2)', tagName: 'img', src: 'https://x.example/t.jpg', area: 100};
  const caption = {selector: 'p:nth-of-type(1)', tagName: 'p', text: 'Ridden once'};
  assert.deepEqual(describeRegion([thumb, picture, caption, caption]), {
    elements: [{selector: thumb.selector, tagName: 'img', src: thumb.src}, {selector: picture.selector, tagName: 'img', alt: picture.alt, src: picture.src}, caption],
    elementSummary: 'A red bicycle and 1 more visual elements',
    text: 'A red bicycle and 1 more visual elements\nImage alt: A red bicycle\nElement text: Ridden once',
    previewImage: picture.src,
  });
  assert.equal(describeRegion([thumb, caption])!.elementSummary, '1 visual element with surrounding text');
  assert.equal(describeRegion([caption, {...caption, selector: 'p:nth-of-type(2)', text: 'Other'}])!.elementSummary, '2 elements');
  assert.deepEqual(describeRegion([thumb]), {
    elements: [{selector: thumb.selector, tagName: 'img', src: thumb.src}],
    elementSummary: '1 visual element', text: '1 visual element', previewImage: thumb.src,
  });
  assert.equal(describeRegion([{selector: 'img', tagName: 'img'}]), undefined);
  assert.equal(describeRegion([{...caption, text: 'x'.repeat(8000)}, {...caption, selector: 'b', text: 'y'.repeat(8000)}, {...caption, selector: 'c', text: 'z'.repeat(8000)}, {...caption, selector: 'd', text: 'w'.repeat(8000)}])!.text.length, 24_000);
});

// ---- Frames (section 9)

test("a frame's parameters round-trip through its address, in the URL-safe form", () => {
  const parameters = {frameId: 'a-b', handlePlacement: 'top-left', note: 'ünï → code?'};
  const data = encodeData(parameters);
  assert.doesNotMatch(data, /[+/=]/);
  assert.deepEqual(decodeData(data), parameters);
  assert.equal(frameAddress('chrome-extension://ext/iframe.html', 'selection-handle', {frameId: 'x'}), `chrome-extension://ext/iframe.html#/selection-handle/?data=${encodeData({frameId: 'x'})}`);
});

test('frames load by the dynamic address but speak from the extension origin', () => {
  // use_dynamic_url: getURL answers chrome-extension://<a session GUID>/…, while the frame's own origin (what its
  // messages carry, and what a message to it must name) is chrome-extension://<the extension id>.
  const onMessage = {addListener() {}, removeListener() {}};
  const page = framePage({id: 'abcdefghijklmnop', getURL: path => `chrome-extension://5d430c6a-7f11-44e8-b68f-3f53d24b006e/${path}`, onMessage});
  assert.deepEqual(page, {address: 'chrome-extension://5d430c6a-7f11-44e8-b68f-3f53d24b006e/iframe.html', origin: 'chrome-extension://abcdefghijklmnop', id: 'abcdefghijklmnop', onMessage});
});

test('a frame id is a v4 UUID made without crypto.randomUUID, which an http page lacks', () => {
  const ids = Array.from({length: 50}, randomId);
  for (const id of ids) assert.match(id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.equal(new Set(ids).size, ids.length);
});

test('a host hands its frame a private port, keeps its shadow root closed, and listens to nothing the page can post', async () => {
  // The page as the host uses it: elements that record what is done to them, and a window whose listeners are counted.
  const made: Record<string, {style: {cssText: string}; shadow?: string; src?: string; load?: () => void; posted: unknown[][]; isRemoved?: boolean}> = {};
  const windowListeners: string[] = [];
  const element = (tag: string) => {
    const record: (typeof made)[string] = {style: {cssText: ''}, posted: []};
    made[tag] = record;
    return Object.assign(record, {
      setAttribute() {},
      attachShadow: ({mode}: {mode: string}) => ((record.shadow = mode), {append() {}}),
      addEventListener: (type: string, listener: () => void) => void (type === 'load' && (record.load = listener)),
      contentWindow: {postMessage: (...given: unknown[]) => void record.posted.push(given)},
      remove: () => void (record.isRemoved = true),
    });
  };
  const before = {document: Object.getOwnPropertyDescriptor(globalThis, 'document'), addEventListener: Object.getOwnPropertyDescriptor(globalThis, 'addEventListener')};
  Object.defineProperty(globalThis, 'document', {configurable: true, value: {createElement: element, documentElement: {append() {}}}});
  Object.defineProperty(globalThis, 'addEventListener', {configurable: true, value: (type: string) => void windowListeners.push(type)});
  const asked = new Set<ContentListener>();
  const got: FrameMessage[] = [];
  try {
    const page = framePage({id: 'ext', getURL: path => `chrome-extension://dynamic/${path}`, onMessage: {addListener: listener => void asked.add(listener), removeListener: listener => void asked.delete(listener)}});
    const host = createFrameHost({tag: 'aux-selection-handle', page, route: 'selection-handle', size: {width: 40, height: 40}, onMessage: message => void got.push(message)});
    const frame = made.iframe!;
    assert.equal(made['aux-selection-handle']!.shadow, 'closed');
    assert.deepEqual(windowListeners, [], 'no window message is heard, so nothing a page posts is acted on');
    // The port goes once, to the extension's origin only, when the frame page has loaded.
    assert.deepEqual(frame.posted, []);
    frame.load!();
    const [[announcement, target, transfer]] = frame.posted as unknown as [[unknown, string, MessagePort[]]];
    assert.deepEqual([announcement, target, transfer.length], [{type: HOST_PORT}, 'chrome-extension://ext', 1]);
    const port = transfer[0]!;
    const heard: unknown[] = [];
    const next = () => new Promise<void>(resolve => (port.onmessage = event => (heard.push(event.data), resolve())));
    // Its first word is the key, with the address the host made; the same key answers the frame's question, and no one else's.
    let said = next();
    await said;
    const [answer] = [...asked];
    const ask = (message: unknown, sender: unknown) => {
      let reply: unknown;
      answer!(message, sender, given => void (reply = given));
      return reply;
    };
    const key = (ask({type: HOST_KEY, frameId: host.frameId}, {id: 'ext'}) as {key: string}).key;
    assert.deepEqual(heard, [{type: HOST_KEY, key, hash: frame.src!.slice(frame.src!.indexOf('#'))}]);
    assert.deepEqual([ask({type: HOST_KEY, frameId: 'another'}, {id: 'ext'}), ask({type: HOST_KEY, frameId: host.frameId}, {id: 'other-extension'}), ask({type: 'current-zoom-indicator:show'}, {id: 'ext'})], [undefined, undefined, undefined]);
    // Then the channel is the only way in, and the way out.
    said = next();
    host.post({type: 'SELECTION_HANDLE_SYNC', handlePlacement: 'top-left'});
    await said;
    assert.deepEqual(heard[1], {type: 'SELECTION_HANDLE_SYNC', handlePlacement: 'top-left'});
    port.postMessage({type: 'SELECTION_HANDLE_CLICK', frameId: host.frameId});
    await settle();
    assert.deepEqual(got, [{type: 'SELECTION_HANDLE_CLICK', frameId: host.frameId}]);
    host.remove();
    assert.deepEqual([asked.size, made['aux-selection-handle']!.isRemoved], [0, true]);
    port.close();
  } finally {
    for (const name of ['document', 'addEventListener'] as const) before[name] ? Object.defineProperty(globalThis, name, before[name]!) : delete (globalThis as Record<string, unknown>)[name];
  }
});

test('enabledKinds reads the two switches and the older single one', () => {
  assert.deepEqual(enabledKinds({textSelectionEnabled: true}), {text: true, lasso: true});
  assert.deepEqual(enabledKinds({enabled: false, textSelectionEnabled: true, lassoSelectionEnabled: true}), {text: false, lasso: false});
  assert.deepEqual(enabledKinds(undefined), {text: true, lasso: true});
});

test('the translate pill gets its languages as {code, displayName} and every field, and either form comes back as a code', () => {
  assert.deepEqual(statusSync({status: 'translated', targetLanguage: 'en', sourceLanguage: 'fr'}), {type: 'TRANSLATE_STATUS_SYNC', status: 'translated', targetLanguage: {code: 'en', displayName: 'English'}, sourceLanguage: {code: 'fr', displayName: 'français'}});
  assert.deepEqual(statusSync({status: 'error', targetLanguage: 'de', errorMessage: 'No'}), {type: 'TRANSLATE_STATUS_SYNC', status: 'error', errorMessage: 'No', targetLanguage: {code: 'de', displayName: 'Deutsch'}});
  assert.deepEqual([codeOf({code: 'ja', displayName: '日本語'}), codeOf('ja'), codeOf(undefined), codeOf({})], ['ja', 'ja', undefined, undefined]);
});

test('since-visit detects legacy comma and CSS Color 4 slash-alpha transparent backgrounds without rejecting opaque colors', () => {
  for (const color of ['', 'transparent', 'rgba(0, 0, 0, 0)', 'rgba(255, 255, 255, 0.0)', 'hsla(0, 0%, 0%, 0)', 'rgb(0 0 0 / 0)', 'rgb(0 0 0 / 0%)', 'oklab(0.5 0.1 -0.1 / 0)', 'oklch(0.5 0.1 200 / 0.0%)', 'color(srgb 1 1 1 / .0)']) {
    assert.equal(isTransparentColor(color), true, color);
  }
  for (const color of ['rgb(0, 0, 0)', 'rgb(255, 255, 0)', 'rgba(0, 0, 0, 0.5)', 'rgb(0 0 0 / 0.5)', 'rgb(0 0 0 / 10%)', 'oklab(0.5 0.1 -0.1 / 0.2)', 'oklab(0.5 0 0)']) {
    assert.equal(isTransparentColor(color), false, color);
  }
});

test('frame-host moveTo disables inline transition when prefers-reduced-motion is active', () => {
  const prevDoc = Object.getOwnPropertyDescriptor(globalThis, 'document');
  const prevMM = Object.getOwnPropertyDescriptor(globalThis, 'matchMedia');
  const prevAdd = Object.getOwnPropertyDescriptor(globalThis, 'addEventListener');
  let hostStyle: Record<string, string> = {};
  let reduced = false;
  let host: ReturnType<typeof createFrameHost> | undefined;
  try {
    Object.defineProperty(globalThis, 'matchMedia', {value: (query: string) => ({matches: reduced && query.includes('prefers-reduced-motion')}), configurable: true});
    Object.defineProperty(globalThis, 'addEventListener', {value: () => {}, configurable: true});
    Object.defineProperty(globalThis, 'document', {
      value: {
        documentElement: {append() {}},
        createElement: (tag: string) => ({
          style: tag === 'aux-frame-host' ? hostStyle : {},
          dataset: {},
          setAttribute() {},
          addEventListener() {},
          attachShadow: () => ({append() {}}),
          remove() {},
        }),
      },
      configurable: true,
    });
    host = createFrameHost({
      tag: 'aux-frame-host',
      page: {id: 'ext', address: 'chrome-extension://ext/iframe.html', origin: 'chrome-extension://ext', onMessage: {addListener() {}, removeListener() {}}},
      route: 'frame',
      size: {width: 100, height: 40},
      onMessage() {},
    });
    host.moveTo(10, 20, true);
    assert.match(hostStyle.transition ?? '', /transform 120ms ease/);
    reduced = true;
    host.moveTo(30, 40, true);
    assert.equal(hostStyle.transition, 'none');
  } finally {
    host?.remove();
    if (prevDoc) Object.defineProperty(globalThis, 'document', prevDoc); else delete (globalThis as Record<string, unknown>).document;
    if (prevMM) Object.defineProperty(globalThis, 'matchMedia', prevMM); else delete (globalThis as Record<string, unknown>).matchMedia;
    if (prevAdd) Object.defineProperty(globalThis, 'addEventListener', prevAdd); else delete (globalThis as Record<string, unknown>).addEventListener;
  }
});
