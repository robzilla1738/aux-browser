// The memory tools' page helpers (tools.md, the memory row; Aux's own wording): a path inside the memory folder, a line
// range of a page, exact edits, and a folder's page list.
import {readdir, stat} from 'node:fs/promises';
import path from 'node:path';
import {sections} from '../../../../vendor/aux-daemon/memory/pages.mjs';

const READ_LINES = 2000;

/** A path relative to the memory folder (`memory/` and `./` dropped), refusing one that leaves it. */
export function toMemoryRelative(root: string, given: string): string {
  const trimmed = given.trim().replaceAll('\\', '/');
  const absolute = path.isAbsolute(trimmed) ? trimmed : path.join(root, trimmed.replace(/^(?:\.\/)+/, '').replace(/^memory\//, ''));
  const relative = path.relative(root, path.resolve(absolute)).split(path.sep).join('/');
  if (relative === '..' || relative.startsWith('../') || path.isAbsolute(relative)) throw new Error(`Not inside memory: ${given}`);
  return relative;
}

/** Lines `offset` (from 1) onward, at most `limit`, numbered as the file is (as `memory_search` numbers them), with a note
 * when more follows; the lines in `hidden` (the page's History) are counted but not shown, and a range of nothing else says so. */
export function sliceLines(body: string, offset = 1, limit = READ_LINES, hidden: ReadonlySet<number> = new Set()): string {
  const lines = body.split('\n'), from = Math.max(1, offset), to = Math.min(lines.length, from - 1 + limit);
  const range = lines.slice(from - 1, to), shown = range.filter((_, index) => !hidden.has(from + index)), part = shown.join('\n');
  const more = to < lines.length ? ` Continue with offset ${to + 1}.` : '';
  if (shown.length < range.length && !part.trim()) return `[Lines ${from}–${to} of ${lines.length} are the page's History: read them with history true.${more}]`;
  return more ? `${part}\n\n[Lines ${from}–${to} of ${lines.length}.${more}]` : part;
}

/** The lines of a page's `## History` sections, numbered from 1 as the file is: the evidence a read leaves out unless asked. */
export function historyLines(body: string): Set<number> {
  const lineOf = (index: number) => body.slice(0, index).split('\n').length, lines = new Set<number>();
  for (const {name, start, end} of sections(body)) {
    if (name.toLowerCase() !== 'history') continue;
    // A section ends where the next heading begins, or with the page.
    const last = end === body.length ? lineOf(end) : lineOf(end) - 1;
    for (let line = lineOf(start); line <= last; line++) lines.add(line);
  }
  return lines;
}

/** Each edit's `oldText` must appear exactly once; it is replaced by its `newText`. */
export function applyMemoryEdits(current: string, edits: readonly {oldText: string; newText: string}[]): string {
  let next = current;
  for (const {oldText, newText} of edits) {
    const at = next.indexOf(oldText);
    if (!oldText || at < 0) throw new Error(`Not found in the page: ${oldText.slice(0, 80)}`);
    if (next.indexOf(oldText, at + 1) >= 0) throw new Error(`Found more than once in the page: ${oldText.slice(0, 80)}`);
    next = next.slice(0, at) + newText + next.slice(at + oldText.length);
  }
  return next;
}

/** The Markdown pages under `folder`, each with its size and last change. */
export async function listPages(folder: string, relative: string): Promise<string> {
  const found: string[] = [];
  const walk = async (directory: string, prefix: string): Promise<void> => {
    for (const entry of (await readdir(directory, {withFileTypes: true}).catch(() => [])).sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.name.startsWith('.')) continue;
      const at = path.join(directory, entry.name), name = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) await walk(at, name);
      else if (entry.name.endsWith('.md')) {
        const info = await stat(at);
        found.push(`${name} (${info.size} bytes, ${info.mtime.toISOString().slice(0, 10)})`);
      }
    }
  };
  await walk(folder, relative.replace(/\/$/, ''));
  return found.join('\n') || `No memory pages under ${relative || '/'}.`;
}
