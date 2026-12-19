import assert from 'node:assert/strict';
import path from 'node:path';
import {after, test} from 'node:test';
import {Window} from 'happy-dom';
import type {ViteDevServer} from 'vite';
import {standInChat} from '../session/stand-in.ts';
import type {ChatTab} from './agent-tabs.ts';
import type {Frame} from '../messages.ts';

const browser = new Window({url: 'http://localhost/'});
for (const name of ['window', 'document', 'navigator', 'HTMLElement', 'Element', 'Node', 'MutationObserver', 'getComputedStyle', 'requestAnimationFrame', 'cancelAnimationFrame', 'localStorage'] as const)
  Object.defineProperty(globalThis, name, {value: name === 'window' ? browser : browser[name as 'document'], configurable: true, writable: true});
Object.assign(globalThis, {IS_REACT_ACT_ENVIRONMENT: true});

let vite: ViteDevServer;
let act: typeof import('react').act;
let draw: (props: object) => Promise<void>;
let unmount = () => {};

// Set up as the file loads: node:test counts a top-level before() against the first test's timeout.
{
  const {createServer} = await import('vite');
  vite = await createServer({configFile: false, root: path.join(import.meta.dirname, '../../..'), appType: 'custom', logLevel: 'error', server: {middlewareMode: true, hmr: false, ws: false}, optimizeDeps: {noDiscovery: true, include: []}});
  const {AgentTabView} = (await vite.ssrLoadModule('/src/chat/agent-tabs/AgentTabView.tsx')) as typeof import('./AgentTabView.tsx');
  const react = await import('react');
  const {createRoot} = await import('react-dom/client');
  act = react.act;
  const root = createRoot(browser.document.body.appendChild(browser.document.createElement('div')) as unknown as HTMLElement);
  draw = props => act(async () => root.render(react.createElement(AgentTabView, props as Parameters<typeof AgentTabView>[0])));
  unmount = () => act(() => root.unmount());
}
after(() => (unmount(), vite.close()));

const tab = (id: string, createdAt: number): ChatTab => ({id, sessionId: 'chat1', ownership: 'owned', targetId: `T${id}`, url: `https://${id}.example/`, data: {title: `Tab ${id}`}, createdAt});

const card = () => browser.document.querySelector('.tab-view:not([hidden])');
const picture = () => browser.document.querySelector('.live-view__body:not([hidden]) .tab-view__picture') as unknown as HTMLButtonElement | null;
const press = (label: string) => act(async () => (browser.document.querySelector(`[aria-label="${label}"]`) as unknown as HTMLButtonElement).click());

test('while the chat works: the newest tab as a live view, named for its site until a step is under way, with "+N more"; pressing the picture brings the tab forward', async () => {
  const running = await standInChat({session: {status: 'running'}});
  const forward: unknown[] = [];
  const tabs = {tabOf: async (targetId: string) => ({tabId: targetId === 'Tb' ? 7 : 0, windowId: 1}), allTabs: async () => [], activate: async (tabId: number) => void forward.push(tabId), create: async () => {}, remove: async () => {}};
  await draw({chat: running.chat, entries: [tab('a', 1), tab('b', 2)], tabs});
  await act(async () => {});
  assert.deepEqual([card()?.getAttribute('aria-label'), picture()?.getAttribute('title'), browser.document.querySelector('.tab-view__title')?.textContent, browser.document.querySelector('.tab-view__more')?.textContent], ['Working in b.example', 'Switch to this tab', 'Tab b', '+1 more']);
  await act(async () => picture()!.click());
  assert.deepEqual(forward, [7]);
  assert.equal(card()?.querySelector('.live-view__dot'), null);
  const name = browser.document.getElementById(picture()!.getAttribute('aria-describedby')!);
  assert.deepEqual([name?.textContent, name?.getAttribute('title')], ['Tab b', 'Tab b']);
});

