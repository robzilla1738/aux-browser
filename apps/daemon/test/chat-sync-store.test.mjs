import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {after, test} from 'node:test';
import {startTestDaemon} from './helpers.mjs';

const server = await startTestDaemon(), api = await server.running.api(), bindings = await api.bindings();
after(() => server.close());
const {chatSyncStore, chats} = await server.bundle.loadSync();
const {movesOf} = await import(new URL('../src/sync/chats.ts', import.meta.url).href);
const {daemon} = server.running, sync = chatSyncStore(daemon, bindings), store = chats(daemon, bindings);

test('a snapshot restores as a new chat, and over an existing one, with its transcript and turns', async () => {
  const chat = store.insert(0, {title: 'Seeds'});
  await store.startLatestTurn(0, chat.id);
  store.appendMessage(0, chat.id, {role: 'user', content: [{type: 'text', text: 'When to sow?'}], timestamp: 1});
  store.appendMessage(0, chat.id, {role: 'assistant', content: [{type: 'text', text: 'In spring.'}], timestamp: 2});
  const snapshot = await sync.snapshot(0, chat.id);
  assert.deepEqual([snapshot.session.title, snapshot.rows.map(row => row.msg.role), snapshot.turns.length], ['Seeds', ['turn-lifecycle', 'user', 'assistant'], 1]);
  assert.ok(sync.list(0).includes(chat.id));
  const revision = () => bindings.stateDb(0).$client.prepare('SELECT transcript_revision AS revision FROM sessions WHERE id = ?').get(chat.id)?.revision ?? null;
  store.remove(0, chat.id);
  assert.equal(sync.exists(0, chat.id), false);
  sync.restore(0, {version: 1, ...snapshot}, {existing: false});
  assert.equal(revision(), 1, 'a restored transcript is a new transcript revision');
  const again = await sync.snapshot(0, chat.id);
  assert.deepEqual([again.session.title, again.rows.map(row => row.msg), again.turns.map(turn => turn.turnId)], [snapshot.session.title, snapshot.rows.map(row => row.msg), snapshot.turns.map(turn => turn.turnId)]);
  sync.restore(0, {version: 1, ...snapshot, session: {...snapshot.session, title: 'Seeds, renamed'}, rows: snapshot.rows.slice(0, 2)}, {existing: true});
  assert.equal(revision(), 2, 'replacing a transcript bumps the revision readers use');
  const replaced = await sync.snapshot(0, chat.id);
  assert.deepEqual([replaced.session.title, replaced.rows.length], ['Seeds, renamed', 2]);
});

test('ephemeral and incognito chats never sync; a running chat is busy', async () => {
  const ephemeral = store.insert(0, {title: 'Quick', ephemeral: true}), incognito = store.insert(0, {title: 'Private', incognito: true}), running = store.insert(0, {title: 'Busy'});
  store.update(0, running.id, {status: 'running'});
  assert.deepEqual([await sync.snapshot(0, ephemeral.id), await sync.snapshot(0, incognito.id)], [null, null]);
  assert.ok(!sync.list(0).includes(ephemeral.id) && !sync.list(0).includes(incognito.id));
  assert.deepEqual([sync.busy(0, running.id), sync.busy(0, ephemeral.id)], [true, true]);
});

