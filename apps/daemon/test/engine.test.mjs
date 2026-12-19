import assert from 'node:assert/strict';

import {mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync} from 'node:fs';

import os from 'node:os';

import path from 'node:path';

import {test} from 'node:test';

import {REPO, loadBundle} from './helpers.mjs';

const engine = await (await loadBundle()).loadEngine();

import {MODEL, SEQUENCES, TOOLS, call, fakeClock, reply, scripted, text, usage} from './engine-fixtures.mjs';

function withTimesRanked(value) {
  const order = new Map();
  return JSON.parse(JSON.stringify(value), (key, item) => {
    if (key !== 'timestamp' || typeof item !== 'number') return item;
    if (!order.has(item)) order.set(item, order.size);
    return `t${order.get(item)}`;
  });
}

const user = words => ({role: 'user', content: [{type: 'text', text: words}], timestamp: Date.now()});

const gate = () => { let open; const wait = new Promise(resolve => { open = resolve; }); return {wait, open}; };

function session(replies, extra = {}) {
  const memory = engine.memoryChatStore(), seen = [], events = [], clock = {advance() {}};
  const made = new engine.ChatSession({model: MODEL, systemPrompt: () => 'You are Aux.', tools: TOOLS, streamFn: scripted(clock, replies, seen), store: memory.store, sleep: async () => {}, ...extra});
  made.subscribe(event => events.push(event));
  return {made, seen, events, ...memory};
}

const roles = rows => rows.map(row => row.role === 'turn-lifecycle' ? `lifecycle:${row.event}` : row.role === 'assistant' ? `assistant:${row.stopReason}` : row.role);

const until = async (condition, what) => {
  for (const deadline = Date.now() + 20_000; !condition();) {
    if (Date.now() > deadline) throw Error(`never happened: ${what}`);
    await new Promise(resolve => setImmediate(resolve));
  }
};

test('a pull request watch receipt waits for its system message to reach the transcript', async () => {
  const {made, state} = session([reply([text('Understood.')])]);
  const id = 'a74a5ef2-643d-43fa-8e07-1fbf5b5ebbe4';
  const committed = made.waitForInputCommit(message => message.metadata?.watchEventId === id);
  const message = {role: 'system-message', kind: 'pull_request_watch', metadata: {watchEventId: id}, content: 'Pull request #17 was closed.', timestamp: 1000};
  const turn = made.prompt(message);
  try {
    await Promise.race([committed.promise, turn.then(() => { throw Error('The run finished without its commit receipt'); })]);
    assert.ok(state.rows.some(row => row.metadata?.watchEventId === id));
  } finally {
    committed.cancel();
    await turn;
  }
});

test('a user photo reaches the model from the chat folder, while the transcript keeps the attachment reference', async () => {
  const folder = mkdtempSync(path.join(os.tmpdir(), 'aux-attachment-turn-'));
  const photo = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jF7sAAAAASUVORK5CYII=';
  const attached = {type: 'file', id: 'picture', name: 'portrait.png', path: './attachments/portrait.png'};
  const escaped = {type: 'file', id: 'link', name: 'link.png', path: './attachments/link.png'};
  const prompt = 'Open PhotoCraft and sketch the portrait.';
  try {
    mkdirSync(path.join(folder, 'attachments'));
    writeFileSync(path.join(folder, attached.path), Buffer.from(photo, 'base64'));
    writeFileSync(path.join(folder, 'outside.png'), Buffer.from(photo, 'base64'));
    symlinkSync('../outside.png', path.join(folder, escaped.path));
    const model = {...MODEL, input: ['text', 'image']};
    const first = session([reply([text('Done.')])], {attachmentFolder: folder, model});
    await first.made.prompt([{role: 'user-message-metadata', attachments: [attached, escaped], timestamp: 1}, user(prompt)]);
    const message = first.seen[0].messages.findLast(row => row.role === 'user');
    assert.deepEqual(message.content.filter(part => part.type === 'image'), [{type: 'image', data: photo, mimeType: 'image/png'}]);
    assert.match(message.content.map(part => part.text).join('\n'), /Open PhotoCraft[\s\S]*Attached image: "\.\/attachments\/portrait\.png"/);
    // A file is named by its full path in the chat's folder, for a model whose tools run anywhere.
    assert.match(message.content[0].text, /Read each file below before answering/);
    assert.match(message.content[0].text, /"\/[^"]*\/attachments\/link\.png"/);
    assert.doesNotMatch(message.content[0].text, /portrait\.png/);
    assert.deepEqual(first.state.rows.find(row => row.role === 'user-message-metadata').attachments, [attached, escaped]);
    assert.ok(!JSON.stringify(first.state.rows).includes(photo));

    const followUp = session([reply([text('Done.')])], {attachmentFolder: folder, model});
    await followUp.made.prompt({...user(prompt), attachments: [attached]});
    assert.deepEqual(followUp.seen[0].messages.findLast(row => row.role === 'user').content.at(-1), {type: 'image', data: photo, mimeType: 'image/png'});

    const textOnly = session([reply([text('Done.')])], {attachmentFolder: folder});
    await textOnly.made.prompt({...user(prompt), attachments: [attached]});
    const parts = textOnly.seen[0].messages.findLast(row => row.role === 'user').content;
    assert.equal(parts.some(part => part.type === 'image'), false);
    assert.match(parts[0].text, /Read each file[\s\S]*"\/[^"]*\/attachments\/portrait\.png"/);
  } finally {
    rmSync(folder, {recursive: true, force: true});
  }
});

test('a turn: running, the lifecycle rows around what is written, idle; the request carries the runtime prompt', async () => {
  const {made, state, seen, events} = session([reply([text('Two plus ', 'two is ', 'four.')])]);
  await made.prompt(user('What is two plus two?'));
  assert.deepEqual(roles(state.rows), ['lifecycle:started', 'user', 'assistant:stop', 'lifecycle:finished']);
  assert.deepEqual([state.statuses, made.status, state.turns.length, state.turns[0].finished], [['running', 'idle'], 'idle', 1, {filesChanged: []}]);
  assert.deepEqual([seen.length, seen[0].messages[0].role, seen[0].messages[0].content, seen[0].messages.at(-1).content[0].text], [1, 'system', 'You are Aux.', 'What is two plus two?']);
  // The system message the loop adds is the context's, never a transcript row; the finished row is written, not sent.
  assert.ok(!state.rows.some(row => row.role === 'system'), 'the system message was written into the transcript');
  assert.ok(!events.some(event => event.message?.role === 'turn-lifecycle' && event.message.event === 'finished'), 'the finished row was sent');
  assert.deepEqual([events[0].type, events.at(-1).type, made.messages.length], ['message_end', 'agent_end', 3]);
  assert.deepEqual(new Set(state.rows.filter(row => row.role === 'turn-lifecycle').map(row => row.turnId)).size, 1);
});

test('restart of an open turn without its user row commits the saved prompt once', async () => {
  const restored = session([reply([text('After restart.')])]);
  await restored.made.resumeAfterCrash('saved-turn-id', [user('The saved request.')]);
  assert.deepEqual(roles(restored.state.rows), ['user', 'assistant:stop', 'lifecycle:finished']);
  assert.equal(restored.state.turns[0].turnId, 'saved-turn-id');
  assert.equal(restored.seen[0].messages.at(-1).content[0].text, 'The saved request.');
});

test('a persisted legacy decision ID remains answerable after restart', () => {
  const restored = session([], {status: 'suspended', suspension: {suspensionId: 'legacy-card', kind: 'ask-user-question', toolCallId: 'question', request: {}, createdAt: new Date().toISOString()}});
  restored.made.resolveSuspension('question', {answers: []}, 'legacy-card');
  assert.equal(restored.state.suspension.resolvedAt !== undefined, true);
  assert.throws(() => restored.made.resolveSuspension('question', {answers: []}, 'legacy-card'), /No pending request/);
});

test('a timed-out browser step expires its own confirmation; the next card remains independently answerable', async () => {
  const {createReplSession} = await (await loadBundle()).loadRepl();
  const repl = await createReplSession({timeoutMs: 30});
  const hold = gate(), {made, state} = session([{...reply([text('Finished.')]), hold: hold.wait}]);
  const turn = made.prompt(user('Use the test form.'));
  try {
    await until(() => made.status === 'running', 'active chat');
    const expired = new AbortController();
    const first = made.suspend('action-confirmation', 'first-control', {}, {signal: expired.signal});
    const expiredId = state.suspension.id;
    const rejected = assert.rejects(first, /step ended/);
    const result = await repl.run('await new Promise(() => {})', {onStepEnd: () => expired.abort(Error('step ended'))});
    assert.match(result.content[0].text, /Timed out after 30ms/);
    await rejected;
    assert.equal(made.status, 'running');
    assert.equal(state.suspension.error, 'step ended');
    assert.equal(state.suspension.response, undefined);

    const answered = new AbortController();
    const next = made.suspend('action-confirmation', 'next-control', {}, {signal: answered.signal});
    assert.throws(() => made.resolveSuspension('first-control', {verdict: 'confirm'}, expiredId), /No pending request/);
    made.resolveSuspension('next-control', {verdict: 'confirm'}, state.suspension.id);
    const unrelated = made.suspend('ask-user-question', 'question', {});
    answered.abort(Error('late cleanup'));
    assert.equal(made.status, 'suspended');
    assert.equal(state.suspension.toolCallId, 'question');
    made.resolveSuspension('question', {answers: []}, state.suspension.id);
    assert.deepEqual(await next, {verdict: 'confirm'});
    assert.deepEqual(await unrelated, {answers: []});
  } finally {
    hold.open();
    await turn;
    await repl.dispose();
  }
});

