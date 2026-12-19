import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {Row} from '../rows.ts';
import type {Session} from '../session/store.ts';
import {activitySince, activitySnapshot, announcementLevel} from './announcements.ts';

const open = (status: Session['status'], rows: Row[] = []) => activitySnapshot({id: 'one', status}, rows, status === 'running');
const run = (items: Extract<Row, {type: 'assistant-activity'}>['items'], isStreaming: boolean): Row => ({type: 'assistant-activity', key: 'run', runId: 'run', items, isStreaming, timestamp: 1, sources: {}});
const message = {kind: 'content', key: 'reply', text: '**The test passes.**'} as const;

test('status is the default, and higher levels read completed messages and only active tool actions', () => {
  assert.equal(announcementLevel('invalid'), 'status');
  const idle = open('idle'), working = open('running', [run([message], true)]);
  assert.equal(activitySince(undefined, idle, 'steps').status, undefined);
  assert.equal(activitySince(idle, working, 'messages').status, 'Agent working.');
  assert.equal(activitySince(idle, working, 'messages').message, undefined);

  const tool = {kind: 'steps' as const, key: 'tools', status: 'streaming' as const, steps: [{kind: 'tool' as const, id: 'tool', name: 'bash', arguments: {command: 'private token'}, state: 'running' as const, result: undefined, interactions: []}]};
  const doing = open('running', [run([message, tool], true)]);
  assert.equal(activitySince(working, doing, 'status').message, undefined);
  assert.equal(activitySince(working, doing, 'messages').message, 'The test passes.');
  assert.equal(activitySince(working, doing, 'messages').step, undefined);
  assert.equal(activitySince(working, doing, 'steps').step, 'Running a tool');
  assert.equal(activitySince(doing, doing, 'steps').step, undefined);
  assert.equal(activitySince(doing, open('idle', [run([message], false)]), 'steps').status, 'Agent finished.');
});

test('the same approval is announced once and a later question takes priority at any level', () => {
  const approval = activitySnapshot({id: 'one', status: 'suspended', suspension: {kind: 'approval', toolCallId: 'a'}}, [], true);
  const question = activitySnapshot({id: 'one', status: 'suspended', suspension: {kind: 'ask-user-question', toolCallId: 'b'}}, [run([message], false)], true);
  assert.equal(activitySince(undefined, approval, 'status').urgent, 'Agent needs approval.');
  assert.equal(activitySince(approval, approval, 'steps').urgent, undefined);
  assert.deepEqual(activitySince(approval, question, 'steps'), {urgent: 'Agent has a question.', status: undefined, message: undefined, step: undefined});
});

test('stopping a streaming answer announces the stop once its interruption row arrives', () => {
  const working = open('running', [run([message], true)]);
  const error = {kind: 'error' as const, key: 'end', stopReason: 'aborted', message: 'Aborted', provider: undefined, failure: undefined, diagnostics: undefined};
  for (const status of ['aborted', 'interrupted', 'idle'] as const) {
    const stopped = open(status, [run([message, error], false)]);
    assert.equal(activitySince(working, stopped, 'status').status, 'Agent run stopped.');
  }
  const failed = open('errored', [run([message, {...error, stopReason: 'error'}], false)]);
  assert.equal(activitySince(working, failed, 'status').status, 'Agent run failed.');
});
