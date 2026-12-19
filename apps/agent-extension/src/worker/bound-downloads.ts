
import {base64ToBytes, bytesToBase64} from '../platform/base64.ts';

export const LIMITS = {defaultMs: 30_000, maxMs: 600_000, pollMs: 100, chunkBytes: 256 * 1024, fileBytes: 4 * 1024 * 1024 * 1024,
  wholeBytes: 64 * 1024 * 1024, segmentBytes: 64 * 1024 * 1024};
export const ERRORS = {
  timeoutTooLong: 'Download timeout must be at most ten minutes.',
  failed: 'The original native download did not complete.',
  timedOut: 'Timed out waiting for the original tab download.',
  noLease: 'The task has no download lease for this tab.',
  badRead: 'The original native download changed while it was read.',
  badRange: 'A download range needs a whole offset and a size of at most 64 MiB.',
  tooLarge: 'The download is larger than one read can answer; read it by range.',
};

type Item = {guid: string; downloadId: number; filename: string; state: string; startedAt: number};
type Chunk = {offset: number; nextOffset: number; data: string; snapshot: string; size: number; eof: boolean};
export type Params = {startedAfterMs?: unknown; guid?: unknown; expectedFilename?: unknown; timeoutMs?: unknown;
  /** One segment of the download from `offset`, of at most `maxBytes`, of the snapshot the first segment named. */
  range?: {offset?: unknown; maxBytes?: unknown; snapshot?: unknown}};

export type BoundDownloadDeps = {
  /** The browser's debugger command on the task's tab: `Aux.listOwnedDownloads`, `Aux.readOwnedDownload`. */
  send(method: string, params: object): Promise<unknown>;
  now(): number;
  wait(ms: number): Promise<void>;
};

/** An exact native GUID wins; only a download without one needs a time and filename match. */
export function wanted(items: Item[], {guid, startedAfterMs, expectedFilename}: Params): Item | undefined {
  const named = (item: Item) => typeof expectedFilename !== 'string' || item.filename.endsWith(expectedFilename);
  if (typeof guid === 'string' && guid) return items.find(item => item.guid === guid);
  return items.find(item => item.startedAt >= Number(startedAfterMs ?? 0) && named(item));
}

export async function waitBoundDownload(lease: string | undefined, params: Params, signal: AbortSignal, {send, now, wait}: BoundDownloadDeps) {
  const timeoutMs = params.timeoutMs === undefined ? LIMITS.defaultMs : Number(params.timeoutMs);
  if (!(timeoutMs > 0) || timeoutMs > LIMITS.maxMs) throw new Error(ERRORS.timeoutTooLong);
  if (!lease) throw new Error(ERRORS.noLease);
  const deadline = now() + timeoutMs;
  let item: Item | undefined;
  for (;;) {
    if (signal.aborted) throw signal.reason;
    item = wanted(((await send('Aux.listOwnedDownloads', {lease})) as {items?: Item[]}).items ?? [], params);
    if (item?.state === 'failed') throw new Error(ERRORS.failed);
    if (item?.state === 'complete') break;
    if (now() >= deadline) throw new Error(ERRORS.timedOut);
    await wait(LIMITS.pollMs);
  }
  const range = params.range;
  const start = range === undefined ? 0 : Number(range.offset), most = range === undefined ? Infinity : Number(range.maxBytes);
  const wantedSnapshot = typeof range?.snapshot === 'string' ? range.snapshot : undefined;
  if (range !== undefined && (!Number.isSafeInteger(start) || start < 0 || !Number.isSafeInteger(most) || most <= 0 || most > LIMITS.segmentBytes)) throw new Error(ERRORS.badRange);
  // Read in chunks; the file may not change under the reader, and must end exactly where it said it would.
  const chunks: string[] = [];
  let offset = start, taken = 0;
  let first: Chunk | undefined;
  for (;;) {
    if (signal.aborted) throw signal.reason;
    const snapshot = first?.snapshot ?? wantedSnapshot;
    const chunk = (await send('Aux.readOwnedDownload', {lease, guid: item.guid, offset, ...(snapshot ? {snapshot} : {})})) as Chunk;
    first ??= chunk;
    const length = chunk.nextOffset - chunk.offset;
    const isBad = chunk.offset !== offset || length < 0 || length > LIMITS.chunkBytes || chunk.snapshot !== first.snapshot || (wantedSnapshot !== undefined && chunk.snapshot !== wantedSnapshot) ||
      chunk.size !== first.size || chunk.size > LIMITS.fileBytes || chunk.nextOffset > chunk.size || chunk.eof !== (chunk.nextOffset === chunk.size);
    if (isBad) throw new Error(ERRORS.badRead);
    if (range === undefined && chunk.size > LIMITS.wholeBytes) throw new Error(ERRORS.tooLarge);
    // A segment smaller than the browser's chunk ends inside one: only its first bytes are taken.
    const keep = Math.min(length, most - taken);
    chunks.push(keep === length ? chunk.data : bytesToBase64(base64ToBytes(chunk.data).subarray(0, keep)));
    taken += keep;
    offset = chunk.offset + keep;
    if (offset === chunk.size) break;
    if (length === 0) throw new Error(ERRORS.badRead);
    if (taken >= most) break;
  }
  const segment = range === undefined ? {} : {snapshot: first.snapshot, offset: start, nextOffset: offset, eof: offset === first.size};
  return {downloadId: item.downloadId, guid: item.guid, filename: item.filename, size: first.size, chunks, ...segment};
}
