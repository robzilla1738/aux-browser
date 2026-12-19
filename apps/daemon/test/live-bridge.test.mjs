import assert from 'node:assert/strict';
import {after, test} from 'node:test';
import {startTestDaemon} from './helpers.mjs';

const server = await startTestDaemon();
after(() => server.close());

const ROUTE = {accountId: 0, profileId: 'Default', browserMode: 'default'};
/** A profile's extension: a socket that keeps what it is sent, and waits for the next message that matches. */
async function extension(token) {
  const socket = new WebSocket(`ws://127.0.0.1:${server.port}/extension-bridge/extension`, `aux.daemon.auth.${token}`), got = [], waiting = new Set();
  socket.onmessage = event => {
    const message = JSON.parse(event.data);
    got.push(message);
    for (const wait of waiting) wait(message);
  };
  const closed = new Promise(resolve => socket.addEventListener('close', event => resolve(event.code)));
  await new Promise((resolve, reject) => { socket.onopen = resolve; socket.onerror = () => reject(Error('the bridge socket did not open')); });
  const next = match => {
    const seen = got.find(match);
    return seen ? Promise.resolve(seen) : new Promise(resolve => waiting.add(function wait(message) {
      if (!match(message)) return;
      waiting.delete(wait);
      resolve(message);
    }));
  };
  return {socket, got, closed, next, send: message => socket.send(JSON.stringify(message))};
}

test('a profile registers, is routed to, answers commands and the status check; its two events reach their listeners', async () => {
  const {bridge} = server.running.daemon, token = await server.token();
  assert.deepEqual(bridge.status(), {connected: false, connectionCount: 0});
  assert.deepEqual([...await server.running.builtRoutes()].filter(route => route.includes('extension-bridge')).sort(),
    ['GET /extension-bridge', 'GET /extension-bridge/extension', 'POST /extension-bridge/command']);

  const first = await extension(token);
  first.send({method: 'register', connectionId: 'c1', route: ROUTE});
  assert.deepEqual(await first.next(message => message.method === 'registered'), {method: 'registered', connectionId: 'c1'});
  assert.deepEqual(bridge.status({accountId: 0, profileId: 'Default'}), {connected: true, connectionCount: 1});
  assert.deepEqual((await server.authorized('GET', '/extension-bridge?accountId=0&profileId=Default')).body, {connected: true, connectionCount: 1});
  assert.deepEqual(bridge.listConnectedProfiles(0), [{accountId: 0, connectionId: 'c1', profileId: 'Default', browserMode: 'default'}]);

  first.send({method: 'aux.bridgeStatus', id: 5});
  assert.deepEqual(await first.next(message => message.method === 'aux.bridgeStatus'), {id: 5, method: 'aux.bridgeStatus', connected: true});

  // A command that is not a task's goes to the profile's socket as it is, and settles with its reply.
  const routed = bridge.runCommand({method: 'Aux.routeBrowserLink', params: {operation: 'list'}}, ROUTE);
  const sent = await first.next(message => message.method === 'runCommand');
  assert.deepEqual({...sent, id: typeof sent.id}, {id: 'number', method: 'runCommand', command: {method: 'Aux.routeBrowserLink', params: {operation: 'list'}}, route: ROUTE});
  first.send({id: sent.id, result: {ok: true}});
  assert.deepEqual(await routed, {ok: true});
  // A task command with no chat's task gets a one-shot task: the context is asked first, then the command goes wrapped
  // (answer to question 45). A reply with an error fails it with its text.
  const listed = bridge.runCommand({method: 'Aux.listTabs', params: {accountId: 0}}, ROUTE);
  const asked = await first.next(message => message.method === 'runCommand' && message.id !== sent.id);
  assert.deepEqual(asked.command, {method: 'Aux.getBrowserActionContext', params: {}});
  const context = {accountId: 0, profileId: 'Default', browserContextId: 'ctx', cookieBindingEpoch: 'b', cookieRestoreEpoch: 'r', hasAccountSession: false, windowId: null};
  first.send({id: asked.id, result: context});
  const wrapped = await first.next(message => message.method === 'runCommand' && message.id !== asked.id && message.id !== sent.id);
  assert.deepEqual([wrapped.command.method, wrapped.command.params.command, wrapped.command.params.context, 'owner' in wrapped.command.params],
    ['Aux.runBoundBrowserAction', {method: 'Aux.listTabs', params: {accountId: 0}}, context, false]);
  first.send({id: wrapped.id, result: null, error: 'no tabs here'});
  await assert.rejects(listed, /no tabs here/);
  await assert.rejects(bridge.runCommand({method: 'Aux.performPasswordManagerAutofill', params: {}}, ROUTE), {code: 'NOT_OFFERED'});
  assert.equal(first.got.filter(message => message.method === 'runCommand').length, 3);

  const actions = [], changes = [];
  const stopActions = bridge.onBrowserActionEvent(event => actions.push(event)), stopChanges = bridge.onOrganizationSyncChanged(event => changes.push(event));
  first.send({method: 'aux.browserActionEvent', taskId: 'task-1', context: {owner: 'chat-1'}, event: {method: 'Aux.stepStarted', step: 1}});
  first.send({method: 'aux.organizationSyncChanged', exportRevision: 3, spaceIds: ['space-1'], accountWide: false, origin: 'local'});
  first.send({method: 'aux.organizationSyncChanged', exportRevision: -1});
  first.send({method: 'aux.bridgeStatus', id: 6});
  await first.next(message => message.method === 'aux.bridgeStatus' && message.id === 6);
  assert.deepEqual(actions.map(({message, connection}) => [message.taskId, message.event.method, connection.connectionId]), [['task-1', 'Aux.stepStarted', 'c1']]);
  assert.deepEqual(changes.map(({event}) => event), [{method: 'aux.organizationSyncChanged', exportRevision: 3, spaceIds: ['space-1'], accountWide: false, origin: 'local'}]);
  stopActions();
  stopChanges();

  // A newer socket for the same profile replaces the older (1012); the older's status check then answers false.
  const second = await extension(token);
  second.send({method: 'register', connectionId: 'c2', route: ROUTE});
  await second.next(message => message.method === 'registered');
  assert.equal(await first.closed, 1012);
  assert.deepEqual(bridge.listConnectedProfiles(0).map(profile => profile.connectionId), ['c2']);
  second.socket.close();
  await second.closed;
  for (const deadline = Date.now() + 5000; bridge.status().connectionCount && Date.now() < deadline;) await new Promise(resolve => setTimeout(resolve, 5));
  assert.deepEqual(bridge.status(), {connected: false, connectionCount: 0});
});

