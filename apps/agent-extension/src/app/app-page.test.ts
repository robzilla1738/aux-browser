import assert from 'node:assert/strict';
import path from 'node:path';
import {after, test} from 'node:test';
import {Window} from 'happy-dom';
import type {ViteDevServer} from 'vite';
import {createChat} from '../chat/session/store.ts';
import type {Frame} from '../chat/messages.ts';
import {routeOf, type ChatItem} from './chat-row.ts';
import type {AppEnv} from './env.ts';
import {CHATS, standInApp, type AppOptions} from './stand-in.ts';
import type {WorkspaceBrowserEvent, WorkspaceBrowserState} from './WorkspaceBrowser.tsx';

const browser = new Window({url: 'http://localhost/'});
for (const name of ['window', 'document', 'location', 'navigator', 'HTMLElement', 'Element', 'Node', 'MutationObserver', 'customElements', 'matchMedia', 'getComputedStyle', 'requestAnimationFrame', 'cancelAnimationFrame', 'localStorage', 'CustomEvent', 'WheelEvent', 'CSS'] as const)
  Object.defineProperty(globalThis, name, {value: name === 'window' ? browser : browser[name as 'document'], configurable: true, writable: true});
Object.assign(globalThis, {IS_REACT_ACT_ENVIRONMENT: true, ResizeObserver: class {observe() {} disconnect() {}}});

let vite: ViteDevServer;
let act: typeof import('react').act;
let draw: (hash: string, options?: AppOptions, prepare?: (env: AppEnv) => void) => Promise<Awaited<ReturnType<typeof standInApp>>>;
let reroute: (hash: string) => Promise<void>;
let unmount = () => {};

// Prepare the page modules and file preview's highlighting before the tests start. Cold loading inside `act`
// can time out a test and leave its shared React fixture mid-render for every test that follows.
{
  const {createServer} = await import('vite');
  vite = await createServer({configFile: false, root: path.join(import.meta.dirname, '../..'), appType: 'custom', logLevel: 'error', server: {middlewareMode: true, hmr: false, ws: false}, optimizeDeps: {noDiscovery: true, include: []}});
  const {App} = (await vite.ssrLoadModule('/src/app/App.tsx')) as typeof import('./App.tsx');
  const {forgetCode} = await vite.ssrLoadModule('/src/chat/code/data.ts') as typeof import('../chat/code/data.ts');
  await Promise.all([
    vite.ssrLoadModule('/src/app/ChatsPage.tsx'),
    vite.ssrLoadModule('/src/app/Pages.tsx'),
    vite.ssrLoadModule('/src/app/ChatPage.tsx'),
    vite.ssrLoadModule('/src/app/ChatAside.tsx'),
    vite.ssrLoadModule('/src/chat/code/CanvasPanel.tsx'),
    // The Files editor is its own chunk; loaded here, a file opens at once as it does once the app has fetched it.
    (vite.ssrLoadModule('/src/chat/code/QuickOpen.tsx') as Promise<typeof import('../chat/code/QuickOpen.tsx')>).then(quick => quick.preloadCodeEditor()),
    vite.ssrLoadModule('/src/app/RoutineDetails.tsx'),
    vite.ssrLoadModule('/src/app/ComparePage.tsx'),
    vite.ssrLoadModule('/src/app/GitHubInbox.tsx'),
    vite.ssrLoadModule('/src/app/WorktreeCockpit.tsx'),
    vite.ssrLoadModule('/src/settings/pages/SkillMarkdown.tsx'),
    import('@pierre/diffs').then(({getSharedHighlighter}) => getSharedHighlighter({themes: ['github-light', 'github-dark'], langs: ['markdown']})),
  ]);
  const react = await import('react');
  const {createRoot} = await import('react-dom/client');
  act = react.act;
  let root: ReturnType<typeof createRoot> | undefined;
  draw = async (hash, options, prepare) => {
    const made = await standInApp(options);
    prepare?.(made.env);
    if (root) act(() => root!.unmount());
    // Each stand-in is a new daemon, even when the next scene reuses a chat ID.
    forgetCode();
    browser.document.body.innerHTML = '';
    root = createRoot(browser.document.body.appendChild(browser.document.createElement('div')) as unknown as HTMLElement);
    reroute = async next => { await act(async () => root!.render(react.createElement(App, {env: made.env, hash: next}))); };
    await reroute(hash);
    unmount = () => act(() => root!.unmount());
    const page = routeOf(hash)?.page;
    const path = page === 'chats' ? 'ChatsPage' : page === 'projects' || page === 'project' ? 'Pages' : page === 'chat' || page === 'new' ? 'ChatPage' : page === 'compare' ? 'ComparePage' : page === 'github-inbox' ? 'GitHubInbox' : page === 'cockpit' ? 'WorktreeCockpit' : undefined;
    if (path) await act(async () => { await vite.ssrLoadModule('/src/app/' + path + '.tsx'); });
    await settled();
    return made;
  };
}
after(() => (unmount(), vite.close()));

const settled = () => act(async () => void (await new Promise(resolve => setTimeout(resolve, 5))));
/** Settles until `done` holds (at most 5 s): a lazy module (the Files editor) and the replies it waits on arrive in their
 * own time, and a fixed pause loses the race on a busy machine. */
const until = async (done: () => boolean, what: string) => {
  for (const end = Date.now() + 5_000; !done() && Date.now() < end; ) await settled();
  assert.ok(done(), `${what} did not happen within 5 s`);
};
const all = <Kind extends Element = HTMLElement>(selector: string) => [...browser.document.querySelectorAll(selector)] as unknown as Kind[];
/** Open the row menus without also opening dialogs that share the menu styling. */
const openMenus = () => act(async () => {
  all('.kit-menu[popover]:not([role="dialog"])').forEach(menu => menu.dispatchEvent(Object.assign(new browser.Event('beforetoggle'), {newState: 'open'}) as unknown as Event));
  await settled();
});
const labelOf = (element: Element) => [...element.childNodes].filter(node => !(node as Element).classList?.contains('kit-menu__shortcut')).map(node => node.textContent).join('').trim();
const texts = (selector: string) => all(selector).map(element => labelOf(element));
const named = (label: string) => all<HTMLButtonElement>('button').find(each => labelOf(each) === label || each.getAttribute('aria-label') === label)!;
const click = async (label: string) => (await act(async () => named(label).click()), settled());

test('an open chat yields the first read to its transcript and refreshes supporting reads after a status change', async () => {
  const history = Promise.withResolvers<[]>();
  let status = 'idle';
  let chat!: ReturnType<typeof createChat>;
  const reads: string[] = [];
  await draw('#/u/4/tasks/c1', undefined, env => {
    const original = env.daemon.query;
    const query: AppEnv['daemon']['query'] = async (path, input) => {
      if (path === 'sessions.messages') return history.promise;
      if (path === 'sessions.get') return {...await original(path, input) as object, status};
      if (path === 'sessions.files.list') reads.push(path);
      // The chat's Aux Code agents, none under way: one under way is read again every second (UNDER_WAY_MS), a read that
      // is not the status change's and that a slow run's 850 ms wait below used to catch.
      if (path === 'sessions.listPreviewItems' && input && 'starterId' in input) {
        reads.push(path);
        return ((await original(path, input)) as {status?: string}[]).map(agent => ({...agent, status: 'idle'}));
      }
      return original(path, input);
    };
    env.daemon = {...env.daemon, query};
    chat = createChat({
      sessionId: 'c1', source: 'tasks-page', daemon: env.daemon,
      openStream: () => ({send: () => 'fixture-command', sendConfirmed: async () => {}, close() {}}),
      now: Date.now, later: (run, ms) => setTimeout(run, ms), onCreated() {},
    });
    env.openedChat = () => (void chat.open(), chat);
  });
  assert.deepEqual(reads, []);
  await act(async () => { history.resolve([]); });
  await settled();
  assert.deepEqual(reads.sort(), ['sessions.files.list', 'sessions.listPreviewItems']);
  reads.length = 0;
  status = 'interrupted';
  await act(async () => { await chat.refresh(); });
  await until(() => reads.length >= 2, 'the interrupted chat reading its files and previews again');
  assert.deepEqual(reads.sort(), ['sessions.files.list', 'sessions.listPreviewItems']);
});

/** Draws chat `id` with the messages and record the daemon answers for it. */
const drawChat = (id: string, messages: unknown[], record: object) => draw(`#/u/0/tasks/${id}`, undefined, env => {
  const original = env.daemon.query;
  const query: AppEnv['daemon']['query'] = async (path, input) =>
    path === 'sessions.messages' ? messages : path === 'sessions.get' ? {id, status: 'idle', ...record} : original(path, input);
  env.daemon = {...env.daemon, query};
  const chat = createChat({
    sessionId: id, source: 'tasks-page', daemon: env.daemon,
    openStream: () => ({send: () => 'fixture-command', sendConfirmed: async () => {}, close() {}}),
    now: Date.now, later: (run, ms) => setTimeout(run, ms), onCreated() {},
  });
  env.openedChat = () => (void chat.open(), chat);
});

// A Claude Code session continued in Aux, as the daemon writes it (apps/daemon/test/native-sessions/continued-chat-rows.test.mjs
// continues one of this shape): the 790 candidate's page threw on its first row and showed only "Something went wrong".
const STARTED = Date.parse('2026-12-10T09:00:00Z');
const cliReply = (seconds: number, text: string, input: number, output: number) => ({role: 'assistant', content: [{type: 'text', text}], api: 'aux-provider-cli',
  provider: 'claude-code', model: 'claude-sonnet-4-5', usage: {input, output, cacheRead: 0, cacheWrite: 0, totalTokens: input + output, cost: {input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0}},
  stopReason: 'stop', timestamp: STARTED + seconds * 1000});
const CONTINUED = [
  {role: 'session-origin', tool: 'claude', sessionId: '0b6f1c52-5d7e-4f0a-9a43-2c1e8f7d6b90', date: STARTED, mode: 'same', follow: true, continuedAt: STARTED + 3_600_000, timestamp: STARTED - 1},
  {role: 'user', content: [{type: 'text', text: 'Add a subtract function to app.py with a test'}], timestamp: STARTED},
  cliReply(5, 'I added subtract(a, b) to app.py and a test in test_app.py.', 10, 20),
  {role: 'user', content: [{type: 'text', text: 'Now explain what you changed in one line'}], timestamp: STARTED + 30_000},
  cliReply(34, 'app.py gained subtract(a, b), covered by test_app.py.', 12, 14),
];
const CONTINUED_CHAT = {title: 'Subtract function for the demo app', model: {provider: 'claude-code', modelId: 'default', thinkingLevel: 'medium', fastMode: false},
  trigger: {type: 'continued', origin: {tool: 'claude', nativeId: '0b6f1c52-5d7e-4f0a-9a43-2c1e8f7d6b90', key: 'claude:0b6f1c52-5d7e-4f0a-9a43-2c1e8f7d6b90', continuedAt: STARTED + 3_600_000, created: STARTED, follow: true}}};

test('a chat continued from Claude Code draws: where it came from and when, then both turns', async () => {
  await drawChat('n_continued', CONTINUED, CONTINUED_CHAT);
  const page = browser.document.body.textContent ?? '';
  assert.doesNotMatch(page, /Something went wrong/);
  assert.deepEqual(all('[role="note"].chat-handoff').map(note => note.getAttribute('aria-label')), ['Continued from Claude Code · Dec 10']);
  for (const said of ['Add a subtract function to app.py with a test', 'I added subtract(a, b) to app.py and a test in test_app.py.', 'app.py gained subtract(a, b), covered by test_app.py.'])
    assert.ok(page.includes(said), said);
});

