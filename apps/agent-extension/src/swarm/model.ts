import {t} from '../strings/t.ts';
import type {GraphEdge, SwarmCounts, SwarmMember, SwarmMessage, SwarmView, ViewItem, ViewRef, ViewThread, ViewWorkstream} from './types.ts';

/** The person, as the board names them when they post. */
export const PERSON = 'you';

// ---- Colour and character

/** Project colours (tokens.css `data-project-color`), so a member's colour is one of Aux's own and reads in both schemes. */
export const MEMBER_COLORS = ['blue', 'violet', 'emerald', 'amber', 'pink', 'cyan', 'orange', 'indigo', 'lime', 'fuchsia', 'sky', 'red', 'green', 'yellow'] as const;
export type MemberColor = (typeof MEMBER_COLORS)[number] | 'mono';

/** A numbered group's base name (`parser` for `parser-3`): its members share a colour. */
export const baseName = (name: string): string => name.replace(/-\d+$/, '');

function hash(text: string): number {
  let value = 0x811c9dc5;
  for (const character of text) {
    value ^= character.codePointAt(0)!;
    value = Math.imul(value, 0x01000193) >>> 0;
  }
  return value;
}

export const memberColor = (name: string): MemberColor => (name === PERSON ? 'mono' : MEMBER_COLORS[hash(baseName(name.toLowerCase())) % MEMBER_COLORS.length]!);

/** A numbered team shares a colour. Its members get distinct, stable characters. */
export const memberCharacter = (name: string) => hash(name.toLowerCase());

// ---- A post's tone

export type Tone = 'done' | 'warning' | 'error';
const TAGS: Readonly<Record<string, Tone>> = {done: 'done', stall: 'warning', quota: 'warning', blocked: 'warning', error: 'error', failed: 'error'};

/** The tag a worker leads its report with (`[done]`, `[stall]`, `[quota]`, `[error]`), as the swarm contract writes them. */
export function toneOf(text: string): Tone | undefined {
  const tag = /\[(done|stall|quota|blocked|error|failed)\]/i.exec(text)?.[1];
  return tag ? TAGS[tag.toLowerCase()] : undefined;
}

// ---- A post's text

export type Inline =
  | {kind: 'text'; text: string}
  | {kind: 'code'; text: string}
  | {kind: 'bold'; text: string}
  | {kind: 'link'; url: string}
  | {kind: 'mention'; name: string}
  | {kind: 'all'}
  | {kind: 'channel'; name: string}
  | {kind: 'ref'; seq: number}
  /** A marker the swarm contract has members write, `[done]` or `[needs-you]`: drawn as a word, not brackets. */
  | {kind: 'tag'; tag: Tag};

export type Tag = 'done' | 'stall' | 'quota' | 'blocked' | 'error' | 'failed' | 'needs-you';

