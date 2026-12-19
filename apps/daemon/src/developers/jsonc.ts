// JSON with comments and trailing commas (the config files of Cursor, Gemini and OpenCode), read and changed in place: an
// edit touches only the member it adds or removes, so the person's comments, key order, spacing and other members stay
// exactly as they were.

/** Where a value sits in the text, `[start, end)`; an object's members also keep where each key starts and where the comma
 * after them is. */
type Member = Span & {keyStart: number; comma?: number};
type Span = {start: number; end: number; value: unknown; members?: Map<string, Member>};

const syntax = (text: string, at: number) => new SyntaxError(`Unexpected ${at < text.length ? JSON.stringify(text[at]) : 'end'} at ${at}`);

function scan(text: string): Span {
  let at = 0;
  const space = () => {
    for (;;) {
      while (/\s/.test(text[at] ?? '')) at++;
      if (text.startsWith('//', at)) at = text.indexOf('\n', at) < 0 ? text.length : text.indexOf('\n', at);
      else if (text.startsWith('/*', at)) {
        const end = text.indexOf('*/', at + 2);
        if (end < 0) throw syntax(text, text.length);
        at = end + 2;
      } else return;
    }
  };
  const string = () => {
    const start = at++;
    while (text[at] !== '"') {
      if (at >= text.length) throw syntax(text, at);
      at += text[at] === '\\' ? 2 : 1;
    }
    return JSON.parse(text.slice(start, ++at)) as string;
  };
  const value = (): Span => {
    space();
    const start = at;
    if (text[at] === '{' || text[at] === '[') {
      const isObject = text[at++] === '{', close = isObject ? '}' : ']';
      const members = new Map<string, Member>(), items: unknown[] = [];
      for (space(); text[at] !== close; space()) {
        let member: Member | undefined;
        if (isObject) {
          if (text[at] !== '"') throw syntax(text, at);
          const keyStart = at, key = string();
          space();
          if (text[at++] !== ':') throw syntax(text, at - 1);
          members.set(key, member = {...value(), keyStart});
        } else items.push(value().value);
        space();
        if (text[at] === ',') {
          if (member) member.comma = at;
          at++;
        } else if (text[at] !== close) throw syntax(text, at);
      }
      at++;
      return isObject ? {start, end: at, members, value: Object.fromEntries([...members].map(([key, member]) => [key, member.value]))} : {start, end: at, value: items};
    }
    if (text[at] === '"') return {start, value: string(), end: at};
    const literal = /^(?:true|false|null|-?\d[\d.eE+-]*)/.exec(text.slice(at))?.[0];
    if (!literal) throw syntax(text, at);
    at += literal.length;
    return {start, end: at, value: JSON.parse(literal)};
  };
  const root = value();
  space();
  if (at < text.length) throw syntax(text, at);
  return root;
}

/** The value a JSONC text holds; an empty text holds nothing. */
export const parseJsonc = (text: string): unknown => (text.trim() ? scan(text).value : undefined);

/** The object at `keys` and its Span, or the deepest object on the way there and how many keys it got through. */
function walk(root: Span, keys: readonly string[]) {
  let node = root, depth = 0;
  for (; depth < keys.length; depth++) {
    const next = node.members?.get(keys[depth]!);
    if (!next?.members) break;
    node = next;
  }
  return {node, depth};
}

const lineIndent = (text: string, at: number) => /^[ \t]*/.exec(text.slice(text.lastIndexOf('\n', at - 1) + 1))![0];

/** `text` with `value` at `keys` (the objects on the way made where missing), written in the file's own indentation. A
 * value already there is replaced in place. */
export function setJsonc(text: string, keys: readonly string[], value: unknown): string {
  const nest = (from: number) => keys.slice(from + 1).reduceRight<unknown>((inner, key) => ({[key]: inner}), value);
  if (!text.trim()) return `${JSON.stringify({[keys[0]!]: nest(0)}, null, 2)}\n`;
  const root = scan(text);
  if (!root.members) throw new Error('The file does not hold a JSON object.');
  const {node, depth} = walk(root, keys.slice(0, -1));
  const existing = depth === keys.length - 1 ? node.members!.get(keys.at(-1)!) : undefined;
  if (depth < keys.length - 1 && node.members!.has(keys[depth]!)) throw new Error(`“${keys.slice(0, depth + 1).join('.')}” is not an object.`);
  const outer = lineIndent(text, node.start), members = [...node.members!.values()];
  const indent = members.length ? lineIndent(text, members[0]!.keyStart) : `${outer}  `, unit = indent.slice(outer.length) || '  ';
  const written = (inner: unknown) => JSON.stringify(inner, null, unit).replaceAll('\n', `\n${indent}`);
  if (existing) return text.slice(0, existing.start) + written(value) + text.slice(existing.end);
  const member = `${JSON.stringify(keys[depth])}: ${written(nest(depth))}`;
  const last = members.at(-1);
  if (!last) return `${text.slice(0, node.start + 1)}\n${indent}${member}\n${outer}${text.slice(node.end - 1)}`;
  // On its own line after the last member, past a comment that ends that member's line, keeping a trailing comma the file uses.
  const anchor = last.comma === undefined ? last.end : last.comma + 1, newline = text.indexOf('\n', anchor);
  const at = newline >= 0 && /^[ \t]*(?:\/\/.*|\/\*.*\*\/[ \t]*)?\r?$/.test(text.slice(anchor, newline)) ? newline : anchor;
  return last.comma === undefined ? `${text.slice(0, last.end)},${text.slice(last.end, at)}\n${indent}${member}${text.slice(at)}`
    : `${text.slice(0, at)}\n${indent}${member},${text.slice(at)}`;
}

/** `text` without the member at `keys`, with its comma and its own line; unchanged when there is none. */
export function removeJsonc(text: string, keys: readonly string[]): string {
  if (!text.trim()) return text;
  const {node, depth} = walk(scan(text), keys.slice(0, -1));
  const members = depth === keys.length - 1 && node.members ? [...node.members] : [], index = members.findIndex(([key]) => key === keys.at(-1));
  if (index < 0) return text;
  const member = members[index]![1], previous = members[index - 1]?.[1];
  // Its whole line when it has the line to itself, else just itself; the last member takes the comma before it instead.
  const lineStart = text.lastIndexOf('\n', member.keyStart - 1) + 1, ownLine = /^[ \t]*$/.test(text.slice(lineStart, member.keyStart));
  let end = member.comma === undefined ? member.end : member.comma + 1;
  if (ownLine) end += /^[ \t]*(\r?\n)?/.exec(text.slice(end))![0].length;
  const cut = member.comma === undefined && previous?.comma !== undefined ? previous.comma : -1;
  const kept = (cut < 0 ? text.slice(0, ownLine ? lineStart : member.keyStart) : text.slice(0, cut) + text.slice(cut + 1, ownLine ? lineStart : member.keyStart)) + text.slice(end);
  // An object left with only space in it is written `{}`.
  const open = node.start + 1, blank = /^\s*\}/.exec(kept.slice(open))?.[0];
  return blank ? kept.slice(0, open) + kept.slice(open + blank.length - 1) : kept;
}