test('syncState detects metadata edits and same-second transcript appends without reading the transcript', async () => {
  const chat = store.insert(0, {title: 'Original'});
  const s0 = sync.syncState(0, chat.id);
  assert.equal(typeof s0, 'string');
  assert.equal(sync.syncState(0, chat.id), s0, 'unchanged chat keeps the same fingerprint');

  // Rename, pin, archive, unarchive, markRead do not bump updated_at or transcript_revision.
  store.update(0, chat.id, {title: 'Renamed'});
  const s1 = sync.syncState(0, chat.id);
  assert.notEqual(s1, s0, 'rename changes syncState');

  store.update(0, chat.id, {pinnedAt: new Date()});
  const s2 = sync.syncState(0, chat.id);
  assert.notEqual(s2, s1, 'pin changes syncState');

  store.archive(0, chat.id);
  const s3 = sync.syncState(0, chat.id);
  assert.notEqual(s3, s2, 'archive changes syncState');

  store.unarchive(0, chat.id);
  const s4 = sync.syncState(0, chat.id);
  assert.notEqual(s4, s3, 'unarchive changes syncState');

  // Reading it is no change to back up (NET-5: each read uploaded the whole transcript again).
  store.update(0, chat.id, {readAt: new Date(Date.now() + 60_000)});
  assert.equal(sync.syncState(0, chat.id), s4, 'marking read leaves syncState');
  // A read from another Mac sets the read time alone (the store keeps whole seconds).
  const read = new Date(Math.floor(Date.now() / 1000) * 1000 + 120_000).toISOString();
  sync.setReadAt(0, chat.id, read);
  assert.deepEqual([sync.readAt(0, chat.id), sync.syncState(0, chat.id)], [read, s4]);

  // Two appends within the same second (same integer unixepoch updated_at) still change syncState via file size.
  store.appendMessage(0, chat.id, {role: 'user', content: [{type: 'text', text: 'First'}], timestamp: 1});
  const s5 = sync.syncState(0, chat.id);
  assert.notEqual(s5, s4, 'first append changes syncState');
  store.appendMessage(0, chat.id, {role: 'assistant', content: [{type: 'text', text: 'Second'}], timestamp: 2});
  const s6 = sync.syncState(0, chat.id);
  assert.notEqual(s6, s5, 'same-second second append changes syncState');
});

test('a chat restored with a Project this Mac lacks is written in none; linked once the Project is here, never over another', async () => {
  const chat = store.insert(0, {title: 'Linked later'}), snapshot = await sync.snapshot(0, chat.id);
  assert.equal(sync.hasProject(0, 'p-later'), false);
  store.remove(0, chat.id);
  sync.restore(0, {version: 1, ...snapshot, session: {...snapshot.session, projectId: null}}, {existing: false});
  assert.equal(sync.linkProject(0, chat.id, 'p-later'), false, 'held while the Project is not here');
  const at = Math.floor(Date.now() / 1000);
  bindings.stateDb(0).$client.prepare('INSERT INTO projects (id, name, icon, color, workspace_path, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)').run('p-later', 'Later', 'folder', 'mono', '/tmp/p-later', at, at);
  assert.deepEqual([sync.hasProject(0, 'p-later'), sync.linkProject(0, chat.id, 'p-later'), store.get(0, chat.id).projectId, sync.projectChats(0, 'p-later')], [true, true, 'p-later', [chat.id]]);
  assert.equal(sync.linkProject(0, chat.id, 'p-other'), true, 'a chat in a Project is settled, and stays in it');
  assert.equal(store.get(0, chat.id).projectId, 'p-later');
});

