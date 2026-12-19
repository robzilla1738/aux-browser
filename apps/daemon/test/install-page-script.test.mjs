import assert from 'node:assert/strict';
import {test} from 'node:test';

const {Page, installPageScript, INSTALL_TRIES} = await import('../src/browser/world.ts');
function page(failures, message = 'Cannot find context with specified id') {
  let calls = 0;
  const made = Object.create(Page.prototype);
  made.evaluateSource = async () => {
    calls++;
    if (calls <= failures) throw new Error(message);
    return 'ok';
  };
  return {page: made, calls: () => calls};
}

test('a context that is not ready yet is tried again until the script runs', async () => {
  const {page: ready, calls} = page(2);
  assert.equal(await installPageScript(ready, 'adapter', 'globalThis.x = 1'), null);
  assert.equal(calls(), 3);
  await installPageScript(ready, 'adapter', 'globalThis.x = 1');
  assert.equal(calls(), 3, 'a second call with the key ran the script again');
});

test('the tenth failure is the caller\'s and the key is forgotten; another failure is not tried again', async () => {
  const {page: never, calls} = page(Infinity);
  await assert.rejects(installPageScript(never, 'adapter', 's'), /Cannot find context/);
  assert.equal(calls(), INSTALL_TRIES);
  await assert.rejects(installPageScript(never, 'adapter', 's'));
  assert.equal(calls(), INSTALL_TRIES * 2, 'the failed key was kept');
  const {page: broken, calls: brokenCalls} = page(1, 'ReferenceError: missing is not defined');
  await assert.rejects(installPageScript(broken, 'adapter', 's'), /missing is not defined/);
  assert.equal(brokenCalls(), 1);
  assert.throws(() => installPageScript({}, 'adapter', 's'), /installPageScript takes a page/);
});
