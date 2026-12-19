import assert from 'node:assert/strict';
import path from 'node:path';
import {after, beforeEach, test} from 'node:test';
import {Window} from 'happy-dom';
import type {ViteDevServer} from 'vite';
import {slice} from '../../platform/slice.ts';
import type {CodeStatus} from './code.ts';

const browser = new Window({url: 'http://localhost/'});
for (const name of ['window', 'document', 'Document', 'navigator', 'HTMLElement', 'HTMLDialogElement', 'Element', 'Node', 'customElements', 'CSSStyleSheet',
  'ShadowRoot', 'SVGElement', 'Text', 'DOMParser', 'ResizeObserver', 'MutationObserver', 'getComputedStyle', 'requestAnimationFrame', 'cancelAnimationFrame', 'localStorage'] as const)
  Object.defineProperty(globalThis, name, {value: name === 'window' ? browser : browser[name as 'document'], configurable: true, writable: true});
Object.assign(globalThis, {IS_REACT_ACT_ENVIRONMENT: true});

let vite: ViteDevServer;
let act: typeof import('react').act;
let mount: (element: unknown) => Promise<void>;
let rerender: (element: unknown) => Promise<void>;
let modules: {tools: typeof import('./CodeChatTools.tsx'); card: typeof import('./CodeCard.tsx'); code: typeof import('./code.ts'); data: typeof import('./data.ts'); parts: typeof import('./parts.tsx'); file: typeof import('./ChangedFile.tsx'); quick: typeof import('./QuickOpen.tsx'); review: typeof import('./review.tsx'); simulator: typeof import('./SimulatorPanel.tsx'); preview: typeof import('./PreviewServers.tsx')};
let react: typeof import('react');
let unmount = () => {};

// Set up as the file loads: node:test counts a top-level before() against the first test's timeout.
{
  const {createServer} = await import('vite');
  vite = await createServer({configFile: false, root: path.join(import.meta.dirname, '../../..'), appType: 'custom', logLevel: 'error', server: {middlewareMode: true, hmr: false, ws: false}, optimizeDeps: {noDiscovery: true, include: []}});
  const load = <Module,>(file: string) => vite.ssrLoadModule(file) as Promise<Module>;
  modules = {tools: await load('/src/chat/code/CodeChatTools.tsx'), card: await load('/src/chat/code/CodeCard.tsx'), code: await load('/src/chat/code/code.ts'), data: await load('/src/chat/code/data.ts'), parts: await load('/src/chat/code/parts.tsx'), file: await load('/src/chat/code/ChangedFile.tsx'), quick: await load('/src/chat/code/QuickOpen.tsx'), review: await load('/src/chat/code/review.tsx'), simulator: await load('/src/chat/code/SimulatorPanel.tsx'), preview: await load('/src/chat/code/PreviewServers.tsx')};
  react = await import('react');
  const {createRoot} = await import('react-dom/client');
  act = react.act;
  let root: ReturnType<typeof createRoot> | undefined;
  mount = async element => {
    if (root) act(() => root!.unmount());
    browser.document.body.innerHTML = '';
    root = createRoot(browser.document.body.appendChild(browser.document.createElement('div')) as unknown as HTMLElement);
    rerender = async next => { await act(async () => root!.render(next as never)); };
    await rerender(element);
    await act(async () => {});
    unmount = () => act(() => root!.unmount());
  };
}
after(() => (unmount(), vite.close()));

const STATUS: CodeStatus = {repo: true, root: '/r', cwd: '/r', branch: 'aux/x', worktree: false, base: 'main', upstream: 'origin/aux/x', ahead: 1, behind: 0, dirty: 2, fingerprint: 'f', remote: 'git@github.com:o/r.git', canWrite: true, github: true, checkpoint: {at: 5}, scripts: [{name: 'dev', command: 'vite'}], runs: [], servers: [], gh: true, pr: null, terminal: false, preview: null};
const CHANGES = {since: 'turn', files: [{path: 'src/app.tsx', status: 'modified', added: 3, removed: 1}, {path: 'b.txt', status: 'added', added: 1, removed: 0}]};

function host(answers: Record<string, unknown> = {}, chat: object = {}) {
  const asked: unknown[][] = [];
  const reply = async (procedure: string, input?: object) => {
    asked.push([procedure, input]);
    const available: Record<string, unknown> = {status: STATUS, changes: CHANGES, openTargets: {targets: []}, ...answers};
    const found = available[procedure];
    if (found instanceof Error) throw found;
    return typeof found === 'function' ? found(input) : found;
  };
  return {asked, value: {api: {query: reply, mutate: reply}, sessionId: 's1', chat, toast() {}, confirm() {}, openTab() {}, openBeside() {}} as never};
}
const render = (child: unknown, given = host()) => mount(react.createElement(modules.parts.CodeHostContext, {value: given.value}, child as never));
const all = (selector: string) => [...browser.document.querySelectorAll(selector)] as unknown as HTMLElement[];
const openMenus = () => act(() => all('.kit-menu[popover]').forEach(menu => menu.dispatchEvent(Object.assign(new browser.Event('beforetoggle'), {newState: 'open'}) as unknown as Event)));
const button = (text: string) => all('button').find(each => each.textContent === text) as HTMLButtonElement | undefined;

beforeEach(() => (modules.data.forgetCode(), modules.code.codeCards.clear()));

test('a fresh simulator screenshot replaces the frozen stream image after disconnect', async () => {
  Object.defineProperty(browser.document, 'visibilityState', {value: 'visible', configurable: true});
  const offline = Promise.withResolvers<unknown>();
  const device = {id: 'phone', name: 'iPhone', runtime: 'iOS', build: '', model: 'iPhone', booted: true};
  let capture = 0;
  const given = host({
    simulatorDevices: {available: true, devices: [device], inputAvailable: false},
    simulatorCapture: () => ({device, width: 400, height: 800, orientation: 'portrait', appearance: 'light',
      image: Buffer.from("screenshot " + ++capture).toString('base64')}),
    simulatorStream: (input: {after?: number; close?: boolean}) => input.close ? null : input.after === 0 ?
      {sequence: 1, image: Buffer.from('video').toString('base64')} : offline.promise,
  });
  const image = () => all('.code-simulator__pixels')[0]?.getAttribute('src');
  try {
    await render(react.createElement(modules.simulator.SimulatorPanel), given);
    assert.match(image() ?? '', /^blob:/);
    await act(async () => offline.reject(new Error('Disconnected')));
    assert.match(image() ?? '', /^data:image\/png;base64,/);
    const first = image();
    await act(async () => all('[aria-label="Refresh screenshot"]')[0]!.click());
    assert.notEqual(image(), first);
    assert.equal(image(), 'data:image/png;base64,' + Buffer.from('screenshot 2').toString('base64'));
  } finally {
    await render(null);
  }
});

test('using two line numbers in Files attaches only that working tree excerpt', async () => {
  const attachments: {name?: string; data?: unknown}[] = [];
  const given = host({file: {text: 'ordinary\n  important\nalso important\nordinary\n'}},
    {whileReading: async (operation: Promise<{attached: {name?: string; data?: unknown}[]}>) => { const read = await operation; attachments.push(...read.attached); return read; }});
  await modules.quick.preloadCodeEditor();
  await render(react.createElement(modules.quick.CodeFileView, {path: 'src/app.tsx', openIn: undefined, onClose() {}}), given);
  await act(async () => new Promise(resolve => setTimeout(resolve, 20)));
  await act(async () => all('[aria-label="Line 2"]')[0]!.click());
  await act(async () => all('[aria-label="Line 3"]')[0]!.dispatchEvent(new browser.MouseEvent('click', {bubbles: true, shiftKey: true}) as unknown as MouseEvent));
  assert.equal(all('[aria-label="Wrap lines"]')[0]!.getAttribute('aria-pressed'), 'true');
  assert.deepEqual(all('.code-file__number[aria-pressed="true"]').map(each => each.getAttribute('aria-label')), ['Line 2', 'Line 3']);
  await act(async () => all('[aria-label="Add selection to message"]')[0]!.click());
  assert.equal(attachments[0]?.name, 'app.tsx-L2-L3.txt');
  assert.match(Buffer.from(String(attachments[0]?.data), 'base64').toString(), /^File: "src\/app\.tsx"\nVersion: working tree \(SHA-256: [0-9a-f]{64}\)\nLines: 2-3\n\n  important\nalso important$/);
});

