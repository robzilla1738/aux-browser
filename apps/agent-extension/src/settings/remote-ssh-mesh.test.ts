// UI & zero-clutter tests for Desktop SSH Environments, ThreadHandoff, and Tailscale Serve + Route Failover.
import assert from 'node:assert/strict';
import path from 'node:path';
import {after, test} from 'node:test';
import {Window} from 'happy-dom';
import type {ComponentType} from 'react';
import type {ViteDevServer} from 'vite';
import type {Env} from './env.ts';
import {standInEnv} from './stand-in.ts';
import {standInApp} from '../app/stand-in.ts';

const browser = new Window({url: 'http://localhost/'});
for (const name of ['window', 'document', 'navigator', 'HTMLElement', 'Element', 'Node', 'MutationObserver', 'customElements', 'getComputedStyle', 'requestAnimationFrame', 'cancelAnimationFrame', 'matchMedia', 'localStorage'] as const)
  Object.defineProperty(globalThis, name, {value: name === 'window' ? browser : browser[name as 'document'], configurable: true, writable: true});
Object.assign(globalThis, {IS_REACT_ACT_ENVIRONMENT: true, ResizeObserver: class {observe() {} disconnect() {}}});
Object.assign(globalThis, {requestIdleCallback: (run: () => void) => setTimeout(run), cancelIdleCallback: (id: ReturnType<typeof setTimeout>) => clearTimeout(id)});
Object.assign(browser.HTMLDialogElement.prototype, {showModal(this: {open: boolean}) { this.open = true; }, close(this: {open: boolean}) { this.open = false; }});

let vite: ViteDevServer;
let act: typeof import('react').act;
let createElement: typeof import('react').createElement;
let Projects: ComponentType<{env: Env}>;
let Developers: ComponentType<{env: Env}>;
let App: typeof import('../app/App.tsx').App;
let mount: (element: ReturnType<typeof createElement>) => Promise<void>;
let unmount = () => {};

{
  const {createServer} = await import('vite');
  vite = await createServer({configFile: false, root: path.join(import.meta.dirname, '../..'), appType: 'custom', logLevel: 'error', server: {middlewareMode: true, hmr: false, ws: false}, optimizeDeps: {noDiscovery: true, include: []}});
  const load = async <Module>(file: string) => (await vite.ssrLoadModule(file)) as Module;
  Projects = (await load<typeof import('./pages/Projects.tsx')>('/src/settings/pages/Projects.tsx')).Projects;
  Developers = (await load<typeof import('./pages/Developers.tsx')>('/src/settings/pages/Developers.tsx')).Developers;
  App = (await load<typeof import('../app/App.tsx')>('/src/app/App.tsx')).App;
  await Promise.all([
    load('/src/app/ChatPage.tsx'),
    load('/src/app/ThreadHandoffDialog.tsx'),
    load('/src/app/Pages.tsx'),
  ]);
  const react = await import('react');
  const {createRoot} = await import('react-dom/client');
  ({act, createElement} = react);
  let root: ReturnType<typeof createRoot> | undefined;
  mount = async element => {
    if (root) act(() => root!.unmount());
    browser.document.body.innerHTML = '';
    root = createRoot(browser.document.body.appendChild(browser.document.createElement('div')) as unknown as HTMLElement);
    await act(async () => root!.render(element));
    unmount = () => act(() => root!.unmount());
    await settled();
  };
}

after(() => (unmount(), vite.close()));

const settled = () => act(async () => void (await new Promise(resolve => setTimeout(resolve, 25))));
const all = <Kind extends Element = HTMLElement>(selector: string) => [...browser.document.querySelectorAll(selector)] as unknown as Kind[];
const labelOf = (element: Element) => [...element.childNodes].filter(node => !(node as Element).classList?.contains('kit-menu__shortcut')).map(node => node.textContent).join('').trim();
const findButton = (label: string) => all<HTMLButtonElement>('button').find(b => labelOf(b) === label || b.getAttribute('aria-label') === label);
const clickButton = async (label: string) => {
  const btn = findButton(label);
  assert.ok(btn, `Expected button "${label}" to exist`);
  await act(async () => btn.click());
  await settled();
};
const setSelectByLabel = async (select: HTMLSelectElement, optionText: string) => {
  const option = [...select.options].find(opt => opt.textContent?.trim() === optionText);
  assert.ok(option, `Expected option "${optionText}" in select`);
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(browser.HTMLSelectElement.prototype, 'value')?.set;
    setter?.call(select, option.value);
    select.dispatchEvent(new browser.Event('change', {bubbles: true}) as unknown as Event);
  });
  await settled();
};
const setSelect = async (selector: string, optionText: string) => {
  const el = browser.document.querySelector(selector) as unknown as HTMLSelectElement | null;
  assert.ok(el, `Expected select "${selector}"`);
  await setSelectByLabel(el, optionText);
};
const openMenus = () => act(async () => {
  all('.kit-menu[popover]').forEach(menu => menu.dispatchEvent(Object.assign(new browser.Event('beforetoggle'), {newState: 'open'}) as unknown as Event));
  await settled();
});

