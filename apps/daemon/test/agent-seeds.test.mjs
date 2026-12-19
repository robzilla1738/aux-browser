import assert from 'node:assert/strict';
import {existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {ACCOUNT_SEED_FILES, seedAccountFiles} from '../src/agent/seeds.ts';

function home() {
  const root = mkdtempSync(path.join(tmpdir(), 'aux-seeds-')), controlRoot = path.join(root, 'control/u/0'), taskRoot = path.join(root, 'task/u/0'), calls = [];
  for (const folder of [controlRoot, taskRoot]) mkdirSync(folder, {recursive: true});
  let owned = true;
  const boundary = {assertOwner: () => { calls.push('owner'); if (!owned) throw new Error('AUX_BROKER_OWNER_CHANGED'); }, sync: work => (calls.push('sync'), work())};
  return {root, controlRoot, taskRoot, calls, boundary, lose: () => { owned = false; }, done: () => rmSync(root, {recursive: true, force: true})};
}

test('a fresh home gets both seeds and the private memory folder, each write in the boundary after the ownership check', () => {
  const {controlRoot, taskRoot, calls, boundary, done} = home();
  try {
    assert.deepEqual(seedAccountFiles({controlRoot, taskRoot, boundary}).written, ['AGENTS.md', 'SOUL.md']);
    assert.equal(calls[0], 'owner');
    assert.deepEqual(calls.slice(1), ['sync', 'sync', 'sync']);
    for (const [name, text] of Object.entries(ACCOUNT_SEED_FILES)) {
      assert.equal(readFileSync(path.join(taskRoot, name), 'utf8'), text);
      assert.match(text, /^# \w+\n\n<!-- [^\n]+ -->\n$/, `${name}: a heading and one comment line`);
    }
    assert.equal(statSync(path.join(controlRoot, 'memory-private')).mode & 0o777, 0o700);
  } finally {
    done();
  }
});

test('a home that already has them is left exactly as it is', () => {
  const {controlRoot, taskRoot, boundary, done} = home();
  try {
    writeFileSync(path.join(taskRoot, 'AGENTS.md'), 'Always answer in French.\n');
    writeFileSync(path.join(taskRoot, 'SOUL.md'), '');
    mkdirSync(path.join(controlRoot, 'memory-private'));
    writeFileSync(path.join(controlRoot, 'memory-private', '.history.jsonl'), '{"id":"x"}\n');
    assert.deepEqual(seedAccountFiles({controlRoot, taskRoot, boundary}).written, []);
    assert.equal(readFileSync(path.join(taskRoot, 'AGENTS.md'), 'utf8'), 'Always answer in French.\n');
    assert.equal(readFileSync(path.join(taskRoot, 'SOUL.md'), 'utf8'), '', 'an emptied file is the user\'s, not missing');
    assert.equal(readFileSync(path.join(controlRoot, 'memory-private', '.history.jsonl'), 'utf8'), '{"id":"x"}\n');
  } finally {
    done();
  }
});

test('without ownership nothing is written; a private memory folder that is a link fails the step', () => {
  const lost = home();
  try {
    lost.lose();
    assert.throws(() => seedAccountFiles(lost), /AUX_BROKER_OWNER_CHANGED/);
    assert.ok(!existsSync(path.join(lost.taskRoot, 'AGENTS.md')) && !existsSync(path.join(lost.controlRoot, 'memory-private')));
  } finally {
    lost.done();
  }
  const linked = home();
  try {
    mkdirSync(path.join(linked.root, 'elsewhere'));
    symlinkSync(path.join(linked.root, 'elsewhere'), path.join(linked.controlRoot, 'memory-private'));
    assert.throws(() => seedAccountFiles(linked), /must be a folder of its own, not a link/);
    assert.ok(!existsSync(path.join(linked.taskRoot, 'AGENTS.md')), 'no seed before the folder rule holds');
  } finally {
    linked.done();
  }
});