test("the card's git actions wait while the agent works or waits on the user", async () => {
  for (const [isAgentBusy, isDisabled] of [[false, false], [true, true]] as const) {
    modules.data.forgetCode();
    modules.code.codeCards.clear();
    await render(react.createElement(modules.card.CodeCard, {isAgentBusy}));
    await openMenus();
    for (const label of ['Commit, push & PR', 'Restore', 'New branch']) assert.equal(all('button').find(each => each.textContent?.includes(label))?.hasAttribute('disabled'), isDisabled, `${label}, agent busy: ${isAgentBusy}`);
  }
});

test('hiding Changes pauses status polling and preserves its open diff, search and scroll position', async t => {
  t.mock.timers.enable({apis: ['setTimeout']});
  const given = host({fileDiff: {diff: '', before: null, after: null}, searchDiff: {matches: [], limited: false}});
  const card = (isEnabled: boolean) => react.createElement(modules.parts.CodeHostContext, {value: given.value},
    react.createElement(modules.card.CodeCard, {isAgentBusy: false, isEnabled}));
  const statusReads = () => given.asked.filter(([name]) => name === 'status').length;
  await mount(card(false));
  assert.equal(statusReads(), 0);
  await rerender(card(true));
  const file = all('button[title="src/app.tsx"]')[0]!;
  await act(async () => file.click());
  await act(async () => all('button[aria-label="Search diffs"]')[0]!.click());
  const input = all('input[type="search"]')[0] as HTMLInputElement;
  await act(async () => {
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), 'value')!.set!.call(input, 'needle');
    input.dispatchEvent(new browser.Event('input', {bubbles: true}) as never);
  });
  const panel = all('.code-panel')[0]!;
  panel.scrollTop = 75;

  await rerender(card(false));
  const before = statusReads();
  await act(async () => t.mock.timers.tick(120_000));
  assert.equal(statusReads(), before);
  await rerender(card(true));
  assert.equal(all('button[title="src/app.tsx"]')[0]?.getAttribute('aria-expanded'), 'true');
  assert.equal((all('input[type="search"]')[0] as HTMLInputElement).value, 'needle');
  assert.equal(all('.code-panel')[0]?.scrollTop, 75);
  await act(async () => t.mock.timers.tick(120_000));
  assert.ok(statusReads() > before);
  await rerender(null);
});

test('project review availability and the reading guide follow the mounted chat session', async () => {
  const session = slice({projectId: '', incognito: false, model: {modelId: 'first'}});
  const given = host({reviewGuide: {guide: null, stale: false}}, {session});
  const {PullRequestGuide} = await vite.ssrLoadModule('/src/chat/code/PullRequestGuide.tsx') as typeof import('./PullRequestGuide.tsx');
  await render(react.createElement(react.Fragment, null,
    react.createElement(modules.card.CodeCard, {isAgentBusy: false}),
    react.createElement(PullRequestGuide, {number: 1, head: 'head', base: 'base', locked: false, onOpen() {}, onQuestion: () => false}),
  ), given);
  await act(async () => button('Review guide')!.click());
  const projectReview = () => all('button[aria-label="Review Project repositories"]')[0];
  const guide = () => all('.code-review-guide__content p')[0]?.textContent;
  assert.equal(projectReview(), undefined);
  assert.match(guide()!, /with first/);
  await act(async () => session.set({projectId: 'project', incognito: false, model: {modelId: 'second'}}));
  assert.ok(projectReview());
  assert.match(guide()!, /with second/);
  await act(async () => session.set({...session.get(), incognito: true}));
  assert.equal(projectReview(), undefined);
});

test('Preview reads SSH servers only for a remote checkout and clears them on returning local', async () => {
  let status = STATUS;
  const given = host({status: () => status, sshRemoteServers: {hostId: 'ssh', hostName: 'remote', servers: [{port: 8080}]}});
  const sshReads = () => given.asked.filter(([name]) => name === 'sshRemoteServers').length;
  await render(react.createElement(modules.card.CodeCard, {isAgentBusy: false}), given);
  await act(async () => all('[role="tab"][aria-label="Preview"]')[0]!.click());
  assert.equal(sshReads(), 0);
  status = {...STATUS, host: {state: 'connected', name: 'remote', path: '/repo'}};
  await act(async () => modules.data.invalidateCode('s1', ['status']));
  assert.equal(sshReads(), 1);
  assert.equal(all('.code-server__port')[0]?.textContent, 'remote:8080');
  status = STATUS;
  await act(async () => modules.data.invalidateCode('s1', ['status']));
  assert.equal(all('.code-server__port').length, 0);
  await act(async () => modules.data.invalidateCode('s1', ['sshRemoteServers']));
  assert.equal(sshReads(), 1);
});

test('once the chat has a turn checkpoint, what is not committed stays one choice away, on main too (QA 792)', async () => {
  const uncommitted = {since: 'commit', files: [{path: 'src/math.mjs', status: 'modified', added: 2, removed: 1}]};
  const given = host({status: {...STATUS, branch: 'main', base: null}, changes: (input?: {against?: string}) => input?.against === 'head' ? uncommitted : {since: 'turn', files: []},
    fileDiff: {diff: '', before: null, after: null, binary: false}});
  await render(react.createElement(modules.card.CodeCard, {isAgentBusy: false}), given);
  assert.match(browser.document.querySelector('.code-empty')?.textContent ?? '', /^No changes this turn\./);
  await act(async () => button('Show uncommitted changes')!.click());
  await act(async () => void (await new Promise(resolve => setTimeout(resolve, 5))));
  assert.ok(given.asked.some(([procedure, input]) => procedure === 'changes' && (input as {against?: string}).against === 'head'));
  assert.ok(all('.code-row').some(each => each.title === 'src/math.mjs'), 'the uncommitted file shows');
  await openMenus();
  assert.deepEqual(all('[role="menuitemradio"]').map(item => [item.textContent?.replace(/[A-Z]$/, ''), item.getAttribute('aria-checked')]),
    [['This turn', 'false'], ['Uncommitted', 'true']]);
});

