// Computer Use reads and pictures a later one covers leave the model's context, as old REPL snapshots do
// (browse/retire.ts). A Computer Use result says what it holds in `details.reads`: `{target, kind, region?}`, where
// target names a browser surface ("browser:s1") or a Mac window ("mac:5123"). A `full` read's text is inside
// `<page-content>` or `<app-content>` fences; a `picture` is the result's image parts. An earlier full read goes once a
// later result reads the same target in full AND shows the same place: at least half of the earlier read's lines are in
// it. A surface that went to another page, a view scrolled a screen on, a window showing another document are other
// places, and what was read there stays. An earlier picture goes once two later ones of the same target show at least
// its region, so the last two always stay to be compared. What only reports a change, a search or a menu (`delta`,
// `same`, `find`, `menu`) neither goes nor covers.
//
// The same cache rule as retireSnapshots: a read goes only when its cover starts no further on than the read's own
// length, so no more of the provider's cached prefix is rewritten than the context saves. A picture's second cover has
// another picture before it, so it may start up to three pictures on. The rule reads the messages
// alone and never un-retires, so every request retires the same ones; any failure leaves the content as it was.

export const RETIRED_READ = (noun: 'page' | 'window', lines: number) => `[Aux] An earlier read of this ${noun} was here (${lines} lines). A newer one follows; read that one.`;
export const RETIRED_PICTURE = (noun: 'page' | 'window') => `[Aux] An earlier picture of this ${noun} was here. A newer one follows.`;
/** What a picture counts for beside text: about what a model is charged for one, in characters. */
export const PICTURE_LENGTH = 6000;
/** How much of an earlier read a later one must hold to be a read of the same place, and how many later pictures an
 * earlier one needs before it goes. */
const SAME_PLACE = 0.5, PICTURES_KEPT = 2, PICTURE_REACH = 3;

const FENCE = /<(page|app)-content\b[^>]*>[\s\S]*?<\/\1-content>/g;
const FENCE_ON_ITS_LINE = /(\n?)<(page|app)-content\b[^>]*>[\s\S]*?<\/\2-content>/g;
const KINDS = new Set(['full', 'delta', 'same', 'find', 'menu', 'picture']);

type Region = [number, number, number, number];
interface Read {target: string; kind: string; region?: Region; document?: string}
type Part = {type: string; text?: string};
type Message = {role?: string; content?: unknown; details?: unknown};
/** One result's readable content, at its place in the whole conversation. */
interface Held {message: number; start: number; reads: Read[]; fences?: {end: number; length: number; lines: number; text: Set<string>}; pictures?: {end: number; length: number}}

const isRegion = (value: unknown): value is Region => Array.isArray(value) && value.length === 4 && value.every(Number.isFinite);
function readsOf(message: Message): Read[] {
  const details = message.role === 'toolResult' ? message.details as {reads?: unknown; fullOutputPath?: string} | undefined : undefined;
  const given = details?.reads;
  if (!Array.isArray(given)) return [];
  return given.flatMap(read => read && typeof read.target === 'string' && read.target && KINDS.has(read.kind)
    ? [{target: read.target, document: read.document, ...isRegion(read.region) ? {region: read.region} : {},
      kind: read.kind === 'full' && (details?.fullOutputPath || read.coverage === 'partial') ? 'partial' : read.kind}] : []);
}
const nounOf = (target: string) => target.startsWith('mac:') ? 'window' : 'page';
/** No region is the whole window, which holds any region and is held only by another whole one. */
const holds = (later: Region | undefined, earlier: Region | undefined) => !later || !!earlier
  && later[0] <= earlier[0] && later[1] <= earlier[1] && later[0] + later[2] >= earlier[0] + earlier[2] && later[1] + later[3] >= earlier[1] + earlier[3];
const partsOf = (message: Message): Part[] => typeof message.content === 'string' ? [{type: 'text', text: message.content}] : Array.isArray(message.content) ? message.content as Part[] : [];