test('minimize keeps the picture mounted, a completed run keeps the card, and closing dismisses it', async () => {
  browser.localStorage.clear();
  const running = await standInChat({session: {status: 'running'}});
  await draw({chat: running.chat, entries: [tab('a', 1)], tabs: undefined});
  await act(async () => {});
  const button = picture();
  const handle = browser.document.querySelector('[role=separator]')!;
  await act(async () => { handle.dispatchEvent(new browser.KeyboardEvent('keydown', {key: 'ArrowLeft', bubbles: true})); });
  assert.equal(handle.getAttribute('aria-valuenow'), '280');
  assert.equal(JSON.parse(browser.localStorage.getItem('aux.agent.tabView.v1')!).width, 280);
  await press('Minimize the live view');
  assert.deepEqual([card()?.hasAttribute('data-minimized'), picture(), JSON.parse(browser.localStorage.getItem('aux.agent.tabView.v1')!).minimized], [true, null, true]);
  running.setRecord({status: 'idle'});
  await act(async () => running.chat.refresh());
  assert.equal(card()?.getAttribute('aria-label'), 'Worked in a.example');
  await press('Show the live view');
  assert.equal(picture(), button, 'the player was never removed while minimized');
  await press('Close the live view');
  assert.equal(card(), null);
  running.setRecord({status: 'running'});
  await act(async () => running.chat.refresh());
  assert.ok(picture(), 'a new run can show the card again');

  const idle = await standInChat({session: {id: 'chat2', status: 'idle'}});
  await draw({chat: idle.chat, entries: [tab('a', 1)], tabs: undefined});
  assert.equal(card(), null, 'another chat never inherits the picture');
});

test('the bar says the step the agent is on, as the transcript words it (pass 2, note 01)', async () => {
  browser.localStorage.clear();
  const running = await standInChat({session: {status: 'running'}, messages: [{role: 'user', content: 'Find their birthdays', timestamp: 1}]});
  const event = (seq: number, body: object): Frame => ({op: 'event', runId: 'r1', seq, event: body} as Frame);
  const update = (assistantMessageEvent: object) => ({type: 'message_update', assistantMessageEvent});
  await draw({chat: running.chat, entries: [tab('a', 1)], tabs: undefined});
  await act(async () => running.frames([event(1, {type: 'agent_start'}), event(2, {type: 'message_start', message: {role: 'assistant', content: [], timestamp: 2}}),
    event(3, update({type: 'toolcall_start', contentIndex: 0, id: 'c1', toolName: 'browser_act'})), event(4, update({type: 'toolcall_delta', contentIndex: 0, delta: '{"handle":"s1","actions":[{"type":"click","target":{"role":"link","name":"Kevin Jonas"}}]}'}))]));
  // The line holds a value a second before the next replaces it; the first step arrives after the view's first words.
  await act(async () => void (await new Promise(resolve => setTimeout(resolve, 1_100))));
  assert.equal(browser.document.querySelector('.live-view__label')?.textContent, 'Clicking on “Kevin Jonas”');
});

test('a docked live view updates transcript reserve properties on open, minimize and close', async () => {
  browser.localStorage.clear();
  const {AgentTabView} = (await vite.ssrLoadModule('/src/chat/agent-tabs/AgentTabView.tsx')) as typeof import('./AgentTabView.tsx');
  const react = await import('react');
  const {createRoot} = await import('react-dom/client');
  const transcript = browser.document.createElement('div');
  transcript.className = 'chat-frame__transcript';
  const overlay = browser.document.createElement('div');
  overlay.className = 'live-views';
  Object.defineProperty(transcript, 'clientWidth', {value: 1070, configurable: true});
  Object.defineProperty(overlay, 'clientWidth', {value: 1070, configurable: true});
  transcript.appendChild(overlay);
  browser.document.body.appendChild(transcript);
  const localRoot = createRoot(overlay as unknown as HTMLElement);
  try {
    const running = await standInChat({session: {status: 'running'}});
    await act(async () => localRoot.render(react.createElement(AgentTabView, {chat: running.chat, entries: [tab('a', 1)], tabs: undefined})));
    const el = overlay.querySelector('.live-view') as unknown as HTMLElement;
    assert.ok(el.hasAttribute('data-docked'));
    Object.defineProperty(el, 'offsetWidth', {value: 264, configurable: true});
    Object.defineProperty(el, 'offsetTop', {value: 8, configurable: true});
    Object.defineProperty(el, 'offsetHeight', {value: 190, configurable: true});
    // Re-trigger layout measurement via resize key (ArrowLeft changes width from 264 -> 280).
    Object.defineProperty(el, 'offsetWidth', {value: 280, configurable: true});
    const handle = overlay.querySelector('[role=separator]')!;
    await act(async () => { handle.dispatchEvent(new browser.KeyboardEvent('keydown', {key: 'ArrowLeft', bubbles: true})); });
    assert.equal(transcript.style.getPropertyValue('--aux-live-view-reserve'), '300px');
    assert.equal(transcript.style.getPropertyValue('--aux-live-view-top-reserve'), '');
    // Minimize -> releases horizontal reserve, reserves only top bar height.
    Object.defineProperty(el, 'offsetHeight', {value: 36, configurable: true});
    await act(async () => (overlay.querySelector('[aria-label="Minimize the live view"]') as unknown as HTMLButtonElement).click());
    assert.equal(transcript.style.getPropertyValue('--aux-live-view-reserve'), '');
    assert.equal(transcript.style.getPropertyValue('--aux-live-view-top-reserve'), '52px');
    // Close -> clears both reserves.
    await act(async () => (overlay.querySelector('[aria-label="Close the live view"]') as unknown as HTMLButtonElement).click());
    assert.equal(transcript.style.getPropertyValue('--aux-live-view-reserve'), '');
    assert.equal(transcript.style.getPropertyValue('--aux-live-view-top-reserve'), '');
  } finally {
    await act(async () => localRoot.unmount());
    transcript.remove();
  }
});

