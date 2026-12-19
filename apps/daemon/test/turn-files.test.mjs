import assert from 'node:assert/strict';
import {mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {after, test} from 'node:test';

const {artifactChanges, artifactsSnapshot, mergeFilesChanged} = await import('../src/engine/artifacts.ts');
const {collectFilesChanged} = await import('../src/engine/session.ts');
const root = mkdtempSync(path.join(os.tmpdir(), 'aux-turn-files-'));
after(() => rmSync(root, {recursive: true, force: true}));

test('each path\'s reports merge: created wins, the line counts add up', () => {
  const result = (changes) => changes.map(change => ({role: 'toolResult', details: {filesChanged: change}}));
  assert.deepEqual(collectFilesChanged(result([[{type: 'created', path: 'a.md'}], [{type: 'updated', path: 'a.md', linesAdded: 3, linesDeleted: 1}],
    [{type: 'updated', path: 'a.md', linesAdded: 2, linesDeleted: 0}], [{type: 'updated', path: 'b.md', linesAdded: 1, linesDeleted: 1}]])), [
    {type: 'created', path: 'a.md', linesAdded: 5, linesDeleted: 1}, {type: 'updated', path: 'b.md', linesAdded: 1, linesDeleted: 1}]);
  assert.deepEqual(mergeFilesChanged([{type: 'updated', path: 'c'}, {type: 'updated', path: 'c'}]), [{type: 'updated', path: 'c'}], 'no line counts appear from nothing');
});

test('the artifacts/ folder\'s files written during the turn count: created, or updated when they were there; older ones and hidden ones do not', () => {
  const dir = path.join(root, 'sessions', 'c1', 'artifacts');
  mkdirSync(dir, {recursive: true});
  writeFileSync(path.join(dir, 'old.png'), 'x');
  writeFileSync(path.join(dir, 'kept.csv'), 'x');
  const past = (Date.now() - 60_000) / 1000;
  utimesSync(path.join(dir, 'old.png'), past, past);
  utimesSync(path.join(dir, 'kept.csv'), past, past);
  const snapshot = artifactsSnapshot(dir);
  writeFileSync(path.join(dir, 'kept.csv'), 'y');
  writeFileSync(path.join(dir, 'chart.png'), 'z');
  writeFileSync(path.join(dir, '.hidden'), 'h');
  mkdirSync(path.join(dir, 'nested'));
  assert.deepEqual(artifactChanges(dir, snapshot).sort((a, b) => a.path.localeCompare(b.path)), [
    {type: 'created', path: 'artifacts/chart.png'}, {type: 'updated', path: 'artifacts/kept.csv'}]);
  assert.deepEqual(artifactChanges(path.join(root, 'missing'), snapshot), [], 'no folder, none');
});
