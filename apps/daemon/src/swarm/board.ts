import {appendFileSync, closeSync, existsSync, fstatSync, fsyncSync, linkSync, mkdirSync, openSync, readFileSync, readSync, renameSync, rmSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import {channelProblem, isFinalDone, isGroupMember, mentionsMember, parseMentions} from './names.ts';

export type Role = 'coordinator' | 'worker' | 'narrator' | 'monitor';
export type MemberState = 'working' | 'waiting' | 'stopped' | 'killed';
export type WakeMode = 'mentions' | 'anything';
export type WorkspaceMode = 'inherit' | 'share' | 'branch';
export type StopReasonKind = 'error' | 'quota' | 'aborted' | 'interrupted' | 'restart' | 'user_stop';
export interface StopReason {kind: StopReasonKind; message: string; at: string}
/** `user` is read from older boards only: the person no longer posts (they talk to the coordinator in its chat). */
export type MessageKind = 'message' | 'brief' | 'system' | 'control' | 'user';

export interface BoardMessage {
  seq: number;
  agent: string;
  text: string;
  time: string;
  channel: string;
  kind: MessageKind;
  mentions: string[];
  channelMentions: string[];
  all: boolean;
  control?: {op: string; channel: string; topic?: string; members?: string[]};
}

export interface Member {
  name: string;
  role: Role;
  sessionId: string;
  state: MemberState;
  wakeMode: WakeMode;
  model: {provider: string; modelId: string} | null;
  channels: string[];
  /** Where it works; `branch` the branch of its own checkout (`workspace` branch), which it commits to. */
  workspace: {mode: WorkspaceMode; path: string; branch?: string};
  addedBy: string;
  lastReadSeq: number;
  lastPostSeq: number | null;
  /** When it parked (ISO), while it waits; restored as a waiter when the daemon starts. */
  waitSince: string | null;
  /** The sequence its wait counts from. */
  waitFrom: number;
  createdAt: string;
  killedAt: string | null;
  tokens?: {input: number; output: number};
  /** Its last turn failed on its provider's quota; switching its model clears it. */
  quotaPaused?: boolean;
  /** Why this member last stopped or paused abnormally; cleared once it runs or parks cleanly. */
  stopReason?: StopReason | null;
  /** A chat of the person's own that joined (`swarm{action:"join"}`), not one the swarm made: its role is in `promptFor`. */
  joined?: boolean;
}

export interface Channel {name: string; topic: string; creator: string; subscribers: string[]; archived: boolean; createdAt: string}

export interface SwarmMeta {version: 1; id: string; coordinatorId: string; title: string; cwd: string; createdAt: string; updatedAt: string; head: number; done: boolean;
  /** The person's Stop: nothing wakes on a timer until they or a member start work again. */
  stopped?: boolean;
  /** Hidden from the list and let go of; nothing in it runs until it is unarchived. */
  archivedAt?: string | null;
  folder?: string}

/** The largest post, the one a runaway model can't exceed. */
export const MAX_POST_BYTES = 16_000;
const now = () => new Date().toISOString();

const fsyncPath = (target: string, flags: string) => {
  const fd = openSync(target, flags);
  try { fsyncSync(fd); } finally { closeSync(fd); }
};
/** Replaces a file whole, durable on return: the new copy is synced before it takes the name, and the folder after. The
 * copy it replaces stays as `.bak` (a link, so no second write), the one a torn or emptied file is read from. */
function writeAtomic(file: string, value: unknown) {
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, typeof value === 'string' ? value : `${JSON.stringify(value, null, 2)}\n`);
  fsyncPath(tmp, 'r+');
  if (existsSync(file)) {
    rmSync(`${file}.bak`, {force: true});
    linkSync(file, `${file}.bak`);
  }
  renameSync(tmp, file);
  fsyncPath(path.dirname(file), 'r');
}
/** A JSON file, else its `.bak` when it is torn, emptied or fails `valid`; `fallback` only when neither file is there. A file
 * there that nothing can read is kept as `.torn` and the caller told, never read as empty without a word. */
