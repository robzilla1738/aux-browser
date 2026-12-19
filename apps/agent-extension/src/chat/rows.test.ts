import assert from 'node:assert/strict';
import {test} from 'node:test';
import {isAbortText, messageKey, partialArguments, shownText, type Message} from './messages.ts';
import {buildRows, type Row, type RunItem} from './rows.ts';
import {argumentScanner, growAssistant, type AssistantMessage} from '../../../shared/assistant-stream.ts';
import {assistant, call, interruption, result, steering, system, text, thinking, user} from './testing.ts';

const stored = {isStreaming: false, isLatest: true};
const streaming = {isStreaming: true, isLatest: true};
const keys = (rows: Row[]) => rows.map(row => row.key);
const items = (row: Row | undefined): RunItem[] => (row?.type === 'assistant-activity' ? row.items : assert.fail(`not a run: ${row?.type}`));
const shape = (row: Row | undefined) => items(row).map(item => (item.kind === 'steps' ? `steps(${item.status}):${item.steps.map(step => (step.kind === 'tool' ? `${step.name}[${step.state}]` : 'thinking')).join('+')}` : item.kind === 'question' ? `question:${item.step.name}[${item.step.state}]` : `${item.kind}:${item.kind === 'content' ? item.text : item.message}`));

test('a question and its answer are a user row and a run row', () => {
  const rows = buildRows([{role: 'system', content: '', timestamp: 10}, {role: 'user-message-metadata', attachments: [{id: 'tab:1', type: 'tab'}], timestamp: 9}, user(10, 'Hello'), assistant(11, [text('Hi')])], stored);
  assert.deepEqual(keys(rows), ['user:10', 'agent-run/assistant:11']);
  assert.deepEqual(rows[0], {type: 'user-message', key: 'user:10', text: 'Hello', attachments: [{id: 'tab:1', type: 'tab'}], timestamp: 10, steering: undefined});
  assert.deepEqual(shape(rows[1]), ['content:Hi']);
  const attachments = [{id: 'picture', type: 'file', name: 'portrait.png', path: './attachments/portrait.png'}];
  assert.deepEqual(buildRows([{...user(10, 'Hello'), attachments}], stored)[0],
    {type: 'user-message', key: 'user:10', text: 'Hello', attachments, timestamp: 10, steering: undefined});
});

test('a message has the same key live and stored', () => {
  const keyed: Message[] = [{role: 'turn-lifecycle', event: 'started', turnId: 't1', timestamp: 1}, steering('s1', 2), user(3, 'x', {steer: true, steeringMessageId: 's1'}), result('c1'), user(5), assistant(6, [])];
  assert.deepEqual(keyed.map(messageKey), ['turn:t1:started', 'steering:s1', 'user:steering:s1', 'toolResult:c1', 'user:5', 'assistant:6']);
});

test('messages that are not drawn: tool results, lifecycle, the tools declaration, hidden system kinds, and anything before "start from here"', () => {
  const messages: Message[] = [
    {role: 'system', content: '', timestamp: 1, toolsAdded: []},
    user(1),
    assistant(2, [call('c1', 'read_file')], {stopReason: 'toolUse'}),
    result('c1'),
    {role: 'turn-lifecycle', event: 'started', turnId: 't', timestamp: 3},
    system('proactive_mode', 4),
    system('subagent_done', 4),
    system('routine_trigger', 5),
    user(8),
  ];
  assert.deepEqual(keys(buildRows(messages, stored)), ['user:1', 'agent-run/assistant:2', 'system-message:5', 'user:8']);
  assert.deepEqual(keys(buildRows(messages, {...stored, startFrom: 5})), ['system-message:5', 'user:8']);
  assert.deepEqual(['routine_trigger', 'memory_signal', 'agent_message', 'pull_request_watch'].map((kind, index) => buildRows([system(kind, index)], stored).length), [1, 1, 1, 1]);
});

