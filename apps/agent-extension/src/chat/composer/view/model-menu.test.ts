import assert from 'node:assert/strict';
import path from 'node:path';
import {after, test} from 'node:test';
import {Window} from 'happy-dom';
import type {ViteDevServer} from 'vite';

const browser = new Window({url: 'http://localhost/'});
for (const name of ['window', 'document', 'navigator', 'HTMLElement', 'Element', 'Node', 'getComputedStyle', 'localStorage', 'CSS'] as const)
  Object.defineProperty(globalThis, name, {value: name === 'window' ? browser : browser[name as 'document'], configurable: true, writable: true});
Object.assign(globalThis, {IS_REACT_ACT_ENVIRONMENT: true});

const REPLY = [
  {id: 'claude-opus-5-5', name: 'Claude Opus 5.5', shortName: 'Opus 5.5', provider: 'claude-code', reasoning: true, contextWindow: 400_000, maxTokens: 64_000, availableThinkingLevels: ['off', 'low', 'medium', 'high', 'xhigh'], supportsFastMode: true, supportsVision: true, isCustom: false},
  {id: 'gpt-6.1-sol', name: 'GPT-6.1 Sol', provider: 'openai', reasoning: true, contextWindow: 272_000, maxTokens: 128_000, availableThinkingLevels: ['minimal', 'low', 'medium', 'high'], supportsFastMode: false, supportsVision: true, isCustom: false},
  {id: 'gpt-6.1-sol-fast', name: 'GPT-6.1 Sol Fast', provider: 'openai', availableThinkingLevels: ['low', 'high'], supportsFastMode: true, supportsVision: false, diagnostics: [{type: 'model_fast_mode', details: {status: 'off'}}]},
  {id: 'pine', name: 'Pine 4', provider: 'local-cli', reasoning: false, contextWindow: 32_000, maxTokens: 8_000, availableThinkingLevels: ['off'], supportsFastMode: false, supportsVision: false, isCustom: true},
];

let vite: ViteDevServer;
let html: (current: {provider: string; modelId: string}, needsImages?: boolean, fastMode?: boolean) => Promise<string>;
let unmount = () => {};
let windowMenu: (current: {provider: string; modelId: string}, chosen: unknown[]) => Promise<void>;
const {act} = await import('react');
let runtimeMenu: (current: {provider: string; modelId: string}, options: Record<string, unknown>, patches: unknown[], chosen: unknown[]) => Promise<void>;
const TIERED = [...REPLY, {id: 'gpt-6.2', name: 'GPT-6.2', provider: 'openai', availableThinkingLevels: ['low', 'high'], supportsFastMode: true, availableServiceTiers: ['auto', 'priority', 'flex'] as const}];

