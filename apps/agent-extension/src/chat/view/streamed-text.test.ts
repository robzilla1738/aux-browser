import assert from 'node:assert/strict';
import {test} from 'node:test';
import {withoutPendingBlock} from './streamed-text.ts';
import {withoutMarkers} from './without-markers.ts';

test('a last line that would draw as the wrong block for a moment waits for its next words', () => {
  const held = (text: string) => withoutPendingBlock(text);
  assert.equal(held('Steps:\n-'), 'Steps:\n');
  assert.equal(held('Steps:\n1.'), 'Steps:\n');
  assert.equal(held('Intro\n##'), 'Intro\n');
  assert.equal(held('Intro\n```'), 'Intro\n');
  assert.equal(held('A paragraph\n='), 'A paragraph\n', 'a lone = would make the paragraph a heading');
  assert.equal(held('Steps:\n- one'), 'Steps:\n- one', 'a marker with words is drawn');
  assert.equal(held('Costs:\n\n| Day | Cost |'), 'Costs:\n\n', 'a table row still being written');
  assert.equal(held('Costs:\n\n| Day | Cost |\n'), 'Costs:\n\n', 'a header alone is not yet a table');
  assert.equal(held('Costs:\n\n| Day | Cost |\n|---|---|\n| 1 | 4'), 'Costs:\n\n| Day | Cost |\n|---|---|\n', 'a row waits for its end');
  assert.equal(held('| a |\n|---|\n| 1 |\n'), '| a |\n|---|\n| 1 |\n');
  assert.equal(held('Done.'), 'Done.');
});

test('a fence waits until its language is written, so a card never flashes as an empty code block', () => {
  const held = (text: string) => withoutPendingBlock(text);
  assert.equal(held('My pick:\n\n```x-tw'), 'My pick:\n\n');
  assert.equal(held('My pick:\n\n```x-tweet-draft'), 'My pick:\n\n');
  assert.equal(held('My pick:\n\n```x-tweet-draft\n{"bo'), 'My pick:\n\n```x-tweet-draft\n{"bo', 'once the line ends it is drawn');
  assert.equal(held('```md\n```js'), '```md\n```js', 'inside a fence it is the code\'s own line');
  assert.equal(held('Run:\n\n~~~bash'), 'Run:\n\n');
});

test('literal code arrives line by line even when a line looks like Markdown', () => {
  for (const text of [
    '```sh\n| grep src', '~~~text\n123', '    1.', '```sh\n| grep src\n', '```sh\r\n| grep src',
    '- Example:\n  ~~~~txt\n  ```\n  | literal', 'Intro\n\n- ```js\n  ###', '```sh\nx\n```',
    '- Example:\n\n      1.',
  ]) assert.equal(withoutPendingBlock(text), text);
  assert.equal(withoutPendingBlock('~~~sh\nx\n~~~\n\n##'), '~~~sh\nx\n~~~\n\n');
});

test('the zero-dependency fallback strips trailing bare markers and incomplete tables', () => {
  assert.equal(withoutMarkers('Steps:\n-'), 'Steps:\n');
  assert.equal(withoutMarkers('Intro\n##'), 'Intro\n');
  assert.equal(withoutMarkers('Costs:\n\n| Day | Cost |'), 'Costs:\n\n');
  assert.equal(withoutMarkers('Steps:\n- one'), 'Steps:\n- one');
});
