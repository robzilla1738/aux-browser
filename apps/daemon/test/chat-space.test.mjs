// Two windows sharing one account and Chromium profile must still see disjoint conversations.
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {after, test} from 'node:test';
import WebSocket from 'ws';
import {startTestDaemon} from './helpers.mjs';

const server = await startTestDaemon();
after(() => server.close());
const personal = {spaceId: 'personal', profileId: 'shared', firstSpaceId: 'personal', homeSpaceId: 'personal'};
const work = {...personal, spaceId: 'work'};
const isolated = {...personal, profileId: 'other', spaceId: 'other-home', firstSpaceId: 'other-home'};
const parameters = (address, extra = {}) => new URLSearchParams({accountId: '0', ...address ? {chatSpace: JSON.stringify(address)} : {}, ...extra});
const rpc = (space, path, fields = {}, write = false) => {
  const body = {accountId: 0, ...fields};
  return server.authorized(write ? 'POST' : 'GET', '/trpc/' + path + '?' + parameters(space, write ? {} : {input: JSON.stringify(body)}), write ? {body} : {});
};
async function call(...args) {
  const reply = await rpc(...args);
  assert.equal(reply.status, 200, reply.text.slice(0, 280));
  return reply.body.result.data;
}
const native = async (space, path, extra = {}) => {
  const reply = await server.authorized('GET', '/session/for-chrome/' + path + '?' + parameters(space, extra));
  assert.equal(reply.status, 200, reply.text.slice(0, 280));
  return reply.body;
};
const make = (space, id, extra) => call(space, 'sessions.create', {id, title: id, ...extra}, true);
const ids = rows => rows.map(item => item.id).sort();

test('new chats, scoped history, by-id reads and direct writes share one Space boundary', async () => {
  const a = await make(personal, 'family', {browserBinding: {profileId: 'shared', windowId: 10}});
  assert.equal(a.browserBinding.spaceId, 'personal');
  assert.equal(a.toolState.memory.space, 'personal');
  await make(work, 'budget');
  await make(isolated, 'external');
  assert.deepEqual(ids(await call(personal, 'sessions.list')), ['family']);
  assert.deepEqual(ids(await call(work, 'sessions.listPreviewItems', {limit: 1})), ['budget']);
  assert.deepEqual(ids(await call(isolated, 'sessions.list', {projection: 'preview'})), ['external']);
  assert.deepEqual(ids(await call(work, 'sessions.references')), ['budget']);
  assert.deepEqual(await call(work, 'sessions.listPreviewItems', {sessionIds: ['family']}), []);
  for (const path of ['sessions.get', 'sessions.messages', 'sessions.transcriptPage', 'chats.export']) {
    assert.equal((await rpc(work, path, {sessionId: 'family', format: 'markdown'})).status, 404, path);
  }
  assert.equal((await rpc(work, 'sessions.update', {sessionId: 'family', title: 'changed'}, true)).status, 404);
  const moved = await call(personal, 'sessions.update', {sessionId: 'family', browserBinding: {profileId: 'shared', windowId: 12}}, true);
  assert.equal(moved.browserBinding.spaceId, 'personal');
  assert.equal(moved.title, 'family');
  assert.equal((await rpc({...work, spaceId: ''}, 'sessions.list')).status, 400);
  assert.deepEqual(ids(await call(undefined, 'sessions.list')), ['budget', 'external', 'family']);
});

test('native feeds and the Library activity index alternate between windows without reusing the other feed', async () => {
  for (const [space, expected] of [[work, 'budget'], [personal, 'family'], [isolated, 'external'], [work, 'budget']]) {
    const feed = await native(space, 'chats');
    assert.deepEqual(ids(feed.recents), [expected]);
    const library = await native(space, 'library', {activity: '1'});
    assert.deepEqual(ids(library.loose.chats), [expected]);
    assert.ok(library.activityChats.every(entry => entry.id === expected));
    assert.deepEqual(ids(await native(space, 'recents')), [expected]);
  }
  assert.equal((await native(work, 'family/state')).state, 'deleted');
  assert.deepEqual(await native(work, 'search', {q: 'family'}), []);
});

test('legacy chats stay in their first matching Space even after a reorder', async () => {
  await make(undefined, 'legacy');
  await make(undefined, 'legacy-other', {browserBinding: {profileId: 'other'}});
  assert.deepEqual(ids(await call({...work, firstSpaceId: 'work', homeSpaceId: 'work'}, 'sessions.list')), ['budget']);
  assert.deepEqual(ids(await call(personal, 'sessions.list')), ['family', 'legacy']);
  assert.deepEqual(ids(await call(isolated, 'sessions.list')), ['external', 'legacy-other']);
});