test('tool calls: results written with the reply, the turn resumed after text, the prefix of the next request unchanged', async () => {
  const {made, state, seen} = session([reply([text('I will look it up.'), call('c1', 'fixture_lookup', {name: 'note'}), call('c2', 'fixture_fail', {name: 'missing'})], 'toolUse'), reply([text('Done.')])]);
  await made.prompt(user('Look up both.'));
  assert.deepEqual(roles(state.rows), ['lifecycle:started', 'user', 'assistant:toolUse', 'toolResult', 'toolResult', 'assistant:stop', 'lifecycle:finished']);
  const results = state.rows.filter(row => row.role === 'toolResult');
  assert.deepEqual(results.map(row => [row.toolCallId, row.isError, row.content[0].text]), [['c1', false, 'hello'], ['c2', true, 'No such note: missing']]);
  // What the second request is sent begins with exactly what the first was sent.
  const sent = seen.map(request => JSON.stringify(request.messages));
  assert.ok(sent[1].startsWith(sent[0].slice(0, -1)), 'the second request does not extend the first');
  assert.equal(made.status, 'idle');
});

for (const path of ['ordinary call', 'approval restored after restart', 'safe call replayed after restart']) {
  test(`a returned tool error stays an error: ${path}`, async () => {
    const tool = {...TOOLS[0], name: 'read_file', execute: async () => ({content: [{type: 'text', text: 'Could not read the file.'}], details: {reason: 'missing'}, isError: true})};
    const holder = {role: 'assistant', content: [{type: 'toolCall', id: 'r1', name: tool.name, arguments: {name: 'note'}}], stopReason: 'toolUse', usage: usage(1, 1), timestamp: 1};
    const restored = path !== 'ordinary call';
    const checked = session([
      ...restored ? [] : [reply([call('r1', tool.name, {name: 'note'})], 'toolUse')], reply([text('I could not read it.')]),
    ], {tools: [tool], fitResult: (_message, _tool, _id, result) => ({content: result.content, details: result.details}),
      ...path === 'approval restored after restart' ? {status: 'suspended', suspension: {id: 'approval', kind: 'approval', toolCallId: 'r1', request: {}, createdAt: new Date().toISOString(), beforeExecution: true}} : {}});
    if (restored) checked.made.messages.push(user('Read the note.'), holder);
    if (path === 'approval restored after restart') {
      checked.made.resolveSuspension('r1', {choice: 'allow'});
      await checked.made.reenter();
    } else if (path === 'safe call replayed after restart') await checked.made.resumeAfterCrash();
    else await checked.made.prompt(user('Read the note.'));
    await until(() => checked.made.status === 'idle', 'the turn finished');
    const result = checked.state.rows.find(row => row.role === 'toolResult');
    assert.equal(result.isError, true);
    assert.deepEqual(result.content, [{type: 'text', text: 'Could not read the file.'}]);
    assert.deepEqual(result.details, {reason: 'missing'});
    assert.equal(checked.seen.at(-1).messages.find(row => row.role === 'toolResult').isError, true, 'the model receives the error too');
  });
}

test('the gate: a denied call becomes its error result; an asked one suspends the chat until the user answers', async () => {
  const denied = session([reply([call('c1', 'fixture_lookup', {name: 'note'})], 'toolUse'), reply([text('I may not.')])], {permit: () => 'deny'});
  await denied.made.prompt(user('Look.'));
  assert.match(denied.state.rows.find(row => row.role === 'toolResult').content[0].text, /^Permission denied: fixture_lookup/);

  const asked = session([reply([call('c1', 'fixture_lookup', {name: 'note'})], 'toolUse'), reply([text('The note says hello.')])], {permit: () => 'ask'});
  const running = asked.made.prompt(user('Look.'));
  await until(() => asked.made.status === 'suspended', 'the chat suspends');
  const {suspension} = asked.state;
  assert.deepEqual([suspension.kind, suspension.toolCallId, suspension.request, suspension.beforeExecution, suspension.response], ['approval', 'c1', {scope: {type: 'tool', tool: 'fixture_lookup', args: {name: 'note'}}}, true, undefined]);
  assert.throws(() => asked.made.resolveSuspension('another-call', {choice: 'allow'}), {code: 'NOT_FOUND'});
  asked.made.resolveSuspension('c1', {choice: 'allow'});
  await running;
  assert.deepEqual([asked.state.statuses, asked.state.suspension, asked.state.rows.find(row => row.role === 'toolResult').content[0].text], [['running', 'suspended', 'running', 'idle'], null, 'hello']);

  const refused = session([reply([call('c1', 'fixture_lookup', {name: 'note'})], 'toolUse'), reply([text('Understood.')])], {permit: () => 'ask'});
  const waiting = refused.made.prompt(user('Look.'));
  await until(() => refused.made.status === 'suspended', 'the chat suspends');
  refused.made.resolveSuspension('c1', {choice: 'deny'});
  await waiting;
  assert.match(refused.state.rows.find(row => row.role === 'toolResult').content[0].text, /did not allow fixture_lookup/);
});

test('Stop settles the turn and its stream without keeping the cut-off reply', async () => {
  const hold = gate(), stopped = session([{...reply([text('Once upon a time, ')]), hold: hold.wait}]);
  const running = stopped.made.prompt(user('Write a long story.'));
  await until(() => stopped.events.some(event => event.type === 'message_update'), 'the answer starts');
  stopped.made.interrupt();
  const seenAtStop = stopped.events.length;
  assert.equal(stopped.made.status, 'interrupted', 'the status waited for the loop');
  await running;
  // The reply the person stopped is neither written nor kept (10.1).
  assert.ok(!stopped.state.rows.some(row => row.role === 'assistant'), 'the stopped reply was written');
  assert.deepEqual([stopped.state.statuses, stopped.made.messages.some(message => message.role === 'assistant'), stopped.state.turns[0].finished],
    [['running', 'interrupted'], false, {filesChanged: [], interrupted: true}]);
  assert.deepEqual(stopped.events.slice(seenAtStop), [{type: 'agent_end', messages: [], interrupted: true}]);

  const inTool = gate(), slowTool = {...TOOLS[0], name: 'slow', execute: (id, args, signal) => new Promise((resolve, reject) => { inTool.open(); signal.addEventListener('abort', () => reject(Error('stopped')), {once: true}); })};
  const working = session([reply([call('c9', 'slow', {name: 'x'})], 'toolUse')], {tools: [slowTool]});
  const run = working.made.prompt(user('Do the slow thing.'));
  await inTool.wait;
  working.made.interrupt();
  await run;
  const results = working.state.rows.filter(row => row.role === 'toolResult');
  assert.deepEqual([results.length, results[0].toolCallId, results[0].isError], [1, 'c9', true]);
  // The system's stop waits for the loop and ends as aborted.
  const away = gate(), archived = session([{...reply([text('Thinking')]), hold: away.wait}]);
  const going = archived.made.prompt(user('Hello.'));
  await until(() => archived.made.messages.length >= 2, 'the run starts');
  await archived.made.abort();
  await going;
  assert.equal(archived.made.status, 'aborted');
  // Its turn is finished like any other, so nothing kept for it while it ran outlives it.
  assert.deepEqual(archived.state.turns[0].finished, {filesChanged: []});
});

test('Stop settles while an API provider is still opening its stream', {timeout: 3000}, async () => {
  const entered = Promise.withResolvers(), release = gate();
  const {made, events, state} = session([], {streamFn: async (_model, _context, {signal}) => {
    entered.resolve(signal);
    await release.wait;
    const stream = engine.createAssistantMessageEventStream();
    stream.end();
    return stream;
  }});
  const running = made.prompt(user('Start a stream.'));
  try {
    const signal = await entered.promise;
    made.interrupt();
    await running;
    assert.equal(signal.aborted, true);
    assert.deepEqual(events.at(-1), {type: 'agent_end', messages: [], interrupted: true});
    assert.equal(state.rows.some(row => row.role === 'assistant'), false);
  } finally {
    release.open();
  }
});

