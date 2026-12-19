import assert from 'node:assert/strict';
import test from 'node:test';
import {create} from './namespaces/cli.mjs';

test('a CLI sandbox expires even when its caller disappears before the first run', async () => {
  const procedure = {input() { return this; }, mutation(handler) { return handler; }, query(handler) { return handler; }};
  const sessions = new Map(), scheduled = [];
  const session = {sessionDir: '/synthetic/session'};
  const routes = create({accountProcedure: procedure, publicProcedure: procedure, cli: {
    accountInstanceProcedure: procedure, replSessions: sessions,
    createCliReplSession: async () => session,
    scheduleIdleCleanup(id) {
      scheduled.push(id);
      return setTimeout(() => sessions.delete(id), 60_000).unref();
    },
  }});
  try {
    const started = await routes.replStart({ctx: {accountId: 7, accountCreatedAt: 123}, input: {profileId: 'fixture'}});
    assert.equal(sessions.get(started.id), session);
    assert.deepEqual(scheduled, [started.id]);
    assert.ok(session.cleanupTimer);
  } finally {
    clearTimeout(session.cleanupTimer);
  }
});
