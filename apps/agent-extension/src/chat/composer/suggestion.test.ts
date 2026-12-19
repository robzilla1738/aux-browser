import assert from 'node:assert/strict';
import test from 'node:test';
import type {Message} from '../messages.ts';
import {dismissSuggestion, suggestionOf} from './suggestion.ts';

test('the suggested next prompt is the latest reply\'s, until something follows it or it is dismissed in its chat', () => {
  const reply = {role: 'assistant', content: [{type: 'text', text: 'Done.'}], timestamp: 2, stopReason: 'stop', auxSuggestion: ' Now run the tests '} as Message;
  const asked = {role: 'user', content: 'Fix it', timestamp: 1} as Message;
  const offered = suggestionOf('a', [asked, reply]);
  assert.equal(offered?.text, 'Now run the tests');
  assert.equal(suggestionOf('a', [asked, reply, {role: 'toolResult', toolCallId: 'x', toolName: 'bash', content: [], isError: false, timestamp: 3} as Message])?.text, 'Now run the tests', 'only a message of the conversation follows a reply');
  assert.equal(suggestionOf('a', [asked, reply, {...asked, timestamp: 4}]), undefined);
  assert.equal(suggestionOf('a', [asked, {...reply, stopReason: 'error'} as Message]), undefined);
  dismissSuggestion(offered!.key);
  assert.equal(suggestionOf('a', [asked, reply]), undefined);
  assert.equal(suggestionOf('b', [asked, reply])?.text, 'Now run the tests', 'another chat\'s reply at the same moment keeps its own');
});