async function mountIsolated() {
  const {AgentTabView} = (await vite.ssrLoadModule('/src/chat/agent-tabs/AgentTabView.tsx')) as typeof import('./AgentTabView.tsx');
  const react = await import('react');
  const {createRoot} = await import('react-dom/client');
  const host = browser.document.createElement('div');
  browser.document.body.appendChild(host);
  const localRoot = createRoot(host as unknown as HTMLElement);
  return {
    render: (props: Parameters<typeof AgentTabView>[0]) => act(async () => localRoot.render(react.createElement(AgentTabView, props))),
    card: () => host.querySelector('.tab-view:not([hidden])'),
    more: () => host.querySelector('.tab-view__more'),
    dispose: async () => {
      await act(async () => localRoot.unmount());
      host.remove();
    },
  };
}

test('Issue 2: closing the agent tab clears LiveView PiP immediately and never resurrects a stale card on the next turn', async () => {
  browser.localStorage.clear();
  const mounted = await mountIsolated();
  try {
    const chat = await standInChat({session: {status: 'running'}});
    await mounted.render({chat: chat.chat, entries: [tab('cf', 1)], tabs: undefined});
    await act(async () => {});
    assert.equal(mounted.card()?.getAttribute('aria-label'), 'Working in cf.example');

    // Turn 1 finishes: card stays while the tab is still open.
    chat.setRecord({status: 'idle'});
    await act(async () => chat.chat.refresh());
    assert.equal(mounted.card()?.getAttribute('aria-label'), 'Worked in cf.example');

    // User closes the agent tab -> entries becomes [] -> LiveView PiP clears immediately!
    await mounted.render({chat: chat.chat, entries: [], tabs: undefined});
    await act(async () => {});
    assert.equal(mounted.card(), null, 'closing the only agent tab removes the LiveView PiP immediately');

    // Turn 2 starts with no open agent tabs -> must NOT resurrect the stale Cloudflare card!
    chat.setRecord({status: 'running'});
    await act(async () => chat.chat.refresh());
    await mounted.render({chat: chat.chat, entries: [], tabs: undefined});
    await act(async () => {});
    assert.equal(mounted.card(), null, 'starting a new turn never resurrects a closed tab in LiveView PiP');
  } finally {
    await mounted.dispose();
  }
});

test('Issue 2: closing the newest of two open agent tabs switches LiveView PiP smoothly to the remaining open tab', async () => {
  browser.localStorage.clear();
  const mounted = await mountIsolated();
  try {
    const chat = await standInChat({session: {status: 'running'}});
    await mounted.render({chat: chat.chat, entries: [tab('a', 1), tab('b', 2)], tabs: undefined});
    await act(async () => {});
    assert.equal(mounted.card()?.getAttribute('aria-label'), 'Working in b.example');
    assert.equal(mounted.more()?.textContent, '+1 more');

    // Turn ends while both tabs remain open, then user closes tab b.
    chat.setRecord({status: 'idle'});
    await act(async () => chat.chat.refresh());
    await mounted.render({chat: chat.chat, entries: [tab('a', 1)], tabs: undefined});
    await act(async () => {});
    assert.equal(mounted.card()?.getAttribute('aria-label'), 'Worked in a.example');
    assert.equal(mounted.more(), null);
  } finally {
    await mounted.dispose();
  }
});
