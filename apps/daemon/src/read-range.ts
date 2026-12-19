// `readFileInRange` (tools.md, the bound names): a line range of a text file, read in pieces so a large file is
// never held whole, with the number of lines returned and the file's total. `read_file` reads its lines here too.
import {closeSync, openSync, readSync} from 'node:fs';

/** A file's lines, read in pieces so a large file is never held whole. A line break ends a line; CRLF and a lone CR
 * count as one break. The last line is what follows the last break, empty when the file ends in one. */
export function* linesOf(file: string): Generator<Buffer> {
  const descriptor = openSync(file, 'r'), chunk = Buffer.allocUnsafe(64 * 1024);
  try {
    let pending: Buffer[] = [], afterCarriageReturn = false, first = true;
    for (;;) {
      const read = readSync(descriptor, chunk, 0, chunk.length, null);
      if (!read) break;
      let start = 0;
      // A byte-order mark is not shown.
      if (first && read >= 3 && chunk[0] === 0xef && chunk[1] === 0xbb && chunk[2] === 0xbf) start = 3;
      first = false;
      for (let index = start; index < read; index++) {
        const byte = chunk[index];
        if (afterCarriageReturn) {
          afterCarriageReturn = false;
          if (byte === 0x0a) {
            start = index + 1;
            continue;
          }
        }
        if (byte !== 0x0a && byte !== 0x0d) continue;
        pending.push(Buffer.from(chunk.subarray(start, index)));
        yield pending.length === 1 ? pending[0]! : Buffer.concat(pending);
        pending = [];
        start = index + 1;
        afterCarriageReturn = byte === 0x0d;
      }
      if (start < read) pending.push(Buffer.from(chunk.subarray(start, read)));
    }
    yield pending.length === 1 ? pending[0]! : Buffer.concat(pending);
  } finally {
    closeSync(descriptor);
  }
}

export interface LineRange {
  content: string;
  lineCount: number;
  totalLines: number;
}

/** Lines `start` (0-based) onwards, `limit` of them or all, joined by `\n`. Every line is counted for `totalLines`. */
export async function readFileInRange(file: string, start: number | undefined, limit?: number): Promise<LineRange> {
  const kept: string[] = [], first = Math.max(0, start ?? 0), end = limit === undefined ? Infinity : first + Math.max(0, limit);
  let totalLines = 0;
  for (const line of linesOf(file)) {
    if (totalLines >= first && totalLines < end) kept.push(line.toString('utf8'));
    totalLines++;
  }
  return {content: kept.join('\n'), lineCount: kept.length, totalLines};
}
