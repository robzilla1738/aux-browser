// Runs against dist/, which `pnpm test` builds first: the bundle as Node loads it, not the source.
import assert from 'node:assert/strict';
import {readFileSync, statSync} from 'node:fs';
import path from 'node:path';
import {test} from 'node:test';
import {DIST, loadBundle, record as readRecord} from './helpers.mjs';

const record = readRecord(), daemon = await loadBundle();
const state = {version: '1.0.0', pid: 4242, host: '127.0.0.1', port: 21520, ready: true, startedAt: new Date('2026-11-12T15:00:00Z'), runningSessionCount: 0, semaphore: {available: 200, capacity: 200}};

test('the built entry builds a health reply the schema accepts', async () => {
  const health = daemon.buildHealth(state), Health = await daemon.loadHealthSchema();
  assert.deepEqual(health, {...state, service: 'aux-daemon', status: 'idle', startedAt: '2026-11-12T15:00:00.000Z'});
  assert.equal(daemon.buildHealth({...state, runningSessionCount: 2}).status, 'running');
  assert.equal(Health.safeParse(health).success, true);
  assert.equal(Health.safeParse({...health, extra: 1}).success, false);
});

test('a state the contract forbids is refused, not sent', () => {
  assert.throws(() => daemon.buildHealth({...state, pid: 0}));
  assert.throws(() => daemon.buildHealth({...state, port: 70000}));
  assert.throws(() => daemon.buildHealth({...state, semaphore: {available: 201, capacity: 200}}));
});

test('importing the bundle starts nothing', () => {
  assert.deepEqual(daemon.lazyLoads().filter(load => load.name !== 'health-schema'), []);
});

test('the report is a separate chunk the entry loads only when asked', async () => {
  const entry = readFileSync(path.join(DIST, record.entry), 'utf8');
  const chunk = Object.keys(record.files).find(file => /^chunks\/health-report-/.test(file));
  assert.ok(chunk, 'no health-report chunk');
  assert.ok(!entry.includes('running sessions'), 'the report was bundled into the entry');
  assert.match(await daemon.describeHealth(daemon.buildHealth(state)), /^aux-daemon 1\.0\.0 \(pid 4242\) on 127\.0\.0\.1:21520: ready, idle, 0 running sessions/);
});

test('only the shell loads before ready: no schema library, no tRPC, no query layer, no model data', () => {
  const before = record.beforeReady;
  assert.deepEqual(before.packages.map(name => name.replace(/@[^@]+$/, '')).sort(), ['@hono/node-server', 'emittery', 'hono', 'jose']);
  // The patched Hono router adds guards to the shell; the original ledger remains historical.
  assert.ok(before.bytes < 224_000, `${before.bytes} bytes load before ready`);
  for (const file of before.files) assert.ok(record.files[file], `${file} is not in the record`);
  // Each of these is in the bundle, and only in files that load later.
  for (const name of ['zod', '@trpc/server', 'drizzle-orm', '@earendil-works/pi-ai', 'ws']) {
    const files = Object.entries(record.files).filter(([, file]) => file.packages.some(found => found.startsWith(`${name}@`))).map(([file]) => file);
    assert.ok(files.length, `${name} is not in the bundle`);
    assert.deepEqual(files.filter(file => before.files.includes(file)), [], `${name} loads before ready`);
  }
});

test('every file is recorded with its size, its hash and the packages in it', () => {
  // The size on disk is the byte count: reading the whole 20 MB bundle to count it took seconds on a loaded Mac.
  const listed = new Set(record.packages.map(({name, version}) => `${name}@${version}`));
  for (const [file, {bytes, sha256, packages}] of Object.entries(record.files)) {
    assert.equal(statSync(path.join(DIST, file)).size, bytes, file);
    assert.match(sha256, /^[0-9a-f]{64}$/);
    for (const found of packages) assert.ok(listed.has(found), `${found} in ${file} is not in the package list`);
  }
});

test('the libraries keep the ledger versions or recorded security patches, and their notices ship', () => {
  const lock = readFileSync(path.join(DIST, '../pnpm-lock.yaml'), 'utf8'), notices = readFileSync(path.join(DIST, 'THIRD-PARTY-NOTICES.txt'), 'utf8');
  const memory = readFileSync(new URL('../../memory-helper/THIRD-PARTY-NOTICES.txt', import.meta.url), 'utf8').trim();
  assert.ok(memory && notices.includes(memory), 'missing memory search notices');
  const versions = Object.fromEntries(record.packages.map(({name, version}) => [name, version]));
  const ledger = {hono: '4.13.16', '@hono/node-server': '2.1.6', undici: '8.12.2', '@trpc/server': '11.19.0', zod: '4.6.6', 'drizzle-orm': '1.0.0-beta.23-30b8880', '@earendil-works/pi-ai': '0.87.1',
    ws: '8.23.0', jose: '6.2.12', '@anthropic-ai/sdk': '0.124.0', openai: '6.40.0'};
  for (const [name, version] of Object.entries(ledger)) assert.equal(versions[name], version, name);
  for (const {name, version, license} of record.packages) {
    assert.ok(lock.includes(`${name}@${version}`), `${name}@${version} is not in the lockfile`);
    assert.ok(notices.includes(`${name} ${version} (${license})\n\n`), `${name} has no notice`);
  }
});

test('the bundle stays coarsely consolidated without micro-chunk or declaration-stub bloat', () => {
  const names = Object.keys(record.files);
  assert.ok(names.length <= 150, `expected <= 150 bundle files, got ${names.length}`);
  assert.ok(record.beforeReady.files.length <= 10, `expected <= 10 beforeReady files, got ${record.beforeReady.files.length}`);
  assert.deepEqual(names.filter(name => /\.d(?:\.ts)?-|\.LICENSE-/.test(name)), [], 'no declaration or license stub chunks');
  const cursorFiles = Object.entries(record.files)
    .filter(([, file]) => file.packages.some(pkg => pkg.startsWith('@cursor/sdk@')))
    .map(([file]) => file);
  assert.equal(cursorFiles.length, 1, `expected @cursor/sdk in 1 lazy chunk, got ${cursorFiles.join(', ')}`);
  assert.match(cursorFiles[0], /^chunks\/cursor-sdk-/);
  assert.equal(record.beforeReady.files.includes(cursorFiles[0]), false, '@cursor/sdk must not load before ready');
});
