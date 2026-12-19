import {DOMSerializer} from '@tiptap/pm/model';
import type {Note} from './document.ts';
import {asDocument, schema} from './note-schema.ts';

// Use the same structured renderer as the editor, including its image and link
// policies. A single HTML document can be opened offline or printed to PDF.
export function noteHTML(note: Note) {
  const title = note.title.trim() || 'Untitled note';
  const page = document.implementation.createHTMLDocument(title);
  const charset = page.createElement('meta');
  charset.setAttribute('charset', 'utf-8');
  page.head.prepend(charset);
  const viewport = page.createElement('meta');
  viewport.name = 'viewport';
  viewport.content = 'width=device-width, initial-scale=1';
  const style = page.createElement('style');
  style.textContent = `
    body{margin:auto;max-width:46rem;padding:5vw;font:16px/1.55 system-ui,sans-serif;overflow-wrap:anywhere}
    h1,h2{line-height:1.25}img{max-width:100%;height:auto}
    blockquote{margin-inline:0;border-left:3px solid #bbb;padding-left:1em}
    pre{white-space:pre-wrap;padding:1em;background:#f5f5f5;border-radius:.5em}
    table{border-collapse:collapse;width:100%}th,td{border:1px solid #bbb;padding:.4em;text-align:start}
    :is(th,td)>p{margin:0}[data-task]{display:flex;align-items:baseline;gap:.4em}
    [data-task=true] span{text-decoration:line-through}
  `;
  page.head.append(viewport, style);
  const heading = page.createElement('h1');
  heading.textContent = title;
  page.body.append(heading, DOMSerializer.fromSchema(schema).serializeFragment(asDocument(note.body).content, {document: page}));
  for (const checkbox of page.querySelectorAll('input')) checkbox.disabled = true;
  return '<!doctype html>\n' + page.documentElement.outerHTML;
}

export function exportNote(note: Note) {
  const file = new Blob([noteHTML(note)], {type: 'text/html;charset=utf-8'});
  const link = document.createElement('a');
  link.download = (note.title.trim().replace(/[/\\:]/g, '-').slice(0, 100) || 'Untitled note') + '.html';
  link.href = URL.createObjectURL(file);
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 60_000);
}