function readJson<T>(file: string, fallback: T, warn: Warn, valid: (value: T) => boolean = () => true): T {
  let present = false;
  for (const each of [file, `${file}.bak`]) {
    let text: string;
    try { text = readFileSync(each, 'utf8'); } catch { continue; }
    present = true;
    try {
      const value = JSON.parse(text) as T;
      if (!valid(value)) continue;
      if (each !== file) warn(`[swarm] ${path.basename(file)} was torn; read its last good copy`, {file});
      return value;
    } catch {}
  }
  if (present) {
    if (existsSync(file)) renameSync(file, `${file}.torn`);
    warn(`[swarm] ${path.basename(file)} and its last good copy are unreadable; kept as .torn`, {file});
  }
  return fallback;
}
/** The last whole lines of a file, newest first: a board's head and newest post without reading all of it. */
function tailLines(file: string, bytes = 256 * 1024): string[] {
  let fd: number;
  try { fd = openSync(file, 'r'); } catch { return []; }
  try {
    const size = fstatSync(fd).size, start = Math.max(0, size - bytes), buffer = Buffer.alloc(size - start);
    readSync(fd, buffer, 0, buffer.length, start);
    const lines = buffer.toString('utf8').split('\n');
    if (start > 0) lines.shift();
    return lines.filter(line => line.trim()).reverse();
  } finally {
    closeSync(fd);
  }
}
const parsed = (line: string) => { try { return JSON.parse(line) as BoardMessage; } catch { return undefined; } };

export type Write = <R>(work: () => R) => R;
const direct: Write = work => work();
export type Warn = (message: string, details?: Record<string, unknown>) => void;

export class SwarmBoard {
  readonly dir: string;
  readonly #write: Write;
  meta: SwarmMeta;
  members: Record<string, Member>;
  channels: Record<string, Channel>;
  /** Read from disk on first use and let go by `release`, so a daemon holding many old swarms holds only their records. */
  #messages: BoardMessage[] | undefined;
  /** The mention graph so far: counts through `through`, for `names` members. */
  #edges: {counts: Map<string, number>; through: number; names: number} | undefined;
  view: Record<string, unknown> | null;

  private constructor(dir: string, meta: SwarmMeta, members: Record<string, Member>, channels: Record<string, Channel>, messages: BoardMessage[] | undefined, view: Record<string, unknown> | null, write: Write) {
    this.dir = dir;
    this.#write = write;
    this.meta = meta;
    this.members = members;
    this.channels = channels;
    this.#messages = messages;
    this.view = view;
  }

  static exists(dir: string) {
    return existsSync(path.join(dir, 'swarm.json'));
  }

  /** A new swarm with its coordinator. */
  static create(dir: string, input: {id: string; coordinatorId: string; title: string; cwd: string; model: Member['model']}, write: Write = direct) {
    write(() => mkdirSync(dir, {recursive: true}));
    const at = now();
    const meta: SwarmMeta = {version: 1, id: input.id, coordinatorId: input.coordinatorId, title: input.title, cwd: input.cwd, createdAt: at, updatedAt: at, head: 0, done: false};
    const coordinator: Member = {...coordinatorOf(meta, input.model), state: 'working'};
    const main: Channel = {name: 'main', topic: 'Everything', creator: 'coordinator', subscribers: [], archived: false, createdAt: at};
    const board = new SwarmBoard(dir, meta, {coordinator}, {main}, [], null, write);
    write(() => writeAtomic(path.join(dir, 'board.jsonl'), ''));
    board.#saveAll();
    return board;
  }

  static load(dir: string, write: Write = direct, warn: Warn = () => {}) {
    const meta = readJson<SwarmMeta | null>(path.join(dir, 'swarm.json'), null, warn, value => !!value?.id && !!value.coordinatorId);
    if (!meta) throw new Error(`No swarm at ${dir}`);
    let members = readJson<{members?: Record<string, Member>}>(path.join(dir, 'members.json'), {}, warn, value => !!value?.members?.coordinator).members;
    // A roster lost with its copy: the coordinator is rebuilt from the swarm's record; the rest stay out until re-added.
    if (!members?.coordinator) {
      warn('[swarm] the roster was lost; only the coordinator was rebuilt', {dir});
      members = {coordinator: coordinatorOf(meta, null)};
    }
    const channels = readJson<{channels?: Record<string, Channel>}>(path.join(dir, 'channels.json'), {}, warn).channels ?? {};
    channels.main ??= {name: 'main', topic: 'Everything', creator: 'coordinator', subscribers: [], archived: false, createdAt: meta.createdAt};
    // The head is the board's: a crash between the append and the meta write never reuses a sequence.
    const newest = tailLines(path.join(dir, 'board.jsonl')).map(parsed).find(Boolean);
    meta.head = Math.max(meta.head ?? 0, newest?.seq ?? 0);
    return new SwarmBoard(dir, meta, members, channels, undefined, readJson(path.join(dir, 'view.json'), null, warn), write);
  }