test('staged-only commit and suggestion use the Git index, including partially staged files', async () => {
  const path = 'src/app.tsx';
  const revision = 'index-revision';
  const given = host({
    status: {...STATUS, upstream: null, remote: null},
    stagedFiles: {files: [{path, status: 'MM', staged: true, unstaged: true}], stagedFiles: [path]},
    commitPreview: {revision, files: [{path, status: 'M'}, {path: 'b.txt', status: 'A'}], stagedFiles: [path]},
    suggestCommit: {message: 'Commit the staged changes'}, gitAction: {commit: 'abc'},
  });
  await render(react.createElement(modules.card.CodeCard, {isAgentBusy: false}), given);
  assert.equal(all('.code-row[title="src/app.tsx"] .code-staged')[0]?.textContent, 'Staged');
  await act(async () => all('.code-git__run')[0]!.click());
  assert.equal(all('.code-commit-file .code-staged')[0]?.textContent, 'Staged');
  await act(async () => button('Staged only (1)')!.click());
  assert.equal(button('Staged only (1)')?.getAttribute('aria-pressed'), 'true');
  assert.deepEqual(all('.code-commit-file input').map(node => [(node as HTMLInputElement).checked, (node as HTMLInputElement).disabled]), [[true, true], [false, true]]);
  await act(async () => button('Select all')!.click());
  assert.equal(button('Staged only (1)')?.getAttribute('aria-pressed'), 'false');
  assert.ok(all('.code-commit-file input').every(node => !(node as HTMLInputElement).disabled));
  await act(async () => button('Staged only (1)')!.click());
  await act(async () => button('Suggest message')!.click());
  assert.deepEqual(given.asked.find(([procedure]) => procedure === 'suggestCommit')?.[1], {scope: {staged: true}, revision});
  await act(async () => button('Commit staged')!.click());
  const action = given.asked.find(([procedure]) => procedure === 'gitAction')?.[1] as {action: string; scope: object; revision: string; message: string};
  assert.deepEqual([action.action, action.scope, action.revision, action.message], ['commit', {staged: true}, revision, 'Commit the staged changes']);
});

test("the review's tabs work by keyboard and commit sends only the reviewed selection", async () => {
  const given = host({gitAction: {commit: 'abc'}, commitPreview: {revision: 'file-list-revision', files: [
    {path: 'src/app.tsx', status: 'M'}, {path: 'b.txt', status: 'A'},
  ]}});
  await render(react.createElement(modules.card.CodeCard, {isAgentBusy: false}), given);
  assert.deepEqual(all('[role="tab"]').map(tab => [tab.id, tab.tabIndex, tab.getAttribute('aria-label'), tab.getAttribute('aria-controls')]), [
    ['aux-code-s1-changes', 0, 'Changes 2', 'aux-code-s1-panel'],
    ['aux-code-s1-scripts', -1, 'Scripts', 'aux-code-s1-panel'],
    ['aux-code-s1-preview', -1, 'Preview', 'aux-code-s1-panel'],
  ]);
  assert.equal(all('[role="tabpanel"]')[0]!.getAttribute('aria-labelledby'), 'aux-code-s1-changes');
  assert.equal(all('input[aria-label="Commit message"]').length, 0);
  assert.equal(all('.code-git__run')[0]?.getAttribute('aria-label'), 'Commit, push & PR');
  await act(async () => all('.code-git__run')[0]!.click());
  // The commit panel opens at the top of Changes, not in a dialog.
  const dialog = browser.document.querySelector('form.code-git-panel');
  assert.equal(browser.document.querySelector('dialog[open]'), null);
  assert.equal(dialog?.querySelector('.code-git-panel__title')?.textContent, 'Commit changes');
  assert.equal(given.asked.some(([procedure]) => procedure === 'gitAction'), false);
  await act(async () => {
    (dialog!.querySelector('input[type="checkbox"]') as unknown as HTMLInputElement).click();
    const field = dialog!.querySelector('textarea') as unknown as HTMLTextAreaElement;
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), 'value')!.set!.call(field, 'Fix the app');
    field.dispatchEvent(new browser.Event('input', {bubbles: true}) as never);
  });
  await act(async () => {
    const form = dialog!;
    form.dispatchEvent(new browser.Event('submit', {bubbles: true, cancelable: true}) as never);
  });
  await act(async () => void (await new Promise(resolve => setTimeout(resolve, 5))));
  const action = given.asked.find(([procedure]) => procedure === 'gitAction')?.[1] as {action: string; commandId: string; scope: object; revision: string; message: string};
  assert.equal(typeof action.commandId, 'string');
  assert.deepEqual({name: action.action, scope: action.scope, revision: action.revision, message: action.message},
    {name: 'commit_push_pr', scope: {paths: ['src/app.tsx']}, revision: 'file-list-revision', message: 'Fix the app'});
  // Arrow keys move between the tabs.
  await act(async () => void all('[role="tab"]')[0]!.dispatchEvent(new browser.KeyboardEvent('keydown', {key: 'ArrowRight', bubbles: true, cancelable: true}) as never));
  assert.deepEqual([all('[role="tab"][aria-selected="true"]')[0]!.id, browser.document.activeElement?.id], ['aux-code-s1-scripts', 'aux-code-s1-scripts']);
});

