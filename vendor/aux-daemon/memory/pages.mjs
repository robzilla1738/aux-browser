/** Memory pages as text: where a page sits, its frontmatter, its sections and its size. Pure: no
 * file access, so recall, extraction and curation share one reading of a page. */

/** The briefing pages every chat's prompt loads (the supplied "L1"), relative to the memory folder. */
export const BRIEFINGS = Object.freeze(['USER.md', 'MEMORY.md']);
export const BRIEFING_BUDGET = 24_000;
export const ARCHIVE_DIR = 'archive';
/** A section the user vouched for. Background writers never change a line under it. */
export const CONFIRMED = 'Confirmed';

export const isEpisodic = page => page.startsWith('episodic/');
export const isArchived = page => page.startsWith(`${ARCHIVE_DIR}/`);
export const isBriefing = page => BRIEFINGS.includes(page);
/** A subject page curation may rewrite: not a daily log, a briefing, the filing rules, an archived
 * page or a routine's own notes; nor, seen from the home folder, anything under `spaces/`, which is
 * another Space's memory (memory/spaces.mjs). */
export const isSubjectPage = page => !isEpisodic(page) && !isArchived(page) && !isBriefing(page) && page !== 'TAXONOMY.md' && !page.startsWith('routines/') && !page.startsWith('spaces/');

/** A rough token count: four characters a token, which is what the budgets here are sized by. */
export const tokensOf = text => Math.ceil(String(text ?? '').length / 4);

const unquote = value => value.replace(/^(["'])(.*)\1$/, '$2').trim();
const listOf = value => value.replace(/^\[|\]$/g, '').split(',').map(unquote).filter(Boolean);

/** A page's frontmatter as far as memory reads it: top-level `key: value`, `key: [a, b]` and
 * `key:` followed by `- item` lines. Nested maps (such as `autoInject`) are left in `raw` untouched. */
export function frontmatter(text) {
  const source = String(text ?? '');
  const match = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(source);
  if (!match) return {data: {}, raw: '', body: source};
  const data = {}, lines = match[1].split(/\r?\n/);
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index], colon = line.indexOf(':');
    if (!line.trim() || /^\s|^#/.test(line) || colon < 1) continue;
    const key = line.slice(0, colon).trim(), value = line.slice(colon + 1).trim();
    if (value) {
      data[key] = value.startsWith('[') ? listOf(value) : unquote(value);
      continue;
    }
    const items = [];
    while (/^\s+-\s+/.test(lines[index + 1] ?? '')) items.push(unquote(lines[++index].replace(/^\s+-\s+/, '')));
    if (items.length) data[key] = items;
  }
  return {data, raw: match[0], body: source.slice(match[0].length)};
}

const asList = value => (Array.isArray(value) ? value : typeof value === 'string' && value ? [value] : []).map(String).map(item => item.trim()).filter(Boolean);

/** The page's first heading, or its file name in words. */
export function titleOf(page, text) {
  const heading = /^#\s+(.+)$/m.exec(frontmatter(text).body)?.[1]?.trim();
  return heading || page.replace(/\.md$/, '').split('/').at(-1).replace(/[-_]+/g, ' ');
}

/** What a page is about: its title, kind and the other names its subject goes by. */
export function subjectOf(page, text) {
  const {data} = frontmatter(text);
  return {path: page, title: asList(data.title)[0] ?? titleOf(page, text), type: asList(data.type)[0] ?? '', aliases: asList(data.aliases), related: asList(data.related),
    updatedAt: asList(data.updated_at)[0] ?? ''};
}

/** The page's `## ` sections in order: `{name, start, end, text}`, `text` being the lines under the heading. */
export function sections(text) {
  const source = String(text ?? ''), found = [], pattern = /^##[ \t]+(.+?)[ \t]*$/gm;
  for (let match; (match = pattern.exec(source));) found.push({name: match[1].trim(), start: match.index, bodyStart: match.index + match[0].length});
  return found.map((section, index) => {
    const end = found[index + 1]?.start ?? source.length;
    return {name: section.name, start: section.start, end, text: source.slice(section.bodyStart, end).trim()};
  });
}

const named = (text, name) => sections(text).filter(section => section.name.toLowerCase() === name.toLowerCase());

/** The text under the page's sections of that name, joined. */
export const sectionText = (text, name) => named(text, name).map(section => section.text).filter(Boolean).join('\n');

/** A line as it is compared: list marker, case, punctuation at the ends and runs of spaces dropped. */
export const normalize = line => String(line ?? '').replace(/^\s*(?:[-*+]|\d+[.)])\s+/, '').replace(/\s+/g, ' ').replace(/[.;,]+$/, '').trim().toLowerCase();

/** The facts the user confirmed on this page, one normalized line each. */
export const confirmedLines = text => sectionText(text, CONFIRMED).split('\n').map(normalize).filter(Boolean);

/** Whether `after` holds exactly the confirmed facts of `before`: none gone, reworded or added. */
export function keepsConfirmed(before, after) {
  const was = new Set(confirmedLines(before)), now = new Set(confirmedLines(after));
  return was.size === now.size && [...was].every(line => now.has(line));
}

/** The page without its `## History` sections: what a reader needs when the evidence isn't asked for. */
export function withoutHistory(text) {
  const source = String(text ?? '');
  return named(source, 'History').reduceRight((output, section) => output.slice(0, section.start) + output.slice(section.end), source).replace(/\n{3,}/g, '\n\n').trimEnd();
}

/** A briefing page as the prompt carries it: no evidence log, and no longer than its budget. A longer
 * page keeps its confirmed facts and its start, and says where the rest is. */
export function briefing(page, text, budget = BRIEFING_BUDGET) {
  const whole = withoutHistory(text).trim();
  if (whole.length <= budget) return whole;
  const note = `\n\n[The rest of this page did not fit. Read it with memory_read("${page}").]`;
  const confirmed = named(whole, CONFIRMED).map(section => whole.slice(section.start, section.end).trim()).join('\n\n');
  const rest = named(whole, CONFIRMED).reduceRight((output, section) => output.slice(0, section.start) + output.slice(section.end), whole).trim();
  const room = Math.max(0, budget - note.length - (confirmed ? confirmed.length + 2 : 0));
  const cut = rest.slice(0, room), lineEnd = cut.lastIndexOf('\n');
  const head = (lineEnd > room / 2 ? cut.slice(0, lineEnd) : cut).trimEnd();
  return [head, confirmed.slice(0, budget)].filter(Boolean).join('\n\n') + note;
}
