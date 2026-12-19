// The board's own actions: the composer's `@` mentions, and Add worker's name and channel rules and what it sends.
import assert from 'node:assert/strict';
import path from 'node:path';
import {after, test} from 'node:test';
import {Window} from 'happy-dom';
import type {ViteDevServer} from 'vite';
import {channelsOf, insertMention, mentionAt, workerNameProblem} from './model.ts';
import type {AddMemberInput, SwarmMember} from './types.ts';

test('a mention goes in at the caret, in place of the @ being typed, with the spaces it needs', () => {
  assert.deepEqual(mentionAt('ask @pa', 7), {start: 4, query: 'pa'});
  assert.equal(mentionAt('mail@pa', 7), undefined, 'an @ inside a word is not a mention');
  assert.deepEqual(insertMention('ask @pa', 7, 'parser-1'), {text: 'ask @parser-1 ', caret: 14});
  assert.deepEqual(insertMention('', 0, 'all'), {text: '@all ', caret: 5});
  assert.deepEqual(insertMention('hi', 2, 'tests'), {text: 'hi @tests ', caret: 10});
  assert.deepEqual(insertMention('please  review', 7, 'tests'), {text: 'please @tests review', caret: 14});
});

test("a worker's name follows the daemon's rule, and channels are a trimmed list", () => {
  assert.equal(workerNameProblem('reviewer'), undefined);
  assert.equal(workerNameProblem('a_b-2'), undefined);
  for (const name of ['Reviewer', '-x', 'a'.repeat(25), 'has space']) assert.match(workerNameProblem(name) ?? '', /lowercase/);
  for (const name of ['all', 'coordinator', 'coordinator-2']) assert.match(workerNameProblem(name) ?? '', /reserved/);
  assert.deepEqual(channelsOf(' parsing, #review,, parsing '), ['parsing', 'review']);
  assert.deepEqual(channelsOf('  '), []);
});

const browser = new Window({url: 'http://localhost/'});
for (const name of ['window', 'document', 'navigator', 'HTMLElement', 'Element', 'Node', 'matchMedia', 'requestAnimationFrame', 'cancelAnimationFrame'] as const)
  Object.defineProperty(globalThis, name, {value: name === 'window' ? browser : browser[name as 'document'], configurable: true, writable: true});
Object.assign(globalThis, {IS_REACT_ACT_ENVIRONMENT: true});
const {createServer} = await import('vite');
const vite: ViteDevServer = await createServer({configFile: false, root: path.join(import.meta.dirname, '../..'), appType: 'custom', logLevel: 'error', server: {middlewareMode: true, hmr: false, ws: false}, optimizeDeps: {noDiscovery: true, include: []}});
after(() => vite.close());

const member = (name: string, role: SwarmMember['role'], state: SwarmMember['state'] = 'waiting'): SwarmMember => ({name, role, sessionId: name, state, wakeMode: 'mentions', model: null, channels: ['main'], workspace: {mode: 'inherit', path: '/p'}, addedBy: 'you', lastReadSeq: 0, lastPostSeq: null, waitSince: null, createdAt: '2026-12-10T10:00:00Z', killedAt: null, now: null});

test('Add worker refuses a taken or reserved name, and sends the name, brief, workspace and channels it was given', async () => {
  const react = await import('react');
  const {createRoot} = await import('react-dom/client');
  const {AddWorkerDialog} = (await vite.ssrLoadModule('/src/swarm/AddWorkerDialog.tsx')) as typeof import('./AddWorkerDialog.tsx');
  const host = browser.document.createElement('div');
  browser.document.body.appendChild(host);
  const root = createRoot(host as unknown as HTMLElement);
  const sent: AddMemberInput[] = [];
  let refusal: string | undefined = 'The swarm is at its live cap.';
  let closed = 0;
  react.act(() => root.render(react.createElement(AddWorkerDialog, {members: [member('coordinator', 'coordinator'), member('tests', 'worker')], models: [],
    onAdd: async (input: AddMemberInput) => { sent.push(input); if (refusal) throw new Error(refusal); }, onClose: () => void closed++})));
  const field = (label: string) => [...host.querySelectorAll('label.settings-field')].find(each => each.querySelector('span')?.textContent === label)!.querySelector('input, textarea') as unknown as HTMLInputElement;
  const type = (label: string, value: string) => react.act(() => {
    const element = field(label);
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(element), 'value')!.set!.call(element, value);
    element.dispatchEvent(new browser.Event('input', {bubbles: true}) as never);
  });
  const add = () => [...host.querySelectorAll('.kit-dialog__buttons button')].find(each => each.textContent === 'Add worker') as unknown as HTMLButtonElement;
  const alert = () => host.querySelector('[role="alert"]')?.textContent;
  try {
    type('Name', 'tests');
    assert.equal(alert(), 'A member is already named tests.');
    type('Name', 'coordinator-1');
    assert.equal(alert(), 'coordinator-1 is reserved.');
    type('Name', 'reviewer');
    assert.ok(add().disabled, 'a brief is still needed');
    type('Brief', '  Review the merge  ');
    type('Channels', 'review, #main');
    await react.act(async () => add().click());
    assert.deepEqual(sent, [{name: 'reviewer', brief: 'Review the merge', workspace: 'inherit', channels: ['review', 'main']}]);
    assert.equal(alert(), 'The swarm is at its live cap.');
    assert.equal(field('Name').value, 'reviewer', 'what was typed stays');
    assert.equal(closed, 0);
    refusal = undefined;
    await react.act(async () => add().click());
    assert.equal(closed, 1);
  } finally {
    react.act(() => root.unmount());
    host.remove();
  }
});