test('the GitHub chip loads checks on demand and adds the failing log and extracted errors to the focused chat draft', async () => {
  const url = 'https://github.com/o/r/pull/17';
  const pr = {number: 17, state: 'open', checks: 'failing', url, title: 'Fix progress'};
  const checks = Promise.withResolvers<unknown>();
  const log = Promise.withResolvers<unknown>();
  const drafts: string[] = [];
  const files: {name: string; data: string}[] = [];
  const notices: string[][] = [];
  const given = host({status: {...STATUS, pr}, prChecks: () => checks.promise, prCheckLog: () => log.promise}, {
    addDraft: (text: string) => drafts.push(text),
    whileReading: async (operation: Promise<{attached: typeof files}>) => {
      const result = await operation;
      files.push(...result.attached);
      return result;
    },
  });
  Object.assign(given.value, {toast: (...message: string[]) => notices.push(message)});
  await render(react.createElement('div', {className: 'app-chat-page'},
    react.createElement('div', {className: 'chat-frame'}, react.createElement('textarea', {className: 'composer-field'})),
    react.createElement(modules.card.CodeCard, {isAgentBusy: false})), given);
  assert.equal(given.asked.some(([name]) => name === 'prChecks'), false);
  const chip = all('button.code-host-chip')[0]!;
  const menu = all('.code-pr-checks')[0]!;
  assert.equal(chip.getAttribute('popovertarget'), menu.id);
  assert.equal(menu.getAttribute('popover'), 'auto');
  const toggle = (newState: 'open' | 'closed') => menu.dispatchEvent(Object.assign(new browser.Event('beforetoggle'), {newState}) as unknown as Event);
  Object.assign(menu, {hidePopover: () => toggle('closed')});
  await act(async () => { toggle('open'); });
  assert.deepEqual(given.asked.filter(([name]) => name === 'prChecks'), [['prChecks', {number: 17}]]);
  assert.ok(all('[aria-label="Loading checks"]')[0]);
  assert.equal(all('.code-pr-checks__head a')[0]?.getAttribute('href'), url);
  const check = (name: string, status: string) => ({name, status, isActions: true, hasLog: true});
  await act(async () => checks.resolve({...pr, state: 'failing', checks: [
    {...check('Tests / unit', 'failure'), required: true, url: url + '/checks', runId: '42', jobId: 0},
    check('Types', 'success'), check('Release', 'pending'), check('Sign', 'cancelled'), check('QA', 'action-required'),
    check('Deploy', 'skipped'), check('Coverage', 'neutral'),
  ]}));
  const rows = all('.code-pr-checks__row');
  assert.deepEqual(rows.map(row => row.querySelector('.code-pr-checks__detail')?.textContent),
    ['Tests / unitFailed · Required', 'TypesPassed', 'ReleasePending', 'SignCancelled', 'QAAction required', 'DeploySkipped', 'CoverageNeutral']);
  assert.equal(rows[0]?.querySelector('a')?.href, url + '/checks');
  const buttons = all('.code-pr-checks__row button') as HTMLButtonElement[];
  assert.equal(buttons.length, 3);
  await act(async () => { buttons[0]!.click(); buttons[0]!.click(); });
  assert.equal(buttons[0]!.disabled, true);
  assert.deepEqual(given.asked.filter(([name]) => name === 'prCheckLog'), [['prCheckLog', {number: 17, check: 'Tests / unit', runId: '42', jobId: 0}]]);
  const text = 'starting unit tests\n' + '.'.repeat(1900) + '\nExpected 3, got 2.';
  await act(async () => log.resolve({number: 17, check: 'Tests / unit', status: 'failure', errors: ['tests/unit.ts:17'], log: text, truncated: true}));
  assert.equal(drafts.length, 1);
  assert.match(drafts[0]!, /Tests \/ unit CI check on PR #17/);
  assert.match(drafts[0]!, /tests\/unit.ts:17/);
  assert.match(drafts[0]!, /Expected 3, got 2/);
  assert.match(drafts[0]!, /truncated/);
  assert.doesNotMatch(drafts[0]!, /starting unit tests/);
  assert.equal(files[0]?.name, 'pr-17-Tests - unit.log');
  assert.equal(Buffer.from(files[0]!.data, 'base64').toString(), text);
  assert.equal(chip.getAttribute('aria-expanded'), 'false');
  assert.equal(browser.document.activeElement, all('.composer-field')[0]);
  assert.deepEqual(notices.map(([kind]) => kind), ['success']);
});

test('empty checks preserve PR navigation and a log read failure leaves the action available', async () => {
  const pr = {number: 18, state: 'open', url: 'https://github.com/o/r/pull/18'};
  let reply: object | undefined;
  const errors: string[] = [];
  const given = host({status: {...STATUS, pr}, prChecks: () => reply, prCheckLog: new Error('Log expired')});
  Object.assign(given.value, {toast: (kind: string, message: string) => { if (kind === 'error') errors.push(message); }});
  await render(react.createElement(modules.card.CodeCard, {isAgentBusy: false}), given);
  const toggle = (newState: 'open' | 'closed') => act(async () => {
    all('.code-pr-checks')[0]!.dispatchEvent(Object.assign(new browser.Event('beforetoggle'), {newState}) as unknown as Event);
  });
  for (const unsupported of [undefined, {}]) {
    reply = unsupported;
    await toggle('open');
    assert.match(all('.code-pr-checks__notice')[0]!.textContent!, /Checks are unavailable/);
    await toggle('closed');
  }
  reply = {...pr, state: null, checks: []};
  await toggle('open');
  assert.match(all('.code-pr-checks__notice')[0]!.textContent!, /No checks reported/);
  assert.equal(all('.code-pr-checks__head a')[0]?.getAttribute('href'), pr.url);
  await toggle('closed');
  reply = {...pr, state: 'failing', checks: [{name: 'Signing', status: 'action-required', runId: null, isActions: false, hasLog: false}]};
  await toggle('open');
  await act(async () => button('Send log to chat')!.click());
  assert.deepEqual(given.asked.filter(([name]) => name === 'prCheckLog'), [['prCheckLog', {number: 18, check: 'Signing'}]]);
  assert.match(errors[0]!, /Log expired/);
  assert.equal(button('Send log to chat')?.disabled, false);
});

test('the split button previews a draft and only opens the pull request after the user confirms', async () => {
  const draft = {title: 'Fix checkout', body: '## Testing\n\n- pnpm test — passed (exit 0)', head: 'a'.repeat(40), branch: 'aux/x', base: 'main'};
  const given = host({gitAction: {prDraft: draft}, pullRequest: {url: 'https://github.com/o/r/pull/1'}, status: {...STATUS, dirty: 0}});
  await render(react.createElement(modules.card.CodeCard, {isAgentBusy: false}), given);
  const label = modules.code.resolveGitAction({...STATUS, dirty: 0});
  assert.equal(label?.kind, 'run');
  assert.equal(all('.code-git__run')[0]?.getAttribute('aria-label'), label!.label);
  await act(async () => all('.code-git__run')[0]!.click());
  const dialog = browser.document.querySelector('form.code-git-panel');
  assert.equal(dialog?.querySelector('.code-git-panel__title')?.textContent, 'Review pull request');
  // Escape closes the panel and gives the keyboard back to the split button; the draft's words come back with it.
  await act(async () => void dialog!.dispatchEvent(new browser.KeyboardEvent('keydown', {key: 'Escape', bubbles: true, cancelable: true}) as never));
  assert.equal(browser.document.querySelector('form.code-git-panel'), null);
  assert.equal(browser.document.activeElement, all('.code-git__run')[0]);
  await act(async () => all('.code-git__run')[0]!.click());
  await act(async () => void (await new Promise(resolve => setTimeout(resolve, 5))));
  const panel = browser.document.querySelector('form.code-git-panel')!;
  assert.match(panel.querySelector('textarea')!.value, /passed \(exit 0\)/);
  assert.equal(given.asked.some(([method]) => method === 'pullRequest'), false);
  await act(async () => void panel.dispatchEvent(new browser.Event('submit', {bubbles: true, cancelable: true}) as never));
  const call = given.asked.find(([method]) => method === 'pullRequest')?.[1] as {title: string; head: string};
  assert.deepEqual([call.title, call.head], [draft.title, draft.head]);
});

const reviewRevision = {number: 32, repository: {selector: 'acme/aux'}, login: 'reviewer', head: 'abcdef12', base: '12345678', title: 'Notes', open: true};
const reviewPath = 'src/review.ts';
const reviewHunks = [{header: '@@ -10,2 +10,3 @@', lines: [
  {text: '-before', left: 10}, {text: '+after', right: 10}, {text: '+extra', right: 11}, {text: ' context', left: 11, right: 12},
]}];

test('review patches preserve original line coordinates and use the plain fallback on incomplete patches', () => {
  const parse = modules.review.buildReviewFileDiff;
  const diff = parse('src/file with spaces.ts', reviewHunks)!;
  assert.equal(diff.name, 'src/file with spaces.ts');
  assert.equal(diff.lang, 'typescript');
  assert.deepEqual([diff.hunks[0]?.deletionStart, diff.hunks[0]?.additionStart, diff.hunks[0]?.additionCount], [10, 10, 3]);
  assert.equal(parse(reviewPath, []), null);
  assert.equal(parse(reviewPath, [{header: '@@ -8,2 +8,2 @@', lines: [{text: ' only one line'}]}]), null);
});

test('the unified review diff anchors range notes on both sides, saves the review and sends a separate note to chat', async () => {
  const drafts: string[] = [];
  let savedReview: object | null = null;
  const given = host({
    reviewSnapshot: (input: {path?: string}) => ({revision: reviewRevision, files: [{path: reviewPath, status: 'modified'}], draft: savedReview,
      ...(input.path ? {file: {path: reviewPath, hunks: reviewHunks}} : {})}),
    reviewDraft: (input: {action: string}) => {
      if (input.action === 'save') savedReview = {...input, revision: reviewRevision, id: 'draft'};
      return input.action === 'save' ? savedReview : {};
    },
    reviewGuide: {guide: {revision: reviewRevision, model: {modelId: 'ember'}, stops: [{question: 'Cover the new path?', files: [
      {path: reviewPath, anchor: {side: 'RIGHT', startLine: 10, line: 11, excerpt: 'after\nextra'}},
    ]}]}},

  }, {addDraft: (text: string) => drafts.push(text)});
  function ReviewInChat() {
    const [open, setOpen] = react.useState(true);
    return react.createElement('div', {className: 'app-chat-page'},
      react.createElement('div', {className: 'chat-frame'}, react.createElement('textarea', {className: 'composer-field'})),
      open ? react.createElement(modules.review.ReviewDialog, {number: 32, onClose: () => setOpen(false)})
        : react.createElement('button', {onClick: () => setOpen(true)}, 'Reopen review'));
  }
  await vite.ssrLoadModule('/src/chat/code/DiffRenderer.tsx');
  await render(react.createElement(ReviewInChat), given);
  const diff = all('.code-review-diff')[0]!;
  const renderer = () => diff.querySelector('diffs-container');
  assert.ok(renderer());
  assert.equal(all('.code-review-line').length, 0);
  const layout = button('Split view')!;
  await act(async () => layout.click());
  assert.equal(button('Unified view')?.getAttribute('aria-pressed'), 'true');
  await act(async () => button('Unified view')!.click());
  const key = async (key: string, shiftKey = false) => act(async () => {
    diff.dispatchEvent(new browser.KeyboardEvent('keydown', {key, shiftKey, bubbles: true, cancelable: true}) as never);
  });
  const fillNote = async (body: string) => {
    const input = renderer()!.querySelector('textarea')!;
    assert.ok(input);
    await act(async () => {
      Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), 'value')!.set!.call(input, body);
      input.dispatchEvent(new browser.Event('input', {bubbles: true}) as never);
    });
  };
  await key('ArrowRight');
  await key('ArrowDown', true);
  await fillNote('Review these additions.');
  await act(async () => button('Add to PR review')!.click());
  assert.equal(renderer()!.querySelector('.code-line-comment__body')?.textContent, 'Review these additions.');
  await act(async () => button('Save draft')!.click());
  assert.deepEqual((given.asked.find(([method]) => method === 'reviewDraft')![1] as {notes: unknown[]}).notes,
    [{path: reviewPath, side: 'RIGHT', startLine: 10, line: 11, body: 'Review these additions.'}]);
  assert.equal(button('Submit review')?.disabled, false);
  await act(async () => button('Review guide')!.click());
  await act(async () => button('Draft line comment')!.click());
  assert.equal(renderer()!.querySelector('textarea')?.value, 'Cover the new path?');
  assert.match(renderer()!.querySelector('.code-line-comment--editor')?.textContent ?? '', /L10–L11/);
  await act(async () => button('Add to PR review')!.click());
  const deletedNumber = renderer()!.shadowRoot?.querySelector('[data-column-number="10"][data-line-type="change-deletion"]');
  assert.ok(deletedNumber, 'Pierre rendered the original line number in its shadow DOM');
  await act(async () => {
    deletedNumber.dispatchEvent(new browser.PointerEvent('pointerdown', {bubbles: true, composed: true, pointerType: 'mouse', pointerId: 7}) as never);
    browser.document.dispatchEvent(new browser.PointerEvent('pointerup', {bubbles: true, pointerType: 'mouse', pointerId: 7}));
  });
  await fillNote('Explain this deletion.');
  await act(async () => button('Send to chat')!.click());
  await act(async () => new Promise<void>(resolve => requestAnimationFrame(() => resolve())));
  assert.equal(all('dialog').length, 0);
  assert.equal(browser.document.activeElement, all('.composer-field')[0]);
  assert.match(drafts[0]!, /acme\/aux#32[\s\S]*src\/review.ts · Original · 10[\s\S]*Explain this deletion/);
  assert.equal(given.asked.filter(([method]) => method === 'reviewDraft').length, 1);
  await act(async () => button('Reopen review')!.click());
  assert.deepEqual(all('.code-line-comment__body').map(node => node.textContent), ['Review these additions.', 'Cover the new path?']);
  await act(async () => button('Save draft')!.click());
  await act(async () => button('Submit review')!.click());
  assert.deepEqual(given.asked.filter(([method]) => method === 'reviewDraft').at(-1)?.[1], {number: 32, draftId: 'draft', action: 'publish'});
});

