import assert from 'node:assert/strict';
import {test} from 'node:test';
import {setImmediate} from 'node:timers/promises';
import {listenForSlipstreamRequests, onceWhileStarting, startSlipstreamSession, type SlipstreamStartOptions} from './slipstream.ts';

function popup(pending = false) {
  const events: string[] = [];
  const startOptions: (SlipstreamStartOptions | undefined)[] = [];
  const listeners = new Set<() => void>();
  let visible = false;
  let failure = false;
  const press = () => {pending = true; signal();};
  const signal = () => listeners.forEach(fn => fn());
  const close = listenForSlipstreamRequests({
    onSlipstreamRequested: {addListener: fn => listeners.add(fn), removeListener: fn => listeners.delete(fn)},
    takeSlipstreamRequest: async () => {
      assert.equal(listeners.size, 1, 'subscribe before checking for cold launches');
      const take = pending;
      pending = false;
      return take;
    },
  }, {
    start: async options => {
      events.push('start');
      startOptions.push(options);
      if (failure) throw new Error('Unavailable');
    },
    visible: () => visible,
    dismiss: async () => {events.push('dismiss');},
    failed: error => events.push((error as Error).message),
  });
  return {press, signal, close, events, startOptions, show: () => {visible = true;}, fail: () => {failure = true;}};
}

test('a pending global shortcut opens once on hidden Mini startup without touching focus and launches in background mode', async () => {
  const mini = popup(true);
  mini.signal();
  await setImmediate();
  assert.deepEqual(mini.events, ['start']);
  assert.deepEqual(mini.startOptions, [{background: true}]);
  mini.press();
  await setImmediate();
  assert.deepEqual(mini.events, ['start', 'start']);
  assert.deepEqual(mini.startOptions, [{background: true}, {background: true}]);
  mini.close();
  mini.press();
  await setImmediate();
  assert.equal(mini.events.length, 2);
});

test('a wake without a request is inert, and a visible Mini starts in foreground and dismisses only on success', async () => {
  const mini = popup();
  mini.signal();
  await setImmediate();
  assert.deepEqual(mini.events, []);
  mini.show();
  mini.press();
  mini.press();
  await setImmediate();
  assert.deepEqual(mini.events, ['start', 'dismiss']);
  assert.deepEqual(mini.startOptions, [{background: false}]);
  mini.fail();
  mini.press();
  await setImmediate();
  assert.deepEqual(mini.events, ['start', 'dismiss', 'start', 'Unavailable']);
  assert.deepEqual(mini.startOptions, [{background: false}, {background: false}]);
  mini.close();
});

test('overlapping icon and global launches share admission, and a rejection permits retry', async () => {
  const ready = Promise.withResolvers<void>();
  let starts = 0;
  const start = onceWhileStarting(async (_options?: SlipstreamStartOptions) => {if (++starts === 1) await ready.promise;});
  const first = start({background: true});
  assert.equal(start(), first);
  ready.reject(new Error('Busy'));
  await assert.rejects(first, /Busy/);
  await start();
  assert.equal(starts, 2);
});

test('startSlipstreamSession runs getTargets in parallel with runtime, binding, and commandContext, and defers Mini draw on hidden launch', async () => {
  const started: string[] = [];
  const runtime = Promise.withResolvers<string>();
  const binding = Promise.withResolvers<{accountId: number}>();
  const context = Promise.withResolvers<{success: true; activeTabId: number}>();
  const targets = Promise.withResolvers<string[]>();
  const deferred: (() => void)[] = [];
  const events: string[] = [];

  const launch = startSlipstreamSession({
    loadRuntime: () => { started.push('runtime'); return runtime.promise; },
    binding: () => { started.push('binding'); return binding.promise; },
    commandContext: () => { started.push('context'); return context.promise; },
    targets: () => { started.push('targets'); return targets.promise; },
    resolveAnchor: (b, c, t) => {
      events.push(`anchor:${b.accountId}:${c.activeTabId}:${t.join(',')}`);
      return 'anchor-1';
    },
    createSession: async (mod, _b, anchor) => {
      events.push(`create:${mod}:${anchor}`);
      return {id: 'live-42'};
    },
    startLive: async id => { events.push(`startLive:${id}`); },
    attachSession: (mod, id) => { events.push(`attach:${mod}:${id}`); },
    defer: task => { deferred.push(task); },
  }, {background: true});

  // All four preflight IPCs begin concurrently before any resolves.
  assert.deepEqual(started, ['runtime', 'binding', 'context', 'targets']);
  runtime.resolve('mod-1');
  binding.resolve({accountId: 4});
  context.resolve({success: true, activeTabId: 9});
  targets.resolve(['target-9']);

  await launch;
  // Background launch finishes once the native panel starts, without blocking on attaching Mini's React chat view.
  assert.deepEqual(events, ['anchor:4:9:target-9', 'create:mod-1:anchor-1', 'startLive:live-42']);
  assert.equal(deferred.length, 1);

  deferred[0]!();
  assert.deepEqual(events, ['anchor:4:9:target-9', 'create:mod-1:anchor-1', 'startLive:live-42', 'attach:mod-1:live-42']);
});

test('startSlipstreamSession attaches synchronously when visible and never attaches when startLive fails', async () => {
  const events: string[] = [];
  await startSlipstreamSession({
    loadRuntime: async () => 'mod-2',
    binding: async () => ({accountId: 4}),
    commandContext: async () => ({success: true}),
    targets: async () => [],
    resolveAnchor: () => undefined,
    createSession: async () => ({id: 'live-7'}),
    startLive: async id => { events.push(`startLive:${id}`); },
    attachSession: (_mod, id) => { events.push(`attach:${id}`); },
  }, {background: false});
  assert.deepEqual(events, ['startLive:live-7', 'attach:live-7']);

  const failedEvents: string[] = [];
  await assert.rejects(startSlipstreamSession({
    loadRuntime: async () => 'mod-3',
    binding: async () => ({accountId: 4}),
    commandContext: async () => ({success: true}),
    targets: async () => [],
    resolveAnchor: () => undefined,
    createSession: async () => ({id: 'live-8'}),
    startLive: async () => { throw new Error('Helper offline'); },
    attachSession: () => { failedEvents.push('attached'); },
    defer: task => { failedEvents.push('deferred'); task(); },
  }, {background: true}), /Helper offline/);
  assert.deepEqual(failedEvents, []);
});
