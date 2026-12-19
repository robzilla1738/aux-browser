import assert from 'node:assert/strict';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {STATE_DDL} from '../../apps/daemon/src/data/schema/ddl.ts';
import {activityPage, withLibraryActivity} from './library-activity.mjs';
import {create} from './stores/recentSessions.mjs';
import {inboxIndex} from './stores/chatInbox.mjs';

const shell = () => ({pinned: [{id: 'pin'}], projects: [{id: 'p', chats: [{id: 'listed'}]}], loose: {chats: []}});
const runtime = {seenAt: () => undefined, isVisibleCli: item => item.status === 'running' || item.unread, hasBackgroundWork: id => id === 'watching'};
const database = () => {
  const db = new DatabaseSync(':memory:');
  for (const statement of STATE_DDL) db.exec(statement);
  db.exec(`INSERT INTO projects(id,name,workspace_path) VALUES('p','Project',''),('archived-project','Archived','');
    INSERT INTO sessions(id,cwd,project_id,status,created_at,read_at,updated_at) VALUES
      ('pin','','p','idle',1,2,2),('listed','','p','idle',1,2,9),('project-overflow','','p','suspended',1,1,12),
      ('loose-overflow','',NULL,'idle',1,2,2),('watching','',NULL,'idle',1,2,2),('in-archived-project','','archived-project','idle',1,2,2),
      ('private','',NULL,'idle',1,2,2),('archived','',NULL,'idle',1,2,2);
    INSERT INTO sessions(id,cwd,parent_id,status) VALUES('child','','loose-overflow','idle'),('grandchild','','child','running');
    UPDATE sessions SET ephemeral=1 WHERE id='private';
    UPDATE sessions SET archived_at=10 WHERE id='archived';
    UPDATE sessions SET pinned_at=1 WHERE id='pin';
    UPDATE sessions SET suspension='{"kind":"ask-user-question","id":"req1","createdAt":"1970-01-01T00:00:12.345Z"}' WHERE id='project-overflow';
    INSERT INTO session_turns(session_id,user_message,started_at,last_message_timestamp,finished_at,jsonl_read_offset,jsonl_read_size,token_usage,steering_messages) VALUES
      ('listed','[{"role":"user","content":"private message","timestamp":3001}]',3,4,4,0,50,'{}','[{"role":"steering","timestamp":4100},{"role":"steering","sourceRole":"system-message","timestamp":4444}]'),
      ('listed','[{"role":"system-message","timestamp":7001}]',7,8,8,50,50,'{}','[]');
    UPDATE session_turns SET final_assistant_message='[{"role":"assistant","completedAt":8250}]' WHERE started_at=7;`);
  return db;
};

test('activity feed includes eligible overflow and substantive events across background turns', () => {
  using db = database();
  const feed = withLibraryActivity(shell(), db, runtime);
  assert.deepEqual(feed.projects[0].chats, [{id: 'listed', lastUserAt: 4100, completedAt: 8250}]);
  assert.deepEqual(feed.activityChats.map(row => row.id), ['loose-overflow', 'project-overflow', 'watching']);
  const [loose, project, watch] = feed.activityChats;
  assert.equal(loose.hasBackgroundWork, true);
  assert.equal(watch.hasBackgroundWork, true);
  assert.equal(project.state, 'answer');
  assert.equal(project.pendingRequestId, 'req1');
  assert.equal(project.pendingRequestAt, 12345);
  assert.equal(project.activeAt, 1000);
  assert.equal(project.lastUserAt, undefined);
  assert.ok(!JSON.stringify(feed).includes('private message'));
  db.exec(`UPDATE sessions SET queued_messages='[{"role":"user","timestamp":9500}]', updated_at=40 WHERE id='listed'`);
  assert.deepEqual(withLibraryActivity(shell(), db, runtime).projects[0].chats,
    [{id: 'listed', lastUserAt: 9500, completedAt: 8250, hasBackgroundWork: true}]);
});

test('byte-budgeted activity pages can start at offset zero and represent every row once', () => {
  const rows = Array.from({length: 12}, (_, id) => ({id: String(id), title: 'é'.repeat(48)}));
  const payload = {revision: 17, pinned: [{title: 'x'.repeat(140)}], activityChats: rows};
  const page = activityPage(payload, undefined, 290);
  assert.equal(page.nextActivityOffset, 0);
  let offset = page.nextActivityOffset;
  const seen = [];
  do {
    const next = activityPage(payload, offset, 290);
    assert.ok(Buffer.byteLength(JSON.stringify(next)) <= 290);
    assert.equal(next.revision, 17);
    assert.equal(next.pinned, undefined);
    seen.push(...next.activityChats);
    offset = next.nextActivityOffset;
  } while (offset !== undefined);
  assert.deepEqual(seen, rows);
  assert.equal(activityPage(payload, rows.length + 1), null);
});

test('activity and classic revisions are independent, and stale continuation restarts', async () => {
  using db = database();
  const events = new Map();
  const recent = create({stateDb: () => ({$client: db}), stores: {recentSessions: {
    SessionStore: {listPreviewItems: () => [], auxSeenAt: runtime.seenAt}, shouldSurfaceCliEphemeral: runtime.isVisibleCli,
    EventBus: {on: (event, fn) => events.set(event, fn)},
  }}});
  const read = (query = {}) => recent.chromeFeed({get: () => 0, req: {query: key => query[key]}, json: (body, status = 200) => ({body, status})},
    'library', shell);
  const classic = await read(), active = await read({activity: '1'});
  assert.equal(classic.body.activityChats, undefined);
  assert.equal(active.body.activityChats.length, 3);
  assert.deepEqual((await read({activity: '1', since: String(active.body.revision)})).body, {unchanged: true, revision: active.body.revision});
  db.exec("UPDATE sessions SET archived_at=50 WHERE id='watching'");
  events.get('session:updated')({data: {accountId: 0}});
  assert.equal((await read({activity: '1', activityOffset: '1', activityRevision: String(active.body.revision)})).status, 409);
  assert.equal((await read({activity: '1'})).body.activityChats.length, 2);
});

