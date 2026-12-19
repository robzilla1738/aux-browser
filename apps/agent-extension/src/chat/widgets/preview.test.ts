// Exercise the chat controls with a local daemon double and Vite's in-process TSX loader.
import assert from 'node:assert/strict';
import path from 'node:path';
import {test} from 'node:test';
import {Window} from 'happy-dom';
import type {Widget} from '../../../../shared/widgets.ts';
import type {Daemon} from '../../platform/daemon.ts';
import type {Chat} from '../session/store.ts';

test('a widget in a reply pins to either surface, opens the editor and offers an editable draft', async () => {
  const browser = new Window({url: 'http://localhost/'});
  for (const name of ['window', 'document', 'navigator', 'localStorage', 'HTMLElement', 'Element', 'Node', 'MutationObserver', 'getComputedStyle', 'matchMedia']) {
    Object.defineProperty(globalThis, name, {value: name === 'window' ? browser : browser[name as 'document'], configurable: true, writable: true});
  }
  Object.assign(globalThis, {IS_REACT_ACT_ENVIRONMENT: true});
  const {createServer} = await import('vite');
  const loader = await createServer({
    configFile: false, root: path.join(import.meta.dirname, '../../..'), appType: 'custom', logLevel: 'error',
    server: {middlewareMode: true, hmr: false, ws: false}, optimizeDeps: {noDiscovery: true, include: []},
  });
  const {act, createElement} = await import('react');
  const {createRoot} = await import('react-dom/client');
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  try {
    await loader.ssrLoadModule('/src/chat/view/MarkdownRenderer.tsx');
    await loader.ssrLoadModule('/src/chat/widgets/WidgetResults.tsx');
    const {RunRow} = await loader.ssrLoadModule('/src/chat/view/Run.tsx') as typeof import('../view/Run.tsx');
    const {ChatQoLContext} = await loader.ssrLoadModule('/src/chat/composer/qol-context.ts') as typeof import('../composer/qol-context.ts');
    const {McpAppChat} = await loader.ssrLoadModule('/src/chat/mcp/mcp-context.ts') as typeof import('../mcp/mcp-context.ts');
    let widget: Widget = {
      id: 'a/b', revision: 1, title: 'Remaining tasks', kind: 'metric', pins: {mini: false, home: false}, size: 'medium',
      source: {kind: 'agent'}, intervalMinutes: 0, updatedAt: 1, data: 42,
    };
    const saves: unknown[] = [];
    let enabled = false;
    const daemon = {
      binding: async () => ({accountId: 9}),
      query: async (method: string) => method === 'widgets.state' ? {values: {}, version: 0} : {enabled, widgets: [widget]},
      mutate: async (method: string, input: {surface: 'home' | 'mini'; pinned: boolean}) => {
        if (method === 'widgets.enable') {
          assert.deepEqual(input, {enabled: true, accountId: 9});
          enabled = true;
          return {enabled, widgets: [widget]};
        }
        saves.push({method, input});
        widget = {...widget, pins: {...widget.pins, [input.surface]: input.pinned}, revision: widget.revision + 1};
        return widget;
      },
    } as unknown as Daemon;
    let draft = 'Existing draft', route = '';
    const chat = {composer: {get: () => ({input: {text: draft}})}, typed: (text: string) => {draft = text;}} as unknown as Chat;
    await act(async () => {
      root.render(createElement(ChatQoLContext, {value: {daemon, openSettings: path => {route = path;}}},
        createElement(McpAppChat, {value: chat}, createElement(RunRow, {row: {
          type: 'assistant-activity', key: 'run', runId: 'r1', timestamp: 1, isStreaming: false, sources: {},
          items: [{kind: 'content', key: 'answer', text: 'You have 42 tasks remaining.'}], widgets: [{id: widget.id, title: widget.title}],
        }}))));
    });
    assert.match(host.textContent, /Remaining tasks/);
    const click = async (label: string) => {
      const button = [...host.querySelectorAll('button')].find(b => b.textContent === label || b.getAttribute('aria-label') === label);
      assert.ok(button, label);
      await act(async () => button.click());
      return button;
    };
    assert.equal(enabled, false);
    await click('Show widgets');
    assert.equal(enabled, true);
    assert.equal((await click('Pin to New Tab')).getAttribute('aria-pressed'), 'true');
    await click('Pin to Mini');
    assert.deepEqual(widget.pins, {home: true, mini: true});
    await click('Unpin from New Tab');
    assert.deepEqual(widget.pins, {home: false, mini: true});
    assert.equal(saves.length, 3);
    assert.deepEqual(saves[2], {method: 'widgets.pin', input: {
      accountId: 9, id: widget.id, surface: 'home', pinned: false,
    }});
    await click('Edit');
    assert.equal(route, 'experiments/widgets?edit=a%2Fb');
    const makeWidget = 'button[aria-label="Turn into a widget"]';
    assert.ok(host.querySelector(makeWidget));
    assert.equal((await click('Message details')).getAttribute('aria-expanded'), 'true');
    await click('Turn into a widget');
    assert.equal((await click('Message details')).getAttribute('aria-expanded'), 'false');
    assert.ok(host.querySelector(makeWidget));
    assert.match(draft, /^Existing draft\n\n.*You have 42 tasks remaining\./);

    const {previewStore} = await loader.ssrLoadModule('/src/chat/widgets/preview-store.ts') as typeof import('./preview-store.ts');
    const data = JSON.stringify([{sender: 'North', subject: 'Weekly update', snippet: 'Details inside', time: '8 AM', unread: true}]);
    widget = {...widget, kind: 'list', data, summary: data};
    await act(async () => previewStore(daemon).reload());
    assert.equal(host.querySelector('.widget-message b')?.textContent, 'North');
    assert.ok(host.querySelector('.widget-message[data-unread="true"]'));
    assert.doesNotMatch(host.textContent, /"sender"|Details inside/);
    await click('Show more');
    assert.match(host.textContent, /Details inside/);
    assert.doesNotMatch(host.textContent, /"sender"/);
    widget = {...widget, kind: 'custom', html: '<b>Inbox</b>', summary: JSON.stringify({items: JSON.parse(data)})};
    await act(async () => previewStore(daemon).reload());
    assert.ok(host.querySelector('iframe.widget-frame'));
    assert.doesNotMatch(host.textContent, /"sender"|"items"/);
  } finally {
    await act(async () => root.unmount());
    await loader.close();
    await browser.happyDOM.close();
  }
});
