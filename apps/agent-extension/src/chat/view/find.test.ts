import assert from 'node:assert/strict';
import {test} from 'node:test';
import {Window} from 'happy-dom';
import {renderedMatch, watchRenderedMatch} from './find.ts';

test('find keeps exact DOM offsets across syntax token spans, indentation and line breaks', () => {
  const browser = new Window();
  const turn = browser.document.createElement('div');
  turn.innerHTML = '<div class="chat-day">const named</div><pre><code><span class="line">    <span>const</span><span>    named</span></span><span class="line"><span>=</span> <span>1</span></span></code></pre>';
  const range = renderedMatch(turn as unknown as HTMLElement, 'const named = 1', 0);
  assert.ok(range);
  assert.equal(range.startContainer.textContent, 'const');
  assert.equal(range.startOffset, 0);
  assert.equal(range.endContainer.textContent, '1');
  assert.equal(range.endOffset, 1);
});

test('find skips hidden and decorative text and selects the requested occurrence', () => {
  const browser = new Window();
  const turn = browser.document.createElement('div');
  turn.innerHTML = '<span hidden>train</span><p>first train</p><p><span aria-hidden="true">train</span> second <span>train</span></p>';
  const range = renderedMatch(turn as unknown as HTMLElement, 'train', 1);
  assert.ok(range);
  assert.equal(range.startContainer.textContent, 'train');
  assert.equal(range.startOffset, 0);
  assert.equal(range.endOffset, 5);
  assert.equal(renderedMatch(turn as unknown as HTMLElement, 'train', 2), undefined);
});

test('the selected range is reacquired when syntax tokens replace the plain code', async () => {
  const browser = new Window();
  const list = browser.document.createElement('div');
  browser.document.body.append(list);
  list.innerHTML = '<div data-turn="turn/1"><pre>    if not values:</pre></div>';
  const matches: (Range | undefined)[] = [];
  const updated = Promise.withResolvers<void>();
  const stop = watchRenderedMatch(list as unknown as HTMLElement, 'turn/1', 'if not values:', 0, range => {
    matches.push(range);
    if (matches.length > 1) updated.resolve();
  });
  try {
    assert.equal(matches[0]?.startOffset, 4);
    list.querySelector('pre')!.innerHTML = '<code><span>    <span>if</span> <span>not</span><span> values:</span></span></code>';
    await updated.promise;
    assert.equal(matches[1]?.startContainer.textContent, 'if');
    assert.equal(matches[1]?.endContainer.textContent, ' values:');
  } finally {
    stop();
    await browser.happyDOM.close();
  }
});

test('Library opens the final answer when the prompt and an earlier answer also contain the search phrase', async () => {
  const browser = new Window();
  const list = browser.document.createElement('div');
  list.innerHTML = '<div data-turn="t"><p data-role="user">search here</p><div data-role="assistant">search here too</div><article data-role="assistant">final search here</article></div>';
  const stop = watchRenderedMatch(list as unknown as HTMLElement, 't', 'search here', 0, range => {
    assert.equal(range?.startContainer.textContent, 'final search here');
  }, 'assistant');
  stop();
  await browser.happyDOM.close();
});
