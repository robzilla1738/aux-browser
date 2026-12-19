import assert from 'node:assert/strict';
import {mkdir, writeFile} from 'node:fs/promises';
import path from 'node:path';
import {after, test} from 'node:test';
import {seedLongChat} from './long-chat-fixture.mjs';
import {REPO, startTestDaemon} from './helpers.mjs';
import {MODEL, TOOLS, call, reply, scripted, text, usage} from './engine-fixtures.mjs';

const server = await startTestDaemon();
after(() => server.close());
const api = await server.running.api(), bindings = await api.bindings(), {daemon} = server.running;
const engine = await server.bundle.loadEngine(), orm = await server.bundle.loadOrm(), {turns, chats, state} = orm;
const Transcripts = (await import(path.join(REPO, 'vendor/aux-daemon/stores/transcripts.mjs'))).create(bindings), transcripts = new Transcripts(0);
const withoutIds = list => list.map(({id, ...rest}) => rest);

test('an existing chat can transfer history across a named connection only with consent for its current provider', async () => {
  const caller = api.core.createCallerFactory(api.router)({honoCtx: undefined, clientKind: undefined});
  const database = daemon.data.stateDb(0);
  const named = {provider: 'openai-codex-login-112233aabbcc', modelId: 'gpt-5.5', thinkingLevel: 'off', fastMode: false};
  const alternate = {...named, provider: 'openai-codex'};
  const row = await caller.sessions.create({accountId: 0, model: named});
  const at = Date.now();
  turns.updateOpenSessionTurnForNewMessage(database, row.id,
    {id: '0', jsonlReadSize: 42, msg: {role: 'turn-lifecycle', event: 'started', turnId: 'consent-turn', timestamp: at}});
  const scope = {accountId: 0, sessionId: row.id};
  const update = fields => caller.sessions.update({...scope, ...fields});
  await assert.rejects(update({model: alternate}), /Confirm sending the chat history/);
  await assert.rejects(update({model: alternate, historyTransferFrom: alternate.provider}), /provider changed/);
  assert.equal((await caller.sessions.get(scope)).model.provider, named.provider);
  await update({status: 'running'});
  await assert.rejects(update({model: alternate, historyTransferFrom: named.provider}), /Finish the current turn/);
  await update({status: 'idle'});
  await update({model: alternate, historyTransferFrom: named.provider});
  assert.equal((await caller.sessions.get(scope)).model.provider, alternate.provider);
  await caller.sessions.delete(scope);
});

test('a bounded transcript suffix keeps only complete UTF-8 lines and their original offsets', async () => {
  const chat = {id: 'chatstore-recent-transcript', createdAt: new Date(2026, 0, 2)};
  assert.deepEqual(await transcripts.recentRows(chat, 64), {rows: [], truncated: false});
  transcripts.append(chat, {role: 'toolResult', content: '🦉'.repeat(20000)});
  transcripts.append(chat, {role: 'assistant', content: 'Ahoj, světe'});
  transcripts.append(chat, {role: 'user', content: 'Next'});
  const rows = await transcripts.listRows(chat);
  assert.deepEqual(await transcripts.recentRows(chat, rows[1].jsonlReadSize + rows[2].jsonlReadSize), {rows: rows.slice(1), truncated: true});
  assert.deepEqual(await transcripts.recentRows(chat, rows[1].jsonlReadSize + rows[2].jsonlReadSize + 2), {rows: rows.slice(1), truncated: true});
  assert.deepEqual(await transcripts.recentRows(chat, 1), {rows: [], truncated: true});
  assert.deepEqual(await transcripts.recentRows(chat, 100000), {rows, truncated: false});
});

