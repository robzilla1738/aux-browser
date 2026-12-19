// ChatMenu & RowMenu single-letter shortcuts: mouse-opened dispatch, a11y attributes, zero collisions across all optional actions.
import assert from 'node:assert/strict';
import path from 'node:path';
import {after, test} from 'node:test';
import {Window} from 'happy-dom';
import {createServer} from 'vite';
import {duplicateActionKeys, duplicateMenuKeys} from '../kit/menu-keys.ts';

const browser = new Window({url: 'http://localhost/'});
for (const name of ['window', 'document', 'localStorage', 'navigator', 'HTMLElement', 'Element', 'Node', 'MutationObserver', 'ResizeObserver', 'getComputedStyle', 'HTMLDialogElement'] as const)
  Object.defineProperty(globalThis, name, {value: name === 'window' ? browser : browser[name as 'document'], configurable: true, writable: true});
Object.assign(globalThis, {IS_REACT_ACT_ENVIRONMENT: true});

const vite = await createServer({configFile: false, root: path.join(import.meta.dirname, '../..'), appType: 'custom', logLevel: 'error', server: {middlewareMode: true, hmr: false, ws: false}, optimizeDeps: {noDiscovery: true, include: []}});
const {useChatMenu, CHAT_MENU_WIDTH} = (await vite.ssrLoadModule('/src/app/ChatMenu.tsx')) as typeof import('./ChatMenu.tsx');
const {RowMenu} = (await vite.ssrLoadModule('/src/settings/kit/Kit.tsx')) as typeof import('../settings/kit/Kit.tsx');
const {act, createElement} = await import('react');
const {createRoot} = await import('react-dom/client');
const host = browser.document.body.appendChild(browser.document.createElement('div')) as unknown as HTMLElement;
const root = createRoot(host);
after(async () => { await act(() => root.unmount()); await vite.close(); });

const settled = () => act(async () => void (await new Promise(resolve => setTimeout(resolve, 15))));

