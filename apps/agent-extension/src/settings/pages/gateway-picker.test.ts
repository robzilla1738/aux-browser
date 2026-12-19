// The model picker against the daemon's required provider/account boundary, through its real React handlers.
import assert from 'node:assert/strict';
import path from 'node:path';
import {after, test} from 'node:test';
import {Window} from 'happy-dom';
import {createServer} from 'vite';
import type {Connecting} from './Connect.tsx';

const browser = new Window({url: 'http://localhost/'});
for (const name of ['window', 'document', 'navigator', 'HTMLElement', 'Element', 'Node', 'MutationObserver', 'getComputedStyle', 'requestAnimationFrame', 'cancelAnimationFrame'] as const)
  Object.defineProperty(globalThis, name, {value: name === 'window' ? browser : browser[name as 'document'], configurable: true, writable: true});
Object.assign(globalThis, {IS_REACT_ACT_ENVIRONMENT: true, ResizeObserver: class {observe() {} disconnect() {}}});
const vite = await createServer({configFile: false, root: path.join(import.meta.dirname, '../../..'), appType: 'custom', logLevel: 'error',
  server: {middlewareMode: true, hmr: false, ws: false}, optimizeDeps: {noDiscovery: true, include: []}});
const {GatewayPicker} = await vite.ssrLoadModule('/src/settings/pages/Connect.tsx') as typeof import('./Connect.tsx');
const {act, createElement} = await import('react'), {createRoot} = await import('react-dom/client');
after(() => vite.close());

for (const providerId of ['vercel-ai-gateway', 'cloudflare-ai-gateway']) {
  test(`the picker lists, searches and saves models for ${providerId}`, async () => {
    const calls: {name: string; input: unknown}[] = [];
    let saved = 0;
    const env = {daemon: {binding: async () => ({accountId: 7}), query: async (name: string, input: unknown) => {
      calls.push({name, input});
      return name.includes('search') ? [{id: 'example/new-chat', name: 'New Chat'}] : [];
    }, mutate: async (name: string, input: unknown) => {calls.push({name, input});}}, toaster: {show: () => {}}} as unknown as Connecting;
    const container = browser.document.createElement('div');
    browser.document.body.appendChild(container);
    const root = createRoot(container as unknown as HTMLElement);
    try {
      await act(async () => root.render(createElement(GatewayPicker, {env, providerId, onClose() {}, onSaved: () => saved++})));
      await act(async () => {await new Promise(resolve => setTimeout(resolve, 300));});
      const choice = browser.document.querySelector<import('happy-dom').HTMLElement>('[role="menuitemcheckbox"]');
      assert.ok(choice, 'the search result is selectable');
      await act(async () => {choice.click();});
      assert.deepEqual(calls, [
        {name: 'models.listAiGatewayModelIds', input: {accountId: 7, providerId}},
        {name: 'models.searchAiGatewayModels', input: {accountId: 7, providerId, query: ''}},
        {name: 'models.setAiGatewayModelIds', input: {accountId: 7, providerId, modelIds: ['example/new-chat']}},
      ]);
      assert.equal(choice.getAttribute('aria-checked'), 'true');
      assert.equal(saved, 1);
    } finally {act(() => root.unmount()); container.remove();}
  });
}
