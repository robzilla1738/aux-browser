import assert from 'node:assert/strict';
import {mkdtempSync, rmSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {after, test} from 'node:test';

const {agentProfile} = await import('../src/agent/profile.ts');
const root = mkdtempSync(path.join(os.tmpdir(), 'aux-profile-'));
after(() => rmSync(root, {recursive: true, force: true}));

test('a change reloads an idle loaded chat and leaves a running one and the rest', async () => {
  const daemon = {data: {paths: {accountRoot: () => path.join(root, 'u0')}, accounts: {getAll: () => ({accounts: []})}}, config: {controlHome: root},
    boundary: {sync: work => work(), awaited: work => work()}, logger: {warn() {}}};
  const chats = ['idle', 'busy', 'cold'].map(id => ({id, title: id, archivedAt: null, ephemeral: false, incognito: false, parentId: null}));
  const reloaded = [];
  const store = {get: (_a, id) => chats.find(chat => chat.id === id), update() {}, listFull: () => chats};
  const profile = agentProfile(daemon, store, {
    getLoadedAgent: (_a, id) => (id === 'cold' ? undefined : {}), isRunning: (_a, id) => id === 'busy',
    reloadLoadedAgentSession: async (_a, id) => void reloaded.push(id),
  });
  await profile.auxAgentApply(0);
  assert.deepEqual(reloaded, ['idle']);
});
