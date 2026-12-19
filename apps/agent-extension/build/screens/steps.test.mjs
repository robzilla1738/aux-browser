// Which screens-run step a preview link stands for, and the names captures and references share.
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {captureName, LOOKS, lookAttributes, stepOf} from './steps.mjs';

test('each preview link is the step screens-run.md checks it in', () => {
  const step = (href, label = 'as usual') => stepOf(href, label)?.step;
  assert.equal(step('aux-settings-preview.html?page=appearance&state=as+usual'), 'G3');
  assert.equal(step('aux-settings-preview.html?page=memories%2Ffiles&state=x'), 'G10');
  assert.equal(step('aux-settings-preview.html?page=routines'), 'C11');
  assert.equal(step('aux-setup-preview.html?path=%2Fauth%2Fsign-in%2Fverify'), 'U2');
  assert.equal(step('aux-setup-preview.html?path=%2Fonboarding%2Frestore'), 'U1');
  assert.equal(step('aux-newtab-preview.html?mode=search&banner='), 'T4');
  assert.equal(step('aux-newtab-preview.html?mode=ask'), 'T3');
  assert.equal(step('aux-chat-preview.html?composer=11&frame=panel', 'an approval waiting'), 'C3');
  assert.equal(step('aux-chat-preview.html?composer=3&frame=page', 'stopping'), 'C5');
  assert.equal(step('aux-chat-preview.html?composer=0&frame=popup', 'idle, empty'), 'S3');
  assert.equal(step('aux-app-preview.html?hash=%23%2Fu%2F4%2Ftasks%2F'), 'C9');
  assert.equal(stepOf('aux-preview.html', 'index'), null);
});

test('sizes, looks and the subject follow the step', () => {
  const panel = stepOf('aux-chat-preview.html?composer=0&frame=panel', 'idle, empty');
  assert.deepEqual([panel.sizes, panel.looks, panel.subject], [['P', 'P-narrow'], LOOKS.A, '.preview__stage']);
  assert.deepEqual(stepOf('aux-settings-preview.html?page=general', 'as usual').looks, LOOKS.B);
  assert.deepEqual(lookAttributes('capsule-dark'), {auxScheme: 'dark', auxStyle: 'capsule'});
  assert.deepEqual(lookAttributes('std-light'), {auxScheme: 'light'});
});

test("a capture's name carries the step, look, size and where, so two pages' states never share one", () => {
  const name = state => captureName({step: 'G10', look: 'std-dark', size: 'W', state});
  assert.equal(name('memories/files as usual'), 'G10-std-dark-W-memories-files-as-usual.png');
  assert.notEqual(name('memories/files as usual'), name('memories/histories as usual'));
});
