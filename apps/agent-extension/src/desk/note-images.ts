import {Fragment, Slice, type Node} from '@tiptap/pm/model';
import {TextSelection, type Transaction} from '@tiptap/pm/state';
import type {EditorView} from '@tiptap/pm/view';
import {imageTypes} from './document.ts';
import {schema} from './note-schema.ts';

async function readImage(file: File) {
  if (!imageTypes.includes(file.type)) throw new Error('Use a PNG, JPEG, GIF, WebP, AVIF or BMP image.');
  const src = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(new Error('Could not read the image.'));
    reader.readAsDataURL(file);
  });
  const preview = new Image();
  preview.src = src;
  await preview.decode();
  return schema.node('image', {src, alt: file.name || 'Image'});
}

export function insertBlocks(tr: Transaction, from: number, to: number, nodes: Node[]) {
  tr.replaceRange(from, to, new Slice(Fragment.from(nodes), 0, 0));
  // An image or rule at the end has no text cursor. Leave a writable line.
  let end = tr.mapping.map(to);
  const $end = tr.doc.resolve(end);
  if ($end.nodeBefore?.isLeaf && !$end.nodeAfter) {
    tr.insert(end, schema.node('paragraph'));
    end++;
  }
  return tr.setSelection(TextSelection.near(tr.doc.resolve(end))).scrollIntoView();
}

export function imageImporter(view: EditorView, host: HTMLElement) {
  const picker = document.createElement('input');
  picker.type = 'file';
  picker.multiple = picker.hidden = true;
  picker.accept = imageTypes.join(',');
  const notice = document.createElement('div');
  notice.className = 'desk-image-status';
  notice.role = 'status';
  host.prepend(picker, notice);
  const pending = new Set<{from: number; changed: boolean}>();

  async function insert(files: File[], position?: number) {
    const selection = view.state.selection;
    const target = {from: position ?? selection.from, changed: false};
    pending.add(target);
    notice.textContent = files.length === 1 ? 'Adding image…' : 'Adding images…';
    try {
      const nodes = await Promise.all(files.map(readImage));
      if (view.isDestroyed) return;
      // Never replace text typed while decoding, or pull the caret back
      // from the passage the author moved to in the meantime.
      const current = view.state.selection;
      const to = target.changed ? target.from : position ?? selection.to;
      const tr = insertBlocks(view.state.tr, target.from, to, nodes);
      if (target.changed || !current.eq(selection)) tr.setSelection(current.map(tr.doc, tr.mapping));
      view.dispatch(tr);
      notice.textContent = '';
    } catch (error) {
      notice.textContent = error instanceof Error && !(error instanceof DOMException) ? error.message : 'Could not open the image.';
    } finally {
      pending.delete(target);
    }
  }

  picker.onchange = () => {
    if (picker.files?.length) void insert([...picker.files]);
    picker.value = '';
    view.focus();
  };
  // A new note starts with the title focused. Accept image transfers across
  // the whole sheet, leaving text and in-editor moves to the usual controls.
  const paper = host.closest('article') ?? host;
  function transfer(event: DragEvent | ClipboardEvent) {
    const data = event instanceof DragEvent ? event.dataTransfer : event.clipboardData;
    const images = [...data?.files ?? []].filter(file => file.type.startsWith('image/'));
    if (!images.length) return;
    event.preventDefault();
    const point = event instanceof DragEvent ? view.posAtCoords({left: event.clientX, top: event.clientY}) : null;
    view.focus();
    void insert(images, point?.pos);
  }
  paper.addEventListener('paste', transfer, true);
  paper.addEventListener('dragover', event => {
    if (event.dataTransfer?.types.includes('Files')) event.preventDefault();
  });
  paper.addEventListener('drop', transfer, true);
  return {
    choose: () => picker.click(),
    // Keep imports attached to their original position through local and
    // remote edits while the browser is decoding the bytes.
    map(tr: Transaction) {
      if (!pending.size && tr.docChanged) notice.textContent = '';
      for (const target of pending) {
        target.changed ||= tr.docChanged;
        target.from = tr.mapping.map(target.from, -1);
      }
    },
  };
}