test('interruption records: dropped inside a run and before a user message, kept at the very end, and never drawn', () => {
  const run = [user(1), assistant(2, [text('Half')], {stopReason: 'aborted', errorMessage: 'Request was aborted'})];
  // A trailing record, nothing after it: the run ends stopped, in the aborted box; the record draws nothing of its own.
  const trailing = buildRows([user(1), assistant(2, [call('c1', 'bash')], {stopReason: 'toolUse'}), result('c1'), interruption(3)], stored);
  assert.deepEqual([keys(trailing), shape(trailing[1])], [['user:1', 'agent-run/assistant:2'], ['steps(stopped):bash[done]', 'error:Request was aborted']]);
  // The same, once a user message follows: the record is gone and the run reads as finished.
  const followed = buildRows([user(1), assistant(2, [call('c1', 'bash')], {stopReason: 'toolUse'}), result('c1'), interruption(3), user(4)], stored);
  assert.deepEqual(shape(followed[1]), ['steps(done):bash[done]']);
  // In the middle of a run it is dropped.
  const middle = buildRows([user(1), interruption(2), assistant(3, [text('Done')])], stored);
  assert.deepEqual([keys(middle), shape(middle[1])], [['user:1', 'agent-run/assistant:2'], ['content:Done']]);
  // An interrupting steer takes over: the stopped message goes even though it has content.
  assert.deepEqual(keys(buildRows([...run, user(3, 'Instead', {interruptSteer: true})], stored)), ['user:1', 'user:3']);
  assert.deepEqual(keys(buildRows([...run, user(3, 'Next')], stored)), ['user:1', 'agent-run/assistant:2', 'user:3']);
  // A question answered by typing: the record right after the question's result is always skipped.
  const answered = buildRows([user(1), assistant(2, [call('q', 'ask_user_question')], {stopReason: 'toolUse'}), result('q', 'typed', {toolName: 'ask_user_question'}), interruption(3)], stored);
  assert.deepEqual(shape(answered[1]), ['question:ask_user_question[done]']);
});

test('only the three abort texts say the user stopped the run', () => {
  assert.deepEqual(['Request was aborted', ' request was aborted. ', 'The operation was aborted.', 'Aborted', 'The run was stopped', undefined].map(isAbortText), [true, true, true, false, false, false]);
});

test('markup meant for the model is removed from assistant text, and a block left empty is not drawn', () => {
  assert.equal(shownText('<has_function_call>Looking.<system-message>\nnote\n</system-message> Then <SYSTEM-MESSAGE>x</SYSTEM-MESSAGE>done. '), 'Looking. Then done.');
  const rows = buildRows([user(1), assistant(2, [text('<has_function_call>'), text('<system-message>only this</system-message>'), text(' Kept ')])], stored);
  assert.deepEqual(shape(rows[1]), ['content:Kept']);
});

test('consecutive assistant messages are one run: text is content, thinking and tool calls are steps groups that text and the end of a message close', () => {
  const rows = buildRows(
    [
      user(1),
      assistant(2, [thinking('**Plan**'), call('c1', 'websearch'), text('First.'), call('c2', 'read_file'), thinking('   ')], {stopReason: 'toolUse'}),
      result('c1'),
      result('c2'),
      assistant(3, [call('c3', 'bash'), text('Done.')]),
      result('c3', 'boom', {isError: true}),
    ],
    stored,
  );
  assert.deepEqual(keys(rows), ['user:1', 'agent-run/assistant:2']);
  assert.deepEqual(shape(rows[1]), ['steps(done):thinking+websearch[done]', 'content:First.', 'steps(done):read_file[done]', 'steps(done):bash[error]', 'content:Done.']);
  assert.deepEqual(items(rows[1]).map(item => item.key), ['agent-run/assistant:2/step/thinking:2:0', 'agent-run/assistant:2/content/0', 'agent-run/assistant:2/step/c2', 'agent-run/assistant:2/step/c3', 'agent-run/assistant:2/content/1']);
});

