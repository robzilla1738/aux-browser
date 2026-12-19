import assert from 'node:assert/strict';
import {test} from 'node:test';
import {isWindowPage} from './window-page.ts';

test('the app and Settings fill the window and sit on the Aura; the side panel and other pages do not', () => {
  assert.deepEqual(['/aux-app.html', '/aux-settings.html'].map(isWindowPage), [true, true]);
  assert.deepEqual(['/sidepanel.html', '/aux-setup.html', '/aux-newtab.html', '/aux-feedback.html'].map(isWindowPage), [false, false, false, false]);
});