test('ChatMenu exposes collision-free single-letter shortcuts across every optional action and dispatches on key press', async () => {
  const calls: [string, unknown][] = [];
  let selected = 0;
  let changed = 0;
  const env = {
    accountId: '4',
    daemon: {
      query: async (procedure: string) => {
        if (procedure === 'chats.handoffTargets') return {targets: [{id: 'h1', kind: 'paired-host', name: 'Studio', available: true}]};
        if (procedure === 'sessions.chatFolder') return null;
        return [];
      },
      mutate: async (procedure: string, input: unknown) => {
        calls.push([procedure, input]);
        return {};
      },
    },
    toaster: {show() { return 0; }},
    copy: async () => {},
  } as unknown as Parameters<typeof useChatMenu>[0];

  const chat = {
    id: 'c1',
    title: 'Design shortcuts',
    updatedAt: '2026-12-10T12:00:00Z',
    unread: false,
    pinned: false,
    groupId: 'g1',
    groupName: 'UI',
    projectId: 'p1',
    model: {provider: 'claude-code'},
  } as Parameters<typeof useChatMenu>[1];

  let latestActions: ReturnType<typeof useChatMenu>['actions'] = [];
  function Harness() {
    const menu = useChatMenu(env, chat, () => void changed++, {
      withReadState: true,
      onSelect: () => void selected++,
      hasTerminal: true,
      compilePreview: {eligible: true, draft: {name: 'Run', steps: []}} as never,
    });
    latestActions = menu.actions;
    return createElement('div', null, createElement(RowMenu, {label: menu.label, width: CHAT_MENU_WIDTH, actions: menu.actions}), menu.dialogs);
  }

  await act(async () => root.render(createElement(Harness)));
  await settled();

  assert.deepEqual(duplicateActionKeys(latestActions), [], 'ChatMenu must never assign duplicate shortcut letters across all optional items');

  const menuEl = browser.document.querySelector('.kit-menu') as unknown as HTMLElement;
  const openMenu = () => act(() => void menuEl.dispatchEvent(Object.assign(new browser.Event('beforetoggle'), {oldState: 'closed', newState: 'open'}) as unknown as Event));
  const closeMenu = () => act(() => void menuEl.dispatchEvent(Object.assign(new browser.Event('beforetoggle'), {oldState: 'open', newState: 'closed'}) as unknown as Event));

  await openMenu();
  assert.deepEqual(duplicateMenuKeys(menuEl), []);

  // Verify expected keybindings & accessibility hooks on core ChatMenu items.
  for (const [key, expectedLabel] of [['p', 'Pin'], ['u', 'Mark as unread'], ['r', 'Rename'], ['a', 'Archive'], ['d', 'Delete'], ['x', 'Select'], ['t', 'Continue in Terminal'], ['o', 'Open in Claude Code'], ['f', 'Compile to Fast Action']] as const) {
    const item = menuEl.querySelector(`.kit-menu__item[data-menu-key="${key}"]`);
    assert.ok(item, `expected shortcut "${key}" (${expectedLabel})`);
    assert.equal(item.getAttribute('aria-keyshortcuts'), key);
    const kbd = item.querySelector('kbd.kit-menu__shortcut');
    assert.equal(kbd?.getAttribute('aria-hidden'), 'true');
    assert.equal(kbd?.textContent, key.toUpperCase());
    assert.ok(item.textContent?.startsWith(expectedLabel), `expected "${key}" to map to "${expectedLabel}"`);
  }

  // Modifier shortcut ⌘P must not trigger Pin.
  await act(() => void browser.document.body.dispatchEvent(new browser.KeyboardEvent('keydown', {key: 'p', metaKey: true, bubbles: true, cancelable: true})));
  assert.equal(calls.length, 0);

  // Pressing 'p' pins the chat, 'u' marks unread, 'x' starts selection, 'a' archives.
  await act(() => void browser.document.body.dispatchEvent(new browser.KeyboardEvent('keydown', {key: 'p', bubbles: true, cancelable: true})));
  await settled();
  assert.deepEqual(calls.at(-1), ['sessions.update', {accountId: 4, sessionId: 'c1', pinned: true}]);

  await act(() => void browser.document.body.dispatchEvent(new browser.KeyboardEvent('keydown', {key: 'u', bubbles: true, cancelable: true})));
  await settled();
  assert.deepEqual(calls.at(-1), ['sessions.markUnread', {accountId: 4, sessionId: 'c1'}]);

  await act(() => void browser.document.body.dispatchEvent(new browser.KeyboardEvent('keydown', {key: 'x', bubbles: true, cancelable: true})));
  assert.equal(selected, 1);

  await act(() => void browser.document.body.dispatchEvent(new browser.KeyboardEvent('keydown', {key: 'a', bubbles: true, cancelable: true})));
  await settled();
  assert.deepEqual(calls.at(-1), ['sessions.archive', {accountId: 4, sessionId: 'c1'}]);

  // Pressing 'r' opens Rename dialog cleanly with defaultPrevented=true so 'r' never leaks into the auto-focused input.
  const renameEvent = new browser.KeyboardEvent('keydown', {key: 'r', bubbles: true, cancelable: true});
  await act(() => void browser.document.body.dispatchEvent(renameEvent));
  await settled();
  assert.equal(renameEvent.defaultPrevented, true);
  assert.equal(browser.document.querySelector('dialog[open] h2')?.textContent, 'Rename chat');
  assert.equal((browser.document.querySelector('dialog[open] input') as unknown as HTMLInputElement | null)?.value, 'Design shortcuts');

  await closeMenu();
  assert.ok(changed >= 3);
});

test('Developers and open chats follow the same tool visibility setting, including changes in another tab', async () => {
  const {ToolVisibilitySetting} = await vite.ssrLoadModule('/src/settings/pages/ToolVisibilitySetting.tsx') as typeof import('../settings/pages/ToolVisibilitySetting.tsx');
  const {setVisibilityMode, useVisibilityMode} = await vite.ssrLoadModule('/src/chat/frame/tool-visibility.ts') as typeof import('../chat/frame/tool-visibility.ts');
  function Consumer() {
    return createElement('output', null, useVisibilityMode());
  }
  const key = 'aux.chat.visibility-mode.v1';
  localStorage.setItem(key, 'hide-successful');
  await act(() => root.render(createElement('div', null, createElement(ToolVisibilitySetting), createElement(Consumer))));
  const setting = host.querySelector<HTMLSelectElement>('select[aria-label="Tool visibility"]')!;
  assert.equal(setting.value, 'string:hide-successful');
  await act(() => setVisibilityMode('zen'));
  assert.equal(setting.value, 'string:zen');
  await act(() => {
    setting.value = 'string:hide-all';
    setting.dispatchEvent(new browser.Event('change', {bubbles: true}) as unknown as Event);
  });
  assert.equal(host.querySelector('output')?.textContent, 'hide-all');
  assert.equal(localStorage.getItem(key), 'hide-all');
  await act(() => {
    localStorage.setItem(key, 'invalid');
    browser.dispatchEvent(new browser.Event('storage'));
  });
  assert.equal(setting.value, 'string:show-all');
  assert.equal(host.querySelector('output')?.textContent, 'show-all');
});
