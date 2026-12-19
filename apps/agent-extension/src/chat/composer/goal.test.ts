import assert from 'node:assert/strict';
import {test} from 'node:test';
import {goalCommand, goalOf, goalState, type Goal} from './goal.ts';
import {buildRows} from '../rows.ts';
import {assistant, text} from '../testing.ts';

const goal = (fields: Partial<Goal> = {}): Goal => ({id: 'g', objective: 'All tests pass', status: 'active', phase: 'working', round: 3, maxRounds: 20, ...fields});

test('/goal alone shows it, three words control it, anything else sets it', () => {
  assert.deepEqual(['', '  ', 'pause', 'Resume', ' clear ', 'pause the deploy', 'all tests pass'].map(goalCommand),
    [{action: 'show'}, {action: 'show'}, {action: 'pause'}, {action: 'resume'}, {action: 'clear'}, {action: 'set', objective: 'pause the deploy'}, {action: 'set', objective: 'all tests pass'}]);
});

test('the line: its state, and the reviewer\'s reason or why Aux changed it', () => {
  assert.equal(goalOf({goal: {id: 'g', objective: 'x', status: 'gone', round: 1, maxRounds: 20}}), undefined);
  const {maxRounds, ...current} = goal();
  assert.deepEqual(goalOf({goal: current}), current);
  assert.equal(goalOf(null), undefined);
  assert.deepEqual(goalOf({goal: goal()}), goal());
  assert.deepEqual(goalState(goal({reason: 'b is missing'})), {state: 'Working', detail: 'b is missing'});
  assert.deepEqual(goalState(goal({phase: 'checking'})), {state: 'Checking', detail: undefined});
  assert.deepEqual(goalState(goal({phase: 'waiting', reason: 'the build'})), {state: 'Working', detail: 'Waiting for background work'});
  assert.deepEqual(goalState(goal({status: 'paused', cause: 'rounds', reason: 'still failing'})), {state: 'Paused', detail: 'Reached the limit of 20 rounds'});
  assert.deepEqual(goalState(goal({status: 'paused', cause: 'stalled', reason: 'still failing'})), {state: 'Paused', detail: 'Not making progress: still failing'});
  assert.deepEqual(goalState(goal({status: 'blocked', reason: 'needs a sign-in'})), {state: 'Blocked', detail: 'needs a sign-in'});
  assert.deepEqual(goalState(goal({status: 'done', reason: 'all 40 pass'})), {state: 'Done', detail: 'all 40 pass'});
});

test('the transcript: a quiet row when a goal is set or resumed and for each check, never its hidden prompts', () => {
  const rows = buildRows([
    {role: 'system-message', kind: 'goal', content: 'A goal is now active…', metadata: {goalId: 'g', event: 'set', objective: 'All tests pass'}, timestamp: 1},
    assistant(2, [text('Ran them.')]),
    {role: 'goal-check', goalId: 'g', round: 2, status: 'active', reason: 'two fail', verdict: 'continue', timestamp: 3},
    {role: 'system-message', kind: 'goal', content: 'Continue working…', metadata: {goalId: 'g', event: 'continue'}, timestamp: 4},
    assistant(5, [text('Fixed them.')]),
    {role: 'goal-check', goalId: 'g', round: 2, status: 'done', reason: 'all pass', verdict: 'done', timestamp: 6},
  ], {isStreaming: false, isLatest: true});
  assert.deepEqual(rows.map(row => row.type === 'goal' ? `goal:${row.event}` : row.type),
    ['goal:set', 'assistant-activity', 'goal:check', 'assistant-activity', 'goal:check']);
});
