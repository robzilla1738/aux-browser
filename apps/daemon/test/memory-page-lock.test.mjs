// The curation module's page lock as admitted work: a page it removes (memoryCuration.mjs's writePage, `rm` under the
// lock) is removed inside the write boundary, with ownership asserted when the lock is taken.
import assert from 'node:assert/strict';
import {existsSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {admittedPageLock} from '../src/memory/page-lock.ts';
import {lockFor} from '../src/services/memory-files.ts';

/** A boundary recording each awaited operation and whether it is still held; `refuse` makes admission throw. */
function recordingBoundary() {
  const operations = [];
  let refusal;
  return {
    operations,
    refuse(code) { refusal = code; },
    awaited(work) {
      if (refusal) throw new Error(refusal);
      const operation = {held: true};
      operations.push(operation);
      return Promise.resolve().then(work).finally(() => { operation.held = false; });
    },
  };
}

test('a page removed under the lock is removed while the boundary holds the operation; release ends it', async () => {
  const folder = mkdtempSync(path.join(tmpdir(), 'aux-page-lock-')), page = path.join(folder, '2026-01-01.md'), boundary = recordingBoundary();
  try {
    writeFileSync(page, 'old notes');
    const locked = admittedPageLock(boundary, lockFor);
    {
      // As writePage does it: the lock, then the module's own rm.
      using lock = await locked(page).acquire();
      assert.equal(boundary.operations.length, 1, 'taking the lock is admitted work');
      await rm(page, {force: true});
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(boundary.operations[0].held, true, 'the delete ran inside the held operation');
      void lock;
    }
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(boundary.operations[0].held, false, 'releasing the lock ends the operation');
    assert.equal(existsSync(page), false);
  } finally {
    rmSync(folder, {recursive: true, force: true});
  }
});

test('a refused admission fails the write and gives the page lock back; a failing write still ends its operation', async () => {
  const folder = mkdtempSync(path.join(tmpdir(), 'aux-page-lock-')), page = path.join(folder, 'people.md'), boundary = recordingBoundary();
  try {
    writeFileSync(page, 'kept');
    const locked = admittedPageLock(boundary, lockFor);
    boundary.refuse('AUX_BROKER_OWNER_CHANGED');
    await assert.rejects(locked(page).acquire(), /AUX_BROKER_OWNER_CHANGED/);
    assert.equal(existsSync(page), true, 'nothing removed');
    boundary.refuse(undefined);
    const again = await Promise.race([locked(page).acquire(), new Promise((_, reject) => setTimeout(() => reject(new Error('the page lock was not given back')), 1000))]);
    again.release();
    await assert.rejects((async () => {
      using lock = await locked(page).acquire();
      void lock;
      throw new Error('the model failed');
    })(), /the model failed/);
    await new Promise(resolve => setImmediate(resolve));
    assert.ok(boundary.operations.every(operation => !operation.held), 'no operation is left held');
  } finally {
    rmSync(folder, {recursive: true, force: true});
  }
});
