import assert from 'node:assert/strict';
import {test} from 'node:test';
import {Window} from 'happy-dom';
import {documentChatSpace} from './document-space.ts';

test('a document shown again gives the focus back to what had it once its Space is confirmed', async t => {
  const page = new Window({url: 'https://aux.test/aux-tab-search.html'});
  t.after(() => page.close());
  const settle = () => new Promise(resolve => setImmediate(resolve));
  const replies: ((spaceId: string) => void)[] = [];
  const chrome = {
    auxBrowserPreferences: {
      onOrganizationSyncChanged: {addListener() {}},
      commitCommand: () =>
        new Promise(resolve => replies.push(spaceId => resolve({spaceId, profileId: 'shared', firstSpaceId: 'work', homeSpaceId: 'work'}))),
    },
  };
  Object.assign(globalThis, {
    window: page, document: page.document, addEventListener: page.addEventListener.bind(page),
    location: {pathname: '/aux-tab-search.html', search: '', reload() { throw new Error('the Space did not change'); }},
  });
  const field = page.document.createElement('input');
  const footer = page.document.createElement('button');
  page.document.body.append(field, footer);

  const opening = documentChatSpace(chrome, 7);
  replies.shift()!('work');
  await opening;

  const showAgain = async (blurred: () => void) => {
    field.focus();
    page.document.dispatchEvent(new page.Event('visibilitychange'));
    assert.equal(page.document.documentElement.hidden, true);
    // A hidden document has nothing focused, as Blink leaves it.
    field.blur();
    blurred();
    replies.shift()!('work');
    await settle();
    assert.equal(page.document.documentElement.hidden, false);
  };

  await showAgain(() => {});
  assert.ok(page.document.activeElement === field, 'the field has the focus again');

  // Focus held by something else when the document is revealed stays there.
  field.focus();
  page.document.dispatchEvent(new page.Event('visibilitychange'));
  footer.focus();
  replies.shift()!('work');
  await settle();
  assert.ok(page.document.activeElement === footer, 'the footer keeps the focus');

  // A field that left the document while hidden is not brought back.
  await showAgain(() => field.remove());
  assert.ok(page.document.activeElement === page.document.body, 'nothing is focused');
});
