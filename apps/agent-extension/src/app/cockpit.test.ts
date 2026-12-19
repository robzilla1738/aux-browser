// The worktree cockpit: which chats it opens as panes and keeps, what a pane shows of its transcript, its columns, and
// in a document its panes answering, steering, following up, adding, removing and starting worktree tasks.
import assert from 'node:assert/strict';
import path from 'node:path';
import {after, test} from 'node:test';
import {Window} from 'happy-dom';
import type {ViteDevServer} from 'vite';
import type {BusEvent} from '../platform/event-bus.ts';
import type {ChatItem} from './chat-row.ts';
import {byPriority, cockpitColumns, cockpitCounts, defaultPanes, extractRecentTurns, isSteerStatus, MAX_DEFAULT_PANES, panesKey, readPanes, savePanes, TURN_EXCERPT} from './cockpit.ts';
import type {AppEnv} from './env.ts';

const chat = (id: string, more: Partial<ChatItem> = {}): ChatItem => ({id, title: id, updatedAt: '2026-12-14T10:00:00Z', status: 'idle', ...more});

test('the cockpit opens with what needs the person, then what works, then coding work, then the latest, at most four', () => {
  const chats = [
    chat('old', {updatedAt: '2026-12-01T10:00:00Z'}),
    chat('recent', {updatedAt: '2026-12-14T12:00:00Z'}),
    chat('coder', {updatedAt: '2026-12-10T10:00:00Z', branch: 'feat/x'}),
    chat('running', {status: 'running'}),
    chat('approval', {status: 'suspended', suspension: {kind: 'approval'}, updatedAt: '2026-12-02T10:00:00Z'}),
    chat('failed', {status: 'errored', updatedAt: '2026-12-13T10:00:00Z'}),
    chat('settled', {settledAt: '2026-12-14T11:00:00Z', updatedAt: '2026-12-14T13:00:00Z'}),
    chat('compared', {status: 'running', compared: {id: 'g', count: 2}}),
  ];
  assert.equal(MAX_DEFAULT_PANES, 4);
  assert.deepEqual(defaultPanes(chats), ['failed', 'approval', 'running', 'coder']);
  assert.deepEqual(byPriority(chats).map(each => each.id), ['failed', 'approval', 'running', 'compared', 'coder', 'recent', 'old', 'settled']);
  assert.deepEqual(defaultPanes([chat('a'), chat('b', {updatedAt: '2026-12-15T10:00:00Z'})]), ['b', 'a'], 'fewer chats than panes: all of them, latest first');
  assert.deepEqual(cockpitCounts([chats[3]!, chats[4]!, chats[0]!]), {panes: 3, running: 1, waiting: 1});
});

test('the chosen panes are kept per account and Project, and unreadable storage keeps nothing', () => {
  const kept = new Map<string, string>();
  const storage = {getItem: (key: string) => kept.get(key) ?? null, setItem: (key: string, value: string) => void kept.set(key, value)};
  assert.equal(readPanes(storage, '4', null), undefined, 'never chosen');
  savePanes(storage, '4', 'atlas', ['a', 'b', 'a']);
  savePanes(storage, '4', null, ['c']);
  assert.deepEqual([readPanes(storage, '4', 'atlas'), readPanes(storage, '4', null), readPanes(storage, '5', 'atlas')], [['a', 'b'], ['c'], undefined]);
  assert.deepEqual([panesKey('4', null), panesKey('4', 'atlas')], ['aux.cockpit.panes.v1:4:global', 'aux.cockpit.panes.v1:4:atlas']);
  savePanes(storage, '4', 'atlas', []);
  assert.deepEqual(readPanes(storage, '4', 'atlas'), [], 'none chosen is a choice too');
  kept.set(panesKey('4', 'bad'), '{not json');
  assert.equal(readPanes(storage, '4', 'bad'), undefined);
  const throwing = {getItem() { throw new Error('blocked'); }, setItem() { throw new Error('blocked'); }};
  assert.doesNotThrow(() => savePanes(throwing, '4', null, ['a']));
  assert.equal(readPanes(throwing, '4', null), undefined);
});

