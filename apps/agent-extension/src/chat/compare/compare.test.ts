// A message compared across models: what each column shows, and the model menu's choice of models.
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {buildRows, type Row} from '../rows.ts';
import {assistant, text, user} from '../testing.ts';
import {foldOf, turnsOf, workedFor} from '../view/turns.ts';
import {MAX_COMPARED, toggledCompare} from '../composer/models.ts';
import {answerRows, columnState, costLabel, promptOf, rememberFailures, showsBranches, takeFailures, workedMs} from './compare.ts';

const model = (modelId: string) => ({provider: 'p', modelId, thinkingLevel: 'off', fastMode: false});

test('choosing models to compare: added in order, taken out again, never none and never more than the most', () => {
  const [a, b, c, d, e] = ['a', 'b', 'c', 'd', 'e'].map(model) as [ReturnType<typeof model>, ReturnType<typeof model>, ReturnType<typeof model>, ReturnType<typeof model>, ReturnType<typeof model>];
  assert.deepEqual(toggledCompare([a], b), [a, b]);
  assert.deepEqual(toggledCompare([a, b], {...a, thinkingLevel: 'high'}), [b]);
  assert.deepEqual(toggledCompare([a], a), [a]);
  assert.equal(MAX_COMPARED, 8);
  const full = Array.from({length: MAX_COMPARED}, (_, index) => model(`m${index}`));
  assert.deepEqual(toggledCompare([a, b, c, d], e), [a, b, c, d, e]);
  assert.deepEqual(toggledCompare(full, e), full);
});

test('a column says what its chat is doing, from its status and its stream', () => {
  assert.deepEqual(
    [columnState('suspended', true), columnState('idle', true), columnState('running', false), columnState('errored', false), columnState('aborted', false), columnState('interrupted', false), columnState('idle', false)],
    ['waiting', 'working', 'working', 'failed', 'failed', 'stopped', 'done'],
  );
});

test('the shared message is said once over the columns; each column keeps the rest', () => {
  const rows = [{type: 'user-message', key: 'u1', text: 'Fix it', attachments: [], timestamp: 1, steering: undefined}, {type: 'system-message', key: 's'}, {type: 'user-message', key: 'u2', text: 'More', attachments: [], timestamp: 3, steering: undefined}] as unknown as Row[];
  assert.equal(promptOf(rows), 'Fix it');
  assert.deepEqual(answerRows(rows).map(row => row.key), ['s', 'u2']);
});

test('a column without the shared message still times its reply from when the message was sent, to when the reply ended', () => {
  const rows = answerRows(buildRows([user(1_000, 'Fix it'), assistant(17_500, [text('Fixed.')], {completedAt: 18_000})], {isStreaming: false, isLatest: true}));
  assert.deepEqual(rows.map(row => row.type), ['assistant-activity']);
  const [turn] = turnsOf(rows);
  const fold = foldOf(turn!)!;
  assert.deepEqual([fold.startedAt, workedFor(fold.ms)], [1_000, '17s']);
  // While it works, the line counts from the message too.
  const [working] = turnsOf(answerRows(buildRows([user(1_000, 'Fix it'), assistant(2_000, [text('Look')])], {isStreaming: true, isLatest: true})));
  assert.equal(foldOf(working!)!.startedAt, 1_000);
});

test('time from the message to the last reply, or to now while working; cost as the provider said it, else estimated', () => {
  const messages = [{role: 'user', content: 'x', timestamp: 1_000}, {role: 'assistant', content: [], timestamp: 61_000, usage: {cost: {total: 0.05}}, auxCostKind: 'api-reported'}] as never[];
  assert.deepEqual([workedMs(messages, false, 99_000), workedMs(messages, true, 99_000), workedMs([], false, 1)], [60_000, 98_000, undefined]);
  assert.match(costLabel(messages)!, /^\$0\.05$/);
  assert.match(costLabel([{role: 'assistant', content: [], timestamp: 1, usage: {cost: {total: 0.01}}, auxCostKind: 'cli-estimate'}] as never[])!, /^~\$0\.01$/);
  assert.equal(costLabel([]), undefined);
});

test('branches show only where the chats are on different ones; what failed is kept once for the group page', () => {
  const chat = (branch: string | null) => ({id: 'x', status: 'idle', trigger: {compare: {id: 'g', index: 0}}, branch});
  assert.deepEqual([showsBranches([chat('main'), chat('main')]), showsBranches([chat('aux/a'), chat('aux/b')]), showsBranches([chat(null), chat(null)])], [false, true, false]);
  rememberFailures('g', [{name: 'B', error: 'No.'}]);
  assert.deepEqual([takeFailures('g'), takeFailures('g')], [[{name: 'B', error: 'No.'}], []]);
});
