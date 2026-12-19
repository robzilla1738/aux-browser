import {Schema} from '@tiptap/pm/model';
import {bulletList, listItem, orderedList} from '@tiptap/pm/schema-list';
import {tableNodes} from '@tiptap/pm/tables';
import {embeddedImage, safeLink, type Block} from './document.ts';

export const schema = new Schema({
  nodes: {
    doc: {content: 'block+'},
    paragraph: {content: 'inline*', group: 'block', parseDOM: [{tag: 'p'}], toDOM: () => ['p', 0]},
    heading: {content: 'inline*', group: 'block', defining: true, parseDOM: [{tag: 'h1'}, {tag: 'h2'}, {tag: 'h3'}], toDOM: () => ['h2', 0]},
    text: {group: 'inline'},
    hard_break: {inline: true, group: 'inline', selectable: false, parseDOM: [{tag: 'br'}], toDOM: () => ['br']},
    task: {
      group: 'block', content: 'inline*', attrs: {checked: {default: false, validate: 'boolean'}},
      parseDOM: [{tag: 'div[data-task]:has(> span)', contentElement: 'span', getAttrs: node => ({checked: node.dataset.task === 'true'})}],
      toDOM: node => ['div', {'data-task': String(node.attrs.checked)},
        ['input', {type: 'checkbox', contenteditable: 'false', 'aria-label': 'Mark task complete', checked: node.attrs.checked ? '' : null}],
        ['span', 0]],
    },
    quote: {group: 'block', content: 'inline*', defining: true, parseDOM: [{tag: 'blockquote'}], toDOM: () => ['blockquote', 0]},
    code_block: {
      group: 'block', content: 'text*', marks: '', code: true, defining: true,
      parseDOM: [{tag: 'pre', preserveWhitespace: 'full'}], toDOM: () => ['pre', ['code', 0]],
    },
    divider: {group: 'block', parseDOM: [{tag: 'hr'}], toDOM: () => ['hr']},
    image: {
      group: 'block', draggable: true, attrs: {src: {validate: 'string'}, alt: {default: '', validate: 'string'}},
      parseDOM: [{tag: 'img[src]', getAttrs: node => {
        const src = node.getAttribute('src');
        return embeddedImage(src) ? {src, alt: node.getAttribute('alt') || 'Image'} : false;
      }}],
      toDOM: node => ['img', {src: embeddedImage(node.attrs.src) ? node.attrs.src : null, alt: node.attrs.alt}],
    },
    bullet_list: {...bulletList, group: 'block', content: 'list_item+'},
    ordered_list: {...orderedList, group: 'block', content: 'list_item+'},
    list_item: {...listItem, content: 'paragraph block*'},
    ...tableNodes({tableGroup: 'block', cellContent: 'block+', cellAttributes: {}}),
  },
  marks: {
    strong: {parseDOM: [{tag: 'strong'}, {tag: 'b'}, {style: 'font-weight=bold'}], toDOM: () => ['strong', 0]},
    em: {parseDOM: [{tag: 'em'}, {tag: 'i'}, {style: 'font-style=italic'}], toDOM: () => ['em', 0]},
    link: {attrs: {href: {}}, inclusive: false,
      parseDOM: [{tag: 'a[href]', getAttrs: node => safeLink(node.getAttribute('href')) ? {href: node.getAttribute('href')} : false}],
      toDOM: mark => ['a', {href: safeLink(mark.attrs.href) ? mark.attrs.href : null, rel: 'noopener noreferrer', target: '_blank'}, 0]},
  },
});

export function asDocument(blocks: Block[]) {
  const doc = schema.nodeFromJSON({type: 'doc', content: blocks});
  doc.check();
  return doc;
}
