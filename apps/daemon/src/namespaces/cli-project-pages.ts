// `aux mcp`'s Project task replies, a page at a time: every row and every character of a reply is reachable
// by its cursor, and no page is larger than the CLI's wire carries.
import {TRPCError} from '@trpc/server';

/** A page fits one message of the CLI's wire (AuxCliWire.h, 64 KB) as the browser writes it: at most 200 rows, and
 * 48,000 bytes of rows or reply text. `nextCursor` reads on, so the whole result is always reachable. */
export const PAGE_ROWS = 200, PAGE_BYTES = 48_000;

/** JSON text's bytes as Chromium's JSON writer sends them, which writes `<` and U+2028/U+2029 as `\uXXXX`. */
export const wireBytes = (json: string) => Buffer.byteLength(json) + 5 * (json.match(/</g)?.length ?? 0) + 3 * (json.match(/[\u2028\u2029]/g)?.length ?? 0);
export const cursorOf = (...at: (number | string)[]) => Buffer.from(JSON.stringify(at)).toString('base64url');
export function cursorAt(cursor: string | undefined): [number, string?, number?] {
  if (!cursor) return [0];
  try {
    const at = JSON.parse(Buffer.from(cursor, 'base64url').toString());
    if (Array.isArray(at) && Number.isSafeInteger(at[0]) && at[0] >= 0) return at as [number, string?, number?];
  } catch {}
  throw new TRPCError({code: 'BAD_REQUEST', message: 'That cursor isn’t one Aux gave. Read again without it.'});
}

/** The rows from the cursor on, up to a page. */
export function pageRows<T>(rows: T[], cursor?: string) {
  const [from] = cursorAt(cursor), values: T[] = [];
  let bytes = 2;
  for (const row of rows.slice(from, from + PAGE_ROWS)) {
    const size = wireBytes(JSON.stringify(row)) + 1;
    if (bytes + size > PAGE_BYTES && values.length) break;
    bytes += size;
    values.push(row);
  }
  const next = from + values.length;
  return {values, ...next < rows.length ? {nextCursor: cursorOf(next)} : {}};
}

/** The text from `from` on that fits `budget` bytes, and where it stopped. */
export function pageText(text: string, from: number, budget: number) {
  let bytes = 0, end = from;
  for (const point of text.slice(from)) {
    const size = wireBytes(JSON.stringify(point)) - 2;
    if (bytes + size > budget && end > from) break;
    bytes += size;
    end += point.length;
  }
  return {text: text.slice(from, end), end, bytes};
}
