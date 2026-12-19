import assert from 'node:assert/strict';
import {test} from 'node:test';

const {followAccountChanges} = await import(new URL('../src/lifecycle/account-events.ts', import.meta.url).href);

function registry() {
  const rows = new Map([[4, {id: 4, mode: 'cloud', authStatus: 'active', userId: 'u1', email: 'person@example.com', name: 'Sam'}], [5, {id: 5, mode: 'local', authStatus: 'active', name: 'Local'}]]);
  const sessions = new Map([[4, {accessToken: 'a1'}]]);
  const listeners = new Set();
  return {
    rows,
    sessions,
    changed: ids => listeners.forEach(listener => listener(ids)),
    accounts: {
      allAccountIds: () => [...rows.keys()],
      getAccount: id => rows.get(id),
      getSession: id => sessions.get(id),
      onChange: listener => (listeners.add(listener), () => listeners.delete(listener)),
    },
  };
}

test('signing out, deleting, a revoked session, a new name or a removed account each say so once; a token refresh says nothing', () => {
  const {rows, sessions, changed, accounts} = registry();
  const sent = [];
  const stop = followAccountChanges(accounts, id => sent.push(id));
  // A refreshed token: the same session, nothing a page shows.
  sessions.set(4, {accessToken: 'a2'});
  changed([4]);
  assert.deepEqual(sent, []);
  rows.get(4).name = 'Sam Q.';
  changed([4, 5]);
  assert.deepEqual(sent, [4]);
  rows.get(4).authStatus = 'paused';
  changed([4]);
  // Deleted: the session goes and the account is local, in one change.
  sessions.delete(4);
  Object.assign(rows.get(4), {mode: 'local', authStatus: 'active', userId: undefined, email: undefined});
  changed([4]);
  rows.delete(5);
  changed([5]);
  changed([5]);
  assert.deepEqual(sent, [4, 4, 4, 5]);
  stop();
  rows.get(4).name = 'After';
  changed([4]);
  assert.deepEqual(sent, [4, 4, 4, 5]);
});
