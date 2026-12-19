import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import path from 'node:path';
import {after, test} from 'node:test';
import {Window} from 'happy-dom';
import type {ViteDevServer} from 'vite';
import type {SwarmDetail} from './types.ts';

const browser = new Window({url: 'http://localhost/'});
for (const name of ['window', 'document', 'navigator', 'HTMLElement', 'Element', 'Node', 'matchMedia', 'requestAnimationFrame', 'cancelAnimationFrame'] as const)
  Object.defineProperty(globalThis, name, {value: name === 'window' ? browser : browser[name as 'document'], configurable: true, writable: true});
Object.assign(globalThis, {
  IS_REACT_ACT_ENVIRONMENT: true,
  addEventListener: browser.addEventListener.bind(browser),
  removeEventListener: browser.removeEventListener.bind(browser),
});

let vite: ViteDevServer;
let renderNode: (node: unknown) => void;
let unmount: () => void;

{
  const {createServer} = await import('vite');
  vite = await createServer({configFile: false, root: path.join(import.meta.dirname, '../..'), appType: 'custom', logLevel: 'error', server: {middlewareMode: true, hmr: false, ws: false}, optimizeDeps: {noDiscovery: true, include: []}});
  const {act} = await import('react');
  const {createRoot} = await import('react-dom/client');
  let root = createRoot(browser.document.body.appendChild(browser.document.createElement('div')) as unknown as HTMLElement);
  renderNode = node => act(() => root.render(node as never));
  unmount = () => {
    act(() => root.unmount());
    browser.document.body.innerHTML = '';
    root = createRoot(browser.document.body.appendChild(browser.document.createElement('div')) as unknown as HTMLElement);
  };
}
after(() => vite.close());

const emptyDetail: SwarmDetail = {
  swarm: {
    swarmId: 's1',
    title: 'Next.js todo tracker',
    coordinatorId: 'c1',
    cwd: '/tmp/project',
    status: 'working',
    head: 0,
    done: false,
    stopped: false,
    counts: {working: 1, waiting: 0, stopped: 0, killed: 0, total: 1},
    createdAt: '2026-12-10T10:00:00Z',
    updatedAt: '2026-12-10T10:00:00Z',
    archivedAt: null,
    lastMessage: null,
  },
  members: [
    {
      name: 'coordinator',
      role: 'coordinator',
      sessionId: 'c1',
      state: 'working',
      wakeMode: 'mentions',
      model: null,
      channels: ['main'],
      workspace: {mode: 'inherit', path: '/tmp/project'},
      addedBy: 'you',
      lastReadSeq: 0,
      lastPostSeq: null,
      waitSince: null,
      createdAt: '2026-12-10T10:00:00Z',
      killedAt: null,
      now: null,
    },
  ],
  channels: [{name: 'main', topic: '', creator: 'you', archived: false, subscribers: [], createdAt: '2026-12-10T10:00:00Z'}],
  graph: {edges: []},
  view: null,
};

test('Feed and Overview empty states render .settings-empty inside .swarm-board and swarm.css rounds and borders them', async () => {
  const {createElement} = await import('react');
  const {Feed} = (await vite.ssrLoadModule('/src/swarm/Feed.tsx')) as typeof import('./Feed.tsx');
  const {Overview} = (await vite.ssrLoadModule('/src/swarm/Overview.tsx')) as typeof import('./Overview.tsx');
  const {Graph} = (await vite.ssrLoadModule('/src/swarm/Graph.tsx')) as typeof import('./Graph.tsx');

  renderNode(createElement('div', {className: 'swarm-board swarm-board--panel'},
    createElement(Feed, {
      detail: emptyDetail,
      messages: [],
      hasEarlier: false,
      seenAtOpen: undefined,
      focus: undefined,
      onFocused: () => {},
      now: Date.now(),
      onEarlier: async () => {},
      onSeen: () => {},
      onRef: () => {},
      onMember: () => {},
      onOpenChat: () => {},
      member: '',
      onMemberFilter: () => {},
    }),
  ));
  assert.equal(browser.document.querySelector('.swarm-board .settings-empty__title')?.textContent, 'No posts yet');

  renderNode(createElement('div', {className: 'swarm-board swarm-board--panel'},
    createElement(Overview, {detail: emptyDetail, messages: [], now: Date.now(), actions: {isMember: () => false}}),
  ));
  assert.equal(browser.document.querySelector('.swarm-board .settings-empty__title')?.textContent, 'No overview yet');

  renderNode(createElement('div', {className: 'swarm-board swarm-board--panel'},
    createElement(Graph, {detail: emptyDetail, onMember: () => {}}),
  ));
  assert.equal(browser.document.querySelector('.swarm-board .settings-empty__title')?.textContent, 'No mentions yet');
  unmount();

  const css = readFileSync(path.join(import.meta.dirname, 'swarm.css'), 'utf8');
  const emptyRule = /\.swarm-board\s+\.settings-empty,\s*\.swarm-page\s+\.settings-empty\s*\{([^}]*)\}/.exec(css);
  assert.ok(emptyRule, 'swarm.css styles .settings-empty for both .swarm-board (panel/page) and .swarm-page');
  assert.match(emptyRule[1]!, /border-radius:\s*calc\(var\(--aux-radius-xl\)\s*\*\s*var\(--aux-corner-extent\)\)/);
  assert.match(emptyRule[1]!, /border:\s*1px\s+solid\s+var\(--aux-border\)/);
  assert.match(emptyRule[1]!, /padding:/);
});
