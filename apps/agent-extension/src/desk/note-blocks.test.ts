import assert from 'node:assert/strict';
import {test} from 'node:test';
import {editNote, embeddedImage, emptyNote, noteBlocks, noteText} from './document.ts';
import {asDocument, noteState, schema} from './editor.ts';
import {insertBlocks} from './note-images.ts';

const pixel = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==';

test('agent blocks retain task state, literal code and rectangular tables through editor round trips', () => {
  const text = [
    '- [ ] Review', '- [x] Draft', '> **Important**', '---', '```js', 'const x = "**literal**"', '```',
    '| Name | Value |', '| :--- | ---: |', '| A | a \\| b |', '| B | |', 'Unrelated footer',
  ].join('\n');
  const note = editNote(emptyNote(), {action: 'append', text});
  const doc = asDocument(note.body);
  assert.deepEqual(doc.toJSON().content.map(({type}: {type: string}) => type),
    ['task', 'task', 'quote', 'divider', 'code_block', 'table', 'paragraph']);
  assert.equal(doc.child(2).firstChild?.marks[0]?.type.name, 'strong');
  assert.equal(doc.child(5).childCount, 3);
  assert.equal(doc.child(5).child(1).child(1).textContent, 'a | b');
  const restored = noteText(asDocument(doc.toJSON().content).toJSON().content);
  assert.ok(restored.startsWith('- [ ] Review\n- [x] Draft\n> Important\n---\n```\nconst x = "**literal**"\n```'));
});

test('images never require an external resource or return their bytes in note text', () => {
  const blocks = noteBlocks(`![Map](${pixel})`);
  assert.equal(asDocument(blocks).firstChild?.attrs.src, pixel);
  assert.equal(noteText(blocks), '[Image: Map]');
  for (const src of ['file:///map.png', 'https://example.com/test.png', 'data:image/svg+xml;base64,QUJD', 'data:image/png;base64,']) {
    assert.equal(embeddedImage(src), false);
    assert.equal(noteBlocks(`![Map](${src})`)[0]?.type, 'paragraph');
  }
});

test('an image-first note keeps an editable line after its attachments on insert and reopen', () => {
  const initial = noteState(emptyNote().body);
  const image = schema.node('image', {src: pixel, alt: 'Map'});
  const {from, to} = initial.selection;
  const inserted = initial.apply(insertBlocks(initial.tr, from, to, [image, image]));
  const reopened = noteState(inserted.doc.toJSON().content);
  for (const state of [inserted, reopened]) {
    assert.equal(state.doc.childCount, 3);
    assert.equal(state.selection.$from.parent.type.name, 'paragraph');
    assert.equal(noteText(state.tr.insertText('Caption').doc.toJSON().content), '[Image: Map]\n[Image: Map]\nCaption');
  }
});