// Set up as the file loads: node:test counts a top-level before() against the first test's timeout.
{
  const {createServer} = await import('vite');
  vite = await createServer({configFile: false, root: path.join(import.meta.dirname, '../../../..'), appType: 'custom', logLevel: 'error', server: {middlewareMode: true, hmr: false, ws: false}, optimizeDeps: {noDiscovery: true, include: []}});
  const {ModelMenu, MenuSurfaceContext, preloadMenuBodies} = (await vite.ssrLoadModule('/src/chat/composer/view/Menus.tsx')) as typeof import('./Menus.tsx');
  await preloadMenuBodies();
  const react = await import('react');
  const {createRoot} = await import('react-dom/client');
  const root = createRoot(browser.document.body.appendChild(browser.document.createElement('div')) as unknown as HTMLElement);
  unmount = () => react.act(() => root.unmount());
  html = async (current, needsImages = false, fastMode = false) => {
    const choice = {...current, thinkingLevel: 'high', fastMode};
    await react.act(async () => root.render(react.createElement(ModelMenu, {available: REPLY, current: choice, needsImages, onChoose() {}})));
    // A menu mounts its contents as it opens (Menus.tsx): open it, as the browser would.
    await react.act(async () => browser.document.querySelectorAll('.kit-menu[popover]').forEach(menu => menu.dispatchEvent(Object.assign(new browser.Event('beforetoggle'), {newState: 'open'}))));
    const chip = browser.document.querySelector('button.composer-trigger--model')!;
    const mirror = browser.document.querySelector('.kit-menu__toggle > .composer-trigger--model')!;
    assert.equal(mirror.textContent, chip.textContent);
    assert.equal(mirror.closest('button')?.getAttribute('aria-label'), 'Close');
    return [...chip.querySelectorAll('.composer-trigger__label, .composer-trigger__detail')].map(label => label.textContent).join(' | ');
  };
  // The mini popup's: the menu drawn in its window, here inline in a box of its own.
  const boxElement = browser.document.createElement('div');
  boxElement.id = 'window-box';
  browser.document.body.appendChild(boxElement);
  const box = createRoot(boxElement as unknown as HTMLElement);
  const surface = ({isOpen, children}: {isOpen: boolean; children: unknown}) => (isOpen ? react.createElement('div', {className: 'menu-window'}, children as never) : null);
  windowMenu = async (current, chosen) => {
    const choice = {...current, thinkingLevel: 'high', fastMode: false};
    await react.act(async () => box.render(react.createElement(MenuSurfaceContext, {value: surface as never}, react.createElement(ModelMenu, {available: REPLY, current: choice, onChoose: model => void chosen.push(model)}))));
  };
  runtimeMenu = async (current, options, patches, chosen) => {
    const choice = {...current, thinkingLevel: 'high', fastMode: false};
    await react.act(async () => root.render(react.createElement(ModelMenu, {available: TIERED, current: choice, runtimeOptions: options, onRuntimeOptions: patch => void patches.push(patch), onChoose: model => void chosen.push(model)})));
    // The menu, then its side menus once they are drawn.
    for (let pass = 0; pass < 2; pass++)
      await react.act(async () => browser.document.querySelectorAll('.kit-menu[popover]').forEach(menu => menu.dispatchEvent(Object.assign(new browser.Event('beforetoggle'), {newState: 'open'}))));
  };
}
after(() => (unmount(), vite.close()));

test('the model chip draws over the real reply: the short name, then its effort in the same chip, none for a model with one', async () => {
  assert.equal(await html({provider: 'claude-code', modelId: 'claude-opus-5-5'}), 'Opus 5.5 | High');
  assert.equal(await html({provider: 'local-cli', modelId: 'pine'}), 'Pine 4');
  assert.deepEqual([...browser.document.querySelectorAll('.kit-menu__provider')].map(row => row.textContent), ['Claude', 'local-cli', 'OpenAI']);
});

test('the model chip indicates selected Fast mode with an accessible lightning icon', async () => {
  const active = {provider: 'claude-code', modelId: 'claude-opus-5-5'};
  const icon = () => browser.document.querySelector('.composer-trigger--model svg[aria-label="Fast mode"]');
  await html(active, false, true);
  assert.ok(icon()?.classList.contains('lucide-zap'));
  await html(active);
  assert.equal(icon(), null);
  await html({provider: 'openai', modelId: 'gpt-6.1-sol'}, false, true);
  assert.equal(icon(), null);
});

test('fast mode the daemon says is off cannot be chosen, and says why; a host sending pictures offers only models that take them', async () => {
  await html({provider: 'openai', modelId: 'gpt-6.1-sol-fast'});
  const row = [...browser.document.querySelectorAll('label.kit-menu__item')].find(label => label.textContent?.startsWith('Fast mode'))!;
  const fast = row.querySelector('[role="switch"]') as unknown as HTMLInputElement;
  assert.deepEqual([fast.disabled, row.getAttribute('title')?.includes('unavailable for this model right now')], [true, true]);
  await html({provider: 'claude-code', modelId: 'claude-opus-5-5'}, true);
  const {act} = await import('react');
  await act(async () => browser.document.querySelectorAll('.kit-menu--side').forEach(menu => menu.dispatchEvent(Object.assign(new browser.Event('beforetoggle'), {newState: 'open'}))));
  assert.deepEqual([...browser.document.querySelectorAll('.kit-menu__item[aria-current]')].map(item => item.textContent), ['Claude Opus 5.5', 'GPT-6.1 Sol']);
});

