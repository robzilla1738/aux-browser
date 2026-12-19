import assert from 'node:assert/strict';
import {test} from 'node:test';
import {MENU} from './menus.ts';
import {TIDY_PROMPT_KEY} from './main.ts';
import {fakeClock, settle} from './testing/fakes.ts';
import {world} from './testing/world.ts';
import {DaemonError} from '../platform/daemon.ts';
import {createTidy, eligibleTabs, NO_PROVIDER, planFolders, TidyFailure, type Plan, type Snapshot} from './tidy.ts';

const counter = () => {
  let next = 0;
  return () => `id-${++next}`;
};
const snapshot = (overrides: Partial<Snapshot> = {}): Snapshot => ({
  success: true,
  accountId: 7,
  ownerGeneration: 'gen-1',
  revision: '41',
  windowId: 3,
  spaceId: 'space-1',
  tabs: [
    {id: 't1', title: 'Flights to Lisbon', spaceId: 'space-1', url: 'https://air.example/lis'},
    {id: 't2', title: '', spaceId: 'space-1', url: 'https://hotel.example/'},
    {id: 't3', title: 'Docs', spaceId: 'space-1', url: 'https://docs.example/'},
    {id: 't4', title: 'Pinned mail', spaceId: '', url: 'https://mail.example/', pinned: true},
    {id: 't5', title: 'Settings', spaceId: 'space-1', url: 'chrome://settings'},
    {id: 't6', title: 'Locked', spaceId: 'space-1', url: 'https://bank.example/', protected: true},
    {id: 't1', title: 'Twice', spaceId: 'space-1', url: 'https://air.example/again'},
  ],
  folders: [],
  scopeToken: 'scope-1',
  scope: 'current-space',
  ...overrides,
});

test('eligible tabs: loose in the Space (not pinned, in no folder, not protected), at a web address, each once', () => {
  assert.deepEqual(eligibleTabs(snapshot()), [
    {id: 't1', title: 'Flights to Lisbon', origin: 'https://air.example'},
    {id: 't2', title: '', origin: 'https://hotel.example'},
    {id: 't3', title: 'Docs', origin: 'https://docs.example'},
  ]);
  const filed = snapshot({tabs: [...snapshot().tabs, {id: 't7', title: 'Filed', parentId: 'f1', spaceId: 'space-1', url: 'https://filed.example/'}]});
  assert.equal(eligibleTabs(filed).some(tab => tab.id === 't7'), false, 'a tab already in a folder stays there');
});

test('the folders: one per named group, the offered tabs it holds, each tab once, in order; nothing to move fails', () => {
  const plan: Plan = {groups: [{title: '  Trip  ', tabIds: ['t2', 't1', 't4']}, {title: '', tabIds: ['t3']}, {title: 'Reading', tabIds: ['t1', 't3']}]};
  assert.deepEqual(planFolders(snapshot(), plan), [
    {title: 'Trip', tabIds: ['t2', 't1']},
    {title: 'Reading', tabIds: ['t3']},
  ]);
  assert.deepEqual(planFolders(snapshot(), {groups: [{title: 'x'.repeat(80), tabIds: ['t1']}]}), [{title: 'x'.repeat(64), tabIds: ['t1']}]);
  assert.throws(() => planFolders(snapshot(), {groups: [{title: 'Pinned', tabIds: ['t4']}]}), (failure: unknown) => failure instanceof TidyFailure && failure.code === 'noChanges');
});

function tidying(plan: () => Promise<Plan>, scope: () => Snapshot | {success: false; error?: string} | Promise<Snapshot> = () => snapshot()) {
  const clock = fakeClock();
  const calls: {name: string; input: unknown}[] = [];
  const tidy = createTidy({
    snapshot: async () => scope(),
    plan: async input => (calls.push({name: 'plan', input}), plan()),
    cancel: async input => void calls.push({name: 'cancel', input}),
    profileId: async () => 'profile-1',
    customPrompt: async () => `  Group by trip${' '.repeat(400)}x`,
    uuid: counter(),
    timer: clock.timer,
    warn: (message, detail) => void calls.push({name: 'warn', input: {message, detail}}),
  });
  return {tidy, calls, clock};
}

