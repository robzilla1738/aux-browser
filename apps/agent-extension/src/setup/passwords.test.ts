import assert from 'node:assert/strict';
import path from 'node:path';
import {after, test} from 'node:test';
import {Window} from 'happy-dom';
import type {ViteDevServer} from 'vite';
import {connectedToast, mainButton, PROVIDERS, storePage, tiles} from './passwords.ts';
import {standInSetup, type SetupStandIn} from './stand-in.ts';

const provider = (id: string) => PROVIDERS.find(each => each.id === id)!;

test('the provider list, its order (found first, in the order found), the main button and the toasts', () => {
  assert.deepEqual(PROVIDERS.map(each => each.name), ['1Password', 'Apple Passwords', 'Bitwarden', 'Dashlane', 'LastPass', 'NordPass', 'Proton Pass']);
  const {detected, others} = tiles([{id: 'proton-pass'}, {id: 'bitwarden'}, {id: 'not-a-manager'}]);
  assert.deepEqual([detected.map(each => each.id), others.map(each => each.id)], [['proton-pass', 'bitwarden'], ['1password', 'apple-passwords', 'dashlane', 'lastpass', 'nordpass']]);
  // A manager connected here joins the top list after the found ones, so its state and its extension stay in view.
  assert.deepEqual(tiles([{id: 'bitwarden'}], ['1password', 'bitwarden']).detected.map(each => each.id), ['bitwarden', '1password']);
  assert.deepEqual(mainButton(undefined, 0), {label: 'Next', isDisabled: true, goes: 'finish'}, 'nothing selected or connected: disabled');
  assert.deepEqual(mainButton('bitwarden', 0), {label: 'Next', isDisabled: false, goes: 'connect'});
  assert.deepEqual(mainButton('bitwarden', 1), {label: 'Next', isDisabled: false, goes: 'connect'});
  assert.deepEqual(mainButton(undefined, 1), {label: 'Finish', isDisabled: false, goes: 'finish'});
  const found = [{id: 'bitwarden', metadata: {currentProfileInstalled: true}}, {id: 'lastpass', metadata: {currentProfileInstalled: false}}];
  assert.deepEqual([connectedToast(provider('bitwarden'), found), connectedToast(provider('apple-passwords'), []), connectedToast(provider('lastpass'), found)],
    ['Bitwarden preference saved. Its extension is installed.', 'Apple Passwords preference saved. Add its extension to use it in this Space.', 'LastPass preference saved. Add its extension to use it in this Space.']);
  assert.equal(storePage(provider('1password')), 'https://chromewebstore.google.com/detail/aeblfdkhhhdcdjpifhhbdiojplfjncoa');
  assert.equal(storePage(provider('apple-passwords')), 'https://chromewebstore.google.com/detail/pejdijmoenmkgeppbflobdenhhabjlaj');
});

const browser = new Window({url: 'http://localhost/'});
// Chromium's scrollIntoView answers a Promise (the dev-109 crash: an effect that returned it was called as its cleanup).
(browser.HTMLElement.prototype as unknown as {scrollIntoView(): unknown}).scrollIntoView = () => Promise.resolve();
for (const name of ['window', 'document', 'navigator', 'HTMLElement', 'Element', 'Node', 'MutationObserver', 'getComputedStyle', 'requestAnimationFrame', 'cancelAnimationFrame', 'history'] as const)
  Object.defineProperty(globalThis, name, {value: name === 'window' ? browser : browser[name as 'document'], configurable: true, writable: true});
Object.assign(globalThis, {IS_REACT_ACT_ENVIRONMENT: true});
Object.assign(browser.HTMLDialogElement.prototype, {showModal(this: {open: boolean}) { this.open = true; }, close(this: {open: boolean}) { this.open = false; }});