test("in the mini popup's window the model menu is the composer's: search, then providers, then a provider's models in a pane with a way back", async () => {
  const chosen: unknown[] = [];
  await windowMenu({provider: 'openai', modelId: 'gpt-6.1-sol'}, chosen);
  const {act} = await import('react');
  const click = (element: unknown, detail = 1) => act(async () => void (element as EventTarget).dispatchEvent(new browser.MouseEvent('click', {bubbles: true, detail}) as unknown as Event));
  await click(browser.document.querySelector('#window-box .composer-trigger--model'));
  const window = () => browser.document.querySelector('.menu-window')!;
  assert.deepEqual([!!window().querySelector('input[type="search"]'), window().querySelector('.kit-menu--side'), [...window().querySelectorAll('.kit-menu__provider')].map(row => row.textContent)], [true, null, ['Claude', 'local-cli', 'OpenAI']]);
  await click(window().querySelector('[data-provider="openai"]'));
  assert.deepEqual([window().querySelector('[role="group"]')?.getAttribute('aria-label'), [...window().querySelectorAll('.kit-menu__row > button:first-child')].map(row => [row.textContent, row.getAttribute('aria-current')]), !!window().querySelector('[aria-label="Add to favorites"]')], ['OpenAI', [['GPT-6.1 Sol', 'true'], ['GPT-6.1 Sol Fast', 'false']], true]);
  await click(window().querySelector('[aria-label="All providers"]'));
  assert.equal(window().querySelectorAll('.kit-menu__provider').length, 3, 'All providers goes back to the list');
  const rows = () => [...window().querySelectorAll('.kit-menu__provider')] as unknown as HTMLElement[];
  rows()[0]!.focus();
  await act(async () => void (window().querySelector('.kit-menu__list') as unknown as EventTarget).dispatchEvent(new browser.KeyboardEvent('keydown', {key: 'ArrowDown', bubbles: true, cancelable: true}) as never));
  assert.equal(browser.document.activeElement, rows()[0]);
  await click(window().querySelector('[data-provider="claude-code"]'));
  await click(window().querySelector('.kit-menu__row > button'));
  assert.deepEqual(chosen.map(model => (model as {provider: string; modelId: string}).modelId), ['claude-opus-5-5']);
});

test('a narrow model picker keeps providers and model actions in one pane and supports keyboard return', async () => {
  const {act} = await import('react');
  await act(() => browser.happyDOM.setWindowSize({width: 320, height: 480}));
  await html({provider: 'openai', modelId: 'gpt-6.1-sol'});
  const menu = browser.document.querySelector('.kit-menu--model')!;
  assert.equal(menu.querySelector('.kit-menu--side'), null);
  const provider = menu.querySelector('[data-provider="openai"]')!;
  await act(() => provider.dispatchEvent(new browser.KeyboardEvent('keydown', {key: 'ArrowRight', bubbles: true})));
  assert.equal(menu.querySelector('[role="group"]')?.getAttribute('aria-label'), 'OpenAI');
  assert.ok(menu.querySelector('[aria-label="Add to favorites"]'));
  assert.ok(menu.querySelector('[aria-label="Hide this model"]'));
  await act(() => menu.querySelector('.kit-menu__list')!.dispatchEvent(new browser.KeyboardEvent('keydown', {key: 'ArrowLeft', bubbles: true})));
  assert.equal(menu.querySelectorAll('.kit-menu__provider').length, 3);
  assert.equal(browser.document.activeElement?.getAttribute('data-provider'), 'openai');
  await act(() => browser.happyDOM.setWindowSize({width: 1024, height: 768}));
});

