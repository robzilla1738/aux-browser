import assert from 'node:assert/strict';
import {test} from 'node:test';
import {existsSync, mkdtempSync, readFileSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {ACCOUNT_STEPS, accountBootstrap} from '../src/startup/accounts.ts';
import {registerCoreAccountSteps, STARTER_MEMORY_PAGES} from '../src/startup/core-steps.ts';
import {STARTER_PAGE_TEXTS} from '../src/memory/starter-pages.ts';

const fakeDaemon = (versionFound = 0) => {
  const lines = [], migrated = [];
  return {lines, migrated, daemon: {data: {migrate: id => (migrated.push(id), versionFound)}, logger: {warn: (message, details) => lines.push([message, details.accountId])}}};
};

test('every step runs in the spec\'s order, once per incarnation, and callers share a run', async () => {
  const {daemon, migrated} = fakeDaemon(12), order = [];
  const bootstrap = accountBootstrap(daemon);
  assert.equal(accountBootstrap(daemon), bootstrap, 'one per daemon');
  for (const name of ACCOUNT_STEPS) if (name !== 'migrate') bootstrap.step(name, async (account, context) => { order.push([name, context.versionFound]); });
  assert.throws(() => bootstrap.step('channels', () => {}), /already has an owner/);
  const account = {id: 0, createdAt: 1};
  await Promise.all([bootstrap.ensure(account), bootstrap.ensure(account)]);
  await bootstrap.ensure(account);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(migrated, [0]);
  assert.deepEqual(order.map(([name]) => name).sort(), ACCOUNT_STEPS.filter(name => name !== 'migrate').sort());
  assert.deepEqual(order.filter(([name]) => !['currentUser', 'memoryBackfill'].includes(name)).map(([name]) => name),
    ['syncHygiene', 'folders', 'routineConversion', 'builtinSkills', 'recover', 'channels', 'syncReconcile']);
  assert.ok(order.filter(([name]) => name !== 'syncHygiene').every(([, version]) => version === 12), 'later steps see the version found');
  await bootstrap.ensure({id: 0, createdAt: 2});
  assert.deepEqual(migrated, [0, 0], 'a recreated account starts again');
});

test('the routine conversion retries retained rows after the schema upgrade; it and the channels only warn, others fail the run, which the next caller tries again', async () => {
  for (const [version, runs] of [[0, true], [18, true], [19, true], [20, true]]) {
    const {daemon} = fakeDaemon(version);
    let ran = false;
    accountBootstrap(daemon).step('routineConversion', () => { ran = true; });
    await accountBootstrap(daemon).ensure({id: 0, createdAt: 1});
    assert.equal(ran, runs, `version ${version}`);
  }
  const {daemon, lines} = fakeDaemon(5), bootstrap = accountBootstrap(daemon);
  let tries = 0;
  bootstrap.step('routineConversion', () => { throw new Error('bad row'); });
  bootstrap.step('channels', () => { throw new Error('no network'); });
  bootstrap.step('recover', () => { if (!tries++) throw new Error('locked'); });
  await assert.rejects(bootstrap.ensure({id: 3, createdAt: 1}), /locked/);
  await bootstrap.ensure({id: 3, createdAt: 1});
  assert.equal(tries, 2);
  assert.deepEqual(lines.map(([message]) => message), ['account start-up: routineConversion failed', 'account start-up: routineConversion failed', 'account start-up: channels failed']);
});

test('forget waits for a run in flight, runs the forget work, and the next ensure starts again', async () => {
  const {daemon, migrated} = fakeDaemon(), bootstrap = accountBootstrap(daemon), events = [];
  let release;
  bootstrap.step('folders', () => new Promise(resolve => { release = resolve; }));
  bootstrap.onForget('backfill', id => events.push(`forgot ${id}`));
  const running = bootstrap.ensure({id: 1, createdAt: 1});
  await new Promise(resolve => setImmediate(resolve));
  const forgetting = bootstrap.forget(1).then(() => events.push('forget done'));
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(events, [], 'waits for the run');
  release();
  await running;
  await forgetting;
  assert.deepEqual(events, ['forgot 1', 'forget done']);
  const again = bootstrap.ensure({id: 1, createdAt: 1});
  await new Promise(resolve => setImmediate(resolve));
  release();
  await again;
  assert.deepEqual(migrated, [1, 1]);
});

test('start-up names every starter memory page, writes the missing ones with their text, and leaves the person\'s alone', async () => {
  assert.deepEqual([...STARTER_MEMORY_PAGES].sort(), Object.keys(STARTER_PAGE_TEXTS).sort());
  const home = mkdtempSync(path.join(tmpdir(), 'aux-starter-pages-')), steps = new Map();
  const task = path.join(home, 'task', 'u', '0'), control = path.join(home, 'control', 'u', '0');
  const daemon = {config: {controlHome: path.join(home, 'control'), taskHome: path.join(home, 'task')}, ready: false,
    boundary: {sync: work => work(), assertOwner: () => {}, registerProducerStop: () => {}},
    data: {paths: {accountRoot: () => control, accountTaskRoot: () => task}, migrate: () => 0}, logger: {warn: () => {}, info: () => {}}};
  const bootstrap = accountBootstrap(daemon), step = bootstrap.step.bind(bootstrap);
  bootstrap.step = (name, run) => (steps.set(name, run), name === 'folders' ? step(name, run) : undefined);
  registerCoreAccountSteps(daemon, {bindings: async () => ({})});
  await steps.get('folders')({id: 0});
  for (const page of STARTER_MEMORY_PAGES) assert.equal(readFileSync(path.join(task, 'memory', page), 'utf8'), STARTER_PAGE_TEXTS[page], page);
  writeFileSync(path.join(task, 'memory', 'USER.md'), 'Mine.');
  await steps.get('folders')({id: 0});
  assert.equal(readFileSync(path.join(task, 'memory', 'USER.md'), 'utf8'), 'Mine.');
  assert.ok(existsSync(path.join(task, 'AGENTS.md')));
});
