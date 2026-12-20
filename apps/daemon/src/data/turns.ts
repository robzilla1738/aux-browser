import {desc, eq} from 'drizzle-orm';
import type {BaseSQLiteDatabase} from 'drizzle-orm/sqlite-core';
import {SessionTurnTable} from './schema/state.ts';
import {codexImageReceipts} from './codex-image-receipts.ts';
import {appendTurnActivity} from './turn-activity.ts';
import {attributeUsage, type UsageAttribution} from './model-usage.ts';

type Message = Record<string, unknown> & {role?: string; timestamp?: number};
export interface TranscriptRow {
  id: string;
  jsonlReadSize: number;
  msg: Message;
}
export interface Usage {
  input: number; output: number; cacheRead: number; cacheWrite: number; totalTokens: number;
  cost: {input: number; output: number; cacheRead: number; cacheWrite: number; total: number};
  attribution?: UsageAttribution[];
}
export interface Turn {
  turnId: string | null;
  userMessage: Message[];
  finalAssistantMessage: Message[] | null;
  filesChanged: unknown[];
  tokenUsage: Usage;
  startedAt: Date;
  lastMessageTimestamp: Date;
  finishedAt: Date | null;
  abortedAt: Date | null;
  abortReason: {kind: string; error?: string} | null;
  jsonlReadOffset: number;
  jsonlReadSize: number;
  resumeAttempts: number;
  finalStartedAt: Date | null;
  bodyVersion: number;
  steeringMessages: Message[];
  hasBody: boolean;
  trailingMessages: Message[];
  activityMessages: Message[] | null;
}

export const zeroUsage = (): Usage => ({input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: {input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0}});
const USAGE_KEYS = ['input', 'output', 'cacheRead', 'cacheWrite', 'totalTokens'] as const, COST_KEYS = ['input', 'output', 'cacheRead', 'cacheWrite', 'total'] as const;
const isUsage = (value: unknown): value is Usage => !!value && typeof value === 'object' && USAGE_KEYS.every(key => typeof (value as Record<string, unknown>)[key] === 'number')
  && !!(value as Usage).cost && COST_KEYS.every(key => typeof (value as Usage).cost[key] === 'number');
function addUsage(total: Usage, more: unknown, message: Message): Usage {
  if (!isUsage(more)) return total;
  const attribution = attributeUsage(total.attribution, message);
  return {...Object.fromEntries(USAGE_KEYS.map(key => [key, total[key] + more[key]])) as Pick<Usage, typeof USAGE_KEYS[number]>,
    cost: Object.fromEntries(COST_KEYS.map(key => [key, total.cost[key] + more.cost[key]])) as Usage['cost'],
    ...(attribution ? {attribution} : {})};
}

const isSteer = (message: Message) => !!(message.metadata as {steer?: unknown} | undefined)?.steer;
/** A row that begins input: a user row that is not a steer, a system message not delivered as a steer, the metadata row. */
const beginsInput = (message: Message) => (message.role === 'user' || message.role === 'system-message') && !isSteer(message) || message.role === 'user-message-metadata';
const textParts = (message: Message) => Array.isArray(message.content) ? message.content as {type?: string; text?: string}[] : [];

/** A turn opened at a row: `started` at its time, reading from its offset, nothing in it yet. */
export function openTurn(turnId: string | null, at: number, offset: number): Turn {
  const time = new Date(at);
  return {turnId, userMessage: [], finalAssistantMessage: null, filesChanged: [], tokenUsage: {...zeroUsage(), attribution: []}, startedAt: time, lastMessageTimestamp: time, finishedAt: null,
    abortedAt: null, abortReason: null, jsonlReadOffset: offset, jsonlReadSize: 0, resumeAttempts: 0, finalStartedAt: null, bodyVersion: 0, steeringMessages: [], hasBody: false, trailingMessages: [], activityMessages: []};
}