test('a pane keeps the latest turns: the person’s words, the agent’s answer and its latest tool names, never their payloads', () => {
  const rows = [
    {id: '1', msg: {role: 'user', content: 'First **question**', timestamp: 1}},
    {id: '2', msg: {role: 'assistant', content: [{type: 'text', text: 'First answer'}], timestamp: 2}},
    {id: '3', msg: {role: 'user', content: [{type: 'text', text: 'Fix the build'}], timestamp: 3}},
    {id: '4', msg: {role: 'assistant', content: [{type: 'thinking', thinking: 'hmm'}, {type: 'toolCall', id: 't1', name: 'read_file', arguments: {path: '/a'.repeat(5000)}}], timestamp: 4}},
    {id: '5', msg: {role: 'toolResult', toolCallId: 't1', toolName: 'read_file', content: [{type: 'text', text: 'x'.repeat(9000)}], isError: false, timestamp: 5}},
    {id: '6', msg: {role: 'assistant', content: [{type: 'toolCall', id: 't2', name: 'bash', arguments: {}}, {type: 'toolCall', id: 't3', name: 'read_file', arguments: {}}, {type: 'text', text: 'Done: `pnpm build` passes.'}], timestamp: 6}},
    {id: '7', msg: {role: 'steering', id: 's', content: 'Also run the tests', timestamp: 7}},
    {id: '8', msg: {role: 'steering', id: 's2', content: 'From another agent', sourceRole: 'system-message', timestamp: 8}},
  ];
  assert.deepEqual(extractRecentTurns(rows, 3), [
    {id: '3', role: 'user', text: 'Fix the build', tools: []},
    {id: '4', role: 'assistant', text: 'Done: pnpm build passes.', tools: ['bash', 'read_file']},
    {id: '7', role: 'user', text: 'Also run the tests', tools: []},
  ]);
  assert.equal(extractRecentTurns(rows).length, 4);
  const long = extractRecentTurns([{id: '1', msg: {role: 'user', content: 'word '.repeat(400)}}])[0]!.text;
  assert.ok(long.length === TURN_EXCERPT && long.endsWith('…'));
  assert.deepEqual(extractRecentTurns(undefined, 4, '**Plan** ready'), [{id: 'preview', role: 'assistant', text: 'Plan ready', tools: []}], 'no transcript: the preview stands in');
  assert.deepEqual([extractRecentTurns([], 4), extractRecentTurns([null, {msg: 5}], 4, '')], [[], []]);
});

test('columns follow the cockpit’s width and never outnumber the panes; running and waiting agents are steered', () => {
  assert.deepEqual([cockpitColumns(4, 500), cockpitColumns(4, 759), cockpitColumns(4, 760), cockpitColumns(4, 1239), cockpitColumns(4, 1240), cockpitColumns(4, 1679), cockpitColumns(6, 1680), cockpitColumns(2, 2000), cockpitColumns(0, 2000)],
    [1, 1, 2, 2, 3, 3, 4, 2, 1]);
  assert.deepEqual(['running', 'suspended', 'idle', 'errored', 'aborted', 'interrupted'].map(isSteerStatus), [true, true, false, false, false, false]);
});

// ---- In a document

const browser = new Window({url: 'http://localhost/'});
for (const name of ['window', 'document', 'navigator', 'HTMLElement', 'Element', 'Node', 'matchMedia', 'getComputedStyle', 'requestAnimationFrame', 'cancelAnimationFrame', 'localStorage', 'CustomEvent'] as const)
  Object.defineProperty(globalThis, name, {value: name === 'window' ? browser : browser[name as 'document'], configurable: true, writable: true});
Object.assign(globalThis, {
  IS_REACT_ACT_ENVIRONMENT: true, ResizeObserver: class {observe() {} disconnect() {}},
  addEventListener: browser.addEventListener.bind(browser), removeEventListener: browser.removeEventListener.bind(browser),
});

