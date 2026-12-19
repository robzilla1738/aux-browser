// The persistent form is structured ProseMirror content. The worker edits data,
// never HTML or a page's selection, and doesn't need to load the editor.
export type Mark = {type: string; attrs?: Record<string, unknown>};
export type Block = {type: string; text?: string; content?: Block[]; marks?: Mark[]; attrs?: Record<string, unknown>};
export type Note = {title: string; body: Block[]; revision: number};
export type Edit = {action: 'append' | 'replace'; text: string; find?: string; revision?: number};
export const emptyNote = (): Note => ({title: '', body: [{type: 'paragraph'}], revision: 0});
export const uuid = (id: unknown): id is string => typeof id === 'string' && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id);
export const safeLink = (url: unknown): url is string => typeof url === 'string' && URL.canParse(url) && ['https:', 'http:'].includes(new URL(url).protocol);

export const imageTypes = ['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/avif', 'image/bmp'];

export function embeddedImage(source: unknown): source is string {
  if (typeof source !== 'string') return false;
  const comma = source.indexOf(',');
  const header = source.slice(0, comma);
  return comma > 0 && comma + 1 < source.length && imageTypes.some(type => header === `data:${type};base64`);
}

const equal = (a: unknown, b: unknown) => a === b || JSON.stringify(a) === JSON.stringify(b);

// ProseMirror requires an uninterrupted run of identical marks to occupy one node.
function joinSpans(blocks: Block[]) {
  const joined: Block[] = [];
  for (const block of blocks) {
    const previous = joined.at(-1);
    if (previous?.text && block.text && equal(previous.marks, block.marks)) {
      joined[joined.length - 1] = {...previous, text: previous.text + block.text};
    } else joined.push(block);
  }
  return joined;
}

function inline(value: string) {
  const parts: Block[] = [];
  let start = 0;
  for (const match of value.matchAll(/\*\*([^*]+)\*\*|\*([^*]+)\*|\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g)) {
    if (match.index > start) parts.push({type: 'text', text: value.slice(start, match.index)});
    const mark: Mark = match[1] ? {type: 'strong'} : match[2] ? {type: 'em'} : {type: 'link', attrs: {href: match[4]}};
    if (match[4] && !safeLink(match[4])) parts.push({type: 'text', text: match[0]});
    else parts.push({type: 'text', marks: [mark], text: (match[1] ?? match[2] ?? match[3])!});
    start = match.index + match[0].length;
  }
  if (start < value.length) parts.push({type: 'text', text: value.slice(start)});
  return joinSpans(parts);
}

function tableCells(line: string) {
  const row = line.trim();
  if (!row.includes('|')) return [];
  return row.replace(/^\||\|$/g, '').split(/(?<!\\)\|/).map(cell => cell.trim().replaceAll('\\|', '|'));
}

function tableRow(cells: string[], type: 'table_header' | 'table_cell'): Block {
  return {type: 'table_row', content: cells.map(cell => ({
    type, attrs: {colspan: 1, rowspan: 1, colwidth: null},
    content: [{type: 'paragraph', ...(cell && {content: inline(cell)})}],
  }))};
}

/** The Markdown subset the note tool advertises. Unknown markup stays literal. */
export function noteBlocks(text: string): Block[] {
  const blocks: Block[] = [];
  const lines = text.split(/\r?\n/);
  let list: Block | undefined;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const task = /^\s*(?:[-+*] )?\[([ xX])\]\s+(.*)$/.exec(line);
    const item = !task && /^\s*([-+*]|\d+[.)])\s+(.+)$/.exec(line);
    if (item) {
      const type = item[1]!.length === 1 ? 'bullet_list' : 'ordered_list';
      if (list?.type !== type) {
        list = {type, ...(type === 'ordered_list' ? {attrs: {order: 1}} : {}), content: []};
        blocks.push(list);
      }
      list.content!.push({type: 'list_item', content: [{type: 'paragraph', content: inline(item[2]!)}]});
      continue;
    }
    list = undefined;
    if (!line.trim()) continue;
    if (task) {
      blocks.push({type: 'task', attrs: {checked: task[1] !== ' '}, content: inline(task[2]!)});
      continue;
    }
    if (line.startsWith('```')) {
      const end = lines.indexOf('```', i + 1);
      if (end > i) {
        const code = lines.slice(i + 1, end).join('\n');
        blocks.push({type: 'code_block', ...(code && {content: [{type: 'text', text: code}]})});
        i = end;
        continue;
      }
    }
    if (line.startsWith('> ')) {
      blocks.push({type: 'quote', content: inline(line.slice(2))});
      continue;
    }
    if (line.trim() === '---') {
      blocks.push({type: 'divider'});
      continue;
    }
    const image = /^!\[([^\]]*)\]\((.+)\)$/.exec(line);
    if (image && embeddedImage(image[2])) {
      blocks.push({type: 'image', attrs: {src: image[2], alt: image[1] || 'Image'}});
      continue;
    }
    const header = tableCells(line);
    if (header.length) {
      const separator = tableCells(lines[i + 1] ?? '');
      if (header.length === separator.length && separator.every(cell => /^:?-+:?$/.test(cell))) {
        const content = [tableRow(header, 'table_header')];
        i++;
        for (;;) {
          const cells = tableCells(lines[i + 1] ?? '');
          if (cells.length !== header.length) break;
          content.push(tableRow(cells, 'table_cell'));
          i++;
        }
        blocks.push({type: 'table', content});
        continue;
      }
    }
    const heading = /^#{1,6}\s+(.+)$/.exec(line);
    blocks.push({type: heading ? 'heading' : 'paragraph', content: inline(heading?.[1] ?? line)});
  }
  return blocks;
}

