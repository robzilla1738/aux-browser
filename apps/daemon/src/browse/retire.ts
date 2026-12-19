
export const RETIRED = (lines: number) => `[Aux] An earlier snapshot of this page was here (${lines} lines). A newer one follows; read that one.`;
const TITLE = /^- title: .* \[tab=([a-z0-9]{1,4})\]( part)?$/;
const TREE_LINE = /^(\s*- |\s+\S|…$)/;
/** Roles only a full read shows; a snapshot without any reads as interactive-only. */
const CONTENT_ROLES = /^\s*- (text|heading|paragraph|listitem|cell|img|code|blockquote)\b/;

interface Found {at: number; start: number; end: number; titleLine: string; page: string; kind: 'full' | 'interactive' | 'part'; lines: number}
type Part = {type: string; text?: string};
type Message = {role?: string; content?: unknown};

/** The printed snapshots in one text, with their notes (a block: notes, the title line, then tree lines). */
export function findSnapshots(text: string, base = 0): Found[] {
  const lines = text.split('\n'), found: Found[] = [];
  let offset = 0;
  const starts: number[] = [];
  for (const line of lines) {
    starts.push(offset);
    offset += line.length + 1;
  }
  for (let index = 0; index < lines.length; index++) {
    const match = TITLE.exec(lines[index]!);
    if (!match) continue;
    let first = index;
    while (first > 0 && lines[first - 1]!.startsWith('# note:')) first--;
    let last = index;
    while (last + 1 < lines.length && TREE_LINE.test(lines[last + 1]!)) last++;
    const tree = lines.slice(index + 1, last + 1);
    const kind = match[2] ? 'part' : tree.some(line => CONTENT_ROLES.test(line)) ? 'full' : 'interactive';
    found.push({at: base + starts[first]!, start: starts[first]!, end: starts[last]! + lines[last]!.length, titleLine: lines[index]!, page: lines[index]!.replace(/ part$/, ''), kind, lines: last - first + 1});
    index = last;
  }
  return found;
}

const covers = (later: Found, earlier: Found) => later.page === earlier.page && (later.kind === 'full' || (later.kind === 'interactive' && earlier.kind === 'interactive'));

/** The messages with covered snapshots retired. Text parts of user, tool-result and assistant messages are read in order. */
export function retireSnapshots<M extends Message>(messages: readonly M[]): M[] {
  try {
    // Every snapshot, by message and part, at its offset in the whole conversation's text.
    const all: (Found & {message: number; part: number})[] = [];
    let base = 0;
    messages.forEach((message, messageIndex) => {
      const parts = typeof message.content === 'string' ? [{type: 'text', text: message.content}] : Array.isArray(message.content) ? message.content as Part[] : [];
      parts.forEach((part, partIndex) => {
        if (part.type !== 'text' || typeof part.text !== 'string') return;
        for (const found of findSnapshots(part.text, base)) all.push({...found, message: messageIndex, part: partIndex});
        base += part.text.length + 1;
      });
    });
    // Retired: a later snapshot covers it, and comes no further on than the old one's own length.
    const retired = all.filter((earlier, index) => all.slice(index + 1).some(later => covers(later, earlier) && later.at - (earlier.at + earlier.end - earlier.start) <= earlier.end - earlier.start));
    if (!retired.length) return [...messages];
    const out = [...messages];
    for (const messageIndex of new Set(retired.map(found => found.message))) {
      const message = messages[messageIndex]!, mine = retired.filter(found => found.message === messageIndex);
      const rewrite = (text: string, partIndex: number) => mine.filter(found => found.part === partIndex).sort((a, b) => b.start - a.start)
        .reduce((current, found) => `${current.slice(0, found.start)}${found.titleLine}\n${RETIRED(found.lines)}${current.slice(found.end)}`, text);
      out[messageIndex] = typeof message.content === 'string' ? {...message, content: rewrite(message.content, 0)}
        : {...message, content: (message.content as Part[]).map((part, partIndex) => part.type === 'text' && typeof part.text === 'string' ? {...part, text: rewrite(part.text, partIndex)} : part)};
    }
    return out;
  } catch {
    return [...messages];
  }
}