test('a message sent while a stopped run winds down is never refused: it waits, then begins the next run; another Stop leaves it queued (9.1)', async () => {
  // A tool that takes a moment to honour Stop, and a model whose calls after Stop end at once as aborted.
  const stopping = replies => {
    const started = gate(), seen = [], base = scripted({advance() {}}, replies, seen);
    const slow = {...TOOLS[0], name: 'slow', execute: (_id, _args, signal) => new Promise(resolve => {
      started.open();
      signal.addEventListener('abort', () => setTimeout(() => resolve({content: [{type: 'text', text: 'stopped'}], details: {}}), 30), {once: true});
    })};
    const streamFn = (model, context, options) => {
      if (!options?.signal?.aborted) return base(model, context, options);
      const stream = engine.createAssistantMessageEventStream();
      stream.push({type: 'error', reason: 'aborted', error: {role: 'assistant', content: [], api: MODEL.api, provider: MODEL.provider, model: MODEL.id, usage: usage(0, 0), stopReason: 'aborted', errorMessage: 'Request was aborted', timestamp: Date.now()}});
      stream.end?.();
      return stream;
    };
    return {...session([], {tools: [slow], streamFn}), started, seen};
  };
  const said = request => request.messages.filter(message => message.role === 'user').map(message => message.content[0].text);
  const stopped = stopping([reply([call('c1', 'slow', {name: 'x'})], 'toolUse'), reply([text('On it.')])]);
  const first = stopped.made.prompt(user('Start.'));
  await stopped.started.wait;
  stopped.made.interrupt();
  assert.deepEqual([stopped.made.status, stopped.made.acceptsSteering], ['interrupted', false]);
  await stopped.made.steer(user('Then this.'));
  stopped.made.followUp(user('And this.'));
  const next = stopped.made.prompt(user('Last.'));
  assert.equal(stopped.state.queues.queuedMessages.length, 3, 'each waits in the stored queue meanwhile');
  await first;
  await next;
  assert.deepEqual([said(stopped.seen.at(-1)), stopped.made.status, stopped.made.queuedMessages.length], [['Start.', 'Then this.', 'And this.', 'Last.'], 'idle', 0]);
  // A second Stop before the loop has ended: nothing starts, and the message stays queued for the person.
  const again = stopping([reply([call('c1', 'slow', {name: 'x'})], 'toolUse'), reply([text('Never.')])]);
  const running = again.made.prompt(user('Start.'));
  await again.started.wait;
  again.made.interrupt();
  const waiting = again.made.prompt(user('Then this.'));
  again.made.interrupt();
  await running;
  await waiting;
  assert.deepEqual([again.seen.length, again.made.status, again.made.queuedMessages.map(message => message.content[0].text)], [1, 'interrupted', ['Then this.']]);
  // An interrupting steer, then Stop before the loop has ended: its message waits in the stored steering queue, shown once
  // by its steering row and not again as a queued message.
  const steered = stopping([reply([call('c1', 'slow', {name: 'x'})], 'toolUse'), reply([text('Never.')])]);
  const busy = steered.made.prompt(user('Start.'));
  await steered.started.wait;
  const interrupting = steered.made.interruptSteer(user('Do this instead.'));
  await until(() => steered.made.status === 'interrupted', 'the steer stops the run');
  steered.made.interrupt();
  await interrupting;
  await busy;
  assert.deepEqual([steered.seen.length, steered.state.queues.steeringMessages.map(message => message.content[0].text), steered.state.queues.queuedMessages], [1, ['Do this instead.'], []]);
  // Edited and moved in the queue while the loop winds down: the next run takes them as the queue has them.
  const edited = stopping([reply([call('c1', 'slow', {name: 'x'})], 'toolUse'), reply([text('Both.')])]);
  const going = edited.made.prompt(user('Start.'));
  await edited.started.wait;
  edited.made.interrupt();
  const one = user('First.'), two = {...user('Second.'), timestamp: one.timestamp + 1};
  edited.made.followUp(one);
  const after = edited.made.prompt(two);
  edited.made.setQueuedMessages([{...two, content: [{type: 'text', text: 'Second, edited.'}]}, one]);
  await going;
  await after;
  assert.deepEqual([said(edited.seen.at(-1)).slice(-2), edited.made.queuedMessages.length], [['Second, edited.', 'First.'], 0]);
  // A next run that cannot start is shown as the chat's error, and its message stays queued.
  const failing = stopping([reply([call('c1', 'slow', {name: 'x'})], 'toolUse')]);
  const started = failing.made.prompt(user('Start.'));
  await failing.started.wait;
  failing.made.interrupt();
  failing.store.startTurn = () => { throw Error('The disk is full.'); };
  failing.made.followUp(user('Then this.'));
  await started;
  await until(() => failing.events.some(event => event.type === 'agent_error'), 'the failure is shown');
  assert.deepEqual([failing.events.find(event => event.type === 'agent_error').errorMessage, failing.made.queuedMessages.map(message => message.content[0].text)], ['The disk is full.', ['Then this.']]);
});

test('a steer is recorded at once and delivered after the current tool calls; a queued message is delivered when the run would end', async () => {
  const inTool = gate(), release = gate();
  const waitingTool = {...TOOLS[0], name: 'wait', execute: async () => { inTool.open(); await release.wait; return {content: [{type: 'text', text: 'done'}], details: {}}; }};
  const {made, state, seen} = session([reply([call('c1', 'wait', {name: 'x'})], 'toolUse'), reply([text('Switching to tea.')]), reply([text('And the queued one.')])], {tools: [waitingTool]});
  const running = made.prompt(user('Make coffee.'));
  await inTool.wait;
  assert.equal(await made.steer(user('Actually, tea.')), 'steered');
  assert.equal(made.followUp(user('Then wash up.')), 'queued');
  const record = state.rows.find(row => row.role === 'steering');
  assert.deepEqual([record.content[0].text, typeof record.id, state.queues.steeringMessages.length, state.queues.queuedMessages.length], ['Actually, tea.', 'string', 1, 1]);
  assert.deepEqual([state.queues.steeringMessages[0].metadata.steer, state.queues.steeringMessages[0].metadata.steeringMessageId], [true, record.id]);
  release.open();
  await running;
  const said = request => request.messages.filter(message => message.role === 'user').map(message => message.content[0].text);
  assert.deepEqual(seen.map(said), [['Make coffee.'], ['Make coffee.', 'Actually, tea.'], ['Make coffee.', 'Actually, tea.', 'Then wash up.']]);
  assert.deepEqual([state.queues, made.status], [{queuedMessages: [], steeringMessages: []}, 'idle']);
  // The steer came after the tool's result, not in the middle of it.
  const order = roles(state.rows).filter(role => ['toolResult', 'user', 'steering'].includes(role));
  assert.deepEqual(order, ['user', 'steering', 'toolResult', 'user', 'user']);
  // With nothing running, a steer or a queued message is simply a prompt.
  const idle = session([reply([text('Hello.')])]);
  assert.equal(await idle.made.steer(user('Hi.')), 'started_prompt');
  await until(() => idle.made.status === 'idle' && idle.state.turns[0]?.finished, 'the prompt runs');
});

test('a message that arrives during the goal\'s check or the end-of-run compaction stays queued; a Stop then keeps it queued and unsent', async () => {
  let made, checks = 0;
  // The goal's check of the turn: a steer arrives while it decides, and waits for the server to go on with it.
  const checked = session([reply([text('First.')])], {afterTurn: async () => {
    if (checks++ === 0) assert.equal(await made.steer(user('One more thing.')), 'steered');
    return undefined;
  }});
  made = checked.made;
  await made.prompt(user('Start.'));
  assert.deepEqual([made.status, made.steeringMessages.length, checked.state.queues.steeringMessages.length, checked.seen.length], ['idle', 1, 1, 1]);
  // The compaction at the run's end: a message is queued, then the person stops the chat.
  const compacting = session([reply([text('x'.repeat(800))])], {
    summarize: async () => { assert.equal(made.followUp(user('Later.')), 'queued'); made.interrupt(); return 'summary'; },
    compaction: {enabled: true, background: false, reserveTokens: 10, keepRecentTokens: 1, threshold: 120}});
  made = compacting.made;
  await made.prompt(user('Say a lot.'));
  assert.deepEqual([made.status, compacting.state.queues.queuedMessages.map(message => message.content[0].text), compacting.seen.length], ['interrupted', ['Later.'], 1]);
  assert.ok(!compacting.state.rows.some(row => row.role === 'user' && row.content[0]?.text === 'Later.'), 'the queued message was written as sent');
  assert.equal(compacting.state.statuses.at(-1), 'interrupted', 'the end of the run overwrote the Stop');
});

test('a run paused on a card: a steer waits in the queue until the card is answered; an interrupting steer dismisses the card and runs as its own turn', async () => {
  const asking = (replies, extra) => {
    const made = session(replies, {tools: [{...TOOLS[0], name: 'ask', execute: async id => ({content: [{type: 'text', text: `answer: ${JSON.stringify(await made.made.suspend('ask-user-question', id, {}))}`}], details: {}})}], ...extra});
    return made;
  };
  const said = request => request.messages.filter(message => message.role === 'user').map(message => message.content[0].text);
  // What the daemon tells a chat (a background process's ending, a workflow's result) is a steer: one that arrives while
  // the card waits is kept, and delivered once the run would otherwise end.
  const waiting = asking([reply([call('c1', 'ask', {name: 'x'})], 'toolUse'), reply([text('Thanks.')]), reply([text('Noted.')])]);
  const run = waiting.made.prompt(user('Ask me.'));
  await until(() => waiting.made.status === 'suspended', 'the card is up');
  assert.equal(await waiting.made.steer(user('The build finished.')), 'queued');
  assert.deepEqual([waiting.made.status, waiting.state.queues.queuedMessages.length], ['suspended', 1]);
  waiting.made.resolveSuspension('c1', {answers: ['yes']});
  await run;
  assert.deepEqual([waiting.seen.map(said).at(-1), waiting.made.status], [['Ask me.', 'The build finished.'], 'idle']);
  // An interrupt from a channel while the card waits ends that run, as Stop does, and the message is its own turn.
  const stopped = asking([reply([call('c1', 'ask', {name: 'x'})], 'toolUse'), reply([text('Starting over.')])]);
  const first = stopped.made.prompt(user('Ask me.'));
  await until(() => stopped.made.status === 'suspended', 'the card is up');
  assert.equal(await stopped.made.interruptSteer(user('Stop. Do this instead.')), 'interrupted');
  await first.catch(() => {});
  await until(() => stopped.made.status === 'idle' && stopped.seen.length === 2, 'the new turn runs');
  assert.equal(stopped.made.suspension, null);
});

