// scripts/run-parallel.mjs: at most `jobs` commands at once, in their order, the first streamed; a failure fails the run.
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {test} from 'node:test';
import {fileURLToPath} from 'node:url';
import {jobsFrom, runAll} from '../../run-parallel.mjs';

test('runs at most the given number at once, in order, the first one streamed, and fails when any command fails', async () => {
  let running = 0, most = 0;
  const started = [], streamed = [];
  const runner = async (command, stream) => {
    started.push(command);
    if (stream) streamed.push(command);
    most = Math.max(most, ++running);
    await new Promise(resolve => setTimeout(resolve, 20));
    running--;
    return {command, status: command === 'bad' ? 1 : 0};
  };
  const commands = ['a', 'b', 'c', 'd', 'e', 'f', 'g'];
  assert.equal(await runAll(commands, {jobs: 4, runner}), 0);
  assert.deepEqual([most, started, streamed], [4, commands, ['a']]);
  assert.equal(await runAll(['a', 'bad', 'c'], {jobs: 2, runner}), 1);
});

test('the number of jobs: --jobs N or --jobs=N, else AUX_TEST_JOBS, else 4', () => {
  assert.equal(jobsFrom(['node', 'x'], {}), 4);
  assert.equal(jobsFrom(['node', 'x', '--jobs', '2'], {}), 2);
  assert.equal(jobsFrom(['node', 'x', '--jobs=6'], {AUX_TEST_JOBS: '3'}), 6);
  assert.equal(jobsFrom(['node', 'x'], {AUX_TEST_JOBS: '3'}), 3);
  assert.equal(jobsFrom(['node', 'x'], {AUX_TEST_JOBS: 'all'}), 4);
});

test('piped logs retain the summary after a large command finishes', () => {
  const script = fileURLToPath(new URL('../../run-parallel.mjs', import.meta.url));
  const output = execFileSync(process.execPath, [script, 'true', `node -e 'console.log("x".repeat(512 * 1024))'`],
    {encoding: 'utf8'});
  assert.ok(/\n2 commands, 0 failed, .* s\n$/.test(output));
});
