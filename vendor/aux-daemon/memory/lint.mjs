/** The review a curation pass starts with, done without a model: what is over budget, said twice,
 * filed twice, cited but gone, or past the retention the user chose. Pure. */
import {BRIEFING_BUDGET, BRIEFINGS, frontmatter, isSubjectPage, normalize, sectionText, sections, subjectOf, withoutHistory} from './pages.mjs';

/** A History section longer than this is folded into fewer lines. */
export const HISTORY_LIMIT = 6000;
/** A statement shorter than this is too generic to count as a repeat. */
const MIN_STATEMENT = 30;
const MAX_FINDINGS = 30;
const DAY = /^episodic\/(\d{4}-\d{2}-\d{2})\.md$/;

const localDay = date => `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;

/** The page's statements outside its evidence log: one normalized line each. */
const statements = text => frontmatter(withoutHistory(text)).body.split('\n').filter(line => line.trim() && !/^\s*#/.test(line)).map(normalize).filter(line => line.length >= MIN_STATEMENT);

const key = name => String(name ?? '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

/** `pages`: memory-relative path → text. Returns `findings` (`{kind, pages, detail}`, most useful first,
 * at most 30) and `expired`: the daily pages older than `retentionDays` (0 keeps them all). */
export function review(pages, {now = new Date(), retentionDays = 0, budget = BRIEFING_BUDGET} = {}) {
  const findings = [], subjectPages = [...pages].filter(([page]) => isSubjectPage(page));

  for (const page of BRIEFINGS) {
    const size = withoutHistory(pages.get(page) ?? '').trim().length;
    if (size > budget) findings.push({kind: 'briefing-over-budget', pages: [page], detail: `${page} is ${size} characters; its budget is ${budget}. Tighten it: keep what every conversation needs and move the rest to subject pages.`});
  }

  const subjects = new Map();
  for (const [page, text] of subjectPages) {
    const subject = subjectOf(page, text);
    for (const name of new Set([subject.title, ...subject.aliases].map(key).filter(name => name.length >= 3))) subjects.set(name, [...subjects.get(name) ?? [], page]);
  }
  const paired = new Set();
  for (const [name, owners] of subjects) {
    const distinct = [...new Set(owners)].sort(), pair = distinct.join('\n');
    if (distinct.length < 2 || paired.has(pair)) continue;
    paired.add(pair);
    findings.push({kind: 'same-subject', pages: distinct, detail: `${distinct.join(' and ')} both answer to "${name}". If they are one subject, merge them and archive the other.`});
  }

  const said = new Map();
  for (const [page, text] of subjectPages) for (const line of new Set(statements(text))) said.set(line, [...said.get(line) ?? [], page]);
  const repeated = new Map();
  for (const [line, owners] of said) if (owners.length > 1) {
    const pair = owners.slice().sort().join('\n');
    repeated.set(pair, [...repeated.get(pair) ?? [], line]);
  }
  for (const [pair, lines] of repeated) {
    const owners = pair.split('\n');
    findings.push({kind: 'repeated', pages: owners, detail: `${owners.join(' and ')} state the same thing ${lines.length === 1 ? 'once' : `${lines.length} times`} (for example "${lines[0].slice(0, 120)}"). Keep each fact on the one page it belongs to.`});
  }

  for (const [page, text] of subjectPages) {
    const history = sectionText(text, 'History');
    if (history.length > HISTORY_LIMIT) findings.push({kind: 'long-history', pages: [page], detail: `${page} has ${history.length} characters of History. Fold the older entries into a few dated lines.`});
    // A retention period removes daily pages on purpose, so their citations are expected to outlive them.
    if (!retentionDays) {
      const gone = [...new Set([...history.matchAll(/Source:\s*`?(?:memory\/)?(episodic\/[\w./-]+\.md)/g)].map(match => match[1]).filter(source => !pages.has(source) && !source.includes('context-awareness')))];
      if (gone.length) findings.push({kind: 'missing-source', pages: [page], detail: `${page} cites ${gone.slice(0, 3).join(', ')}, which no longer exist${gone.length > 3 ? ` (and ${gone.length - 3} more)` : ''}. Keep the fact; drop the dead citation.`});
    }
    const body = frontmatter(text).body.trim();
    if (!body) findings.push({kind: 'empty', pages: [page], detail: `${page} is empty. Archive it.`});
    else if (!sections(text).some(section => /^(current|confirmed)$/i.test(section.name))) findings.push({kind: 'shape', pages: [page], detail: `${page} has no "## Current" section. Give it the page shape when you next change it.`});
  }

  const cutoff = retentionDays > 0 ? localDay(new Date(now.getTime() - retentionDays * 86_400_000)) : null;
  const expired = cutoff ? [...pages.keys()].filter(page => { const day = DAY.exec(page)?.[1]; return day && day < cutoff; }).sort() : [];
  return {findings: findings.slice(0, MAX_FINDINGS), expired};
}
