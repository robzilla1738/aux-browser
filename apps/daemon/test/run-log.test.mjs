// The per-launch run log (src/startup/run-log.ts): one file per launch in the start-up log's folder, the ready timings and
// each shutdown stage with the time since the shutdown began, the last 32 kept. Outside Aux with no folder named, none.
import assert from 'node:assert/strict';
import {mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync, mkdirSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {after, test} from 'node:test';

const {openRunLog, KEPT_RUNS} = await import(new URL('../src/startup/run-log.ts', import.meta.url).href);
const folder = mkdtempSync(path.join(os.tmpdir(), 'aux-run-log-')), runs = path.join(folder, 'daemon-runs');
const saved = {dir: process.env.AUX_STARTUP_LOG_DIR, linked: process._linkedBinding};
after(() => {
  rmSync(folder, {recursive: true, force: true});
  if (saved.dir === undefined) delete process.env.AUX_STARTUP_LOG_DIR;
  else process.env.AUX_STARTUP_LOG_DIR = saved.dir;
  process._linkedBinding = saved.linked;
});

test('a launch writes its ready timings and each shutdown stage with the time since the shutdown began', async () => {
  process.env.AUX_STARTUP_LOG_DIR = folder;
  const stage = openRunLog({listeningMs: 1827, readyMs: 1976});
  stage('daemon.start');
  await new Promise(resolve => setTimeout(resolve, 30));
  stage('broker.settled');
  const [name] = readdirSync(runs);
  assert.match(name, new RegExp(`^\\d{4}-\\d{2}-\\d{2}T[\\d-]+Z-${process.pid}\\.log$`));
  const lines = readFileSync(path.join(runs, name), 'utf8').trim().split('\n').map(line => line.replace(/^\S+ /, ''));
  assert.equal(lines[0], `ready pid=${process.pid} listeningMs=1827 readyMs=1976`);
  assert.equal(lines[1], '+0ms daemon.start');
  assert.match(lines[2], /^\+(\d+)ms broker\.settled$/);
  assert.ok(Number(/\+(\d+)ms/.exec(lines[2])[1]) >= 25);
  assert.equal(statSync(path.join(runs, name)).mode & 0o777, 0o600);
});

test('the last 32 launches are kept, and nothing else in the folder is touched', () => {
  rmSync(runs, {recursive: true, force: true});
  mkdirSync(runs);
  const old = Array.from({length: KEPT_RUNS + 2}, (_, i) =>
    new Date(Date.UTC(2026, 8, 1 + i, 10)).toISOString().replace(/[:.]/g, '-') + '-' + i + '.log');
  for (const name of old) writeFileSync(path.join(runs, name), 'old\n');
  writeFileSync(path.join(runs, 'notes.txt'), 'kept');
  let tick = 0;
  openRunLog({listeningMs: 1, readyMs: 2}, () => new Date(Date.UTC(2026, 10, 15, 0, 0, tick++)));
  const left = readdirSync(runs).sort();
  assert.equal(left.filter(name => name.endsWith('.log')).length, KEPT_RUNS);
  assert.deepEqual(left, [...old.slice(3), `2026-11-15T00-00-00-000Z-${process.pid}.log`, 'notes.txt']);
});

test('outside Aux with no folder named, there is no run log', () => {
  delete process.env.AUX_STARTUP_LOG_DIR;
  process._linkedBinding = undefined;
  assert.equal(openRunLog({listeningMs: 1, readyMs: 2}), undefined);
});

test('a 60-line shutdown log writes every line synchronously via one FD, auto-closes on daemon.exit, and reopens cleanly if written again', () => {
  rmSync(runs, {recursive: true, force: true});
  process.env.AUX_STARTUP_LOG_DIR = folder;
  const stage = openRunLog({listeningMs: 100, readyMs: 150});
  assert.ok(stage);
  for (let index = 0; index < 58; index++) stage(`stage.${index}`);
  stage('daemon.exit');
  const [name] = readdirSync(runs);
  const file = path.join(runs, name);
  const beforeReopen = readFileSync(file, 'utf8').trim().split('\n');
  assert.equal(beforeReopen.length, 60);
  assert.match(beforeReopen[0], /ready pid=\d+ listeningMs=100 readyMs=150$/);
  assert.match(beforeReopen[58], /\+\d+ms stage\.57$/);
  assert.match(beforeReopen[59], /\+\d+ms daemon\.exit$/);
  // Explicit close() is idempotent and a post-close stage reopens cleanly instead of dropping lines.
  stage.close();
  stage('after.close');
  stage.close();
  const afterReopen = readFileSync(file, 'utf8').trim().split('\n');
  assert.equal(afterReopen.length, 61);
  assert.match(afterReopen[60], /\+\d+ms after\.close$/);
});

test('progress stays bounded, with its own clock and no writes after shutdown', () => {
  process.env.AUX_STARTUP_LOG_DIR = folder;
  const log = openRunLog({listeningMs: 9, readyMs: 11}, () => new Date('2026-12-12T13:14:15Z'));
  log.progress('refresh.begin');
  for (let i = 0; i < 600; i++) log.progress('refresh.request');
  log('daemon.start');
  log.progress('refresh.error');
  log.close();
  const text = readFileSync(path.join(runs, `2026-12-12T13-14-15-000Z-${process.pid}.log`), 'utf8');
  assert.match(text, /progress refresh.begin uptimeMs=\d+/);
  assert.equal(text.match(/progress /g).length, 512);
  assert.match(text, /\+0ms daemon.start\n$/);
});