test('cards from tools running side by side queue: each goes up once the one before it is answered, and a stopped one leaves the queue', async () => {
  let made;
  const ask = {...TOOLS[0], name: 'ask', executionMode: 'parallel', execute: async (id, args, signal) =>
    ({content: [{type: 'text', text: `answer: ${JSON.stringify(await made.made.suspend('approval', id, {}, {signal}))}`}], details: {}})};
  made = session([reply([call('c1', 'ask', {name: 'x'}), call('c2', 'ask', {name: 'y'}), call('c3', 'ask', {name: 'z'})], 'toolUse'), reply([text('Done.')])], {tools: [ask]});
  const run = made.made.prompt(user('Ask three times.'));
  await until(() => made.made.suspension?.toolCallId === 'c1', 'the first card is up');
  made.made.resolveSuspension('c1', {verdict: 'allow'});
  await until(() => made.made.suspension?.toolCallId === 'c2' && !made.made.suspension.resolvedAt, 'the second card is up');
  made.made.resolveSuspension('c2', {verdict: 'deny'});
  await until(() => made.made.suspension?.toolCallId === 'c3' && !made.made.suspension.resolvedAt, 'the third card is up');
  made.made.resolveSuspension('c3', {verdict: 'allow'});
  await run;
  assert.deepEqual(made.state.rows.filter(row => row.role === 'toolResult').map(row => [row.toolCallId, row.isError, row.content[0].text]),
    [['c1', false, 'answer: {"verdict":"allow"}'], ['c2', false, 'answer: {"verdict":"deny"}'], ['c3', false, 'answer: {"verdict":"allow"}']]);
  assert.equal(made.made.status, 'idle');
  // Stop while one card is up and another waits: both end, and no card is left up.
  const stopped = session([reply([call('c1', 'ask', {name: 'x'}), call('c2', 'ask', {name: 'y'})], 'toolUse')], {tools: [ask]});
  made = stopped;
  const first = stopped.made.prompt(user('Ask twice.'));
  await until(() => stopped.made.suspension?.toolCallId === 'c1', 'the first card is up');
  await stopped.made.abort();
  await first.catch(() => {});
  assert.notEqual(stopped.made.suspension?.toolCallId, 'c2', 'the queued card never went up');
});

test('a steer that interrupts (9.1): recorded, the current calls aborted, then the message runs as its own turn', async () => {
  const inTool = gate();
  const waitingTool = {...TOOLS[0], name: 'wait', execute: async (_id, _args, signal) => {
    inTool.open();
    await new Promise(resolve => signal.addEventListener('abort', resolve, {once: true}));
    return {content: [{type: 'text', text: 'stopped'}], details: {}};
  }};
  // A call made once the run is stopped ends at once as aborted, as a provider's does.
  const seen = [], base = scripted({advance() {}}, [reply([call('c1', 'wait', {name: 'x'})], 'toolUse'), reply([text('Tea it is.')])], seen);
  const streamFn = (model, context, options) => {
    if (!options?.signal?.aborted) return base(model, context, options);
    const stream = engine.createAssistantMessageEventStream();
    stream.push({type: 'error', reason: 'aborted', error: {role: 'assistant', content: [], api: MODEL.api, provider: MODEL.provider, model: MODEL.id, usage: usage(0, 0),
      stopReason: 'aborted', errorMessage: 'Request was aborted', timestamp: Date.now()}});
    stream.end?.();
    return stream;
  };
  const {made, state} = session([], {tools: [waitingTool], streamFn});
  void made.prompt(user('Make coffee.'));
  await inTool.wait;
  assert.equal(await made.interruptSteer(user('Actually, tea.')), 'interrupted');
  await until(() => made.status === 'idle' && seen.length === 2, 'the replacing turn runs');
  const steering = state.rows.find(row => row.role === 'steering'), replacing = state.rows.findLast(row => row.role === 'user');
  assert.equal(steering.content[0].text, 'Actually, tea.');
  assert.deepEqual([replacing.content[0].text, replacing.metadata.interruptSteer, replacing.metadata.steeringMessageId], ['Actually, tea.', true, steering.id]);
  // The aborted tool call has its one result (here the tool's own answer to the abort); the stopped run's next call wrote nothing.
  assert.deepEqual(state.rows.filter(row => row.role === 'toolResult').map(row => [row.toolCallId, row.content[0].text]), [['c1', 'stopped']]);
  assert.deepEqual(state.rows.filter(row => row.role === 'assistant').map(row => row.stopReason), ['toolUse', 'stop']);
  assert.deepEqual(state.queues, {queuedMessages: [], steeringMessages: []}, 'it was not queued into the stopped run');
  assert.match(JSON.stringify(seen[1].messages.at(-1)), /Actually, tea\./);
  // With nothing streaming it is a prompt.
  const idle = session([reply([text('Hello.')])]);
  assert.equal(await idle.made.interruptSteer(user('Hi.')), 'started_prompt');
  await until(() => idle.made.status === 'idle' && idle.state.turns[0]?.finished, 'the prompt runs');
});

test('a server-side failure is retried: the failed reply is neither written nor shown; other failures stand', async () => {
  const waits = [], {made, state, events} = session([reply([], 'error', '529 overloaded'), reply([], 'error', 'connection reset'), reply([text('Here you are.')])], {sleep: async ms => void waits.push(ms)});
  await made.prompt(user('Hello?'));
  assert.equal(waits.length, 2);
  assert.ok(waits[0] >= 1500 && waits[0] <= 2500, `first jittered retry wait ${waits[0]}ms should be within 2000 ±25%`);
  assert.ok(waits[1] >= 3000 && waits[1] <= 5000, `second jittered retry wait ${waits[1]}ms should be within 4000 ±25%`);
  assert.deepEqual([roles(state.rows).filter(role => role.startsWith('assistant')), made.status], [['assistant:stop'], 'idle']);
  const retries = events.filter(event => event.type.startsWith('auto_retry'));
  assert.deepEqual(retries.map(event => [event.type, event.attempt ?? event.success]), [['auto_retry_start', 1], ['auto_retry_start', 2], ['auto_retry_end', true]]);
  assert.deepEqual(retries[0], {type: 'auto_retry_start', attempt: 1, maxAttempts: 10, delayMs: waits[0], errorMessage: '529 overloaded'});
  // Each attempt is a new loop run on the same turn: its `started` row sent again, written once (10.5).
  assert.equal(events.filter(event => event.type === 'agent_start').length, 3);
  assert.equal(state.rows.filter(row => row.role === 'turn-lifecycle' && row.event === 'started').length, 1);
  const refused = session([reply([], 'error', '401 invalid api key')]);
  await refused.made.prompt(user('Hello?'));
  assert.deepEqual([refused.made.status, roles(refused.state.rows).at(-2), refused.events.some(event => event.type === 'auto_retry_start')], ['errored', 'assistant:error', false]);
  // 12.10: the failed turn is finished with the error as its abort, so its overview reads `interrupted` and `aux exec` ends.
  const {buildSessionTurnInserts} = await import(new URL('../src/data/turns.ts', import.meta.url).href);
  const [turn] = buildSessionTurnInserts('s', refused.state.rows.map((msg, id) => ({id: id + 1, msg})));
  assert.deepEqual([turn.abortReason, !!turn.finishedAt, !!refused.state.turns[0].finished], [{kind: 'error', error: '401 invalid api key'}, true, true]);
  const {isRetryable} = engine;
  assert.deepEqual(['503 Service Unavailable', 'stream ended early', 'rate limit exceeded (429)', 'fetch failed', 'ETIMEDOUT', 'EAI_AGAIN', 'response.failed event', 'model is at capacity', 'experiencing high demand', 'context length exceeded', undefined].map(isRetryable),
    [true, true, true, true, true, true, true, true, true, false, false]);
  // A provider disconnected while the chat is open fails each call in Aux's own words (engine/load.ts): no wait, no second try.
  const {modelFailureText} = await import(new URL('../src/engine/load.ts', import.meta.url).href);
  assert.deepEqual(['unavailable', 'auth', 'no-key', 'not-found'].map(kind => isRetryable(modelFailureText({kind, provider: 'openai', modelId: 'gpt-x'}))), [false, false, false, false]);
  // After a failure, continue tries again from what the chat holds.
  const again = session([reply([], 'error', '401 invalid api key'), reply([text('Now it works.')])]);
  await again.made.prompt(user('Hello?'));
  await again.made.continue();
  assert.deepEqual([again.made.status, again.seen[1].messages.filter(message => message.role === 'assistant').length], ['idle', 0]);
});