test('a rewrite that moves the messages (a picture fetched later) takes the code checkpoints with them: Rewind still finds its turn', async () => {
  const {mkdtempSync, realpathSync, writeFileSync} = await import('node:fs'), os = await import('node:os'), path = await import('node:path');
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'aux-moved-'))), env = {...process.env, GIT_AUTHOR_NAME: 'T', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 'T', GIT_COMMITTER_EMAIL: 't@t'};
  for (const args of [['init', '-q', '-b', 'main'], ['commit', '-q', '--allow-empty', '-m', 'first']]) execFileSync('git', args, {cwd: root, env});
  writeFileSync(path.join(root, 'a.txt'), 'one\n');
  const chat = store.insert(0, {title: 'Coding', cwd: root});
  await store.startLatestTurn(0, chat.id);
  const named = {type: 'text', text: '[image/png from another Mac]', picture: {sha256: 'a'.repeat(64), part: {type: 'image', mimeType: 'image/png'}}};
  store.appendMessage(0, chat.id, {role: 'toolResult', toolCallId: 't1', content: [named], timestamp: 1});
  const asked = await store.appendMessage(0, chat.id, {role: 'user', content: [{type: 'text', text: 'Next step'}], timestamp: 2});
  const caller = api.core.createCallerFactory(api.router)({honoCtx: undefined, clientKind: undefined});
  const plan = messageId => caller.code.rewindPlan({accountId: 0, sessionId: chat.id, messageId});
  assert.equal((await plan(asked)).available, true, 'the turn has its checkpoint');
  // The picture comes: the row before the person's message grows, and the message's offset with it.
  const snapshot = await sync.snapshot(0, chat.id);
  const rows = snapshot.rows.map(row => row.msg.role === 'toolResult' ? {...row, msg: {...row.msg, content: [{type: 'image', mimeType: 'image/png', data: 'B'.repeat(400)}]}} : row);
  sync.rewriteRows(0, chat.id, rows, snapshot.turns);
  void sync.moveCheckpoints(0, chat.id, movesOf(rows));
  const moved = (await sync.snapshot(0, chat.id)).rows.find(row => row.msg.role === 'user').id;
  assert.notEqual(moved, asked);
  assert.equal((await plan(moved)).available, true, 'Rewind finds the checkpoint under the message\'s new id, waiting for the move');
  assert.match((await plan(asked)).reason, /no checkpoint/, 'and none under the old');
  // A restore over the chat (rows given with their ids here, as chat sync gives them) moves it again, and the checkpoint follows.
  const now = await sync.snapshot(0, chat.id);
  const shorter = now.rows.map(row => row.msg.role === 'toolResult' ? {...row, msg: {...row.msg, content: [{type: 'text', text: 'Shot'}]}} : row);
  sync.restore(0, {version: 1, ...now, rows: shorter}, {existing: true});
  void sync.moveCheckpoints(0, chat.id, movesOf(shorter));
  const back = (await sync.snapshot(0, chat.id)).rows.find(row => row.msg.role === 'user').id;
  assert.equal((await plan(back)).available, true, 'after a restore in place too');
  const refs = () => execFileSync('git', ['for-each-ref', '--format=%(refname)', `refs/aux/checkpoints/${chat.id}`], {cwd: root}).toString().split('\n').filter(Boolean);
  // A restore whose version holds the person's message twice: twins can't be told apart, so their checkpoint goes.
  const twice = await sync.snapshot(0, chat.id), user = twice.rows.find(row => row.msg.role === 'user');
  sync.restore(0, {version: 1, ...twice, rows: [...twice.rows, {...user, id: 'twin'}]}, {existing: true});
  await sync.moveCheckpoints(0, chat.id, movesOf([...twice.rows, {...user, id: 'twin'}]));
  const twins = (await sync.snapshot(0, chat.id)).rows.filter(row => row.msg.role === 'user').map(row => row.id);
  const untwinned = twice.rows.filter(row => row.msg.role !== 'user').concat([{...user, id: 'new:0'}]);
  sync.restore(0, {version: 1, ...twice, rows: untwinned}, {existing: true});
  void sync.moveCheckpoints(0, chat.id, movesOf(untwinned, twins));
  assert.match((await plan((await sync.snapshot(0, chat.id)).rows.find(row => row.msg.role === 'user').id)).reason, /no checkpoint/, 'a twin\'s checkpoint goes rather than answer for the other');
  // A version that no longer holds a message takes its checkpoint away.
  const again = await sync.snapshot(0, chat.id);
  await globalThis.__auxCode.turnCaptured({accountId: 0, sessionId: chat.id, messageId: again.rows.find(row => row.msg.role === 'user').id, messageRole: 'user'});
  assert.equal(refs().length, 1);
  const without = again.rows.filter(row => row.msg.role !== 'user');
  sync.restore(0, {version: 1, ...again, rows: without}, {existing: true});
  void sync.moveCheckpoints(0, chat.id, movesOf(without));
  assert.match((await plan(again.rows.find(row => row.msg.role === 'user').id)).reason, /no checkpoint/);
  assert.deepEqual(refs(), [], 'its checkpoint is gone');
});

