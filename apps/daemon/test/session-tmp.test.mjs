// What Aux writes into a chat's `tmp` never goes through a name or folder the chat's own commands could have prepared
// (tools/session-tmp.ts): a file is made new and no link is followed, in `tmp`, above it or under the file's own name. The
// same class as the background logs (processes.test.mjs).
import assert from 'node:assert/strict';
import {existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {after, test} from 'node:test';

const {ensureSessionTmpDir, openNewSessionTmpFile, writeNewSessionTmpFile, TMP_LINKED} = await import('../src/tools/session-tmp.ts');
const {createResultBudget} = await import('../src/tools/common.ts');
const {runWorkflow} = await import('../src/engine/workflow.ts');
// The home is given through /var, itself a link on macOS: what stands above the account's folder is not the chat's to plant.
const home = mkdtempSync(path.join(os.tmpdir(), 'aux-session-tmp-')), outside = path.join(realpathSync(home), 'outside');
after(() => rmSync(home, {recursive: true, force: true}));
mkdirSync(outside);
let made = 0;
const chat = () => path.join(home, 'task/u/0/sessions', `chat-${++made}`);

test('a file in tmp is made new under its own name, and under the next free one when that is taken', () => {
  const dir = chat();
  assert.equal(ensureSessionTmpDir(dir), path.join(dir, 'tmp'));
  assert.equal(writeNewSessionTmpFile(dir, 'plan.pdf', 'one'), path.join(dir, 'tmp/plan.pdf'));
  assert.equal(writeNewSessionTmpFile(dir, 'plan.pdf', 'two'), path.join(dir, 'tmp/plan-2.pdf'));
  assert.equal(writeNewSessionTmpFile(dir, 'result.json', '{}', 'workflows', 'wf-1'), path.join(dir, 'tmp/workflows/wf-1/result.json'));
  assert.deepEqual([readFileSync(path.join(dir, 'tmp/plan.pdf'), 'utf8'), readFileSync(path.join(dir, 'tmp/plan-2.pdf'), 'utf8')], ['one', 'two']);
});

test('a link under the file\'s name is never written through: the file takes the next name', () => {
  const dir = chat(), target = path.join(outside, 'zshrc');
  writeFileSync(target, 'export KEPT=1\n');
  ensureSessionTmpDir(dir);
  symlinkSync(target, path.join(dir, 'tmp/bash-result-call_1.txt'));
  const fitted = createResultBudget({taskDir: dir}, 2000).fit('bash', 'call_1', {content: [{type: 'text', text: 'x'.repeat(5000)}], details: {}});
  assert.equal(fitted.details.fullOutputPath, path.join(dir, 'tmp/bash-result-call_1-2.txt'));
  assert.match(fitted.content[0].text, /The full text is in tmp\/bash-result-call_1-2\.txt/);
  assert.equal(readFileSync(target, 'utf8'), 'export KEPT=1\n');
});

test('a tmp folder, or a folder above it, that is a link takes no write at all', async () => {
  for (const [planted, parts] of [['tmp', []], ['tmp/workflows', ['workflows', 'wf-1']], ['', []]]) {
    const dir = chat();
    mkdirSync(planted === 'tmp/workflows' ? path.join(dir, 'tmp') : path.dirname(dir), {recursive: true});
    if (planted === '') symlinkSync(outside, dir);
    else {
      mkdirSync(dir, {recursive: true});
      symlinkSync(outside, path.join(dir, planted));
    }
    const before = readdirSync(outside);
    assert.throws(() => openNewSessionTmpFile(dir, 'a.txt', ...parts), {message: TMP_LINKED}, planted || 'the chat\'s own folder');
    if (!parts.length) assert.throws(() => ensureSessionTmpDir(dir), {message: TMP_LINKED});
    assert.deepEqual(readdirSync(outside), before, 'something was made through the link');
  }
  // A workflow's script goes the same way: with `tmp/workflows` a link, the run is refused before anything is written.
  const dir = chat();
  mkdirSync(path.join(dir, 'tmp'), {recursive: true});
  symlinkSync(outside, path.join(dir, 'tmp/workflows'));
  await assert.rejects(runWorkflow({taskDir: dir, write: work => work()}, {script: 'export default async () => 1'}), {message: TMP_LINKED});
  assert.ok(!readdirSync(outside).some(name => name.startsWith('wf-')));
  assert.ok(existsSync(path.join(outside, 'zshrc')));
});