test('the retry budget is per failure: four transient failures separated by good replies do not fail the run', async () => {
  const flaky = [];
  for (let round = 0; round < 4; round++) flaky.push(reply([], 'error', '529 overloaded'), reply([call(`c${round}`, 'fixture_lookup', {name: 'note'})], 'toolUse'));
  const {made, events} = session([...flaky, reply([text('All four.')])], {sleep: async () => {}});
  await made.prompt(user('Keep going.'));
  const starts = events.filter(event => event.type === 'auto_retry_start');
  assert.deepEqual([made.status, starts.map(event => event.attempt)], ['idle', [1, 1, 1, 1]]);
});

test('compaction: between tool rounds when over the threshold, after an overflow, and by hand; the summary row replaces what it covers', async () => {
  const summaries = [], summarize = async (preparation, {reason}) => { summaries.push([reason, preparation.strength, preparation.toSummarise.length]); return `summary ${summaries.length}`; };
  // The threshold fits the fixed system and tool schemas, but the first reply grows the prompt past it.
  const big = (n) => ({...reply([text('x'.repeat(n)), call(`c${n}`, 'fixture_lookup', {name: 'note'})], 'toolUse')});
  const due = session([big(400), reply([text('Done.')])], {summarize, compaction: {enabled: true, reserveTokens: 10, keepRecentTokens: 1, threshold: 120}, model: {...MODEL, contextWindow: 100000}});
  await due.made.prompt(user('Look it up, at length.'));
  assert.deepEqual(summaries[0].slice(0, 1), ['threshold']);
  const row = due.state.rows.find(stored => stored.role === 'compaction');
  assert.deepEqual([row.summary, typeof row.tokensBefore, due.made.messages[0].role, due.made.messages[1].role], ['summary 1', 'number', 'system', 'compaction']);
  const second = due.seen[1].messages.map(message => message.role);
  assert.equal(second[1], 'user', 'the summary was not sent as a user message');
  assert.match(due.seen[1].messages[1].content, /summary 1/);
  const compactions = due.events.filter(event => event.type.startsWith('auto_compaction'));
  assert.ok(compactions.length >= 2 && compactions.length % 2 === 0, 'a compaction start without its end');
  assert.deepEqual(compactions.slice(0, 2).map(event => [event.type, event.reason ?? event.result?.summary]), [['auto_compaction_start', 'threshold'], ['auto_compaction_end', 'summary 1']]);
  assert.equal(due.made.status, 'idle');

  // A reply refused for its size: compacted, the failed reply dropped, the run goes on.
  const overflow = session([reply([], 'error', 'prompt is too long: 210000 tokens > 200000 maximum'), reply([text('Short now.')])], {summarize, compaction: {enabled: true, reserveTokens: 10, keepRecentTokens: 1}});
  overflow.made.messages.push(user('old question'), {role: 'assistant', content: [{type: 'text', text: 'old answer'}], stopReason: 'stop', usage: {totalTokens: 5}, timestamp: 1});
  await overflow.made.prompt(user('New question.'));
  assert.deepEqual([overflow.made.status, roles(overflow.state.rows).filter(role => role.startsWith('assistant')), summaries.at(-1)[0]], ['idle', ['assistant:stop'], 'overflow']);

  // By hand: a small chat has nothing to compact; a chat that just was says so.
  const manual = session([reply([text('Hi.')])], {summarize, compaction: {enabled: true, reserveTokens: 1, keepRecentTokens: 0}});
  await manual.made.prompt(user('Keep track of the meetings on this calendar and flag the ones with no agenda.'));
  assert.equal(await manual.made.compact(), true);
  await assert.rejects(manual.made.compact(), {code: 'PRECONDITION_FAILED', appCode: 'ALREADY_COMPACTED', message: 'Already compacted'});
  // The threshold is the spec's formula.
  assert.deepEqual([engine.compactionThreshold(200000), engine.compactionThreshold(50000), engine.compactionThreshold(50000, 10), engine.compactionThreshold(-1)], [170000, 42500, 40960, Infinity]);
  assert.deepEqual(['context_length_exceeded', 'Request too large (413)', '400 (no body)', 'rate limit'].map(engine.isContextOverflow), [true, true, false, false]);
});

test('failed preemptive compaction lets the next tool rounds run while context still fits', async () => {
  const summarize = async () => { throw Error('Summary temporarily unavailable.'); };
  const toolUse = (id, n) => reply([text('x'.repeat(n)), call(id, 'fixture_lookup', {name: 'note'})], 'toolUse');
  const run = session([toolUse('c1', 400), toolUse('c2', 100), reply([text('Done.')])],
    {summarize, compaction: {enabled: true, reserveTokens: 10, keepRecentTokens: 1, threshold: 120}});
  await run.made.prompt(user('Look it up.'));
  assert.equal(run.seen.length, 3);
  assert.equal(run.state.rows.findLast(row => row.role === 'assistant').content[0].text, 'Done.');
  assert.deepEqual(run.events.filter(event => event.type === 'auto_compaction_end').map(event => event.errorMessage),
    ['Summary temporarily unavailable.']);
});

test('a warm cache lasts as long as the retention the request asked for and its provider keeps (6.2)', () => {
  const minutes = model => [engine.cacheLifetime(model), engine.cacheLifetime(model, 'long')].map(ms => ms / 60_000);
  const anthropic = 'https://api.anthropic.com', openai = 'https://api.openai.com/v1';
  assert.deepEqual(minutes({api: 'anthropic-messages', baseUrl: anthropic}), [5, 60]);
  assert.deepEqual(minutes({api: 'openai-responses', baseUrl: openai}), [5, 1440]);
  assert.deepEqual(minutes({api: 'openai-responses', baseUrl: openai, compat: {supportsExplicitPromptCacheMode: true}}), [5, 30]);
  assert.deepEqual(minutes({api: 'anthropic-messages', baseUrl: anthropic, compat: {supportsLongCacheRetention: false}}), [5, 5]);
  // The same API shape on another endpoint (MiniMax's, a proxy's) keeps the short one.
  assert.deepEqual(minutes({api: 'anthropic-messages', baseUrl: 'https://api.minimax.io/anthropic'}), [5, 5]);
  assert.deepEqual(minutes({api: 'anthropic-messages', baseUrl: 'https://llm-proxy.example.com'}), [5, 5]);
  assert.deepEqual(minutes({api: 'google-generative-ai', baseUrl: 'https://generativelanguage.googleapis.com/v1beta'}), [5, 5]);
});

test('compaction is decided on what the request sends: a chat of retired snapshots is not due at its stored size', async () => {
  const snapshot = index => ['- title: Garden notes [tab=a1]', ...Array.from({length: 100}, (_, line) => `  - text: bed ${line} of read ${index}, tomatoes and beans`)].join('\n');
  const rounds = Array.from({length: 5}, (_, index) => [
    {role: 'assistant', content: [{type: 'toolCall', id: `r${index}`, name: 'repl', arguments: {code: 'snapshot(page)'}}], api: MODEL.api, provider: MODEL.provider, model: MODEL.id, stopReason: 'toolUse', usage: usage(900, 10), timestamp: 10 + index},
    {role: 'toolResult', toolCallId: `r${index}`, toolName: 'repl', content: [{type: 'text', text: snapshot(index)}], isError: false, timestamp: 10 + index}]).flat();
  const summaries = [];
  const {made, events} = session([reply([text('Two beds.')])], {summarize: async () => (summaries.push(1), 'summary'), compaction: {enabled: true, background: false, reserveTokens: 10, keepRecentTokens: 1, threshold: 2500}});
  made.messages.push(user('Read the garden notes.'), ...rounds, {role: 'assistant', content: [{type: 'text', text: 'Read them.'}], api: MODEL.api, provider: MODEL.provider, model: MODEL.id, stopReason: 'stop', usage: usage(1300, 5), timestamp: 20});
  assert.ok(engine.tokensOf(made.messages) > 5000, 'the stored rows count every snapshot whole');
  await made.prompt(user('How many beds?'));
  assert.deepEqual([summaries.length, events.some(event => event.type === 'auto_compaction_start'), made.status], [0, false, 'idle']);
  assert.ok(made.estimatedContext() < 2500, 'the meter reads the request, not the stored rows');
  // A chat that never measures (one on a local agent CLI) estimates its stored rows with the prompt and the tools' declarations.
  const unmeasured = session([], {systemPrompt: () => 'p'.repeat(4000)});
  assert.ok(unmeasured.made.estimatedContext() >= 1000 + engine.tokensOf([]), 'the meter left out the prompt');
});

test('a reply cut off at the output limit is continued, at most eight times', async () => {
  const going = session([reply([text('Part one')], 'length'), reply([text('Part two')], 'length'), reply([text('The end.')])]);
  await going.made.prompt(user('Write it all.'));
  const continues = going.state.rows.filter(row => row.role === 'system-message' && row.kind === 'auto_compaction_continue');
  assert.deepEqual([continues.length, going.made.status], [2, 'idle']);
  const stuck = session(Array.from({length: 9}, (_, i) => reply([text(String(i))], 'length')));
  await stuck.made.prompt(user('Write forever.'));
  assert.deepEqual([stuck.made.status, stuck.events.find(event => event.type === 'agent_error')?.errorMessage], ['errored', engine.OUTPUT_LIMIT]);
  // A failure the loop never wrote is written as the run's error reply, and the turn is finished.
  assert.deepEqual([roles(stuck.state.rows).at(-2), stuck.state.rows.at(-2).errorMessage, stuck.state.rows.at(-1).event], ['assistant:error', engine.OUTPUT_LIMIT, 'finished']);
  const empty = session([reply([], 'length')]);
  await empty.made.prompt(user('Say nothing.'));
  assert.equal(empty.made.status, 'errored');
});

