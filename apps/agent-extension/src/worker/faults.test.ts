import assert from 'node:assert/strict';
import {test} from 'node:test';
import {ALARMS} from './housekeeping.ts';
import {slotKey} from './state.ts';
import {TASK_TABS_KEY} from './tasks.ts';
import {EXTENSION_ID, fakePort, settle} from './testing/fakes.ts';
import {PAGE, ROUTE, world} from './testing/world.ts';

const TASK = '33333333-3333-4333-8333-333333333333';

/** Runs a bridge command on the current socket and waits for its reply; the reply's error is thrown. */
async function command(life: ReturnType<ReturnType<typeof world>['boot']>, id: number, method: string, params: object, windowId?: number) {
  const socket = life.socket();
  socket.receive({method: 'runCommand', id, route: windowId === undefined ? ROUTE : {...ROUTE, windowId}, command: {method, params}});
  let reply: {result?: unknown; error?: string} | undefined;
  for (let turn = 0; !reply && turn < 200; turn++) {
    // The clock moves while it waits, so a retrying read (12d.2) can finish.
    await life.clock.advance(5);
    reply = socket.sent.find(frame => frame.id === id && frame.method === undefined);
  }
  if (reply?.error) throw new Error(reply.error);
  return reply?.result as Record<string, unknown>;
}

// ---- The daemon down at start

test('daemon down at start: content scripts are told so; Lasso settings fail visibly with nothing cached; the keepalive brings the bridge up when it is back', async () => {
  const {server, boot, warnings} = world();
  server.state.isUp = false;
  const life = boot();
  await life.clock.advance(5_000);
  await life.worker.started;
  assert.match(warnings.join('\n'), /daemon disconnected/, 'logged, not swallowed');
  const ensure = (await life.send({type: 'extension-bridge:ensure'})) as {ok: boolean; error?: string};
  assert.deepEqual(ensure, {ok: false, error: 'daemon disconnected'});
  assert.deepEqual(await life.send({type: 'lasso:get-settings'}, PAGE(1)), {ok: false, error: 'fetch failed'});

  server.state.isUp = true;
  life.events.onAlarm.fire({name: ALARMS.keepalive.name});
  await life.clock.advance(100);
  assert.ok(server.connection(), 'connected without a reload');
  assert.deepEqual(await life.send({type: 'extension-bridge:ensure'}), {ok: true});
});

// ---- The daemon restarting mid-task

test('daemon restarting mid-task: the running command is aborted, its task and debugger closed, the worker reconnects, and the old task must start again', async () => {
  const {browser, boot} = world();
  const life = boot();
  await life.worker.started;
  const context = await command(life, 1, 'Aux.getBrowserActionContext', {}, 1);
  // The tab is one an earlier turn of the chat opened, so each task takes it back (12d.4).
  browser.session[TASK_TABS_KEY] = {'0:chat-1': {'target-2': 2}};
  const attached = await command(life, 2, 'Aux.runBoundBrowserAction', {taskId: TASK, context, persistent: true, owner: '0:chat-1', command: {method: 'Aux.debuggerAttach', params: {targetId: 'target-2'}}}, 1);
  assert.deepEqual([...browser.attached], [2]);
  // A command still waiting when the daemon goes: a download that never comes.
  const first = life.socket();
  first.receive({method: 'runCommand', id: 3, route: {...ROUTE, windowId: 1}, command: {method: 'Aux.waitForDownload', params: {startedAfterMs: 9e12, timeoutMs: 600_000}}});
  await settle();

  // The daemon restarts: its socket closes without a goodbye, and it is back a moment later.
  first.serverClose(1006, '');
  await life.clock.advance(5_000);
  await settle();
  assert.deepEqual([...browser.attached], [], "the dead connection's debugger is released");
  assert.deepEqual(browser.session[slotKey('tasks')], {}, 'and its task is over');
  assert.notEqual(life.socket(), first, 'a new socket');
  assert.ok(life.socket().sent.some(frame => frame.method === 'register'));
  assert.equal(first.sent.some(frame => frame.id === 3), false, 'nothing is sent to a closed socket');

  // The new daemon may start the task again, from the beginning.
  await assert.rejects(command(life, 4, 'Aux.runBoundBrowserAction', {taskId: TASK, context, persistent: true, owner: '0:chat-1', command: {method: 'Aux.debuggerDispatch', params: {sessionId: (attached as {sessionId: string}).sessionId, method: 'Page.enable'}}}, 1), /The original task debugger session is unavailable./);
  const again = await command(life, 5, 'Aux.runBoundBrowserAction', {taskId: TASK, context, persistent: true, owner: '0:chat-1', command: {method: 'Aux.debuggerAttach', params: {targetId: 'target-2'}}}, 1);
  assert.ok((again as {sessionId: string}).sessionId);
});