test('the comments tray merges local line comments into an open PR draft, preserving other edits', async () => {
  const lineComments = await vite.ssrLoadModule('/src/chat/code/LineComments.tsx') as typeof import('./LineComments.tsx');
  const pr = {number: 32, url: 'https://github.com/acme/aux/pull/32', state: 'open' as const};
  const existing = {path: reviewPath, side: 'RIGHT', line: 12, body: 'Existing note'};
  const saved = Promise.withResolvers<void>();
  const given = host({status: {...STATUS, pr}, reviewSnapshot: {revision: reviewRevision, draft: {revision: reviewRevision,
    id: 'existing-draft', body: 'Summary', verdict: 'approve', notes: [existing]}}, reviewDraft: () => saved.promise});
  lineComments.clearLineComments('s1');
  try {
    lineComments.addLineComment('s1', {path: reviewPath, side: 'deletions', startLine: 10, endLine: 11, body: 'Local note'});
    await render(react.createElement(modules.card.CodeCard, {isAgentBusy: false}), given);
    const publish = button('Publish to PR #32')!;
    assert.ok(publish);
    await act(async () => publish.click());
    assert.equal(publish.disabled, true);
    assert.deepEqual(given.asked.find(([method]) => method === 'reviewDraft')?.[1], {number: 32, action: 'save', head: reviewRevision.head,
      base: reviewRevision.base, draftId: 'existing-draft', verdict: 'approve', body: 'Summary',
      notes: [existing, {path: reviewPath, side: 'LEFT', line: 11, startLine: 10, body: 'Local note'}]});
    await act(async () => {
      lineComments.addLineComment('s1', {path: reviewPath, side: 'file', startLine: 12, endLine: 12, body: 'Added while saving'});
      saved.resolve();
    });
    assert.deepEqual(lineComments.listLineComments('s1').map(comment => comment.body), ['Added while saving']);
  } finally {
    await act(async () => lineComments.clearLineComments('s1'));
  }
});

test('retrying a tray save after a lost response keeps the already-saved PR note once', async () => {
  const comment = {id: 'local-note', path: reviewPath, side: 'deletions' as const, startLine: 10, endLine: 11, body: 'Keep this', createdAt: 1};
  let draft: object | null = null;
  const given = host({reviewSnapshot: () => ({revision: reviewRevision, draft}), reviewDraft: (input: object) => {
    draft = {...input, id: 'saved', revision: reviewRevision};
    throw new Error('Disconnected');
  }});
  await assert.rejects(modules.review.saveLineCommentsToPr(given.value, 32, [comment]), /Disconnected/);
  assert.equal(await modules.review.saveLineCommentsToPr(given.value, 32, [comment]), true);
  assert.equal(given.asked.filter(([method]) => method === 'reviewDraft').length, 1);
});

test('pull request review keeps a pending line comment when changing files and confirms a guide question in place', async () => {
  const revision = {number: 32, repository: {selector: 'acme/aux'}, login: 'reviewer', head: 'abcdef12', base: '12345678', title: 'Notes', open: true};
  const files = [{path: 'src/work.ts', status: 'modified'}, {path: 'src/other.ts', status: 'modified'}];
  const hunks = [{header: '@@', lines: [{text: '+first', right: 2}]}];
  const drafted: string[] = [];
  const given = host({
    reviewSnapshot: (input: {path?: string}) => ({revision, files, draft: null, ...(input.path ? {file: {path: input.path, hunks}} : {})}),
    reviewGuide: {guide: {revision, model: {modelId: 'ember'}, stops: [{title: 'Check a case', question: 'Why does this branch return early?', files: []}]}},
    reviewDraft: (input: object) => ({...input, revision, id: 'draft1'}),
  }, {addDraft: (text: string) => drafted.push(text)});
  let closed = false;
  await render(react.createElement(modules.review.ReviewDialog, {number: 32, onClose: () => { closed = true; }}), given);
  await act(async () => all('.code-review-line button')[0]!.click());
  const enter = async (field: HTMLTextAreaElement, text: string) => act(async () => {
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), 'value')!.set!.call(field, text);
    field.dispatchEvent(new browser.Event('input', {bubbles: true}) as never);
  });
  await enter(all('textarea')[0] as HTMLTextAreaElement, 'Please cover this edge case.');
  assert.equal(button('Save draft')?.disabled, false);
  await act(async () => {
    const file = all('select[aria-label="Changed file"]')[0] as HTMLSelectElement;
    file.value = [...file.options].find(option => option.textContent === 'src/other.ts')!.value;
    file.dispatchEvent(new browser.Event('change', {bubbles: true}) as never);
  });
  assert.ok(given.asked.some(([name, input]) => name === 'reviewSnapshot' && (input as {path?: string}).path === 'src/other.ts'));
  await act(async () => button('Review guide')!.click());
  await act(async () => button('Ask in chat')!.click());
  assert.equal(closed, false);
  assert.equal(all('.code-review-guide [role="status"]')[0]?.textContent, 'Added to chat draft');
  assert.match(drafted[0]!, /Why does this branch return early\?/);
  await act(async () => button('Save draft')!.click());
  const [, saved] = given.asked.find(([name]) => name === 'reviewDraft')!;
  assert.deepEqual((saved as {notes: unknown[]}).notes, [{path: 'src/work.ts', side: 'RIGHT', line: 2, body: 'Please cover this edge case.'}]);
  assert.equal(button('Submit review')?.disabled, false);
});