const INLINE = /\[(?<tag>done|stall|quota|blocked|error|failed|needs-you)\]|`(?<code>[^`\n]+)`|\*\*(?<bold>[^*\n]+?)\*\*|(?<url>https?:\/\/[^\s<>]*[^\s<>().,;:!?'"\]])|(?<![\w@#])@#(?<channel>[a-z0-9][\w-]{0,63})|(?<![\w@#])@(?<mention>[a-z0-9][\w-]{0,63})|(?<![\w#&/])#(?<ref>\d{1,9})(?![\w])/giu;

/**
 * A line of a post as runs: code, bold, links, `@name`, `@all`, `@#channel` and `#12` references. `isMember` says whether a
 * name is one the board knows (a member, or a numbered group's base name); an `@` that names nobody stays text, as the
 * board itself refuses unknown names, so an address or a decorator in a pasted snippet is never drawn as a mention.
 */
export function inlineOf(text: string, isMember: (name: string) => boolean = () => true): Inline[] {
  const runs: Inline[] = [];
  const push = (run: Inline) => {
    const last = runs.at(-1);
    if (run.kind === 'text' && last?.kind === 'text') last.text += run.text;
    else if (run.kind !== 'text' || run.text) runs.push(run);
  };
  let at = 0;
  for (const match of text.matchAll(INLINE)) {
    const groups = match.groups!;
    let end = match.index + match[0].length;
    let run: Inline | undefined;
    if (groups.tag !== undefined) run = {kind: 'tag', tag: groups.tag.toLowerCase() as Tag};
    else if (groups.code !== undefined) run = {kind: 'code', text: groups.code};
    else if (groups.bold !== undefined) run = {kind: 'bold', text: groups.bold};
    else if (groups.url !== undefined) run = {kind: 'link', url: groups.url};
    else if (groups.channel !== undefined) {
      const name = groups.channel.replace(/[-_]+$/, '');
      end = match.index + 2 + name.length;
      run = {kind: 'channel', name: name.toLowerCase()};
    } else if (groups.mention !== undefined) {
      const name = groups.mention.replace(/[-_]+$/, '');
      end = match.index + 1 + name.length;
      const lower = name.toLowerCase();
      run = lower === 'all' ? {kind: 'all'} : isMember(lower) ? {kind: 'mention', name: lower} : undefined;
    } else if (groups.ref !== undefined) run = {kind: 'ref', seq: Number(groups.ref)};
    if (!run) continue;
    push({kind: 'text', text: text.slice(at, match.index)});
    push(run);
    at = end;
  }
  push({kind: 'text', text: text.slice(at)});
  return runs;
}

export type Block =
  | {kind: 'paragraph'; text: string}
  | {kind: 'heading'; text: string}
  | {kind: 'quote'; text: string}
  | {kind: 'code'; text: string; language: string}
  | {kind: 'list'; ordered: boolean; items: string[]}
  | {kind: 'table'; header: string[]; rows: string[][]};

const cells = (line: string) => line.trim().replace(/^\||\|$/g, '').split('|').map(cell => cell.trim());
const isTableRule = (line: string | undefined) => line !== undefined && /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/.test(line);

/** A post as blocks: what an agent writes on the board (paragraphs, fenced code, lists, headings, quotes and tables). */
export function blocksOf(text: string): Block[] {
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  const blocks: Block[] = [];
  let paragraph: string[] = [];
  const flush = () => {
    if (paragraph.length) blocks.push({kind: 'paragraph', text: paragraph.join('\n')});
    paragraph = [];
  };
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]!;
    const fence = /^\s*(```+|~~~+)\s*([\w+-]*)\s*$/.exec(line);
    if (fence) {
      flush();
      const body: string[] = [];
      while (++index < lines.length && !lines[index]!.trim().startsWith(fence[1]!)) body.push(lines[index]!);
      blocks.push({kind: 'code', text: body.join('\n'), language: fence[2] ?? ''});
      continue;
    }
    if (!line.trim()) {
      flush();
      continue;
    }
    const heading = /^\s{0,3}#{1,6}\s+(.+?)\s*#*\s*$/.exec(line);
    if (heading) {
      flush();
      blocks.push({kind: 'heading', text: heading[1]!});
      continue;
    }
    if (line.includes('|') && isTableRule(lines[index + 1])) {
      flush();
      const header = cells(line);
      const rows: string[][] = [];
      index++;
      while (index + 1 < lines.length && lines[index + 1]!.includes('|') && lines[index + 1]!.trim()) rows.push(cells(lines[++index]!));
      blocks.push({kind: 'table', header, rows});
      continue;
    }
    const bullet = /^\s*(?:[-*•]|(\d+)[.)])\s+(.*)$/.exec(line);
    if (bullet) {
      flush();
      const ordered = bullet[1] !== undefined;
      const items = [bullet[2]!];
      while (index + 1 < lines.length) {
        const next = /^\s*(?:[-*•]|(\d+)[.)])\s+(.*)$/.exec(lines[index + 1]!);
        if (!next || (next[1] !== undefined) !== ordered) break;
        items.push(next[2]!);
        index++;
      }
      blocks.push({kind: 'list', ordered, items});
      continue;
    }
    const quote = /^\s*>\s?(.*)$/.exec(line);
    if (quote) {
      flush();
      const quoted = [quote[1]!];
      while (index + 1 < lines.length && /^\s*>/.test(lines[index + 1]!)) quoted.push(lines[++index]!.replace(/^\s*>\s?/, ''));
      blocks.push({kind: 'quote', text: quoted.join('\n')});
      continue;
    }
    paragraph.push(line);
  }
  flush();
  return blocks;
}

/** Whether a name is one `@` can reach: a member, or a numbered group's base name. */
export function memberMatcher(members: readonly Pick<SwarmMember, 'name'>[]): (name: string) => boolean {
  const names = new Set<string>([PERSON]);
  for (const member of members) {
    names.add(member.name.toLowerCase());
    names.add(baseName(member.name.toLowerCase()));
  }
  return name => names.has(name.toLowerCase());
}

// ---- The feed

export type FeedItem =
  | {type: 'post'; key: string; message: SwarmMessage; isContinued: boolean}
  | {type: 'control'; key: string; message: SwarmMessage}
  | {type: 'unread'; key: string};

/** Posts by one member, one after another in one channel within five minutes, read as one: only the first shows who. */
const GROUPED_MS = 5 * 60_000;

/**
 * The feed oldest first: control messages as dividers, the "new since you looked" line before the first post past
 * `seen` that someone else wrote, and each post marked when it continues the one above (same author, channel and kind,
 * close in time). A brief is never a continuation: it is an assignment and reads as its own card.
 */
export function feedOf(messages: readonly SwarmMessage[], seen: number | undefined): FeedItem[] {
  const items: FeedItem[] = [];
  const unreadAt = seen === undefined ? undefined : firstUnread(messages, seen);
  let previous: SwarmMessage | undefined;
  for (const message of messages) {
    if (message.seq === unreadAt) {
      items.push({type: 'unread', key: `unread:${message.seq}`});
      previous = undefined;
    }
    if (isNotice(message)) {
      items.push({type: 'control', key: `m${message.seq}`, message});
      previous = undefined;
      continue;
    }
    const isContinued = previous !== undefined && message.kind !== 'brief' && previous.kind !== 'brief' && previous.kind === message.kind && previous.agent === message.agent &&
      (previous.channel || 'main') === (message.channel || 'main') && Date.parse(message.time) - Date.parse(previous.time) < GROUPED_MS;
    items.push({type: 'post', key: `m${message.seq}`, message, isContinued});
    previous = message;
  }
  return items;
}

/** A line of the swarm's own (a channel change, Stop, a kill or model switch the person made): told quietly, never as a post. */
export const isNotice = (message: Pick<SwarmMessage, 'kind'>): boolean => message.kind === 'control' || message.kind === 'system';

/** The first post the person has not seen: past `seen`, by a member, not one of the swarm's own lines. */
export function firstUnread(messages: readonly SwarmMessage[], seen: number): number | undefined {
  return messages.find(message => message.seq > seen && !isNotice(message) && message.agent !== PERSON)?.seq;
}

/** How many posts past `seen` the person has not seen. */
export const unreadCount = (messages: readonly SwarmMessage[], seen: number): number =>
  messages.filter(message => message.seq > seen && !isNotice(message) && message.agent !== PERSON).length;

export type FeedFilter = {channel?: string | undefined; members?: ReadonlySet<string>; query?: string; mentionsOnly?: string | undefined};

/** The posts a filter keeps: one channel, some members (by author or by a mention of them), and text containing the query. */
export function filtered(messages: readonly SwarmMessage[], filter: FeedFilter): SwarmMessage[] {
  const needle = filter.query?.trim().toLocaleLowerCase();
  return messages.filter(message => {
    if (filter.channel && (message.channel || 'main') !== filter.channel) return false;
    if (filter.members?.size && !filter.members.has(message.agent) && !message.mentions.some(name => filter.members!.has(name))) return false;
    if (needle && !`${message.agent} ${message.text} #${message.seq}`.toLocaleLowerCase().includes(needle)) return false;
    return true;
  });
}

