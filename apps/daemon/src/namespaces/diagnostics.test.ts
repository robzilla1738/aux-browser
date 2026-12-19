// Tests for daemon diagnostics namespace: descendant parsing, safe signal guard, trace latency aggregation,
// rolling memory sampling, and real V8 heap snapshot export.
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {mkdir, mkdtemp, rm, stat, writeFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import type {Daemon} from '../daemon.ts';
import {createRuns} from '../runs.ts';
import {createCore} from '../trpc/core.ts';
import {
  create,
  parseDescendantProcesses,
  readRecentLogSpans,
  recordTraceSpan,
  sampleDaemonMemory,
  summarizeTraces,
  writeDaemonHeapSnapshot,
} from './diagnostics.ts';

function fakeDaemon(controlHome: string): Daemon {
  const logger = {debug() {}, info() {}, warn() {}, error() {}, alert() {}, child() { return logger; }, close() {}};
  return {
    config: {controlHome} as Daemon['config'],
    logger,
    startedAt: new Date(Date.now() - 60_000),
    port: 21520,
    ready: true,
    runs: createRuns(8),
    onStop() {},
  } as unknown as Daemon;
}

test('parseDescendantProcesses extracts only transitive descendants of rootPid and omits the ps probe', () => {
  const sample = [
    '  100     1  0.0   1200 01:00 S  /sbin/launchd',
    '  200   100  1.5  51200 00:30 S  /Applications/Aux Daemon',
    '  201   200  2.0  10240 00:10 S  node worker.mjs',
    '  202   201  0.5   4096 00:05 R  python3 helper.py',
    '  203   200  0.0   1024 00:01 R  /bin/ps -ax -o pid=,ppid=,pcpu=,rss=,etime=,state=,command=',
    '  300   100  4.0  80000 02:00 S  /Applications/OtherApp',
  ].join('\n');
  const children = parseDescendantProcesses(sample, 200);
  assert.deepEqual(children.map(c => [c.pid, c.ppid, c.rssBytes, c.canSignal]), [
    [201, 200, 10240 * 1024, true],
    [202, 201, 4096 * 1024, true],
  ]);
});

test('summarizeTraces computes count, error count, p50, p95, max, and avg latency', () => {
  const rows = summarizeTraces([
    {name: 'sessions.get', durationMs: 10, ok: true, at: 1},
    {name: 'sessions.get', durationMs: 20, ok: true, at: 2},
    {name: 'sessions.get', durationMs: 30, ok: true, at: 3},
    {name: 'sessions.get', durationMs: 100, ok: false, at: 4, error: 'timeout'},
    {name: 'code.diff', durationMs: 5, ok: true, at: 5},
  ]);
  assert.equal(rows[0]!.name, 'sessions.get');
  assert.deepEqual(rows[0], {name: 'sessions.get', count: 4, errors: 1, p50Ms: 20, p95Ms: 100, maxMs: 100, avgMs: 40});
  assert.equal(rows[1]!.name, 'code.diff');
});

test('readRecentLogSpans parses JSONL log entries carrying latency fields', async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'aux-diag-log-'));
  try {
    const now = new Date(2026, 11, 8, 12, 0, 0);
    const logsDir = path.join(home, 'logs');
    await mkdir(logsDir, {recursive: true});
    await writeFile(
      path.join(logsDir, 'daemon-2026-12-08.log'),
      [
        JSON.stringify({t: now.toISOString(), lvl: 'info', msg: 'trpc', path: 'sessions.list', durationMs: 18.4}),
        JSON.stringify({t: now.toISOString(), lvl: 'error', msg: 'failed', path: 'code.diff', ms: 240, message: 'git failed'}),
        'not json',
      ].join('\n'),
      'utf8',
    );
    const spans = await readRecentLogSpans(home, now);
    assert.equal(spans.length, 2);
    assert.equal(spans[0]!.name, 'sessions.list');
    assert.equal(spans[1]!.ok, false);
    assert.equal(spans[1]!.error, 'git failed');
  } finally {
    await rm(home, {recursive: true, force: true});
  }
});

test('diagnostics namespace reports live snapshot, safely signals only real descendants, and writes V8 heap snapshots', async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'aux-diag-test-'));
  const sleeper = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], {stdio: 'ignore'});
  try {
    const daemon = fakeDaemon(home);
    const core = createCore(daemon);
    const ns = create(core, daemon);
    const router = core.router({diagnostics: core.router(ns)});
    const caller = core.createCallerFactory(router)({req: undefined, honoCtx: undefined, resHeaders: undefined, clientKind: undefined}) as unknown as {
      diagnostics: {
        snapshot(): Promise<{pid: number; memory: {rss: number}; heapStats: {heapSizeLimit: number}; children: Array<{pid: number}>; traces: {summary: Array<{name: string}>}}>;
        signalChild(input: {pid: number; signal: 'SIGTERM' | 'SIGINT' | 'SIGKILL'}): Promise<{ok: boolean; pid: number; signal: string; alreadyExited: boolean}>;
      };
    };

    recordTraceSpan({name: 'unit.probe', durationMs: 42.5, ok: true});
    const mem = sampleDaemonMemory();
    assert.ok(mem.rss > 0 && mem.heapUsed > 0);

    const snapshot = await caller.diagnostics.snapshot();
    assert.equal(snapshot.pid, process.pid);
    assert.ok(snapshot.memory.rss > 0);
    assert.ok(snapshot.heapStats.heapSizeLimit > 0);
    assert.ok(snapshot.children.some((proc: {pid: number}) => proc.pid === sleeper.pid), 'live child process appears in snapshot');
    assert.ok(snapshot.traces.summary.some((row: {name: string}) => row.name === 'unit.probe'));

    // Refuses signaling non-descendant PID (e.g. parent PID or self).
    await assert.rejects(() => caller.diagnostics.signalChild({pid: process.pid, signal: 'SIGTERM'}), /Cannot signal the daemon/);
    await assert.rejects(() => caller.diagnostics.signalChild({pid: Math.max(2, process.ppid), signal: 'SIGTERM'}), /not a running child/);

    // Safely terminates its own real descendant child.
    const killed = await caller.diagnostics.signalChild({pid: sleeper.pid!, signal: 'SIGTERM'});
    assert.equal(killed.ok, true);
    assert.equal(killed.pid, sleeper.pid);

    // Writes a real V8 heap snapshot to disk with 0600 permissions.
    const dump = await writeDaemonHeapSnapshot(home);
    assert.ok(dump.filename.endsWith('.heapsnapshot'));
    assert.ok(dump.sizeBytes > 10_000);
    const info = await stat(dump.path);
    assert.equal(info.mode & 0o777, 0o600);
  } finally {
    try { sleeper.kill('SIGKILL'); } catch {}
    await rm(home, {recursive: true, force: true});
  }
});
