import {SwarmPressure} from './pressure.ts';
import {readdirSync} from 'node:fs';
import path from 'node:path';
import {randomBytes, randomUUID} from 'node:crypto';
import {fitThinkingLevel} from '../../../shared/thinking-level.ts';
import {neutralise} from '../engine/agent-message.ts';
import {fitMessages, formatMessage, MAX_POST_BYTES, SwarmBoard, type BoardMessage, type Member, type MessageKind, type Role, type StopReason, type WakeMode, type WorkspaceMode, type Write} from './board.ts';
import {channelProblem, nameProblem} from './names.ts';
import {branchOf, type WorkspaceInspection} from './workspaces.ts';
import {assignment, BRIEF_LINE, coordinatorPrompt, JOIN_BRIEF, monitorPrompt, MONITOR_BRIEF, narratorPrompt, NARRATOR_BRIEF, TICK_TEXT, wakeText, workerPrompt} from './prompts.ts';
import {storageContext} from './storage.ts';
import {revives, wakeReason} from './wake.ts';

export const MAX_LIVE_WORKERS = 64;
export const READ_BOARD_BYTES = 60_000;
const WAKE_BYTES = 40_000;
const POSTS_PER_WINDOW = 20, POST_WINDOW_MS = 10_000;
export const MAX_VIEW_BYTES = 64_000;
export const TICK_MS = 3 * 60_000;
const QUIET_TICKS = 5;
/** The author of the swarm's own lines (Stop, a kill or a model switch the person made): never a member, never the person. */
export const SYSTEM_AUTHOR = 'aux';
/** A provider saying the account is out of quota or rate-limited (the original runtime's rule). */
const QUOTA = /RESOURCE_EXHAUSTED|quota|rate.?limit|exhausted/i;

export type Selection = {provider: string; modelId: string; thinkingLevel?: string; fastMode?: boolean};
type ChildAgent = {name: string; prompt: string; source?: string};
type ChatLike = {id: string; title?: string | null; status?: string; model?: Selection; cwd?: string; parentId?: string | null; updatedAt?: string | null};
type SystemMessage = {role: 'system-message'; kind: string; content: string; timestamp: number; metadata?: Record<string, unknown>};
type UserMessage = {role: 'user'; content: {type: 'text'; text: string}[]; timestamp: number};
type ModelChoice = {provider: string; id: string; name?: string; availableThinkingLevels?: readonly string[]};
type TranscriptMsg = {role: string; content?: unknown; timestamp?: number; toolCallId?: string; toolName?: string; isError?: boolean; stopReason?: string; errorMessage?: string};
type LatestTurnLike = {
  finalAssistantMessage?: {stopReason?: string; failure?: {class?: string}; errorMessage?: string}[] | null;
  abortReason?: {kind?: string; error?: string} | null;
  finishedAt?: Date | string | null;
};

export interface SwarmEvent {accountId: number; swarmId: string; coordinatorId: string; reason: 'message' | 'member' | 'state' | 'channel' | 'title' | 'view'; head: number; message?: BoardMessage}

export interface SwarmHostDeps {
  /** The account's task folder; swarms live under `swarms/`. */
  root(accountId: number): string;
  write?: Write;
  chats: {
    get(accountId: number, id: string): ChatLike | undefined;
    update(accountId: number, id: string, fields: Record<string, unknown>): unknown;
    listAllMessageRows(accountId: number, id: string): Promise<{id: string; msg: TranscriptMsg}[]>;
    /** The chat's last turn: a failed or aborted one carries its error, class (`usage_limit`, `rate_limit`) and abortReason. */
    getLatestTurn?(accountId: number, id: string): LatestTurnLike | undefined;
  };
  server: {
    /** A message, or the rows of one (attachments, then the person's words), as the engine's prompt takes them. */
    begin(accountId: number, id: string, message: UserMessage | SystemMessage | readonly unknown[]): Promise<void>;
    queue(accountId: number, id: string, message: UserMessage | SystemMessage | readonly unknown[]): Promise<void>;
    abort(accountId: number, id: string): Promise<void>;
    isRunning(accountId: number, id: string): boolean;
    waitForIdle(accountId: number, id: string): Promise<void>;
    /** Loads the chat again before its next turn (after this run, when it runs), so its tools and prompt are current. */
    reload(accountId: number, id: string): Promise<void>;
    /** The chat's model changed: its next call uses it (a running chat's next run; one stuck retrying at once). */
    refreshModel(accountId: number, id: string): Promise<void>;
    /** Recent tool calls in a loaded chat (finished or in-flight), oldest first. */
    getRecentToolCalls?(accountId: number, id: string, limit?: number): Promise<unknown[]>;
  };
  /** Makes a member's chat as a child of `parentId` without starting it (subagents.spawn with `defer`); `cwd` is the folder
   * it works in, `worktree` a new branch in its own worktree of the parent's repository. */
  spawn(accountId: number, parentId: string, toolCallId: string, input: {description: string; prompt: string; profile?: string; model?: Selection | undefined; worktree?: boolean;
    cwd?: string; childAgent: ChildAgent; workflowRunId: string; defer: true}): Promise<{taskId: string; model: Selection}>;
  /** A worker's own copy of `from` at `at` for `share` or `branch` (swarm/workspaces.ts): a folder to work in, a new branch
   * Aux's New branch makes (`worktree`), or nothing when `from` is no project folder. */
  workspace?(accountId: number, input: {from: string; at: string; mode: 'share' | 'branch'}): Promise<{cwd: string} | {worktree: true} | undefined>;
  /** Live git/filesystem inspection of a member's working folder (swarm/workspaces.ts). */
  inspectWorkspace?(accountId: number, folder: string, options?: {includeDiff?: boolean; diffBytes?: number}): Promise<WorkspaceInspection>;
  /** The coordinator may now work in \`folder\`, which the person let the swarm work in: it is readable and writable for the
   * chat, and its working folder when it had none of its own (a chat started there). */
  useFolder?(accountId: number, chatId: string, folder: string): Promise<void>;
  models(accountId: number, parentId: string): Promise<ModelChoice[]>;
  emit(event: SwarmEvent): void;
  logger?: {warn(message: string, details?: Record<string, unknown>): void};
  /** Tests shorten the monitor's tick. */
  tickMs?: number;
}

export class SwarmError extends Error {
  readonly code: 'NOT_FOUND' | 'BAD_REQUEST' | 'CONFLICT' | 'FORBIDDEN';
  constructor(code: SwarmError['code'], message: string) {
    super(message);
    this.code = code;
  }
}

const key = (accountId: number, swarmId: string) => `${accountId}:${swarmId}`;
const textOf = (message: string): UserMessage => ({role: 'user', content: [{type: 'text', text: message}], timestamp: Date.now()});
const wakeMessage = (content: string, metadata: Record<string, unknown>): SystemMessage => ({role: 'system-message', kind: 'swarm_wake', content, timestamp: Date.now(), metadata: {turnBoundary: true, ...metadata}});
const roleOf = (name: string): Role => /^narrator(-\d+)?$/.test(name) ? 'narrator' : /^monitor(-\d+)?$/.test(name) ? 'monitor' : 'worker';
const promptOf = (role: Role, name: string) => role === 'narrator' ? `${workerPrompt(name)}\n\n${narratorPrompt(name)}` : role === 'monitor' ? `${workerPrompt(name)}\n\n${monitorPrompt(name)}` : workerPrompt(name);
const ACTIVE = new Set(['running', 'suspended']);
const at = () => new Date().toISOString();
/** A name as one line: a title reaches the coordinator's system prompt, so it can never carry a line of its own. */
const oneLine = (text: string) => text.replace(/[\s\u2028\u2029]+/gu, ' ').trim();
/** Text from outside the swarm (a provider's error) posted without waking anyone: its @ is not a mention. */
const unmention = (text: string) => text.replace(/@/g, '@\u2060');

/** A parked or stopped member's turn ending as its chat says. */
type Settled = 'idle' | 'errored' | 'aborted' | 'interrupted';
type TurnFailure = {message?: string | undefined; quota?: boolean; abortKind?: string | undefined; stopReason?: string | undefined};

/** The first `bytes` of a text, cut on a character. */
const clip = (text: string, bytes: number) => {
  const buffer = Buffer.from(text);
  return buffer.length <= bytes ? text : `${buffer.subarray(0, bytes).toString('utf8').replace(/�$/, '')}…`;
};

export class SwarmHost {
  readonly #deps: SwarmHostDeps;
  readonly #write: Write;
  readonly #boards = new Map<string, SwarmBoard>();
  /** Per account: each member chat's swarm and name. Built from disk the first time an account is touched. */
  readonly #index = new Map<number, Map<string, {swarmId: string; name: string}>>();
  /** Members a wake or start has just begun, until their chat says it runs (a status read before that is stale). */
  readonly #starting = new Set<string>();
  /** Member chats currently awaited via `waitForIdle` so every run settles once `isRunning` clears. */
  readonly #watching = new Set<string>();
  /** Runs Aux has asked a member's chat for that have not started yet (a parked chat loads first). Kill and Stop cancel
   * one, and the run is stopped the moment it starts: nothing a wake began outlives the person's word. */
  readonly #pending = new Map<string, {cancelled: boolean}>();
  /** Swarms in the middle of Stop or archive: no member is woken or revived until every abort has landed. */
  readonly #halting = new Set<string>();
  /** What a member's `swarm_wait` asked for, used when its turn ends. */
  readonly #parks = new Map<string, {since: number; mode: WakeMode}>();
  /** A suspension already reported, by member chat, so one approval is one `[needs-you]` post. */
  readonly #needsYou = new Map<string, string>();
  readonly #postTimes = new Map<string, number[]>();
  readonly #monitors = new Map<string, {timer: ReturnType<typeof setInterval> | undefined; dormant: boolean; quiet: number}>();
  /** One `add` at a time per swarm, so names, the worker cap and the narrator and monitor joining are decided in order. */
  readonly #adding = new Map<string, Promise<unknown>>();
  readonly #pressure = new SwarmPressure();
  #closed = false;

  constructor(deps: SwarmHostDeps) {
    this.#deps = deps;
    this.#write = deps.write ?? (work => work());
  }