/** Two pages of the board as one, each seq once, oldest first. */
export function merged(...pages: readonly (readonly SwarmMessage[])[]): SwarmMessage[] {
  const bySeq = new Map<number, SwarmMessage>();
  for (const page of pages) for (const message of page) bySeq.set(message.seq, message);
  return [...bySeq.values()].sort((a, b) => a.seq - b.seq);
}

/** What a live `message` event does to the board as held: the next post is appended, one already held is ignored, and
 * a gap (an event missed) asks for the board again. */
export function liveStep(head: number, message: SwarmMessage | undefined): 'append' | 'ignore' | 'refetch' {
  if (!message) return 'refetch';
  if (message.seq <= head) return 'ignore';
  return message.seq === head + 1 ? 'append' : 'refetch';
}

// ---- The composer's `@` list

// ---- The mention graph

export type GraphNode = {name: string; role: SwarmMember['role']; state: SwarmMember['state']; x: number; y: number; r: number; sent: number; received: number};
export type GraphLine = {key: string; from: string; to: string; count: number; d: string; width: number; label: {x: number; y: number}};
export type GraphLayout = {nodes: GraphNode[]; lines: GraphLine[]; most: number};

/**
 * Members on a circle with the coordinator at its centre, and an arrow for each who-mentions-whom, as thick as its share
 * of the most mentions. Arrows curve to their right, so the two directions between a pair never overlap. `hidesQuiet`
 * leaves out members in no edge (the coordinator stays); killed members are left out unless `showsKilled`.
 */
