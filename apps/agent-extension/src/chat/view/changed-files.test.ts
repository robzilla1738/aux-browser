import assert from 'node:assert/strict';
import {test} from 'node:test';
import {changedFiles, orderedApps} from './changed-files.ts';

test('a turn shows the files the daemon says it created or changed, as given', () => {
  const run = {id: 1, filesChanged: [{type: 'created', path: 'report.md'}, {type: 'updated', path: 'notes/plan.md', linesAdded: 2}, 'old-shape.txt', null]};
  assert.deepEqual(changedFiles(run), [
    {type: 'created', path: 'report.md'},
    {type: 'updated', path: 'notes/plan.md'},
  ]);
  assert.deepEqual(changedFiles(undefined), []);
});

test('the default app comes first', () => {
  const apps = [{appName: 'TextEdit', appPath: '/TextEdit.app'}, {appName: 'Preview', appPath: '/Preview.app', default: true}, {appName: 'Xcode', appPath: '/Xcode.app'}];
  assert.deepEqual(orderedApps(apps).map(app => app.appName), ['Preview', 'TextEdit', 'Xcode']);
});
