import assert from 'node:assert/strict';
import test from 'node:test';
import type {Tab, WorkerChrome} from '../worker/chrome.ts';
import type {WorkerDaemon} from '../worker/daemon.ts';
import type {Lease} from '../worker/lease.ts';
import {openDeveloperAction, type DeveloperAction} from '../worker/developer-actions.ts';

const base = 'chrome-extension://aux/aux-app.html#/u/7';
const chat = (id: number): Tab => ({id, windowId: 8, url: base + '/tasks/chat' + id + '/?role=user'});

function fixture(others: Tab[], incognito = false) {
  const tabs = [{id: 5, windowId: 8, incognito, url: 'http://localhost:5173/path?session=local'}, ...others];
  const sent: {chatTabId: number; action: DeveloperAction}[] = [];
  const opened: {url: string; tabId?: number}[] = [];
  const created: object[] = [];
  const stored: Record<string, DeveloperAction> = {};
  const chrome = {
    tabs: {
      get: async (id: number) => tabs.find(tab => tab.id === id),
      query: async () => tabs,
      update: async () => {},
      create: async (request: {url: string}) => opened.push(request),
    },
    auxBrowserPreferences: {openInSplitView: async (request: {url: string; tabId: number}) => opened.push(request)},
    debugger: {getTargets: async () => [{tabId: 5, id: 'source', type: 'page'}]},
    runtime: {
      getURL: (path: string) => 'chrome-extension://aux/' + path,
      sendMessage: async (message: typeof sent[number]) => {sent.push(message); return true;},
    },
    storage: {local: {get: async (key: string) => ({[key]: 'false'})}, session: {set: async (value: object) => Object.assign(stored, value)}},
  } as unknown as WorkerChrome;
  const daemon = {
    binding: async () => ({accountId: 7, browserProfile: {profileId: 'space'}}),
    query: async (path: string) => path === 'sessions.get' ? {projectId: 'a b'} : {devServers: [{ports: [5173]}]},
    mutate: async (path: string, args: object) => {assert.equal(path, 'sessions.create'); created.push(args); return {id: 'fresh'};},
  } as unknown as WorkerDaemon;
  const lease = {physical: (_: string, run: () => Promise<unknown>) => run()} as Lease;
  const run = (op: string, chatTabId = 0) => openDeveloperAction(chrome, lease, daemon, {op, tabId: 5, chatTabId});
  return {run, sent, opened, created, stored};
}

test('developer actions honor the adjacent chat even when several open chats advertise a port', async () => {
  const {run, sent, created, opened} = fixture([chat(2), chat(3)]);
  await run('preview', 3);
  await run('terminal', 3);
  await run('project', 3);
  assert.deepEqual(sent.map(({chatTabId, action}) => [chatTabId, action.sessionId, action.op, action.tabId]), [[3, 'chat3', 'preview', 5], [3, 'chat3', 'terminal', 5]]);
  assert.equal(opened[0]?.url, base + '/projects/a%20b');
  assert.equal(created.length, 0);
});

test('only one matching server in the same account, mode and window can claim a standalone page', async () => {
  const {run, sent} = fixture([chat(2), {...chat(3), windowId: 99}, {...chat(4), incognito: true}, {...chat(6), url: base + '/tasks/new?developer=id'}]);
  await run('server');
  assert.equal(sent[0]?.action.sessionId, 'chat2');
});

test('ambiguous projects stay separate and a new split receives only an opaque key', async () => {
  const {run, opened, stored, created, sent} = fixture([chat(2), chat(3)]);
  await run('preview');
  assert.equal(sent.length, 0);
  assert.equal(created.length, 1);
  assert.equal(opened[0]?.tabId, 5);
  const key = Object.keys(stored)[0]!;
  assert.equal(opened[0]?.url, base + '/tasks/fresh?devTool=' + key);
  assert.deepEqual(stored[key], {accountId: 7, sessionId: 'fresh', op: 'preview', tabId: 5, origin: 'http://localhost:5173'});
});