export function graphLayout(members: readonly SwarmMember[], edges: readonly GraphEdge[], {width, height, hidesQuiet = false, showsKilled = false}: {width: number; height: number; hidesQuiet?: boolean; showsKilled?: boolean}): GraphLayout {
  const shown = members.filter(member => showsKilled || member.state !== 'killed');
  const names = new Set(shown.map(member => member.name));
  const kept = edges.filter(edge => edge.from !== edge.to && edge.count > 0 && names.has(edge.from) && names.has(edge.to));
  const linked = new Set(kept.flatMap(edge => [edge.from, edge.to]));
  const placed = shown.filter(member => !hidesQuiet || member.role === 'coordinator' || linked.has(member.name));
  const placedNames = new Set(placed.map(member => member.name));
  const lines = kept.filter(edge => placedNames.has(edge.from) && placedNames.has(edge.to));
  const most = Math.max(1, ...lines.map(edge => edge.count));
  const centre = {x: width / 2, y: height / 2};
  const hub = placed.find(member => member.role === 'coordinator');
  const ring = placed.filter(member => member !== hub);
  const radius = Math.max(80, Math.min(width, height) / 2 - 56);
  const sent = (name: string) => lines.filter(edge => edge.from === name).reduce((sum, edge) => sum + edge.count, 0);
  const received = (name: string) => lines.filter(edge => edge.to === name).reduce((sum, edge) => sum + edge.count, 0);
  const size = (name: string, base: number) => base + Math.min(8, Math.log2(1 + sent(name) + received(name)) * 2);
  const nodes: GraphNode[] = placed.map(member => {
    const index = ring.indexOf(member);
    // One member alone sits on the ring's top; none on the ring leaves the hub at the centre.
    const angle = -Math.PI / 2 + (index * 2 * Math.PI) / Math.max(1, ring.length);
    const point = member === hub || (hub === undefined && ring.length === 1) ? centre : {x: centre.x + Math.cos(angle) * radius, y: centre.y + Math.sin(angle) * radius};
    return {name: member.name, role: member.role, state: member.state, x: round(point.x), y: round(point.y), r: round(size(member.name, member === hub ? 24 : 18)), sent: sent(member.name), received: received(member.name)};
  });
  const at = new Map(nodes.map(node => [node.name, node]));
  return {
    nodes,
    most,
    lines: lines.map(edge => {
      const from = at.get(edge.from)!, to = at.get(edge.to)!;
      const dx = to.x - from.x, dy = to.y - from.y;
      const length = Math.hypot(dx, dy) || 1;
      // The control point sits off the chord's middle, on the arrow's right.
      const bend = Math.min(48, length * 0.16);
      const control = {x: (from.x + to.x) / 2 - (dy / length) * bend, y: (from.y + to.y) / 2 + (dx / length) * bend};
      const toward = (node: GraphNode, gap: number) => {
        const ax = control.x - node.x, ay = control.y - node.y, reach = Math.hypot(ax, ay) || 1;
        return {x: round(node.x + (ax / reach) * (node.r + gap)), y: round(node.y + (ay / reach) * (node.r + gap))};
      };
      const start = toward(from, 2), end = toward(to, 5);
      return {
        key: `${edge.from}>${edge.to}`,
        from: edge.from,
        to: edge.to,
        count: edge.count,
        d: `M${start.x},${start.y} Q${round(control.x)},${round(control.y)} ${end.x},${end.y}`,
        width: round(1 + 2.5 * Math.sqrt(edge.count / most)),
        // The curve's midpoint: a quadratic's at t=½ is a quarter of each end and half its control point.
        label: {x: round((start.x + end.x) / 4 + control.x / 2), y: round((start.y + end.y) / 4 + control.y / 2)},
      };
    }),
  };
}