test('a steps group is streaming while the run streams, done when the run finished normally or text follows, else stopped', () => {
  const stopped = [user(1), assistant(2, [call('c1', 'bash'), text('Then'), call('c2', 'bash')], {stopReason: 'aborted', errorMessage: 'Request was aborted'}), result('c1')];
  assert.deepEqual(shape(buildRows(stopped, stored)[1]), ['steps(done):bash[done]', 'content:Then', 'steps(stopped):bash[done]', 'error:Request was aborted']);
  const waiting = [stopped[0]!, {...stopped[1]!, stopReason: 'toolUse'} as Message, stopped[2]!];
  assert.deepEqual(shape(buildRows(waiting, streaming)[1]), ['steps(streaming):bash[done]', 'content:Then', 'steps(streaming):bash[running]']);
  // A run that already ended for good does not come alive again when the chat starts its next run.
  assert.deepEqual(shape(buildRows(stopped, streaming)[1]), ['steps(done):bash[done]', 'content:Then', 'steps(stopped):bash[done]']);
});

test('the tool call the chat is suspended on is waiting, streaming or not', () => {
  const messages = [user(1), assistant(2, [call('c1', 'bash'), call('c2', 'fixture_lookup')], {stopReason: 'toolUse'}), result('c1')];
  assert.deepEqual(shape(buildRows(messages, {...stored, waitingToolCallId: 'c2'})[1]), ['steps(done):bash[done]+fixture_lookup[waiting]']);
  assert.deepEqual(shape(buildRows(messages, {...streaming, waitingToolCallId: 'c2'})[1]), ['steps(streaming):bash[done]+fixture_lookup[waiting]']);
});

test('only the latest run shows an error, only when not streaming; a stop with a message keeps its box; a full disk takes precedence', () => {
  const failed = [user(1), assistant(2, [text('Trying')], {stopReason: 'error', errorMessage: 'The model refused.'})];
  assert.deepEqual(shape(buildRows(failed, stored)[1]), ['content:Trying', 'error:The model refused.']);
  assert.deepEqual(shape(buildRows(failed, streaming)[1]), ['content:Trying']);
  assert.deepEqual(shape(buildRows(failed, {isStreaming: false, isLatest: false})[1]), ['content:Trying']);
  assert.deepEqual(shape(buildRows([...failed, user(3), assistant(4, [text('Again')])], stored)[1]), ['content:Trying']);

  const aborted = (errorMessage?: string) => shape(buildRows([user(1), assistant(2, [text('Half')], {stopReason: 'aborted', ...(errorMessage ? {errorMessage} : {})})], stored)[1]);
  // A run the person stopped ends in the aborted box with Retry (16a point 2, conformance Chat 1).
  assert.deepEqual([aborted(), aborted('Request was aborted'), aborted('Stopped by a limit.')], [['content:Half'], ['content:Half', 'error:Request was aborted'], ['content:Half', 'error:Stopped by a limit.']]);

  const diskFull = [user(1), assistant(2, [call('c1', 'write_file')], {stopReason: 'error', errorMessage: 'Tool failed.'}), result('c1', 'SqliteError: database or disk is full', {isError: true})];
  assert.deepEqual(shape(buildRows(diskFull, stored)[1]).at(-1), 'error:database or disk is full');

  const noSpace = [...diskFull.slice(0, -1), result('c1', 'ENOSPC: write', {isError: true})];
  assert.deepEqual(shape(buildRows(noSpace, stored)[1]).at(-1), 'error:database or disk is full');

  // The error item carries what its kind is read from (9.5b).
  const retryOf = (messages: Parameters<typeof buildRows>[0]) => {
    const row = buildRows(messages, stored)[1];
    const item = row?.type === 'assistant-activity' ? row.items.find(each => each.kind === 'error') : undefined;
    return item?.kind === 'error' ? item.stopReason : 'no row';
  };
  assert.deepEqual([retryOf(failed), retryOf([user(1), assistant(2, [text('Half')], {stopReason: 'aborted', errorMessage: 'Stopped by a limit.'})]), retryOf(diskFull)], ['error', 'aborted', 'error']);
});

