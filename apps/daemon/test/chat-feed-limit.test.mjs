// The native task list (Aux's aux_native_task_feed.cc) takes every pinned chat and at most 200 recents
// (`kMaximumRecentTasks`). The chats feed sends all pinned chats and then the newest recents (at most 200), so pinning
// never pushes recents out and the feed never fails on a count.
import assert from 'node:assert/strict';
import {after, test} from 'node:test';
import {startTestDaemon, tempHome} from './helpers.mjs';

const server = await startTestDaemon(), api = await server.running.api();
const caller = api.core.createCallerFactory(api.router)({honoCtx: undefined, clientKind: undefined});
after(() => server.close());
const store = server.running.daemon.lifecycle.sessions;

test('completed CLI runs share the sidebar limit. Live tasks stay visible and the Library keeps every run', async t => {
  const scratch = tempHome();
  let isolated = await startTestDaemon({home: scratch.home});
  t.after(async () => { await isolated.close(); scratch.remove(); });
  const accountId = 0, daemon = isolated.running.daemon, db = daemon.data.stateDb(accountId).$client;
  const bindings = await (await isolated.running.api()).bindings();
  await bindings.settings(accountId).setAsync('sidebarRecentChatLimit', () => '3');
  const now = Math.floor(Date.now() / 1000);
  const turn = db.prepare(`INSERT INTO session_turns (session_id, turn_id, user_message, final_assistant_message, token_usage, started_at,
    last_message_timestamp, finished_at, jsonl_read_offset, jsonl_read_size) VALUES (?, ?, ?, ?, '{}', ?, ?, ?, 0, 0)`);
  const create = (title, ago, status = 'idle') => {
    const {id} = daemon.lifecycle.sessions.insert(accountId, {title, ephemeral: true, trigger: {type: 'user', source: 'cli'}});
    db.prepare('UPDATE sessions SET status = ?, read_at = 0, created_at = ?, updated_at = ? WHERE id = ?').run(status, now - ago, now - ago, id);
    if (status === 'idle') turn.run(id, `turn-${id}`, JSON.stringify([{role: 'user', content: title}]),
      JSON.stringify([{role: 'assistant', content: [{type: 'text', text: 'Done'}], stopReason: 'stop'}]), now - ago, now - ago, now - ago);
    return id;
  };
  const completed = Array.from({length: 14}, (_, index) => create(`CLI · Job ${index}`, index + 1));
  const active = create('CLI · Background task', 90, 'running');
  const waiting = create('CLI · Waiting', 100, 'suspended');
  const get = async feed => (await isolated.authorized('GET', `/session/for-chrome/${feed}?accountId=0`)).body;
  const compact = await get('chats');
  assert.deepEqual(compact.recents.map(row => row.id), [...completed.slice(0, 3), active, waiting]);
  const library = await get('library');
  assert.deepEqual(library.loose.chats.map(row => row.id), [...completed, active, waiting]);
  assert.equal(daemon.lifecycle.sessions.get(accountId, completed.at(-1)).title, 'CLI · Job 13');
  assert.deepEqual((await get('menu-bar')).recent.map(row => row.id), completed);
  for (const id of [active, waiting]) db.prepare("UPDATE sessions SET status = 'idle', read_at = ? WHERE id = ?").run(now, id);
  await isolated.close();
  isolated = await startTestDaemon({home: scratch.home});
  assert.deepEqual((await get('chats')).recents.map(row => row.id), completed.slice(0, 3));
  assert.deepEqual((await get('library')).loose.chats.map(row => row.title), completed.map((_, index) => `CLI · Job ${index}`));
  assert.deepEqual((await get('menu-bar')).recent.map(row => row.id), completed);
});

test('250 pinned chats and 205 recent ones: every pinned chat, and the recents still listed', async () => {
  for (let index = 0; index < 250; index++) {
    const chat = store.insert(0, {title: `Pinned ${index}`});
    await caller.sessions.update({accountId: 0, sessionId: chat.id, pinned: true});
  }
  for (let index = 0; index < 205; index++) store.insert(0, {title: `Recent ${index}`});
  const {pinned, recents} = (await server.authorized('GET', '/session/for-chrome/chats?accountId=0')).body;
  // Recents are cut to the sidebar's own setting (sidebarRecentChatLimit), then to 200; pinning takes none of them.
  assert.equal(pinned.length, 250);
  assert.ok(recents.length > 0 && recents.length <= 200);
  assert.ok(recents.every(row => row.title.startsWith('Recent ')));
});