const round = (value: number) => Math.round(value * 10) / 10;

// ---- The narrator's Overview

const text = (value: unknown): string | undefined => (typeof value === 'string' && value.trim() ? value.trim() : undefined);
const record = (value: unknown): Record<string, unknown> | undefined => (value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined);
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
const count = (value: unknown): number | undefined => (typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined);

function refsOf(value: unknown): ViewRef[] {
  return list(value).flatMap((entry): ViewRef[] => {
    const ref = record(entry);
    const seq = count(ref?.seq), member = text(ref?.member);
    return seq !== undefined ? [{seq}] : member ? [{member}] : [];
  });
}

function itemOf(value: unknown, index: number, prefix: string): ViewItem | undefined {
  const item = record(value);
  if (!item) return undefined;
  const short = record(item.short);
  const title = text(short?.title) ?? text(item.title) ?? text(item.text);
  if (!title) return undefined;
  const line = text(short?.line) ?? text(item.why) ?? text(item.line) ?? text(item.note);
  return {id: text(item.id) ?? `${prefix}-${index}`, title, refs: refsOf(item.refs), ...(line && line !== title ? {line} : {}), ...(text(item.kind) ? {kind: text(item.kind)!.toLowerCase()} : {}), ...(text(item.severity) ? {severity: text(item.severity)!.toLowerCase()} : {})};
}

function progressOf(value: unknown): {done: number; total: number} | undefined {
  const progress = record(value);
  const done = count(progress?.done), total = count(progress?.total);
  return done !== undefined && total !== undefined && total > 0 ? {done: Math.min(done, total), total} : undefined;
}

function workstreamOf(value: unknown, index: number): ViewWorkstream | undefined {
  const stream = record(value);
  if (!stream) return undefined;
  const short = record(stream.short);
  const title = text(short?.title) ?? text(stream.title);
  if (!title) return undefined;
  const note = text(short?.line) ?? text(stream.note);
  const progress = progressOf(stream.progress);
  return {id: text(stream.id) ?? `ws-${index}`, title, owners: list(stream.owners).flatMap(owner => text(owner) ?? []), state: text(stream.state)?.toLowerCase() ?? 'queued', refs: refsOf(stream.refs), ...(note ? {note} : {}), ...(progress ? {progress} : {})};
}

const KIND_RANK: Readonly<Record<string, number>> = {decision: 0, failure: 1, review: 2, stuck: 3, quota: 4, error: 4, fyi: 5};
const SEVERITY_RANK: Readonly<Record<string, number>> = {critical: 0, high: 0, med: 1, medium: 1, low: 2};

/** Attention as the narrator ranks it: decision, failure, review, stuck, quota or error, then fyi; the more severe first. */
export const rankedAttention = (items: readonly ViewItem[]): ViewItem[] =>
  [...items].sort((a, b) => (KIND_RANK[a.kind ?? 'fyi'] ?? 5) - (KIND_RANK[b.kind ?? 'fyi'] ?? 5) || (SEVERITY_RANK[a.severity ?? 'low'] ?? 2) - (SEVERITY_RANK[b.severity ?? 'low'] ?? 2));

/** The narrator's view.json as the Overview draws it, or undefined when it says nothing yet. Anything malformed is left
 * out, never thrown: the narrator is a model writing JSON. A thread names its workstreams and attention in place or by id. */