test('Settings › Projects lists saved SSH hosts, tests connection, and lets ProjectDialog switch Local <-> SSH host cleanly', async () => {
  const env = standInEnv({
    sshHosts: [{id: 'gpu-1', name: 'GPU Box', host: '100.64.10.22', user: 'alex', port: 22, defaultPath: '~/work', connected: true}],
  });
  await mount(createElement(Projects, {env}));

  // Saved SSH host appears with zero segmented pills
  assert.ok(browser.document.body.textContent?.includes('GPU Box'));
  assert.equal(all('.settings-segmented, .settings-pills').length, 0);

  // Test SSH connection button invokes code.sshTestHost
  await clickButton('Test');
  assert.ok(env.calls.some(([p]) => p === 'code.sshTestHost'));

  // Open Create Project dialog and switch Location to an SSH host: the host is tested and its default folder opened.
  await clickButton('Create');
  const locationSelect = all<HTMLSelectElement>('dialog select').find(sel =>
    [...sel.options].some(opt => opt.textContent?.trim() === 'On an SSH host'),
  );
  assert.ok(locationSelect, 'ProjectDialog should offer a native Location select with an SSH host');
  await setSelectByLabel(locationSelect, 'On an SSH host');
  await settled();
  assert.ok(env.calls.some(([p, input]) => p === 'code.sshTestHost' && (input as {hostId?: string}).hostId === 'gpu-1'));
  assert.equal((all<HTMLInputElement>('.ssh-location__path input')[0])?.value, '/home/dev/work');

  // Opening a folder on the host names the Project after it; the Project is made there, by its real path.
  await clickButton('aux');
  assert.equal((all<HTMLInputElement>('dialog .project-name-field input')[0])?.value, 'aux');
  const createButtons = all<HTMLButtonElement>('dialog button').filter(b => b.textContent?.trim() === 'Create Project');
  assert.ok(createButtons.length >= 1);
  await act(async () => createButtons[0]!.click());
  await settled();
  const created = env.calls.find(([p]) => p === 'code.sshCreateProject')?.[1] as {hostId?: string; remotePath?: string} | undefined;
  assert.deepEqual([created?.hostId, created?.remotePath], ['gpu-1', '/home/dev/work/aux']);
  assert.ok(env.calls.some(([p]) => p === 'code.sshCreateProject'));
});

test('Settings › Projects: sending my own key to a host is off until turned on there, and says the key goes to that machine', async () => {
  const env = standInEnv({
    sshHosts: [{id: 'gpu-1', name: 'GPU Box', host: '100.64.10.22', user: 'alex'}, {id: 'nas', name: 'NAS', host: 'nas.local'}],
    sshHostKeys: [{provider: 'anthropic', name: 'Anthropic', product: 'Claude Code'}],
  });
  await mount(createElement(Projects, {env}));
  const switches = all<HTMLInputElement>('input[role="switch"]').filter(each => /^Use my Anthropic key on /.test(each.getAttribute('aria-label') ?? ''));
  assert.deepEqual(switches.map(each => [each.getAttribute('aria-label'), each.checked]), [['Use my Anthropic key on GPU Box', false], ['Use my Anthropic key on NAS', false]]);
  assert.ok(browser.document.body.textContent?.includes('Sent for Claude Code chats there; not saved on the host.'));
  assert.ok(browser.document.body.textContent?.includes('With a key off, those chats use the coding agent’s own sign-in on the host.'), 'what off means, said once for the section');
  await act(async () => switches[0]!.click());
  await settled();
  assert.deepEqual(env.calls.find(([p]) => p === 'code.sshSetHostKey'), ['code.sshSetHostKey', {accountId: 4, hostId: 'gpu-1', provider: 'anthropic', on: true}]);
  assert.deepEqual(all<HTMLInputElement>('input[role="switch"]').filter(each => /key on/.test(each.getAttribute('aria-label') ?? '')).map(each => each.checked), [true, false], 'only that host');
});

test('Settings › Projects: no key in Aux a host could use, no switch', async () => {
  await mount(createElement(Projects, {env: standInEnv({sshHosts: [{id: 'gpu-1', name: 'GPU Box', host: '100.64.10.22'}]})}));
  assert.equal(all('input[role="switch"]').filter(each => /key on/.test(each.getAttribute('aria-label') ?? '')).length, 0);
});

