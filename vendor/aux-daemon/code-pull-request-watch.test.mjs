import assert from 'node:assert/strict';
import {mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {setImmediate} from 'node:timers/promises';
import test from 'node:test';
import {createPullRequestWatch} from './namespaces/code-pull-request-watch.mjs';

test('two chats share one GitHub read and a restart delivers a final update once to each', async t => {
  const folder = mkdtempSync(path.join(tmpdir(), 'aux-watch-'));
  t.after(() => rmSync(folder, {recursive: true, force: true}));
  const file = path.join(folder, 'watch-state.json');
  writeFileSync(file, '{}');
  const read = () => JSON.parse(readFileSync(file, 'utf8'));
  const write = (id, value) => {
    const current = read();
    if (value) current[id] = value;
    else delete current[id];
    writeFileSync(file, JSON.stringify(current));
  };
  const target = {base: {host: 'github.com', owner: 'acme', name: 'shop'}};
  const sha = 'a'.repeat(40), url = 'https://github.com/acme/shop/pull/41';
  const watches = ['one', 'two'].map((sessionId, index) => ({accountId: 7, sessionId, root: `/checkout-${index}`, number: 41, login: 'work', target}));
  const delivered = [], received = new Set(), asked = [], checkDeliveries = [];
  let now = Date.UTC(2026, 10, 20), phase = 'initial', queue = null, limited = false;
  let full = 0, afterCommit = false;
  const services = {
    prWatches: {read, write},
    SessionStore: {get: (_, id) => ({id, projectId: 'store'})},
    githubCheckRoutines: {usesProject: () => true, deliver: async (accountId, event) => checkDeliveries.push({accountId, ...event})},
    GlobalAgentSessionServer: {sendSystemMessage: async (_, sessionId, update, options) => {
      const {watchEventId} = options.metadata;
      if (received.has(watchEventId)) return;
      received.add(watchEventId);
      delivered.push({sessionId, update, watchEventId});
      if (afterCommit) throw Error('Connection closed after the chat committed the update');
    }},
  };
  const run = async (_command, args) => {
    asked.push(args);
    if (args.includes('graphql')) {
      const nodes = [{id: 'build-check', completedAt: new Date(now).toISOString(), name: 'Build', status: 'COMPLETED', conclusion: 'SUCCESS', isRequired: true},
        {id: 'lint-check', completedAt: new Date(now).toISOString(), name: 'Lint', status: 'COMPLETED', conclusion: phase === 'initial' ? 'SUCCESS' : 'FAILURE', isRequired: false}];
      return {code: 0, stdout: JSON.stringify({data: {repository: {pullRequest: {mergeQueueEntry: queue && {id: queue},
        commits: {nodes: [{commit: {statusCheckRollup: {contexts: {nodes}}}}]}}}}})};
    }
    if (limited) return {code: 1, stdout: 'HTTP/2.0 429 Too Many Requests\r\nRetry-After: 400\r\n\r\n{}'};
    const endpoint = args[6], etag = `"${phase}"`;
    if (args.includes(`If-None-Match: ${etag}`)) return {code: 1, stdout: 'HTTP/2.0 304 Not Modified\r\n\r\n'};
    const value = endpoint.endsWith('/pulls/41') ? {head: {sha}, base: {repo: {node_id: 'repo-id'}}, node_id: 'pr-id'} : [];
    return {code: 0, stdout: `HTTP/2.0 200 OK\r\nETag: ${etag}\r\n\r\n${JSON.stringify(value)}`};
  };
  const github = {
    environment: async (_, login) => (assert.equal(login, 'work'), {}),
    command: async (_root, _env, requested) => {
      assert.deepEqual(requested, target);
      full++;
      const pr = {number: 41, url, state: phase === 'merged' ? 'MERGED' : 'OPEN', headRefOid: sha, mergeable: 'MERGEABLE',
        mergeStateStatus: phase === 'approval' ? 'BLOCKED' : 'CLEAN', reviewDecision: phase === 'approval' ? 'REVIEW_REQUIRED' : 'APPROVED',
        baseRefName: 'main', author: {login: 'author'}};
      return {code: 0, stdout: JSON.stringify(pr)};
    },
  };
  const make = () => createPullRequestWatch({run, services, github, now: () => now, schedule: () => ({}), cancel() {}});
  const original = make();
  await Promise.all(watches.map(watch => original.startWatch(`7:${watch.sessionId}`, watch)));
  await setImmediate();
  assert.equal(original.watches.size, 2);
  assert.equal(full, 1, 'initial reads share a single GitHub PR query across checkouts');
  assert.deepEqual(delivered, []);

  now += 120_000;
  await original.sweepWatches();
  assert.equal(full, 1, 'a quiet pass revalidates instead of reading the full detail again');
  assert.ok(asked.some(args => args.includes('If-None-Match: "initial"')));

  phase = 'approval';
  now += 120_000;
  await original.sweepWatches();
  assert.equal(full, 2);
  assert.equal(delivered.length, 2);
  assert.equal(checkDeliveries.length, 2);
  assert.equal(checkDeliveries[0].id, checkDeliveries[1].id, 'the same completion from two watches shares one durable occurrence');
  assert.deepEqual([checkDeliveries[0].name, checkDeliveries[0].outcome, checkDeliveries[0].branch], ['Lint', 'failure', 'main']);
  for (const {update} of delivered) {
    assert.match(update, /Lint \(advisory\)/);
    assert.match(update, /GitHub requires a maintainer’s approval/);
  }

  queue = 'entry-41';
  phase = 'queued';
  now += 120_000;
  await original.sweepWatches();
  phase = 'unqueued';
  queue = null;
  now += 120_000;
  await original.sweepWatches();
  assert.equal(delivered.length, 4);
  assert.ok(delivered.slice(2).every(({update}) => update.includes('removed this pull request from the merge queue')));

  limited = true;
  now += 120_000;
  await original.sweepWatches();
  const limitedAt = asked.length;
  now += 120_000;
  await original.sweepWatches();
  assert.equal(asked.length, limitedAt, 'Retry-After is honored across both chats');
  assert.equal(original.watches.size, 2, 'a temporary failure does not unwatch');

  limited = false;
  phase = 'merged';
  now += 400_000;
  afterCommit = true;
  await original.sweepWatches();
  assert.equal(delivered.length, 6);
  assert.ok(delivered.slice(4).every(({update}) => update.includes('was merged on GitHub')));
  const pendingIds = Object.values(read()).map(watch => watch.pending.id);
  assert.deepEqual(pendingIds.toSorted(), delivered.slice(4).map(event => event.watchEventId).toSorted());
  original.stop();

  afterCommit = false;
  const restarted = make();
  await restarted.sweepWatches();
  assert.equal(delivered.length, 6, 'restart retries with the same message ids');
  assert.equal(restarted.watches.size, 0);
  assert.deepEqual(read(), {});
  assert.equal(checkDeliveries.length, 2, 'unchanged checks and a restart do not create another occurrence');
  restarted.stop();

  phase = 'initial';
  const cancelled = make();
  const starting = cancelled.startWatch('7:one', watches[0]);
  cancelled.unwatch('7:one');
  assert.equal(await starting, false);
  assert.deepEqual(read(), {}, 'cancel during the first read does not turn a watch back on');
  cancelled.stop();
});