test('the chat PR chip keeps GitHub one click away on an older daemon and the issue chip opens its URL', async () => {
  for (const kind of ['pull', 'issue'] as const) {
    const subject = {kind, title: 'Check progress', state: 'open', number: 23, url: `https://github.com/o/r/${kind === 'pull' ? 'pull' : 'issues'}/23`};
    const checks: unknown[] = [];
    const {went} = await draw(`#/u/4/tasks/header-${kind}`, undefined, env => {
      const query = env.daemon.query;
      env.daemon = {...env.daemon, query: async (path, input) => {
        if (path === 'code.status') return {repo: false, subject};
        if (path === 'sessions.get') return {id: `header-${kind}`, title: 'Progress', status: 'idle'};
        if (path === 'code.prChecks') { checks.push(input); throw new Error('Unknown procedure code.prChecks'); }
        return query(path, input);
      }};
    });
    const chip = all('.app-subject-chip')[0]!;
    assert.equal(chip.getAttribute('title'), `${kind === 'pull' ? 'PR' : 'Issue'} #23 · Check progress`);
    assert.deepEqual(checks, []);
    if (kind === 'issue') {
      assert.equal(chip.tagName, 'A');
      await act(async () => chip.click());
      assert.deepEqual(went.filter(([action]) => action === 'open'), [['open', subject.url]]);
      continue;
    }
    assert.equal(chip.tagName, 'BUTTON');
    const panel = all('.code-pr-checks')[0]!;
    assert.equal(chip.getAttribute('popovertarget'), panel.id);
    const toggle = (newState: 'open' | 'closed') => panel.dispatchEvent(Object.assign(new browser.Event('beforetoggle'), {newState}) as unknown as Event);
    await act(async () => { toggle('open'); });
    assert.deepEqual(checks, [{accountId: 4, sessionId: 'header-pull', number: 23}]);
    assert.match(panel.textContent ?? '', /Checks are unavailable here/);
    const link = panel.querySelector('a')!;
    assert.deepEqual([link.textContent, link.href], ['Open PR on GitHub', subject.url]);
    link.focus();
    await act(async () => { toggle('closed'); });
    assert.equal(browser.document.activeElement, chip);
  }
});

test('the open chat receives developer picks at first load and after a hash change', async t => {
  const route = '#/u/4/tasks/c3';
  const taken: string[] = [];
  Object.defineProperty(globalThis, 'chrome', {configurable: true, value: {
    tabs: {getCurrent: async () => ({id: 1})},
    runtime: {
      onMessage: {addListener() {}, removeListener() {}},
      sendMessage: async (event: {type: string; id: string}) => {
        if (event.type === 'developer:take') taken.push(event.id);
      },
    },
  }});
  t.after(() => { Reflect.deleteProperty(globalThis, 'chrome'); browser.history.replaceState(null, '', '/'); });
  browser.history.replaceState(null, '', route + '?developer=first');
  await draw(route);
  const frame = all('.chat-frame')[0];
  const changeHash = (hash: string) => act(async () => {
    browser.history.replaceState(null, '', hash);
    browser.dispatchEvent(new browser.Event('hashchange'));
  });
  await changeHash(route + '?developer=second');
  await changeHash(route + '?developer=second&other=1');
  assert.deepEqual(taken, ['first', 'second']);
  assert.equal(all('.chat-frame')[0], frame);
});

test('each action navigation runs once on the already-open coding chat', async () => {
  const route = '#/u/4/tasks/c4';
  const {went} = await draw(route + '?action=plan-panel');
  const frame = all('.chat-frame')[0];
  assert.deepEqual(texts('.app-panel__tab-title'), ['Plan']);
  await reroute(route + '?action=changes');
  assert.deepEqual(texts('.app-panel__tab-title'), ['Plan', 'Changes']);
  await reroute(route);
  await reroute(route + '?action=plan-panel');
  assert.equal(all('.app-panel [role="tab"][aria-selected="true"]')[0]?.textContent, 'Plan');
  assert.equal(all('.chat-frame')[0], frame);
  assert.deepEqual(went.filter(([name]) => name === 'navigate'), Array(3).fill(['navigate', '/u/4/tasks/c4', 'replace']));
});

test('citing a passage focuses the main composer and delegates jumps to its transcript', async t => {
  await drawChat('cited', CONTINUED, CONTINUED_CHAT);
  const page = all('.app-chat-page')[0]!;
  const frame = page.querySelector<HTMLElement>(':scope > .chat-frame')!;
  const reply = browser.document.querySelector('.app-chat-page > .chat-frame .chat-run[data-role="assistant"]')!;
  const turn = reply.closest('.chat-turn[data-turn]') as unknown as HTMLElement;
  const side = document.createElement('aside');
  side.className = 'app-panel';
  side.innerHTML = '<div class="chat-frame"><div class="chat-list"></div><input class="composer-field"></div>';
  page.prepend(side);
  side.querySelector('input')!.focus();
  t.mock.method(browser.Range.prototype, 'getBoundingClientRect', () => new browser.DOMRect(40, 40, 80, 20));
  await act(async () => {
    browser.getSelection().selectAllChildren(reply);
    browser.document.dispatchEvent(new browser.Event('selectionchange'));
  });
  await until(() => Boolean(named('Cite')), 'selection toolbar');
  await click('Cite');
  const mainComposer = frame.querySelector('.composer-field')!;
  await until(() => document.activeElement === mainComposer, 'main composer focus');
  const jump = frame.querySelector<HTMLButtonElement>('.chip__jump')!;
  const scroller = frame.querySelector<HTMLElement>('.chat-list')!;
  let requested: string | undefined;
  scroller.addEventListener('aux:jump-to-turn', event => {
    requested = (event as CustomEvent<{turnKey: string}>).detail.turnKey;
    event.preventDefault();
  }, {once: true});
  await act(async () => jump.click());
  assert.equal(requested, turn.dataset.turn);
  // Conversation's own `aux:jump-to-turn` listener pulses the turn (`""`), preventing ChatPage's DOM fallback (`"true"`).
  assert.equal(turn.dataset.jumpPulse, '');

  // A transcript without a jump listener gets the DOM fallback.
  const fallback = document.createElement('div');
  fallback.className = 'chat-list';
  const target = turn.cloneNode(false) as HTMLElement;
  fallback.append(target);
  frame.prepend(fallback);
  fallback.scrollTop = 30;
  const wheel: number[] = [];
  fallback.addEventListener('wheel', event => wheel.push(event.deltaY));
  const scroll = t.mock.method(target, 'scrollIntoView');
  await act(async () => jump.click());
  assert.deepEqual(wheel, [-1]);
  assert.deepEqual(scroll.mock.calls[0]?.arguments, [{block: 'center', behavior: 'auto'}]);
  assert.equal(target.dataset.jumpPulse, 'true');
  await until(() => !target.dataset.jumpPulse, 'jump pulse expiry');
});

test('the Chats page: the composer, the Projects, then every chat under its day with its mark; a filter narrows the list', async () => {
  await draw('#/u/4/tasks/');
  assert.deepEqual([all('.composer').length, texts('.app-tile'), texts('.app-day').slice(0, 2), texts('main.app .app-chat__title > span:first-child')], [1, ['Atlas', 'Harbour notes'], ['Today', 'Yesterday'], ['Plan the Lisbon trip', 'Renew the domain', 'Pick the venue', 'Morning brief', 'Fix the build', 'Notes from the call', 'Reply in #general']]);
  assert.deepEqual([texts('main.app .app-badge'), all('main.app .app-chat__title > .app-unread').length, all('main.app .app-chat__preview').length, texts('main.app .app-chat__trailing time').every(time => time.endsWith(' ago')), texts('.app-chips button')], [['Running', 'Awaiting review', 'Awaiting answer', 'Aux Code', 'Failed', 'Remote'], 1, 0, true, ['All', 'Needs you · 3', 'Chats', 'Routines', '#general']]);
  await click('Routines');
  assert.deepEqual(texts('main.app .app-chat__title > span:first-child'), ['Morning brief']);
  // The marks the real list item carries: the routine's and the pin.
  assert.deepEqual([all('main.app [aria-label="Routine"]').length, all('main.app [aria-label="Pinned"]').length], [1, 0], 'filtered to routines: the routine mark, no pin');
});

test('the Chats page: a row opens its chat; Rename saves the title; Delete asks first; the failed and empty states', async () => {
  const {calls, went} = await draw('#/u/4/tasks/');
  await act(async () => all<HTMLAnchorElement>('main.app .app-chat__link')[0]!.click());
  assert.deepEqual(went, [['openChat', 'c1']]);
  await openMenus();
  await act(async () => all<HTMLButtonElement>('main.app .app-chat')[0]!.querySelectorAll<HTMLButtonElement>('.kit-menu__item')[0]!.click());
  const title = all<HTMLInputElement>('dialog[open] input[aria-label="Chat title"]')[0]!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(browser.HTMLInputElement.prototype, 'value')!.set!.call(title, ' Lisbon in March ');
    title.dispatchEvent(new browser.Event('input', {bubbles: true}) as unknown as Event);
  });
  await click('Save');
  assert.deepEqual([calls.findLast(([path]) => path === 'sessions.update'), texts('main.app .app-chat__title > span:first-child')[0]], [['sessions.update', {accountId: 4, sessionId: 'c1', title: 'Lisbon in March'}], 'Lisbon in March']);
  await openMenus();
  await act(async () => [...all<HTMLButtonElement>('main.app .app-chat')[0]!.querySelectorAll<HTMLButtonElement>('.kit-menu__item')].find(item => labelOf(item) === 'Delete')!.click());
  assert.deepEqual([texts('dialog[open] h2'), calls.some(([path]) => path === 'sessions.delete')], [['Delete chat?'], false]);
  await draw('#/u/4/tasks/', {failing: ['sessions.listPreviewItems']});
  assert.deepEqual(texts('.settings-empty__title'), ['Couldn’t load chats']);
  await draw('#/u/4/tasks/', {chats: 'none'});
  assert.deepEqual(texts('.app-chats__none'), ['No chats here yet']);
});

test('the Projects page: its groups and Create; none at all is the empty state; ?mode=create opens the dialog at once', async () => {
  const populated = await draw('#/u/4/projects');
  assert.deepEqual([texts('.app-group[aria-label="Projects"] .app-project a span'), texts('.app-group[aria-label="Archived"] .app-project a span')], [['Atlas', 'Harbour notes'], ['Old site']]);
  assert.ok(texts('.app-projects__actions button').includes('New project'));
  await click('New project');
  assert.deepEqual(populated.went, [['navigate', '/u/4/projects?mode=create']]);
  const {went} = await draw('#/u/4/projects', {projects: 'none'});
  assert.deepEqual(texts('.app-empty h2'), ['Make room for focused work']);
  await click('Create a Project');
  assert.deepEqual(went, [['navigate', '/u/4/projects?mode=create']]);
  await draw('#/u/4/projects?mode=create');
  assert.equal(texts('dialog[open] h2')[0], 'Create Project');
  await draw('#/u/4/projects', {failing: ['projects.list']});
  assert.deepEqual([texts('.settings-empty__title'), texts('.settings-empty button')], [['Projects could not be loaded.'], ['Retry']]);
});

test('the GitHub inbox loads through its projects route and displays the current empty state', async () => {
  await draw('#/u/4/projects?view=github-inbox');
  assert.deepEqual([texts('.app-inbox h1'), texts('.app-inbox-hint')],
    [['GitHub inbox'], ['Create a Project with a GitHub workspace to see its reviews and issues here.']]);
});

test('the GitHub inbox lists a Project on an SSH host beside one here, and says when its host can’t be reached', async () => {
  await draw('#/u/4/projects?view=github-inbox', {sshCode: 'connected', githubInboxOnHost: 'reached'});
  assert.ok(texts('.app-inbox *').some(text => text?.includes('Add the trainer')));
  await draw('#/u/4/projects?view=github-inbox', {sshCode: 'connected', githubInboxOnHost: 'unreachable'});
  assert.ok(texts('.app-inbox *').some(text => text?.includes('Price the Lisbon trains in EUR')), 'the Project here still lists');
  assert.ok(texts('.app-inbox-hint').includes('Aux couldn’t reach this Project’s SSH host. Check the host in Settings › Projects, then refresh.'));
});

