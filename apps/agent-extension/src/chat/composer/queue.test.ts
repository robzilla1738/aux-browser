import assert from 'node:assert/strict';
import {test} from 'node:test';
import {afterQueueChanged, canActOnQueue, doneEditing, editingQueued, moved, queuedEdit, type Input} from './queue.ts';

const queue = [10, 20, 30, 40].map(timestamp => ({timestamp, text: `message ${timestamp}`}));
const order = (list: {timestamp: number}[]) => list.map(message => message.timestamp);

test('a move reports the message and the one it now sits before, or null at the end', () => {
  const up = moved(queue, 2, 0);
  assert.deepEqual([order(up.queue), up.timestamp, up.beforeTimestamp], [[30, 10, 20, 40], 30, 10]);
  const down = moved(queue, 0, 2);
  assert.deepEqual([order(down.queue), down.timestamp, down.beforeTimestamp], [[20, 30, 10, 40], 10, 40]);
  const last = moved(queue, 1, 3);
  assert.deepEqual([order(last.queue), last.timestamp, last.beforeTimestamp], [[10, 30, 40, 20], 20, null]);
  assert.deepEqual(order(queue), [10, 20, 30, 40]);
  assert.throws(() => moved(queue, 9, 0), RangeError);
});

test('the list acts only when nothing is in flight, nothing is being edited and no prompt is up', () => {
  const free = {isActionInFlight: false, isEditing: false, isSuspended: false};
  assert.deepEqual([canActOnQueue(free), canActOnQueue({...free, isActionInFlight: true}), canActOnQueue({...free, isEditing: true}), canActOnQueue({...free, isSuspended: true})], [true, false, false, false]);
});

test("editing a queued message sets the user's draft aside and brings it back on save or cancel", () => {
  const draft: Input = {text: 'my half-typed thought', editing: undefined};
  const editing = editingQueued(draft, queue[1]!);
  assert.deepEqual(editing, {text: 'message 20', editing: {timestamp: 20, draftSetAside: 'my half-typed thought'}});
  assert.deepEqual(queuedEdit({...editing, text: '  message 20, reworded  '}), {timestamp: 20, text: 'message 20, reworded'});
  assert.deepEqual([queuedEdit({...editing, text: '   '}), queuedEdit(draft)], [undefined, undefined]);
  assert.deepEqual(doneEditing({...editing, text: 'changed'}), draft);
  assert.equal(doneEditing(draft), draft);
});

test('switching to edit another queued message keeps the first draft set aside', () => {
  const second = editingQueued(editingQueued({text: 'draft', editing: undefined}, queue[0]!), queue[2]!);
  assert.deepEqual(second, {text: 'message 30', editing: {timestamp: 30, draftSetAside: 'draft'}});
});

test('an edit ends when its message is delivered while it is being edited', () => {
  const editing = editingQueued({text: 'draft', editing: undefined}, queue[1]!);
  assert.equal(afterQueueChanged(editing, queue), editing);
  assert.deepEqual(afterQueueChanged(editing, [queue[0]!, queue[2]!]), {text: 'draft', editing: undefined});
});
