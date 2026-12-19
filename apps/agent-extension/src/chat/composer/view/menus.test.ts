import assert from 'node:assert/strict';
import path from 'node:path';
import {after, test} from 'node:test';
import {Window} from 'happy-dom';
import {createServer} from 'vite';
import {duplicateMenuKeys} from '../../../kit/menu-keys.ts';

const browser = new Window({url: 'http://localhost/'});
for (const name of ['window', 'document', 'navigator', 'HTMLElement', 'Element', 'Node', 'MutationObserver', 'ResizeObserver', 'getComputedStyle'] as const)
  Object.defineProperty(globalThis, name, {value: name === 'window' ? browser : browser[name as 'document'], configurable: true, writable: true});
Object.assign(globalThis, {IS_REACT_ACT_ENVIRONMENT: true});
const vite = await createServer({configFile: false, root: path.join(import.meta.dirname, '../../../..'), appType: 'custom', logLevel: 'error', server: {middlewareMode: true, hmr: false, ws: false}, optimizeDeps: {noDiscovery: true, include: []}});
const {AccessMenu, Menu, ModelMenu, PlusMenu, preloadMenuBodies} = await vite.ssrLoadModule('/src/chat/composer/view/Menus.tsx');
await preloadMenuBodies();
const {act, createElement} = await import('react');
const {createRoot} = await import('react-dom/client');
const root = createRoot(browser.document.body.appendChild(browser.document.createElement('div')) as unknown as HTMLElement);
after(async () => { await act(() => root.unmount()); await vite.close(); });

const labelOf = (element: Element | null | undefined) =>
  element ? [...element.childNodes].filter(node => !(node as Element).classList?.contains('kit-menu__shortcut')).map(node => node.textContent).join('').trim() : undefined;

const togglePopover = (element: {dispatchEvent(event: never): boolean}, newState: 'open' | 'closed') =>
  act(() => {
    element.dispatchEvent(Object.assign(new browser.Event('beforetoggle'), {oldState: newState === 'open' ? 'closed' : 'open', newState}) as never);
  });

const pressKey = (key: string, init: {metaKey?: boolean; ctrlKey?: boolean; altKey?: boolean; shiftKey?: boolean} = {}, target: Element = browser.document.body as unknown as Element) =>
  act(() => {
    target.dispatchEvent(new browser.KeyboardEvent('keydown', {key, bubbles: true, cancelable: true, ...init}) as unknown as Event);
  });

test('the access trigger names the access mode, as on New Tab, and Full access that still asks says so', async () => {
  for (const [mode, finalConfirm, expected] of [['read-only', false, 'Read only'], ['guard', true, 'Auto'], ['full-access', false, 'Full access'], ['full-access', true, 'Full accessAsk before acting']] as const) {
    await act(() => root.render(createElement(AccessMenu, {access: {mode, finalConfirm}, onChange() {}})));
    assert.equal(browser.document.querySelector('.composer-trigger--access')?.textContent?.trim(), expected);
  }
});

test('the access menu offers Plan mode only with a plan switch, and its switch turns it on', async () => {
  const opened = () => togglePopover(browser.document.querySelector('.kit-menu')!, 'open');
  const planRow = () => [...browser.document.querySelectorAll('.kit-menu__item')].find(row => labelOf(row as unknown as Element) === 'Plan mode');
  await act(() => root.render(createElement(AccessMenu, {access: {mode: 'guard', finalConfirm: true}, onChange() {}})));
  await opened();
  assert.equal(planRow(), undefined);
  const turned: boolean[] = [];
  await act(() => root.render(createElement(AccessMenu, {access: {mode: 'guard', finalConfirm: true}, plan: {isOn: false, onChange: (isOn: boolean) => turned.push(isOn)}, onChange() {}})));
  await opened();
  const toggle = planRow()!.querySelector('input[role="switch"]') as unknown as {checked: boolean; click(): void};
  assert.equal(toggle.checked, false);
  await act(() => toggle.click());
  assert.deepEqual(turned, [true]);
  await togglePopover(browser.document.querySelector('.kit-menu')!, 'closed');
});

