import {ACTIVITY_JOURNAL_CLOSING, ACTIVITY_JOURNAL_NO_ATTENTION} from '../prompts/background.ts';
import {oneLine} from '../prompts/text.ts';
import {isAttentionSighting} from './queue.ts';

export const BRIEFING_BYTES = 49_152;
const TYPED_BYTES = 4096, SELECTION_BYTES = 600, REVISIT_BYTES = 4096, SNAPSHOT_BYTES = 8192, ROLLUP_BODY_BYTES = 3072;
const TITLE_CHARS = 120, URL_CHARS = 160, GLANCE_MS = 5000, PAGE_LINES = 10, SNAPSHOTS_PER_SEGMENT = 2;
const FENCE = '"""';

export interface WindowEvent {
  id: string; occurredAt: number; source: string; kind: string; appName: string; bundleId: string; windowTitle: string; url: string | null;
  payload: Record<string, unknown>; targetId?: string | null;
}
/** An event's text as the briefing shows it: plain text, a tree (cut by head and tail), or the changes since an earlier
 * capture of the same page in this window. Undefined when it has none. */
export type EventContent = {text: string; form: 'text' | 'tree' | 'changes'};
export interface BriefingHelpers {
  contentOf(event: WindowEvent, earlier: WindowEvent | undefined): Promise<EventContent | undefined>;
  neutralize(text: string): string;
}
export interface PreviousSummary {windowFrom: number; windowTo: number; title: string; description: string}
export interface ChildSummary {id: string; windowFrom: number; windowTo: number; title: string; description: string; body: string}

const pad = (value: number) => String(value).padStart(2, '0');
const clock = (at: number, seconds = true) => {
  const date = new Date(at);
  return `${pad(date.getHours())}:${pad(date.getMinutes())}${seconds ? `:${pad(date.getSeconds())}` : ''}`;
};
const enGB = (at: number) => {
  const date = new Date(at);
  return `${pad(date.getDate())}/${pad(date.getMonth() + 1)}/${date.getFullYear()}`;
};
const bytes = (text: string) => Buffer.byteLength(text, 'utf8');
/** At most `max` bytes, cut at a character boundary. */
export function cutBytes(text: string, max: number): {text: string; cut: boolean} {
  if (bytes(text) <= max) return {text, cut: false};
  let out = Buffer.from(text, 'utf8').subarray(0, max).toString('utf8');
  if (out.endsWith('�')) out = out.slice(0, -1);
  return {text: out, cut: true};
}
/** A tree cut to `max` bytes: a quarter kept from the start, then as much of the end as fits, with the skipped count. */
export function headAndTail(text: string, max: number): {text: string; cut: boolean} {
  if (bytes(text) <= max) return {text, cut: false};
  const lines = text.split('\n'), head: string[] = [], tail: string[] = [];
  let used = 0;
  for (const line of lines) {
    if (used + bytes(line) + 1 > max / 4) break;
    head.push(line);
    used += bytes(line) + 1;
  }
  for (let index = lines.length - 1; index >= head.length; index--) {
    const line = lines[index]!;
    if (used + bytes(line) + 1 + 48 > max) break;
    tail.unshift(line);
    used += bytes(line) + 1;
  }
  const skipped = lines.length - head.length - tail.length;
  return {text: [...head, `… ${skipped} lines skipped …`, ...tail].join('\n'), cut: true};
}

