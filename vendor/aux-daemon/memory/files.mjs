/** Reading the memory folder: every Markdown page under it, and who each page is about. The memory
 * helper, the history snapshot and these all skip dot names, so the index's own files stay out. */
import {readFile, readdir, stat} from 'node:fs/promises';
import path from 'node:path';
import {isArchived, isSubjectPage, subjectOf} from './pages.mjs';

/** A page larger than this is not memory anyone curates (the helper's own limit is 16 MiB). */
const MAX_PAGE_BYTES = 1 << 20;

async function walk(root, relative, visit) {
  const entries = await readdir(path.join(root, relative), {withFileTypes: true}).catch(() => []);
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue;
    const page = relative ? `${relative}/${entry.name}` : entry.name;
    if (entry.isDirectory()) await walk(root, page, visit);
    else if (entry.isFile() && entry.name.endsWith('.md')) await visit(page);
  }
}

/** Memory-relative path → text, for every page `keep(page)` accepts. */
export async function readPages(root, keep = () => true) {
  const pages = new Map();
  await walk(root, '', async page => {
    if (!keep(page)) return;
    const file = path.join(root, page), info = await stat(file).catch(() => null);
    if (!info || info.size > MAX_PAGE_BYTES) return;
    const text = await readFile(file, 'utf8').catch(() => null);
    if (text !== null) pages.set(page, text);
  });
  return pages;
}

const cache = new Map();
/** How long a folder's subjects are trusted without another look. */
const FRESH_MS = 30_000;

/** The subject pages' titles and other names (`subjectOf`), read at most every 30 seconds per folder. */
export async function subjects(root) {
  const held = cache.get(root);
  if (held && Date.now() - held.at < FRESH_MS) return held.subjects;
  const found = [];
  await walk(root, '', async page => {
    if (!isSubjectPage(page) || isArchived(page)) return;
    // Frontmatter and the first heading sit at the top; the rest of a long page isn't needed.
    const text = await readFile(path.join(root, page), 'utf8').catch(() => '');
    found.push(subjectOf(page, text.slice(0, 4096)));
  });
  cache.set(root, {at: Date.now(), subjects: found});
  return found;
}

/** A write changed the folder: the next search reads its subjects again. */
export const forgetSubjects = root => { cache.delete(root); };