  get head() { return this.meta.head; }
  get messages(): readonly BoardMessage[] { return this.#loaded(); }

  #loaded() {
    if (this.#messages) return this.#messages;
    const messages: BoardMessage[] = [];
    let text = '';
    try { text = readFileSync(path.join(this.dir, 'board.jsonl'), 'utf8'); } catch {}
    // A torn last line (a crash mid-append) is skipped; every whole line before it stands.
    for (const line of text.split('\n')) if (line.trim()) { const message = parsed(line); if (message) messages.push(message); }
    return this.#messages = messages;
  }

  /** Lets go of the posts held in memory; the next read loads them again. */
  release() {
    this.#messages = undefined;
    this.#edges = undefined;
  }

  /** The newest post that isn't a channel change, without loading the board. */
  lastMessage(): BoardMessage | null {
    if (this.#messages) return this.#messages.findLast(message => !message.control) ?? null;
    return tailLines(path.join(this.dir, 'board.jsonl')).map(parsed).find(message => message && !message.control)
      ?? this.messages.findLast(message => !message.control) ?? null;
  }

  #saveMeta() {
    this.meta.updatedAt = now();
    this.#write(() => writeAtomic(path.join(this.dir, 'swarm.json'), this.meta));
  }
  saveMembers() {
    this.#write(() => writeAtomic(path.join(this.dir, 'members.json'), {title: this.meta.title, members: this.members}));
  }
  #saveChannels() {
    this.#write(() => writeAtomic(path.join(this.dir, 'channels.json'), {channels: this.channels}));
  }
  #saveAll() {
    this.#saveMeta();
    this.saveMembers();
    this.#saveChannels();
  }

  setTitle(title: string) {
    this.meta.title = title;
    this.#saveMeta();
    this.saveMembers();
  }

  /** The person's Stop, the archive and the swarm's folder, as the swarm's record keeps them. */
  setMeta(patch: Pick<Partial<SwarmMeta>, 'stopped' | 'archivedAt' | 'folder'>) {
    if (Object.entries(patch).every(([field, value]) => this.meta[field as keyof SwarmMeta] === value)) return;
    Object.assign(this.meta, patch);
    this.#saveMeta();
  }

  member(name: string): Member | undefined {
    return Object.hasOwn(this.members, name) ? this.members[name] : undefined;
  }
  memberBySession(sessionId: string) {
    return Object.values(this.members).find(member => member.sessionId === sessionId);
  }
  updateMember(name: string, patch: Partial<Member>) {
    const member = this.member(name);
    if (!member) throw new Error(`unknown member: ${name}`);
    Object.assign(member, patch);
    this.saveMembers();
    return member;
  }
  addMember(member: Member) {
    if (this.member(member.name)) throw new Error(`name already in use: ${member.name}`);
    this.members[member.name] = member;
    this.saveMembers();
  }
  /** Members named exactly, or every copy of a numbered group by its base name. */
  resolveNames(name: string): string[] {
    if (this.member(name)) return [name];
    return Object.keys(this.members).filter(each => each.startsWith(`${name}-`) && isGroupMember(each));
  }

  /** Whether a mention reaches a member: its name, or a numbered group's base name. */
  addresses(name: string) {
    return this.resolveNames(name).length > 0;
  }

  /** The channels a member reads: everything for the coordinator, narrator and monitor (and the person), else main, its own,
   * and the archived ones it was in (still readable, no longer its own). */
  visibleChannels(viewer: string | undefined): Set<string> {
    const member = viewer ? this.member(viewer) : undefined;
    if (!member || member.role !== 'worker') return new Set(Object.keys(this.channels));
    const archived = Object.values(this.channels).filter(channel => channel.archived && channel.subscribers.includes(member.name)).map(channel => channel.name);
    return new Set(['main', ...member.channels, ...archived].filter(channel => Object.hasOwn(this.channels, channel)));
  }

  /** A member's live channels, its home first: archived ones are never posted to or handed on. */
  liveChannels(member: Member) {
    return member.channels.filter(channel => this.channels[channel] && !this.channels[channel].archived);
  }

  /** Whether a message is in a viewer's view: its channels, or a post that names it. Control posts are never unread. */
  visibleTo(message: BoardMessage, viewer: string | undefined, channels = this.visibleChannels(viewer)) {
    if (!viewer || channels.has(message.channel)) return true;
    return mentionsMember({names: message.mentions, channels: message.channelMentions, all: message.all}, viewer);
  }

  /** Posts after `since` a member hasn't read: its view, without control messages, optionally one channel (`*` all it sees). */
  unread(viewer: string, since: number, channel?: string): BoardMessage[] {
    const channels = this.visibleChannels(viewer);
    return this.#after(since).filter(message => !message.control && this.visibleTo(message, viewer, channels)
      && (!channel || channel === '*' || message.channel === channel));
  }

  #after(since: number) {
    // Sequences are dense from 1, so the first index after `since` is `since` unless a line was torn.
    const messages = this.#loaded();
    let start = Math.min(Math.max(0, since), messages.length);
    while (start > 0 && messages[start - 1]!.seq > since) start--;
    while (start < messages.length && messages[start]!.seq <= since) start++;
    return messages.slice(start);
  }

  bySeqs(seqs: readonly number[]) {
    const wanted = new Set(seqs);
    return this.#loaded().filter(message => wanted.has(message.seq));
  }

  /** A page of the board for the person's views: newest `limit` before `before`, or everything after `since`. */
  page({since, before, limit = 200, channel}: {since?: number | undefined; before?: number | undefined; limit?: number | undefined; channel?: string | undefined}) {
    let rows = since !== undefined ? this.#after(since) : this.#loaded();
    if (before !== undefined) rows = rows.filter(message => message.seq < before);
    if (channel) rows = rows.filter(message => message.channel === channel);
    const hasEarlier = since === undefined && rows.length > limit;
    return {messages: since !== undefined ? rows.slice(0, limit) : rows.slice(-limit), hasEarlier};
  }

  /** Checks and appends a post; `unknownMentions` names what in it reaches nobody. */
  post(input: {agent: string; text: string; channel?: string | undefined; kind?: MessageKind; control?: BoardMessage['control']}): BoardMessage {
    const {agent, text, kind = 'message', control} = input, channel = input.channel || 'main';
    if (typeof text !== 'string' || !text.trim()) throw new Error('text is required');
    if (Buffer.byteLength(text) > MAX_POST_BYTES) throw new Error(`message too long (${MAX_POST_BYTES} bytes at most)`);
    const target = Object.hasOwn(this.channels, channel) ? this.channels[channel] : undefined;
    if (!target) throw new Error(`unknown channel: ${channel}`);
    if (target.archived) throw new Error(`channel is archived: ${channel}`);
    const parsed = parseMentions(text);
    if (!control) {
      if (parsed.all && channel !== 'main') throw new Error('@all belongs in main');
      if (parsed.channels.includes('main')) throw new Error('@#main is @all: write @all');
    }
    const message: BoardMessage = {seq: this.meta.head + 1, agent, text, time: now(), channel, kind, mentions: parsed.names, channelMentions: parsed.channels, all: parsed.all, ...control ? {control} : {}};
    const messages = this.#loaded();
    this.#write(() => appendFileSync(path.join(this.dir, 'board.jsonl'), `${JSON.stringify(message)}\n`));
    messages.push(message);
    this.meta.head = message.seq;
    // The coordinator's final [done] finishes the swarm and any other post of its own opens it again; the narrator's or a
    // worker's answer to the [done] does not.
    if (agent === 'coordinator' && kind !== 'control' && kind !== 'system') this.meta.done = isFinalDone(text, name => this.addresses(name));
    this.#saveMeta();
    const author = this.member(agent);
    if (author && author.role !== 'narrator' && author.role !== 'monitor' && kind !== 'control') {
      author.lastPostSeq = message.seq;
      this.saveMembers();
    }
    return message;
  }

  /** Mentions in a post that reach nobody: a typo there parks the swarm, so the author is told at once. */
  unknownMentions(message: BoardMessage) {
    const names = message.mentions.filter(name => !this.addresses(name));
    const channels = message.channelMentions.filter(each => !Object.hasOwn(this.channels, each));
    return [...names.map(name => `@${name}`), ...channels.map(each => `@#${each}`)];
  }

  createChannel(name: string, topic: string, creator: string) {
    const problem = channelProblem(name);
    if (problem) throw new Error(problem);
    if (Object.hasOwn(this.channels, name)) throw new Error(`channel already exists: ${name}`);
    const channel: Channel = {name, topic, creator, subscribers: [], archived: false, createdAt: now()};
    this.channels[name] = channel;
    this.#saveChannels();
    return {channel, message: this.post({agent: creator, text: `channel #${name} created${topic ? `: ${topic}` : ''}`, kind: 'control', control: {op: 'create', channel: name, topic}})};
  }

  archiveChannel(name: string, actor: string) {
    const channel = Object.hasOwn(this.channels, name) ? this.channels[name] : undefined;
    if (!channel) throw new Error(`unknown channel: ${name}`);
    if (name === 'main') throw new Error('main cannot be archived');
    if (actor !== 'coordinator' && channel.creator !== actor) throw new Error('only the creator or the coordinator archives a channel');
    channel.archived = true;
    this.#saveChannels();
    // Its subscribers keep reading it (visibleChannels), but it is no member's home or a channel handed to a helper.
    for (const member of Object.values(this.members)) member.channels = member.channels.filter(each => each !== name);
    this.saveMembers();
    return {channel, message: this.post({agent: actor, text: `channel #${name} archived`, kind: 'control', control: {op: 'archive', channel: name}})};
  }

  subscribe(name: string, channelName: string, on: boolean) {
    const channel = Object.hasOwn(this.channels, channelName) ? this.channels[channelName] : undefined;
    if (!channel) throw new Error(`unknown channel: ${channelName}`);
    if (channel.archived && on) throw new Error(`channel is archived: ${channelName}`);
    const subscribers = new Set(channel.subscribers);
    if (on) subscribers.add(name); else subscribers.delete(name);
    channel.subscribers = [...subscribers];
    this.#saveChannels();
    const member = this.member(name);
    if (member) {
      const mine = new Set(member.channels);
      if (on) mine.add(channelName); else mine.delete(channelName);
      member.channels = [...mine];
      this.saveMembers();
    }
    return {channel, message: this.post({agent: name, text: `${name} ${on ? 'subscribed to' : 'unsubscribed from'} #${channelName}`, kind: 'control', control: {op: on ? 'subscribe' : 'unsubscribe', channel: channelName, members: [name]}})};
  }

  writeView(view: Record<string, unknown>) {
    this.view = view;
    this.#write(() => writeAtomic(path.join(this.dir, 'view.json'), view));
  }

  /** Who mentions whom, for the graph: one edge per author and named member, counted. Kept between calls and carried
   * forward from the last post counted; counted again only when the roster changes. */
  mentionEdges() {
    const names = Object.keys(this.members);
    if (this.#edges?.names !== names.length) this.#edges = {counts: new Map(), through: 0, names: names.length};
    const {counts} = this.#edges;
    for (const message of this.#after(this.#edges.through)) {
      this.#edges.through = message.seq;
      if (message.control) continue;
      const parsed = {names: message.mentions, channels: message.channelMentions, all: message.all};
      for (const to of names) {
        if (to === message.agent || message.all) continue;
        if (!mentionsMember(parsed, to)) continue;
        const key = `${message.agent}\u0000${to}`;
        counts.set(key, (counts.get(key) ?? 0) + 1);
      }
    }
    return [...counts].map(([key, count]) => { const [from, to] = key.split('\u0000') as [string, string]; return {from, to, count}; });
  }
}