/** A coding chat in a scratch repository, with two of the person's messages, each with its checkpoint. */
async function codingChat() {
  const {mkdtempSync, realpathSync, writeFileSync} = await import('node:fs'), os = await import('node:os'), path = await import('node:path');
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'aux-moves-'))), env = {...process.env, GIT_AUTHOR_NAME: 'T', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 'T', GIT_COMMITTER_EMAIL: 't@t'};
  for (const args of [['init', '-q', '-b', 'main'], ['commit', '-q', '--allow-empty', '-m', 'first']]) execFileSync('git', args, {cwd: root, env});
  writeFileSync(path.join(root, 'a.txt'), 'one\n');
  const chat = store.insert(0, {title: 'Coding', cwd: root});
  await store.startLatestTurn(0, chat.id);
  const first = await store.appendMessage(0, chat.id, {role: 'user', content: [{type: 'text', text: 'First'}], timestamp: 1});
  store.appendMessage(0, chat.id, {role: 'assistant', content: [{type: 'text', text: 'Done.'}], timestamp: 2});
  store.finalizeLatestTurn(0, chat.id, new Date());
  await store.startLatestTurn(0, chat.id);
  const second = await store.appendMessage(0, chat.id, {role: 'user', content: [{type: 'text', text: 'Second'}], timestamp: 3});
  const refs = () => execFileSync('git', ['for-each-ref', '--format=%(refname)', `refs/aux/checkpoints/${chat.id}`], {cwd: root}).toString().split('\n').filter(Boolean).map(ref => ref.split('/').at(-1));
  const caller = api.core.createCallerFactory(api.router)({honoCtx: undefined, clientKind: undefined});
  return {chat, first, second, refs, root, plan: messageId => caller.code.rewindPlan({accountId: 0, sessionId: chat.id, messageId})};
}
const idOf = ref => ref.split('-').at(-1);

test('checkpoint moves are planned once by each checkpoint\'s time: a chain lands right, and a run again changes nothing', async () => {
  const {chat, first, second, refs} = await codingChat();
  // The first message moves to where the second was, the second further on: renamed by their old ids alone, one would follow the other.
  const plans = [];
  const moves = {moved: new Map([[first, second], [second, '9999']]), present: new Set([second, '9999']), length: 10_000, dropped: new Set(), before: Date.now() + 1};
  await sync.moveCheckpoints(0, chat.id, {...moves, onPlan: plan => void plans.push(plan)});
  assert.deepEqual(refs().map(idOf).sort(), [second, '9999'].sort());
  await sync.moveCheckpoints(0, chat.id, {...moves, plan: plans[0]});
  assert.deepEqual(refs().map(idOf).sort(), [second, '9999'].sort(), 'carried on, not done twice');
  // One taken after the rewrite is a later message's: neither moved nor removed.
  await sync.moveCheckpoints(0, chat.id, {moved: new Map([['9999', '12']]), present: new Set(), length: 0, dropped: new Set(), before: 0});
  assert.deepEqual(refs().map(idOf).sort(), [second, '9999'].sort());
});

test('a rename a crash cut between its two git calls leaves no second ref: the replay keeps the new name and drops the rest of that time', async () => {
  const {chat, first, refs, root} = await codingChat();
  const old = refs().find(ref => idOf(ref) === first), at = Number(old.split('-')[0]), prefix = `refs/aux/checkpoints/${chat.id}`;
  const commit = execFileSync('git', ['rev-parse', `${prefix}/${old}`], {cwd: root}).toString().trim();
  execFileSync('git', ['update-ref', `${prefix}/${at}-4444`, commit], {cwd: root});
  await sync.moveCheckpoints(0, chat.id, {moved: new Map([[first, '4444']]), present: new Set(), length: 0, dropped: new Set(), before: 0, plan: [[at, '4444']]});
  assert.deepEqual(refs().filter(ref => ref.startsWith(`${at}-`)), [`${at}-4444`]);
});

test('Rewind first makes a checkpoint move a crash left; cut and clear take the checkpoints of the messages they remove', async () => {
  const {chat, first, second, refs, plan} = await codingChat();
  const settle = globalThis.__auxSettleCheckpointMoves;
  globalThis.__auxSettleCheckpointMoves = (accountId, id) => id === chat.id ? sync.moveCheckpoints(accountId, id, {moved: new Map([[second, '7777']]), present: new Set([first, '7777']), length: 8000, dropped: new Set(), before: Date.now()}) : settle?.(accountId, id);
  try {
    assert.equal((await plan('7777')).available, true, 'the left move is made before Rewind reads');
  } finally {
    globalThis.__auxSettleCheckpointMoves = settle;
  }
  // Edit-and-resend cuts at the second message's turn: its checkpoint goes with it, the first's stays.
  await store.editUserMessage(0, {sessionId: chat.id, messageId: second, content: [{type: 'text', text: 'Second, again'}]});
  assert.ok(!refs().map(idOf).includes('7777') && refs().map(idOf).includes(first));
  await store.clearMessages(0, chat.id);
  assert.deepEqual(refs(), [], 'a clear takes them all');
});

