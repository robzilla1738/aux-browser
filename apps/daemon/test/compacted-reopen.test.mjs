// Two-step compacted tail reopen, single-stringify appendMessage, and full fallback parity.
import assert from 'node:assert/strict';
import {mkdirSync, read, readFileSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import {after, test} from 'node:test';
import {promisify} from 'node:util';
import {REPO, startTestDaemon} from './helpers.mjs';
import {MODEL, TOOLS, reply, scripted, text} from './engine-fixtures.mjs';

const {createAgentServer} = await import('../src/engine/server.ts');
const server = await startTestDaemon();
after(() => server.close());
const api = await server.running.api(), bindings = await api.bindings(), {daemon} = server.running;
const orm = await server.bundle.loadOrm(), {chats, state} = orm;
const transcriptStore = await import(path.join(REPO, 'vendor/aux-daemon/stores/transcripts.mjs'));
const Transcripts = transcriptStore.create(bindings);
const transcripts = new Transcripts(0);
const sessions = daemon.lifecycle.sessions;

function writeJsonl(session, messages) {
  const dir = bindings.stores.transcripts.resolveSessionMessageDir(0, session);
  mkdirSync(dir, {recursive: true});
  const file = bindings.stores.transcripts.sessionMessagesJsonlPath(dir);
  const offsets = [];
  let offset = 0;
  const lines = [];
  for (const entry of messages) {
    offsets.push(offset);
    const line = typeof entry === 'string' ? entry : `${JSON.stringify(entry)}\n`;
    lines.push(line);
    offset += Buffer.byteLength(line, 'utf8');
  }
  writeFileSync(file, lines.join(''), 'utf8');
  return {file, offsets, totalBytes: offset};
}

/** A compacted transcript: `prefix` large pre-compaction rows, then the same kept rows, compaction and follow-ups. */
function writeCompacted(id, prefix) {
  const session = sessions.insert(0, {id});
  const dir = bindings.stores.transcripts.resolveSessionMessageDir(0, session);
  mkdirSync(dir, {recursive: true});
  const file = bindings.stores.transcripts.sessionMessagesJsonlPath(dir);
  const big = 'x'.repeat(20_000);
  const lines = [];
  let offset = 0;
  const push = msg => {
    const id = String(offset), line = `${JSON.stringify(msg)}\n`;
    lines.push(line);
    offset += Buffer.byteLength(line, 'utf8');
    return id;
  };
  for (let i = 0; i < prefix; i++) {
    push({role: i % 2 ? 'toolResult' : 'assistant', content: [{type: 'text', text: `pre-${i} ${big}`}], timestamp: i + 1});
  }
  const firstKept = push({role: 'user', content: [{type: 'text', text: 'Kept earlier than compaction'}], timestamp: 1000});
  push({role: 'assistant', content: [{type: 'text', text: 'Kept answer'}], stopReason: 'stop', timestamp: 1001});
  push({role: 'turn-lifecycle', event: 'finished', turnId: 't-kept', timestamp: 1002});
  const compactionOffset = Number(push({role: 'compaction', summary: 'Compacted summary', firstKeptEntryId: firstKept, timestamp: 1003}));
  push({role: 'user', content: [{type: 'text', text: 'Follow-up after compaction'}], timestamp: 1004});
  push({role: 'user', content: [{type: 'text', text: 'Already delivered queued'}], timestamp: 1005});
  writeFileSync(file, lines.join(''), 'utf8');
  sessions.update(0, session.id, {latestCompactionMessageOffset: compactionOffset});
  return {session, firstKept, compactionOffset, size: offset};
}

/** The bytes the transcript store reads to reopen a compacted chat from its tail, as listContextMessageRows does. */
async function tailReopenBytes(sessionId) {
  let bytes = 0;
  const Counting = transcriptStore.create(bindings, {readAt: async (...args) => {
    const result = await promisify(read)(...args);
    bytes += result.bytesRead;
    return result;
  }});
  const session = sessions.get(0, sessionId);
  const rows = await new Counting(0).contextRows(session, session.latestCompactionMessageOffset);
  return {bytes, rows};
}

test('a compacted 10 MiB transcript reopens from its tail with exact chatContext and restoredQueues parity', async t => {
  const {session, firstKept, compactionOffset, size} = writeCompacted('compact-reopen-10mb', 530);
  assert.ok(size > 10 * 1024 * 1024, 'fixture exceeds 10 MiB');
  assert.ok(Number(firstKept) < compactionOffset, 'firstKeptEntryId precedes latestCompactionMessageOffset');

  sessions.update(0, session.id, {
    queuedMessages: [
      {role: 'user', content: [{type: 'text', text: 'Already delivered queued'}], timestamp: 1005},
      {role: 'user', content: [{type: 'text', text: 'Still pending queued'}], timestamp: 1006},
    ],
    steeringMessages: [{role: 'user', content: [{type: 'text', text: 'Pending steer'}], timestamp: 1007}],
  });

  const fullRows = await sessions.listAllMessageRows(0, session.id);
  const tailRows = await sessions.listContextMessageRows(0, session.id);
  assert.equal(tailRows.length, 6, 'tail skips the entire 530-row compacted prefix');
  assert.equal(tailRows[0].id, firstKept);

  const chat = sessions.get(0, session.id);
  const expectedContext = chats.chatContext(fullRows, chat.latestCompactionMessageOffset);
  const actualContext = chats.chatContext(tailRows, chat.latestCompactionMessageOffset);
  assert.deepEqual(actualContext, expectedContext);
  assert.deepEqual(chats.restoredQueues(actualContext, chat), chats.restoredQueues(expectedContext, chat));

  // read_chat_history / listAllMessageRows still sees the earlier pre-compaction messages.
  assert.equal(fullRows.length, 536);
  assert.match(fullRows[0].msg.content[0].text, /^pre-0 /);

  // The reopen reads the compaction line and the kept tail, never the prefix: at most the tail twice over.
  const tail = size - Number(firstKept) + 1;
  const ten = await tailReopenBytes(session.id);
  assert.deepEqual(ten.rows, tailRows);
  assert.ok(ten.bytes <= 2 * tail, `read ${ten.bytes} bytes of a ${size}-byte transcript whose tail is ${tail}`);

  // Twice the prefix reads exactly as many bytes.
  const doubled = writeCompacted('compact-reopen-20mb', 1060);
  assert.equal(doubled.size - Number(doubled.firstKept), size - Number(firstKept), 'same tail after a longer prefix');
  const twenty = await tailReopenBytes(doubled.session.id);
  assert.equal(twenty.rows.length, 6);
  assert.equal(twenty.bytes, ten.bytes, 'bytes read do not depend on the prefix');

  // Timing is reported, not asserted: it depends on the machine and its load.
  const samples = [];
  for (let i = 0; i < 15; i++) {
    const start = performance.now();
    await sessions.listContextMessageRows(0, session.id);
    samples.push(performance.now() - start);
  }
  samples.sort((a, b) => a - b);
  t.diagnostic(`median tail reopen of a ${(size / 1024 / 1024).toFixed(1)} MiB transcript: ${samples[7].toFixed(3)} ms`);
});

test('compacted reopen handles edge cases: numeric/zero/equal firstKeptEntryId, >64 KiB UTF-8 compaction line, legacy timestamp, stale/corrupt offsets', async () => {
  // 1. Compaction line > 64 KiB with multi-byte UTF-8 straddling the probe boundary + numeric firstKeptEntryId.
  const bigLineSession = sessions.insert(0, {id: 'compact-big-utf8-line'});
  const {offsets: bigOffsets} = writeJsonl(bigLineSession, [
    {role: 'user', content: 'old 1', timestamp: 1},
    {role: 'user', content: 'kept row', timestamp: 2},
  ]);
  const keptOffset = bigOffsets[1];
  const utf8Summary = `🦉${'é'.repeat(45_000)} tail`;
  const bigCompactionId = transcripts.append(bigLineSession, {role: 'compaction', summary: utf8Summary, firstKeptEntryId: keptOffset, timestamp: 3});
  transcripts.append(bigLineSession, {role: 'user', content: 'after big', timestamp: 4});
  sessions.update(0, bigLineSession.id, {latestCompactionMessageOffset: Number(bigCompactionId)});
  const bigFull = await sessions.listAllMessageRows(0, bigLineSession.id);
  const bigTail = await sessions.listContextMessageRows(0, bigLineSession.id);
  assert.equal(bigTail.length, 3);
  assert.deepEqual(chats.chatContext(bigTail, Number(bigCompactionId)), chats.chatContext(bigFull, Number(bigCompactionId)));

  // 2. firstKeptEntryId equal to compactionOffset (routine-conversion pattern).
  const equalSession = sessions.insert(0, {id: 'compact-equal-offset'});
  const {offsets: eqOffsets} = writeJsonl(equalSession, [
    {role: 'user', content: 'old', timestamp: 1},
    {role: 'assistant', content: [{type: 'text', text: 'old reply'}], timestamp: 2},
  ]);
  const eqOffset = Buffer.byteLength(readFileSync(bindings.stores.transcripts.sessionMessagesJsonlPath(bindings.stores.transcripts.resolveSessionMessageDir(0, equalSession))));
  transcripts.append(equalSession, {role: 'compaction', summary: 'All summarized', firstKeptEntryId: String(eqOffset), timestamp: 3});
  sessions.update(0, equalSession.id, {latestCompactionMessageOffset: eqOffset});
  assert.deepEqual(
    chats.chatContext(await sessions.listContextMessageRows(0, equalSession.id), eqOffset),
    chats.chatContext(await sessions.listAllMessageRows(0, equalSession.id), eqOffset),
  );
  assert.equal(eqOffsets.length, 2);

  // 3. Legacy firstKeptMessageTimestamp falls back cleanly to full read on same open fd.
  const legacySession = sessions.insert(0, {id: 'compact-legacy-timestamp'});
  writeJsonl(legacySession, [
    {role: 'user', content: 'very old', timestamp: 10},
    {role: 'user', content: 'kept by timestamp', timestamp: 20},
    {role: 'assistant', content: [{type: 'text', text: 'kept answer'}], timestamp: 25},
  ]);
  const legacyCompaction = Number(transcripts.append(legacySession, {role: 'compaction', summary: 'Legacy', firstKeptMessageTimestamp: 20, timestamp: 30}));
  transcripts.append(legacySession, {role: 'user', content: 'after legacy', timestamp: 35});
  sessions.update(0, legacySession.id, {latestCompactionMessageOffset: legacyCompaction});
  assert.deepEqual(
    chats.chatContext(await sessions.listContextMessageRows(0, legacySession.id), legacyCompaction),
    chats.chatContext(await sessions.listAllMessageRows(0, legacySession.id), legacyCompaction),
  );

  // 4. Stale / mid-line / past-EOF / wrong-role compaction offsets fall back cleanly to full read.
  const staleSession = sessions.insert(0, {id: 'compact-stale-offsets'});
  const {offsets: staleOffsets} = writeJsonl(staleSession, [
    {role: 'user', content: 'first message', timestamp: 1},
    {role: 'assistant', content: [{type: 'text', text: 'second message'}], timestamp: 2},
  ]);
  const fullStale = await sessions.listAllMessageRows(0, staleSession.id);
  for (const badOffset of [staleOffsets[1] + 3, 999_999, staleOffsets[1]]) {
    sessions.update(0, staleSession.id, {latestCompactionMessageOffset: badOffset});
    const rows = await sessions.listContextMessageRows(0, staleSession.id);
    assert.deepEqual(rows, fullStale, `bad offset ${badOffset} falls back to full rows`);
    assert.deepEqual(chats.chatContext(rows, badOffset), chats.chatContext(fullStale, badOffset));
  }

  // 5. Corrupt firstKeptEntryId (mid-line offset) falls back to full read so chatContext throws the exact boundary error.
  const corruptKeptSession = sessions.insert(0, {id: 'compact-corrupt-kept'});
  const {offsets: corruptOffsets} = writeJsonl(corruptKeptSession, [
    {role: 'user', content: 'line zero', timestamp: 1},
    {role: 'user', content: 'line one', timestamp: 2},
  ]);
  const badKeptId = String(corruptOffsets[1] + 2);
  const corruptCompaction = Number(transcripts.append(corruptKeptSession, {role: 'compaction', summary: 'Bad kept', firstKeptEntryId: badKeptId, timestamp: 3}));
  sessions.update(0, corruptKeptSession.id, {latestCompactionMessageOffset: corruptCompaction});
  const corruptRows = await sessions.listContextMessageRows(0, corruptKeptSession.id);
  assert.throws(() => chats.chatContext(corruptRows, corruptCompaction), /does not have/);

  // 6. Forked / branched chat remaps firstKeptEntryId and reopens cleanly from tail.
  const forked = await sessions.branch(0, {sessionId: bigLineSession.id, messageId: (await sessions.listAllMessageRows(0, bigLineSession.id)).find(row => row.msg.role === 'assistant')?.id ?? ''}).catch(() => null);
  assert.equal(forked, null); // bigLineSession has no assistant message; test branch on a chat with an assistant message.
  const branchSrc = sessions.insert(0, {id: 'compact-branch-src'});
  const b0 = transcripts.append(branchSrc, {role: 'user', content: 'old question', timestamp: 1});
  const b1 = transcripts.append(branchSrc, {role: 'user', content: 'kept question', timestamp: 2});
  transcripts.append(branchSrc, {role: 'assistant', content: [{type: 'text', text: 'kept reply'}], timestamp: 3});
  const bComp = Number(transcripts.append(branchSrc, {role: 'compaction', summary: 'S', firstKeptEntryId: b1, timestamp: 4}));
  const bAfter = transcripts.append(branchSrc, {role: 'assistant', content: [{type: 'text', text: 'branch point'}], timestamp: 5});
  sessions.update(0, branchSrc.id, {latestCompactionMessageOffset: bComp});
  assert.equal(b0, '0');
  const branched = await sessions.branch(0, {sessionId: branchSrc.id, messageId: bAfter});
  const branchFull = await sessions.listAllMessageRows(0, branched.id);
  const branchTail = await sessions.listContextMessageRows(0, branched.id);
  const branchChat = sessions.get(0, branched.id);
  assert.deepEqual(
    chats.chatContext(branchTail, branchChat.latestCompactionMessageOffset),
    chats.chatContext(branchFull, branchChat.latestCompactionMessageOffset),
  );
  assert.ok(branchTail.length < branchFull.length, 'branched chat skips pre-compaction prefix too');
});

test('AgentServer.load uses listContextMessageRows for compacted chats, falls back for uncompacted/mocks, and preserves multi-compaction sidechats', async () => {
  const seen = {all: 0, context: 0}, sent = [];
  const compactedRows = [
    {id: '0', msg: {role: 'user', content: [{type: 'text', text: 'old'}], timestamp: 1}},
    {id: '100', msg: {role: 'user', content: [{type: 'text', text: 'kept'}], timestamp: 2}},
    {id: '200', msg: {role: 'compaction', summary: 'Summary', firstKeptEntryId: '100', timestamp: 3}},
  ];
  const record = {
    id: 'srv-compact-1', status: 'idle', harnessId: 'v1', systemPrompt: 'You are Aux.', incognito: false,
    projectId: null, parentId: null, trigger: null, model: {provider: MODEL.provider, modelId: MODEL.id},
    runtimeConfig: {}, queuedMessages: [], steeringMessages: [], latestCompactionMessageOffset: 200,
  };
  const agentServer = createAgentServer({
    store: {
      get: () => record,
      update: (_account, _id, fields) => Object.assign(record, fields),
      appendMessage() {},
      listAllMessageRows: async () => { seen.all++; return compactedRows; },
      listContextMessageRows: async () => { seen.context++; return compactedRows.slice(1); },
    },
    resolveModel: async () => ({model: MODEL}),
    whyUnavailable: () => 'unavailable',
    defaultSelection: () => record.model,
    buildPrompt: async () => 'You are Aux.',
    stream: () => (model, context, opts) => {
      sent.push(context.messages);
      return scripted({advance() {}}, [reply([text('OK')])])(model, context, opts);
    },
    toolset: () => ({tools: TOOLS, permit: () => ({verdict: 'allow'}), remember() {}, dispose: async () => {}, bind() {}, fitResult: (_m, _t, _id, result) => result}),
  });
  await agentServer.prewarm(0, record.id);
  assert.deepEqual(seen, {all: 0, context: 1}, 'compacted chat load calls listContextMessageRows without listAllMessageRows');
  await agentServer.begin(0, record.id, {role: 'user', content: [{type: 'text', text: 'Next'}], timestamp: 4});
  await agentServer.waitForIdle(0, record.id);
  assert.ok(sent.length >= 1);
  const rendered = JSON.stringify(sent[0]);
  assert.ok(rendered.includes('Summary') && rendered.includes('kept') && !rendered.includes('"old"'), 'model receives summary + kept tail without pre-compaction message');
  await agentServer.close();

  // Uncompacted chat uses listAllMessageRows; a mock store without listContextMessageRows falls back to listAllMessageRows.
  const fallbackSeen = {all: 0, context: 0};
  const uncompacted = {...record, id: 'srv-uncompacted', latestCompactionMessageOffset: 0};
  const fallbackServer = createAgentServer({
    store: {
      get: (_account, id) => id === uncompacted.id ? uncompacted : record,
      update: () => {},
      appendMessage() {},
      listAllMessageRows: async () => { fallbackSeen.all++; return compactedRows; },
      listContextMessageRows: async () => { fallbackSeen.context++; return compactedRows.slice(1); },
    },
    resolveModel: async () => ({model: MODEL}),
    whyUnavailable: () => 'unavailable',
    defaultSelection: () => record.model,
    buildPrompt: async () => 'You are Aux.',
    stream: () => scripted({advance() {}}, []),
    toolset: () => ({tools: TOOLS, permit: () => ({verdict: 'allow'}), remember() {}, dispose: async () => {}, bind() {}, fitResult: (_m, _t, _id, result) => result}),
  });
  await fallbackServer.prewarm(0, uncompacted.id);
  assert.deepEqual(fallbackSeen, {all: 1, context: 0}, 'uncompacted chat calls listAllMessageRows');
  await fallbackServer.close();

  // Sidechat with two compactions where only the first (now before firstKeptEntryId) had sidechatSummarizedParentPrefix: true.
  const parentCalls = {parent: 0, childAll: 0};
  const parentRecord = {...record, id: 'parent-1', latestCompactionMessageOffset: 0};
  const sideRecord = {...record, id: 'side-1', parentId: 'parent-1', trigger: {type: 'sidechat'}, latestCompactionMessageOffset: 500};
  const sideAllRows = [
    {id: '0', msg: {role: 'user', content: [{type: 'text', text: 'first'}], timestamp: 1}},
    {id: '100', msg: {role: 'compaction', summary: 'First', firstKeptEntryId: '0', details: {sidechatSummarizedParentPrefix: true}, timestamp: 2}},
    {id: '400', msg: {role: 'user', content: [{type: 'text', text: 'later'}], timestamp: 3}},
    {id: '500', msg: {role: 'compaction', summary: 'Second', firstKeptEntryId: '400', timestamp: 4}},
  ];
  const sideServer = createAgentServer({
    store: {
      get: (_account, id) => id === 'side-1' ? sideRecord : id === 'parent-1' ? parentRecord : undefined,
      update: () => {},
      appendMessage() {},
      listAllMessageRows: async (_account, id) => {
        if (id === 'parent-1') { parentCalls.parent++; return []; }
        parentCalls.childAll++;
        return sideAllRows;
      },
      listContextMessageRows: async (_account, id) => id === 'side-1' ? sideAllRows.slice(2) : [],
    },
    resolveModel: async () => ({model: MODEL}),
    whyUnavailable: () => 'unavailable',
    defaultSelection: () => sideRecord.model,
    buildPrompt: async () => 'You are Aux.',
    stream: () => scripted({advance() {}}, []),
    toolset: () => ({tools: TOOLS, permit: () => ({verdict: 'allow'}), remember() {}, dispose: async () => {}, bind() {}, fitResult: (_m, _t, _id, result) => result}),
  });
  await sideServer.prewarm(0, 'side-1');
  assert.equal(parentCalls.childAll, 1, 'checks full transcript when sidechat tail does not carry sidechatSummarizedParentPrefix');
  assert.equal(parentCalls.parent, 0, 'does not re-inherit parent prefix after an earlier compaction already summarized it');
  await sideServer.close();
});

test('appendMessage single-stringify works in both createStateChatStore and SessionStore', () => {
  // 1. createStateChatStore with appendWithSize calls JSON.stringify once.
  const database = daemon.data.stateDb(0), chat = {id: 'single-stringify-state', createdAt: new Date(2026, 0, 5)};
  database.insert(state.SessionTable).values({id: chat.id, cwd: '/tmp', createdAt: chat.createdAt}).run();
  const stateStore = chats.createStateChatStore({database, sessionId: chat.id, append: message => transcripts.appendWithSize(chat, message)});
  let stateCalls = 0;
  stateStore.appendMessage({
    role: 'turn-lifecycle', event: 'started', turnId: 'single-t1', timestamp: 1000,
    toJSON() { stateCalls++; return {role: 'turn-lifecycle', event: 'started', turnId: 'single-t1', timestamp: 1000}; },
  });
  assert.equal(stateCalls, 1, 'createStateChatStore + appendWithSize encodes message once');

  // 2. SessionStore.appendMessage calls JSON.stringify once.
  const session = sessions.insert(0, {id: 'single-stringify-session'});
  let sessionCalls = 0;
  sessions.appendMessage(0, session.id, {
    role: 'turn-lifecycle', event: 'started', turnId: 'single-t2', timestamp: 1000,
    toJSON() { sessionCalls++; return {role: 'turn-lifecycle', event: 'started', turnId: 'single-t2', timestamp: 1000}; },
  });
  assert.equal(sessionCalls, 1, 'SessionStore.appendMessage encodes message once');
});
