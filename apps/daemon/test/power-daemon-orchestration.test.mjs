// Comprehensive tests for Workstream 4:
// - CLI thread orchestration & semantic exit codes (0 completed, 2 needs input, 1 error, 124 timeout)
// - External MCP MilestoneHub (cursor polling, long-poll, JSON-RPC 2.0 Streamable HTTP, SSE Last-Event-ID)
// - Restart-When-Idle graceful drain controller
// - BackgroundPolicy (45s foreground visibility lease + macOS power/thermal/lock checks, ZERO user-requested nerfs)
// - ProviderCommitBatch (<=64 concurrent commits in 1 SQLite tx, active-visible thread priority, SAVEPOINT isolation)
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {mkdtempSync, rmSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {after, test} from 'node:test';
import {classifyThreadExitCode, THREAD_EXIT_COMPLETED, THREAD_EXIT_ERROR, THREAD_EXIT_NEEDS_INPUT, THREAD_EXIT_TIMEOUT, waitForThreadSettlement} from '../src/namespaces/cli-thread-exit.ts';
import {createMilestoneHub, handleMilestoneMcpRequest} from '../src/mcp/milestone-hub.ts';
import {createRestartWhenIdle} from '../src/lifecycle/restart-when-idle.ts';
import {createBackgroundPolicy, FOREGROUND_LEASE_MS, parseMacPowerOutputs} from '../src/lifecycle/background-policy.ts';
import {createProviderCommitBatch, MAX_COMMIT_BATCH_SIZE} from '../src/data/commit-batch.ts';
import {main as cliMain, parse as cliParse} from '../../remote-cli/aux.mjs';

const tmpRoot = mkdtempSync(path.join(os.tmpdir(), 'aux-power-daemon-'));
after(() => rmSync(tmpRoot, {recursive: true, force: true}));

test('CLI thread orchestration: semantic exit codes (0 completed, 2 needs input, 1 error, 124 timeout) in daemon + aux CLI', async () => {
  assert.deepEqual(classifyThreadExitCode('idle', null), {exitCode: THREAD_EXIT_COMPLETED, needsInput: false});
  assert.deepEqual(classifyThreadExitCode('suspended', {kind: 'approval'}), {exitCode: THREAD_EXIT_NEEDS_INPUT, needsInput: true});
  assert.deepEqual(classifyThreadExitCode('idle', {kind: 'question'}), {exitCode: THREAD_EXIT_NEEDS_INPUT, needsInput: true});
  assert.deepEqual(classifyThreadExitCode('errored', null), {exitCode: THREAD_EXIT_ERROR, needsInput: false});
  assert.deepEqual(classifyThreadExitCode('aborted', null), {exitCode: THREAD_EXIT_ERROR, needsInput: false});

  const parsed = cliParse(['thread', 'send', '--wait', '--timeout', '30', '--steer', '--json', 'sess-1', 'run tests']);
  assert.equal(parsed.command, 'thread');
  assert.deepEqual(parsed.words, ['send', 'sess-1', 'run tests']);
  assert.equal(parsed.options.wait, true);
  assert.equal(parsed.options.steer, true);
  assert.equal(parsed.options.timeout, '30');
  assert.equal(parsed.options.json, true);

  // Spin up a local stub tRPC server to verify real end-to-end exit codes from `aux thread start|send|status`.
  const outcomes = {
    start: {sessionId: 'thr-1', status: 'idle', exitCode: 0, needsInput: false, finalReply: 'All tests passed.'},
    needsInput: {sessionId: 'thr-1', status: 'suspended', exitCode: 2, needsInput: true, suspension: {kind: 'approval', message: 'Allow git push?'}},
    errored: {sessionId: 'thr-1', status: 'errored', exitCode: 1, needsInput: false, error: 'Build failed'},
    timeout: {sessionId: 'thr-1', status: 'running', exitCode: THREAD_EXIT_TIMEOUT, needsInput: false, error: 'Timed out'},
  };
  let nextSendOutcome = outcomes.needsInput;
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
    res.setHeader('Content-Type', 'application/json');
    if (req.url?.startsWith('/trpc/cli.threadStart')) {
      res.end(JSON.stringify({result: {data: {...outcomes.start, receivedWait: body.wait}}}));
    } else if (req.url?.startsWith('/trpc/cli.threadSend')) {
      res.end(JSON.stringify({result: {data: nextSendOutcome}}));
    } else if (req.url?.startsWith('/trpc/cli.threadStatus')) {
      res.end(JSON.stringify({result: {data: outcomes.errored}}));
    } else {
      res.statusCode = 404;
      res.end(JSON.stringify({error: {message: 'Not found'}}));
    }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const {port} = server.address();
  const prevUrl = process.env.AUX_DAEMON_URL;
  const prevTok = process.env.AUX_DAEMON_TOKEN;
  process.env.AUX_DAEMON_URL = `http://127.0.0.1:${port}`;
  process.env.AUX_DAEMON_TOKEN = 'test-token';
  try {
    const code0 = await cliMain(['thread', 'start', '--wait', '--json', 'fix lint']);
    assert.equal(code0, 0);

    nextSendOutcome = outcomes.needsInput;
    const code2 = await cliMain(['thread', 'send', '--wait', '--json', 'thr-1', 'push branch']);
    assert.equal(code2, 2);

    nextSendOutcome = outcomes.timeout;
    const code124 = await cliMain(['thread', 'send', '--wait', '--timeout', '5', '--json', 'thr-1', 'long build']);
    assert.equal(code124, 124);

    const code1 = await cliMain(['thread', 'status', '--json', 'thr-1']);
    assert.equal(code1, 1);
  } finally {
    if (prevUrl === undefined) delete process.env.AUX_DAEMON_URL; else process.env.AUX_DAEMON_URL = prevUrl;
    if (prevTok === undefined) delete process.env.AUX_DAEMON_TOKEN; else process.env.AUX_DAEMON_TOKEN = prevTok;
    server.close();
  }
});

test('External MCP MilestoneHub: cursor stream, long-poll, persistence, JSON-RPC HTTP, and SSE Last-Event-ID', async () => {
  const logFile = path.join(tmpRoot, 'milestones-acct0.jsonl');
  const hub = createMilestoneHub({logPathForAccount: () => logFile});

  const ev1 = hub.publish({accountId: 0, sessionId: 's1', kind: 'session.started', summary: 'Started s1'});
  const ev2 = hub.publish({accountId: 0, sessionId: 's1', kind: 'verify.completed', summary: 'Verified 2/2'});
  assert.equal(ev1.cursor, 1);
  assert.equal(ev2.cursor, 2);
  assert.equal(hub.latestCursor(0), 2);

  // Cursor filtering + session filtering.
  const after1 = hub.readSince({accountId: 0, cursor: 1});
  assert.equal(after1.events.length, 1);
  assert.equal(after1.events[0].kind, 'verify.completed');
  assert.equal(after1.nextCursor, 2);

  // Long-poll wakes immediately upon publish.
  const waiting = hub.poll({accountId: 0, cursor: 2, waitMs: 2_000});
  setTimeout(() => {
    hub.publish({accountId: 0, sessionId: 's2', kind: 'session.needs_input', summary: 'Needs approval'});
  }, 20);
  const woke = await waiting;
  assert.equal(woke.events.length, 1);
  assert.equal(woke.events[0].cursor, 3);
  assert.equal(woke.events[0].kind, 'session.needs_input');

  // Reloading from JSONL preserves monotonic cursor and history.
  const reloaded = createMilestoneHub({logPathForAccount: () => logFile});
  assert.equal(reloaded.latestCursor(0), 3);
  assert.equal(reloaded.readSince({accountId: 0, cursor: 0}).events.length, 3);

  // External MCP JSON-RPC 2.0 Streamable HTTP (POST /mcp/v1/milestones).
  const initRes = await handleMilestoneMcpRequest(hub, new Request('http://127.0.0.1:21520/mcp/v1/milestones', {
    method: 'POST',
    headers: {'Content-Type': 'application/json'},
    body: JSON.stringify({jsonrpc: '2.0', id: 1, method: 'initialize', params: {}}),
  }));
  const initJson = await initRes.json();
  assert.equal(initJson.result.serverInfo.name, 'aux-milestone-hub');

  const pollRes = await handleMilestoneMcpRequest(hub, new Request('http://127.0.0.1:21520/mcp/v1/milestones', {
    method: 'POST',
    headers: {'Content-Type': 'application/json'},
    body: JSON.stringify({jsonrpc: '2.0', id: 2, method: 'tools/call', params: {name: 'milestones_poll', arguments: {accountId: 0, cursor: 1}}}),
  }));
  const pollJson = await pollRes.json();
  assert.equal(pollJson.result.structuredContent.events.length, 2);
  assert.equal(pollJson.result.structuredContent.latestCursor, 3);

  // External MCP SSE stream (GET /mcp/v1/milestones) honors Last-Event-ID and streams live events.
  const ac = new AbortController();
  const sseRes = await handleMilestoneMcpRequest(hub, new Request('http://127.0.0.1:21520/mcp/v1/milestones?accountId=0', {
    method: 'GET',
    headers: {'Last-Event-ID': '2'},
    signal: ac.signal,
  }));
  assert.equal(sseRes.headers.get('content-type'), 'text/event-stream');
  const reader = sseRes.body.getReader();
  const decoder = new TextDecoder();
  const firstChunk = decoder.decode((await reader.read()).value);
  assert.match(firstChunk, /id: 3/);
  assert.match(firstChunk, /notifications\/aux\/milestone/);
  hub.publish({accountId: 0, sessionId: 's2', kind: 'session.completed', summary: 'Finished s2'});
  const liveChunk = decoder.decode((await reader.read()).value);
  assert.match(liveChunk, /id: 4/);
  assert.match(liveChunk, /session\.completed/);
  ac.abort();
});

test('Restart-When-Idle: waits for active turns, subagents, and watched processes before ready-to-restart, and supports cancel', () => {
  let activeTurns = 1;
  let activeSubagents = 1;
  let activeWatchedProcesses = 0;
  let restartCalls = 0;

  const drain = createRestartWhenIdle({
    inspectActive: () => ({activeTurns, activeSubagents, activeWatchedProcesses}),
    onReadyToRestart: () => { restartCalls += 1; },
    pollMs: 60_000,
  });

  try {
    const releaseProc = drain.acquireLease('watched-process', 'dev-server-1');
    const st1 = drain.request({reason: 'Sparkle 1.0.0-779'});
    assert.equal(st1.state, 'draining');
    assert.equal(st1.totalActive, 3);
    assert.equal(restartCalls, 0);

    // Cancel aborts drain cleanly.
    const cancelled = drain.cancel();
    assert.equal(cancelled.cancelled, true);
    assert.equal(cancelled.status.state, 'idle');

    // Re-request drain and finish work one by one; must NOT fire ready until totalActive === 0.
    drain.request({reason: 'Sparkle 1.0.0-779'});
    activeTurns = 0;
    assert.equal(drain.recheck().state, 'draining');
    assert.equal(restartCalls, 0);

    activeSubagents = 0;
    assert.equal(drain.recheck().state, 'draining');
    assert.equal(restartCalls, 0);

    releaseProc();
    assert.equal(drain.status().state, 'ready-to-restart');
    assert.equal(restartCalls, 1);
  } finally {
    drain.dispose();
  }
});

test('BackgroundPolicy: 45s foreground visibility lease + power/thermal/lock checks throttle ONLY opportunistic polls, NEVER user-requested runs', async () => {
  let clock = 1_000_000;
  let surfaceVisible = true;
  let power = {locked: false, onBattery: false, lowPowerMode: false, thermalState: 'nominal'};

  const policy = createBackgroundPolicy({
    now: () => clock,
    hasForegroundSurface: () => surfaceVisible,
    probeSystem: async () => power,
  });

  assert.equal(FOREGROUND_LEASE_MS, 45_000);

  // Foreground active -> opportunistic poll runs at 1x.
  const fg = await policy.evaluateAsync('opportunistic-poll', 30_000);
  assert.equal(fg.allow, true);
  assert.equal(fg.multiplier, 1);
  assert.equal(fg.reason, 'foreground-lease');

  // Surface hidden, still inside 45s lease -> stays 1x.
  surfaceVisible = false;
  clock += 30_000;
  assert.equal(policy.foregroundLeaseActive(), true);
  assert.equal((await policy.evaluateAsync('opportunistic-poll', 30_000)).multiplier, 1);

  // Past 45s lease + on battery -> throttled 2x.
  clock += 20_000;
  power = {locked: false, onBattery: true, lowPowerMode: false, thermalState: 'nominal'};
  const batt = await policy.evaluateAsync('opportunistic-poll', 30_000);
  assert.equal(batt.allow, true);
  assert.equal(batt.multiplier, 2);
  assert.equal(batt.delayMs, 60_000);

  // Low Power Mode -> 4x throttle.
  clock += 20_000;
  power = {locked: false, onBattery: true, lowPowerMode: true, thermalState: 'nominal'};
  const lpm = await policy.evaluateAsync('opportunistic-poll', 30_000);
  assert.equal(lpm.multiplier, 4);

  // Screen locked in background -> paused.
  clock += 20_000;
  power = {locked: true, onBattery: true, lowPowerMode: true, thermalState: 'critical'};
  const crit = await policy.evaluateAsync('opportunistic-poll', 30_000);
  assert.equal(crit.allow, false);

  // HARD INVARIANT: user-requested run is UNCONDITIONALLY allowed at 0ms delay even under locked + battery + LPM + critical + draining!
  policy.setDraining(true);
  const userRun = await policy.evaluateAsync('user-requested', 30_000);
  assert.equal(userRun.allow, true);
  assert.equal(userRun.delayMs, 0);
  assert.equal(userRun.multiplier, 1);

  // Parser test for macOS pmset/ioreg outputs.
  const parsed = parseMacPowerOutputs({
    batt: "Now drawing from 'Battery Power'\n -InternalBattery-0 82%; discharging",
    settings: ' lowpowermode         1\n',
    therm: 'CPU_Speed_Limit = 65\nCPU_Thermal_Level = 55\n',
    ioreg: '"CGSSessionScreenIsLocked" = Yes',
  });
  assert.deepEqual(parsed, {locked: true, onBattery: true, lowPowerMode: true, thermalState: 'serious'});
});

test('ProviderCommitBatch: coalesces <=64 concurrent subagent commits into 1 SQLite tx, prioritizes active visible threads, and isolates per-item failures via SAVEPOINT', async () => {
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE writes (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, seq INTEGER NOT NULL UNIQUE)');
  const visibleSessions = new Set(['visible-chat']);
  const executionOrder = [];

  const batcher = createProviderCommitBatch({
    sqlite: db,
    coalesceMs: 5,
    isActiveVisible: id => visibleSessions.has(id),
  });
  assert.equal(MAX_COMMIT_BATCH_SIZE, 64);

  // 1. Coalesce 64 concurrent subagent writes into ONE single SQLite transaction.
  const promises = [];
  for (let i = 0; i < 64; i += 1) {
    const sid = i === 63 ? 'visible-chat' : `subagent-${i}`;
    promises.push(batcher.enqueue(sid, () => {
      executionOrder.push(sid);
      db.prepare('INSERT INTO writes (session_id, seq) VALUES (?, ?)').run(sid, i);
      return i;
    }));
  }
  const results = await Promise.all(promises);
  assert.equal(results.length, 64);
  const m1 = batcher.metrics();
  assert.equal(m1.batchesCommitted, 1, 'all 64 concurrent writes committed in 1 SQLite transaction');
  assert.equal(m1.itemsCommitted, 64);
  assert.equal(m1.maxBatchSize, 64);
  assert.equal(executionOrder[0], 'visible-chat', 'active visible thread prioritized strictly ahead of background subagents');

  // 2. Per-item SAVEPOINT isolation: 1 duplicate-key failure must NOT abort the other 19 sibling writes in the batch!
  const mixed = [];
  for (let i = 0; i < 20; i += 1) {
    const seq = i === 5 ? 0 : 1000 + i; // seq=0 violates UNIQUE constraint!
    mixed.push(batcher.enqueue(`sub-${i}`, () => {
      db.prepare('INSERT INTO writes (session_id, seq) VALUES (?, ?)').run(`sub-${i}`, seq);
      return seq;
    }));
  }
  const settled = await Promise.allSettled(mixed);
  assert.equal(settled.filter(s => s.status === 'fulfilled').length, 19);
  assert.equal(settled.filter(s => s.status === 'rejected').length, 1);
  const rowCount = db.prepare('SELECT COUNT(*) AS cnt FROM writes').get().cnt;
  assert.equal(Number(rowCount), 64 + 19, 'all 19 valid siblings persisted despite 1 SAVEPOINT rollback');

  // 3. If BEGIN IMMEDIATE itself throws (e.g. SQLITE_BUSY), every spliced item's Promise rejects cleanly without hanging or ROLLBACK.
  const execCalls = [];
  const busyBatcher = createProviderCommitBatch({
    sqlite: {
      exec(sql) {
        execCalls.push(sql);
        if (sql === 'BEGIN IMMEDIATE') throw new Error('SQLITE_BUSY');
      },
    },
    maxBatchSize: 64,
    flushDelayMs: 2,
  });
  const busyResults = await Promise.allSettled([
    busyBatcher.enqueue('s-1', () => 1),
    busyBatcher.enqueue('s-2', () => 2),
  ]);
  assert.equal(busyResults.length, 2);
  assert.ok(busyResults.every(r => r.status === 'rejected' && /SQLITE_BUSY/.test(String(r.reason))));
  assert.deepEqual(execCalls, ['BEGIN IMMEDIATE'], 'must not issue ROLLBACK when BEGIN IMMEDIATE never started a tx');
  db.close();
});

test('waitForThreadSettlement: never returns prematurely while server.isRunning is true even if SQLite status is still idle', async () => {
  let status = 'idle';
  let running = true;
  let resolveIdle;
  const idlePromise = new Promise(resolve => { resolveIdle = resolve; });
  const listeners = new Set();

  let settledEarly = false;
  const waitPromise = waitForThreadSettlement({
    accountId: 0,
    sessionId: 'thr-race',
    timeoutMs: 2_000,
    getStatus: () => status,
    isRunning: () => running,
    waitForIdle: () => idlePromise,
    onSessionUpdated: listener => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  }).then(timedOut => {
    settledEarly = true;
    return timedOut;
  });

  // Give event loop a turn: status is still 'idle', but server.isRunning() is true so wait MUST NOT settle yet!
  await new Promise(resolve => setTimeout(resolve, 25));
  assert.equal(settledEarly, false, 'must wait while server.isRunning() is true');

  // Now turn transitions running -> idle and waitForIdle resolves.
  status = 'running';
  for (const fn of listeners) fn({data: {accountId: 0, sessionId: 'thr-race'}});
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(settledEarly, false);

  running = false;
  status = 'idle';
  resolveIdle();
  const timedOut = await waitPromise;
  assert.equal(timedOut, false);

  // Suspension mid-run while running is still true MUST settle immediately so CLI returns exit code 2.
  let suspStatus = 'running';
  const suspListeners = new Set();
  const suspWait = waitForThreadSettlement({
    accountId: 0,
    sessionId: 'thr-susp',
    timeoutMs: 2_000,
    getStatus: () => suspStatus,
    isRunning: () => true,
    onSessionUpdated: listener => {
      suspListeners.add(listener);
      return () => suspListeners.delete(listener);
    },
  });
  suspStatus = 'suspended';
  for (const fn of suspListeners) fn({data: {accountId: 0, sessionId: 'thr-susp'}});
  assert.equal(await suspWait, false, 'suspension settles wait immediately even while run stays open');
});

test('handleMilestoneMcpRequest: validates accountId and defaults omitted accountId via resolver', async () => {
  const hub = createMilestoneHub({accountRoot: () => path.join(tmpRoot, 'mcp-auth-scope')});
  hub.publish({accountId: 7, sessionId: 's-7', kind: 'turn.completed', summary: 'Acct 7 event'});
  const resolver = raw => {
    if (raw === undefined || raw === null || raw === '') return {ok: true, accountId: 7};
    const num = typeof raw === 'number' ? raw : /^\d+$/.test(String(raw)) ? Number(raw) : NaN;
    if (!Number.isSafeInteger(num) || num < 0) return {ok: false, status: 400, message: 'accountId must be a non-negative integer'};
    if (num !== 7) return {ok: false, status: 404, message: 'Account not found'};
    return {ok: true, accountId: num};
  };

  // Omitted accountId defaults to current account (7).
  const okPost = await handleMilestoneMcpRequest(hub, new Request('http://127.0.0.1:21520/mcp/v1/milestones', {
    method: 'POST',
    headers: {'Content-Type': 'application/json'},
    body: JSON.stringify({jsonrpc: '2.0', id: 1, method: 'tools/call', params: {name: 'milestones_latest_cursor', arguments: {}}}),
  }), {resolveAccountId: resolver});
  const okBody = await okPost.json();
  assert.equal(okBody.result.structuredContent.latestCursor, 1);

  // Unknown accountId is rejected on POST tools/call (-32602) and GET SSE (404).
  const badPost = await handleMilestoneMcpRequest(hub, new Request('http://127.0.0.1:21520/mcp/v1/milestones', {
    method: 'POST',
    headers: {'Content-Type': 'application/json'},
    body: JSON.stringify({jsonrpc: '2.0', id: 2, method: 'tools/call', params: {name: 'milestones_latest_cursor', arguments: {accountId: 999}}}),
  }), {resolveAccountId: resolver});
  const badPostBody = await badPost.json();
  assert.equal(badPostBody.error.code, -32602);
  assert.match(badPostBody.error.message, /Account not found/);

  const badGet = await handleMilestoneMcpRequest(hub, new Request('http://127.0.0.1:21520/mcp/v1/milestones?accountId=999'), {resolveAccountId: resolver});
  assert.equal(badGet.status, 404);

  const invalidGet = await handleMilestoneMcpRequest(hub, new Request('http://127.0.0.1:21520/mcp/v1/milestones?accountId=abc'), {resolveAccountId: resolver});
  assert.equal(invalidGet.status, 400);
});
