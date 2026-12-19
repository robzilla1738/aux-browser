import assert from 'node:assert/strict';
import {test} from 'node:test';
import {asksAboutQueue, canSend, delivery, entriesToSend, leftAfterSend, returnIntent, runningSendWords, shellCommand, type SendInputs} from './send.ts';

const ready: SendInputs = {isDisabled: false, isUploading: false, isSending: false, text: 'Hello', attachments: [], chat: {kind: 'open', haveModelsLoaded: true, hasChatModel: true}};

test('Send is enabled only when every condition holds, each alone', () => {
  assert.equal(canSend(ready), true);
  const blocked: Partial<SendInputs>[] = [
    {isDisabled: true},
    {isUploading: true},
    {text: '   '},
    {text: '', attachments: [{id: 't', type: 'tab'}]},
    {chat: {kind: 'open', haveModelsLoaded: false, hasChatModel: true}},
    {chat: {kind: 'open', haveModelsLoaded: true, hasChatModel: false}},
    {isSending: true},
    {chat: {kind: 'new'}, isSending: true},
    // No provider or agent CLI is connected: a new chat has nothing to answer it, nor has an open one.
    {chat: {kind: 'new'}, hasNoModel: true},
    {hasNoModel: true},
  ];
  assert.deepEqual(blocked.map(change => canSend({...ready, ...change})), blocked.map(() => false));
  assert.equal(canSend({...ready, text: '', attachments: [{id: 't', type: 'tab'}, {id: 'f', type: 'file'}]}), true);
  assert.equal(canSend({...ready, chat: {kind: 'new'}}), true);
});

test('Return submits when Send is enabled, Shift+Return is a new line, the open list takes Return, and composition takes everything', () => {
  const press = {shiftKey: false, isComposing: false, isMenuOpen: false, canSend: true};
  assert.deepEqual(
    [returnIntent(press), returnIntent({...press, canSend: false}), returnIntent({...press, shiftKey: true}), returnIntent({...press, isMenuOpen: true}), returnIntent({...press, isMenuOpen: true, shiftKey: true}), returnIntent({...press, isComposing: true}), returnIntent({...press, isComposing: true, isMenuOpen: true})],
    ['submit', 'nothing', 'new-line', 'choose-from-menu', 'choose-from-menu', 'nothing', 'nothing'],
  );
});

test('a message is delivered by the chat state; while a run is going Return follows the preference and Command-Return is the other', () => {
  assert.deepEqual([delivery('new', 'steer', false), delivery('idle', 'queue', true), delivery('interrupted', 'queue', false)], ['create', 'prompt', 'steer-interrupting']);
  assert.deepEqual([delivery('running', 'steer', false), delivery('running', 'steer', true), delivery('running', 'queue', false), delivery('running', 'queue', true)], ['steer', 'queue', 'queue', 'steer']);
});

test("the send tooltip names both ways, in a local CLI's own word, and one alone when they read the same", () => {
  assert.deepEqual(runningSendWords('steer'), {return: 'Steer', commandReturn: 'Queue'});
  assert.deepEqual(runningSendWords('queue'), {return: 'Queue', commandReturn: 'Steer'});
  assert.deepEqual(runningSendWords('steer', 'native'), {return: 'Steer', commandReturn: 'Queue'});
  assert.deepEqual(runningSendWords('steer', 'restart'), {return: 'Restart with this', commandReturn: 'Queue'});
  assert.deepEqual(runningSendWords('queue', 'restart'), {return: 'Queue', commandReturn: 'Restart with this'});
  assert.deepEqual([runningSendWords('steer', 'queue'), runningSendWords('queue', 'queue')], [{return: 'Queue', commandReturn: undefined}, {return: 'Queue', commandReturn: undefined}]);
});

test('only an interrupted chat with messages queued asks before sending', () => {
  assert.deepEqual([asksAboutQueue('interrupted', 2), asksAboutQueue('interrupted', 0), asksAboutQueue('running', 2), asksAboutQueue('idle', 2)], [true, false, false, false]);
});

test('a line starting with ! is a shell command only where the chat offers it and only with something after it', () => {
  assert.deepEqual([shellCommand('! ls -la ', true), shellCommand('!ls', true), shellCommand('!', true), shellCommand('!   ', true), shellCommand('!ls', false), shellCommand('say !ls', true)], ['ls -la', 'ls', undefined, undefined, undefined, undefined]);
});

test('a message with attachments goes out as an attachments entry one millisecond earlier, then the message', () => {
  assert.deepEqual(entriesToSend(' Hello ', [], 1000), [{role: 'user', content: 'Hello', timestamp: 1000}]);
  const attachments = [{id: 'f1', type: 'file', name: 'plan.pdf'}, {id: 'd1', type: 'folder', name: 'src'}];
  assert.deepEqual(entriesToSend('Look', attachments, 1000), [{role: 'user-message-metadata', attachments, timestamp: 999}, {role: 'user', content: 'Look', timestamp: 1000}]);
  assert.deepEqual(entriesToSend('', attachments, 1000)[1], {role: 'user', content: '', timestamp: 1000});
  const workspace = {id: 'workspace-path:test', type: 'file', name: 'src/guide.md', path: '/project/src/guide.md'};
  assert.deepEqual(entriesToSend('Read @src/guide.md', [workspace], 1000)[0], {role: 'user-message-metadata', attachments: [workspace], timestamp: 999});
  assert.deepEqual(entriesToSend('Read this instead', [workspace], 1000), [{role: 'user', content: 'Read this instead', timestamp: 1000}]);
});

test('after a send, what was sent leaves the field and what was typed meanwhile stays', () => {
  assert.deepEqual([leftAfterSend('Hello', 'Hello'), leftAfterSend('Hello', 'Hello and more'), leftAfterSend('Hello', 'Something else'), leftAfterSend('Hello', '')], ['', 'and more', 'Something else', '']);
});