test("a run: the scope's loose tabs to the daemon with the custom instruction; the reply carries the folders to make", async () => {
  const {tidy, calls} = tidying(async () => ({groups: [{title: 'Trip', tabIds: ['t1', 't2']}]}));
  assert.deepEqual(await tidy.request('scope-1'), {success: true, folders: [{title: 'Trip', tabIds: ['t1', 't2']}]});
  assert.deepEqual(calls[0], {name: 'plan', input: {accountId: 7, requestId: 'id-1', profileId: 'profile-1', tabs: eligibleTabs(snapshot()), customPrompt: 'Group by trip'}});
  assert.equal(calls.length, 1, 'nothing is shown: the browser files the tabs');
});

test('refusals, as codes the browser words: no token, a second run in flight, fewer than two loose tabs, a dead scope, no plan, and a scope that ends while the model thinks', async () => {
  assert.deepEqual(await tidying(async () => ({groups: []})).tidy.request(undefined), {success: false, code: 'unavailable'});
  const slow = tidying(() => new Promise(() => {}));
  void slow.tidy.request('scope-1');
  await settle();
  assert.deepEqual(await slow.tidy.request('scope-1'), {success: false, code: 'busy'});
  assert.deepEqual(await tidying(async () => ({groups: []}), () => snapshot({tabs: snapshot().tabs.slice(0, 1)})).tidy.request('s'), {success: false, code: 'tooFew'});
  assert.deepEqual(await tidying(async () => ({groups: []}), () => ({success: false, error: 'Tidy scope changed'})).tidy.request('s'), {success: false, code: 'changed'});
  assert.deepEqual(await tidying(async () => ({groups: []})).tidy.request('s'), {success: false, code: 'noChanges'});
  const failed = tidying(async () => Promise.reject(new DaemonError('The model stopped early.', 500, 'INTERNAL_SERVER_ERROR')));
  assert.deepEqual(await failed.tidy.request('s'), {success: false, code: 'unavailable'}, 'the daemon\'s own words never reach the toast');
  assert.deepEqual(failed.calls.at(-1), {name: 'warn', input: {message: 'Tidy had no plan', detail: 'The model stopped early.'}});
  const noProvider = new DaemonError('Choose your own provider.', 412, 'PRECONDITION_FAILED', NO_PROVIDER);
  assert.deepEqual(await tidying(async () => Promise.reject(noProvider)).tidy.request('s'), {success: false, code: 'noProvider'});

  // Titles and loads advance the revision while the model thinks; only a scope that ended cancels.
  let revision = '41';
  let spaceId = 'space-1';
  const plan = Promise.withResolvers<Plan>();
  const moving = tidying(() => plan.promise, () => snapshot({revision, spaceId}));
  const result = moving.tidy.request('scope-1');
  await moving.clock.advance(1_000);
  revision = '42';
  await moving.clock.advance(1_000);
  assert.equal(moving.calls.some(call => call.name === 'cancel'), false, 'a newer revision is not a changed scope');
  spaceId = 'space-2';
  await moving.clock.advance(1_000);
  assert.deepEqual(moving.calls.at(-1), {name: 'cancel', input: {accountId: 7, requestId: 'id-1', profileId: 'profile-1'}});
  plan.reject(new Error('The request was cancelled.'));
  assert.deepEqual(await result, {success: false, code: 'changed'});
});

test('a snapshot already in flight stops watching when the plan is ready', async () => {
  const plan = Promise.withResolvers<Plan>();
  const pending = Promise.withResolvers<Snapshot>();
  let snapshots = 0;
  const run = tidying(() => plan.promise, () => ++snapshots === 1 ? snapshot() : pending.promise);
  const result = run.tidy.request('scope-1');
  await run.clock.advance(1_000);
  assert.equal(snapshots, 2);
  plan.resolve({groups: [{title: 'Trip', tabIds: ['t1', 't2']}]});
  assert.equal((await result).success, true);
  pending.resolve(snapshot());
  await run.clock.advance(2_000);
  assert.equal(snapshots, 2);
});

