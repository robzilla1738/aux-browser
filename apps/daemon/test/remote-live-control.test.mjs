import assert from 'node:assert/strict';
import {after, test} from 'node:test';
import {startTestDaemon} from './helpers.mjs';

test('live control accepts Unicode input from old phones within the native UTF-16 budget', async () => {
  const server = await startTestDaemon(), api = await server.running.api();
  after(() => server.close());
  const caller = api.core.createCallerFactory(api.router)({});
  const chat = await caller.sessions.create({accountId: 0, title: 'Paste fixture'});
  const input = text => caller.chats.liveControl({accountId: 0, sessionId: chat.id, action: 'input', text});
  for (const text of ['e\u0301'.repeat(1001), '👩‍🚀'.repeat(667), '👩‍🚀'.repeat(2000)]) {
    assert.equal((await input(text)).code, 'released', 'the route accepts the text and reaches the existing window-control check');
  }
  await assert.rejects(input('a'.repeat(2001)), /Type up to 2,000 characters/);
  await assert.rejects(input('e' + '\u0301'.repeat(10000)), /Too big/);
  const keys = ['escape', 'up', 'cmd+-', 'cmd+[', 'cmd++', 'command+shift+option+control+left'];
  assert.equal((await caller.chats.liveControl({accountId: 0, sessionId: chat.id, action: 'input', keys})).code, 'released');
});
