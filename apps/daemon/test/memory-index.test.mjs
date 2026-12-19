import assert from 'node:assert/strict';
import {mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {after, test} from 'node:test';
import {Writable} from 'node:stream';
import {createHelperProcess} from '../src/memory/helper-process.ts';
import {createMemoryManager, MemorySearchUnavailableError, rerank} from '../src/memory/manager.ts';
import {directLauncher} from '../src/tools/shell.ts';

const release = process.env.AUX_TEST_MEMORY_DISTRIBUTION;
const distribution = release && path.resolve(release, 'memory-distribution');
const seed = release && JSON.parse(readFileSync(path.join(release, 'bundled-seed.json'), 'utf8'));
const executable = distribution && path.join(distribution, seed.groups[1].sourcePrefix, 'aux-memory');
const modelDir = distribution && path.join(distribution, seed.groups[0].sourcePrefix);
const REAL = !distribution && 'set AUX_TEST_MEMORY_DISTRIBUTION to the built release inputs';

const folders = [];
after(() => { for (const folder of folders) rmSync(folder, {recursive: true, force: true}); });
// Foundation may resolve the account's actual cache directory when only HOME is set.
// Keep Core ML caches out of both that directory and the watched Markdown tree.
function isolatedLauncher() {
  const home = mkdtempSync(path.join(os.tmpdir(), 'aux-memory-cache-'));
  folders.push(home);
  mkdirSync(path.join(home, 'Library/Caches'), {recursive: true});
  return (file, args, options) => directLauncher(file, args, {
    ...options, env: {...options.env, CFFIXED_USER_HOME: home, TMPDIR: os.tmpdir()},
  });
}

const memoryFolder = () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'aux-memory-index-'));
  folders.push(dir);
  mkdirSync(path.join(dir, 'episodic'));
  writeFileSync(path.join(dir, 'MEMORY.md'), '# Memory\n\nTomatoes go in after the last frost.\n');
  writeFileSync(path.join(dir, 'garden.md'), '# Garden\n\nThe raised beds get basil beside the tomatoes. Frost cloth is in the shed.\n');
  writeFileSync(path.join(dir, 'episodic/2026-11-10.md'), '# 2026-11-10\n\n- The user said they moved to Milwaukee last week.\n');
  writeFileSync(path.join(dir, 'episodic/context-awareness-2026-11-10.md'), '# Context Awareness 2026-11-10\n\n### 09:00 – 09:10\n\nRead a page about frost dates for tomatoes.\n');
  return dir;
};
const until = async (check, what, tries = 300) => {
  for (let at = 0; at < tries; at++) {
    const value = await check();
    if (value) return value;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  assert.fail(`timed out: ${what}`);
};

test('with no helper set up, the index says why and a search is unavailable', async () => {
  const dir = memoryFolder();
  const manager = createMemoryManager({launcher: directLauncher, memoryDir: () => dir});
  const memory = manager.forAccount(0);
  assert.deepEqual(await memory.getIndexStatus(), {engine: 'local', phase: 'error', indexedChunks: null, processedFiles: null, totalFiles: null,
    error: 'The memory helper is not set up on this Mac.'});
  await memory.startRebuild();
  await assert.rejects(memory.searchMany({queries: ['frost']}), MemorySearchUnavailableError);
  const missing = createMemoryManager({launcher: directLauncher, helper: {executable: '/no/such/aux-memory', modelDir: '/no/model'}, memoryDir: () => dir});
  assert.match((await missing.forAccount(0).getIndexStatus()).error, /memory helper is missing/);
  await manager.close();
});

test('Context Awareness evidence fades with age; a ten-minute window faster than the rest of its page', () => {
  const doc = (pathname, windowFrom) => ({id: 'x', score: 1, text: '', source: {id: 'x', path: pathname, title: '', headings: [], lineStart: 1, ...windowFrom ? {windowFrom} : {}}});
  const now = Date.parse('2026-11-24T12:00:00Z');
  const page = rerank(doc('notes.md'), 'frost', now, now), window = rerank(doc('episodic/context-awareness-2026-11-10.md', '09:00'), 'frost', now, now);
  const thread = rerank(doc('episodic/context-awareness-2026-11-10.md'), 'frost', now, now);
  assert.ok(window < thread && thread < page, `${window} < ${thread} < ${page}`);
  assert.ok(rerank(doc('frost/dates.md'), 'frost dates', now, now) > rerank(doc('notes.md'), 'frost dates', now, now), 'the query\'s words in the path count');
});

test('the helper builds the index, answers searches re-ranked, keeps Context Awareness out when asked, and follows an edit', {skip: REAL, timeout: 180_000}, async () => {
  const dir = memoryFolder(), launched = [], exits = [];
  const launch = isolatedLauncher();
  const launcher = (file, args, options) => {
    const methods = [];
    launched.push({file, args, stdin: options.stdin, methods});
    const child = launch(file, args, options);
    const send = child.stdin.write.bind(child.stdin);
    child.stdin.write = (line, ...rest) => {
      const {method, params} = JSON.parse(line);
      if (method !== 'shutdown' && method !== 'status') methods.push(params?.probe ? 'probe' : method);
      return send(line, ...rest);
    };
    exits.push(child.done);
    return child;
  };
  const manager = createMemoryManager({launcher, helper: {executable, modelDir}, memoryDir: () => dir});
  const memory = manager.forAccount(0);
  try {
    assert.equal((await memory.getIndexStatus()).phase, 'idle', 'nothing indexed yet');
    await memory.startRebuild();
    const ready = await until(async () => { const status = await memory.getIndexStatus(); return status.phase === 'ready' && status; }, 'the index is ready');
    // The file counts are progress: the helper gives them while it indexes, null once it has finished.
    assert.ok(ready.indexedChunks >= 4, JSON.stringify(ready));
    assert.match(ready.updatedAt, /^\d{4}-\d\d-\d\dT/);
    assert.equal(readFileSync(path.join(dir, '.local-memory-activation'), 'utf8'), 'ready');
    // The distribution probes once on a fresh macOS build, in its own process.
    const probed = launched.some(entry => entry.methods.includes('probe'));
    assert.deepEqual(launched.map(entry => entry.methods), probed ? [['accelerator'], ['probe'], ['sync']] : [['accelerator', 'sync']]);
    for (const {file, args, stdin} of launched) assert.deepEqual([file, args[0], stdin], [executable, modelDir, 'pipe']);

    const sample = 'basil in the raised beds';
    const signals = await memory.querySignals(sample, '[s=mini p=0 t=0 a=other l=0]');
    assert.equal(signals.intentProbs.length, 6);
    assert.ok(signals.intentProbs.every(p => p >= 0 && p <= 1));
    assert.ok(Math.abs(signals.intentProbs.reduce((sum, p) => sum + p, 0) - 1) < 1e-5);
    assert.equal(Buffer.from(signals.vectorSq8, 'base64').length, 384);
    assert.deepEqual(await memory.embedBatch([sample]), [{vectorSq8: signals.vectorSq8, scale: signals.scale}]);

    const hits = await memory.searchMany({queries: ['basil in the raised beds'], maxResults: 3});
    assert.equal(path.basename(hits[0].path), 'garden.md');
    assert.ok(hits.every(hit => path.isAbsolute(hit.path) && hit.chunkId && hit.line >= 1 && typeof hit.excerpt === 'string'));
    const withAware = await memory.searchMany({queries: ['frost dates'], maxResults: 10});
    const without = await memory.searchMany({queries: ['frost dates'], maxResults: 10, excludeContextAwareness: true});
    assert.ok(withAware.some(hit => hit.path.includes('context-awareness-')), 'Context Awareness pages are found when allowed');
    assert.ok(!without.some(hit => hit.path.includes('context-awareness-')), 'and left out when not');
    const ranged = await memory.searchMany({queries: ['Milwaukee'], range: {from: '2026-11-11', to: '2026-11-30'}});
    assert.ok(!ranged.some(hit => hit.path.includes('2026-11-10')), 'a day page outside the range is left out');

    writeFileSync(path.join(dir, 'pets.md'), '# Pets\n\nThe cat is called Pickle.\n');
    await until(async () => (await memory.searchMany({queries: ['what is the cat called'], maxResults: 3})).some(hit => hit.path.endsWith('pets.md')), 'the watch synced the new page');

  } finally {
    await manager.close();
  }
  assert.equal(memory.indexing, false);
  assert.deepEqual(await Promise.all(exits), launched.map(() => ({exitCode: 0, signal: null})), 'the real helper accepts shutdown and exits cleanly');
});

test('search reconciles a missed watch event; coalesced folder notifications refresh memory too', {skip: REAL, timeout: 60_000}, async () => {
  const dir = memoryFolder();
  let watcher, notify, at = Date.now();
  const manager = createMemoryManager({launcher: isolatedLauncher(), helper: {executable, modelDir}, memoryDir: () => dir, now: () => at,
    boundary: {sync: work => work(), assertOwner() {}, watcher: open => {
      watcher = open();
      notify = watcher.listeners('change')[0];
      watcher.removeAllListeners('change');
      return watcher;
    }}});
  const memory = manager.forAccount(0);
  try {
    await memory.startRebuild();
    // The accelerator probe retires the initial process. Wait for the rebuild to finish
    // before sampling the index that this test will use to verify watcher recovery.
    await until(() => !memory.indexing, 'the initial index');
    const ready = await memory.getIndexStatus();
    assert.equal(ready.phase, 'ready', ready.error ?? 'expected a ready index');
    writeFileSync(path.join(dir, 'pets.md'), '# Pets\n\nThe cat is called Pickle.\n');
    // The native watcher missed the page completely, as it did under the full gate. The next stale search reconciles it.
    at += 5001;
    assert.ok((await memory.searchMany({queries: ['Pickle'], maxResults: 10})).some(hit => hit.path.endsWith('pets.md')));
    mkdirSync(path.join(dir, 'people'));
    writeFileSync(path.join(dir, 'people/birthday.md'), '# Birthday\n\nPickle was born in February.\n');
    // fs.watch may report a changed directory or no filename, rather than each page inside it.
    notify('rename', null);
    await until(async () => (await memory.getIndexStatus()).indexedChunks > ready.indexedChunks + 1, 'the unnamed directory change');
    assert.ok((await memory.searchMany({queries: ['Pickle birthday'], maxResults: 10})).some(hit => hit.path.endsWith('people/birthday.md')));
  } finally {
    await manager.close();
  }
});

test('a page changed during an index refresh is included by the time the refresh settles', async () => {
  const dir = memoryFolder();
  let notify, release, indexed = 0, finish;
  const helper = {start: (_accountId, io) => ({
    done: new Promise(resolve => { finish = resolve; }),
    close: () => finish({exitCode: 0, signal: null}),
    stdin: new Writable({write(chunk, _encoding, next) {
      const request = JSON.parse(chunk.toString());
      const answer = result => io.onStdout(Buffer.from(`${JSON.stringify({id: request.id, result})}\n`));
      if (request.method === 'sync') {
        const count = readdirSync(dir).filter(name => name.endsWith('.md')).length;
        if (!release) release = () => { indexed = count; answer({}); };
        else { indexed = count; answer({}); }
      } else answer({count: indexed, indexing: false, error: null, processedFiles: null, totalFiles: null});
      next();
    }}),
  })};
  const manager = createMemoryManager({launcher: directLauncher, helper, memoryDir: () => dir,
    boundary: {sync: work => work(), assertOwner() {}, watcher: open => {
      const watcher = open();
      notify = watcher.listeners('change')[0];
      watcher.removeAllListeners('change');
      return watcher;
    }}});
  const memory = manager.forAccount(0);
  try {
    await memory.startRebuild();
    await until(() => release, 'the refresh started');
    writeFileSync(path.join(dir, 'pets.md'), '# Pets\n\nThe cat is called Pickle.\n');
    notify('rename', 'pets.md');
    await new Promise(resolve => setTimeout(resolve, 850));
    release();
    await until(() => !memory.indexing, 'the refresh settled');
    assert.equal((await memory.getIndexStatus()).indexedChunks, 3, 'the new page must not be lost by joining an older refresh');
  } finally {
    release?.();
    await manager.close();
  }
});

/** A fake native helper per start: answers `accelerator` from `known` (a probe makes it `ready`, or ends the helper when
 * `abortProbe`), and `sync` with nothing. `log` records each start's requests, whether it started with every earlier one
 * ended (the native host allows one helper per account), and when it ended. */
const probeHelpers = ({known, abortProbe = false, hangProbe = false}) => {
  const log = [];
  const helper = {start: (_accountId, io) => {
    let finish;
    const entry = {requests: [], ended: false, alone: log.every(earlier => earlier.ended)};
    log.push(entry);
    return {
      done: new Promise(resolve => { finish = result => { entry.ended = true; resolve(result); }; }),
      close: () => finish({exitCode: 0, signal: null}),
      kill: () => finish({exitCode: null, signal: 'SIGTERM'}),
      stdin: new Writable({write(chunk, _encoding, next) {
        const request = JSON.parse(chunk.toString());
        entry.requests.push(request.params.probe ? 'probe' : request.method);
        const answer = result => io.onStdout(Buffer.from(`${JSON.stringify({id: request.id, result})}\n`));
        if (request.method === 'accelerator' && request.params.probe) {
          if (abortProbe) finish({exitCode: null, signal: 'SIGABRT'});
          else if (hangProbe) entry.probing = true;
          else answer({accelerator: known = 'ready'});
        } else if (request.method === 'accelerator') answer({accelerator: known});
        else if (request.method === 'search') answer({docs: [{id: '1', score: 1, text: 'hi', source: {path: 'a.md', lineStart: 1, lineEnd: 1}}]});
        else answer(request.method === 'sync' ? {} : {count: 1, indexing: false, error: null, processedFiles: null, totalFiles: null});
        next();
      }}),
    };
  }};
  return {helper, log};
};

test('before a bulk build on an unproven macOS build, a probe helper of its own loads the accelerator, alone', async () => {
  const dir = memoryFolder();
  const {helper, log} = probeHelpers({known: 'unknown'});
  const manager = createMemoryManager({launcher: directLauncher, helper, memoryDir: () => dir, boundary: {sync: work => work(), assertOwner() {}, watcher: open => open()}});
  const memory = manager.forAccount(0);
  try {
    await memory.startRebuild();
    await until(() => !memory.indexing && log.length === 3, 'the build after the probe');
    assert.deepEqual(log.map(entry => entry.requests), [['accelerator'], ['probe'], ['sync']]);
    assert.ok(log[1].alone && log[2].alone, 'the probe ran with no other helper of the account');
    await memory.startRebuild();
    await until(() => !memory.indexing && log[2].requests.length === 3, 'a second bulk build');
    assert.equal(log.length, 3, 'a proven build is not probed again');
  } finally {
    await manager.close();
  }
});

test('a probe that aborts in Core ML ends only the probe; the bulk build runs on the next helper', async () => {
  const dir = memoryFolder();
  const {helper, log} = probeHelpers({known: 'unknown', abortProbe: true});
  const warnings = [];
  const manager = createMemoryManager({launcher: directLauncher, helper, memoryDir: () => dir, logger: {warn: message => warnings.push(message)},
    boundary: {sync: work => work(), assertOwner() {}, watcher: open => open()}});
  const memory = manager.forAccount(0);
  try {
    await memory.startRebuild();
    await until(() => !memory.indexing && log.length === 3, 'the build after the aborted probe');
    assert.deepEqual(log.map(entry => entry.requests), [['accelerator'], ['probe'], ['sync']]);
    assert.ok(log[2].alone);
    assert.equal((await memory.getIndexStatus()).phase, 'ready');
    assert.ok(warnings.some(message => /probe ended/.test(message)), warnings.join('\n'));
  } finally {
    await manager.close();
  }
});

test('a helper that must stop gets SIGTERM, so a model load in progress can finish; from its files, SIGKILL only after a bound', async () => {
  for (const native of [true, false]) {
    const signals = [];
    let finish;
    const helper = createHelperProcess({start: io => ({
      done: new Promise(resolve => { finish = resolve; }),
      kill: signal => { signals.push(signal); finish({exitCode: null, signal}); },
      ...native ? {close: () => finish({exitCode: 0, signal: null})} : {},
      stdin: new Writable({write(_chunk, _encoding, next) { io.onStdout(Buffer.from('not json\n')); next(); }}),
    })});
    await assert.rejects(helper.request('status', {directory: '/m'}), /not JSON/);
    assert.deepEqual(signals, ['SIGTERM'], native ? 'native' : 'from files');
  }
});

/** A fake helper per start whose end the test decides: SIGTERM is only noted, as a helper finishing a model load would. */
const drainingHelpers = answer => {
  const started = [];
  const start = io => {
    let finish;
    const entry = {signals: [], ended: false, alone: started.every(earlier => earlier.ended), end: () => finish({exitCode: null, signal: 'SIGTERM'}),
      sayRaw: text => io.onStdout(Buffer.from(text)), say: line => io.onStdout(Buffer.from(`${JSON.stringify(line)}\n`))};
    started.push(entry);
    return {
      done: new Promise(resolve => { finish = result => { entry.ended = true; resolve(result); }; }),
      close: () => finish({exitCode: 0, signal: null}),
      kill: signal => entry.signals.push(signal),
      stdin: new Writable({write(chunk, _encoding, next) { answer(JSON.parse(chunk.toString()), line => io.onStdout(Buffer.from(`${JSON.stringify(line)}\n`))); next(); }}),
    };
  };
  return {start, started};
};

test('a stopped helper ends before the next starts, and a close waits for it (one helper per account)', async () => {
  const {start, started} = drainingHelpers((request, write) => {
    if (request.method === 'status') write({id: request.id, result: {count: 0}});
  });
  const helper = createHelperProcess({start, timeoutsMs: {default: 50}});
  await assert.rejects(helper.request('search', {directory: '/m'}), /timed out/);
  assert.deepEqual(started[0].signals, ['SIGTERM']);
  const next = helper.request('status', {directory: '/m'});
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal(started.length, 1, 'a second helper started while the first was still finishing its load');
  started[0].end();
  assert.deepEqual(await next, {count: 0});
  assert.ok(started[1].alone);

  await assert.rejects(helper.request('search', {directory: '/m'}), /timed out/);
  let closed = false;
  const closing = helper.close().then(() => { closed = true; });
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal(closed, false, 'close returned while the stopped helper was still running');
  started[1].end();
  await closing;
});

test('while a model load waits for another helper\'s compile, no request\'s time runs', async () => {
  const {start} = drainingHelpers((request, write) => {
    write({event: 'compile-lock', waiting: true});
    setTimeout(() => write({event: 'compile-lock', waiting: false}), 200);
    setTimeout(() => write({id: request.id, result: {embedded: true}}), 230);
  });
  const helper = createHelperProcess({start, timeoutsMs: {default: 100}});
  assert.deepEqual(await helper.request('embed', {text: 'x'}), {embedded: true});

  const {start: slow} = drainingHelpers((request, write) => setTimeout(() => write({id: request.id, result: {}}), 230));
  await assert.rejects(createHelperProcess({start: slow, timeoutsMs: {default: 100}}).request('embed', {text: 'x'}), /timed out/,
    'the same time with no lock wait');
});

test('a helper that cannot start fails what waits for it, and the next request tries again', async () => {
  let refuse = true;
  const {start: starts} = drainingHelpers((request, write) => write({id: request.id, result: {count: 0}}));
  const helper = createHelperProcess({start: io => {
    if (refuse) throw new Error('AUX_MEMORY_HELPER_UNAVAILABLE');
    return starts(io);
  }});
  await assert.rejects(helper.request('sync', {directory: '/m'}), /AUX_MEMORY_HELPER_UNAVAILABLE/);
  assert.equal(helper.running, false);
  refuse = false;
  assert.deepEqual(await helper.request('status', {directory: '/m'}), {count: 0});

  const dir = memoryFolder();
  const manager = createMemoryManager({launcher: directLauncher, helper: {start: () => { throw new Error('AUX_MEMORY_HELPER_UNAVAILABLE'); }}, memoryDir: () => dir,
    boundary: {sync: work => work(), assertOwner() {}, watcher: open => open()}});
  const memory = manager.forAccount(0);
  try {
    await memory.startRebuild();
    await until(() => !memory.indexing, 'the failed build to settle');
    assert.equal((await memory.getIndexStatus()).phase, 'error');
  } finally {
    await manager.close();
  }
});

test('what a stopped helper says while it drains never reaches the next one', async () => {
  const {start, started} = drainingHelpers((request, write) => {
    if (request.method === 'status') write({id: request.id, result: {count: 0}});
  });
  const helper = createHelperProcess({start, timeoutsMs: {default: 50}});
  await assert.rejects(helper.request('embed', {text: 'x'}), /timed out/);
  started[0].say({event: 'compile-lock', waiting: true});
  started[0].sayRaw('{"id":');
  started[0].end();
  assert.deepEqual(await helper.request('status', {directory: '/m'}), {count: 0}, 'a half line from the old helper broke the first reply');
  const t = Date.now();
  await assert.rejects(helper.request('embed', {text: 'x'}), /timed out/);
  assert.ok(Date.now() - t < 1000, 'the old helper\'s lock wait paused the new one\'s clock');
});

test('a lock wait stops only the clocks of requests that may load a model, and never past the ceiling', async () => {
  const {start} = drainingHelpers((request, write) => {
    if (request.method === 'embed') write({event: 'compile-lock', waiting: true});
  });
  const helper = createHelperProcess({start, timeoutsMs: {default: 100}, lockWaitMs: 300});
  const embedding = helper.request('embed', {text: 'x'}).catch(error => error);
  const t = Date.now();
  await assert.rejects(helper.request('status', {directory: '/m'}), /status timed out/, 'a status sent during the wait got no clock');
  const statusAfter = Date.now() - t;
  assert.ok(statusAfter < 300, `status took ${statusAfter} ms`);
  assert.match(String(await embedding), /timed out/);

  const again = createHelperProcess({start, timeoutsMs: {default: 100}, lockWaitMs: 300});
  const began = Date.now();
  await assert.rejects(again.request('embed', {text: 'x'}), /embed timed out/);
  const took = Date.now() - began;
  assert.ok(took >= 680 && took < 1500, `the ceiling is the request's time plus two of the longest lock waits (${took} ms)`);
});

test('closing an account stops its running accelerator probe', async () => {
  const dir = memoryFolder();
  const {helper, log} = probeHelpers({known: 'unknown', hangProbe: true});
  const manager = createMemoryManager({launcher: directLauncher, helper, memoryDir: () => dir, boundary: {sync: work => work(), assertOwner() {}, watcher: open => open()}});
  const memory = manager.forAccount(0);
  void memory.startRebuild().catch(() => undefined);
  await until(() => log[1]?.probing, 'the probe to start');
  const t = Date.now();
  await manager.close();
  assert.ok(log[1].ended, 'the probe helper still runs');
  assert.ok(Date.now() - t < 10_000);
});

test('a sync whose two graph loads each wait for the compile lock still has time to answer', async () => {
  const {start} = drainingHelpers((request, write) => {
    write({event: 'compile-lock', waiting: true});
    setTimeout(() => write({event: 'compile-lock', waiting: false}), 150);
    setTimeout(() => write({event: 'compile-lock', waiting: true}), 170);
    setTimeout(() => write({event: 'compile-lock', waiting: false}), 320);
    setTimeout(() => write({id: request.id, result: {count: 1}}), 340);
  });
  const helper = createHelperProcess({start, timeoutsMs: {sync: 100}, lockWaitMs: 160});
  assert.deepEqual(await helper.request('sync', {directory: '/m', rebuild: true}), {count: 1}, 'two waits ran past a ceiling of one');
});

test('searchMany after proveAccelerator replaces the helper uses the new helper and never respawns the retired one', async () => {
  const dir = memoryFolder();
  const {helper, log} = probeHelpers({known: 'unknown'});
  const manager = createMemoryManager({launcher: directLauncher, helper, memoryDir: () => dir, boundary: {sync: work => work(), assertOwner() {}, watcher: open => open()}});
  try {
    const memory = manager.forAccount(0);
    const hits = await memory.searchMany({queries: ['hello'], maxResults: 3});
    assert.equal(hits.length, 1);
    const searchHelpers = log.filter(entry => entry.requests.includes('search'));
    assert.equal(searchHelpers.length, 1, 'search ran on the active replacement helper');
    assert.equal(log[0].requests.includes('search'), false, 'retired pre-probe helper was not reused for search');
  } finally {
    await manager.close();
  }
});

test('a watcher notification during an owner transition cannot escape the timer or restart a closed helper', async () => {
  const dir = memoryFolder(), {helper, log} = probeHelpers({known: 'ready'});
  let notify, available = false;
  const manager = createMemoryManager({launcher: directLauncher, memoryDir: () => dir,
    helper: {start(...args) {
      if (!available) throw Error('Native registered account memory owner is unavailable');
      return helper.start(...args);
    }},
    boundary: {sync: work => work(), assertOwner() {}, watcher: open => {
      const watcher = open();
      notify = watcher.listeners('change')[0];
      watcher.removeAllListeners('change');
      return watcher;
    }}});
  try {
    const memory = manager.forAccount(0);
    await memory.startRebuild();
    await until(() => !memory.indexing, 'first attempt ended');
    assert.equal((await memory.getIndexStatus()).phase, 'error');
    notify('change', 'garden.md');
    await new Promise(resolve => setTimeout(resolve, 850));
    available = true;
    await memory.startRebuild();
    await until(() => !memory.indexing, 'helper available');
    assert.equal((await memory.getIndexStatus()).phase, 'ready');
    await manager.close();
    notify('change', 'garden.md');
    await new Promise(resolve => setTimeout(resolve, 850));
    assert.equal(log.length, 1);
    assert.ok(log[0].ended);
  } finally {
    await manager.close();
  }
});