test('a chat written through state.db: rows first, then its record and its turns, the same as a rebuild', async () => {
  const database = daemon.data.stateDb(0), chat = {id: 'chatstore000001', createdAt: new Date(2026, 0, 2)};
  database.insert(state.SessionTable).values({id: chat.id, cwd: '/tmp', createdAt: chat.createdAt}).run();
  const store = chats.createStateChatStore({database, sessionId: chat.id, append: message => transcripts.append(chat, message)});
  const replies = [reply([text('I will look it up.'), call('c1', 'fixture_lookup', {name: 'note'})], 'toolUse'), reply([text('The note says hello.')]), reply([text('Four.')])];
  for (const answer of replies) answer.usage = usage(10, 5);
  const session = new engine.ChatSession({model: MODEL, systemPrompt: () => 'You are Aux.', tools: TOOLS, streamFn: scripted({advance() {}}, replies), store, sleep: async () => {}});
  await session.prompt({role: 'user', content: [{type: 'text', text: 'Look up the note.'}], timestamp: Date.now()});
  await session.prompt({role: 'user', content: [{type: 'text', text: 'What is two plus two?'}], timestamp: Date.now()});

  const rows = await transcripts.listRows(chat), record = database.select().from(state.SessionTable).get();
  assert.deepEqual(rows.map(row => row.msg.role === 'turn-lifecycle' ? row.msg.event : row.msg.role),
    ['started', 'user', 'assistant', 'toolResult', 'assistant', 'finished', 'started', 'user', 'assistant', 'finished']);
  assert.deepEqual([record.status, record.transcriptRevision, record.queuedMessages, record.suspension], ['idle', rows.length, [], null]);
  const stored = database.select().from(state.SessionTurnTable).orderBy(state.SessionTurnTable.id).all();
  assert.deepEqual(stored.map(turn => [turn.turnId, !!turn.finishedAt, turn.hasBody, turn.userMessage.map(part => part.content[0].text), turn.finalAssistantMessage[0].content[0].text]), [
    [rows[0].msg.turnId, true, true, ['Look up the note.'], 'The note says hello.'],
    [rows[6].msg.turnId, true, false, ['What is two plus two?'], 'Four.'],
  ]);
  // A turn covers its rows exactly: from its started row to the end of its finished row.
  assert.deepEqual(stored.map(turn => [turn.jsonlReadOffset, turn.jsonlReadOffset + turn.jsonlReadSize]),
    [[Number(rows[0].id), Number(rows[5].id) + rows[5].jsonlReadSize], [Number(rows[6].id), Number(rows[9].id) + rows[9].jsonlReadSize]]);
  // Every row of the turn counts, its own started row included (6.3: the row that opens a turn is then applied).
  assert.deepEqual(stored.map(turn => turn.bodyVersion), [6, 4]);
  // Kept row by row, the projection is what a rebuild from the whole transcript makes.
  const roundTrip = list => list.map(turn => JSON.parse(JSON.stringify({...turn, startedAt: Math.floor(turn.startedAt / 1000), lastMessageTimestamp: Math.floor(turn.lastMessageTimestamp / 1000), finishedAt: Math.floor(turn.finishedAt / 1000)})));
  assert.deepEqual(roundTrip(withoutIds(stored)), roundTrip(turns.buildSessionTurnInserts(chat.id, rows)));
});

test('rows from elsewhere are appended at once: the turns are the whole transcript\'s, files changed kept, no message said, the revision moved and open pages told', async () => {
  const caller = api.core.createCallerFactory(api.router)({honoCtx: undefined, clientKind: undefined});
  const sessions = daemon.lifecycle.sessions, database = daemon.data.stateDb(0);
  const {id} = await caller.sessions.create({accountId: 0, model: {provider: 'anthropic', modelId: 'claude-sonnet-5', thinkingLevel: 'off', fastMode: false}});
  const said = (role, words, at) => role === 'user' ? {role, content: words, timestamp: at} : {role, content: [{type: 'text', text: words}], timestamp: at, stopReason: 'stop'};
  await sessions.appendMessages(0, id, [['user', 'Fix the build'], ['assistant', 'Fixed.'], ['user', 'Ship it'], ['assistant', 'Shipped.']].map(([role, words], at) => said(role, words, Date.UTC(2026, 11, 1, 9, 0, at))));
  const turnsOf = () => database.select().from(state.SessionTurnTable).orderBy(state.SessionTurnTable.id).all().filter(turn => turn.sessionId === id);
  const first = turnsOf()[0];
  const changed = [{type: 'created', path: 'build.sh'}];
  database.$client.prepare('UPDATE session_turns SET files_changed = ? WHERE id = ?').run(JSON.stringify(changed), first.id);
  const revision = sessions.get(0, id).transcriptRevision, heard = [], told = [], overview = sessions.listTurnOverviews(0, id);
  const offs = [daemon.bus.on('message:added', ({data}) => data?.sessionId === id && heard.push(data)),
    daemon.bus.on('session:transcript-changed', ({data}) => data?.sessionId === id && told.push(data))];
  try {
    const appended = await sessions.appendMessages(0, id, [said('user', 'Add docs', Date.UTC(2026, 11, 1, 9, 1)), said('assistant', 'Added.', Date.UTC(2026, 11, 1, 9, 2)), {role: 'compaction', summary: 'So far', firstKeptEntryId: '0', tokensBefore: 10, timestamp: Date.UTC(2026, 11, 1, 9, 3)}]);
    const rows = await transcripts.listRows(sessions.get(0, id));
    assert.deepEqual(appended.map(row => [row.id, row.jsonlReadSize]), rows.slice(4).map(row => [row.id, row.jsonlReadSize]));
    assert.deepEqual([heard.length, told, sessions.get(0, id).transcriptRevision, sessions.get(0, id).latestCompactionMessageOffset],
      [0, [{accountId: 0, sessionId: id}], revision + 1, Number(rows[6].id)]);
    // The turns were rebuilt under new ordinals: a Turn overview read before is refused, as after a rewrite, and read again.
    assert.equal(overview.transcriptRevision, revision);
    await assert.rejects(sessions.listTurnMessages(0, id, first.turnId, overview.transcriptRevision), /Transcript changed/);
    assert.equal((await sessions.listTurnMessages(0, id, first.turnId, revision + 1)).messages.length, 2);
    const stored = turnsOf();
    const rebuilt = turns.buildSessionTurnInserts(id, rows).map(turn => turn.turnId === first.turnId ? {...turn, filesChanged: changed} : turn);
    // Times are kept to the second.
    const seconds = at => at ? Math.floor(at / 1000) : null;
    const roundTrip = list => list.map(({id: _id, ...turn}) => JSON.parse(JSON.stringify({...turn, startedAt: seconds(turn.startedAt), lastMessageTimestamp: seconds(turn.lastMessageTimestamp), finishedAt: seconds(turn.finishedAt)})));
    assert.equal(stored.length, 3);
    assert.deepEqual(roundTrip(stored), roundTrip(rebuilt));
  } finally {
    for (const off of offs) off();
    await caller.sessions.delete({accountId: 0, sessionId: id});
  }
});

