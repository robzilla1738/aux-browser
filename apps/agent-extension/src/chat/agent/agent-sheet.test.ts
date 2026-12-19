import assert from 'node:assert/strict';
import path from 'node:path';
import {after, test} from 'node:test';
import {Window} from 'happy-dom';
import type {ViteDevServer} from 'vite';
import {slice} from '../../platform/slice.ts';
import type {Routine} from '../../settings/pages/routines.ts';

const browser = new Window({url: 'http://localhost/'});
for (const name of ['window', 'document', 'navigator', 'HTMLElement', 'Element', 'Node', 'MutationObserver', 'getComputedStyle', 'requestAnimationFrame', 'cancelAnimationFrame', 'localStorage', 'KeyboardEvent'] as const)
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
  const {AgentTitle} = (await vite.ssrLoadModule('/src/chat/agent/AgentSheet.tsx')) as typeof import('./AgentSheet.tsx');
  await vite.ssrLoadModule('/src/chat/agent/AgentSheetDialog.tsx');
  const react = await import('react');
  const {createRoot} = await import('react-dom/client');
  act = react.act;
  let root: ReturnType<typeof createRoot> | undefined;
  draw = async props => {
    if (root) act(() => root!.unmount());
    root = createRoot(browser.document.body.appendChild(browser.document.createElement('div')) as unknown as HTMLElement);
    await act(async () => root!.render(react.createElement(AgentTitle, props as Parameters<typeof AgentTitle>[0])));
    unmount = () => act(() => root!.unmount());
  };
}
after(() => (unmount(), vite.close()));

const ROUTINES: Routine[] = [
  {id: 'r1', name: 'Morning brief', environment: 'device', status: 'active', rrule: 'FREQ=DAILY;BYHOUR=8;BYMINUTE=0'},
  {id: 'r2', name: 'Synced', environment: 'device', status: 'active', readOnly: true},
];
function calls(file = '# Agent Rules\n\n<!-- seeded -->\n\nShow prices in USD.\n') {
  const done: unknown[][] = [];
  return {
    done,
    calls: {
      readInstructions: async () => file,
      writeInstructions: async (content: string) => void done.push(['write', content]),
      setDefault: async (key: string, value: unknown) => void done.push(['default', key, value]),
      routines: async () => ROUTINES,
      startRoutineChat: async () => void done.push(['routine-chat']),
      setRoutineStatus: async (routine: Routine, status: string) => void done.push(['routine', routine.id, status]),
      openSettings: (path: string) => void done.push(['settings', path]),
    },
  };
}
const MODEL = {provider: 'anthropic', id: 'claude-opus', name: 'Claude Opus', providerName: 'Anthropic', reasoning: true, thinkingLevels: ['low', 'medium', 'high'], input: ['text']};
const chat = () => ({models: slice([MODEL]), defaults: slice({model: {provider: 'anthropic', modelId: 'claude-opus', thinkingLevel: 'high', fastMode: false}, permissionMode: 'guard'})});
const button = (text: string) => [...browser.document.querySelectorAll('button')].find(each => each.textContent === text || each.getAttribute('aria-label') === text) as unknown as HTMLButtonElement;
const field = (selector: string) => browser.document.querySelector(selector) as unknown as HTMLInputElement;
const type = (element: HTMLInputElement, value: string) => act(async () => {
  const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(element), 'value')!.set!;
  setter.call(element, value);
  element.dispatchEvent(new browser.Event('input', {bubbles: true}) as unknown as Event);
});
const escape = () => act(async () => void browser.dispatchEvent(new browser.KeyboardEvent('keydown', {key: 'Escape'})));

test('"Aux" opens Customize Aux with no name to set; instructions save with the file\'s preamble kept; Escape with edits asks first', async () => {
  const given = calls();
  await draw({chat: chat(), calls: given.calls});
  assert.equal(browser.document.querySelector('.agent-sheet'), null, 'nothing opens by itself');
  await act(async () => button('Customize Aux').click());
  assert.deepEqual([browser.document.querySelector('#agent-sheet-title')?.textContent, field('.agent-sheet__instructions').value], ['Customize Aux', 'Show prices in USD.']);
  assert.equal(browser.document.querySelector('.agent-sheet input:not([type="checkbox"])'), null, 'no name field');
  assert.equal(button('Save'), undefined, 'nothing to save until the instructions change');
  await type(field('.agent-sheet__instructions'), 'Use metric units.');
  await escape();
  assert.equal(browser.document.querySelector('.agent-sheet__confirm p')?.textContent, 'Discard your changes to the instructions?');
  await act(async () => button('Keep editing').click());
  await act(async () => button('Save').click());
  assert.deepEqual(given.done, [['write', '# Agent Rules\n\n<!-- seeded -->\n\nUse metric units.\n']]);
  assert.equal(button('Save'), undefined, 'saved: the panel stays open with nothing left to save');
  await escape();
  assert.equal(browser.document.querySelector('.agent-sheet'), null, 'Escape closes once nothing is unsaved');
});

test('the routines of this Mac with their switches, the new-chat defaults, and the ways into Settings', async () => {
  const given = calls();
  await draw({chat: chat(), calls: given.calls});
  await act(async () => button('Customize Aux').click());
  const names = [...browser.document.querySelectorAll('.agent-sheet__routine-name')].map(each => each.textContent);
  assert.deepEqual(names, ['Morning brief'], 'a routine synced from another Mac is not this one\'s');
  const toggle = browser.document.querySelector('.agent-sheet__routine input[role="switch"]') as unknown as HTMLInputElement;
  await act(async () => toggle.click());
  assert.deepEqual(given.done.at(-1), ['routine', 'r1', 'paused']);
  assert.ok(browser.document.querySelector('.agent-sheet .composer-trigger--model')?.textContent?.includes('Claude Opus'), 'the default model on the composer\'s own menu');
  await act(async () => button('Set up in chat').click());
  assert.deepEqual(given.done.at(-1), ['routine-chat']);
  await act(async () => button('Manage routines').click());
  await act(async () => button('Create manually').click());
  assert.deepEqual(given.done.slice(-2), [['settings', 'routines'], ['settings', 'routines?mode=create']]);
});
