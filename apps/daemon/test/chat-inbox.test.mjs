import assert from 'node:assert/strict';
import {after, test} from 'node:test';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {byUrgency, inboxOf, shelvesOf, withInbox} from '../../../vendor/aux-daemon/stores/chatInbox.mjs';
import {FileJsonStoreBackend} from '../src/data/json-file.ts';
import {createThreadLifecycleService, SETTLE_UNDO_MS} from '../src/lifecycle/thread-lifecycle.ts';
import {startTestDaemon} from './helpers.mjs';

const at = seconds => new Date(seconds * 1000).toISOString();
const finished = (end, extra = {}) => ({startedAt: at(end - 30), finishedAt: at(end), finalAssistantMessage: [{stopReason: 'stop'}], ...extra});

test('inboxOf: the first status that applies, and since when', () => {
  const approval = {status: 'suspended', suspension: {kind: 'approval', createdAt: at(100)}, latestRun: {startedAt: at(90)}, updatedAt: at(100)};
  assert.deepEqual(inboxOf(approval), {status: 'approval', since: 100_000});
  assert.deepEqual(inboxOf({...approval, suspension: {kind: 'action-confirmation', createdAt: at(101)}}), {status: 'approval', since: 101_000});
  assert.deepEqual(inboxOf({...approval, suspension: {kind: 'ask-user-question', createdAt: at(102)}}), {status: 'question', since: 102_000});
  // An answered request is the run going on.
  assert.deepEqual(inboxOf({...approval, suspension: {kind: 'approval', createdAt: at(100), response: {}}}), {status: 'working', since: 90_000});
  assert.deepEqual(inboxOf({status: 'running', latestRun: {startedAt: at(50)}, updatedAt: at(60)}), {status: 'working', since: 50_000});

  const failed = {status: 'errored', latestRun: finished(200), updatedAt: at(200)};
  assert.deepEqual(inboxOf(failed), {status: 'failed', since: 200_000});
  assert.equal(inboxOf({...failed, readAt: at(201)}), undefined, 'a failure seen is no longer asked about');
  assert.deepEqual(inboxOf({status: 'idle', latestRun: finished(210, {finalAssistantMessage: [{failure: {class: 'usage_limit'}}]})}), {status: 'failed', since: 210_000});

  const done = {status: 'idle', latestRun: finished(300), updatedAt: at(300)};
  assert.deepEqual(inboxOf(done), {status: 'done', since: 300_000});
  assert.equal(inboxOf({...done, readAt: at(300)}), undefined, 'a completion seen is plain idle');
  assert.equal(inboxOf({...done, seenAt: at(301)}), undefined, 'a CLI chat seen in Aux too');
  // Plan mode with a finished plan outranks the unseen completion, and stays once seen (Build plan still waits).
  assert.deepEqual(inboxOf({...done, planning: true}), {status: 'plan', since: 300_000});
  assert.deepEqual(inboxOf({...done, planning: true, readAt: at(400)}), {status: 'plan', since: 300_000});
  assert.equal(inboxOf({...done, planning: true, latestRun: finished(300, {finalAssistantMessage: [{stopReason: 'length'}]}), readAt: at(400)}), undefined);
  // Sub-chats, queued messages, live work or an armed automation: waiting, which the Working shelf holds.
  assert.deepEqual(inboxOf({...done, background: true}), {status: 'working', since: 300_000, waiting: true});
  assert.deepEqual(inboxOf({...done, readAt: at(400), waitingForEvents: true}), {status: 'working', since: 300_000, waiting: true});
});

