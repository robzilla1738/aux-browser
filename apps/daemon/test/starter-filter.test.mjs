import assert from 'node:assert/strict';
import {after, test} from 'node:test';
import {startTestDaemon} from './helpers.mjs';

const server = await startTestDaemon(), api = await server.running.api();
const caller = api.core.createCallerFactory(api.router)({honoCtx: undefined, clientKind: undefined});
after(() => server.close());

test('listPreviewItems with starterId lists only the chats that starter made', async () => {
  const starter = await caller.sessions.create({accountId: 0, title: 'Starter'});
  const made = [];
  for (const title of ['Coder one', 'Coder two']) made.push(await caller.sessions.create({accountId: 0, title, trigger: {type: 'agent', starterId: starter.id, toolCallId: `call-${title}`, toolCallAt: Date.now()}}));
  await caller.sessions.create({accountId: 0, title: 'Someone else\'s', trigger: {type: 'agent', starterId: 'another-chat', toolCallId: 'call-x', toolCallAt: Date.now()}});
  const listed = await caller.sessions.listPreviewItems({accountId: 0, starterId: starter.id, pinnedFirst: false, limit: 20});
  const items = Array.isArray(listed) ? listed : listed.items ?? [];
  assert.deepEqual(items.map(item => item.title).sort(), ['Coder one', 'Coder two']);
  assert.ok(items.every(item => item.trigger?.starterId === starter.id));
});
