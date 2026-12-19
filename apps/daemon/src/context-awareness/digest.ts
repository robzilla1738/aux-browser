import {readdirSync, readFileSync} from 'node:fs';
import path from 'node:path';
import type {DatabaseSync} from 'node:sqlite';
import {CONTEXT_AWARENESS_DAY_NOTE} from '../prompts/background.ts';
import {oneLine} from '../prompts/text.ts';

export const RENDER_VERSION = 3;
const MAX_TEN_MINUTE = 500, MAX_SIX_HOUR = 8, PREFIX = 'context-awareness-';

interface Stored {id: string; kind: '10min' | '6h'; windowFrom: number; windowTo: number; title: string; description: string; body: string; apps: string[];
  citations: ({type: 'event' | 'summary'; id: string; title?: string; url?: string})[]}
export interface DigestHelpers {
  /** The episodic folder of the account's memory. */
  folder: string;
  /** Writes a page whole (the memory page writer, through the write boundary). */
  writePage(file: string, text: string): Promise<unknown>;
  /** Removes a page (through the write boundary). */
  removePage(file: string): Promise<unknown> | unknown;
  neutralize(text: string): string;
  /** `flattenObservedHeadings` (7.2): a body's headings as bold lines. */
  flattenHeadings(markdown: string): string;
  /** `MemoryManager.flushForAccountIfIndexed`. */
  reconcileIndex(): Promise<unknown>;
  /** True while the account generation and deletion epoch the pass began with still hold. */
  fence(): boolean;
}

const pad = (value: number) => String(value).padStart(2, '0');
export const localDay = (at: number) => {
  const date = new Date(at);
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
};
const hhmm = (at: number) => {
  const date = new Date(at);
  return `${pad(date.getHours())}:${pad(date.getMinutes())}`;
};
const parse = <T>(value: unknown, fallback: T): T => {
  try {
    return typeof value === 'string' ? JSON.parse(value) as T : fallback;
  } catch {
    return fallback;
  }
};
const storedOf = (row: Record<string, unknown>): Stored => ({id: String(row.id), kind: row.kind as Stored['kind'], windowFrom: Number(row.window_from), windowTo: Number(row.window_to),
  title: String(row.title ?? ''), description: String(row.description ?? ''), body: String(row.body ?? ''), apps: parse(row.apps, [] as string[]), citations: parse(row.citations, [] as Stored['citations'])});

/** A day page (4.4), for that day's completed summaries. */
export function renderDayPage(day: string, tenMinute: readonly Stored[], sixHour: readonly Stored[], helpers: Pick<DigestHelpers, 'neutralize' | 'flattenHeadings'>): string {
  // A value inside a heading, italics or a list line is one line; inside a link, its brackets cannot end it early.
  const clean = (text: string) => helpers.neutralize(oneLine(text, 2000));
  const linkText = (text: string) => clean(text).replace(/[[\]]/g, character => `\\${character}`);
  const linkTarget = (url: string) => clean(url).replace(/[()\s]/g, character => ({'(': '%28', ')': '%29'})[character] ?? encodeURIComponent(character));
  const latest = Math.max(...[...tenMinute, ...sixHour].map(summary => summary.windowTo));
  const out = ['---', `render: ${RENDER_VERSION}`, `updated_at: ${new Date(latest).toISOString()}`, '---', '', `# Context awareness — ${day}`, '', CONTEXT_AWARENESS_DAY_NOTE];
  if (sixHour.length) {
    out.push('', '## Day overview');
    for (const summary of sixHour) out.push(`- **${hhmm(summary.windowFrom)}–${hhmm(summary.windowTo)} — ${clean(summary.title).replace(/[.\s]+$/, '')}.** ${clean(summary.description)} ⟨s:${summary.id}⟩`);
  }
  for (const summary of tenMinute) {
    const heading = clean(summary.title) || summary.apps.map(clean).join(', ') || 'Computer activity';
    const sources = summary.citations.map(citation => {
      const tag = `⟨${citation.type === 'event' ? 'e' : 's'}:${citation.id}⟩`;
      return `${citation.url ? `[${linkText(citation.title ?? citation.id)}](${linkTarget(citation.url)})` : clean(citation.title ?? citation.id)} ${tag}`;
    });
    out.push('', `### ${hhmm(summary.windowFrom)}–${hhmm(summary.windowTo)} — ${heading} ⟨s:${summary.id}⟩`);
    if (summary.description) out.push(`*${clean(summary.description)}*`);
    // The body keeps its lines; its headings are flattened so it cannot add sections to the page.
    if (summary.body) out.push('', helpers.flattenHeadings(helpers.neutralize(summary.body)));
    if (sources.length) out.push('', `Sources: ${sources.join(' · ')}`);
  }
  return `${out.join('\n')}\n`;
}

