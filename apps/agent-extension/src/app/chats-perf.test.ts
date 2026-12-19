import assert from 'node:assert/strict';
import path from 'node:path';
import {after, test} from 'node:test';
import {Window} from 'happy-dom';
import type {ViteDevServer} from 'vite';
import type {BusEvent} from '../platform/event-bus.ts';
import {createSectionMotion} from '../newtab/section-motion.ts';
import {standInApp} from './stand-in.ts';
import {REREAD_AFTER_MS, type ChatItem} from './chat-row.ts';

const browser = new Window({url: 'http://localhost/'});
for (const name of ['window', 'document', 'navigator', 'HTMLElement', 'Element', 'Node', 'MutationObserver', 'getComputedStyle', 'requestAnimationFrame', 'cancelAnimationFrame', 'localStorage'] as const) {
  Object.defineProperty(globalThis, name, {value: name === 'window' ? browser : (browser as unknown as Record<string, unknown>)[name], configurable: true, writable: true});
}
Object.assign(globalThis, {IS_REACT_ACT_ENVIRONMENT: true, ResizeObserver: class {observe() {} disconnect() {} unobserve() {}}});

let vite: ViteDevServer;
let chatsPageMod: typeof import('./ChatsPage.tsx');
{
  const {createServer} = await import('vite');
  vite = await createServer({configFile: false, root: path.join(import.meta.dirname, '../..'), appType: 'custom', logLevel: 'error', server: {middlewareMode: true, hmr: false, ws: false}, optimizeDeps: {noDiscovery: true, include: []}});
  chatsPageMod = (await vite.ssrLoadModule('/src/app/ChatsPage.tsx')) as typeof import('./ChatsPage.tsx');
}
after(() => vite.close());

test('sliceVisibleChatGroups virtualizes large lists with top/bottom spacers and preserves day grouping', () => {
  const {sliceVisibleChatGroups} = chatsPageMod;
  const chats: ChatItem[] = Array.from({length: 200}, (_, i) => ({
    id: `c${i}`,
    title: `Chat ${i}`,
    updatedAt: new Date(Date.now() - i * 60_000).toISOString(),
    status: 'idle',
  }));
  const groups = [{heading: 'Today', chats}];

  const topSlice = sliceVisibleChatGroups(groups, 0, 800, true);
  assert.equal(topSlice.virtualized, true);
  assert.equal(topSlice.before, 0);
  assert.ok(topSlice.after > 5_000);
  assert.ok(topSlice.sections[0]!.chats.length < 30, `only top viewport rows rendered (${topSlice.sections[0]!.chats.length})`);
  assert.equal(topSlice.sections[0]!.showHeading, true);

  const midSlice = sliceVisibleChatGroups(groups, 3_600, 4_400, true);
  assert.ok(midSlice.before > 3_500);
  assert.ok(midSlice.after > 2_500);
  assert.equal(midSlice.sections[0]!.showHeading, false);
  assert.ok(midSlice.sections[0]!.chats[0]!.id.startsWith('c9') || midSlice.sections[0]!.chats[0]!.id.startsWith('c10'));
});

test('applyChatBusEvent patches status changes in-place without triggering a full list reread', () => {
  const {applyChatBusEvent} = chatsPageMod;
  const initial: ChatItem[] = [
    {id: 'c1', title: 'Build fix', updatedAt: '2026-12-08T10:00:00.000Z', status: 'running'},
    {id: 'c2', title: 'Design notes', updatedAt: '2026-12-08T09:00:00.000Z', status: 'idle'},
  ];

  const updated = applyChatBusEvent(initial, {name: 'session:updated', data: {accountId: 4, sessionId: 'c1', session: {id: 'c1', status: 'idle', title: 'Build fixed'}}}, 4);
  assert.equal(updated.changed, true);
  assert.equal(updated.reread, false, 'known chat status change does not need an HTTP reread');
  assert.equal(updated.next[0]!.status, 'idle');
  assert.equal(updated.next[0]!.title, 'Build fixed');

  const archived = applyChatBusEvent(updated.next, {name: 'session:updated', data: {accountId: 4, sessionId: 'c2', session: {id: 'c2', archivedAt: '2026-12-08T11:00:00.000Z'}}}, 4);
  assert.equal(archived.changed, true);
  assert.equal(archived.next.length, 1);

  const created = applyChatBusEvent(archived.next, {name: 'session:created', data: {accountId: 4, sessionId: 'c3'}}, 4);
  assert.equal(created.reread, true);
});

