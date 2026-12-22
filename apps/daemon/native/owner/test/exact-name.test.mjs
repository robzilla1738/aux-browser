// The daemon's quick check that a held file still has its exact name, against real files: it accepts the same file under
// the same name, and nothing the full realpath comparison would refuse.
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdtempSync, realpathSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {after, test} from 'node:test';

const here = import.meta.dirname, work = realpathSync(mkdtempSync(path.join(tmpdir(), 'aux-exact-name-')));
after(() => rmSync(work, {recursive: true, force: true}));

test('only the same file under its exact, link-free name is accepted', {skip: process.platform !== 'darwin' && 'needs macOS and Xcode', timeout: 300_000}, () => {
  const binary = execFileSync('python3', [path.join(here, '../../../../../scripts/lib/swift_harness.py'), 'exact-name',
    path.join(here, '../swift/AuxExactName.swift'), path.join(here, 'ExactNameTests.swift')], {encoding: 'utf8', timeout: 280_000}).trim();
  const lines = execFileSync(binary, [work], {encoding: 'utf8', timeout: 60_000}).trim().split('\n').map(line => line.trim().split(' '));
  assert.deepEqual(Object.fromEntries(lines.map(([name, ...answer]) => [name, answer.join(' ')])), {
    same: 'accepted', 'linked-folder': 'refused', 'other-case': 'refused', dots: 'refused', moved: 'refused',
    'moved-and-linked': 'refused', 'moved-back': 'accepted', replaced: 'refused', 'file-linked': 'refused', gone: 'refused',
  });
});