test('ModelMenu resets search and panes on close, closes on Settings click, and uses BYOK fast mode copy', async () => {
  const {act} = await import('react');
  const react = await import('react');
  const {createRoot} = await import('react-dom/client');
  const {ModelMenu, MenuSurfaceContext, preloadMenuBodies} = (await vite.ssrLoadModule('/src/chat/composer/view/Menus.tsx')) as typeof import('./Menus.tsx');
  await preloadMenuBodies();
  let settingsOpened = 0;
  const host = browser.document.body.appendChild(browser.document.createElement('div')) as unknown as HTMLElement;
  const root = createRoot(host);
  const surface = ({isOpen, children}: {isOpen: boolean; children: unknown}) => (isOpen ? react.createElement('div', {className: 'reset-menu-window'}, children as never) : null);
  try {
    await act(async () =>
      root.render(
        react.createElement(
          MenuSurfaceContext,
          {value: surface as never},
          react.createElement(ModelMenu, {
            available: REPLY,
            current: {provider: 'claude-code', modelId: 'claude-opus-5-5', thinkingLevel: 'high', fastMode: false},
            onChoose() {},
            onSettings: () => void settingsOpened++,
          }),
        ),
      ),
    );
    const trigger = () => host.querySelector<HTMLButtonElement>('.composer-trigger--model')!;
    const win = () => browser.document.querySelector('.reset-menu-window');
    await act(async () => trigger().click());
    assert.ok(win());

    // Enter a search filter and verify fast mode BYOK tooltip via Effort pane.
    const effortBtn = [...win()!.querySelectorAll('button')].find(btn => btn.textContent?.includes('Effort'))!;
    await act(async () => (effortBtn as unknown as HTMLButtonElement).click());
    const fastRow = [...win()!.querySelectorAll('label.kit-menu__item')].find(label => label.textContent?.includes('Fast mode'))!;
    assert.equal(fastRow.getAttribute('title'), 'Faster replies with higher provider usage.');

    // Click Settings: closes the menu and invokes onSettings.
    const settingsBtn = [...win()!.querySelectorAll('button')].find(btn => btn.textContent?.startsWith('Settings'))!;
    await act(async () => (settingsBtn as unknown as HTMLButtonElement).click());
    assert.equal(settingsOpened, 1);
    assert.equal(win(), null, 'Settings click closes menu');

    // Reopen: Effort pane and search were reset.
    await act(async () => trigger().click());
    assert.ok(win()!.querySelector('input[type="search"]'), 'reopened at main provider list, not stale effort pane');
    const search = win()!.querySelector('input[type="search"]') as unknown as HTMLInputElement;
    await act(async () => {
      Object.getOwnPropertyDescriptor(browser.HTMLInputElement.prototype, 'value')!.set!.call(search, 'pine');
      search.dispatchEvent(new browser.Event('input', {bubbles: true}) as unknown as Event);
    });
    assert.equal(search.value, 'pine');
    // Close via trigger, reopen: search is cleared.
    await act(async () => trigger().click());
    assert.equal(win(), null);
    await act(async () => trigger().click());
    assert.equal((win()!.querySelector('input[type="search"]') as unknown as HTMLInputElement | null)?.value, '');
  } finally {
    act(() => root.unmount());
    host.remove();
  }
});

test('provider and effort submenu triggers use popoverTargetAction="show" so clicking after hover never toggles the submenu closed', async context => {
  await html({provider: 'claude-code', modelId: 'claude-opus-5-5'});
  const providers = [...browser.document.querySelectorAll('.kit-menu__provider')];
  assert.ok(providers.length >= 2);
  for (const row of providers) {
    assert.equal(row.getAttribute('popovertargetaction'), 'show');
  }
  const effort = browser.document.querySelector('.kit-menu__effort');
  assert.equal(effort?.getAttribute('popovertargetaction'), 'show');
  // Simulate hovering then clicking a provider row: showPopover is called and hidePopover is never called.
  const openaiRow = providers.find(row => row.textContent?.includes('OpenAI')) as unknown as HTMLButtonElement;
  const sideId = openaiRow.getAttribute('popovertarget')!;
  const sideMenu = document.getElementById(sideId)!;
  const picker = openaiRow.closest<HTMLElement>('.kit-menu')!;
  let openState = false, hides = 0, shows = 0;
  const pickerMatches = picker.matches.bind(picker);
  const rowMatches = openaiRow.matches.bind(openaiRow);
  context.mock.method(picker, 'matches', (selector: string) => selector === ':popover-open' || pickerMatches(selector));
  context.mock.method(openaiRow, 'matches', (selector: string) => selector === ':hover' || rowMatches(selector));
  context.mock.method(sideMenu, 'matches', (selector: string) => selector === ':popover-open' && openState);
  sideMenu.showPopover = () => { shows++; openState = true; };
  sideMenu.hidePopover = () => { hides++; openState = false; };
  // Happy DOM does not implement popovers. Simulate a pass over a row,
  // followed by a deliberate hover, without relying on the machine's speed.
  const timers = new Map<number, () => void>();
  let id = 0;
  context.mock.method(window, 'setTimeout', (callback: () => void) => (timers.set(++id, callback), id));
  context.mock.method(window, 'clearTimeout', (key: number) => timers.delete(key));
  const move = (type: string) => openaiRow.dispatchEvent(new browser.PointerEvent(type, {pointerType: 'mouse', bubbles: true}) as unknown as Event);
  move('pointermove');
  assert.equal(timers.size, 1);
  move('pointerleave');
  assert.equal(timers.size, 0);
  move('pointermove');
  assert.equal(shows, 0);
  await act(async () => { timers.get(id)!(); });
  assert.equal(shows, 1, 'the hover opened the panel before clicking');
  await act(async () => openaiRow.click());
  assert.equal(shows, 1);
  assert.equal(hides, 0, 'clicking an already-hovered provider row never hides its submenu');
  assert.equal(openState, true);
});