/** One digest pass for an account (4.4). Answers `{days, summaries, failed}`. */
export async function digestContextAwareness(db: DatabaseSync, helpers: DigestHelpers, now = Date.now()): Promise<{days: number; summaries: number; failed: number}> {
  const completed = (db.prepare("SELECT * FROM context_awareness_summaries WHERE status = 'completed' ORDER BY window_from").all() as Record<string, unknown>[]).map(row => ({...storedOf(row), digested: row.digested_at !== null}));
  const byDay = new Map<string, typeof completed>();
  for (const summary of completed) byDay.set(localDay(summary.windowFrom), [...byDay.get(localDay(summary.windowFrom)) ?? [], summary]);
  const days = new Set([...byDay].filter(([, summaries]) => summaries.some(summary => !summary.digested)).map(([day]) => day));
  // A page written by an older render, whose day still has summaries; and a page whose day has none left (cleared).
  let pages: string[] = [];
  try {
    pages = readdirSync(helpers.folder).filter(name => name.startsWith(PREFIX) && name.endsWith('.md'));
  } catch {
    // No folder yet: no pages.
  }
  for (const name of pages) {
    const day = name.slice(PREFIX.length, -3);
    if (!byDay.has(day)) days.add(day);
    else if (!readFileSync(path.join(helpers.folder, name)).subarray(0, 64).toString('utf8').includes(`render: ${RENDER_VERSION}`)) days.add(day);
  }
  const rendered: string[][] = [];
  let failed = 0;
  for (const day of [...days].sort()) {
    const summaries = byDay.get(day) ?? [], file = path.join(helpers.folder, `${PREFIX}${day}.md`);
    const tenMinute = summaries.filter(summary => summary.kind === '10min').slice(0, MAX_TEN_MINUTE), sixHour = summaries.filter(summary => summary.kind === '6h').slice(0, MAX_SIX_HOUR);
    try {
      if (!tenMinute.length) await helpers.removePage(file);
      else await helpers.writePage(file, renderDayPage(day, tenMinute, sixHour, helpers));
      rendered.push(summaries.map(summary => summary.id));
    } catch {
      failed++;
    }
  }
  if (!rendered.length) return {days: 0, summaries: 0, failed};
  try {
    await helpers.reconcileIndex();
  } catch {
    return {days: 0, summaries: 0, failed: failed + rendered.length};
  }
  const ids = rendered.flat();
  if (helpers.fence()) for (const id of ids) db.prepare('UPDATE context_awareness_summaries SET digested_at = ? WHERE id = ? AND digested_at IS NULL').run(now, id);
  return {days: rendered.length, summaries: ids.length, failed};
}

/** The day pages after a clear (5, "Clearing"): clearing everything removes every page; clearing days renders each cleared
 * day's page that exists again from the summaries left, which removes it when no ten-minute summary is left. */
export async function reconcileClearedDayPages(db: DatabaseSync, helpers: Pick<DigestHelpers, 'folder' | 'writePage' | 'removePage' | 'neutralize' | 'flattenHeadings'>,
  days: 'all' | readonly string[]): Promise<void> {
  let pages: string[] = [];
  try {
    pages = readdirSync(helpers.folder).filter(name => name.startsWith(PREFIX) && name.endsWith('.md'));
  } catch {
    return;
  }
  for (const name of pages) {
    const day = name.slice(PREFIX.length, -3), file = path.join(helpers.folder, name);
    if (days === 'all') {
      await helpers.removePage(file);
      continue;
    }
    if (!days.includes(day)) continue;
    const summaries = (db.prepare("SELECT * FROM context_awareness_summaries WHERE status = 'completed' ORDER BY window_from").all() as Record<string, unknown>[])
      .map(storedOf).filter(summary => localDay(summary.windowFrom) === day);
    const tenMinute = summaries.filter(summary => summary.kind === '10min').slice(0, MAX_TEN_MINUTE), sixHour = summaries.filter(summary => summary.kind === '6h').slice(0, MAX_SIX_HOUR);
    if (!tenMinute.length) await helpers.removePage(file);
    else await helpers.writePage(file, renderDayPage(day, tenMinute, sixHour, helpers));
  }
}
