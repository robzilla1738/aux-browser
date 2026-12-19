import assert from 'node:assert/strict';
import {test} from 'node:test';
import {canSave, folderRefusal, idOf, middled, nameError, whyNotSaved} from './project-form.ts';

test('a Project’s name is required, at most 80 characters, and must make a folder name', () => {
  assert.deepEqual([idOf('  Harbour Notes! '), idOf('Año 2026 / plans'), idOf('***')], ['harbour-notes', 'an-o-2026-plans', '']);
  assert.deepEqual([nameError(' '), nameError('***'), nameError('x'.repeat(81)), nameError('Atlas')], ['A Project name is required.', 'Use a name that can be used as a folder name.', 'Use 80 characters or fewer.', undefined]);
});

test('long folders keep both ends and a valid name and folder enable Create', () => {
  assert.deepEqual([middled('/short'), middled('/Users/someone/Library/Application Support/Aux/projects/atlas', 30)], ['/short', '/Users/someone…projects/atlas']);
  assert.deepEqual([canSave('Atlas', '/p/atlas', false), canSave('Atlas', undefined, false), canSave('', '/p', false), canSave('Atlas', '/p', true), folderRefusal({status: 'unavailable'}), folderRefusal({status: 'ok', path: '/x'})], [true, false, false, false, 'Folder selection is unavailable in this browser.', undefined]);
});

test('a disabled Create says whether it needs a name or a folder', () => {
  assert.deepEqual([whyNotSaved('', '/p'), whyNotSaved('Atlas', undefined), whyNotSaved('Atlas', '/p')], ['Add a name to continue.', 'Choose a folder to continue.', undefined]);
});