let vite: ViteDevServer;
let act: typeof import('react').act;
let mount: (env: AppEnv, projectId?: string | null) => Promise<void>;
let unmount = () => {};
{
  const {createServer} = await import('vite');
  vite = await createServer({configFile: false, root: path.join(import.meta.dirname, '../..'), appType: 'custom', logLevel: 'error', server: {middlewareMode: true, hmr: false, ws: false}, optimizeDeps: {noDiscovery: true, include: []}});
  const {WorktreeCockpit} = (await vite.ssrLoadModule('/src/app/WorktreeCockpit.tsx')) as typeof import('./WorktreeCockpit.tsx');
  const react = await import('react');
  const {createRoot} = await import('react-dom/client');
  act = react.act;
  mount = async (env, projectId = null) => {
    unmount();
    browser.document.body.innerHTML = '';
    const root = createRoot(browser.document.body.appendChild(browser.document.createElement('div')) as unknown as HTMLElement);
    await act(async () => root.render(react.createElement(WorktreeCockpit, {env, projectId})));
    await settled();
    unmount = () => act(() => root.unmount());
  };
}
after(() => (unmount(), vite.close()));

const settled = () => act(async () => void (await new Promise(resolve => setTimeout(resolve, 5))));
const until = async (done: () => boolean, what: string) => {
  for (const end = Date.now() + 5_000; !done() && Date.now() < end; ) await settled();
  assert.ok(done(), `${what} did not happen within 5 s`);
};
const all = <Kind extends Element = HTMLElement>(selector: string, from: ParentNode = browser.document as unknown as ParentNode) => [...from.querySelectorAll(selector)] as unknown as Kind[];
const text = (element: Element | undefined) => element?.textContent?.trim() ?? '';
const pane = (id: string) => all(`.app-cockpit-pane[data-row="${id}"]`)[0]!;
const button = (label: string, from?: ParentNode) => all<HTMLButtonElement>('button', from).find(each => text(each) === label || each.getAttribute('aria-label') === label)!;
const press = async (element: HTMLElement) => (await act(async () => element.click()), settled());
const type = (input: HTMLInputElement, value: string) => act(async () => {
  Object.getOwnPropertyDescriptor(browser.HTMLInputElement.prototype, 'value')!.set!.call(input, value);
  input.dispatchEvent(new browser.Event('input', {bubbles: true}) as unknown as Event);
});
const submit = async (form: Element) => (await act(async () => void form.dispatchEvent(new browser.Event('submit', {bubbles: true, cancelable: true}) as unknown as Event)), settled());

const CHATS: ChatItem[] = [
  chat('r1', {title: 'Build the parser', status: 'running', branch: 'feat/parser', isCoder: true, projectId: 'p1', updatedAt: '2026-12-14T09:00:00Z'}),
  chat('s1', {title: 'Deploy preview', status: 'suspended', suspension: {kind: 'approval', id: 'sp1', toolCallId: 'tc1'}, projectId: 'p1', updatedAt: '2026-12-14T08:00:00Z'}),
  chat('q1', {title: 'Pick a name', status: 'suspended', suspension: {kind: 'ask-user-question', id: 'sp2', toolCallId: 'tc2', request: {questions: [{question: 'Which name?'}]}}, updatedAt: '2026-12-14T07:00:00Z'}),
  chat('i1', {title: 'Write the docs', previewText: 'The **docs** are drafted.', updatedAt: '2026-12-14T06:00:00Z'}),
  chat('o1', {title: 'Old cleanup', updatedAt: '2026-11-01T06:00:00Z'}),
];

