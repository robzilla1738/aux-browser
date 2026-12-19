import assert from 'node:assert/strict';
import {test} from 'node:test';
import {countByProject, namedProject, pickerRows} from './projects.ts';

const PROJECTS = [{id: 'qa', name: 'QA Project'}, {id: 'test', name: 'Test'}, {id: 'cafe', name: 'Café notes'}];

test('the picker lists every Project with nothing typed, those that hold the typed words otherwise, and offers to make what is not one', () => {
  assert.deepEqual(pickerRows(PROJECTS, ''), {shown: PROJECTS, makes: undefined});
  assert.deepEqual(pickerRows(PROJECTS, ' qa '), {shown: [PROJECTS[0]], makes: 'qa'});
  // An exact name, whatever its case or accents, is that Project and cannot be made again.
  assert.deepEqual(pickerRows(PROJECTS, 'TEST'), {shown: [PROJECTS[1]], makes: undefined});
  assert.deepEqual(pickerRows(PROJECTS, 'cafe notes'), {shown: [PROJECTS[2]], makes: undefined});
  assert.deepEqual(pickerRows(PROJECTS, 'Roadmap'), {shown: [], makes: 'Roadmap'});
});

test('a Project’s count is its chats; a chat in none counts for none', () => {
  assert.deepEqual([...countByProject([{projectId: 'test'}, {projectId: null}, {}, {projectId: 'test'}, {projectId: 'qa'}])], [['test', 2], ['qa', 1]]);
});

test('a name that is already a Project’s is that Project, so the last row chooses it rather than making it again', () => {
  assert.equal(namedProject(PROJECTS, ' TEST '), PROJECTS[1]);
  assert.equal(namedProject(PROJECTS, 'cafe NOTES'), PROJECTS[2]);
  assert.equal(namedProject(PROJECTS, 'Roadmap'), undefined);
  assert.equal(namedProject(PROJECTS, '  '), undefined);
});
