import assert from 'node:assert/strict';
import {test} from 'node:test';
import {fileSections, isValidStem, stemOf, type PreparedRename} from './files.ts';
import {translator} from './strings.ts';

const english = translator(() => '');
const file = (id: string, name: string, more: object = {}) => ({id, name, mime: 'application/pdf', sourceHost: 'files.example', available: true, source: 'download', ...more});
const prepared: PreparedRename = {downloadId: 'd1', filename: 'report.final.pdf', mime: 'application/pdf', sourceHost: 'files.example', extension: '.pdf', capability: 'cap', accountId: 4};
const rows = (sections: ReturnType<typeof fileSections>) => sections.map(section => [section.title, section.items.map(item => [item.kind, item.title, item.subtitle, item.actionLabel])]);

test('a stem is a plain name: no path, no leading dot, nothing hidden, at most a hundred characters', () => {
  const valid = ['report', 'Q3 report (final)', 'résumé', 'a'.repeat(100)];
  const invalid = ['', ' report', 'report ', '.hidden', 'a/b', 'a\\b', 'a:b', 'a\tb', 'a\u0000b', 'a‮b', 'a​b', 'a'.repeat(101)];
  assert.deepEqual([valid.map(isValidStem), invalid.map(isValidStem)], [valid.map(() => true), invalid.map(() => false)]);
});

test('the stem is the filename without its extension', () => {
  assert.deepEqual([stemOf(prepared), stemOf({...prepared, filename: 'README', extension: ''})], ['report.final', 'README']);
});

test('the list has the way back, the files that match by name, and a section a receipt', () => {
  const view = {
    kind: 'list' as const,
    files: [file('1', 'Invoice.pdf'), file('2', 'photo.png', {source: 'chosen'}), file('3', 'invoice-old.pdf', {available: false})],
    receipts: [{id: 'r1', filename: 'a.pdf', phase: 'complete'}, {id: 'r2', filename: 'b.pdf', phase: 'needs-review'}, {id: 'r3', filename: 'c.pdf', phase: 'applying'}],
  };
  assert.deepEqual(rows(fileSections(view, 'INVOICE', english)), [
    ['Recent files', [['aux-files-back', 'Back to commands', undefined, undefined]]],
    ['Recent files', [['aux-file', 'Invoice.pdf', 'files.example', 'Rename'], ['aux-file', 'invoice-old.pdf', 'Moved or unavailable', 'Rename']]],
    ['Recent rename', [['aux-receipt-undo', 'Undo a.pdf', undefined, 'Undo']]],
    ['Rename recovery', [['note', 'b.pdf', 'The file changed; review this download before renaming.', undefined]]],
    ['Rename recovery', [['note', 'c.pdf', 'A previous rename needs recovery.', undefined]]],
  ]);
  assert.deepEqual(fileSections(view, '', english)[1]?.items[1]?.actionLabel, 'Show');
});

test('the rename view offers the typed name, a suggestion only with an account, cancel and drag', () => {
  assert.deepEqual(rows(fileSections({kind: 'rename', prepared}, 'summary', english)), [
    ['Rename report.final.pdf', [
      ['aux-rename-apply', 'Use summary.pdf', undefined, 'Apply'],
      ['aux-rename-suggest', 'Suggest a name with AI', 'Sends filename, file type and source domain to your selected provider', 'Suggest'],
      ['aux-files-list', 'Cancel rename', undefined, undefined],
      ['aux-rename-drag', 'Drag original file', 'Use the file row to drag to another app', 'Drag'],
    ]],
  ]);
  const withoutAccount = fileSections({kind: 'rename', prepared: {...prepared, accountId: undefined}}, 'x', english);
  assert.deepEqual(withoutAccount[0]?.items.map(item => item.kind), ['aux-rename-apply', 'aux-files-list', 'aux-rename-drag']);
});

test('after a rename it can be undone once', () => {
  assert.deepEqual(rows(fileSections({kind: 'done', filename: 'summary.pdf', receiptId: 'r', isUndone: false}, '', english)), [
    ['Renamed to summary.pdf', [['aux-rename-undo', 'Undo rename', undefined, 'Undo'], ['aux-files-list', 'Back to recent files', undefined, undefined]]],
  ]);
  assert.deepEqual(rows(fileSections({kind: 'done', filename: 'report.pdf', receiptId: 'r', isUndone: true}, '', english)), [['Name restored', [['aux-files-list', 'Back to recent files', undefined, undefined]]]]);
});
