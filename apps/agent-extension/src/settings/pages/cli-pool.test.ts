// CLI process pool: telling an older daemon apart, the summary, each process's line and the recycle toast.
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {formatBytes, formatUptime, isPoolStatus, processLine, recycleToast, summaryLine, type PoolProcess, type PoolStatus} from './cli-pool.ts';

const process = (more: Partial<PoolProcess> = {}): PoolProcess => ({pid: 4242, provider: 'claude-code', cliId: 'claude', driver: 'claude-code', kind: 'warm', sessionId: null, cwd: null, model: null, effort: null,
  state: 'idle', startedAt: 0, uptimeMs: 754_000, mcpStatus: 'connected', rssBytes: 88_080_384, ...more});
const status = (summary: Partial<PoolStatus['summary']> = {}): PoolStatus => ({processes: [process()], summary: {total: 1, busy: 0, idle: 1, totalRssBytes: 88_080_384, ...summary}});

test('only the pool’s own shape counts as a pool', () => {
  assert.equal(isPoolStatus(status()), true);
  assert.deepEqual([null, undefined, {}, {processes: []}, {processes: {}, summary: {total: 0}}, {processes: [], summary: {}}].map(isPoolStatus), [false, false, false, false, false, false]);
});

test('sizes and uptimes read short', () => {
  assert.deepEqual([formatBytes(null), formatBytes(0), formatBytes(512_000), formatBytes(88_080_384), formatBytes(1_288_490_189)], ['', '', '500 KB', '84 MB', '1.2 GB']);
  assert.deepEqual([formatUptime(9_000), formatUptime(754_000), formatUptime(3_600_000), formatUptime(4_380_000), formatUptime(93_600_000)], ['9s', '12m', '1h', '1h 13m', '1d 2h']);
});

test('the summary, empty or not', () => {
  assert.equal(summaryLine(status({total: 3, busy: 1, idle: 2, totalRssBytes: 612_368_384})), '3 running · 2 idle · 584 MB');
  assert.equal(summaryLine(status({total: 1, totalRssBytes: 0})), '1 running · 1 idle');
  assert.equal(summaryLine({processes: [], summary: {total: 0, busy: 0, idle: 0, totalRssBytes: 0}}), 'No warm CLI processes running');
});

test('a process’s line names its kind, state, uptime, memory, MCP and where it works', () => {
  assert.equal(processLine(process()), 'Warm process · PID 4242 · Idle · up 12m · 84 MB · MCP connected');
  assert.equal(processLine(process({kind: 'opencode-server', state: 'busy', rssBytes: null, mcpStatus: '', model: 'gpt-6', cwd: '/Users/me/atlas'})), 'OpenCode server · PID 4242 · Busy · up 12m · gpt-6 · /Users/me/atlas');
  assert.equal(processLine(process({state: 'starting'})).split(' · ')[2], 'starting');
});

test('the toast after recycling', () => {
  assert.deepEqual([recycleToast({recycled: 1, pids: [1]}).title, recycleToast({recycled: 3, pids: [1, 2, 3]}).title, recycleToast({recycled: 0, pids: []}).title],
    ['Recycled 1 CLI process.', 'Recycled 3 CLI processes.', 'No CLI processes to recycle.']);
});
