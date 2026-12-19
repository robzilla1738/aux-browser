import assert from 'node:assert/strict';
import {readdirSync, readFileSync} from 'node:fs';
import path from 'node:path';
import {test} from 'node:test';
import type {AgentEvent, Frame, Message} from './messages.ts';
import {buildRows, type Row} from './rows.ts';
import {applyFrame, startStream} from './stream.ts';
import {toolTitle} from './view/words.ts';
import {assistant, call, framesOf, messageEvents, random, result, runFrames, steering, text, thinking, user} from './testing.ts';
import {advance, openTranscript, RECONNECT_GRACE_MS, refreshed, reloaded, type Transcript} from './transcript.ts';

const at = {now: 0};
const keys = (transcript: Transcript) => transcript.rows.map(row => row.key);
const played = (transcript: Transcript, frames: Frame[]) => frames.reduce((current, frame) => advance(current, frame, at), transcript);

test('socket replay joins the initial snapshot without duplicating a submitted message', () => {
  const first = user(1794873682104, 'Reply with the word ready only.');
  const reply = assistant(1794873682152, [text('ready')]);
  const snapshot = openTranscript([first], at);
  const replayed = played(snapshot, runFrames('startup', [first, reply]));
  assert.deepEqual(replayed.stream.messages, [first, reply]);
  assert.equal(replayed.rows.filter(row => row.type === 'user-message').length, 1);
  const repeated = user(first.timestamp + 100, first.content as string);
  const next = played(replayed, runFrames('next', [repeated]));
  assert.deepEqual(next.stream.messages, [first, reply, repeated]);
});
const contents = (row: Row | undefined) => (row?.type === 'assistant-activity' ? row.items.map(item => (item.kind === 'content' ? item.text : item.kind)) : assert.fail(`not a run: ${row?.type}`));
const events = (transcript: Transcript, ...list: AgentEvent[]) => played(transcript, framesOf('r1', list, (transcript.stream.sequences.r1 ?? 0) + 1));
const delta = (assistantMessageEvent: Extract<AgentEvent, {type: 'message_update'}>['assistantMessageEvent']): AgentEvent => ({type: 'message_update', assistantMessageEvent});

const asked = openTranscript([user(1, 'Hello')], at);
const growing = events(asked, {type: 'agent_start'}, {type: 'message_start', message: assistant(2, [])}, delta({type: 'start'}), delta({type: 'text_start', contentIndex: 0}), delta({type: 'text_delta', contentIndex: 0, delta: 'Hel'}));

test('opening or refreshing mid-run keeps a stored reply visible once throughout replay', () => {
  const reply = assistant(2, [text('Hello')]);
  const begun = [messageEvents(reply)[0]!, delta({type: 'text_start', contentIndex: 0}), delta({type: 'text_delta', contentIndex: 0, delta: 'Hel'})];
  const stored = [user(1, 'Hello'), reply];
  const replay = events(openTranscript(stored, at), {type: 'agent_start'}, ...begun);
  assert.deepEqual(contents(replay.rows[1]), ['Hello']);
  const catchingUp = reloaded(growing, stored, at);
  assert.deepEqual(contents(catchingUp.rows[1]), ['Hello']);
  const repaired = advance(growing, {op: 'snapshot', rows: stored.map((msg, id) => ({id: String(id), msg})), truncated: false,
    checkpoint: {runId: 'r1', seq: 99, live: assistant(2, [text('Hel')])}}, at);
  assert.deepEqual(contents(repaired.rows[1]), ['Hello']);
});

test('a truncated checkpoint cannot revive the partial text of a large stored reply', () => {
  const body = 'x'.repeat(64 * 1024);
  const reply = assistant(2, [text(body)]);
  const loaded = openTranscript([user(1, 'Hello'), reply], at);
  const repaired = advance(loaded, {op: 'snapshot', rows: [], truncated: true,
    checkpoint: {runId: 'r1', seq: 99, live: assistant(2, [text('x')])}}, at);
  assert.deepEqual(contents(repaired.rows[1]), [body]);
});

test('agent_start makes the chat streaming and clears retry, compaction and error', () => {
  const troubled = events(asked, {type: 'agent_error', errorMessage: 'Broke'}, {type: 'auto_retry_start', attempt: 1, maxAttempts: 3, delayMs: 2000, errorMessage: 'Busy'}, {type: 'auto_compaction_start'});
  assert.deepEqual(keys(troubled), ['user:1', 'compacting', 'retrying', 'error']);
  const started = events(troubled, {type: 'agent_start'});
  assert.deepEqual([keys(started), started.stream.isStreaming], [['user:1'], true]);
});

