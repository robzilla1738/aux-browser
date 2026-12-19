import assert from 'node:assert/strict';
import {test} from 'node:test';
import {createSwarmClient} from './api.ts';

const daemonWith = (lists: {active: unknown[]; archived: unknown[]}) => {
  const calls: [string, Record<string, unknown>][] = [];
  const daemon = {
    binding: async () => ({accountId: 4}),
    query: async (path: string, input: Record<string, unknown>) => (calls.push([path, input]), {swarms: input.archived ? lists.archived : lists.active}),
    mutate: async (path: string, input: Record<string, unknown>) => (calls.push([path, input]), {}),
  };
  return {client: createSwarmClient(daemon as never, undefined), calls};
};

test('an account whose swarms are all archived still has Swarm; archive and unarchive name the swarm', async () => {
  assert.equal(await daemonWith({active: [], archived: []}).client.hasAny(), false);
  assert.equal(await daemonWith({active: [], archived: [{swarmId: 's1'}]}).client.hasAny(), true);
  const {client, calls} = daemonWith({active: [{swarmId: 's2'}], archived: []});
  assert.equal(await client.hasAny(), true);
  assert.deepEqual(calls, [['swarm.list', {accountId: 4}]], 'one swarm not archived answers without asking for the archived');
  await client.archive('s2');
  await client.unarchive('s2');
  assert.deepEqual(calls.slice(1), [['swarm.archive', {accountId: 4, swarmId: 's2'}], ['swarm.unarchive', {accountId: 4, swarmId: 's2'}]]);
});

test('post and addMember send what the daemon takes, leaving out optional fields left empty', async () => {
  const {client, calls} = daemonWith({active: [], archived: []});
  await client.post('s1', 'Ship it @tests');
  await client.post('s1', 'Parsing only', 'parsing');
  await client.post('s1', 'Blank channel', '  ');
  await client.addMember('s1', {name: 'reviewer', brief: 'Review the merge', model: '', provider: '', channels: [' ', ''], fork: ''});
  await client.addMember('s1', {name: 'docs', brief: 'Write the README', provider: 'claude-code', model: 'opus', workspace: 'branch', channels: ['main', ' review '], fork: 'coordinator'});
  assert.deepEqual(calls, [
    ['swarm.post', {accountId: 4, swarmId: 's1', text: 'Ship it @tests'}],
    ['swarm.post', {accountId: 4, swarmId: 's1', text: 'Parsing only', channel: 'parsing'}],
    ['swarm.post', {accountId: 4, swarmId: 's1', text: 'Blank channel'}],
    ['swarm.addMember', {accountId: 4, swarmId: 's1', name: 'reviewer', brief: 'Review the merge'}],
    ['swarm.addMember', {accountId: 4, swarmId: 's1', name: 'docs', brief: 'Write the README', provider: 'claude-code', model: 'opus', channels: ['main', 'review'], fork: 'coordinator', workspace: 'branch'}],
  ]);
});