test('POST /extension-bridge/command: a command with no profile connected waits 8 s for one, then says so in the bridge\'s own error shape', async t => {
  // The 8 s pass on a mocked clock, once the command is waiting for its profile's connection.
  const instance = await server.running.daemon.bridge.instance(), waiting = instance.connectHandlers.length;
  t.mock.timers.enable({apis: ['setTimeout', 'Date'], now: Date.now()});
  const started = Date.now();
  const reply = server.authorized('POST', '/extension-bridge/command', {body: {command: {method: 'Aux.routeBrowserLink', params: {operation: 'list'}}, route: ROUTE}});
  while (instance.connectHandlers.length === waiting) await new Promise(setImmediate);
  t.mock.timers.tick(8000);
  const {status, body} = await reply;
  assert.deepEqual([status, body], [500, {error: 'Chrome extension not connected to this browser profile'}]);
  assert.ok(Date.now() - started >= 7900);
  t.mock.timers.reset();
});

test('a chat\'s browser task: its CDP calls go as bound browser actions with its id, owner and context; only its own events come back', async () => {
  const {bridge} = server.running.daemon, browser = await server.bundle.loadBrowser(), token = await server.token();
  const profile = await extension(token);
  profile.send({method: 'register', connectionId: 'c3', route: ROUTE});
  await profile.next(message => message.method === 'registered');
  const context = {accountId: 0, profileId: 'Default', browserContextId: 'ctx-1', cookieBindingEpoch: 'b1', cookieRestoreEpoch: 'r1', hasAccountSession: false, windowId: 7, userAgent: 'Aux/1'};
  // The extension's side: the context, then each wrapped command answered by its inner method.
  const answers = {'Aux.listTabs': {items: [{targetId: 'T1', title: 'Seeds', url: 'https://seeds.example/'}]}, 'Aux.debuggerAttach': {sessionId: 'S1'}, 'Aux.debuggerDispatch': {result: {value: 2}},
    'Aux.ownsTarget': {owned: true}, 'Aux.createAgentTab': {tabId: 4, targetId: 'T2', windowId: 7}, 'Aux.debuggerCloseTask': {closed: true}};
  const seen = [];
  profile.socket.addEventListener('message', event => {
    const message = JSON.parse(event.data);
    if (message.method !== 'runCommand') return;
    seen.push(message);
    const {command} = message;
    const result = command.method === 'Aux.getBrowserActionContext' ? context : answers[command.params?.command?.method] ?? {};
    profile.send({id: message.id, result});
  });
  const cdp = await browser.createBoundCdp({bridge, accountId: 0, profileId: 'Default', chatId: 'chat-1', windowId: 7});
  assert.match(cdp.task.taskId, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.deepEqual(await cdp.send('Target.getTargets'), {targetInfos: [{id: 'T1', targetId: 'T1', type: 'page', title: 'Seeds', url: 'https://seeds.example/', browserContextId: 'ctx-1', active: false}]});
  assert.deepEqual(await cdp.send('Target.attachToTarget', {targetId: 'T1', flatten: true}), {sessionId: 'S1'});
  assert.deepEqual(await cdp.send('Runtime.evaluate', {expression: '1 + 1'}, 'S1'), {result: {value: 2}});
  await assert.rejects(cdp.send('Page.navigate', {url: 'https://x.example/'}), /A task-owned page session is required: Page.navigate/);
  assert.equal(await cdp.ownsTarget('T1'), true);
  assert.deepEqual(await cdp.createAgentTab('https://seeds.example/new'), {tabId: 4, targetId: 'T2', windowId: 7});
  assert.deepEqual(await cdp.send('Browser.getVersion'), {userAgent: 'Aux/1'});
  // What reached the extension: the context asked bare, then every command wrapped for the one task.
  assert.deepEqual(seen[0].command, {method: 'Aux.getBrowserActionContext', params: {}});
  const wrapped = seen.slice(1).map(message => message.command);
  assert.ok(wrapped.every(command => command.method === 'Aux.runBoundBrowserAction' && command.params.taskId === cdp.task.taskId && command.params.owner === '0:chat-1' && command.params.persistent === true
    && JSON.stringify(command.params.context) === JSON.stringify(context)));
  assert.deepEqual(wrapped.map(command => command.params.command.method), ['Aux.listTabs', 'Aux.debuggerAttach', 'Aux.debuggerDispatch', 'Aux.ownsTarget', 'Aux.createAgentTab', 'Aux.listTabs']);
  assert.deepEqual(wrapped[2].params.command.params, {method: 'Runtime.evaluate', params: {expression: '1 + 1'}, sessionId: 'S1'});
  assert.deepEqual(seen.slice(1).map(message => message.route.windowId), [7, 7, 7, 7, 7, 7]);
  // A command that is not a task's goes bare, even on a task's route (answer to question 45); a task command with no
  // window is refused with today's check.
  const bare = bridge.runCommand({method: 'Aux.routeBrowserLink', params: {operation: 'list'}}, {...ROUTE, auxTask: cdp.task});
  await bare;
  assert.deepEqual(seen.at(-1).command, {method: 'Aux.routeBrowserLink', params: {operation: 'list'}});
  await assert.rejects(bridge.runCommand({method: 'Aux.createAgentTab', params: {url: 'https://x.example/'}}, {...ROUTE, auxTask: {...cdp.task, context: {...context, windowId: null}}}),
    {message: 'An explicit regular profile, account and task window are required.', code: 'AUX_BROWSER_ACTION_UNAVAILABLE'});

  // Events: this task's with its context are delivered; another task's, or a changed context, are not.
  const events = [];
  cdp.onEvent(event => events.push(event));
  const event = (taskId, ctx, method) => profile.send({method: 'aux.browserActionEvent', taskId, context: ctx, event: {method, params: {}, sessionId: 'S1'}});
  event(cdp.task.taskId, context, 'Page.loadEventFired');
  event('another-task', context, 'Page.frameNavigated');
  event(cdp.task.taskId, {...context, windowId: 8}, 'Page.domContentEventFired');
  profile.send({method: 'aux.bridgeStatus', id: 9});
  await profile.next(message => message.method === 'aux.bridgeStatus' && message.id === 9);
  assert.deepEqual(events, [{method: 'Page.loadEventFired', params: {}, sessionId: 'S1'}]);
  assert.deepEqual(await cdp.close(), {closed: true});
  assert.equal(seen.at(-1).command.params.command.method, 'Aux.debuggerCloseTask');
  await assert.rejects(cdp.send('Target.getTargets'), {message: 'The browser task is closed.', code: 'AUX_BROWSER_ACTION_UNAVAILABLE'});

  let account = {createdAt: 1, incarnationId: 'i1'}, chatRow = {createdAt: 5, browserBinding: {profileId: 'Default', browserMode: 'default', windowId: 7}};
  const registry = {getAccount: () => account, getAll: () => ({profileAccountBindings: {Default: {accountId: 0, profileId: 'Default'}}})};
  let untracked = 0;
  const held = await browser.createBoundCdp({bridge, registry, chat: () => chatRow, accountId: 0, profileId: 'Default', chatId: 'chat-2', windowId: 7, noteUntracked: () => untracked++});
  const changed = {message: "The browser task's account, chat or route changed.", code: 'AUX_BROWSER_ACTION_UNAVAILABLE'};
  assert.equal((await held.send('Target.getTargets')).targetInfos.length, 1);
  // A store refresh can reconstruct a binding in a different insertion order.
  chatRow = {createdAt: 5, browserBinding: {windowId: 7, browserMode: 'default', profileId: 'Default'}};
  assert.equal((await held.send('Target.getTargets')).targetInfos.length, 1);
  chatRow.browserBinding.anchorTargetId = 'other';
  await assert.rejects(held.send('Target.getTargets'), changed);
  delete chatRow.browserBinding.anchorTargetId;
  account = {createdAt: 2, incarnationId: 'i2'};
  await assert.rejects(held.send('Target.getTargets'), changed);
  account = {createdAt: 1, incarnationId: 'i1'};
  chatRow = {...chatRow, browserBinding: {...chatRow.browserBinding, windowId: 8}};
  await assert.rejects(held.send('Target.getTargets'), changed);
  chatRow = {...chatRow, browserBinding: {...chatRow.browserBinding, windowId: 7}};
  await assert.rejects(held.controlTab({action: 'close', targetId: 'T1', accountId: 3}), {message: 'A page command cannot change its task route.'});
  // With the chat's change events, the row and the registry are read again only after a change, or a second on.
  let reads = 0, clock = 0;
  const bumps = new Set(), registryBumps = new Set();
  const watchedRegistry = {...registry, getAll: () => (reads++, registry.getAll()), onChange: listener => (registryBumps.add(listener), () => registryBumps.delete(listener))};
  const watched = await browser.createBoundCdp({bridge, registry: watchedRegistry, chat: () => chatRow, accountId: 0, profileId: 'Default', chatId: 'chat-3', windowId: 7,
    chatChanges: bump => (bumps.add(bump), () => bumps.delete(bump)), now: () => clock});
  const start = reads;
  for (let call = 0; call < 5; call++) await watched.send('Target.getTargets');
  assert.equal(reads - start, 1, 'one read for five commands');
  chatRow = {...chatRow, browserBinding: {...chatRow.browserBinding, windowId: 8}};
  for (const bump of bumps) bump();
  await assert.rejects(watched.send('Target.getTargets'), changed);
  chatRow = {...chatRow, browserBinding: {...chatRow.browserBinding, windowId: 7}};
  const again = await browser.createBoundCdp({bridge, registry: watchedRegistry, chat: () => chatRow, accountId: 0, profileId: 'Default', chatId: 'chat-4', windowId: 7,
    chatChanges: bump => (bumps.add(bump), () => bumps.delete(bump)), now: () => clock});
  await again.send('Target.getTargets');
  account = {createdAt: 3, incarnationId: 'i3'};
  for (const bump of registryBumps) bump();
  await assert.rejects(again.send('Target.getTargets'), changed, 'a registry change is read at once');
  account = {createdAt: 1, incarnationId: 'i1'};
  const quiet = await browser.createBoundCdp({bridge, registry: watchedRegistry, chat: () => chatRow, accountId: 0, profileId: 'Default', chatId: 'chat-5', windowId: 7,
    chatChanges: () => () => {}, now: () => clock});
  await quiet.send('Target.getTargets');
  chatRow = {...chatRow, createdAt: 6};
  clock += 1000;
  await assert.rejects(quiet.send('Target.getTargets'), changed, 'a change no event told of is seen within a second');
  chatRow = {...chatRow, createdAt: 5};
  // Closing goes through the connection the task opened on. With it gone the worker has closed every task of it, pages
  // attached or not: the task is over and nothing is untracked (642's quit; quit-drain.test.mjs).
  assert.deepEqual(await held.send('Target.attachToTarget', {targetId: 'T1', flatten: true}), {sessionId: 'S1'});
  profile.socket.close();
  await profile.closed;
  for (const deadline = Date.now() + 5000; bridge.listConnectedProfiles(0).length && Date.now() < deadline;) await new Promise(resolve => setTimeout(resolve, 5));
  assert.deepEqual(await held.close(), {closed: true});
  assert.equal(untracked, 0);
  await assert.rejects(held.send('Target.getTargets'), {message: 'The browser task is closed.'});
});

test('a profile window is asked of the browser itself: ensureChromiumProfile, else ensureProfile by the binding\'s index', async () => {
  const {profileWindows, CdpError} = await server.bundle.loadBrowser(), sent = [];
  let older = false;
  const cdp = {async send(method, params) {
    sent.push([method, params]);
    if (older && method === 'Browser.ensureChromiumProfile') throw new CdpError(-32601, `'${method}' wasn't found`);
    return {};
  }};
  const registry = {getAccount: id => id === 0 ? {id: 0, userId: 'user-1'} : undefined, getAll: () => ({profileAccountBindings: {Default: {accountId: 0, profileId: 'Default', profileIndex: 0}, Other: {accountId: 3, profileId: 'Other', profileIndex: 1}}})};
  const ensure = profileWindows({cdp: () => cdp, registry});
  await ensure(0, 'Default', 'https://seeds.example/', true);
  assert.deepEqual(sent.pop(), ['Browser.ensureChromiumProfile', {chromiumProfileId: 'Default', auxUserId: 'user-1', url: 'https://seeds.example/', shouldFocus: true}]);
  older = true;
  await ensure(0, 'Default');
  assert.deepEqual(sent.slice(-2), [['Browser.ensureChromiumProfile', {chromiumProfileId: 'Default', auxUserId: 'user-1'}], ['Browser.ensureProfile', {profileIndex: 0}]]);
  await assert.rejects(ensure(0, 'Other'), /^Error: unavailable$/);
  await assert.rejects(ensure(9, 'Default'), /^Error: unavailable$/);
  // With no signer, the browser's connection cannot open, and says why.
  const unsigned = (await server.bundle.loadBrowser()).createBrowserCdp({});
  await assert.rejects(unsigned.send('Browser.getVersion'), {code: 'unavailable'});

  // close() during an in-flight handshake fetch rejects with CdpError('session-closed'), not AbortError.
  const {createBrowserCdp: openCdp, CdpError: BrowserCdpError} = await import('../src/browser/browser-cdp.ts');
  const realFetch = globalThis.fetch;
  globalThis.fetch = (_url, init) => new Promise((_resolve, reject) => {
    init?.signal?.addEventListener('abort', () => reject(new DOMException('The operation was aborted.', 'AbortError')), {once: true});
  });
  try {
    const cdp = openCdp({host: '127.0.0.1:45203', sign: async value => value, timeoutMs: 5_000});
    const pending = cdp.send('Browser.getVersion');
    await new Promise(resolve => setTimeout(resolve, 10));
    cdp.close();
    await assert.rejects(pending, error => error instanceof BrowserCdpError && error.code === 'session-closed');
  } finally {
    globalThis.fetch = realFetch;
  }
});
