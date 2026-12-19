import assert from 'node:assert/strict';
import {test} from 'node:test';
import {startTestDaemon} from './helpers.mjs';

const text = line => typeof line === 'string' ? line : JSON.stringify(line);

test('a browser that refuses the first-connect reconciliation (an unbound profile) leaves a clean quit', async () => {
  const server = await startTestDaemon({start: {tabReconciliation: true}});
  await server.running.lifecycle;
  const socket = new WebSocket(`ws://127.0.0.1:${server.port}/extension-bridge/extension`, `aux.daemon.auth.${await server.token()}`), refused = [];
  socket.onmessage = event => {
    const message = JSON.parse(event.data);
    if (message.method !== 'runCommand') return;
    refused.push(message.command.method);
    socket.send(JSON.stringify({id: message.id, result: null, error: 'The native browser profile binding changed. [checks=101111]'}));
  };
  try {
    await new Promise((resolve, reject) => { socket.onopen = resolve; socket.onerror = () => reject(Error('the bridge socket did not open')); });
    socket.send(JSON.stringify({method: 'register', connectionId: 'c1', route: {accountId: 0, profileId: 'Default', browserMode: 'default'}}));
    for (const deadline = Date.now() + 10_000; !refused.length && Date.now() < deadline;) await new Promise(resolve => setTimeout(resolve, 20));
    assert.ok(refused.length, 'the reconciliation asked the browser something');
    // The refusal ends the reconciliation, which logs that it was skipped.
    for (const deadline = Date.now() + 10_000; !server.lines.some(line => text(line).includes('Session tab reconciliation skipped')) && Date.now() < deadline;) await new Promise(resolve => setTimeout(resolve, 20));
  } finally {
    socket.close();
    await server.close();
  }
  const stages = server.stages.join('\n');
  assert.doesNotMatch(stages, /broker\.failed|budget\.exhausted/, stages);
  assert.ok(server.lines.some(line => text(line).includes('Session tab reconciliation skipped') && text(line).includes('profile binding changed')), 'the refusal ended the reconciliation');
});