export function viewOf(raw: unknown): SwarmView | undefined {
  const view = record(raw);
  if (!view) return undefined;
  const workstreams = list(view.workstreams).flatMap((each, index) => workstreamOf(each, index) ?? []);
  const attention = list(view.attention).flatMap((each, index) => itemOf(each, index, 'att') ?? []);
  const byId = <Item extends {id: string}>(items: readonly Item[], value: unknown, make: (value: unknown, index: number) => Item | undefined, index: number) =>
    typeof value === 'string' ? items.find(item => item.id === value) : make(value, index);
  const threads: ViewThread[] = list(view.threads).flatMap((each, index) => {
    const thread = record(each);
    const title = text(thread?.title);
    if (!thread || !title) return [];
    return [{
      id: text(thread.id) ?? `t-${index}`,
      title,
      ...(text(thread.goal) ? {goal: text(thread.goal)!} : {}),
      ...(text(thread.now) ? {now: text(thread.now)!} : {}),
      workstreams: list(thread.workstreams).flatMap((stream, at) => byId(workstreams, stream, workstreamOf, at) ?? []),
      attention: rankedAttention(list(thread.attention).flatMap((item, at) => byId(attention, item, (value, i) => itemOf(value, i, `${index}-att`), at) ?? [])),
    }];
  });
  const goal = record(view.goal);
  const phase = record(view.phase);
  const phaseLabel = text(phase?.label), phaseIndex = count(phase?.index), phaseTotal = count(phase?.total);
  const now: Record<string, string> = {};
  for (const [name, words] of Object.entries(record(view.now) ?? {})) if (text(words)) now[name] = text(words)!;
  const result: SwarmView = {
    asOfSeq: count(view.as_of_seq) ?? 0,
    now,
    attention: rankedAttention(attention),
    workstreams,
    threads,
    milestones: list(view.milestones).flatMap((each, index) => itemOf(each, index, 'm') ?? []),
    risks: list(view.risks).flatMap((each, index) => itemOf(each, index, 'r') ?? []),
    ...(text(view.updated_at) ? {updatedAt: text(view.updated_at)!} : {}),
    ...(text(view.headline) ? {headline: text(view.headline)!} : {}),
    ...(goal && text(goal.title) ? {goal: {title: text(goal.title)!, ...(text(goal.line) ? {line: text(goal.line)!} : {})}} : {}),
    ...(text(view.running_summary) ? {runningSummary: text(view.running_summary)!} : {}),
    ...(phaseLabel ? {phase: {label: phaseLabel, index: phaseIndex ?? 0, total: phaseTotal ?? 0}} : {}),
    ...(progressOf(view.progress) ? {progress: progressOf(view.progress)!} : {}),
  };
  const saysAnything = result.headline || result.goal || result.runningSummary || result.phase || result.progress || result.attention.length || result.workstreams.length || result.threads.length || result.milestones.length || result.risks.length;
  return saysAnything ? result : undefined;
}

/** A thread's state, from its workstreams: the narrator orders threads blocked, active, queued, done. */
export function threadState(thread: Pick<ViewThread, 'workstreams'>): string {
  const states = thread.workstreams.map(stream => stream.state);
  for (const state of ['failed', 'blocked', 'review', 'active', 'queued']) if (states.includes(state)) return state;
  return states.length ? 'done' : 'active';
}

// ---- Summaries

/** "3 working · 2 waiting": the members by state, those with none left out. */
export function stateSummary(counts: Pick<SwarmCounts, 'working' | 'waiting' | 'stopped' | 'killed'>): string {
  const parts = [
    counts.working ? t('{1} working', counts.working) : '',
    counts.waiting ? t('{1} waiting', counts.waiting) : '',
    counts.stopped ? t('{1} stopped', counts.stopped) : '',
  ].filter(Boolean);
  if (!parts.length && counts.killed) parts.push(t('{1} stopped', counts.killed));
  return parts.join(' · ');
}

/** Counts from members as held, for a page whose summary may lag the roster. */
export function countsOf(members: readonly Pick<SwarmMember, 'state'>[]): SwarmCounts {
  const counts: SwarmCounts = {working: 0, waiting: 0, stopped: 0, killed: 0, total: members.length};
  for (const member of members) counts[member.state] += 1;
  return counts;
}