test('the projection\'s rules: steering, final-started and resumed, an abort, trailing system messages, a legacy transcript', () => {
  let offset = 0;
  const row = msg => { const line = `${JSON.stringify(msg)}\n`, made = {id: String(offset), jsonlReadSize: Buffer.byteLength(line), msg}; offset += made.jsonlReadSize; return made; };
  const user = (text, extra = {}) => ({role: 'user', content: [{type: 'text', text}], timestamp: 1000, ...extra});
  const assistant = (content, stopReason = 'stop', extra = {}) => ({role: 'assistant', content, stopReason, usage: usage(3, 2), timestamp: 2000, ...extra});
  const lifecycle = event => ({role: 'turn-lifecycle', event, turnId: 't1', timestamp: 1500});
  const rows = [row(lifecycle('started')), row({role: 'user-message-metadata', attachments: [], timestamp: 1000}), row(user('Go')), row(lifecycle('final-started')),
    row({role: 'steering', id: 's1', content: [{type: 'text', text: 'Faster'}], timestamp: 1600}), row(user('Faster', {metadata: {steer: true}})),
    row(assistant([{type: 'text', text: 'Partial'}, {type: 'text', text: ''}], 'aborted', {completedAt: 9000})), row(lifecycle('finished')), row({role: 'system-message', content: 'A note', timestamp: 9500}), row(user('Ignored after finish'))];
  const [turn] = turns.buildSessionTurnInserts('chat', rows);
  assert.deepEqual(turn.userMessage.map(message => message.role), ['user-message-metadata', 'user']);
  assert.deepEqual([turn.steeringMessages.length, turn.finalStartedAt, turn.abortReason, turn.abortedAt.getTime(), turn.lastMessageTimestamp.getTime()], [1, null, {kind: 'aborted-by-user'}, 9000, 9000]);
  assert.deepEqual([turn.finalAssistantMessage[0].content, turn.tokenUsage.totalTokens, turn.trailingMessages.map(message => message.content), turn.hasBody], [[{type: 'text', text: 'Partial'}], 5, ['A note'], false]);
  // Before lifecycle rows: a turn per input, closed when the next begins if it had a reply; the last stays open, as today.
  offset = 0;
  const legacy = turns.buildSessionTurnInserts('old', [row(user('One')), row(assistant([{type: 'text', text: 'A'}])), row(user('Two')), row(assistant([{type: 'toolCall', id: 'x', name: 'n', arguments: {}}], 'error', {errorMessage: 'boom'}))]);
  assert.deepEqual(legacy.map(item => [item.turnId, !!item.finishedAt, item.abortReason, item.hasBody, item.finalAssistantMessage[0].content]),
    [['legacy:old:0', true, null, false, [{type: 'text', text: 'A'}]], [`legacy:old:${legacy[1].jsonlReadOffset}`, false, {kind: 'error', error: 'boom'}, true, []]]);
  // Read back: wrong JSON types become their empty values, a broken usage zeros, a string reason an error.
  const normal = turns.normalizeSessionTurnProjection({userMessage: 'x', finalAssistantMessage: {}, filesChanged: null, tokenUsage: {input: '1'}, abortReason: 'killed', steeringMessages: 3, trailingMessages: undefined});
  assert.deepEqual(normal, {userMessage: [], finalAssistantMessage: null, filesChanged: [], tokenUsage: turns.zeroUsage(), abortReason: {kind: 'error', error: 'killed'}, steeringMessages: [], trailingMessages: []});
  for (const [name, count] of [['buildSessionTurnInserts', 2], ['normalizeSessionTurnProjection', 1], ['updateOpenSessionTurnForNewMessage', 3]]) assert.equal(turns[name].length, count, name);
});

