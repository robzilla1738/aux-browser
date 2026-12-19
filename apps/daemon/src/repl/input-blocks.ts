/* See THIRD_PARTY.md for applicable source credits. */

export interface ParsedInputBlocks {
  /** Transformed JS source with `@input` heredoc blocks replaced by blank lines (identical line count). */
  code: string;
  /** Extracted raw string payloads keyed by input name. */
  inputs: Record<string, string>;
  /** Number of `@input` blocks extracted. */
  count: number;
}

const INPUT_HEADER_RE = /^\s*\/\/\s*@input:\s*([A-Za-z_$][\w$]*)\s+<<(-?)(['"]?)([A-Za-z0-9_.-]+)\3\s*$/;

/** Parses `// @input: name <<'END' ... END` heredoc blocks out of `source`, preserving exact line numbers. */
export function parseInputBlocks(source: string): ParsedInputBlocks {
  if (!source.includes('@input:')) {
    return {code: source, inputs: {}, count: 0};
  }
  const hasCrlf = source.includes('\r\n');
  const lines = source.split(/\r?\n/);
  const outLines: string[] = [];
  const inputs: Record<string, string> = {};
  let count = 0;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const match = INPUT_HEADER_RE.exec(line);
    if (!match) {
      outLines.push(line);
      continue;
    }

    const name = match[1]!;
    const stripTabs = match[2] === '-';
    const delimiter = match[4]!;
    if (Object.hasOwn(inputs, name)) {
      throw new SyntaxError(`Duplicate @input block "${name}" at line ${i + 1}.`);
    }

    const startLine = i + 1;
    outLines.push(''); // Preserve header line number.
    const bodyLines: string[] = [];
    let closed = false;

    for (i++; i < lines.length; i++) {
      const candidate = lines[i]!;
      outLines.push(''); // Preserve body / terminator line number.
      const compare = stripTabs ? candidate.replace(/^\t+/, '') : candidate;
      if (compare === delimiter) {
        closed = true;
        break;
      }
      bodyLines.push(stripTabs ? candidate.replace(/^\t+/, '') : candidate);
    }

    if (!closed) {
      throw new SyntaxError(`Unterminated @input block "${name}" (expected delimiter "${delimiter}") started at line ${startLine}.`);
    }

    inputs[name] = bodyLines.join(hasCrlf ? '\r\n' : '\n');
    count++;
  }

  return {
    code: outLines.join('\n'),
    inputs,
    count,
  };
}
