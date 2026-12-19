import assert from 'node:assert/strict';
import {test} from 'node:test';
import {Window} from 'happy-dom';
import {noteBlocks} from './document.ts';
import {noteHTML} from './export.ts';

test('portable notes retain local images, formatting and task state without loading external content', async () => {
  const browser = new Window();
  const original = globalThis.document;
  Object.defineProperty(globalThis, 'document', {value: browser.document, configurable: true});
  try {
    const pixel = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==';
    const body = noteBlocks(`## Heading\n- [x] **Done**\n![Map](${pixel})\n<script>nothing</script>`);
    body.push({type: 'image', attrs: {src: 'https://example.org/remote.jpg', alt: '" onerror="code'}});
    const html = noteHTML({title: 'Title </title><script>text</script>', body, revision: 1});
    assert.ok(!html.includes('example.org'));
    const page = new browser.DOMParser().parseFromString(html, 'text/html');
    assert.equal(page.querySelector('h1')?.textContent, 'Title </title><script>text</script>');
    assert.equal(page.querySelector('h2')?.textContent, 'Heading');
    assert.equal(page.querySelector('strong')?.textContent, 'Done');
    assert.ok(page.querySelector('input[checked][disabled]'));
    assert.equal(page.querySelector('img')?.getAttribute('src'), pixel);
    assert.equal(page.querySelector('script, [onerror]'), null);
  } finally {
    Object.defineProperty(globalThis, 'document', {value: original, configurable: true});
    await browser.happyDOM.close();
  }
});