/** A message as members read it: `#seq @agent #channel: text`, every line after its first indented, so no text in a post
 * can begin a line that reads as another post. */
export const formatMessage = (message: BoardMessage) => `#${message.seq} @${message.agent}${message.channel !== 'main' ? ` #${message.channel}` : ''}: ${
  message.text.replace(/\r\n?|[\n\v\f\u0085\u2028\u2029]/g, '\n  ')}`;

function coordinatorOf(meta: SwarmMeta, model: Member['model']): Member {
  return {name: 'coordinator', role: 'coordinator', sessionId: meta.coordinatorId, state: 'waiting', wakeMode: 'mentions', model, channels: [],
    workspace: {mode: 'inherit', path: meta.cwd}, addedBy: 'you', lastReadSeq: meta.head, lastPostSeq: null, waitSince: null, waitFrom: meta.head, createdAt: meta.createdAt, killedAt: null};
}

/** Messages as text within a byte budget, oldest first; what doesn't fit is named so the reader pages on. */
export function fitMessages(messages: readonly BoardMessage[], limitBytes: number) {
  const lines: string[] = [];
  let used = 0, last = 0;
  for (const message of messages) {
    const line = formatMessage(message), size = Buffer.byteLength(line) + 1;
    if (used + size > limitBytes && lines.length) {
      return {text: `${lines.join('\n')}\n… [truncated after #${last}; call read_board with since:${last} for more]`, last, truncated: true};
    }
    lines.push(line);
    used += size;
    last = message.seq;
  }
  return {text: lines.join('\n'), last, truncated: false};
}