test('a chat restored through chat sync, new and over itself, is written as the store\'s own restore writes it: the same transcript bytes and turn rows', async () => {
  const path = await import('node:path'), {readdirSync, readFileSync} = await import('node:fs'), {randomBytes} = await import('node:crypto');
  const {service, store: standIn, chat} = await import('./sync-chats-standin.mjs');
  const {createChatSync} = await import(new URL('../src/sync/chats.ts', import.meta.url).href);
  const stub = service(), source = standIn(), owner = () => ({identity: 'o', userId: 'u1', generation: 1}), key = async () => Buffer.alloc(32, 5);
  const macOf = (chats, name) => createChatSync({store: chats, owner, key, request: stub.request, syncDir: () => path.join(server.home, name), log: () => {}, write: work => work()});
  const from = macOf(source, 'sync-equal-source'), to = macOf(sync, 'sync-equal-restore');
  const messagesOf = id => {
    const find = dir => readdirSync(dir, {withFileTypes: true}).flatMap(entry => entry.isDirectory() ? find(path.join(dir, entry.name)) : entry.name === 'messages.jsonl' && dir.endsWith(`_${id}`) ? [path.join(dir, entry.name)] : []);
    return readFileSync(find(server.home)[0]);
  };
  const turnsOf = id => bindings.stateDb(0).$client.prepare('SELECT * FROM session_turns WHERE session_id = ? ORDER BY id').all(id).map(({id: _id, session_id: _session, turn_id, ...turn}) => ({...turn, turn: turn_id.replace(id, '')}));
  // Rows in every script, past a megabyte, with pictures (each sent apart and put back on restore).
  const texts = ['Grüße, señor', '日本語のテキスト', '🦉🦉 astral', 'lone \ud800 surrogate', 'quotes " and \\ and \n newlines', 'x'.repeat(300_000)];
  const rowsOf = count => {
    let offset = 0;
    return Array.from({length: count}, (_, at) => {
      const text = texts[at % texts.length];
      const msg = at % 5 === 4 ? {role: 'toolResult', toolCallId: `c${at}`, toolName: 'screenshot', content: [{type: 'text', text}, {type: 'image', mimeType: 'image/png', data: randomBytes(20_000 + at).toString('base64')}], isError: false, timestamp: at}
        : {role: at % 2 ? 'assistant' : 'user', content: [{type: 'text', text: `${at}: ${text}`}], timestamp: at};
      const row = {id: String(offset), msg};
      offset += Buffer.byteLength(`${JSON.stringify(msg)}\n`);
      return row;
    });
  };
  const id = 'sync-equal', oracle = 'sync-equal-oracle';
  source.chats.set(id, {session: {...chat(id, 'Equal', '').session, model: {}}, rows: rowsOf(23)});
  for (const [round, existing] of [[0, false], [1, true]]) {
    if (round) {
      const held = source.chats.get(id);
      held.session.title = 'Equal, again';
      held.rows = rowsOf(31);
    }
    await from.persist(0, id);
    await to.discover(0);
    // The store's own restore of the same chat, as the oracle: its transcript is every message's line, written whole.
    const sent = await source.snapshot(0, id);
    sync.restore(0, {version: 1, ...sent, session: {...sent.session, id: oracle}}, {existing});
    const whole = Buffer.from(sent.rows.map(row => `${JSON.stringify(row.msg)}\n`).join(''));
    assert.ok(messagesOf(id).equals(whole), `round ${round}: the restored transcript`);
    assert.ok(messagesOf(oracle).equals(whole), `round ${round}: the oracle's transcript`);
    assert.deepEqual(turnsOf(id), turnsOf(oracle), `round ${round}: the turn rows`);
    assert.equal(store.get(0, id).title, sent.session.title);
  }
});