for (const [view, label, intent] of [
  ['reviews', 'Work on PR', 'Review pull request'],
  ['failing', 'Work on PR', 'failing CI'],
  ['issues', 'Work on issue', 'Work on issue'],
] as const) {
  test(`GitHub inbox starts a linked chat once for an unlinked ${view} row`, async () => {
    const url = `https://github.com/example/tools/${view === 'issues' ? 'issues' : 'pull'}/42`;
    const pending = Promise.withResolvers<{id: string}>();
    const opened: string[] = [], requests: unknown[] = [];
    const {env} = await draw('#/u/4/projects?view=github-inbox', undefined, env => {
      const original = env.daemon;
      env.daemon = {...original, query: async (path, input) => {
        if (path === 'code.githubInbox') return {projects: [{id: 'tools', name: 'Tools'}], chosen: ['tools'], view, projectLimit: 8};
        if (path === 'code.githubInboxItems') return [{projectId: 'tools', rows: [{id: 'target', number: 42, title: 'CLI output', url, chats: []}]}];
        return original.query(path, input);
      }, mutate: async (path, input) => {
        if (path !== 'sessions.createAndPrompt') return original.mutate(path, input);
        requests.push(input);
        if (requests.length === 1 && view === 'issues') throw new Error('Connection interrupted');
        return pending.promise;
      }};
      env.openChat = id => opened.push(id);
    });
    const action = named(label);
    if (view === 'issues') {
      await act(async () => action.click());
      assert.ok(env.toaster.toasts.get().some(toast => toast.kind === 'error' && toast.title.includes('#42')));
      assert.equal(action.disabled, false);
    }
    await act(async () => { action.click(); action.click(); });
    assert.equal(action.disabled, true);
    assert.equal(action.textContent?.trim(), label);
    assert.equal(requests.length, view === 'issues' ? 2 : 1);
    assert.deepEqual(requests[0], requests.at(-1), 'a retry recovers the original request');
    const request = requests[0] as {requestId: string; message: [{timestamp: number; content: [{text: string}]}]};
    assert.match(request.requestId, /^[0-9a-f-]{36}$/);
    assert.ok(request.message[0].timestamp > 0);
    const text = request.message[0].content[0].text;
    assert.ok(text.includes(intent) && text.includes(url));
    assert.deepEqual(request, {accountId: 4, projectId: 'tools', githubTask: url, requestId: request.requestId,
      trigger: {type: 'user', source: 'tasks-page'}, runtimeConfig: {finalConfirm: true}, message: [{role: 'user', content: [{type: 'text', text}], timestamp: request.message[0].timestamp}]});
    await act(async () => pending.resolve({id: 'linked-chat'}));
    assert.deepEqual(opened, ['linked-chat']);
  });
}

test('a Project’s page: the name saves on Enter and returns on Escape; each tab mounts only when chosen; files leave out AGENTS.md', async () => {
  const {calls} = await draw('#/u/4/projects/atlas');
  const name = all<HTMLInputElement>('input[aria-label="Project name"]')[0]!;
  const type = (value: string) => act(async () => (Object.getOwnPropertyDescriptor(browser.HTMLInputElement.prototype, 'value')!.set!.call(name, value), void name.dispatchEvent(new browser.Event('input', {bubbles: true}) as unknown as Event)));
  const key = (which: string) => act(async () => void name.dispatchEvent(new browser.KeyboardEvent('keydown', {key: which, bubbles: true}) as unknown as Event));
  await type('Atlas rewrite');
  await key('Escape');
  assert.deepEqual([name.value, calls.some(([path]) => path === 'projects.update')], ['Atlas', false]);
  await type('Atlas rewrite');
  await act(async () => void name.dispatchEvent(new browser.FocusEvent('focusout', {bubbles: true}) as unknown as Event));
  await settled();
  assert.deepEqual(calls.find(([path]) => path === 'projects.update'), ['projects.update', {accountId: 4, projectId: 'atlas', name: 'Atlas rewrite'}]);
  await click('Change Project color');
  await click('Change color to emerald');
  assert.deepEqual(calls.find(([path, input]) => path === 'projects.update' && (input as {color?: string}).color), ['projects.update', {accountId: 4, projectId: 'atlas', color: 'emerald'}]);
  assert.deepEqual([texts('.app-tabs button'), texts('.app-chat__title > span:first-child'), all('.app-card').length, all('.composer').length], [['Chats', 'Cockpit', 'Routines', 'Personalize'], ['Plan the Lisbon trip', 'Notes from the call'], 0, 1]);
  // Under the Project's own chats, the latest sessions other tools left in its folders (Continue in Aux, plan 1.2).
  assert.deepEqual([texts('.app-other-tools h2'), texts('.app-other-tools__open strong')], [['In other tools'], ['Move the map tiles to the new CDN', 'Fix the flaky geocoder test', 'Write the release notes for 2.4', 'Plan the offline mode', 'Explain the tile cache eviction']]);
  await click('Routines');
  assert.deepEqual([texts('.app-plain-row strong'), texts('.app-plain-row small')], [['Weekly review'], ['Every Friday 4PM']]);
  await click('Personalize');
  assert.deepEqual([texts('.app-card > header strong'), texts('.app-file__name'), all('.app-plain-row').length], [['Files', 'Instruction', 'Project models', 'New chats', 'Dictation vocabulary', 'MCP servers', 'Linear issues'], ['brief.pdf', 'budget.xlsx', 'notes'], 0]);
  // Atlas is a git repository: where its new chats start is chosen here and saved as it is chosen.
  const start = document.querySelector('[aria-label="Start new chats in"]') as unknown as HTMLSelectElement;
  await act(async () => void ((start.value = start.options[1]!.value), start.dispatchEvent(new browser.Event('change', {bubbles: true}) as unknown as Event)));
  await settled();
  assert.deepEqual(calls.find(([path]) => path === 'projects.setWorkspace'), ['projects.setWorkspace', {accountId: 4, id: 'atlas', workspace: 'worktree'}]);
});

test('the worktree cockpit: a Project’s Cockpit tab spans the window under its column, the Chats page links the cockpit, and its addresses open it', async () => {
  const {env} = await draw('#/u/4/projects/atlas');
  assert.equal(all('.app-cockpit-wide').length, 0, 'the Cockpit tab mounts only when chosen');
  await click('Cockpit');
  await until(() => all('.app-cockpit-wide .app-cockpit-pane').length > 0, 'the Cockpit tab drawing its panes');
  // The panes sit outside the 736 px column; the Project's own header, composer and tabs stay inside it.
  assert.deepEqual([all('.app-column .app-cockpit').length, all('.app-column[data-wide-tab] .app-tabs').length, all('.app-cockpit-wide .app-cockpit__grid').length],
    [0, 1, 1]);
  assert.ok(all('.app-cockpit-pane__title').map(each => each.textContent).includes('Plan the Lisbon trip'));
  await draw('#/u/4/tasks/');
  const link = all<HTMLAnchorElement>('.app-inbox-actions a').find(each => labelOf(each) === 'Cockpit');
  assert.equal(link?.getAttribute('href'), env.href('/u/4/projects?view=cockpit'));
  await draw('#/u/4/projects?view=cockpit');
  await until(() => all('.app-cockpit-pane').length > 0, 'the cockpit page drawing its panes');
  assert.deepEqual([all('main.app[data-page="cockpit"]').length, texts('.app-cockpit h1'), texts('.app-crumbs strong')], [1, ['Worktree cockpit'], ['Worktree cockpit']]);
  await draw('#/u/4/projects/atlas?view=cockpit');
  await until(() => texts('.app-crumbs a').includes('Atlas'), 'the Project’s cockpit naming its Project');
  assert.deepEqual(texts('.app-crumbs a'), ['Projects', 'Atlas']);
});

test('a Project’s chats are the Chats page’s rows: status, worktree branch, settle with Undo, and kept current by the daemon’s events', async () => {
  const [lisbon, , , , , notes] = CHATS;
  const events: ((event: {name: string; data: Record<string, unknown>}) => void)[] = [];
  let reads = 0;
  const {calls, env} = await draw('#/u/4/projects/atlas', {chats: [
    {...lisbon!, cwd: '/Users/someone/Aux/projects/atlas/.aux/worktrees/fix-map', worktree: true},
    {...notes!, branch: 'aux/notes', cwd: '/Users/someone/Aux/projects/atlas'},
  ]}, env => {
    const {query, mutate} = env.daemon;
    env.daemon = {...env.daemon,
      query: async (path, input) => (path === 'sessions.listPreviewItems' ? reads++ : 0, query(path, input)),
      mutate: async (path, input) => path === 'sessions.settleMany' ? (calls.push([path, input]), {changed: (input as {sessionIds: string[]}).sessionIds}) : mutate(path, input)};
    env.subscribe = (_patterns, listener) => (events.push(listener), () => {});
  });
  assert.deepEqual([texts('.app-chat__title > span:first-child'), texts('.app-chat__branch'), texts('.app-chat .app-badge[data-tone]')], [['Plan the Lisbon trip', 'Notes from the call'], ['fix-map', 'aux/notes'], ['Running']]);
  assert.equal(all('.app-chat__branch')[0]?.getAttribute('title'), '/Users/someone/Aux/projects/atlas/.aux/worktrees/fix-map');
  await click('Settle Notes from the call');
  assert.deepEqual(calls.find(([path]) => path === 'sessions.settleMany'), ['sessions.settleMany', {accountId: 4, sessionIds: ['c5'], settled: true}]);
  const settled = env.toaster.toasts.get().find(toast => toast.title === 'Chat settled');
  assert.equal(settled?.action?.label, 'Undo');
  await act(async () => settled!.action!.run());
  assert.deepEqual(calls.findLast(([path]) => path === 'sessions.settleMany'), ['sessions.settleMany', {accountId: 4, sessionIds: ['c5'], settled: false}]);
  const before = reads;
  await act(async () => events.forEach(listener => listener({name: 'session:status-changed', data: {accountId: 4, sessionId: 'c1', status: 'idle'}})));
  await until(() => reads > before, 'the Project chats reading again after a status change');
  await act(async () => all<HTMLAnchorElement>('.app-chat__link')[0]!.click());
});

test('Needs you answers in place: Approve and Deny resolve the suspension, a lone question takes a quick reply, and more opens the chat', async () => {
  const [, domain, venue] = CHATS;
  const asked: string[] = [];
  const {calls, went, env} = await draw('#/u/4/tasks/', {chats: [
    {...domain!, suspension: {kind: 'action-confirmation', toolCallId: 't2', id: 's2', request: {title: 'Renew'}}},
    {...venue!, suspension: {kind: 'ask-user-question', toolCallId: 't7', id: 's7', request: {questions: [{header: 'Venue', question: 'Which of the three venues do you prefer?', options: [{label: 'Harbour'}, {label: 'Garden'}]}]}}},
    {id: 'a1', title: 'Deploy the site', updatedAt: new Date().toISOString(), status: 'suspended', needsYouReason: 'approval', suspension: {kind: 'approval'}},
    {id: 'q2', title: 'Fill the form', updatedAt: new Date().toISOString(), status: 'suspended', suspension: {kind: 'ask-user-question', toolCallId: 't9', id: 's9', request: {questions: [{question: 'Name?'}, {question: 'Email?'}]}}},
  ]}, env => {
    // The daemon's own answer: a resolved chat runs again.
    const {query, mutate} = env.daemon;
    const resolved = new Set<string>();
    env.daemon = {...env.daemon, query: async (path, input) => {
      if (path === 'sessions.get' && (input as {sessionId: string}).sessionId === 'a1') return asked.push('a1'), {id: 'a1', suspension: {kind: 'approval', toolCallId: 't1', id: 's1'}};
      const answer = await query(path, input);
      return path === 'sessions.listPreviewItems' ? (answer as ChatItem[]).map(chat => resolved.has(chat.id) ? {...chat, status: 'running', suspension: null, needsYouReason: null} : chat) : answer;
    }, mutate: async (path, input) => (path === 'sessions.resolveSuspension' && resolved.add((input as {sessionId: string}).sessionId), mutate(path, input))};
  });
  await act(async () => all<HTMLButtonElement>('.app-chips button[data-chip="needs-you"]')[0]!.click());
  await settled();
  const row = (id: string) => all(`.app-chat[data-row="${id}"]`)[0]!;
  const inRow = (id: string, label: string) => [...row(id).querySelectorAll<HTMLButtonElement>('button')].find(each => labelOf(each) === label)!;
  assert.deepEqual([...row('c2').querySelectorAll('.app-chat__actions button')].map(each => [labelOf(each), each.className]), [['Approve', 'kit-button kit-button--default kit-button--xs'], ['Deny', 'kit-button kit-button--ghost kit-button--xs']]);
  await act(async () => inRow('c2', 'Approve').click());
  await settled();
  assert.deepEqual(calls.find(([path]) => path === 'sessions.resolveSuspension'), ['sessions.resolveSuspension', {accountId: 4, sessionId: 'c2', toolCallId: 't2', suspensionId: 's2', response: {verdict: 'confirm'}}]);
  assert.equal(all('.app-chat[data-row="c2"]').length, 0, 'the answered chat leaves Needs you');
  assert.ok(env.toaster.toasts.get().some(toast => toast.title === 'Approved'));

  await act(async () => inRow('a1', 'Deny').click());
  await settled();
  assert.deepEqual([asked, calls.findLast(([path]) => path === 'sessions.resolveSuspension')], [['a1'], ['sessions.resolveSuspension', {accountId: 4, sessionId: 'a1', toolCallId: 't1', suspensionId: 's1', response: {verdict: 'deny', always: false}}]]);

  await act(async () => inRow('c7', 'Reply').click());
  await settled();
  assert.deepEqual([texts('.app-chat[data-row="c7"] .app-chat__question'), texts('.app-chat[data-row="c7"] .app-chat__choices button')], [['Which of the three venues do you prefer?'], ['Harbour', 'Garden']]);
  assert.ok(row('c7').hasAttribute('data-replying'));
  const field = row('c7').querySelector<HTMLInputElement>('.app-chat__reply-input')!;
  await act(async () => void field.dispatchEvent(new browser.KeyboardEvent('keydown', {key: 'Escape', bubbles: true}) as unknown as Event));
  assert.equal(row('c7').querySelector('.app-chat__reply'), null, 'Escape puts the reply away');
  await act(async () => inRow('c7', 'Reply').click());
  await settled();
  await act(async () => inRow('c7', 'Garden').click());
  await settled();
  assert.deepEqual(calls.findLast(([path]) => path === 'sessions.resolveSuspension'), ['sessions.resolveSuspension', {accountId: 4, sessionId: 'c7', toolCallId: 't7', suspensionId: 's7', response: {answers: [{header: 'Venue', answer: 'Garden', selectedIndices: [1]}]}}]);

  await act(async () => inRow('q2', 'Reply').click());
  await settled();
  assert.deepEqual(went.at(-1), ['openChat', 'q2']);
});

