import assert from 'node:assert/strict';
import {mkdirSync, readFileSync, writeFileSync} from 'node:fs';
import {createServer} from 'node:http';
import {DatabaseSync} from 'node:sqlite';
import path from 'node:path';
import {after, mock, test} from 'node:test';
import {REPO, startTestDaemon} from './helpers.mjs';

const requests = [];
/** Extraction's reply room (stores/memoryCuration.mjs `EXTRACTION_TOKENS`), under the stand-in's own 16,000. */
const EXTRACTION_TOKENS = 8192;
let replyText = () => '';
const service = createServer((request, response) => {
  // Only the model call is the daemon's. Anything else on this port (a local tool scanning the Mac's listening ports sends
  // `GET /`) is answered 404 and never parsed, so it cannot throw outside the tests.
  if (request.method !== 'POST' || request.url !== '/v1/chat/completions') return void response.writeHead(404).end();
  let body = '';
  request.on('data', chunk => { body += chunk; });
  request.on('end', () => {
    const parsed = JSON.parse(body);
    requests.push(parsed);
    response.writeHead(200, {'content-type': 'text/event-stream'});
    const chunk = delta => response.write(`data: ${JSON.stringify({id: 'r', object: 'chat.completion.chunk', created: 0, model: parsed.model, choices: [delta]})}\n\n`);
    chunk({index: 0, delta: {role: 'assistant', content: replyText(parsed)}, finish_reason: null});
    chunk({index: 0, delta: {}, finish_reason: 'stop'});
    response.end('data: [DONE]\n\n');
  });
}).listen(0, '127.0.0.1');
await new Promise(resolve => service.once('listening', resolve));

const server = await startTestDaemon();
after(async () => { await server.close(); service.close(); });
const api = await server.running.api(), bindings = await api.bindings(), {daemon} = server.running;
const caller = api.core.createCallerFactory(api.router)({honoCtx: undefined, clientKind: undefined, remoteAddress: undefined});
mkdirSync(path.join(server.home, 'control/u/0'), {recursive: true});
writeFileSync(path.join(server.home, 'control/u/0/models.json'), JSON.stringify({providers: {stand: {baseUrl: `http://127.0.0.1:${service.address().port}/v1`, api: 'openai-completions', apiKey: 'stand-key',
  models: [{id: 'stand-model', name: 'Stand-in', reasoning: true, input: ['text'], contextWindow: 100000, maxTokens: 16000}]}}}));
bindings.settings(0).set('memory', memory => ({...memory, enabled: true}));
// Curation uses the account's default model (Settings › Memory, `auto`).
const STAND = {provider: 'stand', modelId: 'stand-model', thinkingLevel: 'medium', fastMode: false};
bindings.settings(0).set('defaultModel', () => STAND);
const Transcripts = (await import(path.join(REPO, 'vendor/aux-daemon/stores/transcripts.mjs'))).create(bindings);

/** The system prompt the provider received: the first message, as pi-ai's openai-completions sends it. */
const systemOf = call => {
  const [first] = call.messages ?? [];
  assert.ok(['system', 'developer'].includes(first?.role), `the request starts with the system prompt, not ${first?.role}`);
  return typeof first.content === 'string' ? first.content : first.content.map(part => part.text ?? '').join('');
};
const said = (role, text) => ({role, content: [{type: 'text', text}], timestamp: Date.now(), ...role === 'assistant' ? {api: 'openai-completions', provider: 'stand', model: 'stand-model', stopReason: 'stop', usage: {input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: {total: 0}}} : {}});
const chat = await caller.sessions.create({accountId: 0, title: 'Garden plans', model: STAND});
const stored = daemon.data.stateDb(0) && (await caller.sessions.get({accountId: 0, sessionId: chat.id}));
for (const message of [said('user', 'I am planting the raised beds this weekend. Basil goes beside the tomatoes, and the frost cloth lives in the shed by the fence.'),
  said('assistant', 'Good plan: basil beside the tomatoes helps both. Keep the frost cloth handy in the shed until the last frost has passed in mid May.')])
  await new Transcripts(0).append({id: chat.id, createdAt: new Date(stored.createdAt)}, message);