/** One row applied to the turn it belongs to (the newest). Returns the turn as it now is. */
export function applyRow(turn: Turn, row: TranscriptRow): Turn {
  const message = row.msg, offset = Number(row.id), at = typeof message.timestamp === 'number' ? message.timestamp : Date.now();
  const images = codexImageReceipts(message);
  const generated = message.toolName === 'generate_image';
  const projectedImage = images.length ? {role: 'toolResult', toolName: generated ? 'generate_image' : 'attach_image', toolCallId: message.toolCallId ?? `reply-images-${offset}`,
    timestamp: at, isError: false, details: {providerName: generated ? (message.details as {providerName: string}).providerName : 'Aux', images}} : undefined;
  if (turn.finishedAt) {
    if (projectedImage) return {...turn, bodyVersion: turn.bodyVersion + 1, hasBody: true,
      jsonlReadSize: Math.max(turn.jsonlReadSize, offset + row.jsonlReadSize - turn.jsonlReadOffset), trailingMessages: [...turn.trailingMessages, projectedImage]};
    if (message.role === 'system-message') return {...turn, trailingMessages: [...turn.trailingMessages, message]};
    return turn;
  }
  const next: Turn = {...turn, bodyVersion: turn.bodyVersion + 1, jsonlReadSize: Math.max(turn.jsonlReadSize, offset + row.jsonlReadSize - turn.jsonlReadOffset),
    activityMessages: turn.activityMessages ? appendTurnActivity(turn.activityMessages, message) : null};
  const time = message.role === 'assistant' && typeof message.completedAt === 'number' ? message.completedAt : at;
  if (time > next.lastMessageTimestamp.getTime()) next.lastMessageTimestamp = new Date(time);
  if (beginsInput(message) && !turn.hasBody && !turn.finalAssistantMessage && !turn.abortedAt && !turn.userMessage.some(part => part.role === 'user')) next.userMessage = [...turn.userMessage, message];
  switch (message.role) {
    case 'steering':
      next.steeringMessages = [...turn.steeringMessages, message];
      next.finalStartedAt = null;
      break;
    case 'turn-lifecycle':
      if (message.event === 'finished') next.finishedAt = new Date(at);
      else if (message.event === 'final-started') next.finalStartedAt = new Date(at);
      else if (message.event === 'resumed') next.finalStartedAt = null;
      break;
    case 'toolResult':
      next.hasBody = true;
      if (projectedImage) next.trailingMessages = [...turn.trailingMessages, projectedImage];
      break;
    case 'verify-evidence':
      next.hasBody = true;
      break;
    case 'compaction':
    case 'goal-check':
      next.tokenUsage = addUsage(turn.tokenUsage, message.usage, message);
      break;
    case 'assistant': {
      if (projectedImage) next.trailingMessages = [...turn.trailingMessages, projectedImage];
      const parts = textParts(message), stop = message.stopReason;
      if (parts.some(part => part.type !== 'text') || turn.finalAssistantMessage) next.hasBody = true;
      next.tokenUsage = addUsage(turn.tokenUsage, message.usage, message);
      if (stop !== 'error' && stop !== 'aborted') next.resumeAttempts = 0;
      const lastText = parts.findLast(part => part.type === 'text' && !!part.text?.trim());
      next.finalAssistantMessage = [{...message, content: lastText ? [lastText] : []}];
      if (stop === 'aborted' || stop === 'error') {
        next.abortedAt = new Date(time);
        // A record Aux's quit wrote says so (engine/session.ts `QUIT`); any other abort was the person's.
        next.abortReason = stop === 'aborted' ? {kind: message.abortKind === 'shutdown' ? 'shutdown' : 'aborted-by-user'} : {kind: 'error', error: String(message.errorMessage ?? '')};
      }
      break;
    }
  }
  return next;
}

/** The turn rows of a whole transcript (the full rebuild). A transcript from before lifecycle rows starts a turn at
 * each input and closes the one before when it has a final reply or an abort. */