test('a local agent CLI\'s retry from its status is the retrying row, with when it tries again; the engine\'s own comes first', () => {
  const cliRetry = {attempt: 2, retryAt: '2026-11-20T12:00:05Z', message: 'Overloaded'};
  assert.deepEqual(refreshed(asked, {...at, cliRetry}).rows.at(-1),
    {type: 'retrying', key: 'retrying', attempt: 2, maxAttempts: undefined, retryAt: Date.parse(cliRetry.retryAt), errorMessage: 'Overloaded'});
  const engine = events(asked, {type: 'auto_retry_start', attempt: 1, maxAttempts: 3, delayMs: 2000, errorMessage: 'Busy'});
  assert.equal((refreshed(engine, {...at, cliRetry}).rows.at(-1) as Row & {type: 'retrying'}).errorMessage, 'Busy');
  assert.deepEqual(keys(refreshed(asked, {...at, cliRetry: null})), ['user:1']);
});

test('a message begins empty and grows by text, thinking and tool-call deltas; its arguments are read as they arrive', () => {
  assert.deepEqual([keys(growing), contents(growing.rows[1])], [['user:1', 'agent-run/assistant:2'], ['Hel']]);
  const calling = events(
    growing,
    delta({type: 'text_delta', contentIndex: 0, delta: 'lo'}),
    delta({type: 'text_end', contentIndex: 0}),
    delta({type: 'thinking_start', contentIndex: 1}),
    delta({type: 'thinking_delta', contentIndex: 1, delta: 'Let me look'}),
    delta({type: 'toolcall_start', contentIndex: 2, id: 'c1', toolName: 'read_file'}),
    delta({type: 'toolcall_delta', contentIndex: 2, delta: '{"path":"a.'}),
  );
  const steps = (transcript: Transcript) => {
    const group = transcript.rows[1]?.type === 'assistant-activity' ? transcript.rows[1].items[1] : undefined;
    return group?.kind === 'steps' ? [group.status, group.steps.map(step => (step.kind === 'tool' ? [step.name, step.state, step.arguments] : 'thinking'))] : undefined;
  };
  assert.deepEqual([contents(calling.rows[1]), steps(calling)], [['Hello', 'steps'], ['streaming', ['thinking', ['read_file', 'running', {path: 'a.'}]]]]);
  const called = events(calling, delta({type: 'toolcall_delta', contentIndex: 2, delta: 'ts"}'}), delta({type: 'toolcall_end', contentIndex: 2}), delta({type: 'done', reason: 'toolUse'}));
  assert.deepEqual([steps(called), called.stream.live?.stopReason], [['streaming', ['thinking', ['read_file', 'running', {path: 'a.ts'}]]], 'toolUse']);

  const ended = events(called, {type: 'message_end', message: assistant(2, [text('Hello'), thinking('Let me look'), call('c1', 'read_file', {path: 'a.ts'})], {stopReason: 'toolUse'})});
  assert.deepEqual([ended.stream.live, ended.stream.messages.length, keys(ended)], [undefined, 2, ['user:1', 'agent-run/assistant:2']]);
});

test('the packaged daemon tool-call start reads its identity from the partial message', () => {
  const partial = assistant(2, [thinking(''), text('Reading the calculator'), call('calculator', 'repl', {})]);
  const calling = events(growing,
    delta({type: 'text_start', contentIndex: 1}),
    delta({type: 'text_delta', contentIndex: 1, delta: 'Reading the calculator'}),
    delta({type: 'toolcall_start', contentIndex: 2, partial}),
    delta({type: 'toolcall_delta', contentIndex: 2, delta: '{"code":"await snapshot(page)"}'}),
  );
  const step = calling.rows.flatMap(row => row.type === 'assistant-activity' ? row.items.flatMap(item => item.kind === 'steps' ? item.steps : []) : []).find(step => step.id === 'calculator');
  assert.ok(step?.kind === 'tool');
  assert.deepEqual([step.name, step.arguments, toolTitle(step)], ['repl', {code: 'await snapshot(page)'}, {action: 'Running actions', detail: ''}]);
});

test('an error delta marks how the arriving message stopped', () => {
  const failing = events(growing, delta({type: 'error', reason: 'error', errorMessage: 'Overloaded'}));
  assert.deepEqual([failing.stream.live?.stopReason, failing.stream.live?.errorMessage], ['error', 'Overloaded']);
});