test('loading a chat: from the latest compaction, the kept rows after the summary; the queues minus what the context holds', () => {
  const rows = ['a', 'b', 'c'].map((text, index) => ({id: String(index * 10), msg: {role: 'user', content: text, timestamp: index}}));
  const compacted = [...rows, {id: '30', msg: {role: 'compaction', summary: 'S', firstKeptEntryId: '10', timestamp: 3}}, {id: '40', msg: {role: 'user', content: 'd', timestamp: 4}}];
  assert.deepEqual(chats.chatContext(compacted).map(message => message.summary ?? message.content), ['S', 'b', 'c', 'd']);
  assert.deepEqual(chats.chatContext([...rows, {id: '30', msg: {role: 'compaction', summary: 'S', firstKeptMessageTimestamp: 2, timestamp: 3}}]).map(message => message.summary ?? message.content), ['S', 'c']);
  assert.throws(() => chats.chatContext([...rows, {id: '30', msg: {role: 'compaction', summary: 'S', firstKeptEntryId: '99'}}]), /does not have/);
  assert.deepEqual(chats.chatContext(rows).length, 3);
  const context = [{role: 'user', content: 'b', timestamp: 1}, {role: 'user', content: 'x', metadata: {steeringMessageId: 'm1'}, timestamp: 9}];
  const restored = chats.restoredQueues(context, {queuedMessages: [{role: 'user', content: 'b', timestamp: 1}, {role: 'user', content: 'new', timestamp: 5}],
    steeringMessages: [{role: 'user', content: 'other text', metadata: {steeringMessageId: 'm1'}}, {role: 'user', content: 'y', metadata: {steeringMessageId: 'm2'}}]});
  assert.deepEqual([restored.queuedMessages.map(message => message.content), restored.steeringMessages.map(message => message.content)], [['new'], ['y']]);
  assert.deepEqual(chats.restoredQueues([], {queuedMessages: 'broken'}).queuedMessages, []);
});

test('desktop transcript pages read legacy UTF-8 rows by byte offset across appends and reject a stale rewrite cursor', async () => {
  const session = daemon.lifecycle.sessions.insert(0, {id: 'desktop-transcript-pages'});
  for (let index = 0; index < 120; index++) transcripts.append(session, {role: 'user', timestamp: index, content: 'Older 🦉'.repeat(800)});
  const full = await transcripts.listRows(session);
  const input = {accountId: 0, sessionId: session.id};
  const page = async cursor => {
    const result = await server.authorized('GET', '/trpc/sessions.transcriptPage?input=' + encodeURIComponent(JSON.stringify({...input, cursor})));
    assert.equal(result.status, 200);
    return result.body.result.data;
  };
  const recent = await page();
  assert.ok(recent.nextBefore > 0 && recent.rows.length < full.length);
  assert.ok(Buffer.byteLength(JSON.stringify(recent)) < 200 * 1024, 'ordinary pages stay near the JSONL byte budget including the wire envelope');
  assert.deepEqual(recent.runs, [], 'legacy history does not need a turn index');
  transcripts.append(session, {role: 'user', timestamp: 121, content: 'Live append'});
  const all = [...recent.rows];
  let before = recent.nextBefore;
  while (before !== undefined) {
    const next = await page({before, generation: recent.generation});
    all.unshift(...next.rows);
    before = next.nextBefore;
  }
  assert.deepEqual(all, full.map(({id, msg}) => ({id, msg})));
  assert.equal((await page()).rows.at(-1).id, String(Number(full.at(-1).id) + full.at(-1).jsonlReadSize));
  await daemon.lifecycle.sessions.clearMessages(0, session.id);
  assert.deepEqual(await page({before: recent.nextBefore, generation: recent.generation}), {changed: true});
  assert.deepEqual((await page()).rows, []);
});