function cockpitEnv(more: {gitProject?: boolean} = {}) {
  const calls: [string, Record<string, unknown>][] = [], opened: string[] = [], toasts: unknown[] = [];
  const listeners: ((event: BusEvent) => void)[] = [];
  let chats = [...CHATS];
  const query = async (path: string, input: Record<string, unknown> = {}) => {
    calls.push([path, input]);
    if (path === 'sessions.listPreviewItems') return chats;
    if (path === 'projects.list') return [{id: 'p1', name: 'Atlas', workspacePath: '/code/atlas'}, {id: 'p2', name: 'Harbour', workspacePath: '/code/harbour'}];
    if (path === 'projects.get') return {id: input.projectId, name: 'Atlas', newChat: {git: more.gitProject ?? true, workspace: 'local'}};
    if (path === 'sessions.liveToolCalls') return [{type: 'toolCall', id: 'live', name: 'bash', arguments: {command: 'pnpm test'}}];
    if (path === 'sessions.get') return input.sessionId === 'n1' ? chat('n1', {title: 'Add a flag', status: 'running', worktree: true, projectId: 'p1'}) : null;
    if (path === 'sessions.transcriptPage') {
      // An older daemon has no transcript page for the docs chat: its preview stands in.
      if (input.sessionId === 'i1') throw Object.assign(new Error('No procedure found on path "sessions.transcriptPage"'), {code: 'NOT_FOUND'});
      return {generation: 'g', runs: [], rows: input.sessionId === 'r1' ? [
        {id: '1', msg: {role: 'user', content: 'Write the parser', timestamp: 1}},
        {id: '2', msg: {role: 'assistant', content: [{type: 'toolCall', id: 't', name: 'read_file', arguments: {}}, {type: 'text', text: 'Reading the grammar first.'}], timestamp: 2}},
      ] : []};
    }
    throw new Error(`unexpected ${path}`);
  };
  const mutate = async (path: string, input: Record<string, unknown> = {}) => {
    calls.push([path, input]);
    return path === 'sessions.createAndPrompt' ? {id: 'n1'} : {};
  };
  const env = {
    accountId: '4', isMac: true, bridge: undefined, daemon: {query, mutate},
    toaster: {show: (toast: unknown) => void toasts.push(toast)},
    href: (to: string) => `#${to}`, navigate() {}, open() {}, copy: async () => {},
    openChat: (id: string) => void opened.push(id),
    subscribe: (_names: readonly string[], listener: (event: BusEvent) => void) => (listeners.push(listener), () => {}),
  } as unknown as AppEnv;
  return {env, calls, opened, toasts, listeners, setChats: (next: ChatItem[]) => void (chats = next)};
}

test('the cockpit’s panes: status, branch, live activity, latest turns, and a preview where an older daemon has no transcript', async () => {
  browser.localStorage.clear();
  const {env, calls, opened} = cockpitEnv();
  await mount(env);
  await until(() => all('.app-cockpit-turn').length > 0, 'the panes reading their transcripts');
  assert.deepEqual(all('.app-cockpit-pane').map(each => each.getAttribute('data-row')), ['s1', 'q1', 'r1', 'i1'], 'what needs the person first, then the running one, then the latest');
  assert.equal(text(all('.app-cockpit__counts')[0]), '4 panes · 1 running · 2 waiting');
  const parser = pane('r1');
  assert.deepEqual([text(all('.app-cockpit-pane__title', parser)[0]), text(all('.app-cockpit-branch', parser)[0]), text(all('.app-cockpit-chip', parser)[0]), text(all('.app-badge', parser)[0])],
    ['Build the parser', 'feat/parser', 'Atlas', 'Running']);
  assert.deepEqual(all('.app-cockpit-turn', parser).map(turn => [text(all('.app-cockpit-turn__role', turn)[0]), text(all('.app-cockpit-turn__text', turn)[0]), text(all('.app-cockpit-turn__tools', turn)[0])]),
    [['You', 'Write the parser', ''], ['Agent', 'Reading the grammar first.', 'read_file']]);
  await until(() => text(all('.app-cockpit-pane__activity', parser)[0]).length > 0, 'the running pane showing what it does now');
  assert.ok(calls.some(([path, input]) => path === 'sessions.liveToolCalls' && input.sessionId === 'r1'));
  assert.equal(all('.app-cockpit-pane__activity', pane('i1')).length, 0, 'an idle agent has no live line');
  assert.deepEqual(all('.app-cockpit-turn__text', pane('i1')).map(text), ['The docs are drafted.']);
  assert.deepEqual(calls.find(([path]) => path === 'sessions.listPreviewItems')?.[1], {accountId: 4, order: 'desc', routines: 'include', compare: 'lead', limit: 50});
  await press(all<HTMLAnchorElement>('.app-cockpit-pane__title', parser)[0]!);
  await press(button('Open Build the parser'));
  assert.deepEqual(opened, ['r1', 'r1']);
});

