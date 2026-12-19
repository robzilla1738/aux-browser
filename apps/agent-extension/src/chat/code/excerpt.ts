export const SOURCE_EXCERPT_MIME = 'text/x-aux-source-excerpt';
type Excerpt = {kind: 'code' | 'terminal'; source: string; context: string; first: number; last: number; body: string};

export function parseSourceExcerpt(text: string): Excerpt | undefined {
  const split = text.indexOf('\n\n');
  if (split < 0 || split > 8192) return;
  const [name, version, lines] = text.slice(0, split).split('\n');
  const code = name?.startsWith('File: ');
  const range = /^(?:Lines|Scrollback rows): ([1-9][0-9]*)-([1-9][0-9]*)$/.exec((code || lines ? lines : version) ?? '');
  if (!range) return;
  const first = Number(range[1]), last = Number(range[2]);
  if (!Number.isSafeInteger(first) || !Number.isSafeInteger(last) || last < first) return;
  const body = text.slice(split + 2);
  const decode = (raw: string) => {
    try {
      const value: unknown = JSON.parse(raw);
      return typeof value === 'string' && value ? value : undefined;
    } catch {
      return undefined;
    }
  };
  if (code && name && version?.startsWith('Version: ')) {
    const source = decode(name.slice(6));
    if (source && body.split('\n').length === last - first + 1)
      return {kind: 'code', source, context: version.slice(9), first, last, body};
  }
  if (name && /^Terminal: [1-9][0-9]*$/.test(name)) {
    const context = version?.startsWith('Working directory: ') ? decode(version.slice(19)) : '';
    if (context !== undefined) return {kind: 'terminal', source: name.slice(10), context, first, last, body};
  }
}

type Lines = {first: number; last: number};

export function lineRange(start: number, end: number, count: number): Lines | undefined {
  const first = Math.min(start, end), last = Math.max(start, end);
  if (!Number.isSafeInteger(first) || !Number.isSafeInteger(last) || first < 1 || last > count) return undefined;
  return {first, last};
}

export function codeExcerpt({path, revision, lines, range}: {path: string; revision: string; lines: readonly string[]; range: Lines}) {
  const {first, last} = range;
  const name = `${path.split('/').at(-1) || 'code'}-L${first}-L${last}.txt`;
  const body = [`File: ${JSON.stringify(path)}`, `Version: ${revision}`, `Lines: ${first}-${last}`, '', ...lines.slice(first - 1, last)].join('\n');
  return new File([body], name, {type: SOURCE_EXCERPT_MIME});
}

export function terminalExcerpt({terminal, folder, range, text}: {terminal: number; folder: string | undefined; range: Lines; text: string}) {
  const {first, last} = range;
  const name = `terminal-${terminal}-rows-${first}-${last}.txt`;
  const body = [`Terminal: ${terminal}`, ...(folder ? [`Working directory: ${JSON.stringify(folder)}`] : []), `Scrollback rows: ${first}-${last}`, '', text].join('\n');
  return new File([body], name, {type: SOURCE_EXCERPT_MIME});
}
