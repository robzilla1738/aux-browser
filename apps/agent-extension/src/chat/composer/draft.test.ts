import assert from 'node:assert/strict';
import {test} from 'node:test';
import {canSendEdit, editDrafts, historyOf, recalled, restored, savesDraft, turnsAfterEdit, type Draft, type History} from './draft.ts';

const draft: Draft = {text: 'Plan the trip', attachments: [], model: 'provider/model-a', access: 'guard', projectId: 'p1'};

test('nothing is saved for an incognito draft or in an incognito window', () => {
  assert.deepEqual([savesDraft(draft, false), savesDraft({...draft, isIncognito: true}, false), savesDraft(draft, true)], [true, false, false]);
});

test('a restored draft drops its model, and its access choice unless Settings is not remembering access', () => {
  assert.deepEqual(restored(draft, true), {text: 'Plan the trip', attachments: [], projectId: 'p1'});
  assert.deepEqual(restored(draft, false), {text: 'Plan the trip', attachments: [], projectId: 'p1', access: 'guard'});
});

const up = (history: History, text: string, isCaretOnFirstLine = true) => recalled(history, 'older', {text, isCaretOnFirstLine});
const down = (history: History, text: string) => recalled(history, 'newer', {text, isCaretOnFirstLine: true});

test('Up from an empty input on the first line recalls the previous prompt, then older ones; Down walks back to the draft', () => {
  const history = historyOf(['first', 'second', 'second', 'third']);
  assert.deepEqual(history.prompts, ['first', 'second', 'third']);
  const one = up(history, '')!;
  const two = up(one.history, one.text)!;
  const three = up(two.history, two.text)!;
  assert.deepEqual([one.text, two.text, three.text, up(three.history, three.text)], ['third', 'second', 'first', undefined]);
  const back = down(three.history, three.text)!;
  const newest = down(back.history, back.text)!;
  const home = down(newest.history, newest.text)!;
  assert.deepEqual([back.text, newest.text, home.text, home.history.at], ['second', 'third', '', undefined]);
});

test('history is not entered with text in the input, off the first line, or by Down; editing recalled text leaves it', () => {
  const history = historyOf(['first', 'second']);
  assert.deepEqual([up(history, 'typing'), up(history, '', false), down(history, '')], [undefined, undefined, undefined]);
  const one = up(history, '')!;
  assert.deepEqual([up(one.history, 'second, edited'), down(one.history, 'second, edited')], [undefined, undefined]);
  assert.equal(up(historyOf([]), ''), undefined);
});

test("an edit's draft is kept by chat and message until it is discarded", () => {
  const drafts = editDrafts();
  drafts.set('chat1', 'user/10', 'reworded');
  drafts.set('chat2', 'user/10', 'other chat');
  assert.deepEqual([drafts.get('chat1', 'user/10'), drafts.get('chat2', 'user/10'), drafts.get('chat1', 'user/11')], ['reworded', 'other chat', undefined]);
  drafts.discard('chat1', 'user/10');
  assert.deepEqual([drafts.get('chat1', 'user/10'), drafts.get('chat2', 'user/10')], [undefined, 'other chat']);
});

test('an edit can be sent with text, or with none if the message had files or folders', () => {
  assert.deepEqual([
    canSendEdit('x', []),
    canSendEdit('  ', []),
    canSendEdit('', [{id: 't', type: 'tab'}]),
    canSendEdit('', [{id: 'f', type: 'file'}]),
    canSendEdit('', [{id: 'd', type: 'folder'}]),
    canSendEdit('', [{id: 'dir', type: 'directory'}]),
  ], [true, false, false, true, true, true]);
});

test('after an edit the turn pages are the reply, then only the turns before the edited one', () => {
  const turns = ['t5', 't4', 't3', 't2', 't1'].map(id => ({id}));
  assert.deepEqual(turnsAfterEdit(turns, [{id: 't3b'}, {id: 't2'}], 't3').map(turn => turn.id), ['t3b', 't2', 't1']);
  assert.deepEqual(turnsAfterEdit(turns, [{id: 'new'}], 'unknown').map(turn => turn.id), ['new']);
});