test("a diff that can't load says why, a large one waits for Show diff, and a long patch draws a page at a time", async () => {
  const file = {path: 'src/app.tsx', status: 'modified' as const, added: 900, removed: 0};
  await render(react.createElement(modules.file.ChangedFile, {file, diffStyle: 'unified', openIn: undefined}), host({fileDiff: new Error('bad object')}));
  await act(async () => all('.code-row')[0]!.click());
  assert.equal(browser.document.querySelector('.code-diff__guard span')?.textContent, 'This diff has 900 changed lines.');
  await act(async () => button('Show diff')!.click());
  await act(async () => {});
  assert.equal(browser.document.querySelector('.code-diff__note')?.textContent, 'bad object');
  const patch = ['@@ -0,0 +1,900 @@', ...Array.from({length: 900}, (_, at) => `+line ${at}`)].join('\n');
  await render(react.createElement(modules.parts.PatchLines, {patch}));
  assert.deepEqual([all('.code-patch__line').length, !!button('Show 400 more lines')], [400, true]);
});

test('opening a large diff search result loads the file and shows its matching line even when full versions are too large', async () => {
  const file = {path: 'src/huge.ts', status: 'modified' as const, added: 1300, removed: 100};
  const jump = {path: file.path, side: 'additions' as const, line: 2430, snippet: 'const requestedMatch = 1;', query: 'requestedMatch', digest: 'matched-on-daemon', request: 1};
  const given = host({fileDiff: {before: null, after: null, binary: false, diff: '@@ -1 +1 @@\n-first\n+second'}});
  const opened: number[] = [];
  const openIn = Object.assign((_file: string, line?: number) => { if (line) opened.push(line); }, {label: 'Editor'});
  await render(react.createElement(modules.file.ChangedFile, {file, jump, diffStyle: 'unified', openIn}), given);
  await act(async () => {});
  assert.equal(all('.code-diff__guard').length, 0);
  assert.ok(given.asked.some(([name]) => name === 'fileDiff'));
  assert.equal(all('.code-diff__search-hit span')[0]?.textContent, 'After · Line 2430');
  assert.equal(all('.code-diff__search-hit mark')[0]?.textContent, 'requestedMatch');
  await act(async () => button('Open in Editor')!.click());
  assert.deepEqual(opened, [2430]);
});

test('an in-view file shares its payload and releases it when the last reader closes', async () => {
  const given = host({file: {text: 'materialized file'}});
  const Reader = () => {
    const {api, sessionId} = modules.parts.useCodeHost();
    const result = modules.data.useCode<{text: string}>(api, sessionId, 'file', {path: 'src/app.tsx'}, {staleTime: Infinity});
    return react.createElement('output', null, result.data?.text);
  };
  await render(react.createElement(react.Fragment, null, react.createElement(Reader), react.createElement(Reader)), given);
  assert.deepEqual([all('output').map(each => each.textContent), given.asked.filter(([name]) => name === 'file').length], [['materialized file', 'materialized file'], 1]);
  await render(react.createElement('div'), given);
  await render(react.createElement(Reader), given);
  assert.equal(given.asked.filter(([name]) => name === 'file').length, 2);
});

test('a folder that is gone offers your checkout and another folder; a plain folder shows no card', async () => {
  const given = host({status: {repo: false, missing: {cwd: '/gone', checkout: '/r'}}});
  await render(react.createElement(modules.card.CodeCard, {isAgentBusy: false}), given);
  assert.deepEqual([browser.document.querySelector('.code-card__missing')?.textContent, !!button('Use your checkout'), !!button('Choose folder')], ['/gone', true, true]);
  await act(async () => button('Use your checkout')!.click());
  await act(async () => void (await new Promise(resolve => setTimeout(resolve, 5))));
  assert.deepEqual((given.asked.find(([procedure]) => procedure === 'relocate')![1] as {cwd: string}).cwd, '/r');
  modules.data.forgetCode();
  await render(react.createElement(modules.card.CodeCard, {isAgentBusy: false}), host({status: {repo: false}}));
  assert.equal(browser.document.querySelector('.code-card'), null);
  await act(async () => void (await new Promise(resolve => setTimeout(resolve, 20))));
});

test('quick open lists the matches, moves with the arrows, and Return opens the chosen file', async () => {
  const opened: string[] = [];
  await act(async () => modules.code.dispatchCodeCard('s1', {type: 'finder', open: true}));
  await render(react.createElement(modules.quick.QuickOpenDialog, {onOpenFile: (file: string) => void opened.push(file)}), host({files: {files: ['src/app.tsx', 'src/chat/code/code.ts', 'README.md']}}));
  const field = all('input[aria-label="File name"]')[0] as HTMLInputElement;
  await act(async () => {
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), 'value')!.set!.call(field, 'code');
    field.dispatchEvent(new browser.Event('input', {bubbles: true}) as never);
  });
  assert.deepEqual(all('[role="option"]').map(option => option.textContent), ['code.tssrc/chat/code']);
  await act(async () => void field.dispatchEvent(new browser.KeyboardEvent('keydown', {key: 'Enter', bubbles: true, cancelable: true}) as never));
  assert.deepEqual([opened, modules.code.codeCardOf('s1').finder], [['src/chat/code/code.ts'], false]);
});

test('shell mode: a ! message opens the terminal, runs there, and its output joins the draft as a text file once it ends', async () => {
  const given = host({terminalRun: {id: 'run1'}, terminalRunResult: {done: true, output: 'a.txt\n', exitCode: 0}});
  const attached: {name?: string}[] = [];
  let terminalOpens = 0;
  let shell: ((command: string) => Promise<string>) | undefined;
  const chat = {offerShell: (runner: typeof shell) => void (shell = runner), whileReading: async (work: Promise<{attached: {name?: string}[]}>) => { const read = await work; attached.push(...read.attached); return read; }};
  (given.value as {chat: unknown}).chat = chat;
  await render(react.createElement(modules.tools.CodeChatTools, {onOpenFile() {}, onOpenTerminal: () => void terminalOpens++}), given);
  assert.equal(await shell!('ls'), 'run');
  await act(async () => new Promise(resolve => setTimeout(resolve, 20)));
  assert.deepEqual([given.asked.find(([procedure]) => procedure === 'terminalRun')?.[1], terminalOpens, attached.map(each => each.name)], [{command: 'ls', cols: 100, rows: 30}, 1, ['$ ls.txt']]);
  const refused = host({terminalRun: new Error('A command is running in the terminal. Wait for it to finish, or stop it there.')});
  (refused.value as {chat: unknown}).chat = chat;
  await render(react.createElement(modules.tools.CodeChatTools, {onOpenFile() {}, onOpenTerminal: () => void terminalOpens++}), refused);
  assert.equal(await shell!('ls'), 'kept');
});

