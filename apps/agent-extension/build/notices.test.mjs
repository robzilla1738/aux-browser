import assert from 'node:assert/strict';
import {mkdtempDisposableSync, mkdirSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {writeNotices} from './notices.mjs';

function review(inputs) {
  using temp = mkdtempDisposableSync(path.join(tmpdir(), 'aux-notices-test-'));
  const trace = path.join(temp.path, 'trace');
  mkdirSync(path.join(temp.path, 'aux'));
  writeFileSync(path.join(temp.path, 'aux/pages.json'), JSON.stringify({sha256: {'chunk.js': 'digest'}}));
  writeFileSync(trace, inputs.map(entry => JSON.stringify(entry)).join('\n'));
  writeNotices(trace, temp.path, temp.path);
}

const worker = {scope: 'worker', files: {}};
const background = {scope: 'aux-worker/background.js', files: {}};

test('notice generation requires a complete trace and actual dependencies', () => {
  const pages = {scope: 'pages', files: {}};
  assert.throws(() => review([pages, background]), /Missing extension build trace for worker/);
  assert.throws(() => review([pages, worker]), /Missing extension build trace for aux-worker/);
  assert.throws(() => review([pages, worker, background]), /No extension dependencies/);
});

test('a package cannot be credited to an output absent from the build inventory', () => {
  const pages = {scope: 'pages', files: {'stale.js': ['node_modules/react/index.js']}};
  assert.throws(() => review([pages, worker, background]), /Unrecorded output/);
});
