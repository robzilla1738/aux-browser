import assert from 'node:assert/strict';
import {existsSync, mkdtempSync, readdirSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {loadBundle, startTestDaemon} from './helpers.mjs';

const bundle = await loadBundle();

test('4e: once the home is not this daemon\'s, a request and a procedure are refused', async () => {
  const server = await startTestDaemon(), api = await server.running.api(), {boundary} = server.running.daemon;
  const caller = api.core.createCallerFactory(api.router)({honoCtx: undefined, clientKind: 'chromium'});
  const owned = boundary.assertOwner;
  try {
    assert.equal((await server.authorized('GET', '/session/for-chrome/chats?accountId=0')).status, 200);
    boundary.assertOwner = () => { throw new Error('AUX_BROKER_OWNER_CHANGED'); };
    assert.equal((await server.authorized('GET', '/session/for-chrome/chats?accountId=0')).status, 500);
    await assert.rejects(caller.sessions.list({accountId: 0}), /AUX_BROKER_OWNER_CHANGED/);
  } finally {
    boundary.assertOwner = owned;
    await server.close();
  }
});

test('a log line asserts ownership and is written through the boundary', () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'aux-log-')), calls = [];
  const logger = bundle.createLogger({directory, console: false, boundary: {sync(write) { calls.push('sync'); return write(); }, assertOwner() { calls.push('owner'); }}});
  logger.info('a line');
  logger.close();
  assert.deepEqual([calls[0], calls.includes('sync')], ['owner', true]);
  assert.ok(readdirSync(directory).some(name => name.endsWith('.log')) && existsSync(directory));
});

test('a stop that fails notes untracked work for the native host', async () => {
  const exits = [], server = await startTestDaemon({start: {exit: status => exits.push(status), shutdownBudgetMs: 60}}), {daemon} = server.running;
  const noted = [], note = daemon.boundary.noteUntracked;
  daemon.boundary.noteUntracked = () => { noted.push('untracked'); note(); };
  daemon.onStop('outbox', () => { throw new Error('still sending'); });
  await daemon.shutdown('test');
  assert.ok(noted.length >= 1);
  await server.running.sockets.close();
  server.running.server.closeAllConnections();
  await new Promise(resolve => server.running.server.close(resolve));
});