test('shelves: Working by newest start, Needs you by priority then newest; settled chats on neither', () => {
  const row = (id, status, since, extra = {}) => ({id, inbox: {status, since}, ...extra});
  const rows = [row('d', 'done', 9), row('p', 'plan', 8), row('f', 'failed', 7), row('q', 'question', 6), row('a1', 'approval', 5),
    row('a2', 'approval', 6), row('w1', 'working', 1), row('w2', 'working', 2), row('s', 'approval', 99, {settled: true}), {id: 'idle'}, row('d', 'done', 9)];
  assert.deepEqual(shelvesOf(rows), {working: ['w2', 'w1'], needsYou: ['a2', 'a1', 'q', 'f', 'p']});
  assert.equal(shelvesOf([{id: 'idle'}, row('s', 'done', 1, {settled: true})]), undefined);
  assert.ok(byUrgency({status: 'approval', since: 1}, {status: 'done', since: 9}) < 0);
  // Rows gain fields only when they apply, so a feed with nothing to say keeps its recorded shape.
  const plain = {id: 'x'};
  assert.equal(withInbox([plain], new Map(), () => false)[0], plain);
  assert.deepEqual(withInbox([plain], new Map([['x', {status: 'done', since: 1}]]), id => id === 'x'), [{id: 'x', inbox: {status: 'done', since: 1}, settled: true}]);
});

