import assert from 'node:assert/strict';
import {test} from 'node:test';
import {Window} from 'happy-dom';
import {spaceLifetime} from '../platform/document-space.ts';
import {deskBinding} from './chat.ts';

test('an open note ignores obsolete Space replies, stays hidden during a move and reopens in the destination', async t => {
  const page = new Window({url: 'https://aux.test/aux-desk.html#note:' + crypto.randomUUID()});
  t.after(() => page.close());
  const replies: ((id: string) => void)[] = [];
  const settle = () => new Promise(resolve => setImmediate(resolve));
  let changed!: (event: object) => void;
  let reloads = 0;
  const chrome = {
    auxAccount: {getProfileContext: async () => ({boundAccountId: 42})},
    auxBrowserPreferences: {
      onOrganizationSyncChanged: {addListener(fn: typeof changed) { changed = fn; }},
      commitCommand(request: object) {
        // No active window override. The note tab can be in the background.
        assert.deepEqual(request, {kind: 'chatSpace'});
        return new Promise(resolve => replies.push(spaceId => resolve({
          spaceId, profileId: 'shared', firstSpaceId: 'work', homeSpaceId: 'personal',
        })));
      },
    },
  };
  Object.assign(globalThis, {
    chrome, window: page, document: page.document, addEventListener: page.addEventListener.bind(page),
    location: {pathname: '/aux-desk.html', search: '', reload() { reloads++; }},
  });
  const change = () => changed({kind: 'chatSpace', windowId: 7, spaceId: 'work'});
  const opening = deskBinding();
  await settle();
  change();
  replies.shift()!('work');
  await settle();
  replies.shift()!('personal');
  assert.equal((await opening).scope, '42');

  page.document.title = 'Personal note';
  change();
  change();
  await settle();
  assert.equal(page.document.documentElement.hidden, true);
  assert.equal(page.document.title, 'Aux');
  replies.shift()!('personal');
  await settle();
  assert.equal(page.document.documentElement.hidden, true);
  replies.shift()!('personal');
  await settle();
  assert.equal(page.document.documentElement.hidden, false);
  assert.equal(page.document.title, 'Personal note');
  assert.equal(reloads, 0);

  page.document.dispatchEvent(new page.Event('visibilitychange'));
  await settle();
  replies.shift()!('work');
  await settle();
  assert.equal(page.document.documentElement.hidden, true);
  assert.equal(page.document.title, 'Aux');
  assert.equal(spaceLifetime.aborted, true);
  assert.equal(reloads, 1);
});
