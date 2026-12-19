import {plainText} from '../plain-text.ts';
import {isParkedSwarmWait, resolvedToolName, type Row, type RunItem, type Step, type ToolStep} from '../rows.ts';
import type {VerifyEvidenceMessage} from '../messages.ts';
import {describe, describeAll, summarize, workKind} from '../steps.ts';
import {t} from '../../strings/t.ts';
import {isWrappedAgentMessage, parseRawAgentMessage, parseSystemAgentMessage} from './agent-message.ts';
import {normalFind} from './find.ts';
import {searchableToolText, shellExitCode} from './step-presentation.ts';
import {askedOf} from './asked.ts';
import {liveWords, thinkingBody, thinkingTitle} from './words.ts';
import {isSpawn} from './subagents.ts';
import {showsImageCard} from './image-gen.ts';
import {uniqueWidgets} from '../widgets/results.ts';
import {followupSearchText} from '../followup/followup-step.ts';
export {daySeparator} from './day-separator.ts';

export type Turn = {key: string; rows: readonly Row[]};
export type MarkdownText = (markdown: string) => string;

export const opener = (row: Row): row is Extract<Row, {type: 'user-message'}> | Extract<Row, {type: 'goal'; timestamp: number}> | Extract<Row, {type: 'system-message'}> =>
  (row.type === 'user-message' && row.steering === undefined) || (row.type === 'goal' && row.event !== 'check') || row.type === 'system-message';

const startsTurn = (row: Row): boolean => opener(row) || (row.type === 'assistant-activity' && row.opensTurn === true);

/** A turn is what opens it and everything up to the next one. A steering message belongs to the turn it landed in. */
export function turnsOf(rows: readonly Row[], previous: readonly Turn[] = []): Turn[] {
  const turns: {key: string; rows: Row[]}[] = [];
  for (const row of rows) {
    if (!turns.length || startsTurn(row)) turns.push({key: `turn/${row.key}`, rows: []});
    turns.at(-1)!.rows.push(row);
  }
  // A turn whose rows are the same objects as before is the same turn object, so it is not drawn again.
  const before = new Map(previous.map(turn => [turn.key, turn]));
  return turns.map(turn => {
    const was = before.get(turn.key);
    return was && was.rows.length === turn.rows.length && was.rows.every((row, index) => row === turn.rows[index]) ? was : turn;
  });
}

/** The rail is beside a chat of this many turns or more, when the text column leaves it room (7.5). */
export const RAIL_FROM_TURNS = 4;
export const RAIL_ROOM_PX = 48;

const PREVIEW_CHARACTERS = 140;
const clipped = (text: string) => {
  const line = plainText(text);
  return line.length > PREVIEW_CHARACTERS ? `${line.slice(0, PREVIEW_CHARACTERS - 1)}…` : line;
};

/** What one thing the agent did reads as in a preview: its words, its steps summed up, or its error. */
function itemText(item: RunItem): string {
  if (item.kind === 'content') return clipped(item.text);
  if (item.kind === 'error') return clipped(item.message);
  if (item.kind === 'question') return clipped(askedOf(item.step).map(pair => pair.question).join(' '));
  const tools = item.steps.filter((step): step is ToolStep => step.kind === 'tool');
  return tools.length ? describe(summarize(tools)) : t('Thought');
}

const questions = new WeakMap<Row, string>();

function openerText(asked: ReturnType<typeof opener> extends never ? never : Extract<Row, {type: 'user-message'}> | Extract<Row, {type: 'goal'; timestamp: number}> | Extract<Row, {type: 'system-message'}>): string {
  if (asked.type === 'user-message') {
    const agent = isWrappedAgentMessage(asked.text) ? parseRawAgentMessage(asked.text) : undefined;
    return agent ? [agent.sender, agent.body].filter(Boolean).join(': ') : asked.text;
  }
  if (asked.type === 'system-message') {
    if (asked.message.kind === 'agent_message' || isWrappedAgentMessage(asked.message.content)) {
      const agent = parseSystemAgentMessage(asked.message);
      return [agent.sender, agent.body].filter(Boolean).join(': ');
    }
    return asked.message.content;
  }
  return asked.objective ?? '';
}

export function turnQuestion(turn: Turn): string {
  const asked = turn.rows.find(opener);
  if (!asked) return '';
  const known = questions.get(asked);
  if (known !== undefined) return known;
  const question = clipped(openerText(asked));
  questions.set(asked, question);
  return question;
}

/** A turn's preview card: its question and the first and last thing the agent did. */
export function turnPreview(turn: Turn): {question: string; first: string | undefined; last: string | undefined} {
  const done = turn.rows.flatMap(row => (row.type === 'assistant-activity' ? row.items : [])).map(itemText).filter(Boolean);
  return {question: turnQuestion(turn), first: done[0], last: done.length > 1 ? done.at(-1) : undefined};
}

function rowTimestamp(row: Row): number | undefined {
  if (row.type === 'system-message') return row.message.timestamp;
  if (row.type === 'assistant-activity') return row.startedAt ?? row.timestamp;
  return 'timestamp' in row ? row.timestamp : undefined;
}

