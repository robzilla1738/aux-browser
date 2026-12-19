// ⌃R's history (prompt-history.ts): sent prompts kept on this device, latest first and once each, never an incognito
// chat's, and searched with this chat's messages, saved prompts and every chat's messages.
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {MOST_REMEMBERED_PROMPTS, PROMPT_HISTORY_KEY, rememberPrompt, rememberedPrompts, searchPromptHistory} from './prompt-history.ts';

const memory = () => {
  const kept = new Map<string, string>();
  return {getItem: (key: string) => kept.get(key) ?? null, setItem: (key: string, value: string) => void kept.set(key, value), kept};
};

test('a sent prompt is kept first, the same text moves up rather than twice, an incognito one is not kept, and the oldest go past the limit', () => {
  const store = memory();
  rememberPrompt({text: 'one', at: 1, sessionId: 'a'}, store);
  rememberPrompt({text: 'two ', at: 2, sessionId: 'b', sessionTitle: 'B'}, store);
  rememberPrompt({text: 'one', at: 3, sessionId: 'c'}, store);
  rememberPrompt({text: 'secret', at: 4, isIncognito: true}, store);
  rememberPrompt({text: '   ', at: 5}, store);
  assert.deepEqual(rememberedPrompts(store), [{text: 'one', at: 3, sessionId: 'c'}, {text: 'two', at: 2, sessionId: 'b', sessionTitle: 'B'}]);
  for (let at = 0; at < MOST_REMEMBERED_PROMPTS + 5; at++) rememberPrompt({text: `p${at}`, at}, store);
  assert.equal(rememberedPrompts(store).length, MOST_REMEMBERED_PROMPTS);
  store.kept.set(PROMPT_HISTORY_KEY, 'not json');
  assert.deepEqual(rememberedPrompts(store), []);
  assert.doesNotThrow(() => rememberPrompt({text: 'x', at: 1}, undefined));
});

test('search ranks prompts starting with the query first, then this chat, this device, saved and every chat, each text once', () => {
  const found = searchPromptHistory('fix', {
    sessionId: 'here',
    transcriptMessages: [{text: 'please fix the tests'}, {text: 'deploy it'}, {text: 'now fix lint'}],
    local: [{text: 'fix the build', at: 20, sessionId: 'other', sessionTitle: 'Build'}, {text: 'now fix lint', at: 10, sessionId: 'here'}],
    stashed: [{id: 's1', savedAt: 5, preview: 'a saved fix'}],
    daemonMatches: [{chatId: 'far', title: 'Far', snippet: 'old fix from far', updatedAt: 1}],
  });
  assert.deepEqual(found.map(each => [each.text, each.source]), [
    ['fix the build', 'history'], ['now fix lint', 'chat'], ['please fix the tests', 'chat'], ['a saved fix', 'saved'], ['old fix from far', 'search'],
  ]);
  assert.deepEqual(searchPromptHistory('', {transcriptMessages: [{text: 'a'}, {text: 'b'}], local: [], stashed: [], daemonMatches: [{chatId: 'x', title: '', snippet: 'c', updatedAt: 1}]}).map(each => each.text), ['b', 'a']);
});
