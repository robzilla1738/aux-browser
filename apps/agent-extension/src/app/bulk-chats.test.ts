import assert from 'node:assert/strict';
import {test} from 'node:test';
import {archiveQuestion, deleteQuestion, heldBack, outcomeWords} from './bulk-chats.ts';
import type {ChatItem} from './chat-row.ts';

const chat = (id: string, more: Partial<ChatItem> = {}): ChatItem => ({id, title: `Chat ${id}`, updatedAt: '2026-11-12T10:00:00', status: 'idle', ...more});
const RUNNING = chat('r', {status: 'running'});
const REMOTE = chat('m', {trigger: {type: 'user', source: 'remote'}});
const BOTH = chat('b', {status: 'running', trigger: {type: 'user', source: 'remote'}});

test('a running chat and one from Remote Control are held back; a waiting or failed one is not', () => {
  const held = heldBack([chat('1'), RUNNING, REMOTE, BOTH, chat('w', {status: 'suspended'}), chat('e', {status: 'errored'})]);
  assert.deepEqual([[...held.ids], held.running, held.remote], [['r', 'b', 'm'], 2, 2]);
});

test('archiving asks only when a chosen chat is held back, naming how many, and offers the others', () => {
  assert.equal(archiveQuestion([chat('1'), chat('2')]), undefined);
  const mixed = archiveQuestion([chat('1'), RUNNING, chat('2'), REMOTE, BOTH])!;
  assert.deepEqual([mixed.title, mixed.description, mixed.others.map(each => each.id)], ['Archive 5 chats?', '2 selected chats are still running. 2 selected chats were started from Remote Control.', ['1', '2']]);
  const alone = archiveQuestion([RUNNING])!;
  assert.deepEqual([alone.title, alone.description, alone.others], ['Archive chat?', '1 selected chat is still running.', []]);
  assert.equal(archiveQuestion([REMOTE, chat('1')])!.description, '1 selected chat was started from Remote Control.');
});

test('deleting always asks: one chat as its row does, several by their number, with the held ones said', () => {
  assert.deepEqual(deleteQuestion(1), {title: 'Delete chat?', description: 'This will permanently delete this chat and its messages.', action: 'Delete'});
  assert.deepEqual(deleteQuestion(3, {running: 1, remote: 0}), {title: 'Delete 3 chats?', description: 'This will permanently delete these chats and their messages. 1 selected chat is still running.', action: 'Delete'});
  // With Chats sync off or paused the deletion reaches the other Macs once it is on again: the question says so.
  assert.equal(deleteQuestion(2, undefined, true).description, 'This will permanently delete these chats and their messages. They’re also deleted from your other Macs when Chats sync is back on.');
});

test('after: how many were done, one or two skipped chats by name and more by number, and how many could not be', () => {
  assert.deepEqual(outcomeWords('archive', {done: 3, failed: 0}), {success: {title: 'Archived 3 chats'}});
  assert.deepEqual(outcomeWords('archive', {done: 1, failed: 2, skipped: ['Plan the trip', 'Fix the build']}), {success: {title: 'Archived 1 chat', description: 'Skipped “Plan the trip” and “Fix the build”.'}, failure: 'Could not archive 2 chats.'});
  assert.equal(outcomeWords('archive', {done: 2, failed: 0, skipped: ['a', 'b', 'c']}).success?.description, 'Skipped 3 chats that are running or from Remote Control.');
  assert.deepEqual(outcomeWords('delete', {done: 0, failed: 1}), {failure: 'Could not delete chat.'});
  assert.deepEqual(outcomeWords('restore', {done: 2, failed: 3}), {success: {title: 'Restored 2 chats'}, failure: 'Could not unarchive 3 chats.'});
  assert.deepEqual([outcomeWords('delete', {done: 1, failed: 0}).success?.title, outcomeWords('restore', {done: 1, failed: 0}).success?.title], ['Deleted 1 chat', 'Restored 1 chat']);
});