test('direct sockets refuse a foreign session, the event bus only emits the window’s chat updates', async () => {
  const token = await server.token();
  const open = (path, extra) => new WebSocket(`ws://127.0.0.1:${server.port}/${path}?${parameters(work, extra)}`, 'aux.daemon.auth.' + token);
  for (const path of ['ws/sessions/family', 'agents/chat/family', 'code/terminal/family']) {
    const socket = open(path);
    const [error] = await once(socket, 'error');
    assert.match(error.message, /404/);
  }
  const bus = open('ws/event-bus', {pattern: 'session:updated', ready: '1'});
  const messages = [];
  bus.on('message', data => messages.push(JSON.parse(data)));
  try {
    await once(bus, 'message');
    const update = id => server.running.daemon.bus.emit('session:updated', {accountId: 0, sessionId: id, session: {id, title: id}});
    const sent = once(bus, 'message');
    await update('family');
    await update('budget');
    await sent;
    assert.deepEqual(messages.filter(msg => msg.op === 'event').map(msg => msg.data.sessionId), ['budget']);
  } finally { bus.close(); }
});

test('recordings are listed, searched, selected and changed only inside their source Space', async () => {
  const create = async (space, title, tabId) => (await call(space, 'audioBrain.startSession', {
    title, tabId, url: 'https://example.org/call', ...space ? {spaceId: personal.spaceId} : {},
  }, true)).session;
  const home = await create(undefined, 'Legacy call', 1);
  const mine = await create(personal, 'Family call', 2);
  const office = await create(work, 'Staff call', 3);
  assert.equal(office.spaceId, work.spaceId);
  await call(personal, 'audioBrain.updateSession', {sessionId: mine.id, tags: ['family'], spaceId: work.spaceId}, true);
  assert.deepEqual(ids((await call(work, 'audioBrain.list', {spaceId: personal.spaceId})).sessions), [office.id]);
  assert.deepEqual(ids((await call(personal, 'audioBrain.active')).sessions), [home.id, mine.id].sort());
  assert.equal((await call(work, 'audioBrain.tags')).tags.length, 0);
  assert.equal((await call(personal, 'audioBrain.tags')).tags[0].name, 'family');
  assert.equal((await call(work, 'audioBrain.search', {query: 'family'})).hits.length, 0);
  assert.equal((await rpc(work, 'audioBrain.get', {sessionId: home.id})).status, 404);
  assert.equal((await rpc(work, 'audioBrain.delete', {sessionId: mine.id}, true)).status, 404);
  assert.equal((await call(personal, 'audioBrain.get', {sessionId: mine.id})).spaceId, personal.spaceId);
  // A meeting can finish before the user has ever opened Memory Settings.
  await call(work, 'audioBrain.updateSession', {sessionId: office.id, notesMarkdown: 'Review the quarterly budget.'}, true);
  await call(work, 'audioBrain.stopSession', {sessionId: office.id, durationMs: 12_000, distill: false}, true);
  const saved = await call(work, 'audioBrain.distill', {sessionId: office.id, saveToMemory: true}, true);
  assert.ok(saved.memorySavedPath.startsWith('spaces/space-work/meetings/'));
  assert.equal((await call(personal, 'memory.listHistory')).entries.length, 0);
});

test('archive, search and filtered pagination never admit a foreign first row', async () => {
  await make(personal, 'newfamily');
  assert.deepEqual(ids(await call(work, 'sessions.list', {limit: 1, cursor: 0})), ['budget']);
  assert.deepEqual(ids(await call(work, 'sessions.listPreviewItems', {limit: 1, compact: true})), ['budget']);
  assert.deepEqual((await call(work, 'chats.search', {q: 'newfamily'})).chats, []);
  assert.equal((await server.authorized('POST', '/session/for-chrome/newfamily/archive?' + parameters(work), {body: {}})).status, 404);
  assert.equal((await call(personal, 'sessions.get', {sessionId: 'newfamily'})).title, 'newfamily');
});