test('a pane answers its agent in place: Approve, a quick reply, a steer while it runs and a follow-up once idle', async () => {
  browser.localStorage.clear();
  const {env, calls, toasts} = cockpitEnv();
  await mount(env);
  await press(button('Approve', pane('s1')));
  assert.deepEqual(calls.findLast(([path]) => path === 'sessions.resolveSuspension'), ['sessions.resolveSuspension', {accountId: 4, sessionId: 's1', toolCallId: 'tc1', suspensionId: 'sp1', response: {verdict: 'allow', always: false}}]);
  await press(button('Reply', pane('q1')));
  const reply = all<HTMLInputElement>('input[aria-label="Your reply"]', pane('q1'))[0]!;
  await type(reply, 'Aux');
  await submit(all('.app-chat__reply', pane('q1'))[0]!);
  assert.deepEqual(calls.findLast(([path]) => path === 'sessions.resolveSuspension')?.[1], {accountId: 4, sessionId: 'q1', toolCallId: 'tc2', suspensionId: 'sp2', response: {answers: [{header: 'Which name?', answer: 'Aux'}]}});

  const steer = all<HTMLInputElement>('.app-cockpit-pane__composer input', pane('r1'))[0]!;
  assert.deepEqual([steer.placeholder, text(all('.app-cockpit-pane__composer button', pane('r1'))[0])], ['Steer agent…', 'Steer']);
  await type(steer, '  use the new grammar  ');
  const reads = calls.filter(([path]) => path === 'sessions.listPreviewItems').length;
  await submit(all('.app-cockpit-pane__composer', pane('r1'))[0]!);
  assert.deepEqual(calls.findLast(([path]) => path === 'sessions.steer'), ['sessions.steer', {accountId: 4, sessionId: 'r1', prompt: 'use the new grammar'}]);
  assert.equal(steer.value, '', 'a sent steer clears its bar');
  await until(() => calls.filter(([path]) => path === 'sessions.listPreviewItems').length > reads, 'the cockpit reading its chats again');

  const follow = all<HTMLInputElement>('.app-cockpit-pane__composer input', pane('i1'))[0]!;
  assert.deepEqual([follow.placeholder, text(all('.app-cockpit-pane__composer button', pane('i1'))[0])], ['Send follow-up…', 'Send']);
  await type(follow, 'Add examples');
  await press(button('Send', all('.app-cockpit-pane__composer', pane('i1'))[0]!));
  assert.deepEqual(calls.findLast(([path]) => path === 'sessions.queue'), ['sessions.queue', {accountId: 4, sessionId: 'i1', prompt: 'Add examples'}]);
  assert.ok(!calls.some(([path]) => path === 'sessions.prompt'));
  assert.deepEqual(toasts.filter(each => (each as {kind: string}).kind === 'error'), []);
});

test('Add pane adds any open chat, a pane comes off with its X, and the choice is kept for the next visit', async () => {
  browser.localStorage.clear();
  const {env} = cockpitEnv();
  await mount(env, 'p1');
  const menu = all('.app-cockpit-menu')[0]!;
  assert.deepEqual(all('.app-cockpit-menu__title', menu).map(text), ['Old cleanup']);
  await press(all<HTMLButtonElement>('.app-cockpit-menu__item', menu)[0]!);
  assert.deepEqual(all('.app-cockpit-pane').map(each => each.getAttribute('data-row')), ['s1', 'q1', 'r1', 'i1', 'o1'], 'a fifth pane: no cap on how many');
  assert.equal(all('.app-cockpit-chip').length, 0, 'a Project’s cockpit does not name its Project on every pane');
  await press(button('Remove Pick a name from the cockpit'));
  assert.deepEqual(all('.app-cockpit-pane').map(each => each.getAttribute('data-row')), ['s1', 'r1', 'i1', 'o1']);
  assert.equal(browser.localStorage.getItem('aux.cockpit.panes.v1:4:p1'), JSON.stringify(['s1', 'r1', 'i1', 'o1']));
  await mount(env, 'p1');
  assert.deepEqual(all('.app-cockpit-pane').map(each => each.getAttribute('data-row')), ['s1', 'r1', 'i1', 'o1'], 'kept on the next visit');
  for (const id of ['s1', 'r1', 'i1', 'o1']) await press(button(`Remove ${CHATS.find(each => each.id === id)!.title} from the cockpit`));
  assert.deepEqual([all('.app-cockpit-pane').length, text(all('.settings-empty__title')[0])], [0, 'No active panes yet']);
});

