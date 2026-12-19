// Who may start the Computer Use helper (src/AuxComputerUseStart.h and the helper's Sources/AuxOwnerStart/start.c, the two
// halves as they ship, compiled here): the daemon answers only a process it spawned as its helper, and the helper takes
// the answer only from its parent. A chat command is the daemon's child too; before, one that wrote the daemon's profile
// rules for itself (`sandbox-exec -p … <helper>`) started the helper with the person's Accessibility and Screen Recording.
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {after, test} from 'node:test';

const here = import.meta.dirname, helper = path.join(here, '../../../../computer-use-helper/Sources/AuxOwnerStart');
const out = mkdtempSync(path.join(tmpdir(), 'aux-cu-start-')), harness = path.join(out, 'harness'), probe = path.join(out, 'probe');
after(() => rmSync(out, {recursive: true, force: true}));
execFileSync('xcrun', ['clang++', '-std=c++20', '-I', path.join(here, '../src'), path.join(here, 'computer-use-start-harness.cc'), '-o', harness]);
execFileSync('xcrun', ['clang', '-I', path.join(helper, 'include'), path.join(helper, 'start.c'), path.join(here, 'computer-use-start-probe.c'), '-o', probe]);
const run = mode => JSON.parse(execFileSync(harness, [probe, mode], {encoding: 'utf8', timeout: 60_000}));

test('the daemon answers the helper it spawned, through sandbox-exec too, and no other child, whatever profile it wrote itself', () => {
  assert.deepEqual(run('daemon'), {admitted: 0, admittedThroughSandboxExec: 0, unknown: 77, unknownUnderOldMarkers: 77, forgotten: 77});
});

test('an answer from a process that is not the helper\'s parent does not count, though it holds the daemon\'s name', () => {
  assert.deepEqual(run('impostor'), {impostor: 77});
});
