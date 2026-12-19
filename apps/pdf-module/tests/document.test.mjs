// Copyright Aux Authors. Licensed under the Apache License, Version 2.0.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { Worker } from 'node:worker_threads';

const addon = resolve(process.env.AUX_PDF_NODE);
const { pdf } = createRequire(import.meta.url)(addon);
const root = mkdtempSync(join(tmpdir(), 'aux-pdf-'));
const filePath = join(root, 'document.pdf');

// Numbered objects in order, with the cross-reference table PDFium expects.
function build(records) {
  let result = '%PDF-1.7\n';
  const offsets = records.map((record, i) => {
    const offset = String(result.length).padStart(10, '0');
    result += `${i + 1} 0 obj\n${record}\nendobj\n`;
    return `${offset} 00000 n \n`;
  });
  const xref = result.length;
  result += `xref\n0 ${offsets.length + 1}\n0000000000 65535 f \n${offsets.join('')}`;
  return `${result}trailer\n<< /Root 1 0 R /Size ${offsets.length + 1} >>\nstartxref\n${xref}\n%%EOF\n`;
}

// Two different page sizes and a live AcroForm control, built without a PDF toolkit.
function sampleDocument() {
  const font = '/Font << /F1 7 0 R >>';
  const page = (width, stream, extra) =>
    `<< /Type /Page /Parent 2 0 R /Resources << ${font} >> /MediaBox [0 0 ${width} 300] /Contents ${stream} 0 R ${extra} >>`;
  const text = (word) => {
    const stream = `BT /F1 14 Tf 24 209 Td (${word}) Tj ET\n`;
    return `<< /Length ${stream.length} >>\nstream\n${stream}endstream`;
  };
  const records = [
    '<< /Type /Catalog /Pages 2 0 R /AcroForm 8 0 R >>',
    '<< /Type /Pages /Count 2 /Kids [3 0 R 4 0 R] >>',
    page(450, 5, '/Annots [9 0 R]'),
    page(300, 6, ''),
    text('Conductor'),
    text('Rehearsal'),
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    `<< /Fields [9 0 R] /DR << ${font} >> /DA (/F1 12 Tf 0 g) >>`,
    '<< /Type /Annot /Subtype /Widget /FT /Tx /T (venue) /P 3 0 R /Rect [20 50 270 80] /V (Hall) /F 4 /DA (/F1 12 Tf 0 g) >>',
  ];
  return build(records);
}

// Text fields placed to tell a widget's lower edge from its upper one, a
// checkbox, a two-button radio group and a combo box.
function formDocument() {
  const widget = (body) => `<< /Type /Annot /Subtype /Widget /P 3 0 R /F 4 ${body} >>`;
  const text = (name, rect) => widget(`/FT /Tx /T (${name}) /Rect [${rect}] /DA (/F1 12 Tf 0 g)`);
  const states = (on) => `/AP << /N << /${on} 14 0 R /Off 14 0 R >> >> /AS /Off`;
  return build([
    '<< /Type /Catalog /Pages 2 0 R /AcroForm 4 0 R >>',
    '<< /Type /Pages /Count 1 /Kids [3 0 R] >>',
    '<< /Type /Page /Parent 2 0 R /Resources << /Font << /F1 5 0 R >> >> /MediaBox [0 0 400 400] /Annots [6 0 R 7 0 R 8 0 R 9 0 R 11 0 R 12 0 R 13 0 R] >>',
    '<< /Fields [6 0 R 7 0 R 8 0 R 9 0 R 10 0 R 13 0 R] /DR << /Font << /F1 5 0 R >> >> /DA (/F1 12 Tf 0 g) >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    text('top', '20 300 120 330'),
    text('tall', '200 250 300 340'),
    text('left', '10 250 100 270'),
    widget(`/FT /Btn /T (agree) /Rect [20 100 40 120] /V /Off ${states('Yes')}`),
    '<< /FT /Btn /Ff 49152 /T (size) /V /Off /Kids [11 0 R 12 0 R] >>',
    widget(`/Parent 10 0 R /Rect [60 100 80 120] ${states('S')}`),
    widget(`/Parent 10 0 R /Rect [100 100 120 120] ${states('L')}`),
    widget('/FT /Ch /Ff 131072 /T (color) /Rect [20 150 120 170] /Opt [(Red) (Green) (Blue)] /V (Red) /DA (/F1 12 Tf 0 g)'),
    '<< /Length 0 >>\nstream\n\nendstream',
  ]);
}

writeFileSync(filePath, sampleDocument(), { flag: 'wx' });
const formPath = join(root, 'form.pdf');
writeFileSync(formPath, formDocument(), { flag: 'wx' });

test('page selection keeps repeats and rejects invalid page numbers', () => {
  const text = pdf.extractText({ filePath, pages: [2, 1, 2] });
  assert.equal(text.pageCount, 2);
  assert.deepEqual(text.pages.map(({ text }) => text), ['Rehearsal', 'Conductor', 'Rehearsal']);
  assert.throws(() => pdf.extractText({ filePath, pages: [2.5] }), /invalid page number/);
  assert.throws(() => pdf.extractText(), TypeError);
});

