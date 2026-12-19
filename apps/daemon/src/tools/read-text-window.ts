import {open, type FileHandle} from 'node:fs/promises';

const CR = 13, LF = 10;
const bom = Buffer.from([0xef, 0xbb, 0xbf]);

async function linePosition(file: FileHandle, wanted: number, byteOffset: number, signal?: AbortSignal): Promise<number> {
  const block = Buffer.allocUnsafe(64 * 1024);
  let position = 0, line = 1, bytes = 0, afterCR = false;
  scan: for (;;) {
    signal?.throwIfAborted();
    const {bytesRead} = await file.read(block, 0, block.length, position);
    if (!bytesRead) break;
    const start = position === 0 && bytesRead >= bom.length && block.subarray(0, bom.length).equals(bom) ? bom.length : 0;
    for (let i = start; i < bytesRead; i++) {
      const byte = block[i];
      if (afterCR) {
        afterCR = false;
        if (byte === LF) continue;
      }
      if (line === wanted && bytes === byteOffset) return position + i;
      if (byte === CR || byte === LF) {
        if (line === wanted) break scan;
        line++;
        afterCR = byte === CR;
      } else if (line === wanted) bytes++;
    }
    position += bytesRead;
  }
  if (line !== wanted) throw Error(`Offset ${wanted} is beyond end of file (${line} lines total)`);
  if (bytes !== byteOffset) throw Error(`Byte offset ${byteOffset} is beyond line ${line} (${bytes} bytes)`);
  return position;
}

type PartialLine = {prefix: Buffer};

/** A buffer's lines (CR, LF or CRLF ends), the last one a prefix when the buffer stops short of the file's end. */
export function* previewLines(buffer: Buffer, complete: boolean): Generator<Buffer | PartialLine> {
  let start = 0;
  for (let i = 0; i < buffer.length; i++) {
    const byte = buffer[i];
    if (byte !== CR && byte !== LF) continue;
    yield buffer.subarray(start, i);
    if (byte === CR && buffer[i + 1] === LF) i++;
    start = i + 1;
  }
  const last = buffer.subarray(start);
  yield complete ? last : {prefix: last};
}

/** Reach a line without buffering the preceding lines, then inspect only the bytes for this page. */
export async function readTextWindow(file: string, line: number, byteOffset: number, maxBytes: number, signal?: AbortSignal) {
  const handle = await open(file, 'r');
  try {
    const start = await linePosition(handle, line, byteOffset, signal);
    // A small read-ahead yields exact totals for many small files, and leaves room to identify a UTF-8 cut.
    const buffer = Buffer.allocUnsafe(Math.max(64 * 1024, maxBytes + 4));
    let end = 0;
    while (end < buffer.length) {
      signal?.throwIfAborted();
      const {bytesRead} = await handle.read(buffer, end, buffer.length - end, start + end);
      if (!bytesRead) break;
      end += bytesRead;
    }
    const {size} = await handle.stat(), complete = start + end >= size;
    return {lines: previewLines(buffer.subarray(0, end), complete), size, complete};
  } finally {
    await handle.close();
  }
}