test('one indivisible legacy row larger than the byte budget stays whole', async () => {
  const chat = {id: 'chatstore-large-record', createdAt: new Date(2026, 0, 2)};
  transcripts.append(chat, {role: 'user', content: 'Earlier'});
  transcripts.append(chat, {role: 'toolResult', content: '🦉'.repeat(100000)});
  const rows = await transcripts.listRows(chat);
  const {identity, ...page} = await transcripts.pageRows(chat, {maxBytes: 192 * 1024});
  assert.equal(identity, transcripts.identity(chat));
  assert.deepEqual(page, {rows: [rows[1]], nextBefore: Number(rows[1].id)});
  assert.deepEqual((await transcripts.pageRows(chat, {before: page.nextBefore, maxBytes: 192 * 1024})).rows, rows.slice(0, 1));
});

test('transcript pages hold whole turns: one exchange with a large tool output is one page, the latest 20 turns are whole whatever their size, and a turn never splits from its attachments', async () => {
  const input = sessionId => ({accountId: 0, sessionId});
  const page = async (sessionId, cursor) => (await server.authorized('GET', '/trpc/sessions.transcriptPage?input=' + encodeURIComponent(JSON.stringify({...input(sessionId), cursor})))).body.result.data;
  const big = '🦉'.repeat(100_000);
  // One exchange: the question, a tool's 400 KB output, the answer.
  const one = daemon.lifecycle.sessions.insert(0, {id: 'transcript-one-exchange'});
  transcripts.append(one, {role: 'user-message-metadata', attachments: [{id: 'f', type: 'file', name: 'a.txt'}], timestamp: 0});
  transcripts.append(one, {role: 'user', content: 'Read it', timestamp: 1});
  transcripts.append(one, {role: 'assistant', content: [{type: 'toolCall', id: 'c', name: 'read_file', arguments: {}}], timestamp: 2});
  transcripts.append(one, {role: 'toolResult', toolCallId: 'c', content: [{type: 'text', text: big}], timestamp: 3});
  transcripts.append(one, {role: 'toolResult', toolCallId: 'c', content: [{type: 'text', text: big}], timestamp: 4});
  transcripts.append(one, {role: 'assistant', content: [{type: 'text', text: 'Done.'}], timestamp: 5});
  const whole = await page(one.id);
  assert.equal(whole.rows.length, 6);
  assert.equal(whole.nextBefore, undefined, 'no "Load earlier messages"');
  // 30 turns of about 30 KB: the first page is the latest 20, whole, past the 192 KB budget; the next starts at a turn.
  const many = daemon.lifecycle.sessions.insert(0, {id: 'transcript-many-turns'});
  for (let turn = 0; turn < 30; turn++) {
    transcripts.append(many, {role: 'user-message-metadata', attachments: [], timestamp: turn * 3});
    transcripts.append(many, {role: 'user', content: `Turn ${turn}`, timestamp: turn * 3 + 1});
    transcripts.append(many, {role: 'assistant', content: [{type: 'text', text: 'x'.repeat(30_000)}], timestamp: turn * 3 + 2});
  }
  const recent = await page(many.id);
  assert.deepEqual([recent.rows.length, recent.rows[0].msg.role, recent.rows[1].msg.content], [60, 'user-message-metadata', 'Turn 10']);
  const older = await page(many.id, {before: recent.nextBefore, generation: recent.generation});
  assert.equal(older.rows[0].msg.role, 'user-message-metadata');
  assert.equal(older.rows.at(-1).msg.role, 'assistant');
});

