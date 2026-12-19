import assert from 'node:assert/strict';
import {test} from 'node:test';
import {fetchCoordinator, sessionWatch, WATCH_TABLE} from '../src/agent/ask-first/machines.ts';

/** Timers fired by hand. */
const manualTimers = () => {
  const pending = new Map();
  let next = 1;
  return {pending, set: (run, ms) => { const id = next++; pending.set(id, {run, ms}); return id; }, clear: id => pending.delete(id), fireAll() { const due = [...pending.values()]; pending.clear(); for (const {run} of due) run(); }};
};

test('the session watch follows its table and nothing else', () => {
  assert.deepEqual(Object.fromEntries(Object.entries(WATCH_TABLE).map(([phase, moves]) => [phase, Object.keys(moves).join(' ')])),
    {idle: 'start detach', watching: 'start end rest quiet detach', holding: 'start tick expire detach', lingering: 'start expire detach', closed: ''}, 'the spec\'s table');
  const timers = manualTimers(), released = [];
  const watch = sessionWatch({turnRunning: () => true, release: () => released.push('release'), strict: true, timers});
  watch.commandStarted();
  watch.commandStarted();
  watch.commandEnded({agentScriptRan: true});
  assert.equal(watch.phase, 'watching', 'end while another command runs');
  watch.commandEnded({agentScriptRan: true});
  assert.equal(watch.phase, 'holding', 'rest: the turn runs and agent script ran');
  timers.fireAll();
  assert.equal(watch.phase, 'holding', 'tick while the turn runs');
  watch.detach();
  assert.deepEqual([watch.phase, released], ['closed', ['release']]);
  assert.throws(() => watch.commandStarted(), /Illegal session watch move: start from closed/);
});

test('quiet lingers a second then expires and releases; a stale timer is dropped; illegal moves are logged once in production', () => {
  const timers = manualTimers(), released = [], illegal = [];
  let turn = false;
  const watch = sessionWatch({turnRunning: () => turn, release: () => released.push('release'), onIllegal: (from, event) => illegal.push(`${event} from ${from}`), timers});
  watch.commandStarted();
  watch.commandEnded({agentScriptRan: false});
  assert.equal(watch.phase, 'lingering');
  const [stale] = [...timers.pending.values()];
  watch.commandStarted();
  assert.equal(watch.phase, 'watching');
  stale.run();
  assert.equal(watch.phase, 'watching', 'a timer armed before the new command is stale');
  turn = true;
  watch.commandEnded({agentScriptRan: true});
  assert.equal(watch.phase, 'holding');
  turn = false;
  timers.fireAll();
  assert.deepEqual([watch.phase, released], ['idle', ['release']], 'the turn ended: expire');
  watch.commandEnded({agentScriptRan: false});
  watch.commandEnded({agentScriptRan: false});
  assert.deepEqual(illegal, ['quiet from idle'], 'an end with no command running: logged once, and ignored');
});

