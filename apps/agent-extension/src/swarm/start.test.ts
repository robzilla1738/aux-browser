import assert from 'node:assert/strict';
import {test} from 'node:test';
import {standInChat} from '../chat/session/stand-in.ts';
import {concernsChat, noteSwarmStarted, takeSwarmArrival} from './use-swarm.ts';

const TASK = 'Build the trains CLI, with tests';

test('selecting a swarm without a task activates the command without starting a team', async () => {
  const {chat} = await standInChat({});
  chat.typed('/warm');
  await chat.runSwarm('');
  assert.deepEqual([chat.composer.get().input.text, chat.composer.get().notice, chat.swarmStarted.get()], ['/swarm ', '', undefined]);
});

test('two quick Returns start one team and preserve the next draft', async () => {
  let starts = 0;
  const {chat} = await standInChat({replies: {'swarm.start': () => (++starts, {swarmId: 's3', sessionId: 'c3'})}});
  chat.typed(`/swarm ${TASK}`);
  const pending = [chat.runSwarm(TASK), chat.runSwarm(TASK)];
  chat.typed('Follow up');
  await Promise.all(pending);
  assert.deepEqual([starts, chat.composer.get().input.text], [1, 'Follow up']);
});

test('a swarm the daemon refuses leaves the task in the composer to send again, with the reason', async () => {
  const {chat} = await standInChat({replies: {'swarm.start': new Error('The chat is still working.')}});
  chat.typed(`/swarm ${TASK}`);
  await chat.runSwarm(TASK);
  assert.deepEqual([chat.composer.get().input.text, chat.composer.get().notice, chat.swarmStarted.get()], [`/swarm ${TASK}`, 'The chat is still working.', undefined]);
});

test('a started swarm clears the composer and is known to the page before the daemon says so', async () => {
  const asked: unknown[] = [];
  const {chat} = await standInChat({replies: {'swarm.start': (input: unknown) => (asked.push(input), {swarmId: 's1', coordinatorId: 'chat1'})}});
  chat.typed(`/swarm ${TASK}`);
  await chat.runSwarm(TASK);
  assert.deepEqual([chat.composer.get().input.text, chat.composer.get().notice, chat.swarmStarted.get()], ['', '', 's1']);
  assert.deepEqual(asked.map(input => (input as {prompt: string; sessionId: string}).prompt), [TASK]);
});

test('a swarm started from a chat opens its board beside it once: the page that shows the chat takes it, then nothing', async () => {
  // The chat's page may be a new one by then (a new chat moves to its own address as it starts), so the start is kept by chat.
  const {chat} = await standInChat({replies: {'swarm.start': {swarmId: 's2', sessionId: 'chat2', created: true}}});
  chat.typed(`/swarm ${TASK}`);
  await chat.runSwarm(TASK);
  assert.deepEqual([takeSwarmArrival('chat2'), takeSwarmArrival('chat2')], ['s2', undefined]);
  noteSwarmStarted('chat2', 's2');
  assert.equal(takeSwarmArrival('chat2'), undefined, 'the matching membership read does not reopen the board');
  noteSwarmStarted('chat2', 's2', true);
  assert.equal(takeSwarmArrival('chat2'), 's2', 'a new task explicitly sent to an existing team opens its board');
  noteSwarmStarted('chat2', 's4');
  assert.equal(takeSwarmArrival('chat2'), 's4');
});

test('a chat in a swarm hears only that swarm; a chat in none hears every swarm\'s member and state changes, so an unarchive brings back a member\'s board even when its chat opened after the archive', () => {
  const event = (swarmId: string, reason: string) => ({swarmId, reason});
  assert.deepEqual([
    concernsChat(event('s1', 'message'), 's1'),
    concernsChat(event('s2', 'state'), 's1'),
    concernsChat(event('s1', 'state'), null),
    concernsChat(event('s3', 'member'), undefined),
    concernsChat(event('s2', 'message'), null),
    concernsChat(event('s2', 'view'), null),
  ], [true, false, true, true, false, false]);
});