test('a page without tool output leaves finished turns\' tool text for toolOutput, keeps what a folded turn shows and the newest turn whole; after reads only what was appended', async () => {
  const chat = daemon.lifecycle.sessions.insert(0, {id: 'transcript-folded-output'});
  const call = (turn, id, name, result = {}) => [
    {role: 'assistant', content: [{type: 'toolCall', id, name, arguments: {}}], timestamp: turn * 10 + 1},
    {role: 'toolResult', toolCallId: id, toolName: name, isError: false, content: [{type: 'text', text: `${name} output ${turn}`}], timestamp: turn * 10 + 2, ...result}];
  for (let turn = 0; turn < 3; turn++) for (const message of [
    {role: 'user', content: `Turn ${turn}`, timestamp: turn * 10},
    ...call(turn, `read${turn}`, 'read_file', {content: [{type: 'text', text: 'file'}, {type: 'image', data: 'AA==', mimeType: 'image/png'}]}),
    ...call(turn, `fail${turn}`, 'bash', {isError: true}),
    ...call(turn, `ask${turn}`, 'ask_user_question'),
    ...call(turn, `shell${turn}`, 'bash', {details: {exitCode: 0}}),
    {role: 'assistant', content: [{type: 'text', text: 'Done.'}], timestamp: turn * 10 + 9}]) transcripts.append(chat, message);
  const query = async (procedure, input) => (await server.authorized('GET', `/trpc/sessions.${procedure}?input=` + encodeURIComponent(JSON.stringify({accountId: 0, sessionId: chat.id, ...input})))).body.result.data;
  const whole = await query('transcriptPage', {}), lean = await query('transcriptPage', {withoutToolOutput: true});
  const results = page => page.rows.filter(row => row.msg.role === 'toolResult');
  assert.deepEqual(lean.rows.map(row => row.id), whole.rows.map(row => row.id));
  assert.equal(lean.generation, whole.generation);
  // The finished turns: a read keeps its picture, a successful shell keeps its exit in details; an error and a question stay whole.
  assert.deepEqual(results(lean).slice(0, 8).map(row => [row.msg.toolCallId, row.msg.content.map(block => block.type), row.msg.outputOmitted ?? false]), [
    ['read0', ['image'], true], ['fail0', ['text'], false], ['ask0', ['text'], false], ['shell0', [], true],
    ['read1', ['image'], true], ['fail1', ['text'], false], ['ask1', ['text'], false], ['shell1', [], true]]);
  // The newest turn, which may still be running, is whole.
  assert.deepEqual(results(lean).slice(8), results(whole).slice(8));
  // Opening a folded turn reads its tool output whole, in the generation it was paged in.
  const omitted = results(lean).filter(row => row.msg.outputOmitted).map(row => row.id);
  assert.deepEqual((await query('toolOutput', {ids: omitted, generation: lean.generation})).rows, results(whole).filter(row => omitted.includes(row.id)));
  assert.deepEqual(await query('toolOutput', {ids: omitted, generation: 'another:-'}), {changed: true});
  // After a run: only the rows appended after the page's last one, with their runs.
  transcripts.append(chat, {role: 'user', content: 'Turn 3', timestamp: 30});
  transcripts.append(chat, {role: 'assistant', content: [{type: 'text', text: 'Again.'}], timestamp: 31});
  const tail = await query('transcriptPage', {after: {id: whole.rows.at(-1).id, generation: whole.generation}});
  assert.deepEqual(tail.rows.map(row => row.msg.content), ['Turn 3', [{type: 'text', text: 'Again.'}]]);
  assert.equal(tail.generation, whole.generation);
  assert.equal(tail.nextBefore, undefined);
  // A row id no line starts at, or another generation, is a changed transcript.
  assert.deepEqual(await query('transcriptPage', {after: {id: String(Number(whole.rows.at(-1).id) + 1), generation: whole.generation}}), {changed: true});
  assert.deepEqual(await query('transcriptPage', {after: {id: whole.rows.at(-1).id, generation: 'another:-'}}), {changed: true});
});

test('a stretch of unreadable lines longer than a page never hides the turns before it', async () => {
  const {appendFileSync} = await import('node:fs');
  const chat = {id: 'transcript-corrupt-stretch', createdAt: new Date(2026, 0, 4)};
  transcripts.append(chat, {role: 'user', content: 'Before', timestamp: 1});
  transcripts.append(chat, {role: 'assistant', content: [{type: 'text', text: 'Earlier answer'}], timestamp: 2});
  const {sessionMessagesJsonlPath, resolveSessionMessageDir} = bindings.stores.transcripts;
  appendFileSync(sessionMessagesJsonlPath(resolveSessionMessageDir(0, chat)), `${'{not json'.repeat(40)}\n`.repeat(1000));
  // The newest page is all unreadable: it is read past to the turn before it.
  const page = await transcripts.pageTurns(chat, {minTurns: 1, maxBytes: 64 * 1024, ceilingBytes: 16 * 1024 * 1024});
  assert.deepEqual(page.rows.map(row => row.msg.role), ['user', 'assistant']);
});

