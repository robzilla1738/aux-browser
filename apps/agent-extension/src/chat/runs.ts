
/** One row of `sessions.messageRows`. */
export type MessageRow = {id: string; messageKey: string; role: string; timestamp?: number};
/** One run of `sessions.listRuns`. */
export type RunRecord = {id: string | number; turnId?: string; finishedAt?: string; jsonlReadOffset?: number; jsonlReadSize?: number; filesChanged?: unknown[]; memoryExtraction?: {summary: string; files: string[]}};
export type RowIndex = {ids: Readonly<Record<string, string>>; runs: readonly RunRecord[]};

export const indexOf = (rows: readonly MessageRow[], runs: readonly RunRecord[]): RowIndex => ({
  ids: Object.fromEntries(rows.flatMap(row => [
    [row.messageKey, row.id],
    ...((row.role === 'user' || row.role === 'assistant') && row.timestamp !== undefined ? [[`${row.role}:${row.timestamp}`, row.id]] : []),
  ])),
  runs,
});

/** The run a message belongs to: the one whose transcript range holds its row. */
export function runOf(index: RowIndex | undefined, messageKey: string): RunRecord | undefined {
  const id = Number(index?.ids[messageKey]);
  if (!index || !Number.isFinite(id)) return undefined;
  return index.runs.find(run => run.jsonlReadOffset !== undefined && run.jsonlReadSize !== undefined && id >= run.jsonlReadOffset && id < run.jsonlReadOffset + run.jsonlReadSize);
}

export type MessageTarget = {turnId: string; role: 'user' | 'assistant'; query: string};

/** The search index covers the user's prompt and the final answer of a persisted run. */
export function targetMessageKey(index: RowIndex | undefined, target: MessageTarget): string | undefined {
  const run = index?.runs.find(run => run.turnId === target.turnId);
  if (!index || run?.jsonlReadOffset === undefined || run.jsonlReadSize === undefined) return undefined;
  const start = run.jsonlReadOffset, end = start + run.jsonlReadSize;
  const keys = Object.entries(index.ids).filter(([key, id]) =>
    key.startsWith(target.role + ':') && Number(id) >= start && Number(id) < end);
  keys.sort((a, b) => Number(a[1]) - Number(b[1]));
  return (target.role === 'user' ? keys[0] : keys.at(-1))?.[0];
}
