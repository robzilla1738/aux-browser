type Message = {role: string; timestamp: number};
type Turn = {mark?: string; rows: readonly Message[]};

/** Map the converted, post-compaction context back to native turn boundaries, with one digest per prefix. */
export function seedContext(context: readonly Message[], turns: readonly Turn[], digests: readonly string[]) {
  // A later, earlier-dated message supersedes every preceding boundary with a greater or equal time.
  const boundaries: number[] = [];
  for (const [index, message] of context.entries()) {
    if (!Number.isFinite(message.timestamp)) continue;
    while (boundaries.length && context[boundaries.at(-1)!]!.timestamp >= message.timestamp) boundaries.pop();
    boundaries.push(index);
  }
  function upTo(at: number) {
    let low = 0, high = boundaries.length;
    while (low < high) {
      const mid = (low + high) >>> 1;
      if (context[boundaries[mid]!]!.timestamp <= at) low = mid + 1;
      else high = mid;
    }
    return low ? boundaries[low - 1]! + 1 : 0;
  }
  const records = [];
  for (const turn of turns) {
    const first = turn.rows[0]?.timestamp, last = turn.rows.at(-1)?.timestamp;
    if (first === undefined || last === undefined || !context.length || first < context[0]!.timestamp) continue;
    const given = upTo(first), sent = upTo(last);
    if (!given || sent < given) continue;
    records.push({given, digest: digests[given]!, sent, ...turn.mark ? {native: turn.mark} : {}, ...context[sent - 1]?.role !== 'assistant' ? {partial: true} : {}});
  }
  return {turns: records, sent: context.length};
}