test('a settled native Codex image remains in the turn overview and can be reread after reconnect', async () => {
  const {openLocal} = await server.bundle.loadSync();
  const caller = api.core.createCallerFactory(api.router)({honoCtx: undefined, clientKind: undefined});
  const original = await caller.sessions.create({accountId: 0}), other = await caller.sessions.create({accountId: 0});
  const bytes = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jio4AAAAASUVORK5CYII=', 'base64');
  const image = {path: 'artifacts/codex-image-112233aabbccddee.png', mimeType: 'image/png', bytes: bytes.length};
  const taskRoot = daemon.data.paths.accountTaskRoot(0);
  for (const session of [original, other]) {
    const file = path.join(taskRoot, 'sessions', session.id, image.path);
    await mkdir(path.dirname(file), {recursive: true});
    await writeFile(file, bytes);
  }
  const timestamp = Date.now(), id = 'native-codex-image', lifecycle = event => ({role: 'turn-lifecycle', event, turnId: id, timestamp});
  const received = {role: 'toolResult', toolName: 'generate_image', toolCallId: 'cli_image', timestamp, isError: false,
    content: [{type: 'text', text: 'Saved image.'}], details: {providerName: 'Codex', images: [image], cwd: '/local/path'}};
  const store = chats.createStateChatStore({database: daemon.data.stateDb(0), sessionId: original.id, append: message => transcripts.append(original, message)});
  for (const message of [lifecycle('started'), {role: 'user', content: [{type: 'text', text: 'Draw a tile'}], timestamp},
    {role: 'assistant', content: [{type: 'text', text: 'Here it is.'}], timestamp}, lifecycle('finished'), received]) {
    store.appendMessage(message);
  }
  const params = {accountId: 0, sessionId: original.id};
  const page = await caller.sessions.turns.list(params);
  assert.equal(page.turns[0].finalMessage[0].content[0].text, 'Here it is.');
  assert.deepEqual(page.turns[0].imageResults[0].details, {providerName: 'Codex', images: [image]});
  assert.deepEqual(page.turns[0].trailingMessages, []);
  const expanded = await caller.sessions.turns.messages({...params, turnId: id, revision: page.transcriptRevision});
  assert.deepEqual(expanded.messages.at(-1).details.images, [image]);

  const read = async session => {
    const socket = openLocal(daemon, 0, `/sessions/${session.id}/files`, bindings);
    return new Promise((resolve, reject) => {
      const frames = [], timeout = setTimeout(() => { socket.close(); reject(Error('File did not finish')); }, 5000);
      socket.onMessage(frame => {
        const result = JSON.parse(frame);
        if (result.op === 'ready') socket.send(JSON.stringify({op: 'get', id: 'read', path: image.path}));
        if (result.op === 'chunk') frames.push(Buffer.from(result.data, 'base64'));
        if (result.op === 'end' || result.op === 'error') {
          clearTimeout(timeout);
          socket.close();
          resolve(result.op === 'end' ? Buffer.concat(frames) : undefined);
        }
      });
    });
  };
  assert.deepEqual(await read(original), bytes);
  assert.equal(await read(other), undefined);
  // A chat retained on an earlier Mac can still read its receipt from persisted tool activity.
  daemon.data.stateDb(0).update(state.SessionTurnTable).set({trailingMessages: []})
    .where(orm.operators.eq(state.SessionTurnTable.sessionId, original.id)).run();
  assert.deepEqual(await read(original), bytes);
});

test('the portable reply pages complete text without exposing old turns or tool output', async () => {
  const caller = api.core.createCallerFactory(api.router)({honoCtx: undefined, clientKind: undefined});
  const session = await caller.sessions.create({accountId: 0});
  const database = daemon.data.stateDb(0);
  const store = chats.createStateChatStore({database, sessionId: session.id, append: message => transcripts.append(session, message)});
  const timestamp = Date.now();
  const lifecycle = (turnId, event) => ({role: 'turn-lifecycle', event, turnId, timestamp});
  const reply = `${'x'.repeat(255_999)}🦉end`;
  for (const message of [
    lifecycle('older', 'started'),
    {role: 'user', content: 'older ask', timestamp},
    {role: 'assistant', content: 'x'.repeat(6 * 1024 * 1024), timestamp},
    lifecycle('older', 'finished'),
    lifecycle('newer', 'started'),
    {role: 'user', content: 'latest ask', timestamp},
    {role: 'toolResult', toolName: 'fixture', toolCallId: 'hidden-output', content: [{type: 'text', text: 'Hidden tool row'}], timestamp},
    {role: 'assistant', content: [{type: 'text', text: reply}, {type: 'text', text: ' and another block'}], timestamp},
    lifecycle('newer', 'finished'),
  ]) store.appendMessage(message);
  const params = {accountId: 0, sessionId: session.id, limit: 1, replyOffset: 0};
  const first = await caller.sessions.turns.list(params);
  assert.equal(first.turnId, 'newer');
  assert.equal(first.finished, true);
  assert.equal(first.nextReplyOffset, 255_999, 'an offset must not bisect a surrogate pair');
  const second = await caller.sessions.turns.list({...params, replyOffset: first.nextReplyOffset});
  assert.equal(first.reply + second.reply, `${reply} and another block`);
  assert.equal(second.revision, first.revision);
  assert.equal(second.nextReplyOffset, undefined);
  assert.doesNotMatch(JSON.stringify(second), /latest ask|Hidden tool row|older/);
});