test("the loop's own events change nothing: a step's result reaches the transcript as its toolResult message", () => {
  const called = events(growing, {type: 'message_end', message: assistant(2, [call('c1', 'bash')], {stopReason: 'toolUse'})});
  const ignored = events(called, {type: 'tool_execution_start'}, {type: 'tool_execution_update'}, {type: 'turn_end'}, {type: 'turn_start'});
  assert.equal(ignored.rows, called.rows);
  const finished = events(ignored, {type: 'message_start', message: result('c1', 'out')}, {type: 'message_end', message: result('c1', 'out')});
  const group = finished.rows[1]?.type === 'assistant-activity' ? finished.rows[1].items[0] : undefined;
  assert.deepEqual(group?.kind === 'steps' && group.steps.map(step => step.kind === 'tool' && step.state), ['done']);
});

test('retry and compaction rows come and go; a failed compaction stays as failed', () => {
  const retrying = events(growing, {type: 'auto_retry_start', attempt: 2, maxAttempts: 5, delayMs: 4000, errorMessage: 'Overloaded'});
  assert.deepEqual(retrying.rows.at(-1), {type: 'retrying', key: 'retrying', attempt: 2, maxAttempts: 5, retryAt: undefined, errorMessage: 'Overloaded'});
  assert.deepEqual(keys(events(retrying, {type: 'auto_retry_end'})), ['user:1', 'agent-run/assistant:2']);

  const compacting = events(growing, {type: 'auto_compaction_start'});
  assert.deepEqual([compacting.rows.at(-1), compacting.rows[1]?.type === 'assistant-activity' && compacting.rows[1].isStreaming], [{type: 'compacting', key: 'compacting', status: 'running', summary: undefined}, false]);
  assert.deepEqual(keys(events(compacting, {type: 'auto_compaction_end'})), ['user:1', 'agent-run/assistant:2']);
  assert.deepEqual(events(compacting, {type: 'auto_compaction_end', errorMessage: 'Too long'}).rows.at(-1), {type: 'compacting', key: 'compacting', status: 'failed', summary: undefined});
});

test('agent_end stops the streaming and asks for a refetch; agent_error shows the error unless it only says the run was stopped', () => {
  const ended = events(growing, {type: 'agent_end'});
  assert.deepEqual([ended.stream.isStreaming, ended.stream.runsEnded, ended.stream.live], [false, 1, undefined]);
  assert.deepEqual(events(growing, {type: 'agent_error', errorMessage: 'The provider is down.'}).rows.at(-1), {type: 'error', key: 'error', message: 'The provider is down.'});
  for (const stop of ['Request was aborted', 'Request was aborted.', 'The operation was aborted.']) {
    const stopped = events(growing, {type: 'agent_error', errorMessage: stop});
    assert.deepEqual([keys(stopped), stopped.stream.isStreaming], [['user:1'], false]);
  }
});

test('a frame whose sequence number does not follow the last for its run is dropped', () => {
  const next = (seq: number, piece: string): Frame => ({op: 'event', runId: 'r1', seq, event: delta({type: 'text_delta', contentIndex: 0, delta: piece})});
  const last = growing.stream.sequences.r1!;
  assert.equal(advance(growing, next(last + 2, 'X'), at), growing);
  assert.equal(advance(growing, next(last, 'X'), at), growing);
  assert.deepEqual(contents(advance(growing, {...next(40, 'p'), runId: 'r2'} as Frame, at).rows[1]), ['Help']);
  assert.deepEqual(contents(advance(growing, next(last + 1, 'lo'), at).rows[1]), ['Hello']);
});

test('a ready frame that says nothing is running ends a run the page thought was live', () => {
  assert.equal(advance(growing, {op: 'ready', running: true}, at), growing);
  const ended = advance(growing, {op: 'ready', running: false}, at);
  assert.deepEqual([ended.stream.isStreaming, ended.stream.runsEnded], [false, 1]);
  assert.equal(advance(asked, {op: 'ready', running: false}, at), asked);
});

test('the reconnecting row waits out a short grace period', () => {
  const connection = {isReconnecting: true, since: 1_000, lastError: 'socket closed'};
  assert.deepEqual(keys(refreshed(growing, {now: 1_000 + RECONNECT_GRACE_MS - 1, connection})), ['user:1', 'agent-run/assistant:2']);
  assert.deepEqual(refreshed(growing, {now: 1_000 + RECONNECT_GRACE_MS, connection}).rows.at(-1), {type: 'reconnecting', key: 'reconnecting', lastError: 'socket closed'});
  assert.deepEqual(keys(refreshed(growing, {now: 9_000, connection: {isReconnecting: false, since: 1_000}})), ['user:1', 'agent-run/assistant:2']);
});

