// The Files editor on this Mac (vendor/aux-daemon/namespaces/code-files.mjs): a file that isn't UTF-8 opens read only and
// is never saved as text, the version it checks is its bytes', and a change made while the save formats is a conflict.
import assert from 'node:assert/strict';
import {mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {after, test} from 'node:test';

const {readRepoFile, textSha, writeRepoFile} = await import(new URL('../../../vendor/aux-daemon/namespaces/code-files.mjs', import.meta.url).href);

const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'aux-code-files-')));
after(() => rmSync(root, {recursive: true, force: true}));

test('a file that isn’t UTF-8 opens read only and a save leaves its bytes as they were', async () => {
  const latin1 = Buffer.from('caf\xe9 na\xefve\n', 'latin1');
  writeFileSync(path.join(root, 'notes.txt'), latin1);
  const opened = await readRepoFile(root, 'notes.txt');
  assert.equal(opened.notUtf8, true);
  assert.equal(opened.writable, false);
  assert.equal(opened.text, 'caf� na�ve\n');
  assert.deepEqual(await writeRepoFile(root, 'notes.txt', `${opened.text}more\n`, {baseSha: opened.sha}), {path: 'notes.txt', notUtf8: true});
  assert.deepEqual(await writeRepoFile(root, 'notes.txt', 'anything\n'), {path: 'notes.txt', notUtf8: true});
  assert.deepEqual(readFileSync(path.join(root, 'notes.txt')), latin1);
});

test('a UTF-8 file round-trips to the same bytes, its byte-order mark kept', async () => {
  writeFileSync(path.join(root, 'bom.txt'), '﻿hello\n');
  const opened = await readRepoFile(root, 'bom.txt');
  assert.equal(opened.writable, true);
  assert.equal(opened.sha, textSha(opened.text));
  assert.deepEqual(await writeRepoFile(root, 'bom.txt', `${opened.text}more\n`, {baseSha: opened.sha}), {path: 'bom.txt', sha: textSha('﻿hello\nmore\n')});
  assert.equal(readFileSync(path.join(root, 'bom.txt'), 'utf8'), '﻿hello\nmore\n');
});

test('a change made while the save formats is a conflict, and the change is kept', async () => {
  const file = path.join(root, 'app.ts');
  writeFileSync(file, 'one\n');
  const opened = await readRepoFile(root, 'app.ts');
  const prepare = async (_real, text) => (writeFileSync(file, 'agent\n'), {text: text.toUpperCase(), formatter: 'upper'});
  assert.deepEqual(await writeRepoFile(root, 'app.ts', 'mine\n', {baseSha: opened.sha, prepare}),
    {path: 'app.ts', conflict: true, sha: textSha('agent\n'), text: 'agent\n'});
  assert.equal(readFileSync(file, 'utf8'), 'agent\n');
  // A new file that appears meanwhile is kept as well.
  const fresh = path.join(root, 'new.ts'), appear = async (_real, text) => (writeFileSync(fresh, 'agent\n'), {text});
  assert.equal((await writeRepoFile(root, 'new.ts', 'mine\n', {prepare: appear})).conflict, true);
  assert.equal(readFileSync(fresh, 'utf8'), 'agent\n');
  // Without a change meanwhile, the formatted text is saved.
  const formatted = await writeRepoFile(root, 'app.ts', 'mine\n', {baseSha: textSha('agent\n'), prepare: async (_real, text) => ({text: text.toUpperCase(), formatter: 'upper'})});
  assert.deepEqual(formatted, {path: 'app.ts', sha: textSha('MINE\n'), text: 'MINE\n', formatter: 'upper'});
  // Reopening after format-on-save reads the exact same sha the save returned; an external edit afterwards diverges.
  assert.equal((await readRepoFile(root, 'app.ts')).sha, formatted.sha);
  writeFileSync(file, 'outside\n');
  assert.deepEqual(await writeRepoFile(root, 'app.ts', 'mine 2\n', {baseSha: formatted.sha}),
    {path: 'app.ts', conflict: true, sha: textSha('outside\n'), text: 'outside\n'});
});

test('tri-state baseSha: null expects absent file, string expects digest, omitted keeps legacy write (D4)', async () => {
  // 1. baseSha: null against a recreated file conflicts without overwriting.
  const recreated = path.join(root, 'recreated.txt');
  writeFileSync(recreated, 'recreated-on-disk\n');
  assert.deepEqual(await writeRepoFile(root, 'recreated.txt', 'my-draft\n', {baseSha: null}),
    {path: 'recreated.txt', conflict: true, sha: textSha('recreated-on-disk\n'), text: 'recreated-on-disk\n'});
  assert.equal(readFileSync(recreated, 'utf8'), 'recreated-on-disk\n');

  // 2. baseSha: null succeeds when the file is genuinely absent.
  const absent = path.join(root, 'genuinely-absent.txt');
  assert.deepEqual(await writeRepoFile(root, 'genuinely-absent.txt', 'kept-mine\n', {baseSha: null}),
    {path: 'genuinely-absent.txt', sha: textSha('kept-mine\n')});
  assert.equal(readFileSync(absent, 'utf8'), 'kept-mine\n');

  // 3. Empty file sha is distinct from absent (null).
  const empty = path.join(root, 'empty.txt');
  writeFileSync(empty, '');
  assert.deepEqual(await writeRepoFile(root, 'empty.txt', 'draft\n', {baseSha: null}),
    {path: 'empty.txt', conflict: true, sha: textSha(''), text: ''});
  assert.equal(readFileSync(empty, 'utf8'), '');
  assert.deepEqual(await writeRepoFile(root, 'empty.txt', 'draft\n', {baseSha: textSha('')}),
    {path: 'empty.txt', sha: textSha('draft\n')});

  // 4. Formatter race with baseSha: null catches a file created while formatting.
  const raced = path.join(root, 'raced-absent.txt');
  const prepare = async (_real, text) => (writeFileSync(raced, 'created-during-format\n'), {text});
  assert.deepEqual(await writeRepoFile(root, 'raced-absent.txt', 'my-draft\n', {baseSha: null, prepare}),
    {path: 'raced-absent.txt', conflict: true, sha: textSha('created-during-format\n'), text: 'created-during-format\n'});
  assert.equal(readFileSync(raced, 'utf8'), 'created-during-format\n');

  // 5. Omitted baseSha preserves legacy unconditional write behavior.
  assert.deepEqual(await writeRepoFile(root, 'recreated.txt', 'legacy-overwrite\n'),
    {path: 'recreated.txt', sha: textSha('legacy-overwrite\n')});
  assert.equal(readFileSync(recreated, 'utf8'), 'legacy-overwrite\n');
});