test('the model menu offers every level a model takes, Off included, and fits a stale choice as the daemon does', async () => {
  const levelsOf = async (provider: string, thinkingLevel: string, availableThinkingLevels: string[]) => {
    const modelId = 'm', current = {provider, modelId, thinkingLevel, fastMode: false};
    await act(() => root.render(createElement(ModelMenu, {available: [{provider, id: modelId, name: 'M', availableThinkingLevels}], current, onChoose() {}})));
    const chip = browser.document.querySelector('.composer-trigger--model .composer-trigger__detail')?.textContent?.trim();
    await togglePopover(browser.document.querySelector('.kit-menu')!, 'open');
    const row = browser.document.querySelector('.kit-menu__effort .kit-menu__value')?.textContent?.trim();
    await togglePopover(browser.document.querySelector('.kit-menu--effort')!, 'open');
    const rows = [...browser.document.querySelectorAll('[aria-label="Reasoning"] [role="menuitemradio"]')].map(each => labelOf(each as unknown as Element));
    const checked = labelOf(browser.document.querySelector('[aria-label="Reasoning"] [aria-checked="true"]') as unknown as Element | null);
    assert.deepEqual(duplicateMenuKeys(browser.document.querySelector('.kit-menu--effort') as unknown as HTMLElement), []);
    await togglePopover(browser.document.querySelector('.kit-menu--effort')!, 'closed');
    await togglePopover(browser.document.querySelector('.kit-menu')!, 'closed');
    return {chip, row, rows, checked};
  };
  assert.deepEqual(await levelsOf('openai', 'off', ['off', 'minimal', 'low', 'medium', 'high']),
    {chip: 'Off', row: 'Off', rows: ['Off', 'Minimal', 'Low', 'Medium', 'High'], checked: 'Off'}, 'Off is a level like any other, for every provider');
  assert.deepEqual(await levelsOf('vercel-ai-gateway', 'off', ['minimal', 'low', 'high']),
    {chip: 'High', row: 'High', rows: ['Minimal', 'Low', 'High'], checked: 'High'}, 'a level the model lacks reads as High, which the daemon runs');
});

test('closing a nested provider popover leaves the parent model menu mounted', async () => {
  await act(() => root.render(createElement(Menu, {label: 'Model'}, createElement('div', {id: 'provider', popover: 'auto'}, 'Models'))));
  const menu = browser.document.querySelector('.kit-menu')!;
  await togglePopover(menu, 'open');
  const provider = browser.document.getElementById('provider')!;
  assert.equal(provider.textContent, 'Models');
  await togglePopover(provider, 'open');
  await togglePopover(provider, 'closed');
  assert.equal(browser.document.getElementById('provider'), provider);
  assert.equal(browser.document.querySelector('button')!.getAttribute('aria-expanded'), 'true');
  await togglePopover(menu, 'closed');
  assert.equal(browser.document.getElementById('provider'), null);
});

test('AccessMenu single-letter shortcuts trigger modes and switches, expose a11y metadata, ignore modifiers, and have no duplicates', async () => {
  const changes: unknown[] = [];
  const plans: boolean[] = [];
  const onChange = (next: unknown) => void changes.push(next);
  await act(() => root.render(createElement(AccessMenu, {
    access: {mode: 'guard', finalConfirm: true},
    plan: {isOn: false, onChange: (isOn: boolean) => plans.push(isOn)},
    onChange,
  })));
  const menu = browser.document.querySelector('.kit-menu') as unknown as HTMLElement;
  await togglePopover(menu, 'open');
  assert.deepEqual(duplicateMenuKeys(menu), []);
  for (const item of menu.querySelectorAll('.kit-menu__item[data-menu-key]')) {
    const key = item.getAttribute('data-menu-key')!;
    assert.equal(item.getAttribute('aria-keyshortcuts'), key);
    const hint = item.querySelector('.kit-menu__shortcut');
    assert.equal(hint?.getAttribute('aria-hidden'), 'true');
    assert.equal(hint?.textContent, key.toUpperCase());
  }

  // Modifier combos must never trigger shortcuts.
  await pressKey('r', {metaKey: true});
  await pressKey('f', {ctrlKey: true});
  assert.deepEqual(changes, []);

  // Mouse-opened menu (focus on body) still handles single-letter shortcuts.
  await pressKey('r');
  await pressKey('F', {shiftKey: true});
  await pressKey('p');
  assert.deepEqual(changes.map(entry => (entry as {mode: string}).mode), ['read-only', 'full-access']);
  assert.deepEqual(plans, [true]);

  // Final confirm is enabled in guard mode: pressing 'c' toggles it.
  await pressKey('c');
  assert.deepEqual(changes.at(-1), {mode: 'guard', finalConfirm: false});

  // In read-only mode, Final confirm is locked/disabled: pressing 'c' must not fire it.
  await act(() => root.render(createElement(AccessMenu, {
    access: {mode: 'read-only', finalConfirm: false},
    plan: {isOn: false, onChange: (isOn: boolean) => plans.push(isOn)},
    onChange,
  })));
  await pressKey('c');
  assert.equal(changes.length, 3);
  await togglePopover(menu, 'closed');
});