test('daemon restarting mid-transform: the Lasso popup is told, not left waiting', async () => {
  const {server, boot} = world();
  const life = boot();
  await life.worker.started;
  server.state.isUp = false;
  const port = fakePort('lasso:transform', {id: EXTENSION_ID, url: `chrome-extension://${EXTENSION_ID}/iframe.html`});
  life.events.onConnect.fire(port);
  port.receive({type: 'lasso:transform:start', request: {selection: {text: 'x'}, messages: []}});
  await settle();
  assert.deepEqual(port.posted, [{type: 'lasso:transform:error', error: 'fetch failed'}]);
});

// ---- A tab closing mid-flow

test('a tab closed mid-translation and mid-selection leaves nothing behind for it', async () => {
  const {browser, boot} = world();
  const life = boot();
  await life.worker.started;
  browser.answerTab = () => new Promise(() => {});
  life.events.onMenuClicked.fire({menuItemId: 'aux-translate-page'}, browser.tabs.get(1));
  await life.send({type: 'page-selection-context:update', selection: {text: 'words', requestKey: 'k'}}, PAGE(1));
  await settle();
  browser.tabs.delete(1);
  life.events.onRemoved.fire(1, {windowId: 1, isWindowClosing: false});
  await settle();
  assert.deepEqual([browser.session[slotKey('translations')], browser.session[slotKey('selections')]], [{}, {}]);
});

// ---- The trial's "no live profile" (dev-ui-37): the bridge must come up whatever else start-up does

test('start-up registers the bridge first, even when alarms and menus fail and the Remix setting never answers', async () => {
  const {browser, server, boot} = world();
  const life = boot();
  // Broken on purpose, before anything runs: each of these used to stand between start-up and the bridge.
  life.chrome.alarms.get = async () => Promise.reject(new Error('alarms unavailable'));
  life.chrome.contextMenus.update = async () => Promise.reject(new Error('menus unavailable'));
  life.chrome.contextMenus.create = () => {
    throw new Error('menus unavailable');
  };
  server.state.answerQuery = (path, input) => (path === 'settings.get' && (input as {key: string})?.key === 'remix' ? new Promise(() => {}) : undefined);
  void browser;
  await life.clock.advance(100);
  const socket = server.connection();
  assert.ok(socket, 'registered with the daemon');
  assert.deepEqual(socket.route, ROUTE, "as this profile, under its account: what the daemon's binding lookup counts as live");
});

test("an Aux page can ask the worker what its bridge is doing, with the route the daemon files it under", async () => {
  const {server, boot} = world();
  server.state.isUp = false;
  const life = boot();
  await life.clock.advance(5_000);
  const page = {id: 'abcdefghijklmnopabcdefghijklmnop', url: 'chrome-extension://abcdefghijklmnopabcdefghijklmnop/main.html'};
  const down = (await life.send({type: 'aux-worker:state'}, page)) as {bridge: {phase: string; error?: string}};
  assert.deepEqual([down.bridge.phase, down.bridge.error], ['failed', 'daemon disconnected']);
  server.state.isUp = true;
  life.events.onAlarm.fire({name: 'extension-bridge:keepalive'});
  await life.clock.advance(100);
  const up = (await life.send({type: 'aux-worker:state'}, page)) as {bridge: {phase: string; route: unknown}; lease: {retained: boolean}};
  assert.deepEqual([up.bridge.phase, up.bridge.route, up.lease.retained], ['connected', ROUTE, false]);
  assert.deepEqual(await life.send({type: 'aux-worker:state'}, {id: 'abcdefghijklmnopabcdefghijklmnop', url: 'https://example.com/'}), {ok: false, error: 'Only an Aux page may ask.'});
});