test('unscoped native readiness and CLI callers still work, missing browser and malformed scopes are refused', async () => {
  const ready = await server.authorized('GET', '/session/for-chrome/chats?accountId=0');
  assert.equal(ready.status, 200);
  assert.equal((await server.authorized('GET', '/session/for-chrome/chats?accountId=0&chatSpace=broken')).status, 400);
  const path = '/trpc/sessions.list?input=' + encodeURIComponent(JSON.stringify({accountId: 0}));
  const {EXTENSION_ORIGIN} = await import('../src/config.ts');
  const extension = await server.authorized('GET', path, {headers: {origin: EXTENSION_ORIGIN}});
  assert.equal(extension.status, 400);
  const cli = await server.ask('GET', path, {headers: {authorization: 'AuxDaemonSessionToken ' + await server.token('cli')}});
  assert.equal(cli.status, 200);
  assert.ok(ids(cli.body.result.data).includes('family'));
  assert.ok(ids(cli.body.result.data).includes('budget'));
});

test('chat search tools use the reader’s Space, including when explicitly given a foreign chat id', async () => {
  const {createSessionSearchTool} = await import('../src/tools/session-search.ts');
  const {sessionSpace} = await import('../src/chat-space.ts');
  const daemon = server.running.daemon;
  const reader = await call(work, 'sessions.get', {sessionId: 'budget'});
  for (const restored of [
    {toolState: {memory: {space: work.spaceId}}},
    {parentId: reader.id},
    {branchedFrom: reader.id},
  ]) {
    assert.deepEqual([...sessionSpace(daemon, 0, restored).ids()], ['budget']);
  }
  assert.deepEqual([...sessionSpace(daemon, 0, {toolState: {memory: {space: isolated.spaceId}}}).ids()].sort(), ['external', 'legacy-other']);
  assert.deepEqual([...sessionSpace(daemon, 0, {parentId: 'legacy-other'}).ids()].sort(), ['external', 'legacy-other']);
  assert.equal(sessionSpace(daemon, 0, {}), undefined);
  const tool = createSessionSearchTool({
    accountId: 0, currentSessionId: 'budget', database: () => daemon.data.stateSqlite(0),
    visibleSessionIds: () => sessionSpace(daemon, 0, reader).ids(),
  });
  const owned = await tool.execute('browse', {mode: 'browse', include_current: true});
  assert.deepEqual(owned.details.sessions.map(item => item.sessionId), ['budget']);
  const hidden = await tool.execute('read', {mode: 'read', session_id: 'family'});
  assert.equal(hidden.isError, true);
});

test('Project lists, links and moves follow the creating Space, even before the first chat', async () => {
  const create = (space, id) => call(space, 'projects.create', {id, name: id, workspacePath: server.home + '/' + id}, true);
  const mine = await create(personal, 'my-holiday');
  const office = await create(work, 'quarterly');
  for (const [space, own, foreign] of [[work, office, mine], [personal, mine, office]]) {
    assert.deepEqual(ids(await call(space, 'projects.list')), [own.id]);
    assert.deepEqual(ids(await native(space, 'projects')), [own.id]);
    assert.deepEqual(ids((await native(space, 'library', {activity: '1'})).projects), [own.id]);
    const projectId = foreign.id;
    assert.equal((await rpc(space, 'projects.get', {projectId})).status, 404);
    assert.equal((await rpc(space, 'projects.update', {projectId, name: 'hidden'}, true)).status, 404);
    assert.equal((await rpc(space, 'sessions.create', {projectId}, true)).status, 404);
    assert.equal((await rpc(space, 'sessions.list', {projectId})).status, 404);
  }
  assert.deepEqual(ids(await call(undefined, 'projects.list')), [mine.id, office.id].sort());
  assert.equal((await rpc(work, 'sessions.moveToProject', {sessionId: 'budget', projectId: mine.id}, true)).status, 404);
  await make(personal, 'passport', {projectId: mine.id});
  await make(work, 'invoices', {projectId: office.id});
  assert.deepEqual(ids((await native(work, 'library')).projects[0].chats), ['invoices']);
});