test('ModelMenu and Effort submenu scope single-letter shortcuts to the innermost open popover and ignore search input typing', async () => {
  let settingsOpens = 0;
  const efforts: string[] = [];
  const available = [
    {provider: 'openai', id: 'gpt-6.1-sol', name: 'GPT-6.1 Sol', availableThinkingLevels: ['off', 'minimal', 'low', 'medium', 'high', 'xhigh'], supportsFastMode: true},
    {provider: 'anthropic', id: 'claude-opus-5-5', name: 'Claude Opus 5.5', availableThinkingLevels: ['low', 'high']},
  ];
  await act(() => root.render(createElement(ModelMenu, {
    available,
    current: {provider: 'openai', modelId: 'gpt-6.1-sol', thinkingLevel: 'high', fastMode: false},
    compare: {chosen: undefined, onChange() {}},
    onChoose() {},
    onEffort: (next: {thinkingLevel?: string}) => efforts.push(next.thinkingLevel ?? 'fast'),
    onSettings: () => void settingsOpens++,
  })));
  const parent = browser.document.querySelector('.kit-menu--model') as unknown as HTMLElement;
  await togglePopover(parent, 'open');
  assert.deepEqual(duplicateMenuKeys(parent), []);

  // Typing 's' in the search input must never trigger Settings.
  const search = parent.querySelector('input[type="search"]') as unknown as HTMLInputElement;
  search.focus();
  await pressKey('s', {}, search as unknown as Element);
  assert.equal(settingsOpens, 0);
  search.blur();

  // Open Effort submenu: pressing 's' must NOT trigger parent Settings, while 'l' chooses Low!
  const effortMenu = parent.querySelector('.kit-menu--effort') as unknown as HTMLElement;
  await togglePopover(effortMenu, 'open');
  assert.deepEqual(duplicateMenuKeys(effortMenu), []);
  await pressKey('s');
  assert.equal(settingsOpens, 0, 'parent menu shortcut must not fire while Effort submenu is open');
  await pressKey('l');
  assert.deepEqual(efforts, ['low']);

  // Close Effort submenu -> parent menu resumes, so 's' now triggers Settings!
  await togglePopover(effortMenu, 'closed');
  await pressKey('s');
  assert.equal(settingsOpens, 1);
  await togglePopover(parent, 'closed');
});

test('PlusMenu single-letter shortcuts open sub-panes, respect Project search input focus, and have no collisions', async () => {
  let recorded = 0, savedPrompts = 0, followed = 0;
  await act(() => root.render(createElement(PlusMenu, {
    choices: {
      incognito: {isOn: false, canChange: true, onChange() {}},
      pickFolder: async () => ({status: 'cancelled'}),
      recordClip: () => void recorded++,
      prompts: {save() {}, show: () => void savedPrompts++},
      mcp: {servers: [{name: 'github', on: true}], isOwn: true, inProject: false, isSaving: false, onChange() {}, onFollow: () => void followed++},
    },
    isStreaming: false,
    project: {projects: [{id: 'p1', name: 'Atlas'}], current: null, picker: {opened: 0, create() {}, onChosen() {}}, onChoose() {}},
    workIn() {},
    onFiles() {},
    onFolder() {},
  })));
  const menu = browser.document.querySelector('.kit-menu') as unknown as HTMLElement;
  await togglePopover(menu, 'open');
  assert.deepEqual(duplicateMenuKeys(menu), []);

  // Press 'm' -> opens MCP sub-pane; pressing 'r' inside MCP sub-pane triggers Turn all servers on (NOT parent Record clip!).
  await pressKey('m');
  assert.deepEqual(duplicateMenuKeys(menu), []);
  await pressKey('r');
  assert.deepEqual([followed, recorded], [1, 0]);

  // Press 'b' -> returns to main PlusMenu; pressing 'r' now triggers Record clip!
  await pressKey('b');
  await pressKey('r');
  assert.equal(recorded, 1);

  // Press 'p' -> opens Project picker where search input auto-focuses; typing 'b' must NOT leave the pane!
  await pressKey('p');
  const projectSearch = menu.querySelector('input[role="combobox"]') as unknown as HTMLInputElement;
  assert.ok(projectSearch);
  assert.equal(browser.document.activeElement, projectSearch);
  await pressKey('b', {}, projectSearch as unknown as Element);
  assert.ok(menu.querySelector('input[role="combobox"]'), 'pressing b in focused Project search input stays in picker');

  // Blur search input -> 'b' goes back, 'v' triggers Saved prompts.
  projectSearch.blur();
  await pressKey('b');
  await pressKey('v');
  assert.equal(savedPrompts, 1);
  await togglePopover(menu, 'closed');
});