test('a new worktree task starts with the Project, Final confirm and a worktree, and its pane appears at once', async () => {
  browser.localStorage.clear();
  const {env, calls} = cockpitEnv();
  await mount(env);
  await press(button('New worktree task'));
  const strip = all('.app-cockpit-dispatch')[0]!;
  await until(() => all<HTMLInputElement>('input[type="checkbox"]', strip)[0]?.checked === true, 'a Git Project checking Worktree');
  assert.deepEqual(calls.findLast(([path]) => path === 'projects.get')?.[1], {accountId: 4, projectId: 'p1'});
  assert.equal(all<HTMLSelectElement>('select[aria-label="Project"]', strip).length, 1, 'every Project’s cockpit asks which Project');
  await type(all<HTMLInputElement>('input[aria-label="Task"]', strip)[0]!, 'Add a --verbose flag');
  await submit(strip);
  const [, created] = calls.findLast(([path]) => path === 'sessions.createAndPrompt')!;
  const {requestId, message, ...rest} = created as {requestId: string; message: {content: unknown; timestamp: number}[]};
  assert.ok(typeof requestId === 'string' && requestId.length > 0);
  assert.deepEqual(message[0]!.content, [{type: 'text', text: 'Add a --verbose flag'}]);
  assert.deepEqual(rest, {accountId: 4, projectId: 'p1', worktree: true, trigger: {type: 'user', source: 'tasks-page'}, runtimeConfig: {finalConfirm: true}});
  assert.ok(pane('n1'), 'the new task is a pane at once');
  assert.equal(all<HTMLInputElement>('input[aria-label="Task"]')[0]!.value, '');
  assert.ok(JSON.parse(browser.localStorage.getItem('aux.cockpit.panes.v1:4:global')!).includes('n1'));
  await until(() => text(all('.app-cockpit-pane__title', pane('n1'))[0]) === 'Add a flag', 'the new pane reading its chat');
});

test('a Project folder without Git starts its task in place; the daemon’s events refresh the panes', async () => {
  browser.localStorage.clear();
  const {env, calls, listeners, setChats} = cockpitEnv({gitProject: false});
  await mount(env, 'p1');
  await press(button('New worktree task'));
  const strip = all('.app-cockpit-dispatch')[0]!;
  await until(() => calls.some(([path]) => path === 'projects.get'), 'the Project read for Git');
  const worktree = all<HTMLInputElement>('input[type="checkbox"]', strip)[0]!;
  assert.deepEqual([worktree.checked, worktree.disabled, all('select', strip).length], [false, true, 0]);
  await type(all<HTMLInputElement>('input[aria-label="Task"]', strip)[0]!, 'Tidy the README');
  await submit(strip);
  assert.equal('worktree' in calls.findLast(([path]) => path === 'sessions.createAndPrompt')![1], false);

  setChats(CHATS.map(each => (each.id === 'r1' ? {...each, status: 'idle', updatedAt: '2026-12-14T11:00:00Z'} : each)));
  await act(async () => listeners.forEach(listener => listener({type: 'session:status-changed', data: {accountId: 4, sessionId: 'r1'}} as unknown as BusEvent)));
  await until(() => all('.app-cockpit-pane__composer input', pane('r1'))[0]?.getAttribute('placeholder') === 'Send follow-up…', 'the stopped agent’s pane following its new status');
  assert.equal(all('.app-cockpit-pane__activity', pane('r1')).length, 0);
});