let vite: ViteDevServer;
let act: typeof import('react').act;
let unmount = () => {};
let open: (options?: SetupStandIn) => Promise<ReturnType<typeof standInSetup> & {went: unknown[][]}>;
// Set up as the file loads: node:test counts a top-level before() against the first test's timeout.
{
  const {createServer} = await import('vite');
  vite = await createServer({configFile: false, root: path.join(import.meta.dirname, '../..'), appType: 'custom', logLevel: 'error', server: {middlewareMode: true, hmr: false, ws: false}, optimizeDeps: {noDiscovery: true, include: []}});
  const {SetupApp, preloadSetupViews} = (await vite.ssrLoadModule('/src/setup/SetupApp.tsx')) as typeof import('./SetupApp.tsx');
  await preloadSetupViews();
  const react = await import('react');
  const {createRoot} = await import('react-dom/client');
  act = react.act;
  open = async (options = {}) => {
    unmount();
    browser.document.body.innerHTML = '';
    const went: unknown[][] = [];
    const env = Object.assign(standInSetup({path: '/onboarding/import-password', ...options, go: (...to) => void went.push(to)}), {went});
    const root = createRoot(browser.document.body.appendChild(browser.document.createElement('div')) as unknown as HTMLElement);
    unmount = () => act(() => root.unmount());
    await act(async () => root.render(react.createElement(SetupApp, {env})));
    await settled();
    return env;
  };
}
after(() => (unmount(), vite.close()));

const settled = () => act(async () => void (await new Promise(resolve => setTimeout(resolve, 10))));
const all = <Kind extends Element = HTMLElement>(selector: string) => [...browser.document.querySelectorAll(selector)] as unknown as Kind[];
const text = (element: Element | undefined) => element?.textContent?.trim();
const button = (label: string, within = '') => all<HTMLButtonElement>(`${within} button`).find(each => text(each)?.startsWith(label))!;
const press = async (label: string, within = '') => (await act(async () => button(label, within).click()), settled());
/** Waits (up to a second) for the dialog's list, which loads after two reads. */
const tilesShown = async () => {
  for (let tries = 0; !all('dialog[open] .pwm-row').length && tries < 100; tries++) await settled();
};
/** Presses the row with this manager's name, opening "Other password managers" first when it is folded there. */
const choose = async (name: string) => {
  const row = () => all<HTMLButtonElement>('dialog[open] .pwm-row').find(each => text(each.querySelector('.pwm-row__name') ?? undefined) === name);
  if (!row()) await press('Other password managers', 'dialog[open]');
  await act(async () => row()!.click());
};
const toasts = (env: {toaster: {toasts: {get(): readonly {title: string}[]}}}) => env.toaster.toasts.get().map(toast => toast.title);
const sections = () => all('dialog[open] .pwm-section').map(text);
const tileNames = () => all('dialog[open] .pwm-row__name').map(text);

test('the step: its heading, the one card, Skip goes on without asking, Continue opens the Connect dialog', async () => {
  const env = await open();
  assert.equal(text(all('h1')[0]), 'Use your password manager');
  assert.equal(text(all('.setup-step__header p')[0]), 'Aux fills sign-ins with the password manager you already use, through its browser extension.');
  assert.deepEqual(all('.pwm-card span').slice(1, 3).map(text), ['Connect my password manager', 'Choose the password manager you use with Aux.']);
  assert.equal(button('Skip').title, 'You can add one later from Extensions.');
  await press('Skip');
  assert.deepEqual(env.went.at(-1), ['/onboarding/make-it-yours']);
  assert.equal(all('dialog[open]').length, 0, 'no "Continue without a password manager?" question');

  await open();
  await press('Continue');
  await tilesShown();
  assert.equal(text(all('dialog[open] h2')[0]), 'Connect your password manager');
  assert.deepEqual(sections(), ['Detected on this device']);
  assert.deepEqual(tileNames(), ['Bitwarden'], 'the others folded under their disclosure');
  assert.equal(button('Other password managers', 'dialog[open]').getAttribute('aria-expanded'), 'false');
  assert.equal(all('dialog[open] .pwm-row img').length, 1, 'each row with its manager\'s own icon');
  await press('Other password managers', 'dialog[open]');
  assert.deepEqual(tileNames(), ['Bitwarden', '1Password', 'Apple Passwords', 'Dashlane', 'LastPass', 'NordPass', 'Proton Pass']);
  assert.equal(all('dialog[open] h2').length, 1, 'opened, the title stays in the body and scrolls with it');
  assert.equal(text(all('dialog[open] .setup-dialog__bar')[0]), 'Connect your password manager', 'its shrunk form waits over the top for when it scrolls away');
  assert.ok(button('Not now', 'dialog[open]'));
  assert.equal(button('Next', 'dialog[open]').disabled, true, 'nothing selected, nothing connected');
});