test('a Project changes its primary source and opens files from that folder', async () => {
  const folder = '/Users/someone/Documents/Atlas assets';
  const {calls} = await draw('#/u/4/projects/atlas', {bridge: async () => ({status: 'selected', path: folder})});
  await click('Personalize');
  await click('Change working directory');
  await click('Add folder');
  await act(async () => all<HTMLInputElement>('dialog[open] input[type="radio"]')[1]!.click());
  await click('Save');
  assert.deepEqual(calls.find(([path]) => path === 'projects.update'), ['projects.update', {accountId: 4, projectId: 'atlas', sourceFolders: [folder, '/Users/someone/Aux/projects/atlas']}]);
  await click('Open brief.pdf');
  assert.deepEqual(calls.find(([path]) => path === 'meta.open'), ['meta.open', {accountId: 4, path: `${folder}/brief.pdf`, mode: 'open'}]);
});

test('a Project on an SSH host lists the host\'s files, opens none here, and changes its folder on the host', async () => {
  const {calls} = await draw('#/u/4/projects/trainer', {sshCode: 'connected', sshHosts: [{id: 'gpu-1', name: 'GPU Workstation', host: '100.64.0.42', user: 'dev', defaultPath: '~/code'}]});
  await click('Personalize');
  assert.deepEqual(texts('.app-file__name'), ['README.md', 'requirements.txt', 'train.py']);
  assert.equal(named('Open Project Folder'), undefined, 'Finder shows only this Mac');
  assert.equal(named('Change working directory').getAttribute('title'), '/home/dev/code/trainer');
  await click('Change working directory');
  assert.equal(all<HTMLInputElement>('dialog[open] .ssh-location__path input')[0]?.value, '/home/dev/code/trainer');
  await click('src');
  await click('Save');
  assert.deepEqual(calls.find(([path]) => path === 'code.sshMoveProject'), ['code.sshMoveProject', {accountId: 4, projectId: 'trainer', hostId: 'gpu-1', remotePath: '/home/dev/code/trainer/src'}]);
  assert.ok(!calls.some(([path]) => path === 'projects.update'));
  assert.equal(named('Change working directory').getAttribute('title'), '/home/dev/code/trainer/src');
});

// ── SSH Projects, a host file in the Files editor: begin ──
test('a file of a Project on an SSH host opens in Aux\'s Files editor, which reads and saves it on the host', async () => {
  const {EditorView} = await import('@codemirror/view');
  const {calls} = await draw('#/u/4/projects/trainer', {sshCode: 'connected'});
  await click('Personalize');
  await act(async () => named('Open train.py').focus());
  await click('Open train.py');
  await until(() => calls.some(([path]) => path === 'projects.hostFile') && texts('.app-host-file .cm-line').includes('def main() -> None:') && !!named('Format with ruff')
    && calls.some(([path]) => path === 'projects.hostLspDiagnostics'), 'the host file opening in the editor, with the host’s formatter and language server');
  assert.deepEqual(calls.find(([path]) => path === 'projects.hostFile'), ['projects.hostFile', {accountId: 4, projectId: 'trainer', path: 'train.py'}]);
  assert.ok(!calls.some(([path]) => path === 'meta.open'), 'no app on this Mac opens a copy');
  assert.equal(texts('.app-host-file .code-editor__name')[0], 'train.py');
  assert.ok(texts('.app-host-file .cm-line').includes('def main() -> None:'));
  // The page has no chat: nothing in the editor goes to one.
  assert.equal(named('Add to message'), undefined);
  // The host's formatter and language server: offered, and the open buffer checked there.
  assert.deepEqual(calls.find(([path]) => path === 'projects.hostEditorTools'), ['projects.hostEditorTools', {accountId: 4, projectId: 'trainer', path: 'train.py'}]);
  assert.ok(named('Format with ruff'), 'the host’s formatter is offered');
  assert.ok(calls.some(([path, input]) => path === 'projects.hostLspDiagnostics' && (input as {path: string}).path === 'train.py'), 'the host’s language server checks the buffer');
  const view = EditorView.findFromDOM(all('.app-host-file .cm-editor')[0]!)!;
  await act(async () => view.dispatch({changes: {from: 0, insert: '# Runs on gpu-1.   \n'}}));
  await click('Format with ruff');
  await settled();
  assert.ok(calls.some(([path, input]) => path === 'projects.hostFormatFile' && (input as {path: string}).path === 'train.py'));
  assert.equal(view.state.doc.line(1).text, '# Runs on gpu-1.', 'the host’s formatter’s text replaces the buffer');
  // The editor's own Save (the page's other cards have theirs).
  await act(async () => all<HTMLButtonElement>('.app-host-file .code-editor__save')[0]!.click());
  await settled();
  const saved = calls.find(([path]) => path === 'projects.saveHostFile');
  assert.ok(saved, 'the file was saved on the host');
  const [, given] = saved as [string, {text: string; baseSha: string}];
  assert.equal(given.text.split('\n')[0], '# Runs on gpu-1.');
  assert.deepEqual({...given, text: undefined}, {accountId: 4, projectId: 'trainer', path: 'train.py', baseSha: given.baseSha, text: undefined});
  assert.match(given.baseSha, /^[\da-f]{64}$/);
  await click('Back');
  await until(() => all('.app-host-file').length === 0 && browser.document.activeElement?.getAttribute('aria-label') === 'Open train.py', 'the editor closing back to the file list');
  assert.equal(all('.app-host-file').length, 0);
  assert.deepEqual(texts('.app-file__name'), ['README.md', 'requirements.txt', 'train.py']);
  assert.equal(browser.document.activeElement?.getAttribute('aria-label'), 'Open train.py');
});
// ── SSH Projects, a host file in the Files editor: end ──

// ── SSH Projects, host sign-in: begin ──
test('a Project whose host lacks a sign-in for its CLI says so with one action, which runs the CLI\'s own sign-in in a terminal there', async () => {
  const {calls} = await draw('#/u/4/projects/trainer', {sshCode: 'connected', hostAgent: 'signed-out'});
  assert.deepEqual(texts('.app-host-agent strong'), ['Claude Code isn’t signed in on GPU Workstation'], 'a ready CLI says nothing');
  assert.deepEqual(texts('.app-host-agent__command'), ['claude auth login']);
  assert.equal(named('Install on GPU Workstation'), undefined);
  await click('Sign in on GPU Workstation');
  assert.deepEqual(calls.find(([path]) => path === 'sessions.create'), ['sessions.create', {accountId: 4, projectId: 'trainer', title: 'Sign in to Claude Code on GPU Workstation', runtimeConfig: {finalConfirm: true}}]);
  await until(() => calls.some(([path]) => path === 'code.terminalRun'), 'the sign-in runs in the chat\'s terminal');
  assert.deepEqual(calls.find(([path]) => path === 'code.terminalRun'), ['code.terminalRun', {accountId: 4, sessionId: 'c4', command: 'claude auth login', cols: 100, rows: 30}]);
  const {isTerminalOpen, setTerminalOpen} = await vite.ssrLoadModule('/src/chat/code/hooks.ts') as typeof import('../chat/code/hooks.ts');
  assert.equal(isTerminalOpen('c4'), true, 'the chat opens with its terminal');
  setTerminalOpen('c4', false);
});

test('a Project whose host lacks the CLI offers Install on the host; Check again asks the host anew', async () => {
  const {calls} = await draw('#/u/4/projects/trainer', {sshCode: 'connected', hostAgent: 'missing'});
  assert.deepEqual(texts('.app-host-agent strong'), ['Claude Code isn’t installed on GPU Workstation']);
  assert.ok(named('Install on GPU Workstation'));
  assert.equal(named('Sign in on GPU Workstation'), undefined);
  await click('Check again');
  assert.deepEqual(calls.filter(([path]) => path === 'code.sshAgents').at(-1), ['code.sshAgents', {accountId: 4, projectId: 'trainer', refresh: true}]);
});

test('a host chat\'s card says its CLI isn\'t signed in on the host, and its button runs the sign-in in the chat\'s terminal there', async () => {
  const {calls} = await draw('#/u/4/tasks/c4', {sshCode: 'connected', hostAgent: 'signed-out'});
  await click('Open side panel');
  await click('Changes');
  assert.deepEqual(texts('.app-panel .code-ssh__agent .code-ssh__title'), ['Claude Code isn’t signed in on devbox']);
  await click('Sign in on devbox');
  assert.deepEqual(calls.filter(([path]) => path === 'code.terminalRun'), [
    ['code.terminalRun', {accountId: 4, sessionId: 'c4', command: 'claude auth login', cols: 100, rows: 30}],
  ], 'a visible host action can start its command immediately and exactly once');
  assert.equal(named('Check again'), undefined, 'one action: the card reads the host again by itself');
  const hooks = (await vite.ssrLoadModule('/src/chat/code/hooks.ts')) as typeof import('../chat/code/hooks.ts');
  assert.equal(hooks.isTerminalOpen('c4'), true, 'the chat\'s terminal opens to show it');
  hooks.setTerminalOpen('c4', false);
});
// ── SSH Projects, host sign-in: end ──

test('a chat that opens reads its Fast Action preview once, whatever order its opening\'s reads answer in', async () => {
  let previews = 0, pages = 0;
  const EARLIER = [{role: 'user', content: 'Which trains run to Sintra?', timestamp: 1}, {role: 'assistant', content: [{type: 'text', text: 'Every 20 minutes from Rossio.'}], timestamp: 2}];
  const LATEST = [{role: 'user', content: 'Plan three days in Lisbon by train.', timestamp: 3}, {role: 'assistant', content: [{type: 'text', text: 'Here is a three-day plan.'}], timestamp: 4}];
  const record = Promise.withResolvers<object>();
  let frames!: (frames: Frame[]) => void;
  await draw('#/u/4/tasks/c1', {compilableChat: true}, env => {
    const original = env.daemon.query;
    const query: AppEnv['daemon']['query'] = async (path, input) => {
      if (path === 'playbooks.previewFromChat') previews += 1;
      // The chat's messages answer first and its record (with its status) after, as a slow first read does.
      if (path === 'sessions.get') return record.promise;
      // The first read brings the latest turn; the read again as the stream attaches brings an earlier one too, and the
      // latest turn's finish mark, so the transcript's rows grow while its last message of the conversation stays.
      if (path === 'sessions.messages') return (pages += 1) === 1 ? LATEST : [...EARLIER, ...LATEST, {role: 'turn-lifecycle', event: 'finished', turnId: 't2', timestamp: 5}];
      return original(path, input);
    };
    env.daemon = {...env.daemon, query};
    const chat = createChat({
      sessionId: 'c1', source: 'tasks-page', daemon: env.daemon,
      openStream: (_id, handlers) => ((frames = handlers.onFrames), {send: () => 'fixture-command', sendConfirmed: async () => {}, close() {}}),
      now: Date.now, later: (run, ms) => setTimeout(run, ms), onCreated() {},
    });
    env.openedChat = () => (void chat.open(), chat);
  });
  await act(async () => { record.resolve({id: 'c1', title: 'Plan the Lisbon trip', status: 'idle', model: {provider: 'muse', modelId: 'ember', thinkingLevel: 'off', fastMode: false}}); });
  await settled();
  // The stream attaches past a gap in its replay, so the chat's messages are read again.
  await act(async () => frames([{op: 'resync'}]));
  await settled();
  assert.equal(pages, 2, 'the chat was read twice as it opened');
  assert.equal(previews, 1);
});

