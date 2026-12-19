
export type DiffLine = {kind: 'added' | 'removed' | 'context'; text: string; line: number | undefined} | {kind: 'gap'; text: string};
export type DiffFile = {path: string; lines: DiffLine[]; added: number; removed: number};

const HUNK = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@ ?(.*)$/;
/** A header's file name without git's `a/` or `b/` and the tab and date some tools add. */
const headerPath = (line: string): string => line.slice(4).replace(/\t.*$/, '').replace(/^"(.*)"$/, '$1').replace(/^[ab]\//, '');

/** A diff's files. `path` names a file whose diff has no header of its own. */
export function diffFiles(diff: string, path: string): DiffFile[] {
  const files: DiffFile[] = [];
  let file: DiffFile | undefined, inHunk = false, left = Infinity, right = Infinity, newLine: number | undefined;
  const open = (name: string) => {
    file = {path: name, lines: [], added: 0, removed: 0};
    files.push(file);
    inHunk = false;
  };
  const lines = diff.replace(/\r\n/g, '\n').split('\n');
  if (lines.at(-1) === '') lines.pop();
  for (const [index, line] of lines.entries()) {
    const counted = inHunk && (left > 0 || right > 0);
    if (!counted && line.startsWith('diff --git ')) {
      open(/ b\/(.+)$/.exec(line)?.[1] ?? path);
      continue;
    }
    // A header: `---` followed by `+++`, outside a hunk's counted lines.
    if (!counted && line.startsWith('--- ') && lines[index + 1]?.startsWith('+++ ')) {
      const after = headerPath(lines[index + 1]!), named = after === '/dev/null' ? headerPath(line) : after;
      if (!file || file.lines.length) open(named || path);
      else file.path = named || file.path;
      continue;
    }
    if (!counted && /^(\+\+\+ |Index: |=+$|index |new file mode|deleted file mode|similarity index|rename (from|to) )/.test(line)) continue;
    if (line.startsWith('@@')) {
      if (!file) open(path);
      const hunk = HUNK.exec(line);
      // Every hunk after a file's first stands for the lines between them, left out.
      if (file!.lines.length) file!.lines.push({kind: 'gap', text: hunk?.[5]?.trim() ?? ''});
      inHunk = true;
      newLine = hunk ? Number(hunk[3]) : undefined;
      left = hunk ? Number(hunk[2] ?? 1) : Infinity;
      right = hunk ? Number(hunk[4] ?? 1) : Infinity;
      continue;
    }
    if (!inHunk || line.startsWith('\\')) continue;
    const mark = line[0], words = line.slice(1);
    if (mark === '+') {
      file!.lines.push({kind: 'added', text: words, line: newLine});
      file!.added++;
      right--;
      if (newLine !== undefined) newLine++;
    } else if (mark === '-') {
      // Numbers are the new file's: a removed line has none there.
      file!.lines.push({kind: 'removed', text: words, line: undefined});
      file!.removed++;
      left--;
    } else {
      file!.lines.push({kind: 'context', text: mark === ' ' ? words : line, line: newLine});
      left--;
      right--;
      if (newLine !== undefined) newLine++;
    }
  }
  return files;
}
