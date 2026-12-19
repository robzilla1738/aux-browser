import assert from 'node:assert/strict';
import {test} from 'node:test';
import {startTestDaemon} from './helpers.mjs';

test('the order of section 1: listen, bootstrap, ready, then the after-ready work', async () => {
  const server = await startTestDaemon({start: {beforeReady: async () => {}}});
  try {
    const running = await server.started, readyAt = () => server.lines.findIndex(line => line.msg === 'ready');
    const ready = server.lines[readyAt()];
    assert.ok(ready, 'ready was logged');
    assert.ok(server.lines.findIndex(line => line.msg === 'state.db migration step') < readyAt(), 'the bootstrap ran before ready');
    assert.ok(ready.listeningMs <= ready.readyMs, 'listening came first');
    assert.deepEqual(ready.lazyBeforeReady, [], 'nothing lazy loaded before ready');
    await running.lifecycle;
    assert.equal(running.daemon.ready, true, 'the lifecycles are built after ready');
  } finally {
    await server.close();
  }
});