test('a dialog that stays open says its own failure in itself, and a toast raised meanwhile is drawn inside it, above its backdrop', async context => {
  const {env} = await draw('#/u/4/projects/atlas', {failing: ['projects.writeFile', 'projects.update']});
  await click('Personalize');
  // The page's toaster, mounted beside the app as main.tsx mounts it.
  const react = await import('react'), {createRoot} = await import('react-dom/client');
  const {Toasts} = (await vite.ssrLoadModule('/src/settings/kit/Kit.tsx')) as typeof import('../settings/kit/Kit.tsx');
  const beside = createRoot(browser.document.body.appendChild(browser.document.createElement('div')) as unknown as HTMLElement);
  await act(async () => beside.render(react.createElement(Toasts, {toaster: env.toaster})));
  // The toasts are one popover in the top layer; with no dialog open it sits in the page.
  const toasts = () => all('.kit-toasts')[0]!;
  assert.deepEqual([all('.kit-toasts').length, toasts().getAttribute('popover'), toasts().closest('dialog')], [1, 'manual', null]);
  await click('Edit AGENTS.md');
  await click('Save');
  assert.deepEqual([texts('dialog[open] .kit-dialog__error'), all('.kit-toast').length, all('dialog[open] textarea').length], [['There was an error saving AGENTS.md.'], 0, 1], 'the failure is in the dialog, which keeps what was typed');
  // Everything outside a modal dialog is inert and under its backdrop, so the toasts move into the open one.
  await act(async () => {
    // This assertion follows the popover between mount points. Its expiration is tested with its own clock in toasts.test.ts.
    context.mock.timers.enable({apis: ['setTimeout']});
    try {
      env.toaster.show({kind: 'success', title: 'Added notes.md.'});
    } finally {
      context.mock.timers.reset();
    }
  });
  await settled();
  assert.deepEqual([all('.kit-toasts').length, toasts().closest('dialog') === all('dialog[open]')[0], texts('dialog[open] .kit-toast__title')], [1, true, ['Added notes.md.']]);
  // Cancel clears the line; with the dialog closed the toasts are back in the page.
  await click('Cancel');
  await settled();
  assert.deepEqual([all('dialog[open]').length, toasts().closest('dialog'), texts('.kit-toast__title')], [0, null, ['Added notes.md.']]);
  await click('Edit AGENTS.md');
  assert.deepEqual(texts('dialog[open] .kit-dialog__error'), []);
  await click('Cancel');
  // The working-directory dialog the same.
  await click('Change working directory');
  await click('Save');
  assert.deepEqual([texts('dialog[open] .kit-dialog__error'), texts('dialog[open] h2')], [['Failed to update the working directory.'], ['Project folders']]);
  act(() => beside.unmount());
});

test('a dialog closes on a backdrop click and retains edits during padding clicks and text drags', async () => {
  await draw('#/u/4/projects/atlas');
  await click('Personalize');
  await click('Edit AGENTS.md');
  const dialog = all('dialog[open]')[0]!;
  dialog.getBoundingClientRect = () => new browser.DOMRect(100, 100, 420, 300) as unknown as DOMRect;
  const fire = (target: Element, type: string, x: number) =>
    act(async () => void target.dispatchEvent(new browser.MouseEvent(type, {bubbles: true, clientX: x, clientY: 125}) as unknown as Event));

  await fire(dialog, 'pointerdown', 108);
  await fire(dialog, 'click', 108);
  assert.equal(all('dialog[open] textarea').length, 1, 'clicking inside the padding keeps the edit');

  await fire(all('dialog[open] textarea')[0]!, 'pointerdown', 200);
  await fire(dialog, 'click', 90);
  assert.equal(all('dialog[open] textarea').length, 1, 'dragging a text selection outside keeps the edit');

  await fire(dialog, 'pointerdown', 90);
  await fire(dialog, 'click', 90);
  await settled();
  assert.equal(all('dialog[open]').length, 0);
});

test('an archived Project shows the notice and offers no new work; a Project that does not exist goes back to the Projects page', async () => {
  await draw('#/u/4/projects/atlas', {archivedProject: true});
  assert.deepEqual([texts('.app-notice strong'), all('.composer').length, all<HTMLInputElement>('input[aria-label="Project name"]')[0]!.disabled], [['This Project is archived.'], 0, true]);
  const {went} = await draw('#/u/4/projects/nothing-here');
  assert.deepEqual(went, [['navigate', '/u/4/projects', 'replace']]);
});

test("a chat's page: the Project and the starting chat as crumbs, the title, and the chat menu", async () => {
  const {calls} = await draw('#/u/4/tasks/c1');
  assert.deepEqual(texts('.app-crumbs__list > *:not(svg)'), ['Atlas', 'Started by Notes from the call', 'Plan the Lisbon trip']);
  assert.equal(all('.app-sidebar__toggle, .app-shell__sidebar').length, 0);
  await openMenus();
  const menu = [...browser.document.querySelectorAll('.app-crumbs .kit-menu__item')].map(item => labelOf(item as unknown as Element));
  assert.deepEqual(menu, ['Rename', 'Pin', 'Settle', 'Snooze…', 'Share', 'Copy link', 'Copy chat ID', 'Export as Markdown', 'Export as JSON', 'Linked pull requests', 'Verify on stop', 'Add to group…', 'Move to project', 'Start a new project', 'Remove from project', 'Archive', 'Delete']);
  await openMenus();
  await act(async () => ([...browser.document.querySelectorAll('.app-crumbs .kit-menu__item')].find(item => labelOf(item as unknown as Element) === 'Archive') as unknown as HTMLButtonElement).click());
  assert.deepEqual([texts('dialog[open] h2'), calls.some(([path]) => path === 'sessions.archive')], [['Archive chat?'], false]);
});

test("a coding chat in its own folder: the folder is the crumb, with Open in Finder and Make it a Project, which moves the chat into it", async () => {
  const {calls} = await draw('#/u/4/tasks/c8');
  assert.deepEqual(texts('.app-crumbs__list > *:not(svg):not(.kit-menu)'), ['make-a-simple-next-js-website', 'Make a simple Next.js website']);
  assert.equal(named('Chat folder ~/Aux/Chats/make-a-simple-next-js-website').className.includes('app-crumb--folder'), true);
  await openMenus();
  const folderMenu = all('.app-crumbs__list .kit-menu')[0]!;
  assert.deepEqual([folderMenu.querySelector('.kit-menu__label')?.textContent, [...folderMenu.querySelectorAll('.kit-menu__item')].map(item => labelOf(item as unknown as Element))],
    ['~/Aux/Chats/make-a-simple-next-js-website', ['Open in Finder', 'Make it a Project']]);
  await act(async () => ([...folderMenu.querySelectorAll('.kit-menu__item')][0] as unknown as HTMLButtonElement).click());
  assert.deepEqual(calls.at(-1), ['code.openIn', {accountId: 4, sessionId: 'c8', target: 'finder'}]);
  await openMenus();
  await act(async () => ([...all('.app-crumbs__list .kit-menu')[0]!.querySelectorAll('.kit-menu__item')][1] as unknown as HTMLButtonElement).click());
  await settled();
  const folder = '/Users/someone/Aux/Chats/make-a-simple-next-js-website';
  assert.deepEqual(calls.filter(([path]) => path === 'projects.create' || path === 'sessions.moveToProject'), [
    ['projects.create', {accountId: 4, id: 'make-a-simple-next-js-website', name: 'Make a simple Next.js website', icon: 'folder', color: 'mono', workspacePath: folder, sourceFolders: [folder]}],
    ['sessions.moveToProject', {accountId: 4, sessionId: 'c8', projectId: 'make-a-simple-next-js-website'}],
  ], 'a Project on the folder, named after the chat, and the chat moved in');
});

test('Make it a Project that the chat cannot move into takes the Project away again and says why', async () => {
  const {calls, env} = await draw('#/u/4/tasks/c8', {failing: ['sessions.moveToProject']});
  const said: string[] = [];
  env.toaster.show = (toast => (said.push(toast.title), 0)) as typeof env.toaster.show;
  await openMenus();
  await act(async () => ([...all('.app-crumbs__list .kit-menu')[0]!.querySelectorAll('.kit-menu__item')][1] as unknown as HTMLButtonElement).click());
  await settled();
  assert.deepEqual(calls.filter(([path]) => path.startsWith('projects.')).map(([path]) => path), ['projects.create', 'projects.archive', 'projects.delete'], 'no Project is left on the folder');
  assert.deepEqual(said, ['Could not make the folder a Project.']);
});

test('Make it a Project whose move happened though its answer was lost keeps the Project and the chat in it', async () => {
  const {calls} = await draw('#/u/4/tasks/c8', {lostAnswers: ['sessions.moveToProject']});
  await openMenus();
  await act(async () => ([...all('.app-crumbs__list .kit-menu')[0]!.querySelectorAll('.kit-menu__item')][1] as unknown as HTMLButtonElement).click());
  await settled();
  assert.deepEqual(calls.filter(([path]) => path.startsWith('projects.')).map(([path]) => path), ['projects.create'], 'nothing is rolled back under the moved chat');
});

test('a running server reads “Running: localhost:3000” and opens its page; one without a port shows its command; each has its own Stop', async () => {
  const {RunningServers} = (await vite.ssrLoadModule('/src/app/ChatFolder.tsx')) as typeof import('./ChatFolder.tsx');
  const react = await import('react'), {createRoot} = await import('react-dom/client');
  const host = browser.document.body.appendChild(browser.document.createElement('div')) as unknown as HTMLElement, root = createRoot(host);
  const opened: string[] = [];
  const env = {daemon: {} as never, account: async () => 4, bridge: undefined, fail() {}, openPage(address: string) { opened.push(address); }};
  await act(async () => root.render(react.createElement(RunningServers, {env, sessionId: 'c8', onStopped() {},
    servers: [{id: 'd1', command: 'npm run dev', ports: [3000]}, {id: 'd2', command: 'npm run watch', ports: []}]})));
  const lines = [...host.querySelectorAll('.app-server__open')];
  assert.deepEqual(lines.map(line => [line.tagName, line.textContent]), [['BUTTON', 'Running: localhost:3000'], ['SPAN', 'Running: npm run watch']]);
  await act(async () => (lines[0] as HTMLButtonElement).click());
  assert.deepEqual(opened, ['http://localhost:3000']);
  assert.deepEqual([...host.querySelectorAll('.app-server__stop')].map(stop => [stop.textContent, stop.getAttribute('aria-label')]), [['Stop', 'Stop localhost:3000'], ['Stop', 'Stop npm run watch']]);
  act(() => root.unmount());
  host.remove();
});

test('deleting a chat in its own folder keeps the folder unless Delete folder too is chosen; a chat without one is asked as before', async () => {
  const deleteFrom = async (hash: string, options?: AppOptions) => {
    const made = await draw(hash, options);
    await openMenus();
    await act(async () => ([...browser.document.querySelectorAll('.app-crumbs .kit-menu__item')].find(item => labelOf(item as unknown as Element) === 'Delete') as unknown as HTMLButtonElement).click());
    await settled();
    return made;
  };
  let {calls} = await deleteFrom('#/u/4/tasks/c8');
  assert.deepEqual(texts('dialog[open] h2'), ['Delete chat?']);
  assert.match(texts('dialog[open] p')[0]!, /Its folder ~\/Aux\/Chats\/make-a-simple-next-js-website is kept/);
  assert.deepEqual(texts('dialog[open] .kit-dialog__buttons button'), ['Delete folder too', 'Cancel', 'Delete chat']);
  assert.equal(browser.document.activeElement?.textContent, 'Cancel', 'nothing is deleted by Enter alone');
  await click('Delete chat');
  assert.deepEqual(calls.filter(([path]) => path === 'sessions.delete'), [['sessions.delete', {accountId: 4, sessionId: 'c8'}]], 'the folder stays');
  ({calls} = await deleteFrom('#/u/4/tasks/c8'));
  await click('Delete folder too');
  assert.deepEqual(calls.filter(([path]) => path === 'sessions.delete'), [['sessions.delete', {accountId: 4, sessionId: 'c8', deleteFolder: true}]]);
  await deleteFrom('#/u/4/tasks/c1');
  assert.deepEqual([texts('dialog[open] p:not(.kit-why)'), texts('dialog[open] .kit-dialog__buttons button')], [['This will permanently delete this chat and its messages.'], ['Cancel', 'Delete']]);
  // With Chats sync off or paused, the deletion reaches the other Macs once it is on again: the question says so.
  await deleteFrom('#/u/4/tasks/c1', {chatsSyncOff: true});
  assert.deepEqual(texts('dialog[open] p:not(.kit-why)'), ['This will permanently delete this chat and its messages. It’s also deleted from your other Macs when Chats sync is back on.']);
});

