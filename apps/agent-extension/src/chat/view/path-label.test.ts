import assert from 'node:assert/strict';
import test from 'node:test';
import type {ToolStep} from '../rows.ts';
import {shownPath, splitPath} from './path-label.ts';

const step = (cwd?: string) => ({kind: 'tool', id: 's', name: 'read_file', arguments: {}, state: 'done', interactions: [], result: cwd ? {details: {cwd}} : undefined}) as unknown as ToolStep;

test('a path reads relative to the step\'s folder, else from the home folder as ~', () => {
  assert.equal(shownPath(step('/Users/me/stats'), '/Users/me/stats/src/stats.py'), 'src/stats.py');
  assert.equal(shownPath(step(), '/Users/me/stats/stats.py'), '~/stats/stats.py');
  assert.equal(shownPath(step(), './src/a.ts'), 'src/a.ts');
  assert.equal(shownPath(step(), '/etc/hosts'), '/etc/hosts');
  assert.deepEqual(splitPath('~/stats/stats.py'), {folder: '~/stats/', name: 'stats.py'});
  assert.deepEqual(splitPath('README'), {folder: '', name: 'README'});
});

test("a file in a chat's own task folder is named alone", () => {
  assert.equal(shownPath(step(), '/Users/me/Library/Application Support/Aux/Tasks/aux-task-585c/u/0/sessions/Wq/tmp/fetch_releases'), 'fetch_releases');
  assert.equal(shownPath(step(), '/Users/me/Library/Application Support/Aux/Settings.json'), '~/Library/Application Support/Aux/Settings.json');
});