test('Settings › Projects: a Project on an SSH host says where it is, and its folder changes to another on a host', async () => {
  const env = standInEnv({
    sshHosts: [
      {id: 'gpu-1', name: 'GPU Box', host: '100.64.10.22', user: 'alex', defaultPath: '~/work', connected: true},
      {id: 'studio-2', name: 'Mac Studio', host: 'studio.ts.net', user: 'alex', defaultPath: '~/code'},
    ],
    projects: [{id: 'trainer', name: 'Trainer', workspacePath: 'ssh://gpu-1/home/dev/code/trainer', lastActiveAt: '2026-12-08T09:00:00Z'}],
  });
  await mount(createElement(Projects, {env}));
  // The row reads the host from the Project's own key, not from a binding.
  const host = browser.document.querySelector('.settings-project__host');
  assert.equal(host?.textContent, 'On GPU Box');
  assert.equal(host?.getAttribute('title'), '/home/dev/code/trainer');

  await openMenus();
  await clickButton('Change folder');
  // The host's browser opens on the Project's folder; nothing to save until another is chosen.
  assert.equal(all<HTMLInputElement>('dialog .ssh-location__path input')[0]?.value, '/home/dev/code/trainer');
  const save = () => all<HTMLButtonElement>('dialog button').find(b => b.textContent?.trim() === 'Save')!;
  assert.equal(save().disabled, true);
  await clickButton('Enclosing folder');
  await clickButton('aux-eval');
  assert.equal(save().disabled, false);
  await act(async () => save().click());
  await settled();
  assert.deepEqual(env.calls.find(([p]) => p === 'code.sshMoveProject')?.[1], {accountId: 4, projectId: 'trainer', hostId: 'gpu-1', remotePath: '/home/dev/code/aux-eval'});
  assert.equal(browser.document.querySelector('.settings-project__host')?.getAttribute('title'), '/home/dev/code/aux-eval');
  assert.ok(!env.calls.some(([p]) => p === 'projects.update'), 'a host Project never takes the local folder change');
});

test('Settings › Developers hides Tailscale/route controls when Remote Control is off, hides Tailscale when CLI absent, and toggles Serve & Route Failover when available', async () => {
  // 1. Remote Control off -> zero route / Tailscale clutter
  const offEnv = standInEnv({remote: {status: 'disabled', deviceName: 'Mac'}, tailscale: {installed: true, running: true, httpsCap: true}});
  await mount(createElement(Developers, {env: offEnv}));
  assert.equal(browser.document.body.textContent?.includes('Tailscale Serve'), false);
  assert.equal(browser.document.body.textContent?.includes('Always-on route failover'), false);

  // 2. Remote Control on, Tailscale NOT installed -> Tailscale row absent, route failover present
  const noTs = standInEnv({remote: {status: 'connected', deviceName: 'Mac'}, tailscale: {installed: false}});
  await mount(createElement(Developers, {env: noTs}));
  assert.equal(browser.document.body.textContent?.includes('Tailscale Serve'), false);
  assert.equal(browser.document.body.textContent?.includes('Always-on route failover'), true);

  // 3. Remote Control on, Tailscale installed & ready -> 1-click Enable HTTPS, Test routes, Always-on toggle
  const withTs = standInEnv({
    remote: {status: 'connected', deviceName: 'Mac'},
    tailscale: {installed: true, running: true, httpsCap: true, serveActive: false, dnsName: 'studio.tailnet.ts.net'},
    routeFailover: {alwaysOn: false, preferredRoute: 'auto', probed: false},
  });
  await mount(createElement(Developers, {env: withTs}));
  assert.ok(browser.document.body.textContent?.includes('Tailscale Serve'));
  await clickButton('Enable HTTPS');
  assert.ok(withTs.calls.some(([p, inp]) => p === 'remoteControl.tailscaleServe' && (inp as {action?: string})?.action === 'enable'));

  await clickButton('Test');
  assert.ok(withTs.calls.some(([p]) => p === 'remoteControl.probeRoutes'));

  // Change route preference select to Tailscale first
  await setSelect('select[aria-label="Route preference"]', 'Tailscale first');
  assert.ok(withTs.calls.some(([p, inp]) => p === 'remoteControl.setRoutePolicy' && (inp as {preferredRoute?: string})?.preferredRoute === 'tailscale'));
});

test('ChatMenu hides Continue on another machine when no targets exist, and transfers + undoes handoff when targets are available', async () => {
  // 1. Zero targets -> menu item MUST NOT render (zero clutter!)
  const emptyApp = await standInApp({handoffTargets: []});
  await mount(createElement(App, {env: emptyApp.env, hash: '#/u/4/tasks/c1'}));
  await openMenus();
  assert.equal(
    all('button').some(el => el.textContent?.includes('Continue on another machine')),
    false,
    'Continue on another machine must be hidden when no targets exist',
  );

  // 2. Paired host available -> menu item opens ThreadHandoffDialog -> Transfer -> Undo handoff
  const pairedApp = await standInApp({
    handoffTargets: [{id: 'mac-studio', kind: 'paired-host', name: 'Mac Studio', detail: 'LAN · 192.168.1.40', available: true, route: 'lan'}],
  });
  await mount(createElement(App, {env: pairedApp.env, hash: '#/u/4/tasks/c1'}));
  await openMenus();
  const handoffItem = all<HTMLButtonElement>('button').find(el => el.textContent?.includes('Continue on another machine'));
  assert.ok(handoffItem, 'Continue on another machine menu item should show when paired host is available');
  await act(async () => handoffItem.click());
  await settled();

  assert.ok(browser.document.body.textContent?.includes('Mac Studio'));
  await clickButton('Continue on Mac Studio');
  assert.ok(pairedApp.calls.some(([p]) => p === 'chats.sendHandoff'));

  await clickButton('Undo handoff');
  assert.ok(pairedApp.calls.some(([p]) => p === 'chats.rollbackHandoff'));
});
