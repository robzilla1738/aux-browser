import assert from 'node:assert/strict';
import {mkdirSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {needsMemoryTick} from '../src/memory/after-turn.ts';

test('the first timer skips idle homes and wakes for pending reads or a newly enabled overnight pass', async t => {
  const root = mkdtempSync(path.join(tmpdir(), 'aux-memory-tick-'));
  t.after(() => rmSync(root, {recursive: true, force: true}));
  const tick = (enabled = true, nightly = false) => needsMemoryTick(enabled, nightly, root);
  assert.equal(await tick(), false);
  assert.equal(await tick(true, true), true);
  mkdirSync(path.join(root, 'memory-private'));
  const save = pending => writeFileSync(path.join(root, 'memory-private', '.dream-state.json'), JSON.stringify({aux: {pending}}));
  save({});
  assert.equal(await tick(), false);
  save({session: 1});
  assert.equal(await tick(false, true), false);
  assert.equal(await tick(), true);
});