/** The messages with covered Computer Use reads and pictures retired. */
export function retireReads<M extends Message>(messages: readonly M[]): M[] {
  try {
    const held: Held[] = [];
    let base = 0;
    messages.forEach((message, index) => {
      const reads = readsOf(message), entry: Held = {message: index, start: base, reads};
      for (const part of partsOf(message)) {
        if (part.type === 'text' && typeof part.text === 'string') {
          if (reads.length) for (const match of part.text.matchAll(FENCE)) {
            const fences = entry.fences ??= {end: 0, length: 0, lines: 0, text: new Set<string>()};
            fences.end = base + match.index + match[0].length;
            fences.length += match[0].length;
            // The lines between the fence's own two.
            const inner = match[0].split('\n').slice(1, -1);
            fences.lines += inner.length;
            for (const line of inner) if (line.trim()) fences.text.add(line.trim());
          }
          base += part.text.length + 1;
        } else if (part.type === 'image') {
          base += PICTURE_LENGTH;
          if (reads.length) entry.pictures = {end: base, length: (entry.pictures?.length ?? 0) + PICTURE_LENGTH};
        }
      }
      if (reads.length) held.push(entry);
    });
    // Each kind of content goes whole or stays: a result's fences when every text read in it is full and covered, its
    // pictures when every picture read is covered. A result that also reports a change or a search keeps its text, since
    // nothing tells whose fence is whose.
    const soon = (later: Held, content: {end: number; length: number}, reach = 1) => later.start - content.end <= content.length * reach;
    /** The later read shows the place the earlier one did: enough of the earlier one's lines are in it. */
    const samePlace = (earlier: Held, later: Held) => {
      const was = earlier.fences?.text, now = later.fences?.text;
      if (!was?.size || !now) return false;
      let kept = 0;
      for (const line of was) if (now.has(line)) kept++;
      return kept >= was.size * SAME_PLACE;
    };
    const covered = (earlier: Held, at: number, content: {end: number; length: number}, kind: 'full' | 'picture') => {
      const mine = earlier.reads.filter(read => read.kind === kind);
      return mine.length > 0 && mine.every(read => {
        const covers = held.slice(at + 1).filter(later => later.reads.some(other => other.kind === kind && other.target === read.target
          && (!other.document || !read.document || other.document === read.document)
          && (kind === 'full' ? samePlace(earlier, later) : holds(other.region, read.region))));
        // A read goes at its first cover; a picture at its second, so the last two stay.
        return kind === 'full' ? covers.some(later => soon(later, content)) : covers.length >= PICTURES_KEPT && soon(covers[PICTURES_KEPT - 1]!, content, PICTURE_REACH);
      });
    };
    const out = [...messages];
    held.forEach((earlier, at) => {
      const textual = earlier.reads.filter(read => read.kind !== 'picture' && read.kind !== 'same');
      const text = earlier.fences && textual.every(read => read.kind === 'full') && covered(earlier, at, earlier.fences, 'full') ? earlier.fences : undefined;
      const pictures = earlier.pictures && covered(earlier, at, earlier.pictures, 'picture') ? earlier.pictures : undefined;
      if (!text && !pictures) return;
      const message = messages[earlier.message]!;
      const read = earlier.reads.find(candidate => candidate.kind === 'full'), picture = earlier.reads.find(candidate => candidate.kind === 'picture');
      // One note where the first fence was; the result's other fences go with the line break before them.
      let noted = false;
      const rewrite = (body: string) => body.replace(FENCE_ON_ITS_LINE, (_fence, lead: string) => noted ? '' : (noted = true, lead + RETIRED_READ(nounOf(read!.target), text!.lines)));
      out[earlier.message] = (typeof message.content === 'string' ? (text ? {...message, content: rewrite(message.content)} : message)
        : {...message, content: (message.content as Part[]).map(part => text && part.type === 'text' && typeof part.text === 'string' ? {...part, text: rewrite(part.text)}
          : pictures && part.type === 'image' ? {type: 'text', text: RETIRED_PICTURE(nounOf(picture!.target))} : part)}) as M;
    });
    return out;
  } catch {
    return [...messages];
  }
}
