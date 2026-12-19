import assert from 'node:assert/strict';
import test from 'node:test';
import {setImmediate as settle} from 'node:timers/promises';
import {clockAngles, clockFormats, clockOptions} from './clock.ts';
import {widgetFixture} from './fixture.ts';
import {libraryStore} from './library-store.ts';
import type {WidgetHost} from './surface.ts';

test('clock follows destination time, including non-hour offsets and daylight saving changes', () => {
  const kathmandu = clockFormats('Asia/Kathmandu', 'h23', true);
  const midnight = new Date('2026-12-13T18:15:30Z');
  assert.deepEqual(clockAngles(midnight, kathmandu.dial, true), {hours: 0.25, minutes: 3, seconds: 180});
  assert.deepEqual(clockAngles(midnight, kathmandu.dial, false), {hours: 0, minutes: 0, seconds: 0});
  const central = clockFormats('America/Chicago', 'h12', false);
  assert.equal(clockAngles(new Date('2026-03-08T08:00:00Z'), central.dial, true).hours, 90);
  assert.equal(central.time.resolvedOptions().second, undefined);
  assert.equal(central.time.resolvedOptions().hourCycle, 'h12');
  assert.equal(clockOptions({clock: 'analog'}).digitalSeconds, false);
  assert.equal(clockOptions({clock: 'analog', seconds: 'on'}).digitalSeconds, true);
  assert.equal(clockOptions({clock: 'calendar', seconds: 'on'}).seconds, false);
  assert.equal(clockOptions({seconds: 'off'}).seconds, false);
});

test('Home keeps a single warm subscription and rejects late reads after Space and account changes', async t => {
  const globals = globalThis as Record<string, unknown>;
  const original = Object.getOwnPropertyDescriptors(globals);
  for (const name of ['window', 'document']) {
    Object.defineProperty(globals, name, {value: new EventTarget(), configurable: true});
    t.after(() => {
      if (original[name]) Object.defineProperty(globals, name, original[name]);
      else delete globals[name];
    });
  }
  let space = 'one', accountId = 1, reads = 0, subscriptions = 0;
  let bindingChanged!: () => void, spaceChanged!: () => void;
  const slow = Promise.withResolvers<ReturnType<typeof widgetFixture>>();
  const library = widgetFixture();
  assert.ok(library.widgets[0]);
  library.widgets[0].spaceId = 'one';
  const host = {
    loadDaemon: async () => ({
      binding: async () => ({accountId}),
      onBindingChanged(fn: () => void) {
        subscriptions++;
        bindingChanged = fn;
        return () => { subscriptions--; };
      },
      query: async () => ++reads === 2 ? slow.promise : library,
    }),
    space: async () => space,
    onSpace(fn: () => void) { spaceChanged = fn; return () => {}; },
  } as unknown as WidgetHost;
  const store = libraryStore(host);
  const cold = store.subscribe(() => {});
  await settle();
  const initial = store.getSnapshot();
  assert.equal(initial?.space, 'one');
  store.subscribe(() => {})();
  assert.equal(store.getSnapshot(), initial);
  assert.equal(reads, 1);
  store.reload();
  await settle();
  assert.equal(store.getSnapshot(), initial);
  space = 'two';
  spaceChanged();
  assert.equal(store.getSnapshot()?.space, undefined);
  await settle();
  assert.equal(store.getSnapshot()?.space, 'two');
  accountId++;
  bindingChanged();
  assert.equal(store.getSnapshot(), undefined);
  await settle();
  slow.resolve({enabled: false, widgets: []});
  await settle();
  assert.equal(store.getSnapshot()?.account, 2);
  assert.equal(store.getSnapshot()?.library, library);
  assert.equal(subscriptions, 1);
  cold();
  assert.equal(store.getSnapshot(), undefined);
  assert.equal(subscriptions, 0);
});

test('a pin in a separate chat updates a mounted Home even while the daemon stream is offline', {timeout: 3000}, async t => {
  const globals = Object.getOwnPropertyDescriptors(globalThis);
  for (const key of ['window', 'document']) {
    Object.defineProperty(globalThis, key, {value: Object.assign(new EventTarget(), {BroadcastChannel}), configurable: true});
    t.after(() => {
      if (globals[key]) Object.defineProperty(globalThis, key, globals[key]);
      else Reflect.deleteProperty(globalThis, key);
    });
  }
  const library = widgetFixture();
  const widget = library.widgets[0]!;
  widget.pins.home = false;
  const daemon = {
    binding: async () => ({accountId: 2}),
    query: async () => structuredClone(library),
    mutate: async () => {
      widget.pins.home = true;
      return widget;
    },
  };
  const store = libraryStore({loadDaemon: async () => daemon} as unknown as WidgetHost);
  const ready = Promise.withResolvers<void>();
  const changed = Promise.withResolvers<void>();
  const unsubscribe = store.subscribe(() => {
    if (store.getSnapshot()?.library.widgets[0]?.pins.home) changed.resolve();
    else ready.resolve();
  });
  try {
    await ready.promise;
    const {widgetClient} = await import('./client.ts');
    const chat = widgetClient(daemon as unknown as Parameters<typeof widgetClient>[0]);
    await assert.rejects(chat.pin(widget.id, 'home', true, 1), /account changed/);
    assert.equal(widget.pins.home, false);
    await chat.pin(widget.id, 'home', true, 2);
    await changed.promise;
    assert.equal(store.getSnapshot()?.library.widgets[0]?.pins.home, true);
  } finally {
    unsubscribe();
  }
});
