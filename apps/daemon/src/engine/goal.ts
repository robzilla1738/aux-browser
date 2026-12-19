/* See THIRD_PARTY.md for applicable source credits. */
import {randomUUID} from 'node:crypto';
import type {AgentMessage} from '@earendil-works/pi-agent-core';
import type {Message, Usage} from '@earendil-works/pi-ai';
import {codexKickoffText, continuationText, JUDGE_NUDGE, JUDGE_SYSTEM, judgeText, kickoffText, reminderText} from '../prompts/goal.ts';
import {addUsage, shortened, writeSummary, type ModelStamp, type SummaryRequest} from './summary.ts';
import {answerRoom} from '../models/one-shot.ts';

/** A goal's limits: its text, the rounds in a row
 * without progress before it pauses, and how long it waits on the person before it pauses. */
export const MAX_OBJECTIVE = 65_536, MAX_STALLS = 3, WAIT_LIMIT_MS = 30 * 60_000;
/** The kickoff's, a resume's and a continuation's hidden row, and the check's row. */
export const GOAL_KIND = 'goal', GOAL_CHECK = 'goal-check';

export type GoalStatus = 'active' | 'paused' | 'blocked' | 'done';
export type GoalCause = 'user' | 'stopped' | 'rounds' | 'stalled' | 'restarted' | 'failed' | 'limit' | 'unusable' | 'check-failed' | 'idle' | 'budget' | 'ended';
export interface Goal {
  id: string;
  objective: string;
  status: GoalStatus;
  /** While active: a round under way, its check, or waiting on the chat's background work. */
  phase?: 'working' | 'checking' | 'waiting';
  /** The reviewer's latest words. */
  reason?: string;
  cause?: GoalCause;
  /** The round under way, from 1. A manual resume resets the count. */
  round: number;
  /** Older saved goals keep their original budget until explicitly resumed. */
  maxRounds?: number;
  /** Rounds in a row without progress: no tool call, or the reviewer's reason unchanged. */
  stalls?: number;
  /** Paused at a usage limit: the continuation at the reset goes on with it (limit-recovery.mjs). */
  limited?: boolean;
  /** Codex keeps the goal on its own thread; `start` is what its next turn tells it, and `unseen` a change of its not yet
   * in the transcript. */
  native?: 'codex';
  start?: 'set' | 'resume';
  unseen?: boolean;
  updatedAt: number;
}
export type Verdict = {verdict: 'done' | 'continue' | 'blocked' | 'paused' | 'wait'; reason: string; next_step?: string};
export type GoalAction = {action: 'set'; objective: string} | {action: 'pause' | 'resume' | 'clear'};

const VERDICTS = new Set(['done', 'continue', 'blocked', 'paused', 'wait']);
const REASON = 1_000;
/** The reviewer's answer, from a reply that may wrap its JSON in a fence or a sentence. "wait" only while there is work to
 * wait for (`waits`): otherwise nothing would wake the chat to check again. */
export function parseVerdict(text: string, waits = false): Verdict | undefined {
  const start = text.indexOf('{'), end = text.lastIndexOf('}');
  if (start < 0 || end < start) return undefined;
  let value: {verdict?: unknown; reason?: unknown; next_step?: unknown};
  try { value = JSON.parse(text.slice(start, end + 1)); } catch { return undefined; }
  if (!VERDICTS.has(value?.verdict as string) || typeof value.reason !== 'string' || (value.next_step !== undefined && typeof value.next_step !== 'string')) return undefined;
  if (value.verdict === 'wait' && !waits) return undefined;
  const next = (value.next_step as string | undefined)?.trim();
  return {verdict: value.verdict as Verdict['verdict'], reason: value.reason.trim().slice(0, REASON), ...next ? {next_step: next.slice(0, REASON)} : {}};
}