test('the dev servers a chat’s agent started are chips in its header: each opens its page once it listens, and stops', async () => {
  // The code card's reads are kept per chat across pages: each state here is read afresh.
  const fresh = async () => ((await vite.ssrLoadModule('/src/chat/code/data.ts')) as typeof import('../chat/code/data.ts')).invalidateCode('c8');
  const {calls, went} = await draw('#/u/4/tasks/c8', {devServers: 3}, env => void (env.openBeside = address => void went.push(['beside', address])));
  await act(fresh);
  await settled();
  assert.deepEqual(texts('.app-server__open'), ['Running: localhost:3000', 'Running: localhost:5555', 'Running: npm run watch']);
  assert.equal(all('button.app-server__open').length, 2, 'one not listening yet has no page to open');
  await act(async () => all<HTMLButtonElement>('button.app-server__open')[0]!.click());
  assert.deepEqual(went.at(-1), ['beside', 'http://localhost:3000']);
  await click('Stop localhost:3000');
  assert.deepEqual(calls.filter(([path]) => path === 'code.clearScript'), [['code.clearScript', {accountId: 4, sessionId: 'c8', id: 'd1'}]]);
  await draw('#/u/4/tasks/c8', {devServers: 0});
  await act(fresh);
  await settled();
  assert.equal(all('.app-servers').length, 0, 'none running, no chips');
});

test('Share: one choice, off; the link is made without what the agent did unless it is switched on; a failure is said in the dialog', async () => {
  const {calls} = await draw('#/u/4/tasks/c1');
  const open = async () => {
    await openMenus();
    await act(async () => ([...browser.document.querySelectorAll('.app-crumbs .kit-menu__item')].find(item => labelOf(item as unknown as Element) === 'Share') as unknown as HTMLButtonElement).click());
    await settled();
  };
  const toggle = () => all<HTMLInputElement>('dialog[open] .kit-switch')[0]!;
  await open();
  // Not shared yet: what a link holds in plain words, the choice off, and nothing sent until Create link.
  assert.deepEqual([texts('dialog[open] h2'), toggle().checked, toggle().getAttribute('aria-label'), texts('dialog[open] .settings-row__description'), all('dialog[open] .settings-remote__box').length, calls.some(([path]) => path === 'sessions.share')],
    [['Share chat'], false, 'Include what the agent did', ['Tool steps and screenshots are left out.'], 0, false]);
  assert.match(texts('dialog[open] > p')[0]!, /what you wrote and what Aux replied/);
  await click('Create link');
  assert.deepEqual([calls.at(-1), texts('dialog[open] .settings-remote__command')], [['sessions.share', {accountId: 4, sessionId: 'c1', tools: false}], ['https://share.withaux.com/s/s1']]);
  // Switched on, the row says what goes up, and Update link carries it.
  await act(async () => toggle().click());
  assert.match(texts('dialog[open] .settings-row__description')[0]!, /shared too.*page text, file contents and command output/);
  await click('Update link');
  assert.deepEqual(calls.at(-1), ['sessions.share', {accountId: 4, sessionId: 'c1', tools: true}]);
  // Opened again, the switch is where the link is: Update link keeps the steps it already shows.
  await click('Done');
  await open();
  assert.equal(toggle().checked, true);
  await click('Stop sharing');
  assert.deepEqual([calls.at(-1), all('dialog[open] .settings-remote__box').length, named('Create link') !== undefined], [['sessions.unshare', {accountId: 4, sessionId: 'c1'}], 0, true]);
  await click('Cancel');
  assert.equal(all('dialog[open]').length, 0);
  // The daemon's refusal stays in the dialog, over its buttons; no toast behind it.
  await draw('#/u/4/tasks/c1', {failing: ['sessions.share']});
  await open();
  await click('Create link');
  assert.deepEqual([texts('dialog[open] .kit-dialog__error'), all('.kit-toast').length], [['Could not share the chat.'], 0]);
});

test('Share with no Aux account says so with Sign in and asks the service nothing; a link that cannot be read is said with Retry', async () => {
  const open = async () => {
    await openMenus();
    await act(async () => ([...browser.document.querySelectorAll('.app-crumbs .kit-menu__item')].find(item => labelOf(item as unknown as Element) === 'Share') as unknown as HTMLButtonElement).click());
    await settled();
  };
  const buttons = () => texts('dialog[open] .kit-dialog__buttons button');
  const asked: string[] = [];
  const watch = (made: Awaited<ReturnType<typeof draw>>) => {
    const {query} = made.env.daemon;
    made.env.daemon.query = (procedure, input) => (asked.push(procedure), query(procedure, input));
    return made;
  };
  const {went} = watch(await draw('#/u/4/tasks/c1', {account: 'local'}));
  await open();
  assert.deepEqual([texts('dialog[open] > p:not(.kit-why)'), buttons(), texts('dialog[open] .kit-dialog__error'), all('dialog[open] .kit-switch').length, asked.filter(procedure => procedure.startsWith('sessions.share'))],
    [['Sign in to Aux on this Mac to share chats.'], ['Cancel', 'Sign in'], [], 0, []]);
  await click('Sign in');
  assert.deepEqual([went.at(-1), all('dialog[open]').length], [['open', 'aux-setup.html#/auth/sign-in'], 0]);
  // Signed in, the service not answering: the reason in the dialog, and Retry asks again.
  asked.length = 0;
  watch(await draw('#/u/4/tasks/c1', {failing: ['sessions.shareStatus']}));
  await open();
  assert.deepEqual([texts('dialog[open] .kit-dialog__error'), buttons(), all('.kit-toast').length], [['Could not check whether this chat is shared.'], ['Cancel', 'Retry'], 0]);
  await click('Retry');
  assert.deepEqual([asked.filter(procedure => procedure === 'sessions.shareStatus').length, buttons()], [2, ['Cancel', 'Retry']]);
});

test("a picture the turn made is its card under the reply on the chat's page, read from the chat's files", async () => {
  const {went} = await draw('#/u/4/tasks/c1', {createdFile: 'artifacts/red-circle.png'});
  assert.deepEqual([texts('.chat-file__name'), texts('.chat-file__kind'), went.some(([what, file]) => what === 'readFile' && file === 'artifacts/red-circle.png')], [['red-circle.png'], ['Created file'], true]);
});

test("a chat's Summary: each section with something in it, every row opening what it names; a file opens in the side panel, which also lists sub-agents", async () => {
  const {calls, went} = await draw('#/u/4/tasks/c1', {bridge: async (...call) => void calls.push(call as [string, unknown])});
  await settled();
  const summary = all('.app-chat-summary')[0]!;
  const rowsOf = (section: string) => [...summary.querySelectorAll(`section[aria-label="${section}"] .kit-menu__name`)].map(name => name.textContent);
  const press = (name: string) => act(async () => [...summary.querySelectorAll<HTMLButtonElement>('.kit-menu__item')].find(row => row.querySelector('.kit-menu__name')?.textContent === name)!.click());
  assert.equal(named('Summary').disabled, false);
  assert.deepEqual(texts('.app-chat-summary h2'), ['Routines', 'Outputs', 'Agent tabs', 'Sub-agents', 'Aux Code', 'Sources']);
  assert.deepEqual(['Routines', 'Outputs', 'Agent tabs', 'Sub-agents', 'Aux Code', 'Sources'].map(rowsOf), [
    ['Check fares daily'],
    ['schedule.csv', 'Lisbon.app', 'plan.md'],
    ['Lisbon trains'],
    ['1 running · 1 done'],
    ['Fix the timetable parser', 'Add fare tests'],
    ['Lisbon trains and timetables', 'itinerary.png', 'Notes from the call'],
  ]);
  // An agent tab switches to it (through the bridge without the tabs API); its close button closes it and does not open it.
  await press('Lisbon trains');
  assert.deepEqual(calls.at(-1), ['Aux.controlTab', {action: 'open', url: 'https://trains.example/lisbon', targetId: 'T1'}]);
  const before = calls.length;
  await act(async () => named('Close tab').click());
  assert.deepEqual(calls.slice(before), [['Aux.controlTab', {action: 'close', targetId: 'T1', url: 'https://trains.example/lisbon'}]]);
  // A source opens where it lives: a page in a tab, another chat in its place.
  await press('Lisbon trains and timetables');
  await press('Notes from the call');
  assert.deepEqual(went.slice(-2), [['open', 'https://trains.example/lisbon'], ['openChat', 'c5']]);
  await press('plan.md');
  await until(() => texts('.app-preview h1').includes('Three days in Lisbon'), 'the rendered Markdown file');
  await click('View source');
  assert.deepEqual([texts('.app-panel__tab-title'), texts('.app-preview pre'), went.at(-1)], [['Aux Code', 'plan.md'], ['# Three days in Lisbon'], ['readFile', 'plan.md']]);
  await press('1 running · 1 done');
  assert.deepEqual([texts('.app-panel__tab-title'), texts('.app-subagents h3'), texts('.app-subagents__title'), texts('.app-subagents .chat-agent-activity')], [['Aux Code', 'plan.md', 'Sub-agents'], ['Active', 'Complete', 'Failed'], ['Book dinner', 'Find trains', 'Check museums'], ['Fetching tasca.example', 'Failed']]);
  await click('Close plan.md');
  assert.deepEqual([texts('.app-panel__tab-title'), all('.app-panel [role="tab"][aria-selected="true"]').length], [['Aux Code', 'Sub-agents'], 1]);
});

test('the side panel’s Sub-agents list follows its agents while one is active: a finished one moves to Complete and a new one appears', async () => {
  const {env} = await draw('#/u/4/tasks/c1');
  await settled();
  await act(async () => [...all('.app-chat-summary')[0]!.querySelectorAll<HTMLButtonElement>('.kit-menu__item')].find(row => row.querySelector('.kit-menu__name')?.textContent === '1 running · 1 done')!.click());
  await settled();
  assert.deepEqual([texts('.app-subagents h3'), texts('.app-subagents__title')], [['Active', 'Complete', 'Failed'], ['Book dinner', 'Find trains', 'Check museums']]);
  const query = env.daemon.query;
  env.daemon.query = (path, input) => (path === 'sessions.childSessions'
    ? Promise.resolve([{id: 'k4', title: 'Compare fares', status: 'running', updatedAt: new Date().toISOString()}, {id: 'k2', title: 'Book dinner', status: 'idle', updatedAt: new Date().toISOString()}, {id: 'k1', title: 'Find trains', status: 'idle', updatedAt: new Date(0).toISOString()}])
    : query(path, input)) as ReturnType<typeof query>;
  await until(() => texts('.app-subagents__title').includes('Compare fares'), 'the Sub-agents list following its agents');
  assert.deepEqual([texts('.app-subagents h3'), texts('.app-subagents__title')], [['Active', 'Complete'], ['Compare fares', 'Book dinner', 'Find trains']]);
});

test("a routine's own chat shows its details in the Summary; a chat with nothing to show has it disabled", async () => {
  await draw('#/u/4/tasks/c3');
  assert.deepEqual([texts('.app-chat-summary h2'), texts('.app-chat-summary .app-routine__pair dt'), named('Summary').disabled], [['Routine details'], ['Status', 'Repeat', 'Last run', 'Next run', 'Runs on'], false]);
  await draw('#/u/4/tasks/g1');
  assert.deepEqual([all('.app-chat-summary section').length, named('Summary').disabled], [0, true]);
});