test('an answer with no freshness of its own (the Worktrees dialog’s) is asked for once while it is shown, and again only when marked stale', async () => {
  const given = host({worktrees: {worktrees: []}});
  const asks = () => given.asked.filter(([procedure]) => procedure === 'worktrees').length;
  const Reader = () => (modules.data.useCode((given.value as unknown as {api: Parameters<typeof modules.data.useCode>[0]}).api, 's1', 'worktrees', {}), null);
  await render(react.createElement(Reader), given);
  await act(async () => new Promise(resolve => setTimeout(resolve, 30)));
  assert.equal(asks(), 1, 'each answer used to ask for the next');
  await act(async () => modules.data.invalidateCode('s1', ['worktrees']));
  await act(async () => new Promise(resolve => setTimeout(resolve, 30)));
  assert.equal(asks(), 2);
});

test('SimulatorPanel Tools drawer manages appearance, Dynamic Type, GPS, push, logs, recording, and Android devices cleanly', async () => {
  Object.defineProperty(browser.document, 'visibilityState', {value: 'visible', configurable: true});
  const ios = {id: '68247836-1DE4-4695-BC5B-125C00CE148B', name: 'iPhone 17', runtime: 'iOS 27.0', build: '', model: 'iPhone-17', booted: true};
  const android = {id: 'android:emulator-5554', name: 'Pixel 9', runtime: 'Android 15', build: 'Emulator', model: 'Pixel 9', platform: 'android' as const, booted: true};
  const attached: {name?: string; mimeType?: string}[] = [];
  const acts: {action: string; [k: string]: unknown}[] = [];
  const given = host({
    simulatorDevices: {available: true, devices: [ios, android], inputAvailable: true, rotationAvailable: true, androidAvailable: true},
    simulatorCapture: () => ({device: ios, width: 1206, height: 2622, orientation: 'portrait', appearance: 'light', image: Buffer.from('png').toString('base64'), capturedAt: '2026-12-08T00:00:00Z'}),
    simulatorStream: () => new Promise(() => {}),
    simulatorAct: (input: {action: string; [k: string]: unknown}) => {
      acts.push(input);
      if (input.action === 'getState') {
        return {platform: input.deviceId === android.id ? 'android' : 'ios', appearance: 'light', textSize: 'large', voiceOver: false, apps: [{bundleId: 'com.acme.App', name: 'Acme'}], recording: null};
      }
      if (input.action === 'logs') return {lines: ['2026-12-08 Acme[1:1] ready'], capturedAt: '2026-12-08T00:00:01Z'};
      if (input.action === 'recordStart') return {recording: true, startedAt: Date.now() - 2000};
      if (input.action === 'recordStop') return {video: Buffer.from('mp4bytes').toString('base64'), mimeType: 'video/mp4', filename: 'sim.mp4', durationMs: 2500, bytes: 8};
      return {applied: true};
    },
  }, {
    whileReading: async (work: Promise<{attached: {name?: string; mimeType?: string}[]}>) => {
      const read = await work;
      attached.push(...read.attached);
      return read;
    },
  });

  try {
    await render(react.createElement(modules.simulator.SimulatorPanel), given);
    // Zero permanent drawer clutter until Tools is opened.
    assert.equal(all('.sim-tools__tabs').length, 0);
    // Both iOS & Android optgroups render cleanly when both platforms exist.
    assert.deepEqual(all('optgroup').map(el => el.getAttribute('label')), ['iOS Simulators', 'Android Devices']);

    // Open Tools popover
    await act(async () => {
      const dialog = all('.sim-tools')[0]!;
      dialog.dispatchEvent(Object.assign(new browser.Event('beforetoggle'), {newState: 'open'}) as unknown as Event);
    });
    assert.deepEqual(all('.sim-tools__tab').map(el => el.textContent?.trim()), ['Device', 'Location', 'Push', 'Logs']);

    // Switch to Dark appearance
    await act(async () => button('Dark')!.click());
    assert.ok(acts.some(a => a.action === 'setAppearance' && a.appearance === 'dark'));

    // Toggle Shake
    await act(async () => button('Shake')!.click());
    assert.ok(acts.some(a => a.action === 'shake'));

    // Switch to Location tab and choose Tokyo preset
    await act(async () => all('.sim-tools__tab').find(el => el.textContent?.includes('Location'))!.click());
    await act(async () => button('Tokyo')!.click());
    assert.ok(acts.some(a => a.action === 'setLocation' && a.latitude === 35.6762));

    // Switch to Push tab and send preset push
    await act(async () => all('.sim-tools__tab').find(el => el.textContent?.includes('Push'))!.click());
    await act(async () => button('Send push')!.click());
    assert.ok(acts.some(a => a.action === 'push' && a.bundleId === 'com.acme.App'));

    // Switch to Logs tab and attach logs to chat
    await act(async () => all('.sim-tools__tab').find(el => el.textContent?.includes('Logs'))!.click());
    await act(async () => new Promise(resolve => setTimeout(resolve, 20)));
    assert.match(all('.sim-tools__logs-well')[0]?.textContent ?? '', /Acme\[1:1\] ready/);
    await act(async () => all('[aria-label="Attach logs to message"]')[0]!.click());
    assert.ok(attached.some(item => item.name?.endsWith('-logs.txt')));

    // Start & stop video recording from toolbar -> attaches .mp4 to chat
    await act(async () => all('[aria-label="Record video"]')[0]!.click());
    assert.equal(all('[aria-label="Stop recording"]').length, 1);
    await act(async () => all('[aria-label="Stop recording"]')[0]!.click());
    assert.ok(attached.some(item => item.name === 'sim.mp4' && item.mimeType === 'video/mp4'));

    // Switch to Android device: hides Push tab, shows Back button
    await act(async () => {
      const select = all('.code-simulator__bar select')[0] as HTMLSelectElement;
      select.value = android.id;
      select.dispatchEvent(new browser.Event('change', {bubbles: true}) as never);
    });
    assert.equal(all('[aria-label="Back"]').length, 1);
    assert.deepEqual(all('.sim-tools__tab').map(el => el.textContent?.trim()), ['Device', 'Location', 'Logs']);
  } finally {
    await render(null);
  }
});

const conflictDetail = {path: 'src/math.ts', status: 'UU', conflictMarkers: 2, preview: '<<<<<<< HEAD\nfirst\n=======\nsecond\n>>>>>>> feature'};
const conflictReply = {hasConflicts: true, operation: 'rebase', branch: 'feature', base: 'main', files: [conflictDetail], prompt: 'Resolve both versions of src/math.ts on feature.'};
const conflictAction = () => button('Ask agent to resolve conflicts');

function addTestComposer() {
  const page = browser.document.createElement('section');
  page.className = 'app-chat-page';
  page.innerHTML = '<aside class="app-panel"><div class="chat-frame"><textarea class="composer-field"></textarea></div></aside>'
    + '<div class="chat-frame"><textarea class="composer-field"></textarea></div>';
  browser.document.body.append(page);
  return page.querySelector(':scope > .chat-frame .composer-field');
}

test('Changes lists active conflict paths, marker counts and the daemon resolution prompt', async () => {
  const opened: string[] = [], drafts: string[] = [];
  const given = host({conflicts: conflictReply}, {addDraft: (text: string) => drafts.push(text)});
  await render(react.createElement(modules.card.CodeCard, {isAgentBusy: false, onOpenFile: path => opened.push(path)}), given);
  const composer = addTestComposer();
  const [banner] = all('.code-conflict-banner');
  assert.match(banner!.textContent!, /Rebase conflicts.*1 file/);
  assert.match(banner!.textContent!, /2 conflicts/);
  assert.equal(banner!.querySelector('details pre')?.textContent, conflictDetail.preview);
  await act(async () => button('src/math.ts')!.click());
  assert.deepEqual(opened, ['src/math.ts']);
  await act(async () => conflictAction()!.click());
  await new Promise(requestAnimationFrame);
  assert.deepEqual(drafts, [conflictReply.prompt]);
  assert.equal(browser.document.activeElement, composer);
  assert.deepEqual(given.asked.find(([name]) => name === 'conflicts'), ['conflicts', {}]);
});