test('the title: a fallback from the first message at once, then the title model\'s answer, cleaned', async () => {
  let title = 'New Session';
  const named = session([reply([text('Sure.')])], {title: {current: () => title, set: next => { title = next; }, generate: async () => ({text: '<think>hmm</think>\nTitle: "**Garden   watering plan**"\nmore', stopReason: 'stop'})}});
  await named.made.prompt(user('Plan the  watering of\nthe garden for this whole summer please'));
  await named.made.titleSettled;
  assert.equal(title, 'Garden   watering plan');
  assert.deepEqual([engine.fallbackTitle('  Plan the  watering of\nthe garden for this whole summer please '), engine.fallbackTitle(''), engine.cleanTitle('`# Notes`')],
    ['Plan the watering of the garden for this...', 'New Session', 'Notes']);
  // A title someone set is not replaced, and a reply cut off keeps the fallback.
  let kept = 'My own';
  const own = session([reply([text('Sure.')])], {title: {current: () => kept, set: next => { kept = next; }, generate: async () => ({text: 'Other'})}});
  await own.made.prompt(user('Hello'));
  await own.made.titleSettled;
  let cut = '';
  const short = session([reply([text('Sure.')])], {title: {current: () => cut, set: next => { cut = next; }, generate: async () => ({text: 'A very', stopReason: 'length'})}});
  await short.made.prompt(user('Hello there'));
  await short.made.titleSettled;
  assert.deepEqual([kept, cut], ['My own', 'Hello there']);
});

test('a long request reaches the title model intact, and a late invalid title leaves the task visible', async () => {
  const prompt = 'Using Mac Computer Use in Calculator and TextEdit only, figure out how many liters of water four hikers need at 2 L each plus a 1.5 L reserve.\nAppend the result to the same document.';
  const invalid = 'Your message cuts off at “how many lite”, so I do not know what to calculate. Please finish it.';
  for (const generated of ['Water for four hikers', invalid]) {
    const pending = gate();
    let title = 'New Session', observed;
    const chat = session([reply([text('Water needed: 9.5 L')])], {title: {
      current: () => title,
      set: next => { title = next; },
      generate: async first => { observed = first; await pending.wait; return {text: generated, stopReason: 'stop'}; },
    }});
    await chat.made.prompt(user(prompt));
    assert.equal(observed, prompt);
    assert.equal(title, engine.fallbackTitle(prompt));
    pending.open();
    await chat.made.titleSettled;
    assert.equal(title, generated === invalid ? engine.fallbackTitle(prompt) : generated);
  }
});

test('Stop cancels a pending title request and keeps the local fallback', async () => {
  let title = 'New Session', titleSignal;
  const finishTitle = gate();
  const chat = session([reply([text('Done.')])], {title: {
    current: () => title,
    set: next => { title = next; },
    generate: async (_firstLine, signal) => {
      titleSignal = signal;
      await finishTitle.wait;
      return {text: 'A late title'};
    },
  }});
  const work = chat.made.prompt(user('Keep this title'));
  chat.made.interrupt();
  assert.equal(titleSignal.aborted, true);
  finishTitle.open();
  await Promise.all([work, chat.made.titleSettled]);
  assert.equal(title, 'Keep this title');
});

test('Stop interrupts a read-only replay during restart recovery', async () => {
  const started = gate(), completed = gate();
  let readSignal;
  const tools = [{...TOOLS[0], name: 'read_file', execute: async (_id, _args, signal) => {
    readSignal = signal;
    started.open();
    await completed.wait;
    return {content: [{type: 'text', text: 'late read'}], details: {}};
  }}];
  const chat = session([], {tools});
  chat.made.messages.push(user('Read a file.'),
    {role: 'assistant', content: [{type: 'toolCall', id: 'r1', name: 'read_file', arguments: {path: 'a'}}], stopReason: 'toolUse', timestamp: 1});
  const work = chat.made.resumeAfterCrash('open-turn');
  await started.wait;
  chat.made.interrupt();
  assert.equal(readSignal.aborted, true);
  completed.open();
  await work;
  assert.equal(chat.made.status, 'interrupted');
  assert.equal(chat.state.rows.length, 0);
  assert.equal(chat.seen.length, 0);
  assert.deepEqual(chat.events.at(-1), {type: 'agent_end', messages: [], interrupted: true});
});

test('after a restart: reads replay, but an uncertain action waits for a decision', async () => {
  const ran = [], tools = [{...TOOLS[0], name: 'read_file', execute: async () => { ran.push('read_file'); return {content: [{type: 'text', text: 'contents'}], details: {}}; }},
    {...TOOLS[0], name: 'bash', execute: async () => { ran.push('bash'); return {content: [{type: 'text', text: 'should not run'}], details: {}}; }}];
  const left = session([reply([text('Both done.')])], {tools});
  left.made.messages.push({role: 'system', content: '', timestamp: 0}, user('Read and run.'),
    {role: 'assistant', content: [{type: 'toolCall', id: 'r1', name: 'read_file', arguments: {path: 'a'}}, {type: 'toolCall', id: 'b1', name: 'bash', arguments: {command: 'make'}}], stopReason: 'toolUse', usage: {totalTokens: 1}, timestamp: 1});
  await left.made.resumeAfterCrash();
  assert.deepEqual([ran, left.state.rows.filter(row => row.role === 'toolResult').map(row => row.toolCallId), left.made.status], [['read_file'], ['r1'], 'suspended']);
  assert.equal(left.seen.length, 0, 'the model cannot decide to repeat an uncertain action');
  assert.equal(left.state.suspension.toolCallId, 'b1');
  left.made.resolveSuspension('b1', {verdict: 'deny'});
  await left.made.reenter();
  const results = left.state.rows.filter(row => row.role === 'toolResult');
  assert.deepEqual([ran, results.map(row => [row.toolCallId, row.isError]), results[1].content[0].text, left.made.status], [['read_file'], [['r1', false], ['b1', true]], engine.RECOVERY_SKIPPED, 'idle']);
  assert.equal(left.seen.length, 1);
});

test('after a restart: the read-only tools named by their real tool names replay without a card', async () => {
  const ran = [], tools = ['write_todos', 'memory_search', 'read_chat'].map(name => ({...TOOLS[0], name,
    execute: async () => { ran.push(name); return {content: [{type: 'text', text: `${name} done`}], details: {}}; }}));
  const left = session([reply([text('All read.')])], {tools});
  left.made.messages.push(user('Remember the state.'), {role: 'assistant', content: tools.map((tool, index) => ({type: 'toolCall', id: `r${index}`, name: tool.name, arguments: {}})), stopReason: 'toolUse', usage: {totalTokens: 1}, timestamp: 1});
  await left.made.resumeAfterCrash();
  assert.deepEqual([ran, left.made.status, left.state.suspension, left.seen.length], [['write_todos', 'memory_search', 'read_chat'], 'idle', null, 1]);
});

test('an uncertain action runs again only after its recovery card is confirmed', async () => {
  let attempts = 0;
  const tool = {...TOOLS[0], name: 'bash', execute: async () => { attempts++; return {content: [{type: 'text', text: 'retried'}]}; }};
  const left = session([reply([text('Done.')])], {tools: [tool]});
  left.made.messages.push(user('Do it.'), {role: 'assistant', content: [{type: 'toolCall', id: 'b1', name: 'bash', arguments: {command: 'make'}}], stopReason: 'toolUse', usage: {totalTokens: 1}, timestamp: 1});
  await left.made.resumeAfterCrash();
  assert.equal(attempts, 0);
  const suspensionId = left.state.suspension.id;
  assert.throws(() => left.made.resolveSuspension('b1', {verdict: 'confirm'}, 'stale'), /No pending request/);
  left.made.resolveSuspension('b1', {verdict: 'confirm'}, suspensionId);
  await left.made.reenter();
  assert.equal(attempts, 1);
  assert.equal(left.made.status, 'idle');
});