/** When a turn began: its first row that has a time. */
export const turnTime = (turn: Turn): number | undefined => {
  for (const row of turn.rows) {
    const at = rowTimestamp(row);
    if (at !== undefined) return at;
  }
  return undefined;
};

/** "2m 14s", "45s", "1h 3m"; "a moment" when the time is unknown or under a second (6.4). */
export function workedFor(ms: number | undefined): string {
  if (ms === undefined || !Number.isFinite(ms) || ms < 1000) return 'a moment';
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ${seconds % 60}s`;
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

const SWARM_COORDINATION_TOOLS = new Set(['swarm', 'post_message', 'read_board', 'swarm_wait', 'swarm_park', 'swarm_publish_view', 'swarm_start']);

const isSwarmParkStep = (step: Step): boolean => step.kind === 'tool' && isParkedSwarmWait(step.name, step.arguments, step.result);
const isSwarmStep = (step: Step): boolean => step.kind === 'tool' && SWARM_COORDINATION_TOOLS.has(resolvedToolName(step.name, step.arguments));

/** A run's final reply: its trailing content block, or the content block immediately preceding a trailing swarm park call. */
function answerOf(run: Extract<Row, {type: 'assistant-activity'}>): Extract<RunItem, {kind: 'content'}> | undefined {
  const tail = run.items.at(-1);
  if (tail?.kind === 'content') return tail;
  const before = run.items.at(-2);
  if (tail?.kind === 'steps' && before?.kind === 'content') {
    const tools = tail.steps.filter((step): step is ToolStep => step.kind === 'tool');
    if (tools.length > 0 && tools.every(isSwarmParkStep)) return before;
  }
  return undefined;
}

/** Substantive multi-paragraph replies emitted right before a swarm coordination tool stay visible in main chat, while
 * brief single-line tool narrations ("Checking worktrees...") fold into the work drawer. */
function isSubstantiveSwarmUpdate(items: readonly RunItem[], index: number, text: string): boolean {
  const next = items[index + 1];
  return next?.kind === 'steps' && next.steps.some(isSwarmStep) && /\n\s*\n/.test(text.trim());
}

/** A turn's fold (6.4): how long the agent worked, what it did, and the turn as it reads folded, to its final answer.
 * None for a turn with nothing to unfold beyond its answer. `did`: what its finished steps did, in words, most important
 * first ("Changed default model, used aux skill, checked settings"), the line cutting it to fit; `hasOnlyThought`: it thought
 * and did nothing else. `endKey`: the turn's last assistant message, whose run's `finishedAt` is when the turn ended. */
export function foldOf(turn: Turn): {isRunning: boolean; startedAt: number | undefined; ms: number | undefined; hasMore: boolean; did: string; hasOnlyThought: boolean; spawns: readonly ToolStep[]; action: string; endKey: string; verify?: VerifyEvidenceMessage; folded: readonly Row[]} | undefined {
  const runs = turn.rows.filter((row): row is Extract<Row, {type: 'assistant-activity'}> => row.type === 'assistant-activity');
  const last = runs.at(-1);
  if (!last) return undefined;
  const verifyRows = turn.rows.filter((row): row is Extract<Row, {type: 'verify-evidence'}> => row.type === 'verify-evidence');
  const verify = verifyRows.at(-1)?.message;
  const opened = turn.rows.find(opener);
  const startedAt = opened ? rowTimestamp(opened) : runs[0]?.startedAt;
  const isRunning = runs.some(run => run.isStreaming);
  const answer = answerOf(last);
  const hasMore = runs.length > 1 || last.items.length > (answer ? 1 : 0) || verifyRows.length > 0;
  // A stored reply says when it ended; its `timestamp` is when it began.
  const ms = startedAt === undefined ? undefined : (last.completedAt ?? last.timestamp) - startedAt;
  const spawns: ToolStep[] = [], tools: ToolStep[] = [];
  let hasThought = false;
  for (const run of runs) for (const item of run.items) if (item.kind === 'steps') {
    for (const step of item.steps) {
      if (step.kind !== 'tool') hasThought = true;
      else (isSpawn(step) ? spawns : tools).push(step);
    }
  }
  const work = summarize(tools, workKind);
  const apps = runs.flatMap(run => run.toolApps ?? []);
  const widgets = uniqueWidgets(runs.flatMap(run => run.widgets ?? []));
  const followups = runs.flatMap(run => run.followupSuggestions ?? []);
  const folded = turn.rows.flatMap((row): Row[] => {
    if (row.type === 'verify-evidence') return [];
    if (row.type !== 'assistant-activity') return [row];
    const isLastRun = row === last;
    const items = row.items.flatMap((item, itemIndex): RunItem[] => {
      // A question and its answer stay: the reply after them reads as the reply to that answer.
      if (
        item.kind === 'error'
        || item.kind === 'question'
        || (item.kind === 'content' && (row.isStreaming || !answer || item === answer || isSubstantiveSwarmUpdate(row.items, itemIndex, item.text)))
      ) return [item];
      if (item.kind !== 'steps') return [];
      // Intermediate tool errors that the agent moved past (a later assistant turn, or later prose/steps in the same run)
      // stay inside the collapsible steps drawer. Ordinary non-zero shell exits while a turn is running stay folded too;
      // truly unrecovered terminal failures remain visible.
      const hasContinued = !isLastRun || row.items.slice(itemIndex + 1).some(later => later.kind === 'content' || later.kind === 'steps');
      const steps = item.steps.filter(step =>
        step.kind === 'tool' && !isSpawn(step) && (
          step.state === 'waiting'
          || showsImageCard(step)
          || (step.state === 'error' && !hasContinued && (!isRunning || shellExitCode(step) === undefined))
        ));
      return steps.length ? [{...item, steps}] : [];
    });
    const toolApps = row === last ? apps : [];
    const followupSuggestions = row === last ? followups : [];
    const shownWidgets = row === last ? widgets : [];
    return (items.length || toolApps.length || followupSuggestions.length || shownWidgets.length) ? [{...row, toolApps, ...(widgets.length ? {widgets: shownWidgets} : {}), ...(followupSuggestions.length ? {followupSuggestions} : {}), items}] : [];
  });
  const action = isRunning ? liveWords(last.items) : '';
  return {isRunning, startedAt, ms, hasMore, did: work.all.length ? describeAll(work) : '', hasOnlyThought: hasThought && !tools.length && !spawns.length,
    spawns, action, endKey: `assistant:${last.timestamp}`, ...(verify ? {verify} : {}), folded};
}

const indexedTurns = new WeakMap<Turn, string>();
const indexedSteps = new WeakMap<Step, string>();

/** All of a turn a reader could find (8): its messages, answers, thinking, tool calls and their output. */
function turnText(turn: Turn, markdownText: MarkdownText): string {
  const indexed = indexedTurns.get(turn);
  if (indexed !== undefined) return indexed;
  const parts: string[] = [];
  for (const row of turn.rows) {
    if (row.type === 'user-message') {
      const agent = isWrappedAgentMessage(row.text) ? parseRawAgentMessage(row.text) : undefined;
      if (agent) parts.push(agent.sender, agent.context ?? '', agent.body);
      else parts.push(row.text);
    }
    if (row.type === 'system-message') {
      if (row.message.kind === 'agent_message' || isWrappedAgentMessage(row.message.content)) {
        const agent = parseSystemAgentMessage(row.message);
        parts.push(agent.sender, agent.context ?? '', agent.body);
      } else parts.push(row.message.content);
    }
    if (row.type === 'goal' && row.event !== 'check' && row.objective) parts.push(row.objective);
    if (row.type === 'error') parts.push(row.message);
    if (row.type === 'verify-evidence') {
      for (const check of row.message.checks) parts.push(check.command, check.summary);
    }
    if (row.type !== 'assistant-activity') continue;
    for (const item of row.items) {
      if (item.kind === 'content') parts.push(markdownText(item.text));
      if (item.kind === 'error') parts.push(item.message);
      if (item.kind === 'question') for (const pair of askedOf(item.step)) parts.push(pair.question, pair.answer ?? '');
      if (item.kind === 'steps') for (const step of item.steps) parts.push(stepText(step, markdownText));
    }
    for (const widget of row.widgets ?? []) parts.push(widget.title);
    for (const step of row.followupSuggestions ?? []) parts.push(...followupSearchText(step));
  }
  const text = normalFind(parts.join(' \n '));
  indexedTurns.set(turn, text);
  return text;
}

/** A step's findable text comes from the same presentation as its collapsed or expanded content. */
function stepText(step: Step, markdownText: MarkdownText): string {
  const indexed = indexedSteps.get(step);
  if (indexed !== undefined) return indexed;
  const parts = step.kind === 'thinking' ? [thinkingTitle(step.text), markdownText(thinkingBody(step.text))] : searchableToolText(step);
  const text = normalFind(parts.filter(Boolean).join(' '));
  indexedSteps.set(step, text);
  return text;
}

/** The selected turn's steps already have their searchable text from the index. */
export function stepMatches(step: Step, needle: string): boolean {
  return !!needle && indexedSteps.get(step)?.includes(needle) === true;
}

type Match = {turn: number; occurrence: number};

/** Every match of a query in turn order. A parser failure belongs to Find, even when the reply caused it. */
export function findMatches(turns: readonly Turn[], query: string, markdownText: MarkdownText): {matches: Match[]; failed?: true} {
  const needle = normalFind(query.trim());
  if (!needle) return {matches: []};
  try {
    const matches: Match[] = [];
    for (const [turn, each] of turns.entries()) {
      const text = turnText(each, markdownText);
      let occurrence = 0;
      for (let at = text.indexOf(needle); at >= 0; at = text.indexOf(needle, at + needle.length)) {
        matches.push({turn, occurrence: occurrence++});
      }
    }
    return {matches};
  } catch {
    return {matches: [], failed: true};
  }
}