test('a steering message is drawn where it landed, by its anchor, splitting the message it interrupted', () => {
  const answer = assistant(2, [text('One'), call('c1', 'bash'), text('Two')], {stopReason: 'toolUse'});
  const rows = buildRows([user(1), answer, steering('s1', 9, 'Also check B', {timestamp: 2, contentIndex: 0}), result('c1')], streaming);
  assert.deepEqual(keys(rows), ['user:1', 'agent-run/assistant:2', 'steering:s1', 'agent-run/assistant:2/after/s1']);
  assert.deepEqual([shape(rows[1]), rows[2]?.type === 'user-message' && [rows[2].text, rows[2].steering], shape(rows[3])], [['content:One'], ['Also check B', 'pending'], ['steps(streaming):bash[done]', 'content:Two']]);
  assert.deepEqual(items(rows[3]).map(item => item.key), ['agent-run/assistant:2/step/c1', 'agent-run/assistant:2/content/1']);
  // Without an anchor, or with one whose message is not here, it sits where it is in the list.
  const listed = buildRows([user(1), assistant(2, [text('One')]), steering('s1', 3), assistant(4, [text('Two')])], stored);
  const lost = buildRows([user(1), assistant(2, [text('One')]), steering('s1', 3, 'x', {timestamp: 777, contentIndex: 0}), assistant(4, [text('Two')])], stored);
  assert.deepEqual([keys(listed), keys(lost)], [['user:1', 'agent-run/assistant:2', 'steering:s1', 'agent-run/assistant:2/after/s1'], keys(listed)]);
});

test('a steer is pending until delivered; delivered, its row keeps its key whether or not the steering message is still there', () => {
  const before = [user(1), assistant(2, [text('Working')]), steering('s1', 3, 'Also B'), assistant(4, [text('On B now')])];
  const delivered = user(5, 'Also B', {steer: true, steeringMessageId: 's1'});
  const both = buildRows([...before, delivered], stored);
  const dropped = buildRows([before[0]!, before[1]!, delivered, before[3]!], stored);
  const state = (rows: Row[]) => rows.map(row => (row.type === 'user-message' ? row.steering : 'run'));
  assert.deepEqual([state(buildRows(before, streaming)), state(both), state(dropped)], [[undefined, 'run', 'pending', 'run'], [undefined, 'run', 'consumed', 'run'], [undefined, 'run', 'consumed', 'run']]);
  assert.deepEqual([keys(both), keys(dropped)], [['user:1', 'agent-run/assistant:2', 'steering:s1', 'agent-run/assistant:2/after/s1'], keys(both)]);
});

test('a steer Aux or another agent sent is never the person\'s bubble: a notice by its source, an older chat\'s finish notice by its words', () => {
  const answer = assistant(2, [text('Spawning'), call('c1', 'subagent')], {stopReason: 'toolUse'});
  const notice = {...steering('n1', 3, 'Sub-agents finished: k1 ("Plan"): idle.', {timestamp: 2, contentIndex: 1}), sourceRole: 'system-message'};
  const old = steering('n2', 4, 'Subagent 7tSsomMDJol6aONa (Draft parallel workflow) finished: idle. Use subagent_wait for its result.');
  const delivered = {...system('subagent_done', 5), metadata: {steer: true, steeringMessageId: 'n1'}};
  const rows = buildRows([user(1), answer, notice, old, result('c1'), delivered, assistant(6, [text('Done')])], stored);
  assert.deepEqual(keys(rows), ['user:1', 'agent-run/assistant:2']);
  // The person's own steer with the same words as a notice but more is still theirs.
  assert.deepEqual(keys(buildRows([user(1), steering('s1', 2, 'Subagent x (y) finished: idle. Use subagent_wait for its result. Then stop.')], stored)), ['user:1', 'steering:s1']);
});