test('private developer tools keep the source mode, profile and debugger target when creating a chat', async () => {
  const {run, created} = fixture([chat(3)], true);
  await run('terminal', 3);
  assert.deepEqual(created[0], {accountId: 7, runtimeConfig: {finalConfirm: false}, trigger: {type: 'user', source: 'new-tab'}, incognito: true,
    browserBinding: {profileId: 'space', browserMode: 'incognito', windowId: 8, anchorTargetId: 'source'}});
});

test('switching a known server port keeps the page route and never applies to a replacement origin', async () => {
  const {routeAtPort} = await import('../platform/dev-preview.ts');
  assert.equal(routeAtPort('http://127.0.0.1:3000/orders/842?view=compact#total', 'http://127.0.0.1:3000', 5173),
    'http://127.0.0.1:5173/orders/842?view=compact#total');
  assert.equal(routeAtPort('http://localhost:9000/', 'http://localhost:3000', 5173), undefined);
  assert.equal(routeAtPort('http://localhost:3000/', 'http://localhost:3000', 65536), undefined);
});

test('a second DevTools item can reach the same draft from the versioned worker only', async () => {
  const {fromDeveloperWorker} = await import('./developer-worker.ts');
  const runtime = {id: 'aux', getURL: (path: string) => 'chrome-extension://aux/' + path,
    getManifest: () => ({background: {service_worker: 'aux-worker/background-41147.js'}})};
  const sender = {id: 'aux', url: runtime.getURL('aux-worker/background-41147.js')};
  assert.equal(fromDeveloperWorker(runtime, sender), true);
  assert.equal(fromDeveloperWorker(runtime, {...sender, tab: {id: 4}}), false);
  assert.equal(fromDeveloperWorker(runtime, {...sender, id: 'other'}), false);
  assert.equal(fromDeveloperWorker(runtime, {...sender, url: runtime.getURL('aux-worker/background.js')}), false);
});

test('listenForPick buffers developer:ready messages arriving before tabs.getCurrent resolves', async () => {
  const {listenForPick} = await import('./developer.ts');
  const currentTab = Promise.withResolvers<{id?: number} | undefined>();
  let listener: ((event: {type: string; id: string; chatTabId: number; accountId: number}, sender: {id: string; url?: string}, reply: (result: boolean) => void) => boolean | void) | undefined;
  const taken: string[] = [];
  const attached: unknown[] = [];
  const browser = {
    runtime: {
      id: 'aux',
      getURL: (p: string) => 'chrome-extension://aux/' + p,
      getManifest: () => ({background: {service_worker: 'aux-worker/background-41147.js'}}),
      sendMessage: async (msg: {type: string; id: string}) => {
        taken.push(msg.id);
        return {accountId: 7, url: 'http://localhost:3000', capturedAt: 1, data: {kind: 'console', text: 'boom'}};
      },
      onMessage: {
        addListener(fn: NonNullable<typeof listener>) { listener = fn; },
        removeListener() { listener = undefined; },
      },
    },
    tabs: {getCurrent: () => currentTab.promise},
  };
  const chat = {
    whileReading: async <T extends {attached: readonly unknown[]}>(work: Promise<T>) => {
      const result = await work;
      attached.push(...result.attached);
      return result;
    },
    notify() {},
  };
  const stop = listenForPick(chat as never, '7', browser as never);
  const replies: boolean[] = [];
  const keepOpen = listener!(
    {type: 'developer:ready', id: 'early-1', chatTabId: 42, accountId: 7},
    {id: 'aux', url: 'chrome-extension://aux/aux-worker/background-41147.js'},
    ok => replies.push(ok),
  );
  assert.equal(keepOpen, true);
  assert.deepEqual(replies, []);
  currentTab.resolve({id: 42});
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.deepEqual(replies, [true]);
  assert.deepEqual(taken, ['early-1']);
  assert.equal(attached.length, 1);
  stop();
});
