// A chat on Aux's daemon has its tools: a chat on the fixture model calls each built tool in turn, each result
// lands in the transcript, and the gate refuses what the chat's permission does not allow.
import assert from 'node:assert/strict';
import {readFileSync, realpathSync, writeFileSync} from 'node:fs';
import {createInterface} from 'node:readline';
import {PassThrough} from 'node:stream';
import {createHash, randomUUID} from 'node:crypto';
import path from 'node:path';
import {after, test} from 'node:test';
import {directLauncher} from '../src/tools/shell.ts';
import {REPO, startTestDaemon} from './helpers.mjs';

const cases = await import('./sample-model.mjs');
// No browser connects here: a command for a profile fails once the bridge's wait for its connection is over, which is
// short for this daemon (8 s in the product).
const server = await startTestDaemon({start: {bridgeConnectTimeoutMs: 50}}), api = await server.running.api();
// A finished subagent's notice waits 20 ms for others (1 s in the product), so a wait past that window is short.
server.running.daemon.subagentNoticeBatchMs = 20;
const caller = api.core.createCallerFactory(api.router)({honoCtx: undefined, clientKind: 'chromium'});
writeFileSync(path.join(server.home, 'control/u/0/models.json'), JSON.stringify(cases.SESSION_MODELS_JSON));
after(() => server.close());

/** Web pages the stand-in serves to webfetch. */
const PAGES = {
  'https://garden.example/frost': {body: '<html><head><title>Frost dates</title></head><body><article><h1>Frost dates</h1><p>The last frost here is in mid April, so sow tomatoes indoors in March and plant them out in May once the soil is warm.</p></article></body></html>', headers: {'content-type': 'text/html; charset=utf-8'}},
  'https://garden.example/plan.pdf': {body: '%PDF-1.4 plan', headers: {'content-type': 'application/pdf'}},
};
/** The fixture model: each request answers the next scripted step, a tool call or the closing text; the tools it was given are kept. */
function scriptedModel(steps) {
  const offered = [], requests = [];
  let turn = 0;
  const chunk = (delta, finish = null) => `data: ${JSON.stringify({id: 'c', object: 'chat.completion.chunk', created: 1, model: 'fixture-model', choices: [{index: 0, delta, finish_reason: finish}]})}\n\n`;
  const fetch = async (url, options = {}) => {
    const page = PAGES[String(url)];
    if (page) return new Response(page.body, {status: 200, headers: page.headers});
    if (String(url) !== 'http://fixture.invalid/v1/chat/completions') return Promise.reject(new Error('network request refused'));
    const body = JSON.parse(options.body);
    requests.push(performance.now());
    offered.push((body.tools ?? []).map(tool => tool.function.name));
    const step = steps[turn++];
    const events = step?.tool
      ? [chunk({role: 'assistant', tool_calls: [{index: 0, id: `call_${turn}`, type: 'function', function: {name: step.tool, arguments: JSON.stringify(step.args)}}]}), chunk({}, 'tool_calls')]
      : [chunk({role: 'assistant', content: step?.text ?? 'Done.'}), chunk({}, 'stop')];
    return new Response([...events, 'data: [DONE]\n\n'].join(''), {status: 200, headers: {'content-type': 'text/event-stream'}});
  };
  return {fetch, offered, requests};
}
const run = async (steps, extra = {}, {caller: on = caller, daemon = server.running.daemon} = {}) => {
  const model = scriptedModel(steps), realFetch = globalThis.fetch;
  globalThis.fetch = model.fetch;
  try {
    const chat = await on.sessions.createAndPrompt({accountId: 0, title: 'Tools', model: {...cases.SESSION_MODEL, thinkingLevel: 'off', fastMode: false}, message: {role: 'user', content: [{type: 'text', text: 'Use the tools.'}], timestamp: Date.now()}, ...extra});
    const id = chat.session?.id ?? chat.id;
    await daemon.lifecycle.waitForIdle(0, id);
    const rows = (await daemon.lifecycle.sessions.listAllMessageRows(0, id)).map(row => row.msg);
    return {id, model, rows, results: rows.filter(row => row.role === 'toolResult'), chat: await on.sessions.get({accountId: 0, sessionId: id})};
  } finally {
    globalThis.fetch = realFetch;
  }
};