test('a steer shows as pending; when its delivered message ends on the stream the steering message is dropped and the same row is consumed', () => {
  const sent = reloaded(events(growing, {type: 'message_end', message: assistant(2, [text('Hel')], {stopReason: 'toolUse'})}), [user(1, 'Hello'), assistant(2, [text('Hel')], {stopReason: 'toolUse'}), steering('s1', 3, 'Also B', {timestamp: 2, contentIndex: 0})], at);
  assert.deepEqual(sent.rows.map(row => row.type === 'user-message' && row.steering), [undefined, false, 'pending']);
  const delivered = events(sent, {type: 'message_end', message: user(4, 'Also B', {steer: true, steeringMessageId: 's1'})});
  assert.deepEqual([keys(delivered), delivered.rows.map(row => row.type === 'user-message' && row.steering), delivered.stream.messages.map(message => message.role)], [['user:1', 'agent-run/assistant:2', 'steering:s1'], [undefined, false, 'consumed'], ['user', 'assistant', 'user']]);
});


const FIXTURES = path.join(import.meta.dirname, '../../../../apps/agent-extension/fixtures/chat');
type Fixture = {name: string; frames: Frame[]; messages: Message[]; framesAfterAllow?: Frame[]; messagesWhileSuspended?: Message[]; sessionWhileSuspended?: {suspension: {toolCallId: string}}};
const fixtures: Fixture[] = readdirSync(FIXTURES).filter(file => file.endsWith('.json')).map(file => JSON.parse(readFileSync(path.join(FIXTURES, file), 'utf8')));

test('replaying each fixture from the stream gives the rows of its stored messages', () => {
  assert.ok(fixtures.length >= 7, `only ${fixtures.length} fixtures found`);
  for (const fixture of fixtures) {
    const live = played(openTranscript([], at), [...fixture.frames, ...(fixture.framesAfterAllow ?? [])]);
    assert.deepEqual(live.stream.messages, fixture.messages, `${fixture.name}: messages`);
    assert.deepEqual(live.rows, openTranscript(fixture.messages, at).rows, `${fixture.name}: rows`);
    assert.deepEqual([live.stream.isStreaming, live.stream.live], [false, undefined], `${fixture.name}: still streaming`);
  }
});

test('what each fixture shows', () => {
  const shown = Object.fromEntries(
    fixtures.map(fixture => [
      fixture.name,
      openTranscript(fixture.messages, at).rows.map(row => (row.type === 'assistant-activity' ? row.items.map(item => (item.kind === 'steps' ? `${item.status}:${item.steps.map(step => (step.kind === 'tool' ? `${step.name}[${step.state}]` : 'thinking')).join('+')}` : item.kind)).join(' | ') : row.type)),
    ]),
  );
  assert.deepEqual(shown['plain-answer'], ['user-message', 'content']);
  assert.deepEqual(shown['answer-with-thinking'], ['user-message', 'done:thinking | content']);
  assert.deepEqual(shown['tool-success'], ['user-message', 'content | done:fixture_lookup[done] | content']);
  assert.deepEqual(shown['tool-failure'], ['user-message', 'done:fixture_fail[error] | content']);
  assert.deepEqual(shown['stopped-turn'], ['user-message', 'content | error'], 'a stopped run keeps its box (16a point 2)');
  assert.deepEqual(shown['queued-message'], ['user-message', 'content', 'user-message', 'content']);
  assert.deepEqual(shown.approval, ['user-message', 'content | done:fixture_lookup[done] | content']);
});

test('the approval fixture: the paused tool call is waiting while the chat is suspended, and done after "allow"', () => {
  const approval = fixtures.find(fixture => fixture.name === 'approval')!;
  const waitingToolCallId = approval.sessionWhileSuspended!.suspension.toolCallId;
  const paused = refreshed(played(openTranscript([], at), approval.frames), {...at, waitingToolCallId});
  assert.deepEqual(paused.stream.messages, approval.messagesWhileSuspended);
  const state = (transcript: Transcript) => transcript.rows.flatMap(row => (row.type === 'assistant-activity' ? row.items.flatMap(item => (item.kind === 'steps' ? item.steps.map(step => step.kind === 'tool' && step.state) : [])) : []));
  assert.deepEqual(state(paused), ['waiting']);
  assert.deepEqual(state(played(paused, approval.framesAfterAllow!)), ['done']);
});