test('after a restart a chat keeps its queues: a queued message is delivered, and one queued while the recovery card is up is kept', async () => {
  const later = {...user('Then this.'), timestamp: 50};
  const restarted = session([reply([text('Doing the queued one.')])], {status: 'running', queues: {queuedMessages: [later], steeringMessages: []}});
  restarted.made.messages.push(user('First.'), {role: 'assistant', content: [{type: 'text', text: 'Done.'}], stopReason: 'stop', usage: {totalTokens: 1}, timestamp: 1});
  assert.deepEqual([restarted.made.queuedMessages.length, restarted.made.steeringMessages.length], [1, 0]);
  await restarted.made.resumeAfterCrash();
  assert.deepEqual([restarted.seen.length, restarted.seen[0].messages.at(-1).content[0].text, restarted.state.queues.queuedMessages.length], [1, 'Then this.', 0]);
  // A message given as the resumed run's input (a routine's event, kept in the stored queue) is sent once.
  const routine = session([reply([text('Handled.')])], {queues: {queuedMessages: [later], steeringMessages: []}});
  await routine.made.prompt({...later});
  assert.deepEqual([routine.seen.length, routine.seen[0].messages.filter(message => message.role === 'user').length, routine.state.queues.queuedMessages.length], [1, 1, 0]);
  // A message queued while the recovery card is up is delivered once the card is answered.
  const tool = {...TOOLS[0], name: 'bash', execute: async () => ({content: [{type: 'text', text: 'ran'}]})};
  const left = session([reply([text('Noted.')])], {tools: [tool]});
  left.made.messages.push(user('Do it.'), {role: 'assistant', content: [{type: 'toolCall', id: 'b1', name: 'bash', arguments: {command: 'make'}}], stopReason: 'toolUse', usage: {totalTokens: 1}, timestamp: 1});
  await left.made.resumeAfterCrash();
  assert.equal(left.made.followUp(user('While you wait.')), 'queued');
  left.made.resolveSuspension('b1', {verdict: 'deny'});
  await left.made.reenter();
  assert.deepEqual([left.seen.length, left.seen[0].messages.at(-1).content[0].text, left.made.status, left.state.queues.queuedMessages.length], [1, 'While you wait.', 'idle', 0]);
});

test('a mid-run compaction adopts the prompt in effect: the requests after it send the new one', async () => {
  let prompt = 'You are Aux.';
  const big = reply([text('x'.repeat(400)), call('c1', 'fixture_lookup', {name: 'note'})], 'toolUse');
  const {made, seen} = session([big, reply([text('Done.')])], {systemPrompt: () => prompt, onCompacted: () => { prompt = 'You are Aux, updated.'; },
    summarize: async () => 'summary', compaction: {enabled: true, reserveTokens: 10, keepRecentTokens: 1, threshold: 120}});
  await made.prompt(user('Look it up, at length.'));
  assert.deepEqual(seen.map(request => request.messages[0].content), ['You are Aux.', 'You are Aux, updated.']);
});

test('each uncertain action in a reply needs its own decision', async () => {
  const ran = [], tools = ['bash', 'write_file'].map(name => ({...TOOLS[0], name, execute: async () => { ran.push(name); return {content: [{type: 'text', text: 'retried'}]}; }}));
  const left = session([reply([text('Done.')])], {tools});
  left.made.messages.push(user('Do both.'), {role: 'assistant', content: [{type: 'toolCall', id: 'b1', name: 'bash', arguments: {command: 'make'}}, {type: 'toolCall', id: 'w1', name: 'write_file', arguments: {path: 'a'}}], stopReason: 'toolUse', usage: {totalTokens: 1}, timestamp: 1});
  await left.made.resumeAfterCrash();
  assert.equal(left.state.suspension.toolCallId, 'b1');
  left.made.resolveSuspension('b1', {verdict: 'deny'});
  await left.made.reenter();
  assert.deepEqual([ran, left.made.status, left.state.suspension.toolCallId, left.seen.length], [[], 'suspended', 'w1', 0]);
  left.made.resolveSuspension('w1', {verdict: 'confirm'});
  await left.made.reenter();
  assert.deepEqual([ran, left.made.status, left.seen.length], [['write_file'], 'idle', 1]);
});

test('a recovery retry still obeys the chat\'s current permission policy', async () => {
  let attempts = 0;
  const tool = {...TOOLS[0], name: 'bash', execute: async () => { attempts++; return {content: [{type: 'text', text: 'ran'}]}; }};
  const left = session([reply([text('Done.')])], {tools: [tool], permit: () => 'deny'});
  left.made.messages.push(user('Do it.'), {role: 'assistant', content: [{type: 'toolCall', id: 'b1', name: 'bash', arguments: {command: 'make'}}], stopReason: 'toolUse', usage: {totalTokens: 1}, timestamp: 1});
  await left.made.resumeAfterCrash();
  assert.match(left.state.suspension.request.message, /bash: make/);
  left.made.resolveSuspension('b1', {verdict: 'confirm'});
  await left.made.reenter();
  assert.equal(attempts, 0);
  assert.equal(left.state.rows.find(row => row.role === 'toolResult').isError, true);
});

test('final-started only for a reply its provider marks as the final answer; resumed when tool activity follows', async () => {
  const phase = value => JSON.stringify({v: 1, id: 'msg_1', phase: value});
  // A scripted reply whose text carries the OpenAI Responses phase mark.
  const marked = (signature, extra = []) => (model, context, options) => {
    const stream = engine.createAssistantMessageEventStream(), message = {role: 'assistant', content: [], api: 'openai-responses', provider: 'openai', model: 'm', usage: {input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: {input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0}}, stopReason: 'stop', timestamp: Date.now()};
    (async () => {
      stream.push({type: 'start', partial: structuredClone(message)});
      message.content.push({type: 'text', text: '', textSignature: signature});
      stream.push({type: 'text_start', contentIndex: 0, partial: structuredClone(message)});
      message.content[0].text = 'The answer.';
      stream.push({type: 'text_delta', contentIndex: 0, delta: 'The answer.', partial: structuredClone(message)});
      stream.push({type: 'text_end', contentIndex: 0, content: 'The answer.', partial: structuredClone(message)});
      for (const part of extra) message.content.push(part);
      if (extra.length) message.stopReason = 'toolUse';
      stream.push({type: 'done', reason: message.stopReason, message: structuredClone(message)});
      stream.end?.();
    })();
    return stream;
  };
  for (const [signature, expected] of [[phase('final_answer'), true], [phase('commentary'), false], [undefined, false]]) {
    const memory = engine.memoryChatStore(), made = new engine.ChatSession({model: MODEL, systemPrompt: () => '', tools: TOOLS, streamFn: marked(signature), store: memory.store});
    await made.prompt(user('Hi.'));
    assert.equal(memory.state.rows.some(row => row.event === 'final-started'), expected, String(signature));
  }
  assert.deepEqual([engine.isFinalAnswer({content: [{type: 'text', text: 'x', textSignature: phase('final_answer')}, {type: 'toolCall', id: 'c', name: 'n', arguments: {}}]}), engine.isFinalAnswer({content: [{type: 'text', text: ' ', textSignature: phase('final_answer')}]})], [false, false]);
});

test('a steer ends the streaming reply with what had arrived: finished parts, the unfinished text, no trailing thinking (9.1)', () => {
  const partial = {role: 'assistant', content: [{type: 'thinking', thinking: 'a'}, {type: 'text', text: 'Done part'}, {type: 'toolCall', id: 't1', name: 'x', arguments: {}}, {type: 'thinking', thinking: 'b'}], stopReason: 'stop'};
  assert.deepEqual(engine.preemptedReply(partial, new Set([0, 1, 2])), {...partial, content: partial.content.slice(0, 3), stopReason: 'toolUse'});
  assert.deepEqual(engine.preemptedReply({...partial, content: [{type: 'text', text: 'Half a sen'}]}, new Set()).content, [{type: 'text', text: 'Half a sen'}]);
  assert.deepEqual(engine.preemptedReply({...partial, content: [{type: 'text', text: 'One.'}, {type: 'toolCall', id: 't2', name: 'x', arguments: {}}]}, new Set([0])), {...partial, content: [{type: 'text', text: 'One.'}], stopReason: 'stop'});
});