test('with nothing found the list is all the managers, with no labels and nothing folded', async () => {
  await open({passwordManagers: []});
  await press('Continue');
  await tilesShown();
  assert.deepEqual([sections(), tileNames().length], [[], 7]);
});

const connects = (env: {calls: unknown[][]}) => env.calls.filter(([name]) => name === 'externalPasswordManagers.connect');

test('connecting a manager: Next connects the chosen one at once, with no unlock choice and no password asked; the toast, the row marked Connected, then Finish', async () => {
  const env = await open();
  await press('Continue');
  await tilesShown();
  await choose('Bitwarden');
  await press('Next', 'dialog[open]');
  assert.deepEqual(connects(env), [['externalPasswordManagers.connect', {accountId: 4, provider: 'bitwarden'}]], 'the manager alone: Aux keeps no unlock password');
  assert.deepEqual([text(all('dialog[open] h2')[0]), all('dialog[open] input').length, all('dialog[open] .pwm-row[data-done]').length], ['Connect your password manager', 0, 1], 'still the list, the manager marked connected: no view asks how to unlock');
  assert.deepEqual(toasts(env), ['Bitwarden preference saved. Its extension is installed.']);
  assert.match(text(all('dialog[open] .pwm-row')[0]) ?? '', /Bitwarden.*Connected/);
  assert.equal(button('Not now', 'dialog[open]'), undefined, 'once one is connected');
  await press('Finish', 'dialog[open]');
  assert.deepEqual(env.went.at(-1), ['/onboarding/make-it-yours']);
});

test('1Password setup links to desktop integration without requiring another sign-in', async () => {
  const env = await open({passwordManagers: [{id: '1password', metadata: {currentProfileInstalled: true}}]});
  await press('Continue');
  await tilesShown();
  await choose('1Password');
  await press('Next', 'dialog[open]');
  const row = all('dialog[open] .pwm-row[data-done]')[0];
  assert.ok(row);
  const link = row.querySelector('a');
  assert.ok(link);
  assert.equal(text(row.querySelector('.pwm-row__done') ?? undefined), 'Extension installed');
  assert.equal(link.textContent?.trim(), 'Connect to the 1Password app');
  assert.equal(link.getAttribute('href'), 'https://support.1password.com/additional-browsers/');
  const enter = new browser.KeyboardEvent('keydown', {key: 'Enter', bubbles: true, cancelable: true});
  link.dispatchEvent(enter as unknown as Event);
  assert.equal(enter.defaultPrevented, false);
  assert.equal(env.went.length, 0);
});

test('every manager connects the same way; one not in this profile gets the extension toast; a failure says so and the list stays for another try', async () => {
  const env = await open();
  await press('Continue');
  await tilesShown();
  await choose('Apple Passwords');
  await press('Next', 'dialog[open]');
  assert.deepEqual([connects(env).at(-1), toasts(env)], [['externalPasswordManagers.connect', {accountId: 4, provider: 'apple-passwords'}], ['Apple Passwords preference saved. Add its extension to use it in this Space.']]);
  assert.equal(button('Other password managers', 'dialog[open]').getAttribute('aria-expanded'), 'false', 'the others folded again (password-autofill.md 5.2)');

  await choose('LastPass');
  await press('Next', 'dialog[open]');
  assert.deepEqual([connects(env).at(-1), toasts(env).at(-1)], [['externalPasswordManagers.connect', {accountId: 4, provider: 'lastpass'}], 'LastPass preference saved. Add its extension to use it in this Space.']);

  const failing = await open({failing: {'externalPasswordManagers.connect': 'nope'}});
  await press('Continue');
  await tilesShown();
  await choose('Apple Passwords');
  await press('Next', 'dialog[open]');
  // The dialog is still open, so it says the failure itself, over its buttons; no toast.
  assert.deepEqual([all('dialog[open] > .kit-dialog__error').map(line => line.textContent), toasts(failing)], [['Could not save your password manager preference.'], []]);
  assert.equal(button('Next', 'dialog[open]').disabled, false, 'the choice stays for another try');
  assert.equal(all('dialog[open] .pwm-row__done').length, 0);
});
