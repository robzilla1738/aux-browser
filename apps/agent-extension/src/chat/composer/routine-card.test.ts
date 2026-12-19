import assert from 'node:assert/strict';
import {test} from 'node:test';
import {routineCard} from './routine-card.ts';

const reason = (access?: string) => ['Create this routine', 'Name: r641', 'Schedule: FREQ=DAILY;BYHOUR=9;BYMINUTE=0', ...(access ? [`Access: ${access}`] : []), 'Prompt: say hi\nPrompt: twice'].join('\n');

test('a routine asked more access than its chat has is offered: the daemon names the wider access, and Allow is the person\'s yes', () => {
  assert.deepEqual(routineCard(reason('Full access'), {mode: 'create', permissionMode: 'full-access'}, 'read-only'), {detail: reason('Full access')});
  assert.deepEqual(routineCard(reason('Full access'), {mode: 'update', id: 'r1', permissionMode: 'full-access'}, 'guard'), {detail: reason('Full access')});
  assert.ok(routineCard(reason('Root'), {mode: 'create', permissionMode: 'root'}, 'full-access').refusal, 'a mode nobody has is more than any chat’s');
});

test('within the chat’s own access the card is the daemon’s lines as they are, so the access is named once', () => {
  assert.deepEqual(routineCard(reason('Read only'), {mode: 'create', permissionMode: 'read-only'}, 'guard'), {detail: reason('Read only')});
  assert.deepEqual(routineCard(reason('Full access'), {mode: 'create', permissionMode: 'full-access'}, 'full-access'), {detail: reason('Full access')});
  // With none named the daemon's lines already carry the mode the routine takes (the chat's, or the one it keeps).
  assert.deepEqual(routineCard(reason('Read only'), {mode: 'create'}, 'read-only'), {detail: reason('Read only')});
  assert.deepEqual(routineCard(reason('Auto'), {mode: 'update', id: 'r1'}, 'guard'), {detail: reason('Auto')});
  assert.deepEqual(routineCard('Delete this routine\nName: r641', {mode: 'delete', id: 'r1', permissionMode: 'full-access'}, 'read-only'), {detail: 'Delete this routine\nName: r641'});
});