test('settled phone overviews retain compact tool activity on current and older transcripts', async () => {
  const caller = api.core.createCallerFactory(api.router)({honoCtx: undefined, clientKind: undefined});
  const session = await caller.sessions.create({accountId: 0});
  const database = daemon.data.stateDb(0);
  const store = chats.createStateChatStore({database, sessionId: session.id, append: message => transcripts.append(session, message)});
  const timestamp = Date.now(), turnId = 'remote-activity', lifecycle = event => ({role: 'turn-lifecycle', event, turnId, timestamp});
  for (const message of [
    lifecycle('started'),
    {role: 'user', content: [{type: 'text', text: 'Check the source'}], timestamp},
    {role: 'assistant', content: [{type: 'toolCall', id: 'search', name: 'websearch', arguments: {query: 'aux'}}], timestamp},
    {role: 'toolResult', toolName: 'websearch', toolCallId: 'search', isError: false, timestamp,
      content: [{type: 'text', text: JSON.stringify({results: [{source_id: 'source-1', url: 'https://example.invalid/source', title: 'Source'}]})}]},
    {role: 'assistant', content: [{type: 'toolCall', id: 'app', name: 'check', arguments: {query: 'aux'}}], timestamp},
    {role: 'toolResult', toolName: 'check', toolCallId: 'app', isError: false, timestamp,
      details: {mcpApp: {server: 'fixture', title: 'Check', tool: 'check', origin: 'fixture', resource: 'ui://check', result: {content: [{type: 'text', text: 'OK'}]}}}},
    {role: 'assistant', content: [{type: 'text', text: '<citation refs="source-1">See this</citation>'}], stopReason: 'error', errorMessage: 'Connection lost', timestamp},
    lifecycle('finished'),
  ]) store.appendMessage(message);
  const params = {accountId: 0, sessionId: session.id};
  const ordinary = await caller.sessions.turns.list(params);
  assert.equal(ordinary.turns[0].activityMessages, undefined);
  const withActivity = async () => (await caller.sessions.turns.list({...params, includeActivity: true})).turns[0];
  const current = await withActivity();
  const [searchCall, source, appCall, app] = current.activityMessages;
  assert.equal(searchCall.content[0].id, 'search');
  assert.deepEqual(source.details.sources, [{id: 'source-1', url: 'https://example.invalid/source', title: 'Source'}]);
  assert.equal(appCall.content[0].id, 'app');
  assert.deepEqual(app.details.mcpApp, {server: 'fixture', title: 'Check', result: {content: [{type: 'text', text: 'OK'}]}});
  assert.equal(current.error, 'Connection lost');
  const where = orm.operators.eq(state.SessionTurnTable.sessionId, session.id);
  database.update(state.SessionTurnTable).set({activityMessages: null}).where(where).run();
  assert.deepEqual(await withActivity(), current);
  assert.deepEqual(database.select({activity: state.SessionTurnTable.activityMessages}).from(state.SessionTurnTable).where(where).get().activity, current.activityMessages);
});

test('opening eight of 10,000 turns includes only their durable rows, including the active turn', async t => {
  const caller = api.core.createCallerFactory(api.router)({honoCtx: undefined, clientKind: undefined});
  const {scope, rows} = await seedLongChat({caller, daemon, transcripts});
  const older = await caller.sessions.turns.list({...scope, limit: 8});
  assert.equal(older.messageRows, undefined);
  const page = await caller.sessions.turns.list({...scope, limit: 8, includeActivity: true, includeRows: true});
  assert.equal(page.turns.at(-1).status, 'working');
  assert.deepEqual(page.messageRows.map(row => row.id), rows.slice(-8).map(row => row.id));
  assert.deepEqual(page.messageRows.map(row => row.turnId), page.turns.map(turn => turn.id));
  const larger = await caller.sessions.turns.list({...scope, limit: 16, includeRows: true});
  assert.deepEqual(larger.messageRows.slice(-8), page.messageRows);
  const earlier = await caller.sessions.turns.list({...scope, limit: 8, includeActivity: true, includeRows: true, cursor: page.nextCursor});
  assert.deepEqual(earlier.messageRows, larger.messageRows.slice(0, 8));
  const whole = await caller.sessions.messageRows(scope);
  t.diagnostic(`whole metadata ${JSON.stringify(whole).length} bytes, latest page ${JSON.stringify(page.messageRows).length} bytes`);
  assert.equal(whole.length, 10_000);
});
