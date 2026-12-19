import assert from 'node:assert/strict';
import {after, test} from 'node:test';
import {startTestDaemon} from './helpers.mjs';

const server = await startTestDaemon(), api = await server.running.api();
const caller = api.core.createCallerFactory(api.router)({honoCtx: undefined, clientKind: undefined});
after(() => server.close());

test('signed out: sharing asks for an account, and nothing shows as shared or followed', async () => {
  assert.deepEqual(await caller.collections.share({accountId: 0, source: {kind: 'tabs', title: 'Tabs', tabs: [{title: 'A', url: 'https://a.example/'}]}}),
    {ok: false, reason: 'signed-out', message: 'Sign in to Aux to share.'});
  assert.deepEqual(await caller.collections.marks({accountId: 0}), {shared: [], following: []});
  assert.deepEqual(await caller.collections.list({accountId: 0}), {signedIn: false, shared: [], following: []});
  assert.deepEqual(await caller.collections.refresh({accountId: 0}), {updated: 0});
});

test('a link that isn’t a shared collection is refused before anything is fetched', async () => {
  await assert.rejects(caller.collections.preview({accountId: 0, id: 'https://example.com/page'}), error => error.code === 'NOT_FOUND');
  await assert.rejects(caller.collections.share({accountId: 0, source: {kind: 'space', spaceId: 'not-a-uuid'}}), error => error.code === 'BAD_REQUEST');
});
