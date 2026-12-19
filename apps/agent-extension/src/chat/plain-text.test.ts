import assert from 'node:assert/strict';
import {test} from 'node:test';
import {plainText} from './plain-text.ts';

test('a sub-agent\'s Markdown reads as the words alone, on one line', () => {
  assert.equal(plainText('**Result: no memory found.**\n1. The `USER.md` and `MEMORY.md` briefings contain no preferences.'), 'Result: no memory found. The USER.md and MEMORY.md briefings contain no preferences.');
  assert.equal(plainText('**3-Agent Parallel Workflow**\n**1. Scout —** Gather facts. *Returns:* bullet list'), '3-Agent Parallel Workflow 1. Scout — Gather facts. Returns: bullet list');
  assert.equal(plainText('# Heading\n\n- [the docs](https://example.com) and <https://aux.example>\n* ~~old~~ _new_ __bold__'), 'Heading the docs and https://aux.example old new bold');
  assert.equal(plainText('Call `subagent_wait` with task_ids, not snake__case_.'), 'Call subagent_wait with task_ids, not snake__case.');
});

test('blocks keep their words: code inside fences, table cells; rules and delimiter rows go', () => {
  assert.equal(plainText('Before\n\n```ts\nconst a = 1;\n```\n\n---\n| Name | Port |\n| --- | :-: |\n| web | 3000 |'), 'Before const a = 1; Name Port web 3000');
  assert.equal(plainText('> 1. episodic\n>> - nested'), 'episodic nested');
});

test('a reply\'s inline tags go and their words stay: a citation reads as its sentence', () => {
  assert.equal(plainText('<citation refs="roCBp7rIdwhXgN5P">Use parallel sub-agents only when tasks are independent.</citation> Then merge.'), 'Use parallel sub-agents only when tasks are independent. Then merge.');
  assert.equal(plainText('keep a < b and c > d'), 'keep a < b and c > d');
});

test('a preview cut inside a tag keeps its words and drops the cut tag', () => {
  assert.equal(plainText('- **Kevin Jonas** — November 5, 1987 <citation refs="1AgfhugLZv'), 'Kevin Jonas — November 5, 1987');
});