// ---- Identity (3.7)

test('an event that changes nothing to show returns the same rows, and one that changes a row keeps the others', () => {
  assert.equal(events(growing, delta({type: 'text_end', contentIndex: 0}), {type: 'turn_start'}).rows, growing.rows);
  const grown = events(growing, delta({type: 'text_delta', contentIndex: 0, delta: 'lo'}));
  assert.equal(grown.rows[0], growing.rows[0]);
  assert.notEqual(grown.rows[1], growing.rows[1]);
});

test('assistant streams keep the attachment selection stable, including when its latest turn settles', () => {
  const attachment = {role: 'user-message-metadata' as const, attachments: [{id: 'tab:1', type: 'tab'}], timestamp: 0};
  const initial = openTranscript([attachment, user(1, 'Summarize this page')], at);
  const growing = events(initial, {type: 'agent_start'}, {type: 'message_start', message: assistant(2, [])},
    delta({type: 'text_start', contentIndex: 0}), delta({type: 'text_delta', contentIndex: 0, delta: 'Answer'}));
  assert.equal(growing.sourceRows, initial.sourceRows);
  const next = reloaded(growing, [attachment, user(1, 'Summarize this page'), assistant(2, [text('Answer')]), user(3, 'Next')], at);
  assert.equal(next.sourceRows, initial.sourceRows);
  const replaced = reloaded(next, [{...attachment, attachments: [{id: 'tab:2', type: 'tab'}]}, next.stream.messages[1]!, ...next.stream.messages.slice(2)], at);
  assert.deepEqual(replaced.sourceRows.flatMap(row => row.attachments.map(item => item.id)), ['tab:2']);
});

test('inside a changed run, the items and steps that did not change are the same objects', () => {
  const before = events(asked, {type: 'agent_start'}, ...messageEvents(assistant(2, [call('c1', 'websearch'), text('Found it.'), call('c2', 'bash')], {stopReason: 'toolUse'})), {type: 'message_end', message: result('c1')});
  const after = events(before, {type: 'message_end', message: result('c2')});
  const [was, is] = [before.rows[1], after.rows[1]].map(row => (row?.type === 'assistant-activity' ? row.items : assert.fail('not a run')));
  assert.deepEqual([is![0] === was![0], is![1] === was![1], is![2] === was![2]], [true, true, false]);
});

test('rows before the latest turn are built once and never touched again', () => {
  const history: Message[] = Array.from({length: 40}, (_, turn) => [user(turn * 10 + 1), assistant(turn * 10 + 2, [call(`c${turn}`, 'bash'), text(`Answer ${turn}`)]), result(`c${turn}`)]).flat();
  const opened = openTranscript(history, at);
  const sent = played(opened, runFrames('r9', [user(901, 'One more'), assistant(902, [text('Sure, here it is.')])]));
  assert.deepEqual([sent.rows.length, sent.sealed.count], [82, 120]);
  for (let index = 0; index < 80; index++) assert.equal(sent.rows[index], opened.rows[index], `row ${index} was rebuilt`);
});

test('while streaming, only the last eight rows of the latest turn are compared', () => {
  const steers = Array.from({length: 12}, (_, index) => [steering(`s${index}`, 10 + index * 2), assistant(11 + index * 2, [text(`part ${index}`)], {stopReason: 'toolUse'})]).flat();
  const long = reloaded(events(asked, {type: 'agent_start'}), [user(1, 'Hello'), assistant(2, [text('start')], {stopReason: 'toolUse'}), ...steers], at);
  assert.equal(long.rows.length, 26);
  // The same messages as new objects: rows far from the end are taken as they were without looking; the last eight are compared, and being equal are kept too.
  const again = reloaded(long, [long.stream.messages[0]!, ...structuredClone(long.stream.messages.slice(1))], at);
  assert.equal(again.rows, long.rows);
});

test('messages fetched afresh rebuild the transcript, and equal rows are still the same objects', () => {
  const settled = played(asked, framesOf('r1', [{type: 'agent_start'}, ...messageEvents(assistant(2, [call('c1', 'bash'), text('Done')])), {type: 'message_end', message: result('c1')}, {type: 'agent_end'}]));
  const fetched = reloaded(settled, structuredClone([...settled.stream.messages]), at);
  assert.equal(fetched.rows, settled.rows);
  const edited = reloaded(settled, [user(1, 'Hello, edited')], at);
  assert.deepEqual(edited.rows.map(row => row.type === 'user-message' && row.text), ['Hello, edited']);
});