test('extraction: one call reads the short chat whole and adds to the day\'s page; the history has the entry', async () => {
  replyText = () => '<memory title="Garden">The user plants basil beside the tomatoes in the raised beds; the frost cloth is kept in the shed.</memory>';
  const entry = await caller.memory.rerunExtraction({accountId: 0, sessionId: chat.id});
  assert.equal(entry.type, 'extraction');
  assert.equal(entry.status, 'success');
  const [page] = entry.result.filesTouched;
  assert.match(page, /^episodic\/\d{4}-\d\d-\d\d\.md$/);
  const text = readFileSync(path.join(server.home, 'task/u/0/memory', page), 'utf8');
  assert.match(text, /## \d\d:\d\d — Garden\n\nThe user plants basil beside the tomatoes/);
  assert.match(text, new RegExp(`sessions.get\\("${chat.id}"\\)`));
  const call = requests.at(-1);
  assert.deepEqual([call.model, call.max_tokens ?? call.max_completion_tokens, call.reasoning_effort], ['stand-model', EXTRACTION_TOKENS, undefined],
    'room for every entry, at the model\'s own reasoning level');
  assert.doesNotMatch(systemOf(call), /Be conservative/, 'nothing tells the model to save less');
  assert.match(systemOf(call), /memory/i, 'extraction runs with its instructions');
  const history = await caller.memory.listHistory({accountId: 0, limit: 5});
  assert.equal((history.entries ?? history)[0].id, entry.id);
});

test('dreaming: forced, it plans over the new notes with the curator\'s cap, writes its entry and resets the state', async () => {
  replyText = () => '<summary>The garden note is filed; nothing else needed changing.</summary>';
  const before = requests.length;
  const entry = await caller.memory.runDreaming({accountId: 0, force: true});
  assert.equal(entry.type, 'dreaming');
  assert.equal(entry.status, 'success');
  assert.match(entry.result.summary, /garden note is filed/);
  const plan = requests.slice(before).at(-1);
  assert.equal(plan.max_tokens ?? plan.max_completion_tokens, 12000);
  assert.notEqual(plan.reasoning_effort, 'minimal', 'curation keeps the model\'s own reasoning level');
  assert.match(systemOf(plan), /memory/i, 'curation runs with its instructions');
  const state = await caller.memory.getDreamState({accountId: 0});
  assert.equal(state.sessionsSinceLastDream, 0);
  assert.ok(state.lastDreamAt > Date.now() - 60_000);
});

test('a model that cannot be resolved is a request the user can fix, not a failure', async () => {
  writeFileSync(path.join(server.home, 'control/u/0/memory-private/.dream-state.json'), '{}');
  bindings.settings(0).set('defaultModel', () => ({...STAND, provider: 'nobody', modelId: 'none'}));
  writeFileSync(path.join(server.home, 'task/u/0/memory/episodic/2000-01-01.md'), '# 2000-01-01\n\n- A note nobody has read.\n');
  await assert.rejects(caller.memory.runDreaming({accountId: 0, force: true}), error => error.code === 'BAD_REQUEST' && /No model is available to curate memory/.test(error.message));
});

/** The dream state file, read whole. The curation module rewrites it in place (`saveState`: a plain write, not a rename),
 * so a read that lands mid-write sees a torn file: wait for the write to finish and read again. */
async function dreamState() {
  const file = path.join(server.home, 'control/u/0/memory-private/.dream-state.json');
  for (let tries = 0; ; tries++) {
    try {
      return JSON.parse(readFileSync(file, 'utf8'));
    } catch (error) {
      if (!(error instanceof SyntaxError) || tries >= 50) throw error;
      await new Promise(resolve => setTimeout(resolve, 2));
    }
  }
}

// Needs start.ts to register memory's background starter (startMemoryWork); asked of the core thread.
const memoryStarted = /memory\/after-turn/.test(readFileSync(path.join(REPO, 'apps/daemon/src/start.ts'), 'utf8'));
test('after a turn: the chat is noted and counted once, and read once it has been quiet two minutes (no curation before its gate)', memoryStarted ? {} : {todo: 'start.ts does not start memory work yet'}, async () => {
  replyText = () => '<memory title="Pets">The user\'s cat is called Pickle and sleeps on the frost cloth.</memory>';
  bindings.settings(0).set('defaultModel', () => STAND);
  for (const message of [said('user', 'Also, my cat Pickle has decided the frost cloth in the shed is her bed now, so I will need a second one for the beds.'),
    said('assistant', 'Then a second frost cloth for the raised beds makes sense; Pickle can keep the old one in the shed.')])
    await new Transcripts(0).append({id: chat.id, createdAt: new Date(stored.createdAt)}, message);
  const turnId = 41, database = new DatabaseSync(daemon.data.paths.stateDb(0));
  database.prepare('INSERT INTO session_turns (id, session_id, user_message, token_usage, started_at, last_message_timestamp, jsonl_read_offset, jsonl_read_size) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .run(turnId, chat.id, '{}', '{}', Math.floor(Date.now() / 1000), Math.floor(Date.now() / 1000), 1234, 10);
  const before = requests.length, counted = (await dreamState()).sessionsSinceLastDream ?? 0;
  mock.timers.enable({apis: ['setTimeout']});
  try {
    await daemon.bus.emit('session:event', {accountId: 0, sessionId: chat.id, event: {type: 'agent_end'}});
    await daemon.bus.emit('session:event', {accountId: 0, sessionId: chat.id, event: {type: 'agent_end'}});
    assert.ok(chat.id in (await dreamState()).aux.pending, 'noted as unread');
    assert.equal((await dreamState()).sessionsSinceLastDream, counted + 1, 'counted once, however many turns end before it is read');
    assert.equal(requests.length, before, 'nothing is read while the chat may still go on');
    mock.timers.tick(120_000);
  } finally {
    mock.timers.reset();
  }
  for (let tries = 0; requests.length === before || chat.id in ((await dreamState()).aux.pending ?? {}); tries++) {
    assert.ok(tries < 200, 'the quiet chat was read');
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.equal(requests.length, before + 1, 'one extraction call; curation waits for its gate');
  const page = readFileSync(path.join(server.home, 'task/u/0/memory/episodic', `${new Date().toLocaleDateString('en-CA')}.md`), 'utf8');
  assert.match(page, /cat is called Pickle/);
  // The chat leaves the pending list before its history entry is appended: wait for the entry itself.
  const readEntry = () => readFileSync(path.join(server.home, 'control/u/0/memory-private/.history.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line))
    .findLast(record => record.type === 'extraction' && record.sessionId === chat.id && record.trigger === 'session_completed');
  let entry = readEntry();
  for (let tries = 0; !entry; tries++, entry = readEntry()) {
    assert.ok(tries < 300, 'the extraction\'s history entry was written');
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.deepEqual([entry.trigger, entry.sessionRunId], ['session_completed', turnId], 'the entry names the turn, so the backfill can link it');
  for (let tries = 0; !database.prepare('SELECT 1 FROM session_turn_memory_extractions WHERE session_id = ?').get(chat.id); tries++) {
    assert.ok(tries < 200, 'the link was written');
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  const link = database.prepare('SELECT session_turn_id, history_entry_id, jsonl_read_offset FROM session_turn_memory_extractions WHERE session_id = ?').get(chat.id);
  assert.deepEqual({...link}, {session_turn_id: turnId, history_entry_id: entry.id, jsonl_read_offset: 1234});
  database.close();
});

/** A chat that has a turn (over the 200 characters extraction needs), goes quiet and is read: its messages appended, the turn's end on the bus, two minutes passed. */
async function quietChat(title, user, assistant) {
  const made = await caller.sessions.create({accountId: 0, title, model: STAND}), row = await caller.sessions.get({accountId: 0, sessionId: made.id});
  for (const message of [said('user', user), said('assistant', assistant)]) await new Transcripts(0).append({id: made.id, createdAt: new Date(row.createdAt)}, message);
  mock.timers.enable({apis: ['setTimeout']});
  try {
    await daemon.bus.emit('session:event', {accountId: 0, sessionId: made.id, event: {type: 'agent_end'}});
    mock.timers.tick(120_000);
  } finally {
    mock.timers.reset();
  }
  for (let tries = 0; made.id in ((await dreamState()).aux?.pending ?? {}); tries++) {
    assert.ok(tries < 300, 'the quiet chat was read');
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  return made.id;
}
const curationsAfter = async (count, startedAfter) => {
  const passes = () => readFileSync(path.join(server.home, 'control/u/0/memory-private/.history.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line))
    .filter(record => record.type === 'dreaming' && record.trigger === 'session_completed' && record.startedAt >= startedAfter);
  for (let tries = 0; passes().length < count; tries++) {
    assert.ok(tries < 300, 'curation ran after the chat was read');
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  return passes();
};

test('the curation gate after a read chat: the Memory settings\' chat count or hours, either one opens it (services.md 5.5)', memoryStarted ? {} : {todo: 'start.ts does not start memory work yet'}, async () => {
  bindings.settings(0).set('defaultModel', () => STAND);
  replyText = parsed => (parsed.max_tokens ?? parsed.max_completion_tokens) === EXTRACTION_TOKENS
    ? '<memory title="Garden">The user waters the raised beds every morning before work.</memory>' : '<summary>Filed the watering note.</summary>';
  const started = new Date().toISOString();
  // By the count alone: one chat is enough, a day is far off.
  bindings.settings(0).set('memory', memory => ({...memory, dreamingMinSessions: 1, dreamingMinHours: 1000}));
  await quietChat('Watering', 'I water the raised beds every morning before work, about ten minutes each, and twice a day once July gets properly hot.',
    'A morning watering suits the beds; ten minutes each is plenty in spring, and a second evening round in the July heat keeps the tomatoes from splitting.');
  const [byCount] = await curationsAfter(1, started);
  assert.equal(byCount.status, 'success');
  // By the hours alone: the count is out of reach, but no time is required since the last pass.
  bindings.settings(0).set('memory', memory => ({...memory, dreamingMinSessions: 1000, dreamingMinHours: 0}));
  replyText = parsed => (parsed.max_tokens ?? parsed.max_completion_tokens) === EXTRACTION_TOKENS
    ? '<memory title="Garden">The user mulches the tomatoes in June.</memory>' : '<summary>Filed the mulching note.</summary>';
  await quietChat('Mulch', 'The tomatoes get mulched in June once the soil has warmed up properly, with straw from the farm shop on Mill Lane.',
    'Mulching in June once the soil is warm keeps the moisture in, and straw is a good choice: it breaks down slowly and keeps the fruit off the soil.');
  assert.equal((await curationsAfter(2, started)).length, 2);
  bindings.settings(0).set('memory', memory => ({...memory, dreamingMinSessions: 5, dreamingMinHours: 24}));
});

test('the setup conversation is never read for memory: its turn ends and it is not noted (services.md 5)', async () => {
  const made = await caller.sessions.create({accountId: 0, title: 'Setup', model: STAND}), database = new DatabaseSync(daemon.data.paths.stateDb(0));
  database.prepare('UPDATE sessions SET "trigger" = ? WHERE id = ?').run(JSON.stringify({type: 'onboarding'}), made.id);
  database.close();
  const counted = (await dreamState()).sessionsSinceLastDream ?? 0;
  await daemon.bus.emit('session:event', {accountId: 0, sessionId: made.id, event: {type: 'agent_end'}});
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.ok(!(made.id in ((await dreamState()).aux?.pending ?? {})), 'not noted');
  assert.equal((await dreamState()).sessionsSinceLastDream ?? 0, counted, 'not counted');
});