test('mixed legacy Projects leave the other Space’s chats loose, visible and intact on deletion', async t => {
  const projectId = 'my-holiday', sessionId = 'forecast';
  await make(work, sessionId);
  const engine = await (await server.bundle.loadSync()).settledAgentServer(server.running.daemon);
  let warm = Promise.withResolvers(), waited = Promise.withResolvers();
  let loading = true, running = false;
  t.mock.method(engine, 'isLoading', (_account, id) => id === sessionId && loading);
  t.mock.method(engine, 'getLoadedAgent', (_account, id) => {
    if (id !== sessionId || !loading) return;
    waited.resolve();
    return warm.promise;
  });
  t.mock.method(engine, 'isRunning', (_account, id) => id === sessionId && running);
  const move = rpc(undefined, 'sessions.moveToProject', {sessionId, projectId}, true);
  await Promise.race([waited.promise, move.then(() => assert.fail('move did not wait for loading'))]);
  running = true;
  loading = false;
  warm.resolve();
  const refused = await move;
  assert.equal(refused.status, 400);
  assert.match(refused.text, /running or paused/);
  running = false;
  loading = true;
  warm = Promise.withResolvers();
  waited = Promise.withResolvers();
  const retry = call(undefined, 'sessions.moveToProject', {sessionId, projectId}, true);
  await Promise.race([waited.promise, retry.then(() => assert.fail('move did not wait for loading'))]);
  loading = false;
  warm.reject(Error('No model available for warmup'));
  await retry;
  assert.equal((await call(work, 'sessions.get', {sessionId})).projectId, null);
  assert.equal((await call(work, 'sessions.listPreviewItems', {sessionIds: [sessionId]}))[0].projectId, null);
  const library = await native(work, 'library', {activity: '1'});
  assert.ok(ids(library.loose.chats).includes(sessionId));
  assert.ok(!JSON.stringify(library).includes(projectId));
  assert.ok(!JSON.stringify(await native(personal, 'library')).includes(sessionId));
  await call(personal, 'projects.delete', {projectId}, true);
  assert.ok(ids(await call(work, 'sessions.list')).includes(sessionId));
  assert.equal((await call(work, 'sessions.get', {sessionId})).projectId, null);
});

test('chat operations from other tools respect the same Space as direct reads', async () => {
  for (const [name, fields, write] of [
    ['swarm.forSession', {sessionId: 'family'}],
    ['nativeSessions.resumeCommand', {chatId: 'family'}],
    ['nativeSessions.handBack', {chatId: 'family'}, true],
    ['memory.rerunExtraction', {sessionId: 'family'}, true],
    ['code.terminalSlots', {sessionId: 'family'}],
  ]) {
    const response = await rpc(work, name, fields, write);
    assert.equal(response.status, 404, name);
    assert.match(response.text, /Session not found/);
  }
});

test('Memory Settings lists, edits, reads history and reverts only the current Space’s pages', async () => {
  const {appendFileSync, readFileSync} = await import('node:fs');
  const ownRoot = await call(work, 'memory.getDirectory');
  const homeRoot = await call(personal, 'memory.getDirectory');
  assert.ok(ownRoot.startsWith(homeRoot + '/spaces/'));
  const filePath = 'USER.md';
  const write = (space, content) => call(space, 'memory.writeFile', {filePath, content}, true);
  await write(work, 'Quarterly accounts');
  await write(personal, 'Private plans');
  await write(work, 'Budget report');
  const foreignPage = ownRoot.slice(homeRoot.length + 1) + '/' + filePath;
  assert.equal((await rpc(personal, 'memory.readFile', {filePath: foreignPage})).status, 404);
  assert.equal((await rpc(personal, 'memory.writeFile', {filePath: foreignPage, content: 'blocked'}, true)).status, 404);
  assert.equal((await rpc(work, 'memory.readFile', {filePath: '../../USER.md'})).status, 400);
  assert.ok(!(await call(personal, 'memory.listFiles')).some(file => file.path.startsWith('spaces/')));
  assert.equal((await call(work, 'memory.readFile', {filePath})).content, 'Budget report');
  const history = await call(work, 'memory.listHistory', {limit: 1});
  assert.ok(history.nextCursor);
  const second = await call(work, 'memory.listHistory', {cursor: history.nextCursor});
  assert.deepEqual(second.entries.map(entry => entry.trigger), ['settings_ui', 'audio_brain']);
  const historyEntryId = history.entries[0].id;
  assert.equal((await rpc(personal, 'memory.getHistoryEntry', {historyEntryId})).status, 404);
  assert.equal((await rpc(personal, 'memory.revertHistoryEntry', {historyEntryId}, true)).status, 404);
  const ownEntry = await call(work, 'memory.getHistoryEntry', {historyEntryId});
  assert.equal(ownEntry.changes[0].path, filePath);
  assert.equal(ownEntry.changes[0].afterContent, 'Budget report');
  await call(work, 'memory.revertHistoryEntry', {historyEntryId}, true);
  assert.equal(readFileSync(ownRoot + '/' + filePath, 'utf8'), 'Quarterly accounts');
  assert.equal(readFileSync(homeRoot + '/' + filePath, 'utf8'), 'Private plans');

  const combined = {id: 'mixed-review', type: 'dreaming', status: 'success', result: {summary: 'Private plans and Budget report'},
    changes: [{path: filePath, afterContent: 'Private plans'}, {path: foreignPage, afterContent: 'Budget report'}], messages: ['Private plans']};
  appendFileSync(server.home + '/control/u/0/memory-private/.history.jsonl', JSON.stringify(combined) + '\n');
  const view = await call(work, 'memory.getHistoryEntry', {historyEntryId: combined.id});
  assert.equal(view.changes.length, 1);
  assert.equal(view.changes[0].afterContent, 'Budget report');
  assert.ok(!JSON.stringify(view).includes('Private plans'));
});