export function buildSessionTurnInserts(sessionId: string, rows: readonly TranscriptRow[]): (Turn & {sessionId: string})[] {
  const turns: Turn[] = [];
  let lifecycle = false;
  for (const row of rows) {
    const message = row.msg, at = typeof message.timestamp === 'number' ? message.timestamp : 0;
    if (message.role === 'session-branch') {
      // Copied turns stay visible in the new chat. Usage came from the original chat.
      for (const turn of turns) turn.tokenUsage = {...turn.tokenUsage, attribution: []};
    }
    if (message.role === 'turn-lifecycle' && message.event === 'started') {
      lifecycle = true;
      // A `started` row without a turn id leaves the turn without one, as today.
      turns.push(openTurn(message.turnId as string | null, at, Number(row.id)));
    } else if (!lifecycle && beginsInput(message)) {
      const current = turns.at(-1);
      if (!current || current.userMessage.some(part => part.role === 'user') || current.hasBody || current.finalAssistantMessage || current.abortedAt) {
        if (current && !current.finishedAt && (current.finalAssistantMessage || current.abortedAt)) current.finishedAt = current.lastMessageTimestamp;
        turns.push(openTurn(`legacy:${sessionId}:${row.id}`, at, Number(row.id)));
      }
    }
    if (turns.length) turns[turns.length - 1] = applyRow(turns.at(-1)!, row);
  }
  // A turn not finished has no `finishedAt` at all, as today's inserts.
  return turns.map(({finishedAt, ...turn}) => ({sessionId, ...turn, ...finishedAt ? {finishedAt} : {}}) as Turn & {sessionId: string});
}

const array = <T>(value: unknown): T[] => Array.isArray(value) ? value as T[] : [];
/** A turn row as read: JSON of the wrong type becomes its empty value, a usage with any non-number zeros, and an abort
 * reason that is a string or an unknown shape `{kind: "error", error}`. */
const ABORT_KINDS = ['aborted-by-user', 'shutdown', 'daemon-restart', 'error'];
export function normalizeSessionTurnProjection<T extends Partial<Turn>>(turn: T): T {
  const reason = turn.abortReason as unknown;
  const abortReason = reason === null || reason === undefined ? null
    : typeof reason === 'object' && typeof (reason as {kind?: unknown}).kind === 'string' && ABORT_KINDS.includes((reason as {kind: string}).kind) ? reason
    : {kind: 'error', error: typeof reason === 'string' ? reason : JSON.stringify(reason)};
  // A missing final reply stays as given (undefined or null), and lists a row does not carry are not added, as today.
  const final = turn.finalAssistantMessage as unknown;
  return {...turn, userMessage: array(turn.userMessage), finalAssistantMessage: final === undefined || final === null || Array.isArray(final) ? final : null,
    filesChanged: array(turn.filesChanged), tokenUsage: isUsage(turn.tokenUsage) ? turn.tokenUsage : zeroUsage(), abortReason,
    ...'steeringMessages' in turn ? {steeringMessages: array(turn.steeringMessages)} : {}, ...'trailingMessages' in turn ? {trailingMessages: array(turn.trailingMessages)} : {},
    ...'activityMessages' in turn ? {activityMessages: Array.isArray(turn.activityMessages) ? turn.activityMessages : null} : {}} as T;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Database = BaseSQLiteDatabase<'sync', any, any>;
/** The incremental path: `row` was just appended to the chat's transcript; the chat's newest turn follows it. */
export function updateOpenSessionTurnForNewMessage(database: Database, sessionId: string, row: TranscriptRow): void {
  const message = row.msg;
  if (message.role === 'turn-lifecycle' && message.event === 'started') {
    const opened = applyRow(openTurn(String(message.turnId), typeof message.timestamp === 'number' ? message.timestamp : Date.now(), Number(row.id)), row);
    database.insert(SessionTurnTable).values({...opened, sessionId}).run();
    return;
  }
  const latest = database.select().from(SessionTurnTable).where(eq(SessionTurnTable.sessionId, sessionId)).orderBy(desc(SessionTurnTable.id)).limit(1).get();
  if (!latest) return;
  const {id, sessionId: owner, ...stored} = normalizeSessionTurnProjection(latest as unknown as Turn & {id: number; sessionId: string});
  const next = applyRow(stored as Turn, row);
  if (next !== stored) database.update(SessionTurnTable).set(next).where(eq(SessionTurnTable.id, id)).run();
  void owner;
}