test('split, merge and rotate can round-trip page order and geometry', () => {
  const outputDir = join(root, 'split');
  const outputPath = join(root, 'concert.pdf');
  const parts = pdf.split({ filePath, outputDir, pages: [2, 1] });
  const files = parts.pages.map(({ path }) => ({ filePath: path }));
  assert.deepEqual(files.map((file) => pdf.extractText(file).pageCount), [1, 1]);
  assert.equal(pdf.merge({ files, outputPath }).pageCount, 2);
  const before = statSync(outputPath).ino;
  const result = pdf.rotate({ filePath: outputPath, degrees: 90, outputPath, pages: [2] });
  assert.deepEqual(result.pages, [2]);
  assert.notEqual(statSync(outputPath).ino, before);

  const images = pdf.renderPages({ filePath: outputPath, outputDir, maxDimension: 450 });
  assert.deepEqual(images.pages.map((p) => [p.width, p.height]), [[450, 450], [300, 450]]);
  for (const page of images.pages) {
    const bytes = readFileSync(page.path);
    assert.equal(bytes.toString('hex', 0, 8), '89504e470d0a1a0a');
    assert.equal(bytes.readUInt32BE(16), page.width);
    assert.equal(bytes.readUInt32BE(20), page.height);
  }
});

test('field updates persist in a new file and leave the original unchanged', () => {
  const outputPath = join(root, 'booked.pdf');
  const original = pdf.getFormFields({ filePath });
  assert.equal(original.formType, 'acroform');
  assert.equal(original.fields[0].field_id, 'venue');
  assert.equal(original.fields[0].value, 'Hall');
  const fields = [{ name: 'venue', value: 'Stage' }, { field_id: 'venue', value: 'Arena' }];
  const result = pdf.fillFormFields({ filePath, outputPath, fields });
  assert.equal(result.success, true);
  assert.equal(result.filledCount, 1);
  assert.equal(pdf.getFormFields({ filePath: outputPath }).fields[0].value, 'Arena');
  assert.deepEqual(pdf.getFormFields({ filePath }), original);
  // Written like any new file: 0666 less the umask.
  assert.equal(statSync(outputPath).mode & 0o777, statSync(filePath).mode & 0o777);
});

test('fields are listed by lower edge from the top, then left to right', () => {
  const { fields } = pdf.getFormFields({ filePath: formPath });
  assert.deepEqual(fields.map((f) => f.name), ['top', 'left', 'tall', 'color', 'agree', 'size', 'size']);
  assert.deepEqual(fields.slice(-2).map((f) => f.export_value), ['S', 'L']);
});

test('buttons and choices are read back after each change', () => {
  const outputPath = join(root, 'filled-form.pdf');
  const fields = [
    { name: 'agree', value: Number.NaN },
    { name: 'size', value: 'L' },
    { name: 'color', value: 'Blue' },
    { name: 'gone', value: 'x' },
  ];
  const result = pdf.fillFormFields({ filePath: formPath, outputPath, fields });
  assert.deepEqual(result.invalidFields, []);
  assert.deepEqual(result.filledFields, ['agree', 'color', 'size']);
  assert.deepEqual(result.missingFields, ['gone']);
  const values = Object.fromEntries(
    pdf.getFormFields({ filePath: outputPath }).fields.map((f) => [f.name, f.value]));
  assert.deepEqual([values.agree, values.size, values.color], ['Yes', 'L', 'Blue']);

  const unchecked = pdf.fillFormFields({
    filePath: outputPath, outputPath, fields: [{ name: 'agree', value: 0 }] });
  assert.equal(unchecked.success, true);
  assert.equal(pdf.getFormFields({ filePath: outputPath }).fields
    .find((f) => f.name === 'agree').value, 'Off');

  const refused = pdf.fillFormFields({
    filePath: formPath,
    outputPath: join(root, 'refused.pdf'),
    fields: [
      { name: 'agree', value: 'Maybe' },
      { name: 'size', value: 'XL' },
      { name: 'color', value: 'Purple' },
      { name: 'top', value: 1 },
    ],
  });
  assert.equal(refused.success, false);
  assert.deepEqual(refused.filledFields, ['top']);
  assert.deepEqual(refused.invalidFields, [
    { field_id: 'agree', message: 'Value does not match the checkbox export value' },
    { field_id: 'color', message: 'Value does not match a choice option' },
    { field_id: 'size', message: 'No matching field option' },
  ]);
  const radio = pdf.fillFormFields({
    filePath: formPath, outputPath: join(root, 'radio.pdf'), fields: [{ name: 'size', value: 1 }] });
  assert.deepEqual(radio.invalidFields,
    [{ field_id: 'size', message: 'Radio fields require an export value string' }]);
});

test('nested requests fail locally and a separate worker can read a document', async () => {
  const result = pdf.extractText({
    get filePath() {
      assert.throws(() => pdf.extractText({ filePath }), /already active/);
      return filePath;
    },
  });
  assert.equal(result.pageCount, 2);
  const count = await new Promise((resolve, reject) => {
    const worker = new Worker(`
      const { parentPort, workerData } = require('node:worker_threads');
      const { addon, filePath } = workerData;
      parentPort.postMessage(require(addon).pdf.extractText({ filePath }).pageCount);
    `, { eval: true, workerData: { addon, filePath } });
    worker.once('error', reject);
    worker.once('message', resolve);
  });
  assert.equal(count, 2);
});