test('a refetch at a run end keeps the finished turns built; one that changed an earlier message rebuilds from there', () => {
  const history: Message[] = Array.from({length: 40}, (_, turn) => [user(turn * 10 + 1), assistant(turn * 10 + 2, [text(`Answer ${turn}`)])]).flat();
  const sent = played(openTranscript(history, at), runFrames('r9', [user(901, 'One more'), assistant(902, [text('Sure.')])]));
  const fetched = reloaded(sent, structuredClone([...sent.stream.messages]), at);
  assert.equal(fetched.sealed, sent.sealed, 'nothing before the latest turn was built again');
  assert.equal(fetched.rows, sent.rows);
  const changed = structuredClone([...sent.stream.messages]);
  changed[21] = assistant(102, [text('Answer 10, edited')]);
  const rebuilt = reloaded(sent, changed, at);
  assert.notEqual(rebuilt.sealed, sent.sealed);
  assert.equal(rebuilt.rows[20], sent.rows[20]);
  assert.notEqual(rebuilt.rows[21], sent.rows[21]);
});

// ---- Properties

const TOOLS = ['bash', 'read_file', 'websearch', 'edit_file', 'get_time', 'notification', 'status'];

/** A chat of several turns, each a user message and a run of one to three assistant messages with their tool results. */
function randomChat(seed: number): Message[][] {
  const source = random(seed);
  let clock = 0;
  let calls = 0;
  return Array.from({length: 1 + source.below(4)}, () => {
    const turn: Message[] = [{role: 'system', content: '', timestamp: ++clock}, user(clock, `q${clock}`)];
    for (let message = 1 + source.below(3); message > 0; message--) {
      const blocks = Array.from({length: 1 + source.below(4)}, () => source.pick([() => text(`t${source.below(1000)} words here`), () => thinking(source.pick(['', 'thinking it over'])), () => call(`c${++calls}`, source.pick(TOOLS), {n: source.below(9), path: `f${calls}.ts`})])());
      turn.push(assistant(++clock, blocks, {stopReason: message === 1 ? 'stop' : 'toolUse'}));
      for (const block of blocks) if (block.type === 'toolCall') turn.push(result(block.id, 'out', {isError: source.below(5) === 0, timestamp: ++clock}));
    }
    return turn;
  });
}

test('property: through any run, keys are unique, a row never changes place, and only the last row changes', () => {
  for (let seed = 1; seed <= 60; seed++) {
    let transcript = openTranscript([], at);
    for (const [index, turn] of randomChat(seed).entries()) {
      for (const frame of runFrames(`r${index}`, turn)) {
        const before = transcript;
        transcript = advance(transcript, frame, at);
        const now = keys(transcript);
        assert.equal(new Set(now).size, now.length, `seed ${seed}: duplicate key in ${now}`);
        const was = keys(before);
        assert.deepEqual(now.slice(0, was.length), was, `seed ${seed}: a row moved or vanished`);
        for (let row = 0; row < before.rows.length - 1; row++) assert.equal(transcript.rows[row], before.rows[row], `seed ${seed}: row ${row} was rebuilt`);
      }
    }
  }
});

test('property: the rows after a chat was streamed equal the rows of the same chat read from disk', () => {
  for (let seed = 1; seed <= 60; seed++) {
    const chat = randomChat(seed);
    const live = chat.reduce((transcript, turn, index) => played(transcript, runFrames(`r${index}`, turn)), openTranscript([], at));
    assert.deepEqual(live.rows, buildRows(chat.flat(), {isStreaming: false, isLatest: true}), `seed ${seed}`);
    assert.deepEqual(live.rows, openTranscript(chat.flat(), at).rows, `seed ${seed}`);
  }
});

test('property: the stream reducer never loses a message and never changes one it was given', () => {
  for (let seed = 1; seed <= 30; seed++) {
    const chat = randomChat(seed);
    const frozen = structuredClone(chat);
    const state = chat.reduce((stream, turn, index) => runFrames(`r${index}`, turn).reduce(applyFrame, stream), startStream([]));
    assert.deepEqual([state.messages, chat, state.isStreaming, state.runsEnded], [chat.flat(), frozen, false, chat.length]);
  }
});
