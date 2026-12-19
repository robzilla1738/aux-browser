import assert from 'node:assert/strict';
import {test} from 'node:test';

const {attachmentName, takenName} = await import(new URL('../src/data/attachment-name.ts', import.meta.url).href);

test('the basename, safe characters only, trimmed, an extension from the type; a taken name gets the id', () => {
  assert.equal(attachmentName('../../etc/pass wd?.txt', 'text/plain'), 'pass wd_.txt');
  assert.equal(attachmentName('photo', 'image/png'), 'photo.png');
  for (const name of ['Dockerfile', 'Makefile', 'LICENSE']) assert.equal(attachmentName(name, 'text/plain'), name);
  assert.equal(attachmentName('photo', 'application/x-unknown'), 'photo');
  assert.equal(attachmentName('', 'image/jpeg'), 'attachment.jpg');
  assert.equal(attachmentName('  ', ''), 'attachment');
  assert.equal(attachmentName('Résumé (final).pdf', 'application/pdf'), 'R_sum_ (final).pdf');
  assert.equal(takenName('report.pdf', 'att/1'), 'report-att_1.pdf');
  assert.equal(takenName('notes', 'a1'), 'notes-a1');
});