test('CORE-3: a rebuild reads the activity rows again only once the database changed, here or on another connection', t => {
  const folder = mkdtempSync(path.join(tmpdir(), 'aux-activity-')), file = path.join(folder, 'state.db');
  t.after(() => rmSync(folder, {recursive: true, force: true}));
  const db = new DatabaseSync(file), other = new DatabaseSync(file);
  t.after(() => { db.close(); other.close(); });
  for (const statement of STATE_DDL) db.exec(statement);
  db.exec(`INSERT INTO sessions(id,cwd,status) VALUES('a','','idle'),('b','','idle')`);
  let queries = 0;
  const prepare = db.prepare.bind(db);
  db.prepare = sql => (sql.includes('busy_parent') && queries++, prepare(sql));
  const ids = () => withLibraryActivity({pinned: [], projects: [], loose: {chats: []}}, db, runtime).activityChats.map(row => row.id);
  assert.deepEqual([ids(), ids()], [['a', 'b'], ['a', 'b']]);
  assert.equal(queries, 1, 'nothing changed, nothing read');
  db.exec("UPDATE sessions SET archived_at=5 WHERE id='a'");
  assert.deepEqual(ids(), ['b']);
  other.exec("UPDATE sessions SET archived_at=NULL WHERE id='a'");
  assert.deepEqual(ids(), ['a', 'b']);
  assert.equal(queries, 3);
});

test('library-activity fast paths match reference semantics across empty, single, multi-element, trailing background, and malformed JSON', () => {
  using db = new DatabaseSync(':memory:');
  for (const statement of STATE_DDL) db.exec(statement);
  db.exec(`INSERT INTO projects(id,name,workspace_path) VALUES('p','Project','');
    INSERT INTO sessions(id,cwd,project_id,status,created_at,read_at,updated_at,queued_messages,steering_messages) VALUES
      ('empty-turns','','p','idle',1,2,2,'[]','[]'),
      ('single-user','','p','idle',1,2,5,'[]','[]'),
      ('single-sys-fallback','','p','idle',1,2,9,'[]','[]'),
      ('multi-steering','','p','idle',1,2,10,'[]','[{"role":"user","timestamp":9100}]'),
      ('malformed-json','','p','idle',1,2,11,'{bad','[bad');
    INSERT INTO session_turns(session_id,user_message,started_at,last_message_timestamp,finished_at,jsonl_read_offset,jsonl_read_size,token_usage,steering_messages) VALUES
      ('single-user','[{"role":"user","timestamp":5001}]',5,5,5,0,10,'{}','[]'),
      ('single-sys-fallback','[{"role":"user","timestamp":2222}]',2,3,3,0,10,'{}','[]'),
      ('single-sys-fallback','[{"role":"system-message","timestamp":6000}]',6,6,6,10,10,'{}','[]'),
      ('single-sys-fallback','[{"role":"system-message","timestamp":7000}]',7,7,7,20,10,'{}','[{"role":"steering","sourceRole":"system-message","timestamp":7500}]'),
      ('multi-steering','[{"role":"user","timestamp":3000}]',3,4,4,0,10,'{}','[{"role":"steering","timestamp":4200},{"role":"steering","sourceRole":"system-message","timestamp":8888}]'),
      ('malformed-json','not-json',4,4,4,0,10,'{}','not-json');`);
  const listed = ['empty-turns', 'single-user', 'single-sys-fallback', 'multi-steering', 'malformed-json'].map(id => ({id}));
  const feed = withLibraryActivity({pinned: [], projects: [{id: 'p', chats: listed}], loose: {chats: []}}, db, {
    seenAt: () => undefined, isVisibleCli: () => false, hasBackgroundWork: () => false,
  });
  const byId = Object.fromEntries(feed.projects[0].chats.map(chat => [chat.id, chat]));
  assert.equal(byId['empty-turns'].lastUserAt, undefined);
  assert.equal(byId['single-user'].lastUserAt, 5001);
  assert.equal(byId['single-sys-fallback'].lastUserAt, 2222);
  assert.equal(byId['multi-steering'].lastUserAt, 9100);
  assert.equal(byId['multi-steering'].hasBackgroundWork, true);
  assert.equal(byId['malformed-json'].lastUserAt, undefined);
});

test('feed inbox only visits its rows, retaining descendant work, live state and the full account index', () => {
  using db = database();
  const ids = ['loose-overflow', 'watching', 'watching'];
  const visited = [];
  const first = inboxIndex(db, {ids, seenAt: id => visited.push(id)});
  assert.deepEqual(visited, ['loose-overflow', 'watching']);
  assert.equal(first.get('loose-overflow').status, 'working');
  assert.equal(first.has('watching'), false);
  assert.equal(inboxIndex(db, {ids, background: runtime.hasBackgroundWork}).get('watching').status, 'working');
  const full = inboxIndex(db);
  assert.equal(full.get('project-overflow').status, 'question');
  assert.deepEqual(inboxIndex(db, {ids}), first);
  db.exec("UPDATE sessions SET status='idle' WHERE id='grandchild'");
  assert.equal(inboxIndex(db, {ids}).has('loose-overflow'), false);
});