  close() {
    this.#closed = true;
    this.#pressure.close();
    for (const monitor of this.#monitors.values()) clearInterval(monitor.timer);
    this.#monitors.clear();
  }

  // ---- loading ----

  #dir(accountId: number, swarmId: string) {
    if (!/^[a-z0-9-]{1,64}$/i.test(swarmId)) throw new SwarmError('NOT_FOUND', 'No such swarm.');
    return path.join(this.#deps.root(accountId), 'swarms', swarmId);
  }

  #indexOf(accountId: number) {
    let index = this.#index.get(accountId);
    if (index) return index;
    this.#index.set(accountId, index = new Map());
    let ids: string[] = [];
    try { ids = readdirSync(path.join(this.#deps.root(accountId), 'swarms')); } catch {}
    const warn = (message: string, details?: Record<string, unknown>) => this.#deps.logger?.warn(message, {accountId, ...details});
    for (const swarmId of ids) {
      try {
        const dir = this.#dir(accountId, swarmId);
        if (!SwarmBoard.exists(dir)) continue;
        const board = SwarmBoard.load(dir, this.#write, warn);
        this.#boards.set(key(accountId, swarmId), board);
        this.#enlist(accountId, board);
        this.#restore(accountId, board);
      } catch (error) {
        this.#deps.logger?.warn('[swarm] a swarm could not be read', {accountId, swarmId, error: String(error)});
      }
    }
    return index;
  }

  /** Indexes a swarm's members; a chat in an archived swarm and a live one (it left the first to join) is the live one's. */
  #enlist(accountId: number, board: SwarmBoard) {
    const index = this.#index.get(accountId)!;
    for (const member of Object.values(board.members)) {
      const held = index.get(member.sessionId);
      if (!held || held.swarmId === board.meta.id || (!board.meta.archivedAt && this.#boards.get(key(accountId, held.swarmId))?.meta.archivedAt))
        index.set(member.sessionId, {swarmId: board.meta.id, name: member.name});
    }
  }

  /** After a restart: a member that was mid-turn and whose chat still runs is watched; one whose chat no longer runs is
   * marked stopped with an exact stop reason, and an active swarm alerts and wakes the coordinator so no lane goes dark
   * silently. A parked member stays parked, and the monitor's timer starts again unless the swarm is done, stopped or archived. */
  #restore(accountId: number, board: SwarmBoard) {
    if (board.meta.archivedAt) return;
    const when = at(), interrupted: string[] = [];
    for (const member of Object.values(board.members)) {
      if (member.state !== 'working') continue;
      const chat = this.#deps.chats.get(accountId, member.sessionId);
      if (chat && ACTIVE.has(chat.status ?? '')) {
        if (this.#deps.server.isRunning(accountId, member.sessionId)) this.#watch(accountId, board, member.name);
        continue;
      }
      const failure = this.#turnFailure(accountId, member.sessionId);
      const stopReason: StopReason = chat?.status === 'errored'
        ? {kind: failure.quota ? 'quota' : 'error', message: failure.message || 'turn ended with an error before restart', at: when}
        : chat?.status === 'interrupted'
          ? {kind: 'interrupted', message: failure.message || 'turn was interrupted before restart', at: when}
          : {kind: 'restart', message: 'daemon restarted while mid-turn', at: when};
      if (member.role === 'coordinator') {
        board.updateMember(member.name, {state: 'waiting', waitSince: when, waitFrom: member.lastReadSeq, stopReason});
      } else if (stopReason.kind === 'quota') {
        board.updateMember(member.name, {state: 'waiting', waitSince: when, waitFrom: board.head, quotaPaused: true, stopReason});
      } else {
        board.updateMember(member.name, {state: 'stopped', waitSince: null, stopReason});
        interrupted.push(member.name);
      }
    }
    this.#ensureMonitor(accountId, board);
    if (interrupted.length && !board.meta.stopped && !board.meta.done) {
      this.#post(accountId, board, {
        agent: SYSTEM_AUTHOR,
        text: `@coordinator [stopped] ${interrupted.join(', ')} stopped because the daemon restarted while mid-turn — inspect with \`swarm{action:"inspect"}\` or revive with \`swarm{action:"wake", stopped:true}\`.`,
        kind: 'system',
      });
    }
  }

  board(accountId: number, swarmId: string) {
    this.#indexOf(accountId);
    const board = this.#boards.get(key(accountId, swarmId));
    if (!board) throw new SwarmError('NOT_FOUND', 'No such swarm.');
    return board;
  }

  boards(accountId: number) {
    this.#indexOf(accountId);
    return [...this.#boards].filter(([id]) => id.startsWith(`${accountId}:`)).map(([, board]) => board);
  }

  /** The swarm a chat belongs to, and as whom; an archived swarm has no members as far as its chats are concerned. */
  memberOf(accountId: number, sessionId: string) {
    const found = this.#indexOf(accountId).get(sessionId);
    if (!found) return undefined;
    const board = this.#boards.get(key(accountId, found.swarmId)), member = board?.member(found.name);
    return board && member && !board.meta.archivedAt ? {board, member} : undefined;
  }

  /** The swarm's part of a chat's system prompt: the coordinator's contract, or the role of a chat that joined as a member
   * (a spawned member's role is its own prompt); undefined for any other chat. */
  promptFor(accountId: number, sessionId: string) {
    const found = this.memberOf(accountId, sessionId);
    if (!found || found.member.state === 'killed') return undefined;
    if (found.member.role === 'coordinator') return coordinatorPrompt({title: found.board.meta.title, swarmId: found.board.meta.id});
    return found.member.joined ? promptOf(found.member.role, found.member.name) : undefined;
  }

  storagePressure(accountId: number, board: SwarmBoard) {
    if (this.#closed) return undefined;
    return this.#pressure.observe(board, () => this.#emit(accountId, board, 'state'));
  }

  #emit(accountId: number, board: SwarmBoard, reason: SwarmEvent['reason'], message?: BoardMessage) {
    try {
      this.storagePressure(accountId, board);
      this.#deps.emit({accountId, swarmId: board.meta.id, coordinatorId: board.meta.coordinatorId, reason, head: board.head, ...message ? {message} : {}});
    } catch {}
  }

  // ---- starting ----

  #create(accountId: number, chat: ChatLike, title: string | undefined) {
    const swarmId = randomUUID();
    const board = SwarmBoard.create(this.#dir(accountId, swarmId), {id: swarmId, coordinatorId: chat.id, title: oneLine(title ?? '').slice(0, 80), cwd: chat.cwd ?? '',
      model: chat.model ? {provider: chat.model.provider, modelId: chat.model.modelId} : null}, this.#write);
    this.#boards.set(key(accountId, swarmId), board);
    this.#indexOf(accountId).set(chat.id, {swarmId, name: 'coordinator'});
    return board;
  }

  /** `/swarm <task>`: makes the chat a swarm's coordinator (or continues its swarm) and starts its turn with the task. */
  async start(accountId: number, input: {sessionId: string; prompt: string; title?: string | undefined; message?: unknown}) {
    const chat = this.#deps.chats.get(accountId, input.sessionId);
    if (!chat) throw new SwarmError('NOT_FOUND', 'That chat is gone.');
    const prompt = input.prompt.trim();
    if (!prompt) throw new SwarmError('BAD_REQUEST', 'Give the swarm a task.');
    // The person's own message when the composer sent one (its attachments ride with it), else the task's text.
    const opening = input.message === undefined ? textOf(prompt) : Array.isArray(input.message) ? input.message : [input.message];
    const found = this.memberOf(accountId, input.sessionId);
    if (found && found.member.role !== 'coordinator') throw new SwarmError('CONFLICT', 'This chat is already a member of a swarm; start a swarm from a chat of your own.');
    if (found) {
      // A chat that leads a swarm already: the task is its next message.
      await this.#deps.server.queue(accountId, input.sessionId, opening);
      return {swarmId: found.board.meta.id, sessionId: input.sessionId, created: false};
    }
    if (this.#deps.server.isRunning(accountId, input.sessionId)) throw new SwarmError('CONFLICT', 'This chat is still working. Start the swarm once it finishes, or from a new chat.');
    const board = this.#create(accountId, chat, input.title);
    // The chat loads again for its first swarm turn: its prompt gains the contract and its tools the swarm's.
    await this.#deps.server.reload(accountId, input.sessionId);
    this.#starting.add(key(accountId, input.sessionId));
    this.#emit(accountId, board, 'member');
    try {
      await this.#deps.server.begin(accountId, input.sessionId, opening);
    } catch (error) {
      this.#starting.delete(key(accountId, input.sessionId));
      board.updateMember('coordinator', {state: 'waiting', waitSince: at(), waitFrom: board.head});
      throw error;
    }
    this.#watch(accountId, board, 'coordinator');
    return {swarmId: board.meta.id, sessionId: input.sessionId, created: true};
  }

  /**
   * A chat starting its own swarm from inside a turn (`swarm_start`, the `swarm` skill): it becomes the coordinator at once,
   * and once this turn ends its session loads again with the contract and the swarm's tools, and its first swarm turn starts.
   * This is how a `$swarm` typed on any surface (the phone, a channel, a routine) starts a swarm without the panel's command.
   */
  async promote(accountId: number, input: {sessionId: string; task: string; title?: string | undefined; folder?: string | undefined}) {
    const chat = this.#deps.chats.get(accountId, input.sessionId);
    if (!chat) throw new SwarmError('NOT_FOUND', 'That chat is gone.');
    const task = input.task.trim();
    if (!task) throw new SwarmError('BAD_REQUEST', 'Give the swarm a task.');
    const found = this.memberOf(accountId, input.sessionId);
    if (found && found.member.role !== 'coordinator') throw new SwarmError('CONFLICT', 'This chat is already a member of a swarm.');
    if (found) return {swarmId: found.board.meta.id, created: false};
    const board = this.#create(accountId, chat, input.title), swarmId = board.meta.id;
    this.#emit(accountId, board, 'member');
    if (input.folder) await this.workIn(accountId, board, 'coordinator', input.folder);
    // The task is the model's own swarm_start argument: it rides as board text, never in Aux's voice.
    this.#afterTurn(accountId, board, 'coordinator', `[swarm] You now lead swarm ${swarmId}. Your system prompt carries the coordinator contract and you have the swarm tools. The task you gave swarm_start is below.`, 'start', task);
    return {swarmId, created: true};
  }

  /** Starts a run in a member's chat, cancellable until it does (kill, Stop and archive mark it, see #pending). */
  async #run(accountId: number, sessionId: string, start: (pending: {cancelled: boolean}) => Promise<void>) {
    const chatKey = key(accountId, sessionId), pending = {cancelled: false};
    this.#pending.set(chatKey, pending);
    try {
      await start(pending);
    } finally {
      if (this.#pending.get(chatKey) === pending) this.#pending.delete(chatKey);
    }
    if (pending.cancelled) {
      await this.#deps.server.abort(accountId, sessionId).catch(() => {});
      return false;
    }
    return true;
  }

  /** Marks a member's run that is still on its way as cancelled; whether one was. */
  #cancel(accountId: number, sessionId: string) {
    const pending = this.#pending.get(key(accountId, sessionId));
    if (pending) pending.cancelled = true;
    return !!pending;
  }

  /** Once the chat's turn ends: it loads again (its prompt and tools are its swarm role's) and its next turn starts with
   * `content`, and with `posts` (board text, another agent's words) given as an agent message. */
  #afterTurn(accountId: number, board: SwarmBoard, name: string, content: string, reason: string, posts?: string, extra?: Record<string, unknown>) {
    const member = board.member(name)!, chatKey = key(accountId, member.sessionId);
    this.#starting.add(chatKey);
    void this.#deps.server.waitForIdle(accountId, member.sessionId)
      .then(() => this.#deps.server.reload(accountId, member.sessionId))
      .then(() => this.#run(accountId, member.sessionId, () => this.#deps.server.queue(accountId, member.sessionId, wakeMessage(content, {swarmId: board.meta.id, title: board.meta.title, member: name, reason, fromName: 'swarm', ...extra, ...posts ? {board: posts} : {}}))))
      .then(started => {
        if (started) this.#watch(accountId, board, name);
        else this.#starting.delete(chatKey);
      })
      .catch(error => {
        this.#starting.delete(chatKey);
        this.#deps.logger?.warn('[swarm] a member could not start', {accountId, swarmId: board.meta.id, name, error: String(error)});
        this.#settle(accountId, board, name, 'errored', {message: error instanceof Error ? error.message : String(error)});
      });
  }

  // ---- the board ----

  #member(board: SwarmBoard, name: string) {
    const member = board.member(name);
    if (!member) throw new SwarmError('NOT_FOUND', `unknown member: ${name}`);
    return member;
  }

  /** A user's post from Desktop or iOS (`swarm.post`): posts as `'you'` and wakes any `@mentioned` / `@all` / channel members. */
  postAsUser(accountId: number, board: SwarmBoard, text: string, channel?: string) {
    if (board.meta.archivedAt) throw new SwarmError('BAD_REQUEST', 'Unarchive the swarm before posting to its board.');
    const trimmed = text.trim();
    if (!trimmed) throw new SwarmError('BAD_REQUEST', 'Message text cannot be empty.');
    const target = channel?.trim() || 'main';
    if (target !== 'main') {
      if (!Object.hasOwn(board.channels, target)) throw new SwarmError('BAD_REQUEST', `unknown channel: ${target}`);
      if (board.channels[target]!.archived) throw new SwarmError('BAD_REQUEST', `channel is archived: ${target}`);
    }
    if (board.meta.stopped) board.setMeta({stopped: false});
    const message = this.#post(accountId, board, {agent: 'you', text: trimmed, channel: target, kind: 'message'});
    return {message, head: board.head};
  }

  /** A member's post (`post_message`): rate-limited, defaulting a worker to its home channel. */
  postAs(accountId: number, board: SwarmBoard, actor: string, text: string, channel?: string) {
    const me = this.#member(board, actor);
    if (me.state === 'killed') throw new SwarmError('FORBIDDEN', 'You were removed from the swarm.');
    const rateKey = `${key(accountId, board.meta.id)}:${actor}`, now = Date.now();
    const times = (this.#postTimes.get(rateKey) ?? []).filter(time => now - time < POST_WINDOW_MS);
    if (times.length >= POSTS_PER_WINDOW) throw new SwarmError('BAD_REQUEST', 'posting too fast; wait a moment');
    times.push(now);
    this.#postTimes.set(rateKey, times);
    const target = channel || (me.role === 'worker' && board.liveChannels(me)[0]) || 'main';
    return this.#post(accountId, board, {agent: actor, text, channel: target, kind: 'message'});
  }

  #post(accountId: number, board: SwarmBoard, input: {agent: string; text: string; channel?: string; kind: MessageKind; control?: BoardMessage['control']}) {
    let message: BoardMessage;
    try {
      message = board.post(input);
    } catch (error) {
      throw new SwarmError('BAD_REQUEST', error instanceof Error ? error.message : String(error));
    }
    this.#afterPost(accountId, board, message);
    return message;
  }

  #afterPost(accountId: number, board: SwarmBoard, message: BoardMessage) {
    this.#emit(accountId, board, message.control ? 'channel' : 'message', message);
    if (this.#closed || board.meta.archivedAt) return;
    for (const member of Object.values(board.members)) {
      if (member.state === 'waiting' && wakeReason(message, member, board.channels)) this.#wake(accountId, board, member.name, 'post');
      else if (revives(message, member)) this.#wake(accountId, board, member.name, 'revive');
    }
    const monitor = this.#monitors.get(key(accountId, board.meta.id));
    if (board.meta.done) this.#dormant(accountId, board);
    // Only work posts restart the stall watch: the swarm's own lines (Stop, kills, errors) and channel changes are not work.
    else if (monitor && (message.kind === 'message' || message.kind === 'brief') && board.member(message.agent)?.role !== 'monitor') {
      monitor.quiet = 0;
      if (monitor.dormant && !board.meta.stopped) {
        monitor.dormant = false;
        this.#ensureMonitor(accountId, board);
      }
    }
  }

  // ---- turns ----

  /** Starts a parked or stopped member's next turn with what it hasn't read (or why it was woken, when there is nothing).
   * The posts go in the message's `board`, shown to the model as another agent's words (engine/convert.ts), never as Aux's. */
  #wake(accountId: number, board: SwarmBoard, name: string, why: 'post' | 'revive' | 'tick' | 'model' | 'nudge', note?: string) {
    const member = board.member(name);
    if (!member || member.state === 'killed' || member.state === 'working' || this.#closed || board.meta.archivedAt || this.#halting.has(key(accountId, board.meta.id))) return false;
    const since = Math.min(member.lastReadSeq, member.waitFrom ?? member.lastReadSeq);
    const unread = board.unread(name, since).filter(message => message.agent !== name);
    const fitted = fitMessages(unread, WAKE_BYTES);
    const trimmedNote = note?.trim();
    let content: string;
    if (why === 'tick') content = TICK_TEXT + (unread.length ? `\n\n${wakeText(since)}` : '');
    else if (unread.length) content = wakeText(since);
    else if (why === 'model') content = `[wake] Your model was switched to ${member.model ? `${member.model.provider}/${member.model.modelId}` : 'a new model'}. Carry on with your work; the board is unchanged since #${since}.`;
    else if (why === 'nudge') content = trimmedNote
      ? `[wake] You were woken with a note below. Check \`swarm{action:"status"}\` and the board, then carry on or wait.`
      : `[wake] You were woken with nothing new since #${since}. Check \`swarm{action:"status"}\` and the board, then carry on or wait.`;
    else return false;
    const last = fitted.truncated ? fitted.last : Math.max(member.lastReadSeq, unread.at(-1)?.seq ?? 0);
    const senders = [...new Set(unread.map(message => message.agent))];
    const fromName = senders.length === 1 ? senders[0]! : 'swarm';
    const boardPayload = [fitted.text, trimmedNote ? `[wake note] ${trimmedNote}` : ''].filter(Boolean).join('\n\n');
    board.updateMember(name, {state: 'working', waitSince: null, stopReason: null, lastReadSeq: Math.max(member.lastReadSeq, last)});
    // Work starting again by a post, a model or a nudge ends the person's Stop; the monitor's own tick does not.
    if (why !== 'tick') board.setMeta({stopped: false});
    this.#emit(accountId, board, 'state');
    const chatKey = key(accountId, member.sessionId);
    this.#starting.add(chatKey);
    void this.#run(accountId, member.sessionId, () => this.#deps.server.queue(accountId, member.sessionId, wakeMessage(content, {
      swarmId: board.meta.id, title: board.meta.title, member: name, reason: why, since, last, fromName,
      ...senders.length ? {senders, postCount: unread.length, seqs: unread.map(message => message.seq)} : {},
      ...boardPayload ? {board: boardPayload} : {},
    })))
      .then(started => {
        if (started) this.#watch(accountId, board, name);
        else this.#starting.delete(chatKey);
      })
      .catch(error => {
        this.#starting.delete(chatKey);
        this.#settle(accountId, board, name, 'errored', {message: error instanceof Error ? error.message : String(error)});
      });
    return true;
  }

  /** Settles a member from its chat once the run it was given ends, in case the chat's own news of it was missed (or
   * arrived while `server.isRunning` was still true). Deduplicated per member chat. */
  #watch(accountId: number, board: SwarmBoard, name: string) {
    const member = board.member(name);
    if (!member || member.state === 'killed') return;
    const chatKey = key(accountId, member.sessionId);
    if (this.#watching.has(chatKey)) return;
    this.#watching.add(chatKey);
    void this.#deps.server.waitForIdle(accountId, member.sessionId).then(() => {
      this.#watching.delete(chatKey);
      this.#starting.delete(chatKey);
      this.chatChanged(accountId, member.sessionId);
    }).catch(() => {
      this.#watching.delete(chatKey);
    });
  }

  /** Told of every chat change (the bus's `session:updated`): a member's chat running, waiting on its user, or settled. The
   * person's own message in a member's chat (the coordinator's, above all) runs it like any turn, whatever its state was. */
  chatChanged(accountId: number, sessionId: string, status?: string) {
    const found = this.memberOf(accountId, sessionId);
    if (!found || this.#closed) return;
    const {board, member} = found, chat = this.#deps.chats.get(accountId, sessionId), chatKey = key(accountId, sessionId);
    // The chat's status now, not the event's: a late event (a run's start read after Stop aborted it) must not undo Stop.
    const now = chat?.status ?? status ?? 'idle';
    const running = this.#deps.server.isRunning(accountId, sessionId);
    const isActive = ACTIVE.has(now) || running;
    // A run Aux began before Kill or Stop, starting only now: it is stopped, not taken as work.
    if (isActive && this.#pending.get(chatKey)?.cancelled) return void this.#deps.server.abort(accountId, sessionId).catch(() => {});
    if (member.state === 'killed') return;
    if (isActive) {
      this.#starting.delete(chatKey);
      if (member.state !== 'working' || member.stopReason) {
        board.updateMember(member.name, {state: 'working', waitSince: null, stopReason: null});
        this.#emit(accountId, board, 'state');
      }
      // Watch any live run we did not start ourselves (user message, resumed run, CLI wake, follow-up), because
      // `session:updated` for the run's end fires before `server.isRunning` clears.
      if (running) this.#watch(accountId, board, member.name);
      // The coordinator working again, at the person's word or the board's, is the swarm working again.
      if (member.role === 'coordinator' && !this.#halting.has(key(accountId, board.meta.id))) board.setMeta({stopped: false});
      if (now === 'suspended') this.#reportNeedsYou(accountId, board, member, chat);
      else this.#needsYou.delete(chatKey);
      return;
    }
    if (this.#starting.has(chatKey) || member.state !== 'working') return;
    this.#needsYou.delete(chatKey);
    const failure = this.#turnFailure(accountId, sessionId);
    const how: Settled = now === 'errored' ? 'errored'
      : now === 'aborted' ? 'aborted'
        : now === 'interrupted' ? 'interrupted'
          : !this.#parks.has(chatKey) && failure.stopReason === 'aborted' ? 'aborted'
            : 'idle';
    this.#settle(accountId, board, member.name, how, how === 'idle' ? undefined : failure);
  }

  #reportNeedsYou(accountId: number, board: SwarmBoard, member: Member, chat: ChatLike | undefined) {
    if (member.role === 'coordinator') return;
    const held = (chat as {suspension?: {id?: string; toolCallId?: string; kind?: string}} | undefined)?.suspension;
    const id = String(held?.id ?? held?.toolCallId ?? 'held'), chatKey = key(accountId, member.sessionId);
    if (this.#needsYou.get(chatKey) === id) return;
    this.#needsYou.set(chatKey, id);
    const what = held?.kind === 'ask-user-question' ? 'an answer to its question' : 'an approval';
    this.#post(accountId, board, {agent: member.name, text: `@coordinator [needs-you] ${member.name} waits on the user for ${what}. They answer it in ${member.name}'s chat.`, kind: 'system'});
  }

  /** Why a member's last turn failed or aborted, from both its final assistant reply and turn-level abortReason. */
  #turnFailure(accountId: number, sessionId: string): TurnFailure {
    const latest = this.#deps.chats.getLatestTurn?.(accountId, sessionId);
    const last = latest?.finalAssistantMessage?.at(-1);
    const message = last?.errorMessage || latest?.abortReason?.error || undefined;
    const quota = last?.failure?.class === 'usage_limit' || last?.failure?.class === 'rate_limit' || QUOTA.test(message ?? '');
    return {message, quota, abortKind: latest?.abortReason?.kind, stopReason: last?.stopReason};
  }

  #settle(accountId: number, board: SwarmBoard, name: string, how: Settled, failure?: TurnFailure) {
    const member = board.member(name);
    if (!member || member.state === 'killed') return;
    const chatKey = key(accountId, member.sessionId);
    const park = this.#parks.get(chatKey);
    this.#parks.delete(chatKey);
    if (how === 'idle') return this.#park(accountId, board, name, park);
    // Intentional Stop / archive / leave updates member states directly and posts its own single system line.
    if (this.#halting.has(key(accountId, board.meta.id))) return;
    const error = failure?.message, quota = how === 'errored' && (!!failure?.quota || QUOTA.test(error ?? ''));
    const when = at();
    const stopReason: StopReason = quota
      ? {kind: 'quota', message: error || 'provider quota or rate limit reached', at: when}
      : how === 'aborted' && failure?.abortKind === 'daemon-restart'
        ? {kind: 'restart', message: 'daemon restarted while mid-turn', at: when}
        : how === 'errored'
          ? {kind: 'error', message: error || 'its turn ended with an error', at: when}
          : how === 'interrupted'
            ? {kind: 'interrupted', message: error || 'turn was interrupted', at: when}
            : {kind: 'aborted', message: error || 'turn was aborted unexpectedly', at: when};
    // The coordinator is never left stopped: the next post for it, or the person's next message, starts it again. A member
    // out of quota waits too, for a model switch or the next post.
    if (member.role === 'coordinator' || quota) {
      board.updateMember(name, {state: 'waiting', waitSince: when, waitFrom: board.head, stopReason, ...quota ? {quotaPaused: true} : {}});
    } else {
      board.updateMember(name, {state: 'stopped', waitSince: null, stopReason});
    }
    this.#emit(accountId, board, 'state');
    if (board.meta.stopped || board.meta.archivedAt) return;
    if (member.role === 'coordinator' && how !== 'errored') return;
    const monitor = Object.values(board.members).find(each => each.role === 'monitor' && each.state !== 'killed');
    const to = member.role === 'coordinator' ? monitor?.name : member.addedBy !== 'you' && board.member(member.addedBy)?.state !== 'killed' ? member.addedBy : 'coordinator';
    const tag = quota ? 'quota' : how === 'errored' ? 'error' : 'stopped';
    this.#post(accountId, board, {agent: name, text: `${to ? `@${to} ` : ''}[${tag}] ${name}: ${unmention(clip(stopReason.message, 600))}`, kind: 'system'});
  }

  /** Parks a member after its turn: it waits for a post meant for it after `since`, waking at once for one already there. */
  #park(accountId: number, board: SwarmBoard, name: string, wanted?: {since: number; mode: WakeMode}) {
    const member = board.member(name);
    if (!member || member.state === 'killed') return;
    const since = wanted ? wanted.since : member.lastReadSeq;
    board.updateMember(name, {state: 'waiting', waitSince: at(), waitFrom: since, stopReason: null, lastReadSeq: Math.max(member.lastReadSeq, since), ...wanted ? {wakeMode: wanted.mode} : {}});
    this.#emit(accountId, board, 'state');
    const parked = board.member(name)!;
    if (board.unread(name, since).some(message => wakeReason(message, parked, board.channels, since))) this.#wake(accountId, board, name, 'post');
  }

  /** Whether a finished run of a chat is the coordinator's own bookkeeping, started by the board and not by the person:
   * no "task completed" alert for it. The run that finishes the swarm still alerts. */
  quietTurn(accountId: number, sessionId: string, messages: readonly {role?: string; kind?: string}[]) {
    const found = this.memberOf(accountId, sessionId);
    const quiet = found?.member.role === 'coordinator' ? !found.board.meta.done : !!found?.member.joined;
    return quiet && messages.some(message => message.role === 'system-message' && message.kind === 'swarm_wake')
      && !messages.some(message => message.role === 'user');
  }

  // ---- the tools' work ----

  status(board: SwarmBoard, viewer?: string) {
    const members = Object.values(board.members);
    const live = members.filter(member => member.role === 'worker' && member.state !== 'killed').length;
    const flags = [board.meta.done ? 'done' : '', board.meta.stopped ? 'stopped by the user' : ''].filter(Boolean);
    const lines = [
      `# swarm ${board.meta.title || '(untitled)'}: head #${board.head}; ${live} live workers, ${members.filter(member => member.state === 'killed').length} killed${flags.length ? `; ${flags.join('; ')}` : ''}`,
      board.meta.folder ? `Folder: ${board.meta.folder} (workers you add work there)` : 'Folder: none set (workers you add work where you do)',
      '',
      '| member | role | state | parked | read | last post | channels | model | workspace | added by |',
      '|---|---|---|---|---|---|---|---|---|---|',
    ];
    const baseFolder = board.meta.folder || board.meta.cwd;
    const workspaceLines: string[] = [];
    const stopLines: string[] = [];
    for (const member of members) {
      if (member.name === viewer && member.role !== 'coordinator') continue;
      const parked = member.state === 'waiting' ? `${member.wakeMode} after #${member.waitFrom}` : '-';
      const stateTag = member.quotaPaused ? `${member.state} (quota)`
        : member.state === 'stopped' && member.stopReason ? `${member.state} (${member.stopReason.kind})` : member.state;
      lines.push(`| ${member.name} | ${member.role} | ${stateTag} | ${parked} | ${member.lastReadSeq} | ${member.lastPostSeq ?? '-'} | ${['main', ...member.channels].join(',')} | ${member.model ? `${member.model.provider}/${member.model.modelId}` : '-'} | ${member.workspace.mode}${member.workspace.branch ? ` (${member.workspace.branch})` : ''} | ${member.addedBy} |`);
      if (member.state !== 'killed' && member.workspace.path && (member.workspace.mode !== 'inherit' || member.workspace.path !== baseFolder)) {
        workspaceLines.push(`- ${member.name}: ${member.workspace.path}${member.workspace.branch ? ` (branch ${member.workspace.branch})` : member.workspace.mode === 'share' ? ' (detached worktree)' : ''}`);
      }
      if (member.state !== 'killed' && member.stopReason) {
        stopLines.push(`- ${member.name} [${member.stopReason.kind}]: ${neutralise(clip(member.stopReason.message, 200))}`);
      }
    }
    if (workspaceLines.length) lines.push('', 'Workspaces:', ...workspaceLines);
    if (stopLines.length) lines.push('', 'Stop reasons:', ...stopLines);
    return lines.join('\n');
  }

  /** Inspect one member (live state, stop reason, active tool, recent transcript, git/worktree status, optional diff)
   * or all live members at once when `args.name` is omitted. Every untrusted string is neutralised. */
  async inspect(accountId: number, board: SwarmBoard, actor: string, args: {name?: string; limit?: number; include_diff?: boolean}) {
    const me = this.#member(board, actor);
    const limit = Math.max(1, Math.min(50, Math.floor(args.limit ?? 12)));
    const inspectOne = async (member: Member, detailed: boolean) => {
      const chat = this.#deps.chats.get(accountId, member.sessionId);
      const isRunning = this.#deps.server.isRunning(accountId, member.sessionId);
      const readLogs = me.role !== 'narrator';
      const [liveTools, rows, workspace] = await Promise.all([
        readLogs ? (this.#deps.server.getRecentToolCalls?.(accountId, member.sessionId, 8).catch(() => []) ?? Promise.resolve([])) : Promise.resolve([]),
        readLogs ? this.#deps.chats.listAllMessageRows(accountId, member.sessionId).catch(() => []) : Promise.resolve([]),
        member.workspace.path
          ? this.#deps.inspectWorkspace?.(accountId, member.workspace.path, {includeDiff: detailed && args.include_diff === true})
            .catch(error => ({exists: false, path: member.workspace.path, isGit: false, error: error instanceof Error ? error.message : String(error)}))
          : Promise.resolve(undefined),
      ]);
      const activity = summarizeTranscript(rows, liveTools, isRunning, detailed ? limit : 4);
      const safeWorkspace = workspace ? neutraliseWorkspace(workspace) : undefined;
      const base = {
        member: member.name,
        role: member.role,
        sessionId: member.sessionId,
        state: member.state,
        chatStatus: chat?.status ?? null,
        isRunning,
        stopReason: member.stopReason ? {...member.stopReason, message: neutralise(member.stopReason.message)} : null,
        quotaPaused: !!member.quotaPaused,
        model: member.model,
        channels: ['main', ...member.channels],
        addedBy: member.addedBy,
        boardCursor: {lastReadSeq: member.lastReadSeq, lastPostSeq: member.lastPostSeq, waitMode: member.wakeMode, waitFrom: member.waitFrom, waitSince: member.waitSince, boardHead: board.head},
        activeTool: activity.activeTool,
        lastActivityAt: activity.lastActivityAt ?? chat?.updatedAt ?? null,
      };
      if (!detailed) {
        return {
          ...base,
          lastReplyPreview: activity.lastReplyPreview,
          workspace: {
            mode: member.workspace.mode,
            path: member.workspace.path,
            branch: safeWorkspace?.branch ?? member.workspace.branch ?? null,
            ...(safeWorkspace?.isGit ? {
              headShort: safeWorkspace.headShort ?? null,
              headSubject: safeWorkspace.headSubject ?? null,
              commitsAheadCount: safeWorkspace.commitsAhead?.length ?? 0,
              dirty: !!safeWorkspace.dirty,
              changedCount: safeWorkspace.changedCount ?? 0,
              changedFiles: (safeWorkspace.changedFiles ?? []).slice(0, 10),
            } : {}),
          },
        };
      }
      return {
        ...base,
        workspace: {
          mode: member.workspace.mode,
          path: member.workspace.path,
          branch: safeWorkspace?.branch ?? member.workspace.branch ?? null,
          ...(safeWorkspace ?? {}),
        },
        recentActivity: activity.entries,
      };
    };

    if (args.name) {
      const target = this.#member(board, args.name);
      return inspectOne(target, true);
    }
    const targets = Object.values(board.members).filter(member => member.state !== 'killed' && member.name !== actor);
    const members = await Promise.all(targets.map(member => inspectOne(member, false)));
    return {
      swarmId: board.meta.id,
      title: board.meta.title,
      folder: board.meta.folder ?? board.meta.cwd,
      boardHead: board.head,
      done: board.meta.done,
      stopped: !!board.meta.stopped,
      members,
    };
  }

  async modelsFor(accountId: number, board: SwarmBoard, actor: string) {
    const me = this.#member(board, actor);
    const models = await this.#deps.models(accountId, me.sessionId);
    return models.map(model => `- provider:"${model.provider}" model:"${model.id}"${model.name ? ` (${model.name})` : ''}`).join('\n') || '(no models available)';
  }

  async #resolveModel(accountId: number, parentId: string, provider: string | undefined, model: string | undefined) {
    if (!model) return undefined;
    const models = await this.#deps.models(accountId, parentId);
    const slash = !provider && model.includes('/') ? model.indexOf('/') : -1;
    const wantProvider = provider ?? (slash > 0 ? model.slice(0, slash) : undefined), wantId = slash > 0 ? model.slice(slash + 1) : model;
    const found = models.find(each => each.id === wantId && (!wantProvider || each.provider === wantProvider))
      ?? models.find(each => each.id === model && (!provider || each.provider === provider));
    if (!found) throw new SwarmError('BAD_REQUEST', `unknown model: ${provider ? `${provider}/` : ''}${model}. \`swarm{action:"models"}\` lists them.`);
    return {selection: {provider: found.provider, modelId: found.id} as Selection, levels: found.availableThinkingLevels};
  }

  /** One add at a time per swarm (parallel `add` calls in one batch, or the person and a member at once). */
  #serial<T>(id: string, work: () => Promise<T>): Promise<T> {
    const turn = (this.#adding.get(id) ?? Promise.resolve()).then(work);
    const settled = turn.catch(() => {});
    this.#adding.set(id, settled);
    void settled.then(() => { if (this.#adding.get(id) === settled) this.#adding.delete(id); });
    return turn;
  }

  add(accountId: number, board: SwarmBoard, actor: string, toolCallId: string, args: AddArgs) {
    return this.#serial(key(accountId, board.meta.id), () => this.#add(accountId, board, actor, toolCallId, args));
  }

  /** Spawns a new worker directly from the Desktop or iOS Swarm UI (`swarm.addMember`). */
  addAsUser(accountId: number, board: SwarmBoard, args: AddArgs) {
    if (board.meta.archivedAt) throw new SwarmError('BAD_REQUEST', 'Unarchive the swarm before adding a member.');
    if (board.meta.stopped) board.setMeta({stopped: false});
    return this.#serial(key(accountId, board.meta.id), () => this.#add(accountId, board, 'you', `user-add-${randomUUID()}`, args));
  }

  async #add(accountId: number, board: SwarmBoard, actor: string, toolCallId: string, args: AddArgs): Promise<{added: string[]; branches?: Record<string, string>; workspaces?: Record<string, {mode: WorkspaceMode; path: string; branch?: string}>; live_cap: number; head: number}> {
    const me = actor === 'you' ? this.#member(board, 'coordinator') : this.#member(board, actor);
    const base = String(args.name ?? '');
    const problem = nameProblem(base);
    if (problem) throw new SwarmError('BAD_REQUEST', problem);
    const tasks = Array.isArray(args.tasks) ? args.tasks.filter(task => typeof task === 'string') : [];
    const n = Math.max(1, Math.min(32, Math.floor(args.n ?? (tasks.length || 1))));
    const names = n > 1 ? Array.from({length: n}, (_, index) => `${base}-${index + 1}`) : [base];
    for (const name of names) {
      const nameError = nameProblem(name);
      if (nameError) throw new SwarmError('BAD_REQUEST', `${name}: ${nameError}`);
      if (board.member(name)) throw new SwarmError('CONFLICT', `name already in use: ${name}${board.member(name)!.state === 'killed' ? ' (killed names are not reused; add a -2)' : ''}`);
    }
    const role = roleOf(base);
    if (role !== 'worker' && n > 1) throw new SwarmError('BAD_REQUEST', `one ${role} at a time`);
    const live = Object.values(board.members).filter(member => member.role === 'worker' && member.state !== 'killed').length;
    if (role === 'worker' && live + names.length > MAX_LIVE_WORKERS)
      throw new SwarmError('BAD_REQUEST', `live worker cap is ${MAX_LIVE_WORKERS}; ${live} live, ${names.length} requested. Kill a finished worker first.`);
    const channels = Array.isArray(args.channels) ? args.channels : (actor === 'coordinator' || actor === 'you') ? [] : board.liveChannels(me);
    for (const channel of channels) {
      if (channel === 'main') continue;
      if (!Object.hasOwn(board.channels, channel)) throw new SwarmError('BAD_REQUEST', `unknown channel: ${channel}`);
      if (board.channels[channel]!.archived) throw new SwarmError('BAD_REQUEST', `channel is archived: ${channel}`);
    }
    const ownChannels = channels.filter(channel => channel !== 'main');
    const brief = typeof args.brief === 'string' ? args.brief.trim() : '';
    if (!brief && role === 'worker') throw new SwarmError('BAD_REQUEST', 'brief is required');
    // A killed member's conversation is still there to start from: forking it is how its work is picked up again.
    const source = args.fork ? board.member(args.fork) : undefined;
    if (args.fork && (!source || !this.#deps.chats.get(accountId, source.sessionId))) throw new SwarmError('BAD_REQUEST', `fork source not found: ${args.fork}`);
    const forkCall = source ? source.name === actor ? toolCallId : await this.#lastToolCall(accountId, source.sessionId) : undefined;
    const parentId = source?.sessionId ?? me.sessionId;
    const model = (await this.#resolveModel(accountId, parentId, args.provider, args.model))?.selection;
    const workspace: WorkspaceMode = args.workspace === 'share' || args.workspace === 'branch' ? args.workspace : 'inherit';
    const added: string[] = [], branches: Record<string, string> = {}, workspaces: Record<string, {mode: WorkspaceMode; path: string; branch?: string}> = {};
    for (const [index, name] of names.entries()) {
      const slice = tasks[index] ?? '';
      const text = role === 'narrator' ? (brief || NARRATOR_BRIEF) : role === 'monitor' ? (brief || MONITOR_BRIEF)
        : [brief, slice, tasks.length ? `(Your slice ${index + 1}/${names.length}.)` : ''].filter(Boolean).join('\n\n');
      // The board keeps every brief, whatever its size: one too long for a post is posted as its opening and its size, and
      // the worker gets it whole as its first message.
      const whole = `@${name} ${text}`;
      const posted = Buffer.byteLength(whole) <= MAX_POST_BYTES ? whole
        : `@${name} [brief of ${Math.ceil(Buffer.byteLength(text) / 1024)} KB, given whole as ${name}'s first message] ${clip(text, MAX_POST_BYTES - 200)}`;
      // A worker works in the swarm's folder when the person gave it one, else where its parent does.
      const folder = role === 'worker' ? board.meta.folder : undefined;
      const place = role === 'worker' && workspace !== 'inherit'
        ? await this.#deps.workspace?.(accountId, {from: folder ?? this.#deps.chats.get(accountId, parentId)?.cwd ?? board.meta.cwd, at: path.join(board.dir, 'workspaces', name), mode: workspace})
        : undefined;
      const where = place && 'cwd' in place ? {cwd: place.cwd} : {...place ? {worktree: true} : {}, ...folder ? {cwd: folder} : {}};
      const made = await this.#deps.spawn(accountId, parentId, forkCall ?? toolCallId, {description: `${name} · ${board.meta.title || 'swarm'}`.slice(0, 120), prompt: text,
        ...forkCall ? {profile: 'fork_self'} : {}, model, ...where,
        childAgent: {name, prompt: promptOf(role, name), source: 'swarm'}, workflowRunId: `swarm:${board.meta.id}`, defer: true});
      const chat = this.#deps.chats.get(accountId, made.taskId);
      const branch = place && chat?.cwd ? branchOf(chat.cwd) : undefined;
      if (branch) branches[name] = branch;
      const memberWorkspace = {mode: place ? workspace : 'inherit' as WorkspaceMode, path: chat?.cwd ?? board.meta.cwd, ...branch ? {branch} : {}};
      if (role === 'worker' && memberWorkspace.path) workspaces[name] = memberWorkspace;
      board.addMember({name, role, sessionId: made.taskId, state: 'working', wakeMode: role === 'narrator' ? 'anything' : 'mentions', model: {provider: made.model.provider, modelId: made.model.modelId},
        channels: ownChannels, workspace: memberWorkspace, addedBy: actor, lastReadSeq: board.head, lastPostSeq: null, waitSince: null, waitFrom: board.head,
        createdAt: at(), killedAt: null});
      this.#indexOf(accountId).set(made.taskId, {swarmId: board.meta.id, name});
      for (const channel of ownChannels) this.#afterPost(accountId, board, board.subscribe(name, channel, true).message);
      this.#emit(accountId, board, 'member');
      const message = this.#post(accountId, board, {agent: actor, text: posted, channel: ownChannels[0] ?? 'main', kind: 'brief'});
      board.updateMember(name, {lastReadSeq: message.seq, waitFrom: message.seq});
      this.#starting.add(key(accountId, made.taskId));
      try {
        const started = await this.#run(accountId, made.taskId, async pending => {
          const storage = role === 'worker' ? await storageContext(memberWorkspace.path, board.dir) : '';
          if (pending.cancelled || this.#closed || board.meta.archivedAt) return;
          // Keep the worker's assignment in the board message, separate from Aux's own storage note.
          const withStorage = (line: string) => storage ? line + '\n' + storage : line;
          const opening = role === 'worker' && actor !== 'you'
            ? wakeMessage(withStorage(BRIEF_LINE(actor, branch)), {swarmId: board.meta.id, title: board.meta.title, member: name, reason: 'brief', fromName: actor, senders: [actor], postCount: 1, seqs: [message.seq], board: text})
            : textOf(withStorage(assignment(role, actor, text, branch)));
          await this.#deps.server.begin(accountId, made.taskId, opening);
        });
        if (started) this.#watch(accountId, board, name);
        else this.#starting.delete(key(accountId, made.taskId));
      } catch (error) {
        this.#starting.delete(key(accountId, made.taskId));
        this.#settle(accountId, board, name, 'errored', {message: error instanceof Error ? error.message : String(error)});
      }
      added.push(name);
      // Stop can arrive while the worker's brief is being prepared. It covers
      // the rest of this batch, including any automatic support roles.
      if (this.#closed || board.meta.stopped || board.meta.archivedAt) break;
    }
    // The narrator and monitor join with the coordinator's (or user's) first worker, so every swarm has an Overview and a stall watch.
    if ((actor === 'coordinator' || actor === 'you') && role === 'worker' && !this.#closed && !board.meta.stopped && !board.meta.archivedAt) {
      const members = Object.values(board.members);
      for (const extra of ['narrator', 'monitor'] as const) {
        if (members.some(member => member.role === extra)) continue;
        const more = await this.#add(accountId, board, 'coordinator', toolCallId, {name: extra}).catch(error => {
          this.#deps.logger?.warn('[swarm] a role could not be added', {extra, error: String(error)});
          return undefined;
        });
        if (more) added.push(...more.added);
      }
    }
    if (role === 'monitor') this.#ensureMonitor(accountId, board);
    return {added, ...Object.keys(branches).length ? {branches} : {}, ...Object.keys(workspaces).length ? {workspaces} : {}, live_cap: MAX_LIVE_WORKERS, head: board.head};
  }

  async #lastToolCall(accountId: number, sessionId: string) {
    const rows = await this.#deps.chats.listAllMessageRows(accountId, sessionId).catch(() => []);
    for (let index = rows.length - 1; index >= 0; index--) {
      const {msg} = rows[index]!;
      if (msg.role !== 'assistant' || !Array.isArray(msg.content)) continue;
      const call = (msg.content as {type?: string; id?: string}[]).findLast(part => part.type === 'toolCall' && part.id);
      if (call?.id) return call.id;
    }
    return undefined;
  }

  /** `swarm{action:"join"}`: the coordinator's chat leaves its own swarm (stopped and archived, nothing deleted) and joins
   * another as a worker, its brief the post at `briefSeq`. Its next turn starts with that brief once this one ends. */
  async join(accountId: number, own: SwarmBoard, actor: string, args: {swarm?: string; brief_seq?: number}) {
    if (actor !== 'coordinator') throw new SwarmError('FORBIDDEN', 'only a coordinator\'s chat joins another swarm');
    if (!args.swarm || args.swarm === own.meta.id) throw new SwarmError('BAD_REQUEST', 'swarm is required: the id of the swarm to join');
    const target = this.board(accountId, args.swarm), sessionId = own.meta.coordinatorId;
    if (target.meta.archivedAt) throw new SwarmError('BAD_REQUEST', 'that swarm is archived');
    if (target.memberBySession(sessionId)) throw new SwarmError('CONFLICT', 'this chat is already in that swarm');
    let name: string;
    do name = `joined-${randomBytes(2).toString('hex')}`; while (target.member(name));
    const posted = args.brief_seq ? target.bySeqs([args.brief_seq])[0] : undefined;
    if (args.brief_seq && !posted) throw new SwarmError('BAD_REQUEST', `no post #${args.brief_seq} in that swarm`);
    await this.#leave(accountId, own, sessionId);
    const chat = this.#deps.chats.get(accountId, sessionId);
    target.addMember({name, role: 'worker', sessionId, state: 'working', wakeMode: 'mentions', model: chat?.model ? {provider: chat.model.provider, modelId: chat.model.modelId} : null,
      channels: [], workspace: {mode: 'inherit', path: chat?.cwd ?? target.meta.cwd}, addedBy: 'coordinator', lastReadSeq: target.head, lastPostSeq: null, waitSince: null,
      waitFrom: target.head, createdAt: at(), killedAt: null, joined: true});
    this.#indexOf(accountId).set(sessionId, {swarmId: target.meta.id, name});
    this.#emit(accountId, target, 'member');
    const message = this.#post(accountId, target, {agent: SYSTEM_AUTHOR, text: `${name} joined${posted ? ` for #${posted.seq}` : ''}`, kind: 'system'});
    target.updateMember(name, {lastReadSeq: message.seq, waitFrom: message.seq});
    // The brief is a post, another agent's words: it rides as the board's, not as Aux's.
    this.#afterTurn(accountId, target, name, posted ? `[swarm] You joined swarm ${target.meta.id} as ${name}. Your assignment is post #${posted.seq}, below. Read the board for context, then do the work and wait for more.`
      : `[swarm] You joined swarm ${target.meta.id} as ${name}. ${JOIN_BRIEF}`, 'join', posted && formatMessage(posted),
      posted ? {fromName: posted.agent, senders: [posted.agent], postCount: 1, seqs: [posted.seq]} : undefined);
    return {joined: target.meta.id, name, seq: posted?.seq ?? null};
  }

  /** The coordinator's chat leaving its swarm: every other member stops, the swarm is archived, nothing is deleted. */
  async #leave(accountId: number, board: SwarmBoard, sessionId: string) {
    const boardKey = key(accountId, board.meta.id), upTo = board.head;
    this.#halting.add(boardKey);
    try {
      await Promise.all(Object.values(board.members).filter(member => member.sessionId !== sessionId && member.state !== 'killed')
        .map(member => this.#stopMember(accountId, board, member, upTo)));
    } finally {
      this.#halting.delete(boardKey);
    }
    board.setMeta({stopped: true, archivedAt: at()});
    this.#forget(accountId, board);
    this.#emit(accountId, board, 'state');
  }

  async kill(accountId: number, board: SwarmBoard, actor: string, name: string) {
    const targets = board.resolveNames(name).filter(each => board.member(each)!.state !== 'killed');
    if (!targets.length) throw new SwarmError('NOT_FOUND', `unknown member: ${name}`);
    for (const target of targets) {
      const member = board.member(target)!;
      if (member.role === 'coordinator') throw new SwarmError('FORBIDDEN', 'cannot kill the coordinator');
      if (actor !== 'coordinator' && actor !== 'you' && member.addedBy !== actor && target !== actor)
        throw new SwarmError('FORBIDDEN', `you can only kill helpers you added (${target} belongs to ${member.addedBy})`);
      if ((member.role === 'narrator' || member.role === 'monitor') && actor !== 'coordinator' && actor !== 'you')
        throw new SwarmError('FORBIDDEN', 'only the coordinator kills the narrator or monitor');
    }
    const when = at();
    for (const target of targets) {
      const member = board.member(target)!, chatKey = key(accountId, member.sessionId);
      board.updateMember(target, {state: 'killed', killedAt: when, waitSince: null});
      if (target !== actor) this.#cancel(accountId, member.sessionId);
      this.#parks.delete(chatKey);
      this.#starting.delete(chatKey);
      this.#watching.delete(chatKey);
      this.#needsYou.delete(chatKey);
      this.#postTimes.delete(`${key(accountId, board.meta.id)}:${target}`);
      // A member killing itself is inside its own tool call: its turn ends with that call (the tool's `endTurn`), and
      // stopping its run from here would wait on the call that is waiting on this.
      if (target !== actor && (this.#deps.server.isRunning(accountId, member.sessionId) || ACTIVE.has(this.#deps.chats.get(accountId, member.sessionId)?.status ?? '')))
        await this.#deps.server.abort(accountId, member.sessionId).catch(() => {});
      for (const channel of member.channels) if (board.channels[channel]?.subscribers.includes(target)) board.subscribe(target, channel, false);
    }
    if (targets.some(target => board.member(target)!.role === 'monitor')) this.#ensureMonitor(accountId, board);
    this.#emit(accountId, board, 'member');
    this.#post(accountId, board, {agent: actor === 'you' ? SYSTEM_AUTHOR : actor, text: `${targets.join(', ')} ${targets.length === 1 ? 'was' : 'were'} killed ${actor === 'you' ? 'from Aux' : `by ${actor}`}`, kind: 'system'});
    return {killed: targets, self: targets.includes(actor)};
  }

  async setModel(accountId: number, board: SwarmBoard, actor: string, args: {name?: string; provider?: string; model?: string}) {
    const name = args.name || actor;
    const target = this.#member(board, name);
    if (target.state === 'killed') throw new SwarmError('BAD_REQUEST', `${name} was killed`);
    // The monitor switches any member stalled on quota, as the coordinator's contract has it do.
    const monitorOnQuota = board.member(actor)?.role === 'monitor' && target.quotaPaused;
    if (actor !== 'coordinator' && actor !== 'you' && name !== actor && target.addedBy !== actor && !monitorOnQuota)
      throw new SwarmError('FORBIDDEN', 'you can only switch your own model or your helpers\'');
    if (!args.model) throw new SwarmError('BAD_REQUEST', 'model is required');
    const {selection, levels} = (await this.#resolveModel(accountId, target.sessionId, args.provider, args.model))!;
    const chat = this.#deps.chats.get(accountId, target.sessionId), wanted = chat?.model?.thinkingLevel;
    // The chat's effort, fitted to what the new model offers (the pages' rule), so a level it lacks is never sent.
    const thinkingLevel = levels?.length ? fitThinkingLevel(levels, wanted) : wanted;
    this.#deps.chats.update(accountId, target.sessionId, {model: {...chat?.model, ...selection, ...thinkingLevel ? {thinkingLevel} : {}}});
    await this.#deps.server.refreshModel(accountId, target.sessionId);
    board.updateMember(name, {model: selection, quotaPaused: false, stopReason: null});
    this.#emit(accountId, board, 'member');
    this.#post(accountId, board, {agent: actor === 'you' ? SYSTEM_AUTHOR : actor, text: `${name} now runs on ${selection.provider}/${selection.modelId}, switched ${actor === 'you' ? 'from Aux' : `by ${actor}`}`, kind: 'system'});
    if (target.state === 'stopped' || target.state === 'waiting') this.#wake(accountId, board, name, 'model');
    return {name, model: selection};
  }

  setTitle(accountId: number, board: SwarmBoard, actor: string, title: string) {
    if (actor !== 'coordinator' && actor !== 'you') throw new SwarmError('FORBIDDEN', 'only the coordinator names the swarm');
    const clean = oneLine(String(title ?? ''));
    if (!clean || clean.length > 80) throw new SwarmError('BAD_REQUEST', 'title required, 80 characters at most');
    board.setTitle(clean);
    // The coordinator's prompt names the swarm: it loads again before its next run.
    void this.#deps.server.reload(accountId, board.meta.coordinatorId).catch(() => {});
    this.#emit(accountId, board, 'title');
    return {title: clean};
  }

  /** \`swarm folder\`: the swarm works in \`folder\`, which the person let it (the tool asked them when the chat could not
   * already change it). The coordinator may change it from now on, and the workers added after it work there. */
  async workIn(accountId: number, board: SwarmBoard, actor: string, folder: string) {
    if (actor !== 'coordinator') throw new SwarmError('FORBIDDEN', 'only the coordinator sets the swarm\'s folder');
    if (board.meta.folder === folder) return {folder};
    await this.#deps.useFolder?.(accountId, board.meta.coordinatorId, folder);
    board.setMeta({folder});
    // Its working folder is the chat's from its next load.
    void this.#deps.server.reload(accountId, board.meta.coordinatorId).catch(() => {});
    this.#post(accountId, board, {agent: SYSTEM_AUTHOR, text: `The swarm works in ${folder}`, kind: 'system'});
    this.#emit(accountId, board, 'member');
    return {folder};
  }

  channel(accountId: number, board: SwarmBoard, actor: string, args: {op?: string; channel?: string; topic?: string; name?: string}) {
    const me = this.#member(board, actor);
    const op = args.op ?? 'list';
    if (op === 'list') return {channels: Object.values(board.channels).map(channel => ({name: channel.name, topic: channel.topic, subscribers: channel.subscribers.length, archived: channel.archived}))};
    const name = String(args.channel ?? '');
    try {
      if (op === 'create') {
        const problem = channelProblem(name);
        if (problem) throw new Error(problem);
        if (me.role === 'narrator' || me.role === 'monitor') throw new Error(`the ${me.role} does not create channels`);
        const {channel, message} = board.createChannel(name, String(args.topic ?? '').slice(0, 200), actor);
        // A worker that makes a channel is in it.
        if (me.role === 'worker') board.subscribe(actor, name, true);
        this.#afterPost(accountId, board, message);
        return {channel};
      }
      if (op === 'archive') {
        const {channel, message} = board.archiveChannel(name, actor);
        this.#afterPost(accountId, board, message);
        return {channel};
      }
      if (op === 'subscribe' || op === 'unsubscribe') {
        const target = args.name || actor, member = this.#member(board, target);
        if (target !== actor && actor !== 'coordinator' && member.addedBy !== actor) throw new Error(`cannot move ${target}`);
        const {channel, message} = board.subscribe(target, name, op === 'subscribe');
        this.#afterPost(accountId, board, message);
        if (member.state === 'stopped') this.#wake(accountId, board, target, 'nudge');
        return {channel};
      }
    } catch (error) {
      if (error instanceof SwarmError) throw error;
      throw new SwarmError('BAD_REQUEST', error instanceof Error ? error.message : String(error));
    }
    throw new SwarmError('BAD_REQUEST', `unknown channel op: ${op}`);
  }

  /** `read_board`: a member's view after `since` (or named sequences), fitted; moves its read cursor. Posts are other
   * agents' words: what could pass for Aux's markup in them is made inert. */
  read(board: SwarmBoard, actor: string, args: {since?: number; seqs?: number[]; channel?: string; limit?: number; mentions_only?: boolean; status?: boolean}) {
    const me = this.#member(board, actor);
    const head = board.head;
    let messages: BoardMessage[];
    if (Array.isArray(args.seqs) && args.seqs.length) {
      const channels = board.visibleChannels(actor);
      messages = board.bySeqs(args.seqs).filter(message => board.visibleTo(message, actor, channels));
    } else {
      const since = Number.isInteger(args.since) ? args.since! : Math.max(0, head - 20);
      if (since > head) throw new SwarmError('BAD_REQUEST', `since ${since} is past head #${head}`);
      messages = board.unread(actor, since, args.channel);
    }
    if (args.mentions_only) messages = messages.filter(message => message.all || message.mentions.includes(actor) || message.mentions.includes(actor.replace(/-\d+$/, '')));
    const limit = Math.max(1, Math.min(200, Math.floor(args.limit ?? 200)));
    // With `since`, a page is the oldest `limit` after it, so paging forward never skips; without, the newest.
    if (messages.length > limit) messages = Number.isInteger(args.since) ? messages.slice(0, limit) : messages.slice(-limit);
    const fitted = fitMessages(messages, READ_BOARD_BYTES);
    const last = fitted.last || me.lastReadSeq;
    if (last > me.lastReadSeq) board.updateMember(actor, {lastReadSeq: last});
    const more = messages.length && fitted.last < (messages.at(-1)?.seq ?? 0) || (Number.isInteger(args.since) && board.unread(actor, last, args.channel).length > 0 && last < head);
    return [`head #${head}; read through #${last}${more ? '; more after it' : ''}`, '', neutralise(fitted.text) || '(no messages)', ...args.status ? ['', this.status(board, actor)] : []].join('\n');
  }

  /** `swarm_wait`: what it has not read since `since`, at once; else it parks when its turn ends. */
  wait(accountId: number, board: SwarmBoard, actor: string, args: {since?: number; mentions_only?: boolean}) {
    const me = this.#member(board, actor);
    const since = args.since;
    if (!Number.isInteger(since) || since! < 0) throw new SwarmError('BAD_REQUEST', 'since is required: the highest sequence you have read');
    if (since! > board.head) throw new SwarmError('BAD_REQUEST', `since ${since} is past head #${board.head}`);
    const mode: WakeMode = args.mentions_only === false ? 'anything' : 'mentions';
    const probe = {...me, wakeMode: mode, state: 'waiting' as const, waitFrom: since!};
    const unread = board.unread(actor, since!);
    if (unread.some(message => wakeReason(message, probe, board.channels, since!))) {
      const fitted = fitMessages(unread.filter(message => message.agent !== actor), WAKE_BYTES);
      board.updateMember(actor, {lastReadSeq: Math.max(me.lastReadSeq, fitted.last)});
      return {woke: true as const, text: `Already waiting for you since #${since}:\n\n${neutralise(fitted.text)}`};
    }
    this.#parks.set(key(accountId, me.sessionId), {since: since!, mode});
    return {woke: false as const, text: `Parked after #${since} (${mode === 'anything' ? 'any post you can see' : 'mentions'} wake you). Your turn ends now.`};
  }

  /** `swarm_publish_view`: the narrator's Overview, checked and stamped. */
  publishView(accountId: number, board: SwarmBoard, actor: string, view: unknown) {
    const me = this.#member(board, actor);
    if (me.role !== 'narrator' && me.role !== 'coordinator') throw new SwarmError('FORBIDDEN', 'only the narrator publishes the Overview');
    if (!view || typeof view !== 'object' || Array.isArray(view)) throw new SwarmError('BAD_REQUEST', 'view must be an object');
    const stamped = {...view as Record<string, unknown>, version: 1, updated_at: at(), as_of_seq: Math.min(Number((view as {as_of_seq?: unknown}).as_of_seq) || board.head, board.head)};
    const size = Buffer.byteLength(JSON.stringify(stamped));
    if (size > MAX_VIEW_BYTES) throw new SwarmError('BAD_REQUEST', `view is ${size} bytes; keep it under ${MAX_VIEW_BYTES}`);
    board.writeView(sanitizeView(stamped));
    this.#emit(accountId, board, 'view');
    return {published: true, as_of_seq: stamped.as_of_seq};
  }

  /** The person's or the coordinator's nudge to a parked or stopped member. */
  nudge(accountId: number, swarmId: string, name: string, note?: string) {
    const board = this.board(accountId, swarmId);
    if (board.meta.archivedAt) throw new SwarmError('CONFLICT', 'This swarm is archived; unarchive it first.');
    const member = this.#member(board, name);
    if (member.state === 'killed') throw new SwarmError('BAD_REQUEST', `${name} was killed`);
    if (member.state === 'working') return {woke: false};
    return {woke: this.#wake(accountId, board, name, 'nudge', note)};
  }

  /** Tool-level wake: a single member, a numbered group by base name, or every currently `stopped` member (`stopped: true`). */
  wakeMembers(accountId: number, board: SwarmBoard, actor: string, args: {name?: string; stopped?: boolean; message?: string}) {
    if (board.meta.archivedAt) throw new SwarmError('CONFLICT', 'This swarm is archived; unarchive it first.');
    if (args.stopped) {
      if (actor !== 'coordinator') throw new SwarmError('FORBIDDEN', 'only the coordinator wakes all stopped members');
      const targets = Object.values(board.members).filter(member => member.state === 'stopped');
      const woke: string[] = [], skipped: string[] = [];
      for (const member of targets) {
        if (this.#wake(accountId, board, member.name, 'nudge', args.message)) woke.push(member.name);
        else skipped.push(member.name);
      }
      return {woke, skipped};
    }
    if (!args.name) throw new SwarmError('BAD_REQUEST', 'name is required (or pass stopped:true to wake all stopped members)');
    const exact = board.member(args.name);
    if (exact) {
      if (actor !== 'coordinator' && exact.addedBy !== actor) throw new SwarmError('FORBIDDEN', 'you can only wake helpers you added');
      if (exact.state === 'killed') throw new SwarmError('BAD_REQUEST', `${args.name} was killed`);
      return {woke: exact.state === 'working' ? false : this.#wake(accountId, board, exact.name, 'nudge', args.message)};
    }
    const group = board.resolveNames(args.name).filter(each => board.member(each)!.state !== 'killed');
    if (!group.length) throw new SwarmError('NOT_FOUND', `unknown member: ${args.name}`);
    for (const target of group) {
      if (actor !== 'coordinator' && board.member(target)!.addedBy !== actor) throw new SwarmError('FORBIDDEN', 'you can only wake helpers you added');
    }
    const woke: string[] = [], skipped: string[] = [];
    for (const target of group) {
      if (this.#wake(accountId, board, target, 'nudge', args.message)) woke.push(target);
      else skipped.push(target);
    }
    return {woke, skipped};
  }

  /** Stops one member; the coordinator waits, read up to `upTo` (the swarm's own line about the stop stays unread for it). */
  async #stopMember(accountId: number, board: SwarmBoard, member: Member, upTo: number) {
    const chatKey = key(accountId, member.sessionId);
    this.#parks.delete(chatKey);
    this.#starting.delete(chatKey);
    this.#watching.delete(chatKey);
    this.#needsYou.delete(chatKey);
    const onItsWay = this.#cancel(accountId, member.sessionId);
    const running = this.#deps.server.isRunning(accountId, member.sessionId) || ACTIVE.has(this.#deps.chats.get(accountId, member.sessionId)?.status ?? '');
    if (running) await this.#deps.server.abort(accountId, member.sessionId).catch(() => {});
    if (member.role !== 'coordinator') board.updateMember(member.name, {state: 'stopped', waitSince: null, stopReason: {kind: 'user_stop', message: 'Stopped from Aux', at: at()}});
    else board.updateMember(member.name, {state: 'waiting', waitSince: at(), waitFrom: upTo, lastReadSeq: Math.max(member.lastReadSeq, upTo)});
    return running || onItsWay;
  }

  /** The person's Stop: every running member stops and the stall watch sleeps until work starts again (the person's next
   * message to the coordinator, a post naming a member, or Wake). */
  async stop(accountId: number, swarmId: string) {
    return this.#halt(accountId, this.board(accountId, swarmId), false);
  }

  /** Stop (and, when `archiving`, archive): the swarm is marked first, so no post wakes or revives a member while the aborts
   * land, and its line is posted first, so whichever member runs next reads it. Every member stops at once. */
  async #halt(accountId: number, board: SwarmBoard, archiving: boolean) {
    const boardKey = key(accountId, board.meta.id);
    this.#halting.add(boardKey);
    try {
      board.setMeta({stopped: true});
      const upTo = board.head;
      this.#post(accountId, board, {agent: SYSTEM_AUTHOR, text: archiving ? 'The swarm was archived from Aux' : 'Every member was stopped from Aux', kind: 'system'});
      const live = Object.values(board.members).filter(member => member.state !== 'killed');
      const ran = await Promise.all(live.map(member => this.#stopMember(accountId, board, member, upTo)));
      for (const id of this.#postTimes.keys()) if (id.startsWith(`${boardKey}:`)) this.#postTimes.delete(id);
      this.#dormant(accountId, board);
      if (archiving) board.setMeta({archivedAt: at()});
      this.#emit(accountId, board, 'state');
      return {stopped: true, members: live.filter((_, index) => ran[index]).map(member => member.name)};
    } finally {
      this.#halting.delete(boardKey);
    }
  }

  /** Hides a swarm and lets it go: it stops, its coordinator's chat is an ordinary chat again, and nothing is deleted. */
  async archive(accountId: number, swarmId: string) {
    const board = this.board(accountId, swarmId);
    if (board.meta.archivedAt) return {archived: true};
    await this.#halt(accountId, board, true);
    this.#forget(accountId, board);
    await this.#deps.server.reload(accountId, board.meta.coordinatorId).catch(() => {});
    this.#emit(accountId, board, 'state');
    return {archived: true};
  }

  /** Brings an archived swarm back, stopped as it was archived; refused while its coordinator's chat is in another swarm. */
  async unarchive(accountId: number, swarmId: string) {
    const board = this.board(accountId, swarmId);
    if (!board.meta.archivedAt) return {archived: false};
    for (const member of Object.values(board.members)) {
      const elsewhere = member.state !== 'killed' && this.memberOf(accountId, member.sessionId);
      if (elsewhere && elsewhere.board !== board) throw new SwarmError('CONFLICT', `${member.name}'s chat is now in another swarm (${elsewhere.board.meta.title || elsewhere.board.meta.id}).`);
    }
    // Its line goes up while the swarm is still archived, so it is history and wakes no one: the swarm comes back stopped.
    this.#post(accountId, board, {agent: SYSTEM_AUTHOR, text: 'The swarm was unarchived from Aux', kind: 'system'});
    board.setMeta({archivedAt: null});
    this.#enlist(accountId, board);
    await this.#deps.server.reload(accountId, board.meta.coordinatorId).catch(() => {});
    this.#ensureMonitor(accountId, board);
    this.#emit(accountId, board, 'state');
    return {archived: false};
  }

  /** What the host holds for a swarm that no longer runs: its timer, its rate windows and its posts in memory. */
  #forget(accountId: number, board: SwarmBoard) {
    this.#ensureMonitor(accountId, board);
    for (const id of this.#postTimes.keys()) if (id.startsWith(`${key(accountId, board.meta.id)}:`)) this.#postTimes.delete(id);
    board.release();
  }

  // ---- the monitor ----

  #ensureMonitor(accountId: number, board: SwarmBoard) {
    const id = key(accountId, board.meta.id);
    const monitor = Object.values(board.members).find(member => member.role === 'monitor' && member.state !== 'killed');
    let state = this.#monitors.get(id);
    if (!monitor || this.#closed || board.meta.archivedAt) {
      if (state) clearInterval(state.timer);
      this.#monitors.delete(id);
      return;
    }
    if (!state) this.#monitors.set(id, state = {timer: undefined, dormant: board.meta.done || !!board.meta.stopped, quiet: 0});
    if (state.dormant || state.timer) return;
    state.timer = setInterval(() => this.#tick(accountId, board), this.#deps.tickMs ?? TICK_MS);
    state.timer.unref?.();
  }

  #tick(accountId: number, board: SwarmBoard) {
    const state = this.#monitors.get(key(accountId, board.meta.id));
    if (!state || state.dormant || this.#closed) return;
    if (board.meta.done || board.meta.stopped || board.meta.archivedAt) return this.#dormant(accountId, board);
    const members = Object.values(board.members).filter(member => member.state !== 'killed');
    const monitor = members.find(member => member.role === 'monitor');
    const others = members.filter(member => member.role === 'worker' || member.role === 'coordinator');
    if (!monitor || !others.some(member => member.role === 'worker')) return this.#dormant(accountId, board);
    if (!others.every(member => member.state === 'waiting' || member.state === 'stopped')) return void (state.quiet = 0);
    state.quiet++;
    // Only a parked monitor is ticked: a stopped one (it failed) is revived by a post naming it, not by its timer.
    if (monitor.state === 'waiting') this.#wake(accountId, board, monitor.name, 'tick');
    if (state.quiet >= QUIET_TICKS) this.#dormant(accountId, board);
  }

  #dormant(accountId: number, board: SwarmBoard) {
    const state = this.#monitors.get(key(accountId, board.meta.id));
    if (!state) return;
    state.dormant = true;
    state.quiet = 0;
    clearInterval(state.timer);
    state.timer = undefined;
  }

  /** For tests: runs one monitor tick now, and whether the monitor's timer is armed. */
  tickNow(accountId: number, swarmId: string) {
    this.#tick(accountId, this.board(accountId, swarmId));
  }
  monitorArmed(accountId: number, swarmId: string) {
    return !!this.#monitors.get(key(accountId, swarmId))?.timer;
  }
}

type AddArgs = {name?: string; brief?: string; n?: number; tasks?: string[]; model?: string; provider?: string; fork?: string; workspace?: WorkspaceMode; channels?: string[]};

/** Keeps the Overview's navigation to what it may be: a member's chat, a board post, a file, or an https page. */
function sanitizeView(view: Record<string, unknown>) {
  const clean = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(clean);
    if (!value || typeof value !== 'object') return value;
    const object = value as Record<string, unknown>;
    if (object.type === 'url' && 'target' in object && !/^https:\/\//i.test(String(object.target))) return undefined;
    const out: Record<string, unknown> = {};
    for (const [field, inner] of Object.entries(object)) {
      const next = clean(inner);
      if (next !== undefined) out[field] = Array.isArray(next) ? next.filter(item => item !== undefined) : next;
    }
    return out;
  };
  return clean(view) as Record<string, unknown>;
}

/** One-line preview of a tool call's key argument (command, path, query, action) for swarm inspection. */
function toolPreview(name: string, args: unknown): string {
  if (!args || typeof args !== 'object') return name;
  const record = args as Record<string, unknown>;
  const detail = record.command ?? record.title ?? record.path ?? record.file_path ?? record.action ?? record.query ?? record.url ?? record.name;
  return typeof detail === 'string' && detail.trim() ? `${name}: ${neutralise(clip(oneLine(detail), 140))}` : name;
}

function contentTextOf(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((part): part is {type: string; text?: string} => !!part && typeof part === 'object' && (part as {type?: unknown}).type === 'text' && typeof (part as {text?: unknown}).text === 'string')
    .map(part => part.text!)
    .join('\n');
}

type ActivityEntry = {
  at: string | null;
  kind: 'assistant' | 'tool' | 'error';
  summary: string;
  tool?: string;
  status?: 'running' | 'ok' | 'error';
};

/** Summarises a member chat's transcript + in-flight tool calls into neutralised entries for `swarm{action:"inspect"}`. */
function summarizeTranscript(rows: readonly {id: string; msg: TranscriptMsg}[], liveTools: readonly unknown[], isRunning: boolean, limit: number) {
  const results = new Map<string, {isError: boolean; preview: string}>();
  for (const {msg} of rows) {
    if (msg.role === 'toolResult' && typeof msg.toolCallId === 'string') {
      const text = oneLine(contentTextOf(msg.content));
      results.set(msg.toolCallId, {isError: msg.isError === true, preview: text ? neutralise(clip(text, 160)) : ''});
    }
  }
  const entries: ActivityEntry[] = [];
  let lastTimestamp = 0;
  let lastReplyPreview: string | null = null;
  let openTool: {id: string; name: string; summary: string} | undefined;

  for (const {msg} of rows) {
    if (typeof msg.timestamp === 'number' && msg.timestamp > lastTimestamp) lastTimestamp = msg.timestamp;
    if (msg.role !== 'assistant') continue;
    const when = typeof msg.timestamp === 'number' ? new Date(msg.timestamp).toISOString() : null;
    if (Array.isArray(msg.content)) {
      const textParts: string[] = [];
      for (const raw of msg.content) {
        if (!raw || typeof raw !== 'object') continue;
        const part = raw as {type?: string; text?: string; id?: string; name?: string; arguments?: unknown};
        if (part.type === 'text' && typeof part.text === 'string' && part.text.trim()) {
          textParts.push(part.text.trim());
        } else if (part.type === 'toolCall' && typeof part.name === 'string') {
          const id = typeof part.id === 'string' ? part.id : '';
          const summary = toolPreview(part.name, part.arguments);
          const result = id ? results.get(id) : undefined;
          if (!result && isRunning) openTool = {id, name: part.name, summary};
          entries.push({
            at: when,
            kind: 'tool',
            tool: part.name,
            status: result ? (result.isError ? 'error' : 'ok') : isRunning ? 'running' : 'ok',
            summary: result?.isError && result.preview ? `${summary} -> error: ${result.preview}` : summary,
          });
        }
      }
      if (textParts.length) {
        const preview = neutralise(clip(oneLine(textParts.join(' ')), 240));
        lastReplyPreview = preview;
        entries.push({at: when, kind: 'assistant', summary: preview});
      }
    }
    if ((msg.stopReason === 'error' || msg.stopReason === 'aborted') && msg.errorMessage) {
      entries.push({at: when, kind: 'error', summary: `${msg.stopReason}: ${neutralise(clip(oneLine(msg.errorMessage), 240))}`});
    }
  }

  let activeTool: {name: string; summary: string} | null = openTool ? {name: openTool.name, summary: openTool.summary} : null;
  if (!activeTool && isRunning && liveTools.length) {
    for (let index = liveTools.length - 1; index >= 0; index--) {
      const call = liveTools[index] as {id?: string; name?: string; arguments?: unknown} | undefined;
      if (call?.name && (!call.id || !results.has(call.id))) {
        activeTool = {name: call.name, summary: toolPreview(call.name, call.arguments)};
        break;
      }
    }
  }
  return {
    activeTool,
    lastActivityAt: lastTimestamp ? new Date(lastTimestamp).toISOString() : null,
    lastReplyPreview,
    entries: entries.slice(-limit),
  };
}

function neutraliseWorkspace(workspace: WorkspaceInspection): WorkspaceInspection {
  return {
    ...workspace,
    ...(workspace.headSubject ? {headSubject: neutralise(workspace.headSubject)} : {}),
    ...(workspace.commitsAhead ? {commitsAhead: workspace.commitsAhead.map(neutralise)} : {}),
    ...(workspace.changedFiles ? {changedFiles: workspace.changedFiles.map(neutralise)} : {}),
    ...(workspace.diffStat ? {diffStat: neutralise(workspace.diffStat)} : {}),
    ...(workspace.workingDiffStat ? {workingDiffStat: neutralise(workspace.workingDiffStat)} : {}),
    ...(workspace.diff ? {diff: neutralise(workspace.diff)} : {}),
    ...(workspace.error ? {error: neutralise(workspace.error)} : {}),
  };
}

/** The host each daemon makes with its agent server (namespaces/agent-server.ts). */
export const swarmHosts = new WeakMap<object, SwarmHost>();

export {formatMessage};