test('the message still arriving joins the latest run under the key it will keep', () => {
  const rows = buildRows([user(1), assistant(2, [call('c1', 'bash')], {stopReason: 'toolUse'}), result('c1')], {...streaming, live: assistant(3, [text('Almost')])});
  assert.deepEqual([keys(rows), shape(rows[1]), rows[1]?.type === 'assistant-activity' && rows[1].isStreaming], [['user:1', 'agent-run/assistant:2'], ['steps(streaming):bash[done]', 'content:Almost'], true]);
  assert.deepEqual(keys(buildRows([user(1)], {...streaming, live: assistant(2, [text('Hi')])})), keys(buildRows([user(1), assistant(2, [text('Hi')])], stored)));
});

test('compaction, branch and shown system messages are rows of their own and end a run', () => {
  const rows = buildRows([user(1), assistant(2, [text('A')]), {role: 'compaction', timestamp: 3, summary: 'So far'}, {role: 'session-branch', timestamp: 5}, system('agent_message', 6), assistant(7, [text('B')])], stored);
  assert.deepEqual(keys(rows), ['user:1', 'agent-run/assistant:2', 'compaction:3', 'session-branch:5', 'system-message:6', 'agent-run/assistant:7']);
  assert.deepEqual(rows[2], {type: 'compacting', key: 'compaction:3', status: 'done', summary: 'So far'});
});

test('hidden tools are no steps, and bash_interact output joins the bash step that opened its shell by execSessionId', () => {
  const rows = buildRows(
    [
      user(1),
      assistant(2, [call('c0', 'get_time'), call('c1', 'bash', {command: 'python'}), call('c2', 'subagent_wait'), call('c5', 'status')], {stopReason: 'toolUse'}),
      result('c1', '>>>', {details: {execSessionId: 7}}),
      assistant(3, [call('c3', 'bash_interact', {exec_session_id: 7, input: '1+1'}), call('c4', 'bash_interact', {exec_session_id: 'other'})]),
      result('c3', '2'),
      result('c4', '?'),
    ],
    stored,
  );
  assert.deepEqual(shape(rows[1]), ['steps(done):bash[done]'], 'a follow-up naming no known session is dropped');
  const [group] = items(rows[1]);
  assert.deepEqual(group?.kind === 'steps' && group.steps[0]?.kind === 'tool' && group.steps[0].interactions.map(step => step.id), ['c3']);
});

test('a run carries the sources its tools returned, by id and as <id>#1; one without a url is not a source (6.2)', () => {
  const rows = buildRows([user(1), assistant(2, [call('c1', 'websearch')]), result('c1', '', {details: {sources: [{id: 'src1', url: 'https://a.example/', title: 'A'}, {id: 'src2', url: 'https://b.example/', title: 'B'}, {id: 'src3', title: 'C'}]}})], stored);
  assert.deepEqual(rows[1]?.type === 'assistant-activity' && Object.keys(rows[1].sources).sort(), ['src1', 'src1#1', 'src2', 'src2#1']);
});

test("a tool call's arguments are read from as much of their JSON as has arrived", () => {
  const pieces = ['{', '{"pa', '{"path":', '{"path":"a.t', '{"path":"a.ts",', '{"path":"a.ts","lines":[1,2', '{"path":"a.ts","lines":[1,2],"deep":{"x":tr', '{"path":"a.ts","lines":[1,2]}'];
  assert.deepEqual(pieces.map(partialArguments), [{}, undefined, {path: null}, {path: 'a.t'}, {path: 'a.ts'}, {path: 'a.ts', lines: [1, 2]}, undefined, {path: 'a.ts', lines: [1, 2]}]);
  assert.deepEqual([partialArguments(''), partialArguments('[1]'), partialArguments('{"a":"q\\"uo')], [undefined, undefined, {a: 'q"uo'}]);
  assert.deepEqual([partialArguments('{"a":"q\\'), partialArguments('{"key"'), partialArguments('{"a":1,"key"'), partialArguments('{"a":{"b":1,"key"')], [{a: 'q'}, undefined, {a: 1}, {a: {b: 1}}]);
  assert.deepEqual([partialArguments('{"a":"hi\\u12'), partialArguments('{"a":"hi\\\\u12'), partialArguments('{"a":1,"b":{"unfin'), partialArguments('{"a":1,"b":{"k"'), partialArguments('{"a":1]}')], [{a: 'hi'}, {a: 'hi\\u12'}, {a: 1, b: {}}, {a: 1, b: {}}, undefined]);
});