test('ChatsPage mounts bounded DOM nodes for 120 chats and reacts to push status events without 5s polling', async t => {
  const react = await import('react');
  const {createRoot} = await import('react-dom/client');
  const {ChatsPage, CHATS_VIRTUALIZE_FROM} = chatsPageMod;

  const many: ChatItem[] = Array.from({length: 120}, (_, i) => ({
    id: `chat-${i}`,
    title: `Task ${i}`,
    updatedAt: new Date(Date.now() - i * 30_000).toISOString(),
    status: i === 0 ? 'running' : 'idle',
  }));
  const listeners = new Set<(event: BusEvent) => void>();
  const {env, calls} = await standInApp({chats: many});
  env.subscribe = (_patterns, listener) => {
    listeners.add(listener);
    return () => void listeners.delete(listener);
  };
  // Override daemon query to return all 120 chats on first page so virtualization threshold (>45) is exercised immediately.
  const origQuery = env.daemon.query;
  env.daemon = {
    ...env.daemon,
    query: (procedure, input) => {
      if (procedure === 'sessions.listPreviewItems') {
        calls.push([procedure, input]);
        return Promise.resolve(many);
      }
      return origQuery(procedure, input);
    },
  };

  const container = browser.document.createElement('div');
  browser.document.body.appendChild(container);
  const root = createRoot(container as unknown as HTMLElement);
  await react.act(async () => {
    root.render(react.createElement(ChatsPage, {env}));
  });
  await react.act(async () => void (await new Promise(resolve => setTimeout(resolve, 25))));

  // Click "Show more" to advance from the initial 30-item page to 60+ items (> CHATS_VIRTUALIZE_FROM).
  const more = [...container.querySelectorAll('button')].find(btn => btn.textContent?.trim() === 'Show more') as unknown as HTMLButtonElement | undefined;
  assert.ok(more, 'Show more button rendered for 120-chat list');
  await react.act(async () => more.click());
  await react.act(async () => void (await new Promise(resolve => setTimeout(resolve, 25))));

  assert.equal(container.querySelector('.app-list')?.getAttribute('data-virtualized'), 'true');
  const mountedRows = container.querySelectorAll('.app-chat').length;
  assert.ok(mountedRows > 0 && mountedRows <= CHATS_VIRTUALIZE_FROM, `expected virtualized row count <= ${CHATS_VIRTUALIZE_FROM} for 60+ chats, got ${mountedRows}`);
  assert.equal(container.querySelector('.app-badge')?.textContent, 'Running');

  const listCallsBefore = calls.filter(([name]) => name === 'sessions.listPreviewItems').length;
  const needsYouCallsBefore = calls.filter(([name]) => name === 'sessions.needsYou').length;
  // Separate the immediate patch from the debounced Needs You refresh, without redundant full-list rereads.
  t.mock.timers.enable({apis: ['setTimeout']});
  await react.act(async () => {
    for (const listener of listeners) {
      listener({name: 'session:updated', data: {accountId: 4, sessionId: 'chat-0', session: {id: 'chat-0', status: 'errored'}}});
    }
  });
  await react.act(async () => t.mock.timers.tick(REREAD_AFTER_MS - 1));

  assert.equal(container.querySelector('.app-badge')?.textContent, 'Failed', 'status badge updated immediately via push event');
  assert.equal(calls.filter(([name]) => name === 'sessions.listPreviewItems').length, listCallsBefore, 'in-place status push made zero extra HTTP list calls');
  assert.equal(calls.filter(([name]) => name === 'sessions.needsYou').length, needsYouCallsBefore);
  many[0] = {...many[0]!, status: 'errored'};
  await react.act(async () => t.mock.timers.tick(1));
  assert.equal(calls.filter(([name]) => name === 'sessions.listPreviewItems').length, listCallsBefore, 'in-place status push never rereads the full preview list');
  assert.equal(calls.filter(([name]) => name === 'sessions.needsYou').length, needsYouCallsBefore + 1, 'debounced Needs You queue refreshes on status change');
  assert.equal(container.querySelector('.app-badge')?.textContent, 'Failed');

  await react.act(async () => root.unmount());
  container.remove();
});

test('section-motion registers a passive window wheel listener and never calls preventDefault', () => {
  let registeredOptions: unknown;
  let wheelHandler: ((ev: unknown) => void) | undefined;
  let prevented = 0;
  const fakeWindow = {
    innerHeight: 800,
    addEventListener: (type: string, listener: (ev: unknown) => void, options?: unknown) => {
      if (type === 'wheel') {
        wheelHandler = listener;
        registeredOptions = options;
      }
    },
    removeEventListener() {},
    matchMedia: () => ({matches: false}),
    requestAnimationFrame: () => 1,
    cancelAnimationFrame() {},
  };
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'window');
  Object.defineProperty(globalThis, 'window', {value: fakeWindow, configurable: true, writable: true});
  try {
    const motion = createSectionMotion({
      target: (from, ev) => (from === 0 && ev.deltaY > 0 ? 1 : undefined),
      draw() {},
      arrive() {},
    }, 0);
    assert.deepEqual(registeredOptions, {passive: true});
    wheelHandler?.({deltaX: 0, deltaY: 40, deltaMode: 0, ctrlKey: false, target: null, preventDefault: () => { prevented++; }});
    assert.equal(prevented, 0, 'passive wheel listener never invokes preventDefault');
    motion.stop();
  } finally {
    if (previous) Object.defineProperty(globalThis, 'window', previous);
    else Reflect.deleteProperty(globalThis, 'window');
  }
});