export function noteText(blocks: Block[]): string {
  const render = (block: Block): string => {
    if (block.type === 'text') {
      const link = block.marks?.find(mark => mark.type === 'link')?.attrs?.href;
      return link ? `[${block.text}](${link})` : block.text ?? '';
    }
    if (block.type === 'hard_break') return '\n';
    const lines = block.content?.map(render) ?? [];
    if (block.type === 'task') return (block.attrs?.checked ? '- [x] ' : '- [ ] ') + lines.join('');
    if (block.type === 'quote') return '> ' + lines.join('');
    if (block.type === 'code_block') return '```\n' + lines.join('') + '\n```';
    if (block.type === 'divider') return '---';
    if (block.type === 'image') return '[Image: ' + (block.attrs?.alt || 'Image') + ']';
    if (block.type === 'heading') return '## ' + lines.join('');
    if (block.type === 'bullet_list') return lines.map(line => '- ' + line).join('\n');
    if (block.type === 'ordered_list') return lines.map((line, index) => `${index + 1}. ${line}`).join('\n');
    if (block.type === 'table_row') return lines.join('\t');
    return lines.join(block.type === 'paragraph' ? '' : '\n');
  };
  return blocks.map(render).join('\n');
}

export function editNote(note: Note, edit: Edit): Note {
  if (typeof edit.text !== 'string' || !edit.text.trim()) throw new Error('Supply the text to add.');
  if (edit.action === 'append') {
    const empty = note.body.length === 1 && note.body[0]?.type === 'paragraph' && !note.body[0]?.content?.length;
    return {...note, body: [...(empty ? [] : note.body), ...noteBlocks(edit.text)]};
  }
  if (edit.action !== 'replace' || typeof edit.find !== 'string' || !edit.find) throw new Error('Supply the exact text to replace.');
  if (note.revision !== edit.revision) throw new Error('The note has changed. Read it again before revising it.');
  const find = edit.find;
  let matches = 0;
  const replace = (block: Block): Block => {
    if (block.content) return {...block, content: block.content.map(replace)};
    if (!block.text?.includes(find)) return block;
    const at = block.text.indexOf(find);
    matches += block.text.lastIndexOf(find) === at ? 1 : 2;
    return {...block, text: block.text.slice(0, at) + edit.text + block.text.slice(at + find.length)};
  };
  const body = note.body.map(replace);
  if (matches !== 1) throw new Error('Choose one unique text passage with the same formatting. Read the note again for current text.');
  return {...note, body};
}

/** One contiguous edit, using complete blocks first and characters for inline text. */
function change<T>(base: T[], next: T[]) {
  let from = 0, tail = 0;
  while (from < Math.min(base.length, next.length) && equal(base[from], next[from])) from++;
  while (tail < Math.min(base.length, next.length) - from && equal(base.at(-tail - 1), next.at(-tail - 1))) tail++;
  return {from, to: base.length - tail, insert: next.slice(from, next.length - tail)};
}

function combine<T>(base: T[], mine: T[], theirs: T[]): T[] | undefined {
  const a = change(base, mine), b = change(base, theirs);
  const [first, last] = a.to <= b.from ? [a, b] : [b, a];
  if (first.to > last.from) return undefined;
  return [...base.slice(0, first.from), ...first.insert, ...base.slice(first.to, last.from), ...last.insert, ...base.slice(last.to)];
}

/** Two editors may commit against the same revision. Merge distinct edits.
 * If they replace the same passage, keep both versions of just that passage. */
export function mergeNote(base: Note, local: Note, saved: Note): {note: Note; conflict: boolean} {
  let conflict = false;
  function mergeBlocks(before: Block[], mine: Block[], theirs: Block[], nested = false): Block[] | undefined {
    if (equal(before, mine)) return theirs;
    if (equal(before, theirs) || equal(mine, theirs)) return mine;
    const merged = combine(before, mine, theirs);
    if (merged?.length) return joinSpans(merged);
    const a = change(before, mine), b = change(before, theirs);
    if (a.from === b.from && a.to === b.to && a.to === a.from + 1 && a.insert.length === 1 && b.insert.length === 1) {
      const {text, content, ...style} = before[a.from]!;
      const {text: x, content: left, ...leftStyle} = a.insert[0]!;
      const {text: y, content: right, ...rightStyle} = b.insert[0]!;
      if (equal(style, leftStyle) && equal(style, rightStyle)) {
        const chars = text && x && y ? combine([...text], [...x], [...y]) : undefined;
        const children = content && left && right ? mergeBlocks(content, left, right, true) : undefined;
        const next = chars?.length ? {...style, text: chars.join('')} : children ? {...style, content: children} : undefined;
        if (next) return [...before.slice(0, a.from), next, ...before.slice(a.to)];
      }
    }
    // Keep conflicts as sibling top-level blocks. Duplicating a text node
    // or a table cell in place could invalidate the entire stored document.
    if (nested) return undefined;
    conflict = true;
    const start = Math.min(a.from, b.from), end = Math.max(a.to, b.to);
    return [...before.slice(0, start), ...a.insert, ...b.insert, ...before.slice(end)];
  }
  const body = mergeBlocks(base.body, local.body, saved.body)!;
  const title = local.title === base.title ? saved.title : local.title;
  if (title !== saved.title && saved.title !== base.title && saved.title) {
    conflict = true;
    body.unshift({type: 'heading', content: [{type: 'text', text: saved.title}]});
  }
  return {note: {title, body: body.length ? body : emptyNote().body, revision: saved.revision}, conflict};
}
