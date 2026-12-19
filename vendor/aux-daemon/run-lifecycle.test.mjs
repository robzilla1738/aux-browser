import assert from 'node:assert/strict';
import test from 'node:test';
import {RUN_STATUSES, stepRunStatus} from './stores/sessions.mjs';

test('a chat stops once: a live chat takes the stop, a stopped one only closes a turn left open', () => {
  assert.deepEqual(RUN_STATUSES, ['idle', 'running', 'suspended', 'interrupted', 'aborted', 'errored']);
  const rows = [
    ['idle', 'start', 'running', []], ['running', 'suspend', 'suspended', []], ['suspended', 'resume', 'running', []], ['running', 'finish', 'idle', []],
    ['running', 'interrupt', 'interrupted', ['close-turn']], ['running', 'abort', 'aborted', ['close-turn']], ['running', 'fail', 'errored', ['close-turn']],
    // D-2: a suspended chat's stop also answers its open request.
    ['suspended', 'interrupt', 'interrupted', ['close-turn', 'reject-request']], ['suspended', 'abort', 'aborted', ['close-turn', 'reject-request']],
    ['interrupted', 'interrupt', 'interrupted', ['close-turn']], ['interrupted', 'abort', 'interrupted', ['close-turn']], ['aborted', 'fail', 'aborted', ['close-turn']],
    ['errored', 'start', 'running', []], ['interrupted', 'start', 'running', []],
  ];
  for (const [status, event, next, effects] of rows) assert.deepEqual(stepRunStatus(status, event), {status: next, effects}, `${status} + ${event}`);
  for (const [status, event] of [['idle', 'interrupt'], ['idle', 'finish'], ['running', 'start'], ['aborted', 'resume']])
    assert.deepEqual(stepRunStatus(status, event), {status, effects: [], illegal: true}, `${status} + ${event} is illegal`);
});