test('last-turn settings show a provider fallback in the existing model picker', async () => {
  const {ModelMenu} = await vite.ssrLoadModule('/src/chat/composer/view/Menus.tsx');
  const react = await import('react');
  const {createRoot} = await import('react-dom/client');
  const node = browser.document.createElement('div');
  browser.document.body.appendChild(node);
  const root = createRoot(node as unknown as HTMLElement);
  try {
    await react.act(async () => root.render(react.createElement(ModelMenu, {available: REPLY, current: {provider: 'local-cli', modelId: 'pine'}, onChoose() {},
      providerSettings: [{id: 'thought_level', status: 'different', requested: 'high', confirmed: 'default'}]})));
    await react.act(async () => node.querySelectorAll('.kit-menu[popover]').forEach(menu => menu.dispatchEvent(Object.assign(new browser.Event('beforetoggle'), {newState: 'open'}))));
    assert.match(node.textContent, /high → default/);
  } finally {
    await react.act(async () => root.unmount());
  }
});

test('an API model’s Parameters set its service tier, temperature, reasoning summary and web search; a CLI model has none', async () => {
  const patches: unknown[] = [], chosen: unknown[] = [];
  await runtimeMenu({provider: 'openai', modelId: 'gpt-6.2'}, {serviceTier: 'priority', temperature: 0.2}, patches, chosen);
  assert.ok(browser.document.querySelector('.composer-trigger--model svg[aria-label="Fast mode"]'), 'Priority shows the Zap on the chip');
  assert.equal(browser.document.querySelector('.kit-menu__parameters-row .kit-menu__value')?.textContent, 'Priority · T 0.2');
  const group = browser.document.querySelector('.kit-menu--parameters [role="group"]')!;
  const select = (label: string) => [...group.querySelectorAll('label')].find(each => each.querySelector('span')?.textContent === label)!.querySelector('select') as unknown as HTMLSelectElement;
  const change = async (element: HTMLSelectElement, value: string) => {
    element.value = value;
    await act(async () => void element.dispatchEvent(new browser.Event('change', {bubbles: true}) as unknown as Event));
  };
  assert.deepEqual([...select('Service tier').options].map(option => option.textContent), ['Model default', 'Auto', 'Priority (Fast)', 'Flex']);
  await change(select('Service tier'), 'flex');
  await change(select('Reasoning summary'), 'concise');
  await change(select('Web search'), 'off');
  const reset = [...group.querySelectorAll('button')].find(button => button.textContent === 'Default') as unknown as HTMLButtonElement;
  await act(async () => reset.click());
  assert.deepEqual(patches, [{serviceTier: 'flex'}, {reasoningSummary: 'concise'}, {webSearch: false}, {temperature: null}]);

  // Fast mode on an OpenAI API model is its Priority tier: the switch moves both.
  const fast = [...browser.document.querySelectorAll('label.kit-menu__item')].find(label => label.textContent?.startsWith('Fast mode'))!.querySelector('[role="switch"]') as unknown as HTMLInputElement;
  await act(async () => fast.click());
  assert.deepEqual(patches.at(-1), {serviceTier: 'priority'});
  assert.equal((chosen.at(-1) as {fastMode?: boolean}).fastMode, true);

  await runtimeMenu({provider: 'openai', modelId: 'gpt-6.2'}, {}, patches, chosen);
  assert.equal(browser.document.querySelector('.kit-menu__parameters-row .kit-menu__value')?.textContent, '', 'nothing extra at the defaults');
  assert.equal(browser.document.querySelector('.composer-trigger--model svg[aria-label="Fast mode"]'), null);
  await runtimeMenu({provider: 'claude-code', modelId: 'claude-opus-5-5'}, {}, patches, chosen);
  assert.equal(browser.document.querySelector('.kit-menu__parameters-row'), null);
});
