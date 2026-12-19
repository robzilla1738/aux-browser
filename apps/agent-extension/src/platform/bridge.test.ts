// A bridge command from a page: the request the daemon is sent, and a refusal thrown.
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {createBridge} from './bridge.ts';

test('a command is posted with this profile’s route; an error in the reply is thrown', async () => {
  const sent: unknown[] = [];
  let reply = Response.json({status: 'ok', path: '/Users/me/code'});
  const bridge = createBridge({binding: async () => ({accountId: 4, browserProfile: {profileId: 'P1'}}), post: async (path, body) => (sent.push([path, body]), reply)}, 'default');
  assert.deepEqual(await bridge('Aux.pickDirectory', {prompt: 'Pick'}), {status: 'ok', path: '/Users/me/code'});
  assert.deepEqual(sent, [['/extension-bridge/command', {command: {method: 'Aux.pickDirectory', params: {prompt: 'Pick'}}, route: {accountId: 4, profileId: 'P1', browserMode: 'default'}}]]);
  reply = new Response(JSON.stringify({error: 'forbidden'}), {status: 403});
  await assert.rejects(bridge('Aux.openProfileUrl', {url: 'x'}), /forbidden/);
});