test('Mini, Settings and a chat’s Settings tool see only their own schedules, parents and events', async () => {
  const {sessionSpace} = await import('../src/chat-space.ts');
  const {settingsControl} = await import('../src/agent/settings-control.ts');
  const {EXTENSION_ORIGIN} = await import('../src/config.ts');
  const daemon = server.running.daemon;
  const list = '/trpc/routines.list?input=' + encodeURIComponent(JSON.stringify({accountId: 0}));
  assert.equal((await server.authorized('GET', list, {headers: {origin: EXTENSION_ORIGIN}})).status, 400);

  const create = (space, name, extra = {}) => rpc(space, 'routines.create', {
    name, environment: 'device', prompt: name + ' prompt', rrule: 'FREQ=DAILY', status: 'paused',
    browserBinding: {profileId: 'shared', browserMode: 'default'}, ...extra,
  }, true);
  const mine = (await create(undefined, 'Legacy')).body.result.data;
  const office = (await create(work, 'Office')).body.result.data;
  const parent = await call(work, 'sessions.get', {sessionId: office.parentSessionId});
  assert.equal(parent.browserBinding.spaceId, work.spaceId);
  assert.equal(office.metadata.spaceId, work.spaceId);
  assert.equal((await rpc(personal, 'sessions.get', {sessionId: parent.id})).status, 404);
  assert.equal((await create(personal, 'Wrong parent', {type: 'child', parentSessionId: parent.id})).status, 404);
  const followup = await make(work, 'Office-followup');
  const child = (await create(work, 'Follow up', {type: 'child', parentSessionId: followup.id})).body.result.data;
  assert.deepEqual(ids(await call(work, 'routines.list')), [office.id, child.id].sort());
  assert.deepEqual(ids(await call({...personal, firstSpaceId: 'work'}, 'routines.list')), [mine.id]);
  assert.deepEqual(await call(isolated, 'routines.list'), []);
  assert.deepEqual(ids(await call(undefined, 'routines.list')), [mine.id, office.id, child.id].sort());
  for (const path of ['routines.get', 'routines.summary', 'routines.getTriggers', 'routines.playbookLink', 'code.githubCheckTrigger']) {
    assert.equal((await rpc(personal, path, {routineId: office.id})).status, 404, path);
  }
  for (const path of ['routines.update', 'routines.delete', 'routines.runNow', 'routines.setTriggers']) {
    assert.equal((await rpc(personal, path, {routineId: office.id, name: 'Wrong'}, true)).status, 404, path);
  }
  for (const source of [parent, {toolState: {memory: {space: work.spaceId}}}]) {
    const agent = settingsControl(daemon, 0, () => 'shared', sessionSpace(daemon, 0, source));
    assert.deepEqual(ids(await agent.call('routines.list', {})), [office.id, child.id].sort());
    await assert.rejects(agent.call('routines.get', {routineId: mine.id}), /Routine not found/);
  }
  const unopened = sessionSpace(daemon, 0, {toolState: {memory: {space: 'not-opened-yet'}}});
  assert.deepEqual(await settingsControl(daemon, 0, () => 'shared', unopened).call('routines.list', {}), []);
  const bus = new WebSocket(`ws://127.0.0.1:${server.port}/ws/event-bus?${parameters(work, {pattern: 'routine:changed', ready: '1'})}`, 'aux.daemon.auth.' + await server.token());
  const messages = [];
  bus.on('message', data => messages.push(JSON.parse(data)));
  try {
    await once(bus, 'message');
    const sent = once(bus, 'message');
    for (const routineId of [mine.id, office.id]) await daemon.bus.emit('routine:changed', {accountId: 0, routineId});
    await sent;
    assert.deepEqual(messages.filter(msg => msg.op === 'event').map(msg => msg.data.routineId), [office.id]);
  } finally { bus.close(); }
});