/** Observed text in a heading or a list line: one line (so it cannot start a heading of its own), clipped. */
const clip = (text: string, chars: number) => oneLine(text, chars);
/** Observed text inside a block: a run of three double quotes would close the block, so it is broken up. */
const fenced = (text: string) => text.replace(/"{3,}/g, run => run.split('').join(' '));
const HEADINGS: Record<string, string> = {'content.snapshot': 'Page content', 'keyboard.text_input': 'Typed', 'selection.changed': 'Selected', 'screen.ocr': 'Screen text'};
const LIMITS: Record<string, number> = {'keyboard.text_input': TYPED_BYTES, 'selection.changed': SELECTION_BYTES};

/** Consecutive events of one app (by bundle id). */
function segmentsOf(events: readonly WindowEvent[]): WindowEvent[][] {
  const segments: WindowEvent[][] = [];
  for (const event of events) {
    const last = segments.at(-1);
    if (last && last[0]!.bundleId === event.bundleId) last.push(event);
    else segments.push([event]);
  }
  return segments;
}

async function renderSegment(segment: WindowEvent[], helpers: BriefingHelpers): Promise<string> {
  const {neutralize} = helpers, first = segment[0]!, last = segment.at(-1)!;
  const title = (event: WindowEvent) => neutralize(clip(event.windowTitle, TITLE_CHARS)), url = (event: WindowEvent) => (event.url ? ` ${neutralize(clip(event.url, URL_CHARS))}` : '');
  const out = [`### ${clock(first.occurredAt)}–${clock(last.occurredAt)} · ${neutralize(clip(first.appName || first.bundleId, TITLE_CHARS))} — "${title(last)}"${url(last)} (id=${first.id})`];
  const actions = segment.filter(event => event.kind !== 'content.snapshot' && event.kind !== 'window.changed' && isAttentionSighting(event));
  if (actions.length) {
    const counts = new Map<string, number>();
    for (const event of actions) counts.set(event.kind, (counts.get(event.kind) ?? 0) + 1);
    out.push(`activity: ${[...counts].map(([kind, count]) => `${kind} ×${count}`).join(', ')}`);
  }
  if (first.source === 'aux_dom') {
    const pages = [...new Map(segment.filter(event => event.url).map(event => [event.url, event])).values()];
    if (pages.length > 1) {
      out.push('Pages:', ...pages.slice(0, PAGE_LINES).map(event => `- ${clock(event.occurredAt)} "${title(event)}"${url(event)} (id=${event.id})`));
      if (pages.length > PAGE_LINES) out.push(`- (+${pages.length - PAGE_LINES} more pages not listed)`);
    }
  }
  for (const event of segment.filter(event => event.payload.media)) out.push(`Playing: "${title(event)}"${url(event)} (id=${event.id})`);
  // At most two snapshots, the latest; every typed run and selection.
  const snapshots = segment.filter(event => event.kind === 'content.snapshot').slice(-SNAPSHOTS_PER_SEGMENT);
  const shown = segment.filter(event => event.kind !== 'content.snapshot' ? event.kind in HEADINGS : snapshots.includes(event));
  for (const event of shown) {
    const earlier = event.kind === 'content.snapshot' ? segment.findLast(other => other.kind === 'content.snapshot' && other.occurredAt < event.occurredAt
      && (other.targetId ?? other.url ?? other.windowTitle) === (event.targetId ?? event.url ?? event.windowTitle)) : undefined;
    const content = await helpers.contentOf(event, earlier);
    if (!content?.text) continue;
    const cap = content.form === 'changes' ? REVISIT_BYTES : LIMITS[event.kind] ?? SNAPSHOT_BYTES;
    const cut = content.form === 'tree' ? headAndTail(content.text, cap) : cutBytes(content.text, cap);
    const heading = content.form === 'changes' ? 'Changes since the earlier capture' : HEADINGS[event.kind] ?? event.kind;
    out.push(`${heading} (id=${event.id}):`, FENCE, fenced(neutralize(cut.text)), ...cut.cut ? ['…truncated'] : [], FENCE);
  }
  return out.join('\n');
}

/** The whole briefing held to its budget: when over, the head and the tail are kept. */
function fit(text: string, budget: number): string {
  return headAndTail(text, budget).text;
}

/** A ten-minute window's briefing (4.2). `events` are the window's sources, oldest first. */
export async function windowBriefing({from, to, events, previous, budget = BRIEFING_BYTES}: {from: number; to: number; events: readonly WindowEvent[]; previous?: PreviousSummary; budget?: number},
  helpers: BriefingHelpers): Promise<string> {
  const sections = [`# Observed window ${clock(from)}–${clock(to)} (local time, ${enGB(from)})`];
  if (!events.some(isAttentionSighting)) sections.push(ACTIVITY_JOURNAL_NO_ATTENTION);
  const segments = segmentsOf(events), attended = segments.filter(segment => segment.some(isAttentionSighting)), open = segments.filter(segment => !attended.includes(segment));
  if (attended.length) {
    const lines = ['## Focus timeline'];
    for (let index = 0; index < attended.length;) {
      // A run of glances (each under 5 s) is one line.
      let end = index;
      const glance = (segment: WindowEvent[]) => segment.at(-1)!.occurredAt - segment[0]!.occurredAt < GLANCE_MS;
      while (end < attended.length && glance(attended[end]!)) end++;
      if (end - index >= 2) {
        const run = attended.slice(index, end);
        lines.push(`### ${clock(run[0]![0]!.occurredAt)}–${clock(run.at(-1)!.at(-1)!.occurredAt)} · switched through ${run.map(segment => helpers.neutralize(clip(segment[0]!.appName || segment[0]!.bundleId, TITLE_CHARS))).join(' → ')} (id=${run[0]![0]!.id})`);
        index = end;
      } else {
        lines.push(await renderSegment(attended[index]!, helpers));
        index++;
      }
    }
    sections.push(lines.join('\n\n'));
  }
  if (open.length) sections.push(['## Open pages, captured changes', ...await Promise.all(open.map(segment => renderSegment(segment, helpers)))].join('\n\n'));
  if (previous) sections.push(`## Previous window summary (${clock(previous.windowFrom)}–${clock(previous.windowTo)} — titled "${helpers.neutralize(clip(previous.title, TITLE_CHARS))}")\n${FENCE}\n${fenced(helpers.neutralize(previous.description))}\n${FENCE}`);
  return `${fit(sections.join('\n\n'), budget)}\n\n${ACTIVITY_JOURNAL_CLOSING}`;
}

/** A six-hour roll-up's briefing (4.2): the block's child summaries, each body cut to 3,072 bytes. */
export function rollupBriefing({from, to, children, budget = BRIEFING_BYTES}: {from: number; to: number; children: readonly ChildSummary[]; budget?: number}, helpers: Pick<BriefingHelpers, 'neutralize'>): string {
  const blocks = children.map(child => {
    const body = cutBytes(child.body, ROLLUP_BODY_BYTES);
    return `### ${clock(child.windowFrom, false)}–${clock(child.windowTo, false)} · "${helpers.neutralize(clip(child.title, TITLE_CHARS))}" (id=${child.id})\n${helpers.neutralize(oneLine(child.description, 800))}\n${FENCE}\n${fenced(helpers.neutralize(body.text))}${body.cut ? '\n…truncated' : ''}\n${FENCE}`;
  });
  return `${fit([`# Rollup window ${clock(from, false)}–${clock(to, false)} (local time, ${enGB(from)})`, '## Child summaries', ...blocks].join('\n\n'), budget)}\n\n${ACTIVITY_JOURNAL_CLOSING}`;
}