test('settling several: what settling cleans up waits out the undo, and an undone chat keeps its servers', async t => {
  t.mock.timers.enable({apis: ['setTimeout']});
  const dir = mkdtempSync(path.join(tmpdir(), 'aux-inbox-test-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const cleaned = [], chats = new Map(['a', 'b', 'c'].map(id => [id, {id, status: 'idle', updatedAt: new Date().toISOString()}]));
  const service = createThreadLifecycleService({
    store: new FileJsonStoreBackend(path.join(dir, 'thread-lifecycle.json'), {version: 1, accounts: {}}),
    listSessions: () => [...chats.values()], getSession: (_account, id) => chats.get(id), accountIds: () => [0], getSettings: () => ({}),
    onSettleCleanup: async (_account, id) => void cleaned.push(id), bus: {on() {}, emit() {}}, schedule: () => ({unref() {}}), cancel: () => {},
  });
  t.after(() => service.stop());
  assert.deepEqual(await service.settleMany(0, ['a', 'b', 'c', 'gone'], true), {settled: true, changed: ['a', 'b', 'c']});
  assert.deepEqual(cleaned, [], 'nothing cleaned while Undo is offered');
  assert.deepEqual(await service.settleMany(0, ['b'], false), {settled: false, changed: ['b']});
  t.mock.timers.tick(SETTLE_UNDO_MS);
  await Promise.resolve();
  assert.deepEqual(cleaned, ['a', 'c']);
});

const server = await startTestDaemon(), daemon = server.running.daemon;
after(() => server.close());

test('the feeds, settling a range with its undo, and the menu bar item', async () => {
  const store = daemon.lifecycle.sessions, db = daemon.data.stateDb(0).$client, now = Math.floor(Date.now() / 1000);
  const chat = title => store.insert(0, {title}).id;
  const ids = {approval: chat('Ship it'), question: chat('Which colour'), failed: chat('Broken build'), working: chat('Watch the deploy'),
    plan: chat('Plan the move'), done: chat('Notes'), older: chat('Summary'), seen: chat('Read already')};
  const set = db.prepare('UPDATE sessions SET status = ?, suspension = ?, tool_state = ?, read_at = ?, updated_at = ? WHERE id = ?');
  const turn = db.prepare(`INSERT INTO session_turns (session_id, turn_id, user_message, final_assistant_message, token_usage, started_at,
    last_message_timestamp, finished_at, jsonl_read_offset, jsonl_read_size) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, 0)`);
  const reply = JSON.stringify([{role: 'assistant', content: [{type: 'text', text: 'ok'}], stopReason: 'stop'}]);
  const ran = (id, start, end) => turn.run(id, `t-${id}`, JSON.stringify({role: 'user', content: 'go'}), end ? reply : null, '{}', start, start, end);
  const request = (kind, request) => JSON.stringify({kind, toolCallId: `call-${kind}`, createdAt: at(now - 5), request});
  set.run('suspended', request('approval', {scope: {type: 'tool', tool: 'bash', args: {command: 'rm -rf build'}}}), '{}', 0, now - 5, ids.approval);
  ran(ids.approval, now - 60, null);
  set.run('suspended', request('ask-user-question', {questions: [{question: 'Blue or green?', options: []}]}), '{}', 0, now - 5, ids.question);
  ran(ids.question, now - 60, null);
  set.run('errored', null, '{}', 0, now - 20, ids.failed);
  ran(ids.failed, now - 80, now - 20);
  // Waiting on an armed automation: a running chat with no live run behind it would be ended by the daemon as it was.
  set.run('idle', null, JSON.stringify({coder: {automations: [{id: 'watch'}]}}), now, now - 10, ids.working);
  ran(ids.working, now - 134, now - 14);
  set.run('idle', null, JSON.stringify({plan: true}), 0, now - 30, ids.plan);
  ran(ids.plan, now - 90, now - 30);
  set.run('idle', null, '{}', 0, now - 40, ids.done);
  ran(ids.done, now - 100, now - 40);
  // Started later but finished earlier. Recent follows completion time.
  set.run('idle', null, '{}', 0, now - 60, ids.older);
  ran(ids.older, now - 90, now - 60);
  set.run('idle', null, '{}', now, now - 50, ids.seen);
  ran(ids.seen, now - 100, now - 50);

  // The Library lists every chat; the sidebar's chats feed its few most recent (sidebarRecentChatLimit), each shelf only of those.
  const library = async () => (await server.authorized('GET', '/session/for-chrome/library?accountId=0')).body;
  const rowsOf = reply => new Map([...reply.pinned, ...reply.loose.chats, ...reply.projects.flatMap(project => project.chats)].map(row => [row.id, row]));
  const before = await library(), rows = rowsOf(before);
  assert.deepEqual(rows.get(ids.working).inbox, {status: 'working', since: (now - 14) * 1000, waiting: true});
  assert.deepEqual(rows.get(ids.approval).inbox, {status: 'approval', since: (now - 5) * 1000});
  assert.equal(rows.get(ids.plan).inbox.status, 'plan');
  assert.equal('inbox' in rows.get(ids.seen), false);
  assert.deepEqual(before.shelves, {working: [ids.working], needsYou: [ids.approval, ids.question, ids.failed, ids.plan]});
  // The extension's Chats page reads the same through its list.
  const listed = (await server.authorized('GET', `/trpc/sessions.listPreviewItems?input=${encodeURIComponent(JSON.stringify({accountId: 0, limit: 50}))}`)).body.result.data;
  assert.deepEqual(listed.find(item => item.id === ids.question).inbox, {status: 'question', since: (now - 5) * 1000});
  assert.equal('inbox' in listed.find(item => item.id === ids.seen), false);
  const feed = (await server.authorized('GET', '/session/for-chrome/chats?accountId=0')).body;
  assert.ok(feed.recents.length > 0 && feed.recents.every(row => row.inbox));
  assert.deepEqual([...feed.shelves.working, ...feed.shelves.needsYou].sort(), feed.recents.filter(row => row.inbox.status !== 'done').map(row => row.id).sort());

  const settle = body => server.authorized('POST', '/session/for-chrome/settle?accountId=0', {body});
  const settled = await settle({sessionIds: [ids.plan, ids.done, ids.seen, 'no-such-chat'], settled: true});
  assert.equal(settled.status, 200);
  assert.deepEqual(new Set(settled.body.changed), new Set([ids.plan, ids.done, ids.seen]));
  assert.deepEqual((await settle({sessionIds: [ids.plan], settled: true})).body.changed, [], 'already settled');
  const after = await library();
  assert.equal(rowsOf(after).get(ids.done).settled, true);
  assert.deepEqual(after.shelves.needsYou, [ids.approval, ids.question, ids.failed]);
  // The undo takes back exactly what the settle changed.
  assert.deepEqual(new Set((await settle({sessionIds: settled.body.changed, settled: false})).body.changed), new Set(settled.body.changed));
  const undone = await library();
  assert.deepEqual(undone.shelves, before.shelves);
  assert.equal('settled' in rowsOf(undone).get(ids.done), false);
  assert.equal((await settle({sessionIds: [], settled: true})).status, 400);

  const menu = (await server.authorized('GET', '/session/for-chrome/menu-bar?accountId=0')).body;
  assert.deepEqual(menu.needsYou.map(row => row.id), before.shelves.needsYou);
  assert.deepEqual(menu.recent.map(row => [row.id, row.status, row.since]), [
    [ids.done, 'done', (now - 40) * 1000], [ids.older, 'done', (now - 60) * 1000],
  ]);
  assert.deepEqual(menu.running.map(row => [row.id, row.status, row.since, row.waiting]), [[ids.working, 'working', (now - 14) * 1000, true]]);
  assert.equal(menu.badge, 3);
  const [approval, question] = menu.needsYou;
  assert.equal(approval.title, 'Ship it');
  assert.equal(approval.detail, 'rm -rf build');
  assert.deepEqual(approval.popover.actions.map(action => action.id), ['approve', 'deny']);
  assert.equal(question.detail, 'Blue or green?');
  assert.equal(typeof menu.revision, 'number');
  assert.deepEqual((await server.authorized('GET', `/session/for-chrome/menu-bar?accountId=0&since=${encodeURIComponent(menu.revision)}`)).body, {unchanged: true, revision: menu.revision});
  await settle({sessionIds: [ids.done], settled: true});
  const later = (await server.authorized('GET', `/session/for-chrome/menu-bar?accountId=0&since=${encodeURIComponent(menu.revision)}`)).body;
  assert.equal(later.unchanged, undefined, 'a settle is news to the menu bar');
  assert.deepEqual(later.recent.map(row => row.id), [ids.older]);
  assert.deepEqual(later.needsYou.map(row => row.id), before.shelves.needsYou);
  assert.equal(later.badge, menu.badge);
});

test('native Projects matches Library order without rendering rows or reading chat branches, visits or pinned chats', async () => {
  const {create} = await import('../../../vendor/aux-daemon/stores/recentSessions.mjs');
  const rows = Array.from({length: 1000}, (_, i) => ({id: String(i), projectId: String(Math.floor(i / 50)), createdAt: at(i + 1)}));
  const projects = Array.from({length: 22}, (_, i) => ({id:String(i), name:'Project '+i, lastActiveAt:new Date(i), archivedAt:i === 21 ? new Date() : null}));
  const requests = [];
  let visits = 0, rendered = 0;
  const recent = create({stores:{recentSessions:{
    ProjectStore: {list: () => projects},
    SessionStore: {
      listPreviewItems(_id, request) {
        requests.push(request);
        if (request.pinned === 'only') return [];
        if (request.ephemeral === 'only') return [{id:'cli',projectId:'1',createdAt:at(3000),status:'running'}];
        return rows;
      },
      auxSeenAt() { visits++; },
    },
    shouldSurfaceCliEphemeral: row => row.status === 'running',
    compareSessionListOrder: (a,b) => new Date(b.createdAt) - new Date(a.createdAt),
  }}});
  const metadata = recent.chromeProjects(0);
  assert.equal(visits,0);
  assert.equal(requests.length,2);
  assert.ok(requests.every(request => request.activityOnly && request.pinned !== 'only'));
  assert.ok(requests.some(request => request.compare === 'lead' && request.pinned === 'exclude'));
  const native = recent.chromeLibrary(0, row => { rendered++; return {id:row.id}; });
  assert.equal(rendered,1000);
  assert.deepEqual(metadata,native.projects.map(({chats,more,...project}) => project));
  assert.equal(metadata[0].id,'1');
  assert.equal(metadata.at(-1).id,'20');
  assert.equal(metadata.length,21);
});

test('one revision shares full previews with native lists, never partial ones with a full list', async t => {
  const {create} = await import('../../../vendor/aux-daemon/stores/recentSessions.mjs');
  const {DatabaseSync} = await import('node:sqlite');
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec('create table revision (id integer)');
  const calls = [];
  const recent = create({stateDb: () => ({$client: db}), stores: {recentSessions: {
    ProjectStore: {list: () => [{id: 'p', name: 'Project'}]},
    SessionStore: {
      listPreviewItems(_, request) {
        const kind = request.ephemeral === 'only' ? 'cli' : request.pinned;
        calls.push([kind, !!request.activityOnly]);
        return [{id: kind, projectId: 'p', createdAt: at(1), ...request.activityOnly ? {} : {previewText: 'complete'}}];
      },
      auxSeenAt() {},
    },
    shouldSurfaceCliEphemeral: () => true, compareSessionListOrder: () => 0,
  }}});
  recent.chromeLibrary(0, row => ({id: row.id}));
  assert.deepEqual(calls, [['cli', true], ['exclude', true], ['only', true]]);
  const full = recent.library(0);
  assert.deepEqual(full.projects[0].chats.map(row => row.previewText), ['complete', 'complete']);
  assert.equal(full.pinned[0].previewText, 'complete');
  assert.deepEqual(calls.slice(3), [['cli', false], ['exclude', false], ['only', false]]);
  recent.chromeLibrary(0, row => ({id: row.id}));
  recent.chromeProjects(0);
  assert.equal(calls.length, 6);
  db.exec('insert into revision values (1)');
  recent.chromeProjects(0);
  assert.deepEqual(calls.slice(6), [['cli', true], ['exclude', true]]);
});

test('Slipstream reuses its idle thread without putting HUD sessions in Library or hiding ordinary Mini chats', async () => {
  const {callProcedure} = await server.bundle.loadSync();
  const create = async (source, extra = {}) => {
    const result = await callProcedure(daemon, 0, 'sessions.create', {trigger: {type: 'user', source}, ...extra});
    return (result.session ?? result).id;
  };
  const live = await create('slipstream');
  assert.equal(await create('slipstream'), live);
  const legacy = await create('mini-popup');
  daemon.lifecycle.sessions.insert(0, {parentId: legacy, trigger: {type: 'user', source: 'slipstream-lane'}, ephemeral: true});
  const mini = await create('mini-popup');
  assert.notEqual(mini, live);
  assert.equal(await create('slipstream'), live);
  const plan = await create('slipstream', {planMode: true});
  assert.notEqual(plan, live);
  assert.equal(daemon.lifecycle.sessions.get(0, plan).toolState.plan, true);
  assert.notEqual(await create('slipstream', {incognito: true}), await create('slipstream', {incognito: true}));
  const feed = (await server.authorized('GET', '/session/for-chrome/library?accountId=0&activity=1')).body;
  const ids = [...feed.loose.chats, ...feed.activityChats ?? []].map(chat => chat.id);
  assert.ok(ids.includes(mini));
  for (const id of [live, plan, legacy]) assert.ok(!ids.includes(id), 'neither normal nor overflow rows contain a HUD chat');
  const previews = await callProcedure(daemon, 0, 'sessions.listPreviewItems', {limit: 100});
  assert.ok(!previews.some(chat => [live, plan, legacy].includes(chat.id)));
  assert.ok(previews.some(chat => chat.id === mini));
  const context = command => server.authorized('POST', '/session/for-chrome/context-menu?accountId=0', {body: {command}});
  assert.equal((await context('clear')).status, 400);
  assert.deepEqual((await context(crypto.randomUUID())).body, {sent: false});
});
