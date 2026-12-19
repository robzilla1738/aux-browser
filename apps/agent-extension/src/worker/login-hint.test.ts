import assert from 'node:assert/strict';
import {test} from 'node:test';
import {LOGIN_HINT, LOGIN_HINT_KEY} from './login-hint.ts';
import {settle} from './testing/fakes.ts';
import {PAGE, world} from './testing/world.ts';

async function booted() {
  const all = world();
  const life = all.boot();
  await life.worker.started;
  const shown: unknown[] = [];
  // The offscreen page shows it; what it is asked is the hint.
  all.browser.offscreen.push('notification.html');
  all.browser.answerPage = message => (message.type === 'extension-notification:show' ? (shown.push(message), {notificationId: String(message.notificationId)}) : {ok: true});
  return {...all, life, shown};
}

test('the first login form shows the hint once, and the profile never shows it again', async () => {
  const {browser, life, shown} = await booted();
  assert.deepEqual(await life.send({type: 'aux-login-form-seen'}, PAGE(2)), {ok: true});
  await settle();
  assert.deepEqual(shown.map(message => [(message as {title: string}).title, (message as {body: string}).body]), [[LOGIN_HINT.title, LOGIN_HINT.message]]);
  assert.equal(browser.local[LOGIN_HINT_KEY], true);
  await life.send({type: 'aux-login-form-seen'}, PAGE(3));
  await settle();
  assert.equal(shown.length, 1);
});

test('two pages at once: still one hint', async () => {
  const {life, shown} = await booted();
  await Promise.all([life.send({type: 'aux-login-form-seen'}, PAGE(2)), life.send({type: 'aux-login-form-seen'}, PAGE(3))]);
  await settle();
  assert.equal(shown.length, 1);
});

test('an enabled password manager extension means no hint; a disabled one does not count', async () => {
  const quiet = await booted();
  quiet.browser.extensions.push({name: '1Password – Password Manager', enabled: true});
  await quiet.life.send({type: 'aux-login-form-seen'}, PAGE(2));
  await settle();
  assert.deepEqual([quiet.shown.length, quiet.browser.local[LOGIN_HINT_KEY]], [0, true], 'the key is set first, so it never asks again');

  const shown = await booted();
  shown.browser.extensions.push({name: 'Bitwarden Password Manager', enabled: false});
  await shown.life.send({type: 'aux-login-form-seen'}, PAGE(2));
  await settle();
  assert.equal(shown.shown.length, 1);
});
