import assert from 'node:assert/strict';
import {after, test} from 'node:test';
import {startTestDaemon} from './helpers.mjs';

const server = await startTestDaemon();
after(() => server.close());
const asClient = async clientKind => server.ask('GET', '/trpc/launcher.apps', {headers: {authorization: `AuxDaemonSessionToken ${await server.token(clientKind)}`}});

test('the extension\'s own session reaches the launcher\'s queries with no Origin; another client\'s does not', async () => {
  const answer = await asClient('agent-manager-extension');
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  assert.ok(Array.isArray(answer.body.result.data));
  assert.equal((await asClient('cli')).status, 403);
});

test('only the signed extension reaches Live and it must identify an existing chat', async () => {
  const post = async clientKind => server.ask('POST', '/trpc/launcher.startLive', {
    body: {sessionId: 'missing'},
    headers: {authorization: `AuxDaemonSessionToken ${await server.token(clientKind)}`, 'content-type': 'application/json'},
  });
  assert.equal((await post('cli')).status, 403);
  const reply = await post('agent-manager-extension');
  assert.match(JSON.stringify(reply.body), /Start Slipstream from a new chat/);
});
