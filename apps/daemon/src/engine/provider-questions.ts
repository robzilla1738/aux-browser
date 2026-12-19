// Codex async questions are chat records, independent of the engine's one blocking suspension.
import {createHash} from 'node:crypto';
import {TRPCError} from '@trpc/server';
import type {ServerChatStore} from './server.ts';

type Question = {header: string; question: string; options?: {label: string}[]};
type Source = {threadId: string; itemId: string; questions: {title: string; options?: string[] | null}[]};
type Message = {role: 'user'; timestamp: number; content: {type: 'text'; text: string}[]; metadata: {providerQuestionId: string; steeringMessageId: string}};
type Card = {id: string; createdAt: number; questions: Question[]; provider?: string | undefined};
export type ProviderQuestion = Card & ({status: 'pending'} | {status: 'answered'} | {status: 'dismissed'} | {status: 'sending'; message: Message});
type Scope = {accountId: number; sessionId: string};
type Action = Scope & {id: string; action: 'answer' | 'dismiss'; prepare?: (questions: Question[]) => Promise<string>};

const CLOSED_QUESTIONS_KEPT = 64;
export const isProviderQuestionId = (id: string | undefined): id is string => !!id && /^async-[a-f0-9]{40}$/.test(id);
export const providerQuestionsOf = (toolState: unknown): ProviderQuestion[] => {
  const cards = (toolState as {providerQuestions?: unknown} | null)?.providerQuestions;
  return Array.isArray(cards) ? cards : [];
};
export const providerQuestionIsPending = (toolState: unknown, request: {toolCallId: string; suspensionId: string}) =>
  request.toolCallId === request.suspensionId && isProviderQuestionId(request.toolCallId) &&
  providerQuestionsOf(toolState).some(card => card.id === request.toolCallId && card.status === 'pending');

export function createProviderQuestions(store: ServerChatStore, deliver: (scope: Scope, message: Message) => Promise<void>) {
  const active = new Map<string, Promise<ProviderQuestion>>();
  const chat = ({accountId, sessionId}: Scope) => store.get(accountId, sessionId);
  const list = (scope: Scope) => providerQuestionsOf(chat(scope)?.toolState);
  const save = <T extends ProviderQuestion>(scope: Scope, card: T): T => {
    const record = chat(scope);
    if (!record) throw new TRPCError({code: 'NOT_FOUND', message: 'Chat not found.'});
    const toolState = (record.toolState ?? {}) as Record<string, unknown>;
    const previous = providerQuestionsOf(toolState).filter(other => other.id !== card.id);
    const keep = previous.filter(each => each.status === 'pending' || each.status === 'sending');
    const resolved = previous.filter(each => each.status === 'answered' || each.status === 'dismissed').slice(-CLOSED_QUESTIONS_KEPT);
    store.update(scope.accountId, scope.sessionId, {toolState: {...toolState, providerQuestions: [...keep, ...resolved, card].sort((a, b) => a.createdAt - b.createdAt)}});
    return card;
  };
  /** After a restart, a committed user row or a durable queue entry is proof of acceptance. A steering
   * marker by itself is written before the queue and does not prove the answer was accepted. */
  async function committed(scope: Scope, id: string) {
    const matches = (entry: unknown) => (entry as {role?: string; metadata?: {providerQuestionId?: string}} | null)?.role === 'user' &&
      (entry as {metadata?: {providerQuestionId?: string}}).metadata?.providerQuestionId === id;
    const record = chat(scope);
    if ([record?.queuedMessages, record?.steeringMessages].some(queue => Array.isArray(queue) && queue.some(matches))) return true;
    return (await store.listAllMessageRows(scope.accountId, scope.sessionId)).some(row => matches(row.msg));
  }
  async function respond(request: Action) {
    let card = list(request).find(each => each.id === request.id);
    if (!card) throw new TRPCError({code: 'NOT_FOUND', message: 'This question is no longer available.'});
    if (card.status === 'answered' || card.status === 'dismissed') {
      if (request.action === (card.status === 'answered' ? 'answer' : 'dismiss')) return card;
      throw new TRPCError({code: 'CONFLICT', message: 'This question has already been closed.'});
    }
    const {id, questions, createdAt, provider} = card, identity = {id, questions, createdAt, provider};
    if (request.action === 'dismiss') {
      if (card.status === 'sending') throw new TRPCError({code: 'CONFLICT', message: 'This answer is already being sent.'});
      return save(request, {...identity, status: 'dismissed'});
    }
    if (provider && provider !== (chat(request) as {model?: {provider?: string}} | undefined)?.model?.provider) {
      throw new TRPCError({code: 'PRECONDITION_FAILED', message: 'Choose this question’s Codex provider in the composer before answering.'});
    }
    if (card.status === 'pending') {
      const content = await request.prepare?.(questions);
      if (!content) throw new TRPCError({code: 'BAD_REQUEST', message: 'Enter an answer or attach evidence.'});
      if (!list(request).some(each => each.id === id && each.status === 'pending')) throw new TRPCError({code: 'NOT_FOUND', message: 'This question is no longer available.'});
      const message: Message = {role: 'user', timestamp: Date.now(), content: [{type: 'text', text: content}],
        metadata: {providerQuestionId: id, steeringMessageId: id}};
      card = save(request, {...identity, status: 'sending', message});
    } else if (await committed(request, id)) {
      return save(request, {...identity, status: 'answered'});
    }
    if (card.status !== 'sending') throw new TRPCError({code: 'CONFLICT', message: 'This question has already been closed.'});
    await deliver(request, card.message);
    return save(request, {...identity, status: 'answered'});
  }
  return {
    raised(scope: Scope, {threadId, itemId, questions}: Source) {
      const id = `async-${createHash('sha256').update(JSON.stringify([threadId, itemId])).digest('hex').slice(0, 40)}`;
      const record = chat(scope) as {model?: {provider?: string}} | undefined;
      if (!record || list(scope).some(card => card.id === id)) return;
      const shown = questions.slice(0, 10).map(({title, options}) => ({header: title.slice(0, 100), question: title.slice(0, 2000),
        ...(options?.length ? {options: [...new Set(options)].slice(0, 10).map(label => ({label: label.slice(0, 200)}))} : {})}));
      if (shown.length) save(scope, {id, questions: shown, createdAt: Date.now(), provider: record.model?.provider, status: 'pending'});
    },
    respond(request: Action) {
      const key = JSON.stringify([request.accountId, request.sessionId, request.id]);
      const existing = active.get(key);
      if (existing) {
        if (request.action === 'answer') return existing;
        throw new TRPCError({code: 'CONFLICT', message: 'This answer is already being sent.'});
      }
      const work = respond(request).finally(() => active.delete(key));
      active.set(key, work);
      return work;
    },
  };
}
export type ProviderQuestionSource = Source;