/** `/goal "Ship it"` and `/goal Ship it` set the same objective. */
export function unquote(text: string): string {
  const quoted = /^(["'“‘])([\s\S]*)(["'”’])$/.exec(text.trim());
  const pairs: Record<string, string> = {'"': '"', "'": "'", '“': '”', '‘': '’'};
  return quoted && pairs[quoted[1]!] === quoted[3] ? quoted[2]!.trim() : text.trim();
}

const normal = (text: string) => text.trim().toLowerCase().replace(/\s+/g, ' ');
const isGoalRow = (message: unknown, goalId: string) => (message as {role?: string; kind?: string; metadata?: {goalId?: string}}).role === 'system-message'
  && (message as {kind?: string}).kind === GOAL_KIND && (message as {metadata?: {goalId?: string}}).metadata?.goalId === goalId;
/** Whether the model called a tool since the goal's last kickoff or continuation; with none in view (a compaction took it),
 * the round counts as progress. */
export function usedTools(messages: readonly AgentMessage[], goalId: string): boolean {
  const from = messages.findLastIndex(message => isGoalRow(message, goalId));
  return from < 0 || messages.slice(from + 1).some(message => (message as {role?: string}).role === 'assistant'
    && ((message as {content?: {type?: string}[]}).content ?? []).some(part => part.type === 'toolCall'));
}

/** The goal after a round's check, and whether another round starts. */
export function afterCheck(goal: Goal, verdict: Verdict | undefined, {progressed, now}: {progressed: boolean; now: number}): {goal: Goal; more: boolean} {
  const {phase: _phase, cause: _cause, ...base} = goal, at = {...base, updatedAt: now};
  if (!verdict) return {goal: {...at, status: 'paused', cause: 'unusable'}, more: false};
  const reason = verdict.reason || undefined;
  if (verdict.verdict === 'wait') return {goal: {...at, status: 'active', phase: 'waiting', ...reason ? {reason} : {}}, more: false};
  if (verdict.verdict !== 'continue') return {goal: {...at, status: verdict.verdict === 'done' ? 'done' : verdict.verdict, ...reason ? {reason} : {}}, more: false};
  const stalled = !progressed || (goal.reason !== undefined && normal(goal.reason) === normal(verdict.reason)), stalls = stalled ? (goal.stalls ?? 0) + 1 : 0;
  if (stalls >= MAX_STALLS) return {goal: {...at, status: 'paused', cause: 'stalled', stalls, ...reason ? {reason} : {}}, more: false};
  if (goal.maxRounds !== undefined && goal.round >= goal.maxRounds) return {goal: {...at, status: 'paused', cause: 'rounds', stalls, ...reason ? {reason} : {}}, more: false};
  return {goal: {...at, status: 'active', phase: 'working', round: goal.round + 1, stalls, ...reason ? {reason} : {}}, more: true};
}

export interface GoalHost {
  /** The chat's goal, its status, and whether it is a sub-agent (which never has one). */
  chat(accountId: number, chatId: string): {goal?: Goal | undefined; status?: string; subagent?: boolean} | undefined;
  save(accountId: number, chatId: string, goal: Goal | undefined): void;
  /** The chat's own work still running: its background processes by title, and whether a sub-agent of its own runs. */
  background(accountId: number, chatId: string): {processes: string[]; subagents: boolean};
  /** A CLI chat's check: one tool-free completion on the chat's quick model, outside its own session, its text made for the
   * tokens of input that model has room for. */
  ask(accountId: number, chatId: string, system: string, text: (tokens: number) => string, signal: AbortSignal): Promise<{text: string; usage?: Usage | undefined; model?: ModelStamp | undefined}>;
  now?(): number;
  uuid?(): string;
}
/** A round that ended cleanly, as the session gives it (session.ts `afterTurn`). */
export interface GoalTurn {
  signal: AbortSignal;
  /** The chat's context now. */
  messages: readonly AgentMessage[];
  /** The conversation as the chat's next request sends it (summary.ts), so the check reads the provider's cache. */
  request(): Promise<SummaryRequest>;
  /** Writes a row to the transcript and shows it. */
  record(row: object): Promise<void>;
  cli: boolean;
}
export class GoalError extends Error {}

export function createGoals(host: GoalHost) {
  const now = () => host.now?.() ?? Date.now(), key = (accountId: number, chatId: string) => `${accountId}:${chatId}`;
  const read = (accountId: number, chatId: string) => host.chat(accountId, chatId)?.goal;
  /** The wait for background work that never reports: a goal waiting this long with nothing run pauses. */
  const waits = new Map<string, NodeJS.Timeout>();
  const unwait = (accountId: number, chatId: string) => {
    clearTimeout(waits.get(key(accountId, chatId)));
    waits.delete(key(accountId, chatId));
  };
  const save = (accountId: number, chatId: string, goal: Goal | undefined) => {
    unwait(accountId, chatId);
    host.save(accountId, chatId, goal);
    if (goal?.status !== 'active' || goal.phase !== 'waiting') return;
    const timer = setTimeout(() => {
      waits.delete(key(accountId, chatId));
      const latest = read(accountId, chatId);
      if (latest?.id === goal.id && latest.status === 'active' && latest.phase === 'waiting') settle(accountId, chatId, latest, 'paused', 'idle');
    }, WAIT_LIMIT_MS);
    timer.unref?.();
    waits.set(key(accountId, chatId), timer);
  };
  function settle(accountId: number, chatId: string, goal: Goal, status: GoalStatus, cause: GoalCause | undefined, extra: Partial<Goal> = {}) {
    const {phase: _phase, cause: _cause, ...rest} = goal;
    const next: Goal = {...rest, status, ...cause ? {cause} : {}, ...extra, updatedAt: now()};
    save(accountId, chatId, next);
    return next;
  }
  const message = (goal: Goal, event: 'set' | 'resume' | 'continue', content: string) => ({role: 'system-message', kind: GOAL_KIND, content, timestamp: now(),
    metadata: {goalId: goal.id, event, round: goal.round, ...event === 'set' ? {objective: goal.objective} : {}}}) as unknown as AgentMessage;
  // A check that spent tokens names the model it ran on, so the usage report attributes the row.
  const checkRow = (goal: Goal, extra: {verdict?: string; usage?: Usage | undefined; model?: ModelStamp | undefined} = {}) => ({role: GOAL_CHECK, goalId: goal.id, round: goal.round, status: goal.status,
    ...goal.phase ? {phase: goal.phase} : {}, ...goal.cause ? {cause: goal.cause} : {}, ...goal.reason ? {reason: goal.reason} : {}, ...extra.verdict ? {verdict: extra.verdict} : {},
    ...extra.usage ? {usage: extra.usage, ...extra.model} : {}, timestamp: now()});

  /** The check of a round: on an API chat the chat's next request with the instruction last (summary.ts), on a CLI chat a
   * one-shot on its quick model with as much of the conversation as text as its window holds. Either answers within its
   * model's own output size. A reply with no usable verdict is asked once more. */
  async function check(goal: Goal, turn: GoalTurn, accountId: number, chatId: string, shells: string[]) {
    const prompt = judgeText(goal.objective, shells), waitable = shells.length > 0;
    const request = await turn.request();
    if (!turn.cli) {
      const written = await writeSummary(request, {prompt: () => prompt, nudge: JUDGE_NUDGE, accepts: text => !!parseVerdict(text, waitable)},
        {maxTokens: answerRoom({contextWindow: request.window, maxTokens: request.maxTokens}), signal: turn.signal});
      return {verdict: parseVerdict(written.text, waitable), usage: written.usage, model: written.model};
    }
    const conversation = {conversation: request.conversation.filter(entry => entry.role !== ('system' as string)), lead: []};
    const framed = (transcript: string) => `<conversation>\n${transcript}\n</conversation>\n\n${prompt}`;
    // The conversation as much as fits beside its frame, the instruction and the reminder a second ask adds.
    const text = (tokens: number) => {
      const transcript = shortened(conversation, tokens - Math.ceil(`${framed('')}\n\n${JUDGE_NUDGE}`.length / 4))?.[0] as Message | undefined;
      return framed(typeof transcript?.content === 'string' ? transcript.content : '');
    };
    let usage: Usage | undefined, verdict: Verdict | undefined, model: ModelStamp | undefined;
    for (let tries = 0; tries < 2 && !verdict; tries++) {
      const reply = await host.ask(accountId, chatId, JUDGE_SYSTEM, tries ? tokens => `${text(tokens)}\n\n${JUDGE_NUDGE}` : text, turn.signal);
      usage = addUsage(usage, reply.usage);
      model = reply.model;
      verdict = parseVerdict(reply.text, waitable);
    }
    return {verdict, usage, model};
  }

  return {
    read,
    /* See THIRD_PARTY.md for applicable source credits. */
    command(accountId: number, chatId: string, input: GoalAction): {goal: Goal | undefined; start?: AgentMessage; stops: boolean} {
      const chat = host.chat(accountId, chatId);
      if (!chat) throw new GoalError('Session not found');
      const goal = chat.goal;
      switch (input.action) {
        case 'set': {
          if (chat.subagent) throw new GoalError('A sub-agent can’t have a goal.');
          const objective = unquote(input.objective);
          if (!objective) throw new GoalError('Say what the goal is: /goal and what done means.');
          if (objective.length > MAX_OBJECTIVE) throw new GoalError(`A goal can be at most ${MAX_OBJECTIVE.toLocaleString('en-US')} characters (this one is ${objective.length.toLocaleString('en-US')}).`);
          const made: Goal = {id: host.uuid?.() ?? randomUUID(), objective, status: 'active', phase: 'working', round: 1, start: 'set', updatedAt: now()};
          save(accountId, chatId, made);
          return {goal: made, start: message(made, 'set', kickoffText(objective)), stops: true};
        }
        case 'resume': {
          if (goal?.status !== 'paused' && goal?.status !== 'blocked') throw new GoalError('No paused goal to resume.');
          const {cause: _cause, limited: _limited, stalls: _stalls, maxRounds: _maxRounds, phase: _phase, reason: _reason, ...rest} = goal;
          const resumed: Goal = {...rest, status: 'active', phase: 'working', round: 1, start: 'resume', updatedAt: now()};
          save(accountId, chatId, resumed);
          return {goal: resumed, start: message(resumed, 'resume', continuationText(goal.objective, ['The user resumed the goal.'])), stops: true};
        }
        case 'pause':
          if (goal?.status !== 'active') throw new GoalError('No active goal to pause.');
          return {goal: settle(accountId, chatId, goal, 'paused', 'user'), stops: true};
        case 'clear':
          if (!goal) throw new GoalError('No goal is set.');
          save(accountId, chatId, undefined);
          return {goal: undefined, stops: goal.status === 'active'};
      }
    },

    /** A round ended cleanly (session.ts `afterTurn`): checked, and the next round's hidden row when it goes on. The
     * chat's own sub-agents report back on their own, so a goal waits for them unchecked; the check is told of
     * background processes, and may wait for one. Stop aborts the check with the run. */
    async afterTurn(accountId: number, chatId: string, turn: GoalTurn): Promise<AgentMessage[] | undefined> {
      const goal = read(accountId, chatId);
      if (!goal) return undefined;
      // Codex judged its own rounds; a goal it left active when its work ended is paused, as Codex's own adapter does.
      if (goal.native) {
        if (goal.status !== 'active' && !goal.unseen) return undefined;
        const {unseen: _unseen, ...seen} = goal;
        const ended = goal.status === 'active' ? settle(accountId, chatId, seen, 'paused', 'ended') : (save(accountId, chatId, seen), seen);
        await turn.record(checkRow(ended));
        return undefined;
      }
      if (goal.status !== 'active') return undefined;
      // Its kickoff or resume has had its turn: a CLI it moves to later is told of it as a goal already under way.
      const {start: _start, ...own} = goal, {processes, subagents} = host.background(accountId, chatId);
      if (subagents) {
        save(accountId, chatId, {...own, phase: 'waiting', updatedAt: now()});
        return undefined;
      }
      save(accountId, chatId, {...own, phase: 'checking', updatedAt: now()});
      let checked: Awaited<ReturnType<typeof check>>;
      try {
        checked = await check(goal, turn, accountId, chatId, processes);
      } catch (error) {
        if (turn.signal.aborted) return undefined;
        const latest = read(accountId, chatId);
        if (latest?.id === goal.id && latest.status === 'active') await turn.record(checkRow(settle(accountId, chatId, latest, 'paused', 'check-failed', {reason: (error as Error).message.slice(0, REASON)})));
        return undefined;
      }
      // A `/goal` that landed while the check ran wins over it.
      const latest = read(accountId, chatId);
      if (latest?.id !== goal.id || latest.status !== 'active') return undefined;
      const {goal: next, more} = afterCheck(latest, checked.verdict, {progressed: usedTools(turn.messages, goal.id), now: now()});
      // Publish the state before its transcript row. A pause, clear or replacement
      // during the write must not be overwritten or start another round.
      save(accountId, chatId, next);
      await turn.record(checkRow(next, {...checked.verdict ? {verdict: checked.verdict.verdict} : {}, usage: checked.usage, model: checked.model}));
      if (!more || turn.signal.aborted) return undefined;
      const current = read(accountId, chatId);
      if (current?.id !== next.id || current.status !== 'active' || current.round !== next.round) return undefined;
      const verdict = checked.verdict!;
      return [message(next, 'continue', continuationText(next.objective, [verdict.reason, verdict.next_step && `Next step: ${verdict.next_step}`]))];
    },

    /** A run that ended without its round being checked: a failure pauses the goal (a usage limit so the continuation at
     * the reset goes on with it), and so does a run a restart left that had nothing to continue. A chat waiting on its
     * user, or on background work, keeps its goal as it is. */
    settled(accountId: number, chatId: string, {status, failure, error}: {status?: string | undefined; failure?: {class?: string} | undefined; error?: string | undefined}) {
      const goal = read(accountId, chatId);
      if (goal?.status !== 'active' || goal.phase === 'waiting') return;
      if (status === 'errored') settle(accountId, chatId, goal, 'paused', failure?.class === 'usage_limit' ? 'limit' : 'failed',
        failure?.class === 'usage_limit' ? {limited: true} : error ? {reason: error.slice(0, REASON)} : {});
      else if (status === 'idle') settle(accountId, chatId, goal, 'paused', 'restarted');
    },
    /** Stop (or the system's stop) pauses an active goal. */
    pause(accountId: number, chatId: string, cause: GoalCause) {
      const goal = read(accountId, chatId);
      if (goal?.status === 'active') settle(accountId, chatId, goal, 'paused', cause);
    },
    /** A run began: a goal waiting on background work has heard from it. */
    running: (accountId: number, chatId: string) => unwait(accountId, chatId),
    sweep(accountId: number, chatIds: readonly string[]) {
      for (const chatId of chatIds) {
        const chat = host.chat(accountId, chatId);
        if (chat?.goal?.status === 'active' && chat.status !== 'running' && chat.status !== 'suspended') settle(accountId, chatId, chat.goal, 'paused', 'restarted');
      }
    },
    /** The continuation at a usage limit's reset (limit-recovery.mjs): a goal that limit paused goes on, in the same budget. */
    resumeLimited(accountId: number, chatId: string): AgentMessage | undefined {
      const goal = read(accountId, chatId);
      if (goal?.status !== 'paused' || !goal.limited) return undefined;
      const {cause: _cause, limited: _limited, ...rest} = goal, resumed: Goal = {...rest, status: 'active', phase: 'working', ...goal.native ? {start: 'resume'} : {}, updatedAt: now()};
      save(accountId, chatId, resumed);
      return message(resumed, 'continue', continuationText(goal.objective, ['The usage limit has reset.']));
    },
    /** A CLI turn begins (provider-cli `auxProviderCli.goal.turn`): `native` names the CLI's own goals when it has them.
     * Answers what that turn tells the CLI of an active goal: set it (with the words its prompt takes), resume it, or
     * nothing new. */
    turn(accountId: number, chatId: string, native: 'codex' | undefined): {objective: string; start?: 'set' | 'resume'; prompt?: string} | undefined {
      const goal = read(accountId, chatId);
      if (!goal) return undefined;
      // The kickoff or resume this turn carries is Aux's own on any other CLI.
      if (!native) {
        if (goal.native || goal.start) {
          const {native: _native, start: _start, unseen: _unseen, ...own} = goal;
          save(accountId, chatId, own);
        }
        return undefined;
      }
      if (goal.status !== 'active') return undefined;
      // A goal set while the chat ran on another model is new to this CLI; only its kickoff turn speaks Codex's words.
      const start = goal.native === native || goal.start ? goal.start : 'set';
      if (goal.native !== native || goal.start) {
        const {start: _start, ...rest} = goal;
        save(accountId, chatId, {...rest, native});
      }
      return {objective: goal.objective, ...start ? {start} : {}, ...goal.start === 'set' ? {prompt: codexKickoffText(goal.objective)} : {}};
    },
    /** What the CLI says of its own goal: Codex's status, its round, or that it has no goals (then Aux checks the rounds).
     * Answers 'pause' when a saved goal's budget ends. A change after the person's own command is not this goal's. */
    update(accountId: number, chatId: string, event: {unsupported?: boolean; round?: number; goal?: {status?: string} | null}): 'pause' | undefined {
      const goal = read(accountId, chatId);
      if (goal?.status !== 'active' || !goal.native) return undefined;
      if (event.unsupported) {
        const {native: _native, start: _start, ...own} = goal;
        save(accountId, chatId, own);
        return undefined;
      }
      if (event.round !== undefined) {
        if (goal.maxRounds === undefined || event.round <= goal.maxRounds) return void save(accountId, chatId, {...goal, round: event.round, updatedAt: now()});
        settle(accountId, chatId, goal, 'paused', 'rounds', {unseen: true});
        return 'pause';
      }
      const status = event.goal === null ? 'cleared' : event.goal?.status;
      if (status === 'complete') settle(accountId, chatId, goal, 'done', undefined, {unseen: true});
      else if (status === 'blocked') settle(accountId, chatId, goal, 'blocked', undefined, {unseen: true});
      else if (status === 'usageLimited') settle(accountId, chatId, goal, 'paused', 'limit', {limited: true, unseen: true});
      else if (status === 'budgetLimited') settle(accountId, chatId, goal, 'paused', 'budget', {unseen: true});
      else if (status === 'paused' || status === 'cleared') settle(accountId, chatId, goal, 'paused', 'ended', {unseen: true});
      return undefined;
    },
    /** Added after an API chat's latest summary while its context shows none of the goal's rows. The reminder stays in the
     * same place between requests and is never stored. */
    reminder(accountId: number, chatId: string, messages: readonly AgentMessage[]): AgentMessage | undefined {
      const goal = read(accountId, chatId);
      if (goal?.status !== 'active' || goal.native || messages.some(entry => isGoalRow(entry, goal.id))) return undefined;
      return {role: 'system-message', kind: GOAL_KIND, content: reminderText(goal.objective), metadata: {goalId: goal.id, event: 'reminder'}, timestamp: 0} as unknown as AgentMessage;
    },
  };
}
export type Goals = ReturnType<typeof createGoals>;