test('Sparkle sees a running chat through /health until the agent finishes', async () => {
  const model = scriptedModel([]), realFetch = globalThis.fetch;
  const health = async () => {
    const {body} = await server.ask('GET', '/health');
    return [body.status, body.runningSessionCount];
  };
  const samples = [];
  globalThis.fetch = async (...args) => {
    samples.push(await health());
    return model.fetch(...args);
  };
  try {
    const chat = await caller.sessions.createAndPrompt({accountId: 0, title: 'Update check',
      model: {...cases.SESSION_MODEL, thinkingLevel: 'off', fastMode: false},
      message: {role: 'user', content: [{type: 'text', text: 'Hello.'}], timestamp: Date.now()}});
    await server.running.daemon.lifecycle.waitForIdle(0, chat.session?.id ?? chat.id);
    assert.deepEqual(samples, [['running', 1]]);
    assert.deepEqual(await health(), ['idle', 0]);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('a chat gets its tools and calls each built one: write, read, edit, bash, time, todos', async () => {
  const {model, results, chat} = await run([
    {tool: 'write_file', args: {file_path: 'notes.txt', content: 'one\n'}},
    {tool: 'read_file', args: {path: 'notes.txt'}},
    {tool: 'edit_file', args: {path: 'notes.txt', edits: [{oldText: 'one', newText: 'two'}]}},
    {tool: 'bash', args: {title: 'Show the note', command: 'cat notes.txt'}},
    {tool: 'get_time', args: {}},
    {tool: 'write_todos', args: {merge: false, todos: [{id: 'seeds', content: 'Water the seeds', status: 'pending'}]}},
  ]);
  for (const name of ['read_file', 'bash', 'get_time', 'write_file', 'edit_file', 'write_todos', 'memory_search', 'subagent', 'webfetch', 'repl']) assert.ok(model.offered[0].includes(name), `${name} offered`);
  assert.deepEqual(results.map(result => [result.toolName, !!result.isError]), [['write_file', false], ['read_file', false], ['edit_file', false], ['bash', false], ['get_time', false], ['write_todos', false]],
    JSON.stringify(results.map(result => result.content), null, 1));
  assert.match(results[1].content[0].text, /one/);
  assert.match(results[3].content[0].text, /two/);
  assert.equal(readFileSync(path.join(chat.cwd, 'notes.txt'), 'utf8'), 'two\n');
  assert.deepEqual(chat.toolState.todos.map(todo => todo.content), ['Water the seeds']);
});

test('a read-only chat has no writers, and the gate refuses Aux\'s own storage to any chat', async () => {
  const {model, results} = await run([{tool: 'read_file', args: {path: path.join(server.home, 'control/accounts.json')}}], {permissionMode: 'read-only'});
  assert.ok(!model.offered[0].includes('write_file') && !model.offered[0].includes('edit_file'));
  assert.deepEqual(results.map(result => [result.toolName, !!result.isError]), [['read_file', true]]);
  assert.match(results[0].content[0].text, /Permission denied/);
});

test('repl is offered, and without the Mac\'s native selected session its admission refuses it', async () => {
  const {model, results} = await run([{tool: 'repl', args: {title: 'Look', code: '1 + 1'}}]);
  assert.ok(model.offered[0].includes('repl'));
  assert.deepEqual(results.map(result => [result.toolName, !!result.isError, result.content[0].text]), [['repl', true, 'The original regular browser account, session or window changed.']]);
});

test('ask_user_question raises the card, and the person\'s answers are its result', async () => {
  const model = scriptedModel([{tool: 'ask_user_question', args: {questions: [{question: 'What to sow?', header: 'Seeds', options: [{label: 'Tomatoes', description: 'Warm'}, {label: 'Peas', description: 'Cool'}]}]}}]), realFetch = globalThis.fetch;
  globalThis.fetch = model.fetch;
  try {
    // The answer to createAndPrompt waits for the run, which waits for the person: find the chat while it does.
    const answered = caller.sessions.createAndPrompt({accountId: 0, title: 'Ask the person', model: {...cases.SESSION_MODEL, thinkingLevel: 'off', fastMode: false}, message: {role: 'user', content: [{type: 'text', text: 'Ask me.'}], timestamp: Date.now()}});
    let chat;
    // However long that takes: a chat that never asks fails at the suite's per-test timeout.
    while ((chat = (await caller.sessions.list({accountId: 0})).find(row => row.title === 'Ask the person'))?.status !== 'suspended') await new Promise(resolve => setTimeout(resolve, 20));
    const id = chat.id;
    chat = await caller.sessions.get({accountId: 0, sessionId: id});
    assert.deepEqual([chat.status, chat.suspension.kind], ['suspended', 'ask-user-question']);
    await assert.rejects(caller.sessions.resolveSuspension({accountId: 0, sessionId: id, toolCallId: chat.suspension.toolCallId, suspensionId: 'stale-decision', response: {answers: [{header: 'Seeds', answer: 'Tomatoes'}]}}), /No pending request matches this answer/);
    await caller.sessions.resolveSuspension({accountId: 0, sessionId: id, toolCallId: chat.suspension.toolCallId, suspensionId: chat.suspension.id, response: {answers: [{header: 'Seeds', answer: 'Tomatoes'}]}});
    await answered;
    await server.running.daemon.lifecycle.waitForIdle(0, id);
    const result = (await server.running.daemon.lifecycle.sessions.listAllMessageRows(0, id)).map(row => row.msg).find(row => row.role === 'toolResult');
    assert.equal(result.content[0].text, 'Answers from the user (1 requested)\n\n- Seeds: Tomatoes');
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('a question accepts exact local and paired-device evidence, with safe retries and intact model paths', async () => {
  const realFetch = globalThis.fetch;
  const model = scriptedModel([{tool: 'ask_user_question', args: {questions: [{question: 'What changed?', header: 'Change', options: [{label: 'Layout', description: 'Visual'}]}]}}]);
  globalThis.fetch = model.fetch;
  let socket;
  try {
    const answerStarted = caller.sessions.createAndPrompt({accountId: 0, title: 'Question with evidence', model: {...cases.SESSION_MODEL, thinkingLevel: 'off', fastMode: false},
      message: {role: 'user', content: [{type: 'text', text: 'Ask for evidence.'}], timestamp: Date.now()}});
    let row;
    for (const deadline = Date.now() + 10_000; Date.now() < deadline && (row = (await caller.sessions.list({accountId: 0})).find(chat => chat.title === 'Question with evidence'))?.status !== 'suspended';)
      await new Promise(resolve => setTimeout(resolve, 20));
    const session = {accountId: 0, sessionId: row.id};
    const waiting = (await caller.sessions.get(session)).suspension;
    const {toolCallId, id: suspensionId} = waiting;
    const question = {toolCallId, suspensionId};
    const log = {id: randomUUID(), type: 'file', name: 'layout.log', mimeType: 'text/plain', data: Buffer.from('Exact log 🦉').toString('base64')};
    const upload = (attachment = log) => caller.sessions.uploadQuestionEvidence({...session, ...question, attachment});
    const local = await upload();
    assert.deepEqual(await upload(), local);
    await assert.rejects(upload({...log, data: 'YQ=='}), /different file already uses/);
    await assert.rejects(caller.sessions.uploadQuestionEvidence({...session, ...question, suspensionId: 'old-card', attachment: log}), /no longer waiting/);
    assert.equal((await caller.sessions.get(session)).status, 'suspended');
    const {openLocal} = await server.bundle.loadSync();
    socket = openLocal(server.running.daemon, 0, `/sessions/${row.id}/files`, await api.bindings());
    const frames = [];
    socket.onMessage(frame => frames.push(JSON.parse(frame)));
    const send = frame => socket.send(JSON.stringify(frame));
    const bytes = Buffer.alloc(65_535, 7), id = randomUUID(), file = {op: 'put', id, name: 'screen.png', mimeType: 'image/png', size: bytes.length,
      sha256: createHash('sha256').update(bytes).digest('hex'), question};
    const until = async predicate => {
      for (let i = 0; i < 200 && !predicate(); i++) await new Promise(resolve => setTimeout(resolve, 10));
      assert.ok(predicate(), JSON.stringify(frames.map(({op, message}) => [op, message])));
    };
    send({...file, question: {...question, suspensionId: 'other-card'}});
    await until(() => frames.some(frame => frame.op === 'error'));
    send(file);
    for (const slice of [bytes.subarray(0, 49_152), bytes.subarray(49_152)]) send({op: 'chunk', id, data: slice.toString('base64')});
    send({op: 'end', id});
    await until(() => frames.some(frame => frame.op === 'done'));
    const mobile = frames.find(frame => frame.op === 'done').attachment;
    assert.equal(mobile.name, 'screen.png');
    send(file);
    await until(() => frames.filter(frame => frame.op === 'done').length === 2);
    assert.deepEqual(frames.filter(frame => frame.op === 'done')[1].attachment, mobile);
    const resolve = attachments => caller.sessions.resolveSuspension({...session, ...question, response: {answers: [{header: 'Change', answer: 'Check the screenshot first.', attachments}]}});
    await assert.rejects(resolve([{...mobile, path: './attachments/a-different-file.png'}]), /different question/);
    await resolve([local, mobile]);
    await answerStarted;
    await server.running.daemon.lifecycle.waitForIdle(0, row.id);
    await assert.rejects(upload(), /no longer waiting/);
    const result = (await server.running.daemon.lifecycle.sessions.listAllMessageRows(0, row.id)).find(({msg}) => msg.role === 'toolResult').msg;
    assert.match(result.content[0].text, /Check the screenshot first/);
    assert.deepEqual(result.details.questionEvidence.map(each => each.name), ['layout.log', 'screen.png']);
    assert.equal(readFileSync(result.details.questionEvidence[0].path, 'utf8'), 'Exact log 🦉');
    assert.deepEqual(readFileSync(result.details.questionEvidence[1].path), bytes);
  } finally {
    socket?.close(1000);
    globalThis.fetch = realFetch;
  }
});

test('a saved Codex question is answered with a committed message after its original turn ends', async () => {
  const model = scriptedModel([{text: 'I got the optional answer.'}]), realFetch = globalThis.fetch;
  globalThis.fetch = model.fetch;
  try {
    const made = await caller.sessions.create({accountId: 0, title: 'Async question lifecycle', model: {...cases.SESSION_MODEL, thinkingLevel: 'off', fastMode: false}});
    const id = made.session?.id ?? made.id, scope = {accountId: 0, sessionId: id};
    const record = await caller.sessions.get(scope);
    const question = {id: 'async-' + 'a'.repeat(40), status: 'pending', createdAt: Date.now(),
      questions: [{header: 'Layout', question: 'Which layout should I use?', options: [{label: 'Grid'}]}]};
    const store = server.running.daemon.lifecycle.sessions;
    store.update(0, id, {toolState: {...record.toolState, providerQuestions: [question]}});
    const input = {...scope, toolCallId: question.id, suspensionId: question.id,
      response: {answers: [{header: 'Layout', answer: 'Use the grid.'}]}};
    assert.equal((await caller.sessions.get(scope)).status, 'idle');
    await caller.sessions.resolveSuspension(input);
    await caller.sessions.resolveSuspension(input);
    await server.running.daemon.lifecycle.waitForIdle(0, id);
    const stored = await caller.sessions.get(scope);
    const messages = (await store.listAllMessageRows(0, id)).map(row => row.msg).filter(message => message.role === 'user');
    assert.equal(stored.toolState.providerQuestions[0].status, 'answered');
    assert.ok(!stored.suspension);
    assert.equal(messages.length, 1);
    assert.equal(messages[0].metadata.providerQuestionId, question.id);
    assert.deepEqual(messages[0].content[0].text.split('\n').filter(Boolean).slice(-2),
      ['Which layout should I use?', 'Use the grid.']);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('webfetch reads a page to Markdown with its citation, and saves anything else to the chat\'s tmp', async () => {
  const {results} = await run([{tool: 'webfetch', args: {url: 'https://garden.example/frost'}}, {tool: 'webfetch', args: {url: 'https://garden.example/plan.pdf'}}], {permissionMode: 'full-access'});
  assert.deepEqual(results.map(result => [result.toolName, !!result.isError]), [['webfetch', false], ['webfetch', false]], JSON.stringify(results.map(result => result.content)));
  assert.match(results[0].content[0].text, /^<webfetch-citation source_id="[^"]+" \/>\n\n[\s\S]*mid April/);
  assert.equal(results[0].details.sources[0].url, 'https://garden.example/frost');
  assert.match(results[1].content[0].text, /Downloaded to: .*\/tmp\/plan\.pdf\nMIME type: application\/pdf\nFile size: 13 bytes/);
});

test('subagent spawns a child chat on its parent\'s model; the child\'s reply is the parent\'s result', async () => {
  const {results, id, rows} = await run([{tool: 'subagent', args: {action: 'spawn', description: 'Pick a crop', prompt: 'Name one crop for spring.'}}, {text: 'Peas.'}]);
  assert.deepEqual(results.map(result => [result.toolName, !!result.isError]), [['subagent', false]], JSON.stringify(results.map(result => result.content)));
  assert.match(results[0].content[0].text, /^task_id: \S+\nstatus: idle\nmodel: fixture\/fixture-model\nresult:\nPeas\.$/);
  const child = await caller.sessions.get({accountId: 0, sessionId: results[0].details.taskId});
  assert.deepEqual([child.parentId, child.trigger.type, child.trigger.profile, child.trigger.modelSelectionSource, child.title], [id, 'subagent', 'default', 'inherit', 'Pick a crop']);
  // The spawn waited for the child and returned its result, so the parent is owed no notice of its end (12.6): none
  // arrives after the batch window, and no turn starts for one.
  await new Promise(resolve => setTimeout(resolve, 200));
  await server.running.daemon.lifecycle.waitForIdle(0, id);
  const after = (await server.running.daemon.lifecycle.sessions.listAllMessageRows(0, id)).map(row => row.msg);
  assert.ok(!after.some(row => row.kind === 'subagent_done' || (row.role === 'steering' && row.sourceRole)), 'no notice of a result the parent has');
  assert.equal(after.filter(row => row.role === 'assistant').length, rows.filter(row => row.role === 'assistant').length);
});

/** The chat of that title, once it waits on a card. */
const suspendedChat = async title => {
  for (const deadline = Date.now() + 10_000; Date.now() < deadline;) {
    const row = (await caller.sessions.list({accountId: 0})).find(chat => chat.title === title);
    if (row?.status === 'suspended') return caller.sessions.get({accountId: 0, sessionId: row.id});
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  throw new Error('no card');
};

test('a read outside the chat\'s folders asks with a read-only card; "always" opens that file and no other, and a reply reaches the model', async () => {
  const {mkdtempSync, writeFileSync: write} = await import('node:fs'), os = await import('node:os');
  const outside = mkdtempSync(path.join(os.tmpdir(), 'aux-outside-'));
  write(path.join(outside, 'a.txt'), 'first\n');
  write(path.join(outside, 'b.txt'), 'second\n');
  const model = scriptedModel(['a.txt', 'a.txt', 'b.txt'].map(file => ({tool: 'read_file', args: {path: path.join(outside, file)}}))), realFetch = globalThis.fetch;
  globalThis.fetch = model.fetch;
  try {
    const answered = caller.sessions.createAndPrompt({accountId: 0, title: 'Outside', model: {...cases.SESSION_MODEL, thinkingLevel: 'off', fastMode: false}, message: {role: 'user', content: [{type: 'text', text: 'Read them.'}], timestamp: Date.now()}});
    let chat = await suspendedChat('Outside');
    assert.deepEqual([chat.suspension.kind, chat.suspension.request.scope.type, chat.suspension.request.scope.mode, chat.suspension.request.readOnly], ['approval', 'file', 'read', true]);
    await caller.sessions.resolveSuspension({accountId: 0, sessionId: chat.id, toolCallId: chat.suspension.toolCallId, suspensionId: chat.suspension.id, response: {verdict: 'allow', decision: 'always-for-this-chat'}});
    // The same file again runs without another card; the second file, in the same folder, asks.
    for (const until = Date.now() + 5000; (chat.suspension?.toolCallId !== 'call_3' || chat.suspension.resolvedAt) && Date.now() < until;) {
      await new Promise(resolve => setTimeout(resolve, 10));
      chat = await caller.sessions.get({accountId: 0, sessionId: chat.id});
    }
    assert.equal(path.basename(chat.suspension.request.scope.path), 'b.txt');
    await caller.sessions.resolveSuspension({accountId: 0, sessionId: chat.id, toolCallId: chat.suspension.toolCallId, suspensionId: chat.suspension.id, response: {verdict: 'allow'}});
    await answered;
    await server.running.daemon.lifecycle.waitForIdle(0, chat.id);
    const results = (await server.running.daemon.lifecycle.sessions.listAllMessageRows(0, chat.id)).map(row => row.msg).filter(row => row.role === 'toolResult');
    assert.deepEqual(results.map(result => [result.content[0].text, !!result.isError]), [['first\n', false], ['first\n', false], ['second\n', false]]);
    const {readableRoots} = (await caller.sessions.get({accountId: 0, sessionId: chat.id})).permission.files;
    assert.deepEqual([readableRoots.includes(path.join(realpathSync(outside), 'a.txt')), readableRoots.includes(realpathSync(outside))], [true, false], JSON.stringify(readableRoots));
  } finally {
    globalThis.fetch = realFetch;
  }
  const once = scriptedModel(['a.txt', 'a.txt', 'b.txt'].map(file => ({tool: 'read_file', args: {path: path.join(outside, file)}})));
  globalThis.fetch = once.fetch;
  try {
    const answered = caller.sessions.createAndPrompt({accountId: 0, title: 'Exact files', model: {...cases.SESSION_MODEL, thinkingLevel: 'off', fastMode: false}, message: {role: 'user', content: [{type: 'text', text: 'Read these files.'}], timestamp: Date.now()}});
    let chat = await suspendedChat('Exact files');
    for (const [i, file] of ['a.txt', 'a.txt', 'b.txt'].entries()) {
      for (const until = Date.now() + 5000; (chat.suspension?.toolCallId !== `call_${i + 1}` || chat.suspension.resolvedAt) && Date.now() < until;) {
        await new Promise(resolve => setTimeout(resolve, 10));
        chat = await caller.sessions.get({accountId: 0, sessionId: chat.id});
      }
      assert.equal(path.basename(chat.suspension.request.scope.path), file);
      await caller.sessions.resolveSuspension({accountId: 0, sessionId: chat.id, toolCallId: chat.suspension.toolCallId, suspensionId: chat.suspension.id, response: {verdict: i === 2 ? 'deny' : 'allow'}});
    }
    await answered;
    await server.running.daemon.lifecycle.waitForIdle(0, chat.id);
    const results = (await server.running.daemon.lifecycle.sessions.listAllMessageRows(0, chat.id)).map(r => r.msg).filter(m => m.role === 'toolResult');
    assert.deepEqual(results.map(r => !!r.isError), [false, false, true]);
    assert.equal(results[0].content[0].text, 'first\n');
    assert.ok(!(await caller.sessions.get({accountId:0, sessionId:chat.id})).permission?.files?.readableRoots?.includes(outside));
  } finally {
    globalThis.fetch = realFetch;
  }
  const replied = scriptedModel([{tool: 'read_file', args: {path: path.join(outside, 'a.txt')}}]);
  globalThis.fetch = replied.fetch;
  try {
    const answered = caller.sessions.createAndPrompt({accountId: 0, title: 'Outside, refused', model: {...cases.SESSION_MODEL, thinkingLevel: 'off', fastMode: false}, message: {role: 'user', content: [{type: 'text', text: 'Read it.'}], timestamp: Date.now()}});
    const chat = await suspendedChat('Outside, refused');
    await caller.sessions.resolveSuspension({accountId: 0, sessionId: chat.id, toolCallId: chat.suspension.toolCallId, suspensionId: chat.suspension.id, response: {verdict: 'deny', decision: 'reply', message: 'Use the notes in Documents instead.'}});
    await answered;
    await server.running.daemon.lifecycle.waitForIdle(0, chat.id);
    const result = (await server.running.daemon.lifecycle.sessions.listAllMessageRows(0, chat.id)).map(row => row.msg).find(row => row.role === 'toolResult');
    assert.deepEqual([result.content[0].text, result.isError], ['Permission denied: the user did not allow read_file. They replied: Use the notes in Documents instead.', true]);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('the message\'s result budget is the model\'s: a 60 KB result is shown whole to a 100,000-token model', async () => {
  const {results} = await run([{tool: 'bash', args: {title: 'Lots', command: 'head -c 60000 /dev/zero | tr "\\\\0" a'}}]);
  assert.equal(results[0].content[0].text, 'a'.repeat(60_000));
});

test('websearch with a saved Brave key answers its results with source ids', async () => {
  writeFileSync(path.join(server.home, 'control/u/0/credentials.json'), JSON.stringify({'brave-search': {type: 'api_key', key: 'brave-test'}}));
  const model = scriptedModel([{tool: 'websearch', args: {objective: 'last frost date', search_queries: ['last frost', 'frost dates'], maxItems: '3'}}]), realFetch = globalThis.fetch;
  globalThis.fetch = async (url, options) => String(url).startsWith('https://api.search.brave.com/')
    ? new Response(JSON.stringify({web: {results: [{url: 'https://garden.example/frost', title: 'Frost dates', description: 'Mid April.'}]}}), {status: 200, headers: {'content-type': 'application/json'}})
    : model.fetch(url, options);
  try {
    const chat = await caller.sessions.createAndPrompt({accountId: 0, title: 'Search', model: {...cases.SESSION_MODEL, thinkingLevel: 'off', fastMode: false}, message: {role: 'user', content: [{type: 'text', text: 'Search.'}], timestamp: Date.now()}});
    const id = chat.session?.id ?? chat.id;
    await server.running.daemon.lifecycle.waitForIdle(0, id);
    const result = (await server.running.daemon.lifecycle.sessions.listAllMessageRows(0, id)).map(row => row.msg).find(row => row.role === 'toolResult');
    assert.equal(result.isError, false, result.content[0].text);
    const answer = JSON.parse(result.content[0].text);
    assert.deepEqual(answer.results.map(item => [item.url, item.title]), [['https://garden.example/frost', 'Frost dates']]);
    assert.equal(result.details.sources[0].id, answer.results[0].source_id);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('notification: shown through the browser; skipped while the person views the chat', async () => {
  const {bridge} = server.running.daemon, run0 = bridge.runCommand, sent = [];
  bridge.runCommand = async (command, route) => { sent.push([command.method, command.params.title, route.profileId]); return {notificationId: 'n-1'}; };
  try {
    const shown = await run([{tool: 'notification', args: {title: 'Done', message: 'The seeds are planted.'}}], {browserBinding: {profileId: 'Default'}});
    assert.deepEqual([shown.results[0].content[0].text, sent], ['Notification shown (id: n-1)', [['Aux.showNotification', 'Done', 'Default']]]);
    // The person is looking at the next chat: a surface reports it visible and engaged.
    const viewed = await caller.sessions.create({accountId: 0, title: 'Viewed', model: {...cases.SESSION_MODEL, thinkingLevel: 'off', fastMode: false}});
    await caller.uiAttention.reportAgentManagerSessionAttention({accountId: 0, surfaceId: 'panel', focused: true, visible: true, engaged: true, sessionId: viewed.id});
    const model = scriptedModel([{tool: 'notification', args: {title: 'Done', message: 'Again.'}}]), realFetch = globalThis.fetch;
    globalThis.fetch = model.fetch;
    try {
      await caller.sessions.prompt({accountId: 0, sessionId: viewed.id, message: {role: 'user', content: [{type: 'text', text: 'Tell me.'}], timestamp: Date.now()}}).catch(() => caller.sessions.queue({accountId: 0, sessionId: viewed.id, prompt: 'Tell me.'}));
      await server.running.daemon.lifecycle.waitForIdle(0, viewed.id);
    } finally {
      globalThis.fetch = realFetch;
    }
    const result = (await server.running.daemon.lifecycle.sessions.listAllMessageRows(0, viewed.id)).map(row => row.msg).find(row => row.role === 'toolResult');
    assert.deepEqual([result.content[0].text, result.details.reason], ['No notification sent. The user already has this chat open.', 'session_visible']);
  } finally {
    bridge.runCommand = run0;
  }
});

test('routine_update shows the routine on a card first (Auto), then makes a child routine of the chat with the chat\'s access; Full access does not ask', async () => {
  const model = scriptedModel([{tool: 'routine_update', args: {mode: 'create', name: 'Water', prompt: 'Water the seeds.', rrule: 'FREQ=DAILY'}}]), realFetch = globalThis.fetch;
  globalThis.fetch = model.fetch;
  try {
    const answered = caller.sessions.createAndPrompt({accountId: 0, title: 'Routine card', model: {...cases.SESSION_MODEL, thinkingLevel: 'off', fastMode: false}, message: {role: 'user', content: [{type: 'text', text: 'Water them daily.'}], timestamp: Date.now()}});
    const chat = await suspendedChat('Routine card'), {request} = chat.suspension;
    assert.deepEqual([chat.suspension.kind, request.scope.tool, request.once, request.reason], ['approval', 'routine_update', true, 'Create this routine\nName: Water\nSchedule: FREQ=DAILY\nAccess: Auto\nPrompt: Water the seeds.']);
    assert.deepEqual(await caller.routines.list({accountId: 0, parentSessionId: chat.id}), [], 'nothing is made before the answer');
    await caller.sessions.resolveSuspension({accountId: 0, sessionId: chat.id, toolCallId: chat.suspension.toolCallId, suspensionId: chat.suspension.id, response: {verdict: 'allow'}});
    await answered;
    await server.running.daemon.lifecycle.waitForIdle(0, chat.id);
    const result = (await server.running.daemon.lifecycle.sessions.listAllMessageRows(0, chat.id)).map(row => row.msg).find(row => row.role === 'toolResult');
    assert.equal(result.isError, false, result.content[0].text);
    const routine = result.details.routine;
    assert.deepEqual([routine.name, routine.type, routine.parentSessionId, routine.sessionConfig.permissionMode, result.content[0].text.split('\n')[0]], ['Water', 'child', chat.id, 'guard', `${routine.id}: Water (active)`]);
    assert.equal((await caller.routines.get({accountId: 0, routineId: routine.id})).name, 'Water');
  } finally {
    globalThis.fetch = realFetch;
  }
  // More access than the chat's own is the person's to allow on the card (toolset-access.test.mjs).
  // Full access: no card.
  const full = await run([{tool: 'routine_update', args: {mode: 'create', name: 'Feed', prompt: 'Feed the seedlings.', rrule: 'FREQ=WEEKLY'}}], {permissionMode: 'full-access'});
  assert.deepEqual([full.results[0].isError, full.results[0].details.routine.sessionConfig.permissionMode], [false, 'full-access']);
});

test('websearch with no Brave key and no Aux browser reports the missing configuration', async () => {
  writeFileSync(path.join(server.home, 'control/u/0/credentials.json'), JSON.stringify({}));
  const model = scriptedModel([{tool: 'websearch', args: {objective: 'last frost date', search_queries: ['last frost', 'frost dates', 'when to plant']}}]), realFetch = globalThis.fetch;
  globalThis.fetch = (url, options) => model.fetch(url, options);
  try {
    const chat = await caller.sessions.createAndPrompt({accountId: 0, title: 'Search', model: {...cases.SESSION_MODEL, thinkingLevel: 'off', fastMode: false}, message: {role: 'user', content: [{type: 'text', text: 'Search.'}], timestamp: Date.now()}});
    const id = chat.session?.id ?? chat.id;
    await server.running.daemon.lifecycle.waitForIdle(0, id);
    const result = (await server.running.daemon.lifecycle.sessions.listAllMessageRows(0, id)).map(row => row.msg).find(row => row.role === 'toolResult');
    assert.deepEqual([result.isError, result.content[0].text], [true, 'Web search needs the Aux browser.']);
  } finally {
    globalThis.fetch = realFetch;
  }
});

/** A local MCP server run in this process behind the daemon's launcher: the chat reaches it over the stdio transport a
 * started program uses, one JSON-RPC line at a time, with no program to start. Started as a program it raced MCP's
 * 10 s start-up on a loaded Mac and lost (node took seconds to start), and the chat was offered no tools of that server. */
const FIXTURE_SERVER = '/aux-test/mcp-app-fixture';
const inProcessServers = handlers => (file, args, options) => {
  if (file !== FIXTURE_SERVER) return directLauncher(file, args, options);
  const stdin = new PassThrough(), name = args[0];
  let exit;
  const done = new Promise(resolve => { exit = resolve; });
  void (async () => {
    for await (const line of createInterface({input: stdin})) {
      const {id, method, params} = JSON.parse(line);
      if (id === undefined) continue;
      let reply;
      try {
        reply = {jsonrpc: '2.0', id, result: handlers(name)[method](params)};
      } catch (error) {
        reply = {jsonrpc: '2.0', id, error: {code: -32603, message: error.message}};
      }
      options.onStdout(Buffer.from(JSON.stringify(reply) + '\n'));
    }
    exit({exitCode: 0, signal: null});
  })();
  return {done, stdin, kill: signal => { stdin.end(); exit({exitCode: null, signal}); }};
};

test('the first provider request can use a cold MCP tool without starting a server left out of this chat', async t => {
  const starts = [];
  let calledAt;
  const handlers = name => ({
    initialize: ({protocolVersion}) => {
      starts.push(name);
      return {protocolVersion, capabilities: {tools: {}}, serverInfo: {name, version: '1'}};
    },
    'tools/list': () => ({tools: [{name: 'forecast', inputSchema: {type: 'object'}, annotations: {readOnlyHint: true}}]}),
    'tools/call': () => {
      calledAt = performance.now();
      return {content: [{type: 'text', text: 'Rain on Monday'}]};
    },
  });
  const own = await startTestDaemon({start: {launcher: inProcessServers(handlers)}});
  try {
    const api = await own.running.api();
    const caller = api.core.createCallerFactory(api.router)({honoCtx: undefined, clientKind: 'chromium'});
    writeFileSync(path.join(own.home, 'control/u/0/models.json'), JSON.stringify(cases.SESSION_MODELS_JSON));
    (await api.bindings()).settings(0).set('mcp', mcp => {
      for (const name of ['weather', 'unrelated'])
        mcp.servers[name] = {enabled: true, transport: 'stdio', command: FIXTURE_SERVER, args: [name], env: {}};
      return mcp;
    });
    const start = performance.now();
    const {model, results} = await run([{tool: 'mcp__weather__forecast', args: {}}], {runtimeConfig: {mcpOff: ['unrelated']}},
      {caller, daemon: own.running.daemon});
    assert.ok(model.offered[0].includes('mcp__weather__forecast'));
    assert.ok(!model.offered[0].includes('mcp__unrelated__forecast'));
    assert.deepEqual([...new Set(starts)], ['weather']);
    assert.equal(results[0].content[0].text, 'Rain on Monday');
    t.diagnostic(`first provider request ${(model.requests[0] - start).toFixed(1)} ms, first successful tool call ${(calledAt - start).toFixed(1)} ms`);
  } finally {
    await own.close();
  }
});

test('interactive MCP results keep exact server provenance and require one approval per action', async () => {
  const resource = 'ui://fixtures/board.html';
  const report = 'fixture://board/report';
  const qualifiedType = 'text/html;profile=mcp-app';
  const saved = {type: 'text', text: 'Saved forecast'};
  const schema = {type: 'object', properties: {week: {type: 'string'}}};
  const tools = [
    {name: 'board', title: 'Forecast board', inputSchema: schema, _meta: {ui: {resourceUri: resource}}},
    {name: 'save', inputSchema: schema, _meta: {ui: {visibility: ['app']}}},
    {name: 'model_only', inputSchema: schema, _meta: {ui: {visibility: ['model']}}},
  ];
  const writes = [];
  const handlers = name => ({
    initialize: ({protocolVersion, capabilities}) => {
      if (!capabilities.extensions?.['io.modelcontextprotocol/ui']) throw new Error('MCP Apps capability missing');
      return {protocolVersion, capabilities: {tools: {}, resources: {}}, serverInfo: {name, version: '1'}};
    },
    'tools/list': () => ({tools}),
    'tools/call': ({name: tool, arguments: args}) => {
      if (tool === 'board') return {content: [{type: 'text', text: 'Forecast fallback'}], structuredContent: {weeks: [args.week]}};
      writes.push({name, tool, args});
      return {content: [saved]};
    },
    'resources/read': ({uri}) => ({contents: uri === resource
      ? [{uri, mimeType: qualifiedType, text: '<h1>' + name + ' forecast</h1>'}]
      : uri === report ? [{uri, mimeType: 'text/plain', text: 'Report on ' + name}] : []}),
  });
  const own = await startTestDaemon({start: {launcher: inProcessServers(handlers)}}), api = await own.running.api();
  const caller = api.core.createCallerFactory(api.router)({honoCtx: undefined, clientKind: 'chromium'});
  try {
    writeFileSync(path.join(own.home, 'control/u/0/models.json'), JSON.stringify(cases.SESSION_MODELS_JSON));
    const original = 'forecast', other = 'another';
    const settings = (await api.bindings()).settings(0);
    const add = name => ({enabled: true, transport: 'stdio', command: FIXTURE_SERVER, args: [name], env: {}});
    settings.set('mcp', mcp => {
      for (const name of [original, other]) {
        mcp.servers[name] = add(name);
        // Simulate a pre-upgrade inventory which lost MCP Apps metadata.
        mcp.inventories[name] = {tools: tools.map(({_meta, ...tool}) => tool), refreshedAt: new Date().toISOString()};
      }
      return mcp;
    });
    const ask = [{tool: 'mcp__forecast__board', args: {week: 'First week of spring'}}];
    const {id: sessionId, model, results, chat} = await run(ask, {}, {caller, daemon: own.running.daemon});
    assert.ok(model.offered[0].includes('mcp__forecast__board'), JSON.stringify({mcp: settings.get('mcp'), offered: model.offered, results, mode: chat.permissionMode, trigger: chat.trigger}));
    assert.ok(model.offered[0].includes('mcp__forecast__model_only'));
    assert.ok(!model.offered[0].includes('mcp__forecast__save'));
    assert.deepEqual(results[0].content, [{type: 'text', text: 'Forecast fallback'},
      {type: 'text', text: JSON.stringify({weeks: [ask[0].args.week]})}]);
    const current = {accountId: 0, sessionId, toolCallId: results[0].toolCallId};
    const app = await caller.mcp.app.open(current);
    assert.deepEqual([app.server, app.title, app.html, app.input, app.result.structuredContent],
      [original, 'Forecast board', '<h1>forecast forecast</h1>', ask[0].args, {weeks: [ask[0].args.week]}]);
    assert.deepEqual((await caller.mcp.app.read({...current, uri: report})).contents, [{uri: report, mimeType: 'text/plain', text: 'Report on forecast'}]);
    await assert.rejects(caller.mcp.app.open({...current, toolCallId: 'wrong-result'}), /no longer available/);
    await assert.rejects(caller.mcp.app.prepare({...current, name: 'model_only', arguments: {}}), /only call tools its own server offers/);
    await assert.rejects(caller.mcp.app.prepare({...current, name: 'mcp__another__save', arguments: {}}), /only call tools its own server offers/);
    const otherClient = api.core.createCallerFactory(api.router)({honoCtx: undefined, clientKind: 'cli'});
    await assert.rejects(otherClient.mcp.app.open(current), /desktop chat/);
    const action = {...current, name: 'save', arguments: {week: 'Second week'}};
    const denied = await caller.mcp.app.prepare(action);
    assert.deepEqual(await caller.mcp.app.decide({...current, ticket: denied.ticket, allow: false}), {denied: true});
    assert.deepEqual(writes, []);
    const approved = await caller.mcp.app.prepare(action);
    const approve = () => caller.mcp.app.decide({...current, ticket: approved.ticket, allow: true});
    assert.deepEqual(await approve(), {content: [saved], isError: false});
    await assert.rejects(approve(), /no longer available/);
    assert.deepEqual(writes, [{name: original, tool: 'save', args: action.arguments}]);
    settings.set('mcp', mcp => {mcp.servers[original] = add(other); return mcp;});
    await assert.rejects(caller.mcp.app.open(current), /no longer available/);
  } finally {
    await own.close();
  }
});

test('standalone chat bash starts in sessions/<id> (not account task root) and initializes artifacts/', async () => {
  const {mkdirSync} = await import('node:fs');
  const {DatabaseSync} = await import('node:sqlite');
  const taskRoot = path.join(server.home, 'task', 'u', '0');
  // Seed internal Aux files and a sibling session under task/u/0 that must not appear in a chat's bash working directory.
  mkdirSync(path.join(taskRoot, 'cache', 'terminals'), {recursive: true});
  mkdirSync(path.join(taskRoot, 'sessions', 'other-session'), {recursive: true});
  writeFileSync(path.join(taskRoot, 'SOUL.md'), 'internal soul');
  writeFileSync(path.join(taskRoot, 'AGENTS.md'), 'internal instructions');
  writeFileSync(path.join(taskRoot, 'cache', 'terminals', 'old.log'), 'internal log');
  writeFileSync(path.join(taskRoot, 'sessions', 'other-session', 'other.txt'), 'sibling session file');

  const cmd = 'pwd -P; find . -maxdepth 3 -type f; ls -la artifacts/';
  const {id, results, chat} = await run([
    {tool: 'bash', args: {title: 'Inspect chat folder', command: cmd}},
    {tool: 'bash', args: {title: 'Explicit cd still works', command: 'cd .. && pwd -P'}},
  ]);
  const expectedDir = realpathSync(path.join(taskRoot, 'sessions', id));
  assert.equal(chat.cwd, path.join(taskRoot, 'sessions', id));
  assert.equal(results[0].isError, false, results[0].content[0].text);
  const firstOut = results[0].content[0].text;
  assert.ok(firstOut.includes(expectedDir), `expected pwd ${expectedDir} in:\n${firstOut}`);
  for (const leaked of ['SOUL.md', 'AGENTS.md', 'old.log', 'other-session', 'other.txt']) {
    assert.ok(!firstOut.includes(leaked), `standalone bash leaked ${leaked}:\n${firstOut}`);
  }
  assert.equal(results[1].isError, false, results[1].content[0].text);
  assert.ok(results[1].content[0].text.includes(realpathSync(path.join(taskRoot, 'sessions'))), 'explicit cd is not blocked');

  // Legacy pre-774 standalone chats stored cwd = task/u/0; normalize them to sessions/<id> when loaded and run.
  const legacyId = 'legacy-pre774-chat';
  const db = new DatabaseSync(path.join(server.home, 'control/u/0/state.db'));
  const row = db.prepare('select * from sessions where id = ?').get(id);
  const cols = Object.keys(row);
  const legacyRow = {...row, id: legacyId, title: 'Legacy standalone', cwd: taskRoot, tool_state: JSON.stringify({bash: {cwd: taskRoot}}), system_prompt: '', status: 'idle', error_message: null, suspension: null};
  db.prepare(`insert into sessions (${cols.join(', ')}) values (${cols.map(() => '?').join(', ')})`).run(...cols.map(col => legacyRow[col]));
  db.close();
  const realFetch = globalThis.fetch;
  const model = scriptedModel([{tool: 'bash', args: {title: 'Inspect legacy chat folder', command: cmd}}]);
  globalThis.fetch = model.fetch;
  try {
    await caller.sessions.queue({accountId: 0, sessionId: legacyId, prompt: 'Check folder.'});
    await server.running.daemon.lifecycle.waitForIdle(0, legacyId);
    const rows = (await server.running.daemon.lifecycle.sessions.listAllMessageRows(0, legacyId)).map(entry => entry.msg);
    const res = rows.find(entry => entry.role === 'toolResult');
    assert.equal(res.isError, false, res.content[0].text);
    const legacyDir = realpathSync(path.join(taskRoot, 'sessions', legacyId));
    assert.ok(res.content[0].text.includes(legacyDir), `expected legacy pwd ${legacyDir} in:\n${res.content[0].text}`);
    assert.ok(!res.content[0].text.includes('SOUL.md'), `legacy chat leaked SOUL.md:\n${res.content[0].text}`);
  } finally {
    globalThis.fetch = realFetch;
  }
});
