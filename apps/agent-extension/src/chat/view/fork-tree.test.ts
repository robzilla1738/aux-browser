// Branches (ForkTreeDialog.tsx): the forks around a chat, from the first chat down, each chat's forks oldest first.
import assert from 'node:assert/strict';
import path from 'node:path';
import {after, test} from 'node:test';
import type {ViteDevServer} from 'vite';

const {createServer} = await import('vite');
const vite: ViteDevServer = await createServer({configFile: false, root: path.join(import.meta.dirname, '../../..'), appType: 'custom', logLevel: 'error', server: {middlewareMode: true, hmr: false, ws: false}, optimizeDeps: {noDiscovery: true, include: []}});
const {forkLineage} = (await vite.ssrLoadModule('/src/chat/view/ForkTreeDialog.tsx')) as typeof import('./ForkTreeDialog.tsx');
after(() => vite.close());

test('the lineage walks up to the first chat, then down: children, then grandchildren, oldest first; other chats are left out', () => {
  const chats = [
    {id: 'root', title: 'Root', updatedAt: 1},
    {id: 'b', title: 'B', branchedFrom: 'root', updatedAt: 30},
    {id: 'a', title: 'A', branchedFrom: 'root', updatedAt: 20},
    {id: 'a1', title: 'A1', branchedFrom: 'a', updatedAt: 40},
    {id: 'other', title: 'Other', updatedAt: 5},
  ];
  assert.deepEqual(forkLineage(chats, {id: 'a1'}).map(row => [row.id, row.depth, row.isCurrent]), [['root', 0, false], ['a', 1, false], ['a1', 2, true], ['b', 1, false]]);
  assert.deepEqual(forkLineage([], {id: 'alone', title: 'Alone', branchedFrom: 'gone'}).map(row => [row.id, row.title, row.depth]), [['alone', 'Alone', 0]]);
});
