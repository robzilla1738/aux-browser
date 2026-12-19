import {messageKey, type Message} from '../messages.ts';
import {indexOf, type RunRecord} from '../runs.ts';

export type Entry = {id: string; msg: Message};
export type Page = {generation: string; rows: Entry[]; runs: RunRecord[]; nextBefore?: number};
export type Cursor = {before: number; generation: string};
export type History = {hasOlder: boolean; loading: boolean; error?: string};

export const cursorOf = (page: Page | undefined): Cursor | undefined =>
  page?.nextBefore === undefined ? undefined : {before: page.nextBefore, generation: page.generation};

export const rowIndexOf = (page: Page) => indexOf(page.rows.map(({id, msg}) => ({id, messageKey: messageKey(msg), role: msg.role})), page.runs);

/** Keep an already loaded prefix only where the new persisted tail overlaps it in the same transcript generation. */
export function refreshedPage(before: Page | undefined, tail: Page): Page {
  if (!before || before.generation !== tail.generation) return tail;
  if (tail.rows.length === 0) return before;
  const start = Number(tail.rows[0]!.id), first = Number(before.rows[0]?.id), last = Number(before.rows.at(-1)?.id);
  if (!(first < start && start <= last)) return tail;
  return {
    ...tail,
    nextBefore: before.nextBefore,
    rows: [...before.rows.filter(row => Number(row.id) < start), ...tail.rows],
    runs: mergeRuns(before.runs.filter(run => (run.jsonlReadOffset ?? start) < start), tail.runs),
  };
}

/** `before` with the rows read after its last one (`sessions.transcriptPage` `after`); undefined unless `tail` was read after
 * that row in the same generation. */
export function appendedPage(before: Page | undefined, tail: Page, after: string): Page | undefined {
  if (!before || before.generation !== tail.generation || before.rows.at(-1)?.id !== after) return undefined;
  return {...before, rows: [...before.rows, ...tail.rows], runs: mergeRuns(before.runs, tail.runs)};
}

export function prependedPages(before: Page, newestFirst: Page[]): Page {
  const pages = [...newestFirst].reverse();
  return {
    generation: before.generation,
    nextBefore: pages[0]?.nextBefore,
    rows: [...pages.flatMap(page => page.rows), ...before.rows],
    runs: mergeRuns(pages.flatMap(page => page.runs), before.runs),
  };
}

function mergeRuns(head: RunRecord[], tail: RunRecord[]): RunRecord[] {
  return [...new Map([...head, ...tail].map(run => [run.id, run])).values()];
}