test('through the worker: the external message runs tidy with the stored custom instruction', async () => {
  const {browser, server, boot} = world();
  const life = boot();
  await life.worker.started;
  browser.local[TIDY_PROMPT_KEY] = 'By topic';
  browser.snapshot = request => (request?.scopeToken === 'scope-9' ? snapshot({scopeToken: 'scope-9'}) : {success: false, error: 'Choose a native Tidy scope first'});
  server.state.answerMutation = path => (path === 'models.productivityPlan' ? {groups: [{title: 'Travel', tabIds: ['t1', 't2']}]} : {});
  const reply = await new Promise(resolve => life.events.onMessageExternal.fire({type: 'aux.verticalTabsTidy', scopeToken: 'scope-9'}, {}, resolve));
  assert.deepEqual(reply, {success: true, folders: [{title: 'Travel', tabIds: ['t1', 't2']}]});
  assert.equal((server.mutations.find(call => call.path === 'models.productivityPlan')!.input as {customPrompt: string}).customPrompt, 'By topic');
});

// ---- Aux.memorySpace (point 29)

async function memorySpace(setup: (browser: ReturnType<typeof world>['browser']) => void, route: object = {accountId: 7, profileId: 'profile-1', browserMode: 'default'}, params: object = {}) {
  const {browser, boot} = world();
  setup(browser);
  const life = boot();
  await life.worker.started;
  life.socket().receive({method: 'runCommand', id: 70, route, command: {method: 'Aux.memorySpace', params}});
  await settle(10);
  return life.socket().sent.find(frame => frame.id === 70 && frame.method === undefined) as {result?: unknown; error?: string};
}

test("memorySpace: the front window's Space, else the profile's only one, else none; the profile's Spaces with it", async () => {
  assert.deepEqual((await memorySpace(browser => (browser.snapshot = () => ({success: true, spaceId: 'space-1'})))).result, {spaceId: 'space-1', how: 'window', name: 'Work', spaces: [{id: 'space-1', name: 'Work'}], detail: ''});
  assert.deepEqual((await memorySpace(() => {})).result, {spaceId: 'space-1', how: 'only', name: 'Work', spaces: [{id: 'space-1', name: 'Work'}], detail: 'no window of this profile is in front'});
  const two = {ok: true, profile: {spaces: [{id: 'a', name: 'A'}, {id: 'b', name: 'B'}, {id: '', name: 'nameless'}]}};
  assert.deepEqual((await memorySpace(browser => (browser.spaceList = two))).result, {spaceId: null, how: 'none', spaces: [{id: 'a', name: 'A'}, {id: 'b', name: 'B'}], detail: 'no window of this profile is in front'});
  assert.deepEqual((await memorySpace(browser => (browser.spaceList = {ok: false}))).result, {spaceId: null, how: 'none', spaces: [], detail: 'no window of this profile is in front'}, 'a failed list is an empty answer');
  assert.equal((await memorySpace(() => {}, {browserMode: 'default'})).error, 'Regular profile binding required');
  assert.equal((await memorySpace(() => {}, undefined, {spaceId: 'x'})).error, 'Aux.memorySpace takes no parameters.');
});

// ---- The menus' strings (conformance worker 6)

test("the menus' titles come from the catalog, under the names _locales gives them", async () => {
  const {browser, boot} = world();
  browser.messages = {'contextmenu@capture': 'Capturer', 'own@a92549ccb8': 'Traduire en {1}', 'contextmenu@translate_page': 'Traduire cette page'};
  const life = boot();
  await life.worker.started;
  assert.deepEqual([browser.menus.get(MENU.capture)!.title, browser.menus.get(MENU.translateSelection)!.title, browser.menus.get(MENU.translatePage)!.title], ['Capturer', 'Traduire en français', 'Traduire cette page']);
});