/** A post's first line, short enough for a preview: mentions kept, markup taken out. */
export function previewOf(text: string, most = 140): string {
  const line = text.replace(/```[\s\S]*?```/g, ' ').replace(/\[(?:done|stall|quota|blocked|error|failed|needs-you)\]/gi, '').replace(/`+|\*\*|__/g, '').replace(/^\s*(?:#{1,6}|>|[-*•])\s+/gm, '').replace(/\s+/g, ' ').trim();
  return line.length > most ? `${line.slice(0, most - 1).trimEnd()}…` : line;
}

export type MemberActivity = {member: SwarmMember; latest: SwarmMessage | undefined};

/** The Overview without a narrator: who is doing what (working first, then waiting, stopped), each with their latest
 * post, and the latest `[done]` reports and warnings, newest first. Killed members are left out. */
export function autoSummary(members: readonly SwarmMember[], messages: readonly SwarmMessage[], most = 5): {activity: MemberActivity[]; done: SwarmMessage[]; warnings: SwarmMessage[]} {
  const latestBy = new Map<string, SwarmMessage>();
  for (const message of messages) if (message.kind !== 'control') latestBy.set(message.agent, message);
  const order: Readonly<Record<string, number>> = {working: 0, waiting: 1, stopped: 2, killed: 3};
  const activity = members
    .filter(member => member.state !== 'killed')
    .map(member => ({member, latest: latestBy.get(member.name)}))
    .sort((a, b) => order[a.member.state]! - order[b.member.state]! || (b.latest?.seq ?? 0) - (a.latest?.seq ?? 0));
  const newest = [...messages].reverse();
  return {
    activity,
    done: newest.filter(message => toneOf(message.text) === 'done').slice(0, most),
    // A warning still stands while it is its author's latest post.
    warnings: newest.filter(message => (toneOf(message.text) === 'warning' || toneOf(message.text) === 'error') && latestBy.get(message.agent) === message).slice(0, most),
  };
}

/** Where the person last looked at a swarm's board, kept per swarm in the page's storage. */
export const seenKey = (swarmId: string): string => `aux.swarm.seen.${swarmId}`;

const WORKER_NAME = /^[a-z0-9][a-z0-9_-]{0,23}$/;
const RESERVED_WORKER_NAMES: ReadonlySet<string> = new Set(['all', 'here', 'you', 'aux', 'coordinator']);

/** Why a new worker can't take `name`, or undefined when it can: the daemon's own rule (swarm/names.ts). */
export function workerNameProblem(name: string): string | undefined {
  if (!name) return t('Name the worker.');
  if (!WORKER_NAME.test(name)) return t('Use up to 24 lowercase letters, digits, - or _, starting with a letter or digit.');
  if (RESERVED_WORKER_NAMES.has(name) || name.startsWith('coordinator-')) return t('{1} is reserved.', name);
  return undefined;
}

/** A comma-separated list of channels, each without its `#`; blanks dropped. */
export const channelsOf = (text: string): string[] => [...new Set(text.split(',').map(each => each.trim().replace(/^#/, '')).filter(Boolean))];

/** The `@name` being typed where the caret is: where its `@` stands and what follows it so far. */
export function mentionAt(text: string, caret: number): {start: number; query: string} | undefined {
  const match = /(^|\s)@([a-z0-9_-]*)$/i.exec(text.slice(0, caret));
  return match ? {start: caret - match[2]!.length - 1, query: match[2]!.toLowerCase()} : undefined;
}

/** `@name ` put in at the caret, in place of the `@…` being typed there, with a space before it when it would touch a word. */
export function insertMention(text: string, caret: number, name: string): {text: string; caret: number} {
  const typing = mentionAt(text, caret);
  const start = typing?.start ?? caret;
  const before = text.slice(0, start), after = text.slice(caret);
  const mention = `${before && !/\s$/.test(before) ? ' ' : ''}@${name}${/^\s/.test(after) ? '' : ' '}`;
  return {text: before + mention + after, caret: before.length + mention.length + (/^\s/.test(after) ? 1 : 0)};
}
