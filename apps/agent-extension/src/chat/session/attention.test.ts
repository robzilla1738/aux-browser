import assert from 'node:assert/strict';
import {test} from 'node:test';
import {attentionReporter, startAttention, type AttentionReport} from './attention.ts';

test('a page reports each change once, again only as a heartbeat while seen, and never focus while hidden', () => {
  const sent: AttentionReport[] = [];
  let chat: string | undefined = 'c1', isVisible = true, isFocused = true;
  const reporter = attentionReporter({send: async report => void sent.push(report), chatId: () => chat, visible: () => isVisible, focused: () => isFocused}, 'panel');
  reporter.update();
  reporter.update();
  reporter.heartbeat();
  chat = undefined;
  reporter.update();
  isVisible = false;
  reporter.update();
  reporter.heartbeat();
  assert.deepEqual(sent, [
    {surfaceId: 'panel', focused: true, visible: true, sessionId: 'c1', sequence: 1},
    {surfaceId: 'panel', focused: true, visible: true, sessionId: 'c1', sequence: 2},
    {surfaceId: 'panel', focused: true, visible: true, sequence: 3},
    {surfaceId: 'panel', focused: false, visible: false, sequence: 4},
  ]);
});

test('startAttention pauses its heartbeat interval while hidden or pagehide and resumes on visibility', t => {
  const originalDoc = globalThis.document;
  const originalAdd = globalThis.addEventListener;
  const originalSetInterval = globalThis.setInterval;
  const originalClearInterval = globalThis.clearInterval;
  const winListeners = new Map<string, (() => void)[]>();
  const docListeners = new Map<string, (() => void)[]>();
  let visibilityState: 'visible' | 'hidden' = 'hidden';
  let activeIntervals = 0;
  let nextHandle = 1;
  const handles = new Set<number>();

  Object.defineProperty(globalThis, 'document', {
    configurable: true,
    value: {
      get visibilityState() { return visibilityState; },
      hasFocus: () => false,
      addEventListener: (name: string, fn: () => void) => {
        const list = docListeners.get(name) ?? [];
        list.push(fn);
        docListeners.set(name, list);
      },
    },
  });
  Object.defineProperty(globalThis, 'addEventListener', {
    configurable: true,
    value: (name: string, fn: () => void) => {
      const list = winListeners.get(name) ?? [];
      list.push(fn);
      winListeners.set(name, list);
    },
  });
  globalThis.setInterval = (() => {
    const id = nextHandle++;
    handles.add(id);
    activeIntervals++;
    return id as unknown as ReturnType<typeof setInterval>;
  }) as unknown as typeof setInterval;
  globalThis.clearInterval = ((id: unknown) => {
    if (handles.delete(id as number)) activeIntervals--;
  }) as typeof clearInterval;

  t.after(() => {
    Object.defineProperty(globalThis, 'document', {configurable: true, value: originalDoc});
    Object.defineProperty(globalThis, 'addEventListener', {configurable: true, value: originalAdd});
    globalThis.setInterval = originalSetInterval;
    globalThis.clearInterval = originalClearInterval;
  });

  startAttention({binding: async () => ({accountId: 1, mode: 'local', browserProfile: null}), mutate: async () => ({})}, () => 'c1');
  assert.equal(activeIntervals, 0, 'starts with no heartbeat timer when hidden');

  visibilityState = 'visible';
  for (const fn of docListeners.get('visibilitychange') ?? []) fn();
  assert.equal(activeIntervals, 1, 'starts heartbeat when visible');

  for (const fn of winListeners.get('pagehide') ?? []) fn();
  assert.equal(activeIntervals, 0, 'clears heartbeat on pagehide');

  for (const fn of winListeners.get('pageshow') ?? []) fn();
  assert.equal(activeIntervals, 1, 'resumes heartbeat on pageshow when visible');

  visibilityState = 'hidden';
  for (const fn of docListeners.get('visibilitychange') ?? []) fn();
  assert.equal(activeIntervals, 0, 'clears heartbeat when hidden again');
});