test('an ordinary chat opens its terminal from the split and its keyboard shortcut', async () => {
  await draw('#/u/4/tasks/c3');
  await click('Open side panel');
  assert.ok(texts('.app-panel__tools button').includes('Terminal'));
  await click('Terminal');
  const terminal = all('.app-panel .code-terminal-panes')[0]!;
  const pane = terminal.closest<HTMLElement>('.app-panel__pane')!;
  await click('Collapse side panel');
  assert.ok(terminal.isConnected && pane.hidden);
  await click('Open side panel');
  assert.equal(all('.app-panel .code-terminal-panes')[0], terminal);
  assert.equal(pane.hidden, false);
  const toggle = () => act(async () => void browser.dispatchEvent(new browser.KeyboardEvent('keydown', {ctrlKey: true, code: 'Backquote', cancelable: true})));
  await toggle();
  assert.equal(all('.app-panel:not([hidden])').length, 0);
  assert.equal(terminal.isConnected, false, 'closing the terminal tab unmounts it');
  await toggle();
  assert.equal(all('.app-panel .code-terminal').length, 1);
});

test('a coding chat opens project tools in its side split', async () => {
  const {calls} = await draw('#/u/4/tasks/c4');
  await click('Open side panel');
  assert.deepEqual(texts('.app-panel__tools button'), ['Terminal', 'Changes', 'Files', 'iOS Simulator', 'Plan', 'New tab', 'New side chat']);
  await click('Changes');
  const changes = all('.app-panel .code-card')[0]!;
  assert.equal(all('.chat-frame .code-card').length, 0);
  await act(async () => all<HTMLButtonElement>('.app-panel__new')[0]!.click());
  await openMenus();
  await click('Files');
  await settled();
  assert.ok(changes.isConnected && changes.closest('.app-panel__pane[hidden]'));
  const file = all('.app-panel [role="option"]').find(option => option.textContent?.includes('header.tsx'))!;
  await act(async () => file.click());
  await settled();
  assert.deepEqual(texts('.app-panel .code-file__path'), ['src/header.tsx']);
  assert.ok(calls.some(([procedure]) => procedure === 'code.file'));
  const toggleTerminal = () => act(async () => void browser.dispatchEvent(new browser.KeyboardEvent('keydown', {ctrlKey: true, code: 'Backquote', cancelable: true})));
  await toggleTerminal();
  assert.deepEqual([all('.app-panel .code-terminal').length, all('.chat-frame .code-terminal').length], [1, 0]);
  const terminal = all('.app-panel .code-terminal-panes')[0]!;
  const select = (name: string) => act(async () => all<HTMLButtonElement>('.app-panel [role="tab"]').find(tab => tab.textContent === name)!.click());
  await select('Changes');
  assert.equal(all('.app-panel__pane:not([hidden]) .code-card')[0], changes);
  assert.ok(terminal.isConnected && terminal.closest('.app-panel__pane[hidden]'));
  await select('Files');
  await select('Terminal');
  await toggleTerminal();
  assert.equal(terminal.isConnected, false);
  assert.deepEqual(texts('.app-panel .code-file__path'), ['src/header.tsx']);
});

test('a side chat keeps its composer while another tab is active and releases it on close', async () => {
  await draw('#/u/4/tasks/g1');
  await click('Open side panel');
  await click('New side chat');
  const composer = all('.app-panel .composer-field')[0]!;
  await act(async () => all<HTMLButtonElement>('.app-panel__new')[0]!.click());
  await openMenus();
  await click('Plan');
  assert.ok(composer.isConnected && composer.closest('.app-panel__pane[hidden]'));
  await act(async () => all<HTMLButtonElement>('.app-panel [role="tab"]').find(tab => tab.textContent === 'Side chat')!.click());
  assert.equal(all('.app-panel__pane:not([hidden]) .composer-field')[0], composer);
  await click('Close Side chat');
  assert.equal(composer.isConnected, false);
});

test('the side panel splits into two panes: both tabs show and stay mounted, the second is picked, swapped and closed', async () => {
  await draw('#/u/4/tasks/c4');
  await click('Open side panel');
  await click('Changes');
  await act(async () => all<HTMLButtonElement>('.app-panel__new')[0]!.click());
  await openMenus();
  await click('Terminal');
  const changes = all('.app-panel .code-card')[0]!, terminal = all('.app-panel .code-terminal-panes')[0]!;
  const paneOf = (element: Element) => element.closest<HTMLElement>('.app-panel__pane')!;
  const body = () => all('.app-panel__body')[0]!;
  assert.equal(named('Split view').getAttribute('aria-pressed'), 'false');
  await click('Split view');
  // Too narrow for two panes, the panel widens, and where the window can't, it expands.
  assert.deepEqual([body().hasAttribute('data-split'), named('Single pane').getAttribute('aria-pressed'), !!named('Restore side panel')], [true, 'true', true]);
  assert.deepEqual([paneOf(terminal).dataset.pane, paneOf(terminal).hidden, paneOf(changes).dataset.pane, paneOf(changes).hidden], ['primary', false, 'secondary', false]);
  assert.deepEqual(all('.app-panel__tab[data-secondary]').map(tab => tab.textContent), ['Changes']);
  assert.equal(all('.app-panel__split-grip[role="separator"]').length, 1);
  await click('Swap panes');
  assert.deepEqual([paneOf(terminal).dataset.pane, paneOf(changes).dataset.pane], ['secondary', 'primary']);
  assert.equal(all('.app-panel .code-card')[0], changes, 'swapping keeps both mounted');
  assert.equal(all('.app-panel .code-terminal-panes')[0], terminal);
  const picker = all<HTMLSelectElement>('.app-panel__split-head select')[0]!;
  assert.deepEqual([...picker.options].map(option => option.textContent), ['Terminal']);
  await act(async () => all<HTMLButtonElement>('.app-panel [role="tab"]').find(tab => tab.textContent === 'Terminal')!.click());
  assert.deepEqual([paneOf(terminal).dataset.pane, paneOf(changes).dataset.pane], ['primary', 'secondary'], 'choosing the second pane’s tab trades places');
  await click('Close split');
  assert.deepEqual([body().hasAttribute('data-split'), paneOf(changes).hidden, paneOf(terminal).hidden], [false, true, false]);
  await click('Split view');
  await click('Close Changes');
  assert.equal(body().hasAttribute('data-split'), false, 'one tab left is one pane');
  assert.equal(all('.app-panel__controls [aria-label="Split view"]').length, 0);
});

/** Chat c4 with as many Canvas artifacts as `canvas.count` says, and a bus whose canvas events the test sends. */
async function drawCanvasChat(canvas: {count: number}) {
  const listeners: [readonly string[], (event: {name: string; data: Record<string, unknown>}) => void][] = [];
  // An earlier scene on this chat left its terminal open, which the page would reopen.
  ((await vite.ssrLoadModule('/src/chat/code/hooks.ts')) as typeof import('../chat/code/hooks.ts')).setTerminalOpen('c4', false);
  const view = {id: 'a1', sessionId: 'c4', title: 'Chart', kind: 'html', currentVersion: 1, version: 1, versionCount: 1, content: '<p>chart</p>', author: 'agent', createdAt: 1, updatedAt: 1};
  await draw('#/u/4/tasks/c4', undefined, env => {
    const {query} = env.daemon;
    env.daemon = {...env.daemon, query: async (path, input) => path === 'canvas.list'
      ? {artifacts: Array.from({length: canvas.count}, (_, index) => ({id: `a${index + 1}`, title: 'Chart', kind: 'html', currentVersion: 1, versionCount: 1, sizeBytes: 12, createdAt: 1, updatedAt: 1}))}
      : path === 'canvas.get' ? view : query(path, input)};
    env.subscribe = (patterns, listener) => (listeners.push([patterns, listener]), () => {});
  });
  const emit = (data: Record<string, unknown>) => act(async () => listeners.filter(([patterns]) => patterns.includes('session:canvas-updated'))
    .forEach(([, listener]) => listener({name: 'session:canvas-updated', data: {accountId: 4, sessionId: 'c4', title: 'Chart', kind: 'html', updatedAt: 1, ...data}})));
  return emit;
}

test('the Canvas button is there only once the chat has an artifact, and an artifact the agent makes opens the Canvas beside the chat', async () => {
  const canvas = {count: 0};
  const emit = await drawCanvasChat(canvas);
  assert.equal(all('.app-aside-controls__canvas').length, 0, 'no artifacts, no button');
  assert.equal(all('.app-panel:not([hidden])').length, 0);
  await emit({artifactId: 'a1', version: 1, action: 'updated', sessionId: 'another-chat'});
  assert.equal(all('.app-aside-controls__canvas').length, 0, 'another chat’s canvas is not this one’s');
  canvas.count = 1;
  await emit({artifactId: 'a1', version: 1, action: 'created'});
  await until(() => all('.app-panel .code-canvas__frame').length === 1, 'the Canvas opening with its artifact');
  assert.deepEqual(all('.app-panel [role="tab"][aria-selected="true"]').map(tab => tab.textContent), ['Canvas']);
  const toggle = all<HTMLButtonElement>('.app-aside-controls__canvas')[0]!;
  assert.deepEqual([toggle.getAttribute('aria-label'), toggle.getAttribute('aria-pressed')], ['Hide canvas', 'true']);
  await act(async () => toggle.click());
  assert.equal(all('.app-panel:not([hidden])').length, 0);
  assert.equal(toggle.getAttribute('aria-pressed'), 'false');
  await act(async () => toggle.click());
  assert.deepEqual(all('.app-panel [role="tab"][aria-selected="true"]').map(tab => tab.textContent), ['Canvas']);
});

test('the Canvas keeps its frame mounted beside the terminal: hidden behind another tab, both shown in the split', async () => {
  await drawCanvasChat({count: 1});
  assert.equal(all<HTMLButtonElement>('.app-aside-controls__canvas')[0]?.getAttribute('aria-label'), 'Show canvas');
  await click('Open side panel');
  assert.ok(texts('.app-panel__tools button').includes('Canvas'));
  await click('Canvas');
  await until(() => all('.app-panel .code-canvas__frame').length === 1, 'the Canvas frame');
  const frame = all('.app-panel .code-canvas__frame')[0]!;
  const paneOf = (element: Element) => element.closest<HTMLElement>('.app-panel__pane')!;
  await act(async () => all<HTMLButtonElement>('.app-panel__new')[0]!.click());
  await openMenus();
  await click('Terminal');
  const terminal = all('.app-panel .code-terminal-panes')[0]!;
  assert.ok(frame.isConnected && paneOf(frame).hidden, 'the Canvas waits behind the terminal, its frame kept');
  await click('Split view');
  assert.deepEqual([paneOf(terminal).dataset.pane, paneOf(frame).dataset.pane, paneOf(frame).hidden], ['primary', 'secondary', false]);
  await click('Swap panes');
  assert.deepEqual([paneOf(frame).dataset.pane, paneOf(terminal).dataset.pane], ['primary', 'secondary']);
  assert.equal(all('.app-panel .code-canvas__frame')[0], frame, 'splitting and swapping keep the same frame');
  await click('Close split');
  await click('Close Canvas');
  assert.equal(frame.isConnected, false, 'closing the tab releases it');
});

for (const [op, title] of [['server', 'Servers'], ['preview', 'Preview']] as const) {
  test(`the ${title} tab retains its server list across a collapse and releases it on close`, async t => {
    const key = 'developer-action-test';
    browser.history.replaceState(null, '', '#/u/4/tasks/c8?devTool=' + key);
    Object.defineProperty(globalThis, 'chrome', {configurable: true, value: {
      tabs: {getCurrent: async () => ({id: 1})},
      runtime: {onMessage: {addListener() {}, removeListener() {}}},
      storage: {session: {
        get: async () => ({[key]: {op, accountId: 4, sessionId: 'c8', tabId: 2}}),
        remove: async () => {},
      }},
    }});
    t.after(() => { Reflect.deleteProperty(globalThis, 'chrome'); browser.history.replaceState(null, '', '/'); });
    await draw('#/u/4/tasks/c8', {devServers: 1});
    const selector = `.app-panel section[aria-label="${title}"] .code-remote-server`;
    await until(() => all(selector).length > 0, title);
    const server = all(selector)[0]!;
    await click('Collapse side panel');
    assert.ok(server.isConnected && server.closest('.app-panel__pane[hidden]'));
    await click('Open side panel');
    assert.equal(all(selector)[0], server);
    await click('Close ' + title);
    assert.equal(server.isConnected, false);
    assert.equal(all('.app-panel__home').length, 1);
  });
}