for (const [scenario, conflicts] of [
  ['with the daemon preview', conflictReply],
  ['on an older daemon', new Error('No such procedure')],
  ['after Git has aborted the merge', {...conflictReply, hasConflicts: false, files: [], prompt: 'No active conflict.'}],
] as const) {
  test(`a worktree merge conflict drafts a resolution ${scenario}`, async () => {
    const enriched = conflicts === conflictReply;
    const {MergeWorktree} = await vite.ssrLoadModule('/src/chat/code/MergeWorktree.tsx') as typeof import('./MergeWorktree.tsx');
    const drafts: string[] = [];
    const plan = {worktree: '/work/feature', branch: 'feature', base: 'main', own: false, ahead: 1, changes: 0, blocked: null, removeAfter: false};
    const given = host({mergeWorktreePlan: plan, mergeWorktree: {status: 'conflict', files: [conflictDetail.path]},
      conflicts}, {addDraft: (text: string) => drafts.push(text)});
    let closed = false;
    await render(react.createElement(MergeWorktree, {worktree: plan.worktree, onClose: () => { closed = true; }}), given);
    assert.equal(given.asked.some(([name]) => name === 'conflicts'), false);
    const composer = addTestComposer();
    await act(async () => button('Merge into main')!.click());
    assert.deepEqual(given.asked.find(([name]) => name === 'conflicts'), ['conflicts', {worktree: plan.worktree}]);
    assert.equal(all('.code-merge__path')[0]?.textContent, conflictDetail.path);
    assert.equal(all('.code-conflict-preview pre')[0]?.textContent, enriched ? conflictDetail.preview : undefined);
    await act(async () => conflictAction()!.click());
    await new Promise(requestAnimationFrame);
    assert.equal(closed, true);
    assert.equal(browser.document.activeElement, composer);
    assert.equal(drafts.length, 1);
    if (enriched) assert.equal(drafts[0], conflictReply.prompt);
    else for (const detail of [plan.worktree, plan.base, conflictDetail.path]) assert.ok(drafts[0]!.includes(detail));
  });
}

test('an aborted stack rebase offers its own resolution draft when conflicts RPC is unavailable', async () => {
  const drafts: string[] = [];
  const given = host({status: {...STATUS, stack: {stacked: true, rootBase: 'main', layers: []}},
    conflicts: new Error('No such procedure'), stackRebase: {ok: false, rebased: [], conflict: {branch: 'upper', onto: 'lower', files: ['notes.md'], message: 'aborted'}}},
  {addDraft: (text: string) => drafts.push(text)});
  await render(react.createElement(modules.card.CodeCard, {isAgentBusy: false}), given);
  assert.equal(all('.code-conflict-banner').length, 0);
  await openMenus();
  await act(async () => all('[role="menuitem"]').find(item => item.textContent?.startsWith('Stack rebase'))!.click());
  const composer = addTestComposer();
  await act(async () => conflictAction()!.click());
  await new Promise(requestAnimationFrame);
  assert.equal(conflictAction(), undefined);
  for (const detail of ['rebase', 'upper', 'lower', 'notes.md']) assert.ok(drafts[0]!.includes(detail));
  assert.equal(browser.document.activeElement, composer);
});

test('the preview’s live errors: a count opens them, Attach to chat drafts them, Clear clears, and Auto-attach sends each new batch once', async () => {
  browser.localStorage.clear();
  const drafts: string[] = [];
  const console = (id: string, text: string) => ({id, type: 'error', source: 'console', text, time: 1, url: 'http://localhost:5173/src/app.tsx', line: 12, column: 3, stack: '    at load (app.tsx:12:3)'});
  let reply = {available: true, url: 'http://localhost:5173', consoleErrors: [console('1', 'Cannot read properties of undefined')],
    failedRequests: [{requestId: 'r1', method: 'GET', url: 'http://localhost:5173/api/user', status: 500}], totalCount: 2, latestSeq: 2};
  const given = host({previewErrors: () => reply, clearPreviewErrors: {cleared: true}}, {addDraft: (text: string) => void drafts.push(text), whileReading: async <T,>(work: Promise<T>) => work});
  const servers = [{url: 'http://localhost:5173', port: 5173}];
  await render(react.createElement(modules.preview.PreviewServers, {servers}), given);
  const pill = all('.code-preview-errors__count')[0]!;
  assert.deepEqual([pill.textContent, pill.getAttribute('aria-expanded'), all('.code-preview-errors__item').length], ['2 preview errors', 'false', 0]);
  await act(async () => pill.click());
  assert.deepEqual(all('.code-preview-errors__item').map(item => item.textContent), [
    'errorCannot read properties of undefinedhttp://localhost:5173/src/app.tsx:12:3Stack    at load (app.tsx:12:3)', 'GET500http://localhost:5173/api/user']);
  await act(async () => button('Attach to chat')!.click());
  assert.deepEqual(drafts, ['Errors in the preview at http://localhost:5173 (2):\n- error: Cannot read properties of undefined (http://localhost:5173/src/app.tsx:12:3)\n\n  ```text\n      at load (app.tsx:12:3)\n  ```\n- GET 500 http://localhost:5173/api/user']);
  await act(async () => button('Clear')!.click());
  assert.ok(given.asked.some(([name]) => name === 'clearPreviewErrors'));
  reply = {...reply, consoleErrors: [], failedRequests: [], totalCount: 0};
  await act(async () => modules.data.invalidateCode('s1', ['previewErrors']));
  assert.equal(all('.code-preview-errors').length, 0, 'nothing to show and Auto-attach off: no bar');

  reply = {...reply, consoleErrors: [console('1', 'Cannot read properties of undefined')], totalCount: 1, latestSeq: 3};
  await act(async () => modules.data.invalidateCode('s1', ['previewErrors']));
  assert.equal(all('.code-preview-errors__count')[0]?.textContent, '1 preview error');
  const auto = () => all('.code-preview-errors__auto input[role="switch"]')[0] as HTMLInputElement;
  await act(async () => auto().click());
  assert.deepEqual([auto().checked, browser.localStorage.getItem('aux.code.preview-errors.auto.s1'), drafts.length], [true, '1', 1], 'errors already there stay where they are');
  reply = {...reply, consoleErrors: [...reply.consoleErrors, console('4', 'Hydration failed')], totalCount: 2, latestSeq: 4};
  await act(async () => modules.data.invalidateCode('s1', ['previewErrors']));
  await act(async () => modules.data.invalidateCode('s1', ['previewErrors']));
  assert.equal(drafts.length, 2, 'each batch goes once');
  assert.match(drafts[1]!, /^Errors in the preview at http:\/\/localhost:5173 \(1\):\n- error: Hydration failed/);
  await render(react.createElement(modules.preview.PreviewServers, {servers}), given);
  assert.deepEqual([auto().checked, drafts.length], [true, 2], 'reopened with Auto-attach on, what is there is not sent again');
  await render(null);
  browser.localStorage.clear();
});

test('a daemon without preview errors shows no error bar beside the servers', async () => {
  await render(react.createElement(modules.preview.PreviewServers, {servers: [{url: 'http://localhost:5173', port: 5173}]}), host({previewErrors: new Error('No such procedure')}));
  assert.deepEqual([all('.code-preview-errors').length, all('.code-server__port').length], [0, 1]);
  await render(null);
});