test('one Fetch owner per session: the union of patterns, sites before Ask first, one answer each, disabled when free, enable retried', async () => {
  const sent = [];
  let failEnable = true;
  const send = async (sessionId, method, params) => {
    sent.push([sessionId, method, params?.patterns?.map(pattern => pattern.resourceType).join(',') ?? params?.errorReason ?? params?.requestId ?? '']);
    if (method === 'Fetch.enable' && failEnable) { failEnable = false; throw new Error('not now'); }
  };
  const fetch = fetchCoordinator(send), order = [];
  const sites = {name: 'sites', types: new Set(['Document']), judge: request => (order.push(`sites ${request.requestId}`), request.request.url.includes('blocked') ? 'fail' : 'continue')};
  const ask = {name: 'ask', types: new Set(['Document', 'XHR']), judge: request => (order.push(`ask ${request.requestId}`), 'continue')};
  const releaseAsk = await fetch.hold('s1', ask);
  assert.deepEqual(sent.at(-1), ['s1', 'Fetch.enable', 'Document,XHR'], 'tried, and failed');
  const releaseSites = await fetch.hold('s1', sites);
  assert.deepEqual(sent.at(-1), ['s1', 'Fetch.enable', 'Document,XHR'], 'tried again on the next hold: the union');
  await fetch.paused({sessionId: 's1', requestId: 'r1', resourceType: 'Document', request: {url: 'https://a.test/', method: 'POST'}});
  await fetch.paused({sessionId: 's1', requestId: 'r1', resourceType: 'Document', request: {url: 'https://a.test/', method: 'POST'}});
  await fetch.paused({sessionId: 's1', requestId: 'r2', resourceType: 'Document', request: {url: 'https://blocked.test/', method: 'GET'}});
  await fetch.paused({sessionId: 's1', requestId: 'r3', resourceType: 'XHR', request: {url: 'https://a.test/api', method: 'POST'}});
  assert.deepEqual(order, ['sites r1', 'ask r1', 'sites r2', 'ask r3'], 'sites first; a site refusal ends the judging; each request judged once');
  assert.deepEqual(sent.filter(([, method]) => method.startsWith('Fetch.') && method !== 'Fetch.enable').map(([, method, detail]) => `${method} ${detail}`),
    ['Fetch.continueRequest r1', 'Fetch.failRequest BlockedByClient', 'Fetch.continueRequest r3']);
  await releaseSites();
  await releaseAsk();
  assert.deepEqual(sent.at(-1), ['s1', 'Fetch.disable', '']);
  const throwing = {name: 'ask', types: new Set(['Ping']), judge: () => { throw new Error('broken'); }};
  await fetch.hold('s2', throwing);
  await fetch.paused({sessionId: 's2', requestId: 'p1', resourceType: 'Ping', request: {url: 'https://a.test/', method: 'POST'}});
  assert.deepEqual(sent.at(-1), ['s2', 'Fetch.failRequest', 'BlockedByClient'], 'a policy that throws refuses');
});

test('sessionWatch preserves holding across interleaved non-script commands and ignores illegal moves without arming timers', () => {
  const timers = manualTimers(), released = [], illegal = [];
  let turn = true;
  const watch = sessionWatch({turnRunning: () => turn, release: () => released.push('release'), onIllegal: (from, event) => illegal.push(`${event} from ${from}`), timers});
  watch.commandEnded({agentScriptRan: false});
  assert.equal(timers.pending.size, 0, 'illegal commandEnded from idle does not arm a timer');
  assert.deepEqual(illegal, ['quiet from idle']);

  // Concurrent script + non-script: script ends first, non-script ends second -> still enters holding.
  watch.commandStarted();
  watch.commandStarted();
  watch.commandEnded({agentScriptRan: true});
  assert.equal(watch.phase, 'watching');
  watch.commandEnded({agentScriptRan: false});
  assert.equal(watch.phase, 'holding');

  // A follow-up non-script command while holding returns to holding while the turn still runs.
  watch.commandStarted();
  assert.equal(timers.pending.size, 0, 'commandStarted clears the pending timer');
  watch.commandEnded({agentScriptRan: false});
  assert.equal(watch.phase, 'holding');

  turn = false;
  timers.fireAll();
  assert.deepEqual([watch.phase, released], ['idle', ['release']]);
});

test('fetchCoordinator tracks overlapping holds independently and fetchCoordinatorFor forwards networkId while answering with requestId', async () => {
  const sent = [], listeners = new Set(), seen = [];
  const client = {
    onEvent(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    async send(method, params = {}, sessionId) {
      sent.push([sessionId, method, params]);
    },
  };
  const {fetchCoordinatorFor} = await import('../src/agent/ask-first/machines.ts');
  const coordinator = fetchCoordinatorFor(client);
  const policy = {name: 'ask', types: new Set(['Fetch']), judge: event => (seen.push(event), 'continue')};
  const release1 = await coordinator.hold('s1', policy);
  const release2 = await coordinator.hold('s1', policy);
  await release1();
  assert.equal(sent.some(([, method]) => method === 'Fetch.disable'), false, 'releasing an older hold keeps the newer hold active');

  for (const listener of listeners) {
    listener({method: 'Fetch.requestPaused', sessionId: 's1', params: {requestId: 'fetch-pause-1', networkId: 'net-42', resourceType: 'Fetch', request: {url: 'https://a.test/api', method: 'POST'}}});
  }
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(seen.length, 1, 'overlapping holds of the same policy judge once');
  assert.deepEqual([seen[0].requestId, seen[0].networkId], ['fetch-pause-1', 'net-42']);
  assert.deepEqual(sent.at(-1), ['s1', 'Fetch.continueRequest', {requestId: 'fetch-pause-1'}]);

  await release2();
  assert.equal(sent.at(-1)[1], 'Fetch.disable', 'Fetch disables once the last hold releases');
});
