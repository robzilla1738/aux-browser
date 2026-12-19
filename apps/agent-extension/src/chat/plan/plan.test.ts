// The plan panel's reading of a chat (plan.ts): the latest list, live while written, and a planning chat's plan.
import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {AssistantMessage, Message} from '../messages.ts';
import {assistant, text, user} from '../testing.ts';
import {planOf, progressOf} from './plan.ts';

const call = (id: string, args: Record<string, unknown>) => ({type: 'toolCall' as const, id, name: 'write_todos', arguments: args});
const result = (id: string, updatedTodos: unknown[]): Message => ({role: 'toolResult', toolCallId: id, toolName: 'write_todos', content: [], isError: false, details: {previousTodos: [], updatedTodos}, timestamp: 3});
const todo = (id: string, content: string, status: string) => ({id, content, status});

test('the latest written list is the plan, its progress leaves dropped ones out, and nothing written is an empty plan', () => {
  const messages = [user(1, 'Go'), assistant(2, [call('t1', {todos: [todo('a', 'Read', 'pending')]})]), result('t1', [todo('a', 'Read', 'completed'), todo('b', 'Write', 'in_progress'), todo('c', 'Skip', 'cancelled')])];
  const plan = planOf(messages, undefined, {});
  assert.deepEqual([plan.items.map(item => item.status), plan.isWriting, progressOf(plan.items)], [['completed', 'in_progress', 'cancelled'], false, {done: 1, total: 2}]);
  assert.deepEqual(planOf([user(1, 'Hi')], undefined, {}), {items: [], text: undefined, isWriting: false});
});

test('a list still being written shows as it arrives, merged over the last one unless it replaces it', () => {
  const before = [assistant(2, [call('t1', {todos: [todo('a', 'Read', 'pending')]})]), result('t1', [todo('a', 'Read', 'pending')])];
  const live = assistant(4, [{...call('t2', {}), partialJson: '{"todos":[{"id":"a","content":"Read","status":"completed"},{"id":"b","content":"Wri'}]) as AssistantMessage;
  const merged = planOf(before, live, {});
  assert.deepEqual([merged.items.map(item => [item.id, item.status]), merged.isWriting], [[['a', 'completed'], ['b', 'pending']], true]);
  const replaced = planOf(before, assistant(4, [call('t2', {todos: [todo('z', 'Other', 'pending')], merge: false})]) as AssistantMessage, {});
  assert.deepEqual(replaced.items.map(item => item.id), ['z']);
});

test("a list from before the pages read comes from the chat's tool state, and a planning chat's reply is the plan", () => {
  assert.deepEqual(planOf([], undefined, {todos: [todo('a', 'Ship', 'completed')]}).items.map(item => item.content), ['Ship']);
  const plan = planOf([user(1, 'Plan it'), assistant(2, [text('1. Read\n2. Write')])], undefined, {plan: true});
  assert.equal(plan.text, '1. Read\n2. Write');
  assert.equal(planOf([user(1, 'Plan it'), assistant(2, [text('Hi')])], undefined, {}).text, undefined);
});