test("a tool call's arguments are read on from where the last piece left them: each character once, and right at every value", () => {
  // The reference is the arguments themselves: after each value has arrived they are exactly the pairs so far, and
  // inside a string they are its text so far. The spot cases above cover what lies between.
  const pairs: [string, unknown][] = [['path', 'src/a.ts'], ['lines', [1, -2.5e3, true, null]], ['deep', {x: {y: ['q"uo\\te', 'é 😀\u0001']}}], ['__proto__', {kept: 1}], ['empty', {}], ['none', []], ['body', 'plain text to stream']];
  const scanner = argumentScanner();
  let json = '{', fed = 0;
  const feed = (until: string) => {
    json = until;
    for (; fed < json.length; fed += 3) scanner.feed(json.slice(fed, Math.min(fed + 3, json.length)));
    fed = json.length;
  };
  const expected: Record<string, unknown> = {};
  pairs.forEach(([key, value], index) => {
    const head = `${json}${index ? ',' : ''}${JSON.stringify(key)}:`;
    if (typeof value === 'string' && !/["\\\u0000-\u001f]/.test(value)) {
      // Halfway into a plain string, the value is its first half.
      feed(`${head}"${value.slice(0, 7)}`);
      assert.deepEqual(scanner.read(), {...JSON.parse(JSON.stringify(expected)), [key]: value.slice(0, 7)});
    }
    feed(head + JSON.stringify(value));
    Object.defineProperty(expected, key, {value, enumerable: true, configurable: true, writable: true});
    assert.deepEqual(scanner.read(), expected, json);
  });
  feed(`${json}}`);
  assert.deepEqual([scanner.read(), scanner.scanned], [JSON.parse(json), json.length]);
  assert.equal(Object.getPrototypeOf(scanner.read()), Object.prototype);
});

test('a long argument streamed in small deltas costs its length once, not once per delta', () => {
  // 400 KB in 3-character deltas: reading the whole text again on each would be about 27 GB of scanning.
  const json = JSON.stringify({path: 'big.txt', content: 'a line with "quotes" and \\ é 😀\n'.repeat(12_000)});
  let message: AssistantMessage = growAssistant({role: 'assistant', content: [], timestamp: 1, stopReason: 'stop'}, {type: 'toolcall_start', contentIndex: 0, id: 'c1', toolName: 'write'});
  for (let at = 0; at < json.length; at += 3) message = growAssistant(message, {type: 'toolcall_delta', contentIndex: 0, delta: json.slice(at, at + 3)});
  const block = message.content[0];
  assert.deepEqual(block?.type === 'toolCall' && [block.arguments, block.partialJson === json], [JSON.parse(json), true]);
});

test('thinking that arrives after the answer in the same message is read before it; thinking that leads to a tool call keeps its place', () => {
  assert.deepEqual(shape(buildRows([user(1), assistant(2, [text('Answer'), thinking('Why')])], stored)[1]), ['steps(done):thinking', 'content:Answer']);
  const rows = buildRows([user(1), assistant(2, [text('Looking'), thinking('Which file'), call('c1', 'read_file'), text('More'), thinking('Then')])], stored);
  assert.deepEqual(shape(rows[1]), ['content:Looking', 'steps(done):thinking+read_file[done]+thinking', 'content:More']);
});

test('a continued chat’s first row says which tool it came from and how; the same session by default', () => {
  // As the daemon writes it (native-sessions.ts `land`): the session's id and start as `sessionId` and `date`.
  const rows = buildRows([
    {role: 'session-origin', tool: 'claude', sessionId: 'n1', date: 100, follow: true, continuedAt: 150, timestamp: 1},
    user(2),
    {role: 'session-origin', tool: 'codex', sessionId: 'n2', date: 200, mode: 'copy', follow: false, timestamp: 3},
    // No start recorded: the row still says where it came from, without a date.
    {role: 'session-origin', tool: 'claude', sessionId: 'n3', timestamp: 4} as never,
  ], stored);
  assert.deepEqual(rows[0], {type: 'session-origin', key: 'session-origin:1', tool: 'claude', created: 100, mode: 'same'});
  assert.deepEqual(rows[2], {type: 'session-origin', key: 'session-origin:3', tool: 'codex', created: 200, mode: 'copy'});
  assert.deepEqual(rows.at(-1), {type: 'session-origin', key: 'session-origin:4', tool: 'claude', mode: 'same'});
});

test('model-handoff messages project to divider rows and close any preceding run', () => {
  const rows = buildRows([
    user(1),
    assistant(2, [], {stopReason: 'error', errorMessage: 'Model unavailable'}),
    {role: 'model-handoff', from: {provider: 'meta', modelId: 'muse-ember-1.1'}, to: {provider: 'claude-code', modelId: 'sonnet'}, mode: 'context-handoff', recoveredFromError: true, timestamp: 3},
    assistant(4, [text('Recovered cleanly.')]),
  ], stored);
  assert.deepEqual(keys(rows), ['user:1', 'model-handoff:3', 'agent-run/assistant:4']);
  assert.deepEqual(rows[1], {
    type: 'model-handoff',
    key: 'model-handoff:3',
    from: {provider: 'meta', modelId: 'muse-ember-1.1'},
    to: {provider: 'claude-code', modelId: 'sonnet'},
    mode: 'context-handoff',
    recoveredFromError: true,
    timestamp: 3,
  });
});

test('swarm_wake and parked swarm_wait close the preceding run and mark the next run to open its own turn', () => {
  const rows = buildRows([
    user(1_000, 'they have no logs?'),
    assistant(2_000, [text('Yes — they are writing code.')]),
    system('swarm_wake', 10_000),
    assistant(12_000, [
      text('gc-tuner done — first lane landed.'),
      call('w1', 'tool_call', {name: 'swarm_wait', arguments: {since: 38}}),
    ], {stopReason: 'toolUse'}),
    result('w1', 'Parked after #38 (mentions wake you). Your turn ends now.'),
    assistant(25_000, [text('Follow-up after park without explicit wake row.')]),
  ], stored);
  assert.deepEqual(keys(rows), ['user:1000', 'agent-run/assistant:2000', 'agent-run/assistant:12000', 'agent-run/assistant:25000']);
  assert.equal(rows[1]?.type === 'assistant-activity' && rows[1].opensTurn, undefined);
  assert.deepEqual(rows[2]?.type === 'assistant-activity' && [rows[2].opensTurn, rows[2].startedAt], [true, 10_000]);
  assert.deepEqual(rows[3]?.type === 'assistant-activity' && [rows[3].opensTurn, rows[3].startedAt], [true, undefined]);

  // A swarm_wait that returned immediately ("Already waiting...") did not park and does not split the run.
  const immediate = buildRows([
    user(1_000, 'status?'),
    assistant(2_000, [call('w2', 'swarm_wait', {since: 5})], {stopReason: 'toolUse'}),
    result('w2', 'Already waiting for you since #5:\n#6 @coordinator done'),
    assistant(3_000, [text('Worker finished.')]),
  ], stored);
  assert.deepEqual(keys(immediate), ['user:1000', 'agent-run/assistant:2000']);
});
