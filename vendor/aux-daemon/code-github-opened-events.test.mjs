import assert from 'node:assert/strict';
import test from 'node:test';
import {createGitHubOpenedEvents} from './namespaces/code-github-opened-events.mjs';

test('repository events are bounded and recover their outbox without replaying historical deliveries', async () => {
  let now = Date.UTC(2026, 10, 23, 8, 0, 10), state = {}, exists = false, failAfterCommit = true, changed = false;
  const asked = [], delivered = new Map();
  const rule = {repoId: 'repo-id', restRepoId: 711, projectId: 'checkout', root: '/fixture', repository: 'northstar/store',
    login: 'work', selectedAccount: 'work', armedAt: now - 5000};
  const rules = {
    opened: accountId => accountId === 7 ? [rule, {...rule}] : [],
    current: async () => true,
    deliver: async (accountId, event) => {
      assert.equal(accountId, 7);
      if (delivered.has(event.id)) return;
      delivered.set(event.id, event);
      if (failAfterCommit) throw Error('Lost acknowledgement after the run was saved');
    },
  };
  const store = {
    read: () => JSON.parse(JSON.stringify(state)),
    write: (id, next) => {state = {...state, [id]: next};},
    exists: () => exists,
    ensure: () => {exists = true;},
  };
  const record = (id, number, time = now, action = 'opened', repo = 711) => ({id: String(id), created_at: new Date(time).toISOString(),
    repo: {id: repo}, type: 'PullRequestEvent', payload: {number, action, pull_request: {
      node_id: 'pr-' + number, html_url: `https://github.com/northstar/store/pull/${number}`, head: {sha: 'a'.repeat(40)}, base: {ref: 'main', repo: {id: repo}},
    }}});
  const run = async (_command, args, {env}) => {
    const page = Number(new URL('https://api.github.com/' + args[6]).searchParams.get('page'));
    assert.equal(env.login, 'work');
    asked.push({page, args});
    if (page === 1 && !changed && args.includes('If-None-Match: "fixture"'))
      return {code: 1, stdout: 'HTTP/2.0 304 Not Modified\r\nX-Poll-Interval: 180\r\n\r\n'};
    const rows = page === 1 ? [record(20, 12), record(21, 12), record(22, 13, now, 'synchronize'), record(23, 14, now, 'opened', 999)] :
      [record(2, 1, rule.armedAt - 1), record(24, 15, now)];
    return {code: 0, stdout: 'HTTP/2.0 200 OK\r\nETag: "fixture"\r\nX-Poll-Interval: 180\r\n' +
      'Link: <https://api.github.com/repos/northstar/store/events?page=' + (page + 1) + '>; rel="next"\r\n\r\n' + JSON.stringify(rows)};
  };
  const github = {environment: async (_root, login) => ({login}), pinEnvironment: async (_root, env) => env, viewer: async (_root, env) => env.login};
  const make = () => createGitHubOpenedEvents({rules, accountIds: () => [7, 8], store, run, github, now: () => now,
    schedule: () => ({}), cancel() {}});
  const original = make();
  original.start();
  await original.sweep();
  assert.deepEqual(asked.map(({page}) => page), [1, 2]);
  assert.equal(delivered.size, 1);
  const saved = Object.values(store.read())[0];
  assert.deepEqual(saved.pending.map(event => event.number), [12, 15]);
  original.stop();

  failAfterCommit = false;
  const restarted = make();
  await restarted.sweep();
  assert.deepEqual([...delivered.values()].map(event => event.number), [12, 15]);
  assert.deepEqual(Object.values(store.read())[0].pending, []);
  assert.equal(asked.length, 2, 'outbox replay happens before another provider request');
  now += 31 * 60_000;
  await restarted.sweep();
  assert.equal(asked.length, 3);
  assert.ok(asked[2].args.includes('If-None-Match: "fixture"'));
  await restarted.sweep();
  assert.equal(asked.length, 3, 'server poll interval prevents an immediate repeat');
  changed = true;
  now += 180_000;
  await restarted.sweep();
  assert.equal(delivered.size, 2, 'old provider deliveries remain consumed even when the feed changes');
  restarted.stop();
});
