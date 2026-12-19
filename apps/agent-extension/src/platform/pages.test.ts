import assert from 'node:assert/strict';
import {test} from 'node:test';
import {auxAddress} from './pages.ts';

test('a route opens the page that serves it, with the address kept; one no page serves opens the home page', () => {
  assert.deepEqual(
    ['/u/4/tasks/c1/', '/u/4/settings/model', '/u/4/settings/routines?mode=edit&id=r1', '/settings/memories/files', '/onboarding/import-browser', '/feedback', '/auth/callback/google/', '/nowhere'].map(auxAddress),
    [
      'aux-app.html#/u/4/tasks/c1/',
      'aux-settings.html#/u/4/settings/model',
      'aux-settings.html#/u/4/settings/routines?mode=edit&id=r1',
      'aux-settings.html#/settings/memories/files',
      'aux-setup.html#/onboarding/import-browser',
      'aux-feedback.html#/feedback',
      'aux-app.html#/auth/callback/google/',
      'aux-app.html#/nowhere',
    ],
  );
});