test('loading a chat: when the cached prompt is rebuilt, a side chat\'s is its parent\'s, the model and its fallback (5.2, 5.4)', async () => {
  const chat = (fields = {}) => ({id: 'c1', status: 'idle', harnessId: 'v1', systemPrompt: 'Cached. Context Awareness.', incognito: false, projectId: 'p1', parentId: null, trigger: null,
    model: {provider: 'anthropic', modelId: 'claude-x'}, runtimeConfig: {}, queuedMessages: [], steeringMessages: [], ...fields});
  const check = {memoryDir: '/home/memory', isSetup: made => made.trigger?.type === 'setup', agentChanged: made => made.id === 'renamed'};
  // A prompt with the older '## Context Awareness' section is rebuilt; Context Awareness named any other way is not.
  assert.deepEqual([chat(), chat({systemPrompt: ''}), chat({harnessId: 'worker'}), chat({systemPrompt: 'Old.\n\n## Context Awareness\n\nWhat you saw.'}), chat({id: 'renamed'}),
    chat({incognito: true, systemPrompt: 'Context Awareness. Notes in /home/memory.'}), chat({trigger: {type: 'setup'}, systemPrompt: 'Context Awareness /home/memory'})]
    .map(made => engine.promptRebuildReason(made, check)), [null, 'none', 'harness', 'context-awareness', 'agent', null, 'memory'], 'a private chat reads memory, so its prompt may name the folder');
  const stored = [], source = {check, build: made => `Built for ${made.id}`, store: (id, prompt) => stored.push([id, prompt]), parent: () => chat({id: 'parent', systemPrompt: 'Parent. Context Awareness.'})};
  assert.equal(await engine.chatSystemPrompt(chat(), source), 'Cached. Context Awareness.');
  assert.equal(await engine.chatSystemPrompt(chat({systemPrompt: ''}), source), 'Built for c1');
  assert.equal(await engine.chatSystemPrompt(chat({harnessId: 'orchestrator'}), source), 'Built for c1');
  assert.equal(await engine.chatSystemPrompt(chat({trigger: {type: 'sidechat'}, parentId: 'parent', systemPrompt: ''}), source), 'Parent. Context Awareness.');
  assert.deepEqual(stored, [['c1', 'Built for c1']], 'a worker\'s prompt was stored');

  const saved = [], models = {anthropic: {'claude-x': 'X'}, openai: {'gpt-default': 'D'}};
  const resolve = selection => models[selection.provider]?.[selection.modelId] ? {model: models[selection.provider][selection.modelId], selection: {...selection, normalised: selection.modelId === 'claude-x'}}
    : {failure: {kind: 'no-key', provider: selection.provider, modelId: selection.modelId}};
  const modelSource = {resolve, defaultSelection: () => ({provider: 'openai', modelId: 'gpt-default'}), store: (id, selection) => saved.push(selection)};
  assert.equal(engine.resolveChatModel(chat(), modelSource), 'X');
  assert.throws(() => engine.resolveChatModel(chat({model: {provider: 'xai', modelId: 'gone'}}), modelSource), {code: 'PRECONDITION_FAILED', appCode: 'MODEL_UNAVAILABLE'}, 'a model the account can\'t use now is a refusal, not a failure');
  assert.deepEqual(saved.map(selection => selection.modelId), ['claude-x'], 'an unavailable concrete selection never switches providers');
  assert.throws(() => engine.resolveChatModel(chat({model: {provider: 'xai', modelId: 'gone'}, runtimeConfig: {strictModelSelection: true}}), modelSource), {code: 'PRECONDITION_FAILED', appCode: 'MODEL_UNAVAILABLE', message: /^No API key found for xai/});
  const missing = {...modelSource, resolve: selection => ({failure: {kind: 'not-found', provider: selection.provider, modelId: selection.modelId}})};
  assert.throws(() => engine.resolveChatModel(chat({model: {provider: 'meta', modelId: 'muse-nonexistent-9'}}), missing), {code: 'NOT_FOUND', appCode: 'MODEL_UNAVAILABLE', message: 'Model not found: meta/muse-nonexistent-9'});
  assert.equal(engine.resolveChatModel(chat(), {...modelSource, resolve: selection => ({model: 'R', selection: {provider: 'other', modelId: 'routed'}, routed: true})}), 'R');
  assert.equal(saved.length, 1, 'a routed selection is never stored');
  const placeholder = {provider: 'aux-best-available', modelId: 'best'};
  assert.equal(engine.resolveChatModel(chat({model: placeholder, runtimeConfig: {strictModelSelection: true}}), modelSource), 'D');
  assert.equal(saved.at(-1).modelId, 'gpt-default');
  const loaded = engine.loadedState(chat({status: 'running', queuedMessages: [{role: 'user', content: 'later', timestamp: 9}]}), [{id: '0', msg: {role: 'user', content: 'now', timestamp: 1}}]);
  assert.deepEqual([loaded.context.length, loaded.queuedMessages.length], [1, 1]);
});

test('rows given together (a channel message\'s framing, then its text) begin a turn, steer and interrupt as one message, in order', async () => {
  const framing = () => ({role: 'system-message', kind: 'channel_sender_context', content: 'The sender of this message: Sam', metadata: {}, timestamp: Date.now()});
  const order = request => JSON.stringify(request.messages.filter(message => message.role === 'user').map(message => message.content));
  // A steer: both rows recorded and queued in order, and delivered together at the next boundary.
  const inTool = gate(), release = gate();
  const waitingTool = {...TOOLS[0], name: 'wait', execute: async () => { inTool.open(); await release.wait; return {content: [{type: 'text', text: 'done'}], details: {}}; }};
  const {made, state, seen} = session([reply([call('c1', 'wait', {name: 'x'})], 'toolUse'), reply([text('Tea.')])], {tools: [waitingTool]});
  const running = made.prompt([framing(), user('Make coffee.')]);
  await inTool.wait;
  assert.equal(await made.steer([framing(), user('Actually, tea.')]), 'steered');
  assert.deepEqual(state.queues.steeringMessages.map(message => [message.role, message.metadata.steer]), [['system-message', true], ['user', true]]);
  assert.deepEqual(state.rows.filter(row => row.role === 'steering').map(row => row.sourceRole ?? 'user'), ['system-message', 'user']);
  release.open();
  await running;
  assert.match(order(seen[0]), /^(?:(?!Actually)[\s\S])*sender of this message[\s\S]*Make coffee\.(?:(?!sender of this message)[\s\S])*$/);
  assert.match(order(seen[1]), /sender of this message[\s\S]*Make coffee\.[\s\S]*sender of this message[\s\S]*Actually, tea\./);
  // An interrupting steer: the framing begins the replacing turn, before the message that replaces the interrupted request.
  const stopped = gate();
  const stoppable = {...TOOLS[0], name: 'wait', execute: async (_id, _args, signal) => {
    stopped.open();
    await new Promise(resolve => signal.addEventListener('abort', resolve, {once: true}));
    return {content: [{type: 'text', text: 'stopped'}], details: {}};
  }};
  const calls = [], base = scripted({advance() {}}, [reply([call('c1', 'wait', {name: 'x'})], 'toolUse'), reply([text('Tea it is.')])], calls);
  const streamFn = (model, context, options) => {
    if (!options?.signal?.aborted) return base(model, context, options);
    const stream = engine.createAssistantMessageEventStream();
    stream.push({type: 'error', reason: 'aborted', error: {role: 'assistant', content: [], api: MODEL.api, provider: MODEL.provider, model: MODEL.id, usage: usage(0, 0),
      stopReason: 'aborted', errorMessage: 'Request was aborted', timestamp: Date.now()}});
    stream.end?.();
    return stream;
  };
  const second = session([], {tools: [stoppable], streamFn});
  void second.made.prompt(user('Make coffee.'));
  await stopped.wait;
  assert.equal(await second.made.interruptSteer([framing(), user('Actually, tea.')]), 'interrupted');
  await until(() => second.made.status === 'idle' && calls.length === 2, 'the replacing turn runs');
  const tail = second.state.rows.filter(row => row.role === 'system-message' || row.role === 'user').slice(-2);
  assert.deepEqual(tail.map(row => [row.role, row.metadata.interruptSteer ?? false]), [['system-message', false], ['user', true]]);
  assert.deepEqual(second.state.queues, {queuedMessages: [], steeringMessages: []});
  // With nothing running both are a prompt of the rows as given.
  const idle = session([reply([text('Hello.')]), reply([text('Hello again.')])]);
  assert.equal(await idle.made.steer([framing(), user('Hi.')]), 'started_prompt');
  await until(() => idle.made.status === 'idle' && idle.state.turns[0]?.finished, 'the prompt runs');
  assert.equal(await idle.made.interruptSteer([framing(), user('Again.')]), 'started_prompt');
  await until(() => idle.made.status === 'idle' && idle.state.turns[1]?.finished, 'the second prompt runs');
  assert.deepEqual(roles(idle.state.rows).filter(role => role === 'system-message' || role === 'user'), ['system-message', 'user', 'system-message', 'user']);
});

test('a steer wakes passive waits only and reaches the next provider request exactly once', {timeout: 15_000}, async () => {
  for (const [name, input] of [['subagent_wait', {task_ids: ['a']}], ['browser_act', {actions: [{type: 'wait', ms: 60_000}]}],
    ['bash_interact', {exec_session_id: 4, wait_ms: 30_000}]]) {
    const inTool = gate();
    const waiting = {...TOOLS[0], name, parameters: {type: 'object', additionalProperties: true}, async execute(id, args, signal) {
      inTool.open();
      await new Promise((resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), {once: true}));
    }};
    const {made, seen, state} = session([reply([call('c1', name, input)], 'toolUse'), reply([text('Reconsidered.')])], {tools: [waiting]});
    const running = made.prompt(user('Wait until later.'));
    await inTool.wait;
    assert.equal(await made.steer(user('Change course.')), 'steered');
    await running;
    assert.equal(made.status, 'idle');
    assert.deepEqual(seen[1].messages.filter(row => row.role === 'user').map(row => row.content[0].text), ['Wait until later.', 'Change course.']);
    assert.equal(state.rows.filter(row => row.role === 'toolResult' && row.details.interruptedBySteer).length, 1);
    assert.deepEqual(state.queues.steeringMessages, []);
  }
});

test('steering during retry backoff advances the retry with the new instruction', {timeout: 5000}, async () => {
  const waiting = gate();
  const {made, seen} = session([reply([], 'error', '529 overloaded'), reply([text('Changed.')])], {
    sleep: (_, signal) => new Promise((resolve, reject) => {
      waiting.open();
      signal.addEventListener('abort', () => reject(signal.reason), {once: true});
    }),
  });
  const running = made.prompt(user('First.'));
  await waiting.wait;
  await made.steer(user('Second.'));
  await running;
  assert.equal(seen.length, 2);
  assert.deepEqual(seen[1].messages.filter(row => row.role === 'user').map(row => row.content[0].text), ['First.', 'Second.']);
  assert.equal(made.status, 'idle');
});