test('a message compared across models: a column waiting on the person shows what it waits on, with its answer so far, answerable there', async () => {
  await draw('#/u/4/compare/cmp1');
  const columns = [...document.querySelectorAll('.compare-column')];
  assert.deepEqual(columns.map(column => column.getAttribute('aria-label')), ['Claude Opus', 'GPT Codex', 'Muse Ember']);
  const waiting = columns[2]!;
  assert.match(waiting.textContent ?? '', /run the timetable tests first/);
  assert.match(waiting.querySelector('[aria-label="Approval"] .suspension__detail')?.textContent ?? '', /npm test -- timetable/);
  assert.deepEqual([...waiting.querySelectorAll('.suspension__option')].map(option => option.textContent), ['1Allow', '2Deny']);
  assert.equal(columns.slice(0, 2).some(column => column.querySelector('.suspension')), false);
});

test('the workspace opens URLs and blank tabs in the current chat panel', async () => {
  const {went} = await draw('#/u/4/tasks/g1');
  await click('Open side panel');
  const conversation = all('.chat-frame')[0];
  const search = all<HTMLInputElement>('.app-panel__search input')[0]!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(browser.HTMLInputElement.prototype, 'value')!.set!.call(search, 'localhost:5000');
    search.dispatchEvent(new browser.Event('input', {bubbles: true}) as unknown as Event);
  });
  await act(async () => all('.app-panel__search form')[0]!.dispatchEvent(new browser.Event('submit', {bubbles: true, cancelable: true}) as unknown as Event));
  await settled();
  assert.equal(all<HTMLInputElement>('.app-workspace-browser input')[0]?.value, 'http://localhost:5000');
  assert.equal(all('.app-workspace-browser embed').length, 1);
  assert.equal(all('.chat-frame')[0], conversation);
  const page = all('.app-workspace-browser embed')[0];
  await click('Collapse side panel');
  assert.ok(page?.closest('.app-panel[hidden]'));
  const before = went.length;
  await act(async () => void (await new Promise(resolve => setTimeout(resolve, 700))));
  assert.equal(went.length, before, 'a collapsed pane stops polling');
  await click('Open side panel');
  assert.equal(all('.app-workspace-browser embed')[0], page, 'the embedded page was never detached');
  assert.equal(went.filter(([command, , action]) => command === 'workspaceBrowser' && action === 'open').length, 1);
  await act(async () => all<HTMLButtonElement>('.app-panel__tab button[aria-label^="Close"]')[0]!.click());
  await act(async () => all<HTMLButtonElement>('.app-panel__tools button').find(button => button.textContent === 'New tab')!.click());
  await settled();
  assert.equal(all<HTMLInputElement>('.app-workspace-browser input')[0]?.value, '');
  assert.equal(all('.chat-frame')[0], conversation);
  assert.equal(went.some(([action]) => action === 'open' || action === 'navigate'), false);
  const address = all<HTMLInputElement>('.app-workspace-browser input')[0]!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(browser.HTMLInputElement.prototype, 'value')!.set!.call(address, 'github');
    address.dispatchEvent(new browser.Event('input', {bubbles: true}) as unknown as Event);
  });
  await act(async () => all('.app-workspace-browser__bar')[0]!.dispatchEvent(new browser.Event('submit', {bubbles: true, cancelable: true}) as unknown as Event));
  await settled();
  assert.ok(went.some(([command, , action, target]) => command === 'workspaceBrowser' && action === 'search' && (target as {query: string}).query === 'github'));
  assert.equal(address.value, 'https://example.com/search?q=github');
});

test('a workspace with native state events does not poll while idle', async () => {
  const listeners = new Set<(event: WorkspaceBrowserEvent) => void>();
  const page: WorkspaceBrowserState = {guestId: 'event-page', url: 'http://localhost:5000', title: 'Local page',
    back: false, forward: false, loading: false, crashed: false, fullscreen: false, closing: false, stateEvents: true};
  const {went} = await draw('#/u/4/tasks/g1', {workspaceBrowser: async () => page}, env => {
    env.subscribeWorkspaceBrowser = listener => {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    };
  });
  await click('Open side panel');
  const search = all<HTMLInputElement>('.app-panel__search input')[0]!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(browser.HTMLInputElement.prototype, 'value')!.set!.call(search, page.url);
    search.dispatchEvent(new browser.Event('input', {bubbles: true}) as unknown as Event);
  });
  await act(async () => all('.app-panel__search form')[0]!.dispatchEvent(new browser.Event('submit', {bubbles: true, cancelable: true}) as unknown as Event));
  const id = went.find(([command, , action]) => command === 'workspaceBrowser' && action === 'open')?.[1] as string;
  assert.equal(typeof id, 'string');
  await act(async () => void (await new Promise(resolve => setTimeout(resolve, 1_350))));
  assert.deepEqual(went.filter(([command]) => command === 'workspaceBrowser').map(([, , action]) => action), ['open']);

  const moved = {...page, url: 'http://localhost:5000/moved', title: 'Moved page', back: true};
  await act(async () => listeners.forEach(listener => listener({id, action: 'state', state: moved})));
  assert.equal(all<HTMLInputElement>('.app-workspace-browser input')[0]?.value, moved.url);
  assert.deepEqual(texts('.app-panel__tab-title'), ['Moved page']);
  await act(async () => void (await new Promise(resolve => setTimeout(resolve, 700))));
  assert.deepEqual(went.filter(([command]) => command === 'workspaceBrowser').map(([, , action]) => action), ['open']);
});
test('leaving a chat asks its workspace pages to close instead of discarding them outright', async () => {
  const {went} = await draw('#/u/4/tasks/g1');
  await click('Open side panel');
  const search = all<HTMLInputElement>('.app-panel__search input')[0]!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(browser.HTMLInputElement.prototype, 'value')!.set!.call(search, 'localhost:5000');
    search.dispatchEvent(new browser.Event('input', {bubbles: true}) as unknown as Event);
  });
  await act(async () => all('.app-panel__search form')[0]!.dispatchEvent(new browser.Event('submit', {bubbles: true, cancelable: true}) as unknown as Event));
  await settled();
  const id = went.find(([command, , action]) => command === 'workspaceBrowser' && action === 'open')?.[1];
  assert.equal(typeof id, 'string');
  await draw('#/u/4/tasks/c1');
  const closing = went.filter(([command, tab, action]) => command === 'workspaceBrowser' && tab === id).map(([, , action]) => action);
  assert.ok(closing.includes('close'));
  assert.equal(closing.includes('discard'), false);
});

test('a workspace address request waits for the field after leaving full screen', async () => {
  const listeners = new Set<(event: WorkspaceBrowserEvent) => void>();
  const {went} = await draw('#/u/4/tasks/g1', undefined, env => {
    env.subscribeWorkspaceBrowser = listener => {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    };
  });
  await click('Open side panel');
  const search = all<HTMLInputElement>('.app-panel__search input')[0]!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(browser.HTMLInputElement.prototype, 'value')!.set!.call(search, 'localhost:5000');
    search.dispatchEvent(new browser.Event('input', {bubbles: true}) as unknown as Event);
  });
  await act(async () => all('.app-panel__search form')[0]!.dispatchEvent(new browser.Event('submit', {bubbles: true, cancelable: true}) as unknown as Event));
  const id = went.find(([command, , action]) => command === 'workspaceBrowser' && action === 'open')?.[1];
  assert.equal(typeof id, 'string');
  const emit = (action: WorkspaceBrowserEvent['action']) => listeners.forEach(listener => listener({id: id as string, action}));
  await act(async () => emit('enterFullscreen'));
  assert.equal(all('.app-workspace-browser input').length, 0);
  await act(async () => {
    emit('exitFullscreen');
    emit('focusAddress');
  });
  const address = all<HTMLInputElement>('.app-workspace-browser input')[0]!;
  assert.equal(browser.document.activeElement, address);
  assert.deepEqual([address.selectionStart, address.selectionEnd], [0, address.value.length]);

  address.setSelectionRange(4, 4);
  await act(async () => emit('focusAddress'));
  assert.deepEqual([address.selectionStart, address.selectionEnd], [0, address.value.length]);
});

test('reopening the workspace keeps the first navigation in flight', async () => {
  const opening = Promise.withResolvers<WorkspaceBrowserState>();
  const {went} = await draw('#/u/4/tasks/g1', {workspaceBrowser: () => opening.promise});
  await click('Open side panel');
  const search = all<HTMLInputElement>('.app-panel__search input')[0]!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(browser.HTMLInputElement.prototype, 'value')!.set!.call(search, 'localhost:5000');
    search.dispatchEvent(new browser.Event('input', {bubbles: true}) as unknown as Event);
  });
  await act(async () => all('.app-panel__search form')[0]!.dispatchEvent(new browser.Event('submit', {bubbles: true, cancelable: true}) as unknown as Event));
  await click('Collapse side panel');
  await click('Open side panel');
  assert.equal(went.filter(([command, , action]) => command === 'workspaceBrowser' && action === 'open').length, 1);

  await act(async () => opening.resolve({guestId: 'guest', url: 'http://localhost:5000', title: 'Local page', back: false, forward: false, loading: false, crashed: false, fullscreen: false, closing: false}));
  assert.equal(all('.app-workspace-browser embed')[0]?.getAttribute('data-content-id'), 'guest');
  assert.deepEqual(texts('.app-panel__tab-title'), ['Local page']);
});

test('a workspace recovers a failed native state read when its document becomes visible', async () => {
  const original = Object.getOwnPropertyDescriptor(browser.document, 'visibilityState');
  const visibility = (value: 'visible' | 'hidden') => act(async () => {
    Object.defineProperty(browser.document, 'visibilityState', {value, configurable: true});
    browser.document.dispatchEvent(new browser.Event('visibilitychange'));
  });
  const page: WorkspaceBrowserState = {guestId: 'retained-page', url: 'http://localhost:5000', title: 'Local page',
    back: false, forward: false, loading: false, crashed: false, fullscreen: false, closing: false};
  let reads = 0;
  try {
    await visibility('visible');
    const {went} = await draw('#/u/4/tasks/g1', {workspaceBrowser: async (_id, action) => {
      if (action === 'open') return page;
      if (reads++ === 0) throw new Error('Workspace read interrupted');
      return {...page, url: 'http://localhost:5000/?resumed=1', title: 'Local page reconnected'};
    }});
    await click('Open side panel');
    const search = all<HTMLInputElement>('.app-panel__search input')[0]!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(browser.HTMLInputElement.prototype, 'value')!.set!.call(search, page.url);
      search.dispatchEvent(new browser.Event('input', {bubbles: true}) as unknown as Event);
    });
    await act(async () => all('.app-panel__search form')[0]!.dispatchEvent(new browser.Event('submit', {bubbles: true, cancelable: true}) as unknown as Event));
    const guest = all('.app-workspace-browser embed')[0];
    assert.ok(guest);

    await visibility('hidden');
    await visibility('visible');
    assert.deepEqual(texts('.app-workspace-browser [role="alert"]'), ['Workspace read interrupted']);

    await visibility('hidden');
    await visibility('visible');
    assert.equal(all('.app-workspace-browser embed')[0], guest);
    assert.deepEqual(texts('.app-panel__tab-title'), ['Local page reconnected']);
    assert.equal(all<HTMLInputElement>('.app-workspace-browser input')[0]?.value, 'http://localhost:5000/?resumed=1');
    assert.deepEqual(texts('.app-workspace-browser [role="alert"]'), []);
    assert.deepEqual(went.filter(([command]) => command === 'workspaceBrowser').map(([, , action]) => action), ['open', 'state', 'state']);
  } finally {
    if (original) Object.defineProperty(browser.document, 'visibilityState', original);
    else Reflect.deleteProperty(browser.document, 'visibilityState');
  }
});

test('an HTML output opens in the visual sandbox and can switch to source and back', async () => {
  await draw('#/u/4/tasks/c1', {createdFile: 'artifacts/chart.html'});
  await settled();
  const output = all<HTMLButtonElement>('.app-chat-summary .kit-menu__item').find(row => row.querySelector('.kit-menu__name')?.textContent === 'chart.html');
  assert.ok(output);
  await act(async () => output.click());
  const frame = '.app-preview iframe[title="Weekly report"]';
  await until(() => all(frame).length === 1, 'the rendered HTML file');
  assert.equal(all(frame)[0]!.getAttribute('sandbox'), 'allow-scripts allow-forms');
  assert.equal(all(frame)[0]!.getAttribute('src'), '/aux-visual-frame.html');
  await click('View source');
  assert.equal(all(frame).length, 0);
  assert.match(all('.app-preview pre')[0]?.textContent ?? '', /<title>Weekly report<\/title>/);
  await click('Preview');
  await until(() => all(frame).length === 1, 'the rendered HTML file after returning from source');
});
