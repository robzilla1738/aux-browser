import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {Daemon} from '../platform/daemon.ts';
import {recentChats, searchChats} from './chats.ts';

const signal = new AbortController().signal;

test('recent and found chats come back with their time in milliseconds, whichever form the route used', async () => {
  const asked: unknown[][] = [];
  const daemon = {
    get: async (...args: unknown[]) => (asked.push(args), String(args[0]).endsWith('/recents') ? [{id: 'r', title: '', updatedAt: 5, status: 'idle', pinned: false}] : [{id: 'f', title: 'Plan', updatedAt: '2026-11-12T15:00:00.000Z'}]),
  } as unknown as Daemon;
  assert.deepEqual(await recentChats(daemon, signal), [{id: 'r', title: '', updatedAt: 5}]);
  assert.deepEqual(await searchChats(daemon, 'plan', 50, signal), [{id: 'f', title: 'Plan', updatedAt: Date.UTC(2026, 10, 12, 15)}]);
  assert.deepEqual(asked, [['/session/for-chrome/recents', {}, signal], ['/session/for-chrome/search', {q: 'plan', limit: '50'}, signal]]);
});
