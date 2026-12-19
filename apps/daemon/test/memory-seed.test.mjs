// Exercise the memory seeder with a synthetic distribution and, when provided, the built release inputs.
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {chmodSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync, writeSync, closeSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {after, test} from 'node:test';
import {checkRecord, seedBundledMemory, seededHelper} from '../src/memory/seed.ts';

const sha = data => createHash('sha256').update(data).digest('hex');
const folders = [];
after(() => { for (const folder of folders) rmSync(folder, {recursive: true, force: true}); });
const temp = () => { const dir = mkdtempSync(path.join(os.tmpdir(), 'aux-seed-')); folders.push(dir); chmodSync(dir, 0o700); return dir; };

/** A distribution of two groups and its record, as assembly writes them. */
function distribution(extraModels = {}) {
  const source = temp(), files = {models: {'model.json': '{"id":"m"}', 'model-512.mlmodelc/': null, 'model-512.mlmodelc/weight.bin': 'weights', ...extraModels},
    'memory-runtimes': {'aux-memory': '#!/bin/sh\n', 'runtime.json': '{"executable":"aux-memory"}'}};
  const generations = {models: '6e23b637-b0d3-47c0-b9ed-d8edc42da9fc', 'memory-runtimes': 'a3a6ff12-1456-5e80-b189-99e80e3125da'};
  const descriptor = {models: 'model.json', 'memory-runtimes': 'runtime.json'}, entries = [], groups = [];
  const filePin = (relative, text, mode) => ({path: relative, type: 'file', mode, size: Buffer.byteLength(text), sha256: sha(text)});
  for (const kind of ['models', 'memory-runtimes']) {
    const key = sha(files[kind][descriptor[kind]]), prefix = `${kind}/${key}/${generations[kind]}`, pins = [];
    for (const [relative, text] of Object.entries(files[kind])) {
      const at = path.join(source, prefix, relative);
      if (text === null) { mkdirSync(at, {recursive: true, mode: 0o755}); pins.push({path: relative.slice(0, -1), type: 'directory', mode: 448}); continue; }
      mkdirSync(path.dirname(at), {recursive: true, mode: 0o755});
      const mode = relative === 'aux-memory' ? 0o700 : 0o600;
      writeFileSync(at, text, {mode});
      chmodSync(at, mode === 0o700 ? 0o755 : 0o644);
      pins.push(filePin(relative, text, mode));
    }
    writeFileSync(path.join(source, kind, key, 'CURRENT'), `${generations[kind]}\n`, {mode: 0o644});
    entries.push({path: kind, type: 'directory', mode: 448}, {path: `${kind}/${key}`, type: 'directory', mode: 448}, filePin(`${kind}/${key}/CURRENT`, `${generations[kind]}\n`, 0o600));
    groups.push({kind, key, generation: generations[kind], sourcePrefix: prefix, descriptor: descriptor[kind], files: pins});
  }
  chmodSync(source, 0o755);
  const catalog = '{"format":"aux.bundled-memory-catalog.v1"}';
  writeFileSync(path.join(source, 'memory-catalog.json'), catalog, {mode: 0o644});
  return {source, record: {format: 'aux.bundled-memory-seed.v2', catalogSha256: sha(catalog), target: 'darwin-arm64', groups, entries: [filePin('memory-catalog.json', catalog, 0o600), ...entries]}};
}

test('a fresh home: both groups published and the helper found; a second run keeps them', async () => {
  const {source, record} = distribution(), home = temp();
  assert.deepEqual(await seedBundledMemory({source, home, record}), {format: 'aux.memory-seed.result.v2', published: ['models', 'memory-runtimes'], retained: [], authorityGranted: false});
  const helper = await seededHelper(home, record);
  assert.equal(readFileSync(helper.executable, 'utf8'), '#!/bin/sh\n');
  assert.equal(statSync(helper.executable).mode & 0o777, 0o700);
  const weights = path.join(helper.modelDir, 'model-512.mlmodelc/weight.bin');
  assert.equal(readFileSync(weights, 'utf8'), 'weights');
  assert.equal(statSync(weights).mode & 0o777, 0o600);
  const runtimeHome = path.dirname(helper.executable), groupHome = path.dirname(runtimeHome);
  assert.deepEqual(readdirSync(groupHome).sort(), ['CURRENT', path.basename(runtimeHome)].sort(), 'no temporary names left');
  assert.equal(readFileSync(path.join(groupHome, 'CURRENT'), 'utf8'), path.basename(runtimeHome));
  assert.deepEqual(await seedBundledMemory({source, home, record}), {format: 'aux.memory-seed.result.v2', published: [], retained: ['models', 'memory-runtimes'], authorityGranted: false});
});

test('a kept generation that no longer matches is replaced by a new one, and the old one is left as it was', async () => {
  const {source, record} = distribution(), home = temp();
  await seedBundledMemory({source, home, record});
  const before = await seededHelper(home, record);
  writeFileSync(path.join(before.modelDir, 'model.json'), '{"id":"tampered"}');
  const result = await seedBundledMemory({source, home, record});
  assert.deepEqual([result.published, result.retained], [['models'], ['memory-runtimes']]);
  const now = await seededHelper(home, record);
  assert.notEqual(now.modelDir, before.modelDir);
  assert.equal(readFileSync(path.join(before.modelDir, 'model.json'), 'utf8'), '{"id":"tampered"}', 'a published generation is never touched again');
});

test('refusals: the record\'s shape, nested roots, an unsafe home, and every integrity rule; nothing written', async () => {
  const {source, record} = distribution(), home = temp();
  assert.throws(() => checkRecord({...record, extra: 1}), /Exact versioned memory seed required/);
  assert.throws(() => checkRecord({...record, groups: [...record.groups].reverse()}), /Exact versioned memory seed required/);
  await assert.rejects(seedBundledMemory({source, home: path.join(source, 'home'), record}), {code: 'AUX_MEMORY_UNSAFE', message: 'Fixed disjoint memory source/native home required'});
  const loose = temp();
  chmodSync(loose, 0o755);
  await assert.rejects(seedBundledMemory({source, home: loose, record}), {code: 'AUX_MEMORY_UNSAFE'});
  await assert.rejects(seedBundledMemory({source, home, record: {...record, catalogSha256: sha('another')}}), {code: 'AUX_MEMORY_INTEGRITY', message: 'Bundled catalog differs'});
  const weights = path.join(source, record.groups[0].sourcePrefix, 'model-512.mlmodelc/weight.bin');
  writeFileSync(weights, 'weightz');
  await assert.rejects(seedBundledMemory({source, home, record}), {code: 'AUX_MEMORY_INTEGRITY'});
  writeFileSync(weights, 'weights');
  chmodSync(weights, 0o666);
  await assert.rejects(seedBundledMemory({source, home, record}), {code: 'AUX_MEMORY_UNSAFE'});
  assert.deepEqual(readdirSync(home), [], 'nothing written before the source checks out');
});

test('a stopped seed (or a lost owner) stops before its next file step and leaves no temporary names', async () => {
  const {source, record} = distribution(), home = temp();
  let steps = 0;
  const check = () => { if (++steps > 12) throw Object.assign(new Error('stopped'), {code: 'AUX_MEMORY_SEED_STOPPED'}); };
  await assert.rejects(seedBundledMemory({source, home, record, check}), {code: 'AUX_MEMORY_SEED_STOPPED'});
  for (const kind of ['models', 'memory-runtimes']) for (const key of existsSync(path.join(home, kind)) ? readdirSync(path.join(home, kind)) : [])
    assert.ok(!readdirSync(path.join(home, kind, key)).some(name => name.startsWith('.')), 'no staging or pointer left');
});

const release = process.env.AUX_TEST_MEMORY_DISTRIBUTION;
test('the built release distribution seeds a fresh home', {skip: !release}, async () => {
  const source = path.resolve(release, 'memory-distribution');
  const record = JSON.parse(readFileSync(path.join(release, 'bundled-seed.json'), 'utf8'));
  const home = temp();
  const result = await seedBundledMemory({source, home, record});
  assert.deepEqual(result.published, ['models', 'memory-runtimes']);
  const helper = await seededHelper(home, record);
  assert.ok(existsSync(helper.executable) && existsSync(path.join(helper.modelDir, 'model.json')));
});

test('the starter: once per process, the index waits ("preparing") until it is done, and a stop ends it cleanly', async () => {
  const {prepareBundledMemory, seededMemoryHelper} = await import('../src/memory/prepare.ts');
  const {createWriteBoundary} = await import('../src/boundary.ts');
  const {source, record} = distribution(), taskHome = temp(), lines = [];
  const daemon = {config: {controlHome: temp(), taskHome}, boundary: createWriteBoundary(), logger: {info: (message, details) => lines.push([message, details]), error: (message, details) => lines.push([message, details])}};
  assert.equal(seededMemoryHelper(daemon), undefined, 'nothing seeded, nothing to wait for');
  const run = prepareBundledMemory(daemon, {source, record});
  assert.equal(prepareBundledMemory(daemon, {source, record}), run, 'a second call shares the run');
  assert.equal(seededMemoryHelper(daemon), 'preparing');
  const files = await run;
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(seededMemoryHelper(daemon), files);
  assert.ok(existsSync(files.executable));
  assert.deepEqual(lines[0], ['[Memory] bundled memory seeded', {published: ['models', 'memory-runtimes'], retained: []}]);
  daemon.config.taskHome = temp();
  await assert.rejects(prepareBundledMemory(daemon, {source, record}), /Aux memory seed generation changed/);

  const other = {...daemon, config: {controlHome: temp(), taskHome: temp()}, boundary: createWriteBoundary()};
  const stopping = prepareBundledMemory(other, {source, record});
  await other.boundary.beginShutdown(); // resolves: a stopped seed is not unknown work
  await assert.rejects(stopping, {code: 'AUX_MEMORY_SEED_STOPPED'});
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(seededMemoryHelper(other), {error: 'Memory is unavailable: the bundled memory could not be prepared (The memory seed was stopped).'}, 'a seed that did not finish leaves no helper, and says why');
});

test('the index reads the seeded helper when asked: "preparing" while the seed runs', async () => {
  const {createMemoryManager} = await import('../src/memory/manager.ts');
  let files = 'preparing';
  const memory = createMemoryManager({launcher: () => { throw new Error('not started'); }, helper: () => files, memoryDir: () => temp()}).forAccount(0);
  assert.equal((await memory.getIndexStatus()).phase, 'preparing');
  files = undefined;
  assert.equal((await memory.getIndexStatus()).error, 'The memory helper is not set up on this Mac.');
});

test('the gate: a memory call made while the seed is expected or preparing waits, then gets the right answer', async () => {
  const {prepareBundledMemory, memorySeedSettled, seededMemoryHelper} = await import('../src/memory/prepare.ts');
  const {createWriteBoundary} = await import('../src/boundary.ts');
  const {createMemoryManager} = await import('../src/memory/manager.ts');
  const {source, record} = distribution(), taskHome = temp();
  const daemon = {config: {controlHome: temp(), taskHome}, boundary: createWriteBoundary(), logger: {info() {}, error() {}}};
  const index = createMemoryManager({launcher: () => { throw new Error('not started'); }, helper: () => seededMemoryHelper(daemon, true), memoryDir: () => temp()}).forAccount(0);
  // Inside Aux the seed's starter runs just after ready: a call before it begins waits for it.
  let answered;
  const call = memorySeedSettled(daemon, true).then(async () => { answered = (await seededMemoryHelper(daemon, true)); });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(answered, undefined, 'still waiting: no seed has begun');
  assert.equal((await index.getIndexStatus()).phase, 'preparing');
  const files = await prepareBundledMemory(daemon, {source, record, startupLog: () => {}});
  await call;
  assert.deepEqual(answered, files, 'then the right answer: the seeded helper');
  assert.equal(readFileSync(files.executable, 'utf8'), '#!/bin/sh\n');
  await memorySeedSettled(daemon, true);
});

test('a failed seed: every memory call is refused with its cause, the index says so, and the start-up log has a line', async () => {
  const {prepareBundledMemory, memorySeedSettled, seededMemoryHelper} = await import('../src/memory/prepare.ts');
  const {createWriteBoundary} = await import('../src/boundary.ts');
  const {createMemoryManager} = await import('../src/memory/manager.ts');
  const {source, record} = distribution(), logged = [], startup = [];
  const daemon = {config: {controlHome: temp(), taskHome: temp()}, boundary: createWriteBoundary(), logger: {info() {}, error: message => logged.push(message)}};
  await assert.rejects(prepareBundledMemory(daemon, {source, record: {...record, catalogSha256: 'f'.repeat(64)}, startupLog: line => startup.push(line)}), {message: 'Bundled catalog differs'});
  await new Promise(resolve => setImmediate(resolve));
  await assert.rejects(memorySeedSettled(daemon, true), {name: 'MemorySearchUnavailableError', message: 'Memory is unavailable: the bundled memory could not be prepared (Bundled catalog differs).'});
  assert.deepEqual(startup, ['memory seed failed: Bundled catalog differs']);
  assert.deepEqual(logged, ['[Memory] the bundled memory could not be seeded']);
  const index = createMemoryManager({launcher: () => { throw new Error('not started'); }, helper: () => seededMemoryHelper(daemon, true), memoryDir: () => temp()}).forAccount(0);
  assert.match((await index.getIndexStatus()).error, /could not be prepared \(Bundled catalog differs\)/);
  await memorySeedSettled({config: {}}, false);
  // The bundle not matching its record is refused before anything is written: a known end, so quitting is not held.
  await daemon.boundary.beginShutdown();
});

test('streaming seed and warm verify handle multi-MB + 0-byte payloads, detect 1-byte tampering at start/middle/end, and bound peak RSS', async () => {
  const blob = Buffer.alloc(8 * 1024 * 1024 + 137);
  for (let i = 0; i < blob.length; i += 4096) blob[i] = (i * 31) & 0xff;
  const {source, record} = distribution({'model-512.mlmodelc/empty.bin': Buffer.alloc(0), 'model-512.mlmodelc/blob.bin': blob}), home = temp();
  assert.deepEqual((await seedBundledMemory({source, home, record})).published, ['models', 'memory-runtimes']);
  const first = await seededHelper(home, record);
  assert.equal(statSync(path.join(first.modelDir, 'model-512.mlmodelc/empty.bin')).size, 0);
  assert.equal(sha(readFileSync(path.join(first.modelDir, 'model-512.mlmodelc/blob.bin'))), sha(blob));
  assert.deepEqual((await seedBundledMemory({source, home, record})).retained, ['models', 'memory-runtimes']);

  // Flip 1 byte at start, middle chunk, and last byte: each warm verify detects it and publishes a fresh generation.
  let currentDir = first.modelDir;
  for (const offset of [0, 4 * 1024 * 1024 + 17, blob.length - 1]) {
    const target = path.join(currentDir, 'model-512.mlmodelc/blob.bin');
    const fd = openSync(target, 'r+');
    try { writeSync(fd, Buffer.from([(blob[offset] ^ 0xff) & 0xff]), 0, 1, offset); } finally { closeSync(fd); }
    const replaced = await seedBundledMemory({source, home, record});
    assert.deepEqual([replaced.published, replaced.retained], [['models'], ['memory-runtimes']], `tamper at offset ${offset} detected`);
    const next = await seededHelper(home, record);
    assert.notEqual(next.modelDir, currentDir);
    currentDir = next.modelDir;
  }

  // Flip 1 byte in the middle of the source file: fresh seed rejects with AUX_MEMORY_INTEGRITY and nothingWritten.
  const srcBlob = path.join(source, record.groups[0].sourcePrefix, 'model-512.mlmodelc/blob.bin');
  const srcFd = openSync(srcBlob, 'r+');
  try { writeSync(srcFd, Buffer.from([(blob[4 * 1024 * 1024 + 3] ^ 0xff) & 0xff]), 0, 1, 4 * 1024 * 1024 + 3); } finally { closeSync(srcFd); }
  const cleanHome = temp();
  await assert.rejects(seedBundledMemory({source, home: cleanHome, record}), {code: 'AUX_MEMORY_INTEGRITY', nothingWritten: true});
  assert.deepEqual(readdirSync(cleanHome), [], 'failed streaming copy leaves nothing behind');

  // Bounded RSS in a clean child process verifying 2 x 24 MiB = 48 MiB (whole-file readFile would spike > 48 MiB).
  const big = Buffer.alloc(24 * 1024 * 1024, 0x5a);
  const {source: rssSource, record: rssRecord} = distribution({'model-512.mlmodelc/big-a.bin': big, 'model-512.mlmodelc/big-b.bin': big}), rssHome = temp();
  await seedBundledMemory({source: rssSource, home: rssHome, record: rssRecord});
  const seedUrl = new URL('../src/memory/seed.ts', import.meta.url).href;
  const raw = execFileSync(process.execPath, ['--input-type=module', '-e', `
    import {seedBundledMemory} from ${JSON.stringify(seedUrl)};
    const record = JSON.parse(process.env.REC);
    const beforeMax = process.resourceUsage().maxRSS;
    const beforeRss = process.memoryUsage().rss;
    const res = await seedBundledMemory({source: process.env.SRC, home: process.env.HOME_DIR, record});
    const afterMax = process.resourceUsage().maxRSS;
    const afterRss = process.memoryUsage().rss;
    console.log(JSON.stringify({res, deltaMaxKb: afterMax - beforeMax, deltaRssMb: (afterRss - beforeRss) / 1048576}));
  `], {env: {...process.env, SRC: rssSource, HOME_DIR: rssHome, REC: JSON.stringify(rssRecord)}, encoding: 'utf8'}).trim();
  const measured = JSON.parse(raw);
  assert.deepEqual(measured.res.retained, ['models', 'memory-runtimes']);
  assert.ok(measured.deltaMaxKb < 24 * 1024, `expected bounded streaming peak RSS delta < 24 MiB on 48 MiB verify, got ${(measured.deltaMaxKb / 1024).toFixed(1)} MiB`);
});

test('mid-file check() cancellation during warm verify propagates immediately without falling through to staging', async () => {
  const blob = Buffer.alloc(4 * 1024 * 1024, 0x33);
  const {source, record} = distribution({'model-512.mlmodelc/blob.bin': blob}), home = temp();
  await seedBundledMemory({source, home, record});
  const groupHome = path.join(home, 'models', record.groups[0].key);
  const beforeEntries = readdirSync(groupHome).sort();
  // Baseline how many checks run during a normal warm pass, then abort halfway through matches().
  let totalChecks = 0;
  await seedBundledMemory({source, home, record, check: () => { totalChecks++; }});
  assert.ok(totalChecks >= 16, `expected chunk-level checks during 4 MiB verify, got ${totalChecks}`);
  const stopAt = Math.floor(totalChecks * 0.7);
  let seen = 0;
  await assert.rejects(
    seedBundledMemory({source, home, record, check: () => { if (++seen >= stopAt) throw Object.assign(new Error('stopped'), {code: 'AUX_MEMORY_SEED_STOPPED'}); }}),
    {code: 'AUX_MEMORY_SEED_STOPPED', nothingWritten: true},
  );
  assert.deepEqual(readdirSync(groupHome).sort(), beforeEntries, 'aborted warm verify must not stage or publish a new generation');
});

test('batched fsync cleanup and symlink ELOOP rejections leave nothing written', async () => {
  const extras = Object.fromEntries(Array.from({length: 8}, (_, index) => [`model-512.mlmodelc/part-${index}.bin`, `payload-${index}`]));
  const {source, record} = distribution(extras), home = temp();
  // Corrupt the last file after several files have already been copied and queued in pendingSync.
  const lastFile = path.join(source, record.groups[0].sourcePrefix, 'model-512.mlmodelc/part-7.bin');
  writeFileSync(lastFile, 'corrupt-7');
  await assert.rejects(seedBundledMemory({source, home, record}), {code: 'AUX_MEMORY_INTEGRITY', nothingWritten: true});
  assert.deepEqual(readdirSync(home), [], 'batched pendingSync handles closed and staging removed');

  // Symlink in source rejects with AUX_MEMORY_UNSAFE (ELOOP) and writes nothing.
  rmSync(lastFile);
  symlinkSync(path.join(source, record.groups[0].sourcePrefix, 'model-512.mlmodelc/part-0.bin'), lastFile);
  await assert.rejects(seedBundledMemory({source, home, record}), {code: 'AUX_MEMORY_UNSAFE', nothingWritten: true});
  assert.deepEqual(readdirSync(home), []);

  // Restore source, seed cleanly, then replace one seeded file with a symlink -> warm verify replaces the generation.
  rmSync(lastFile);
  writeFileSync(lastFile, 'payload-7', {mode: 0o644});
  await seedBundledMemory({source, home, record});
  const seeded = await seededHelper(home, record);
  const seededLast = path.join(seeded.modelDir, 'model-512.mlmodelc/part-7.bin');
  rmSync(seededLast);
  symlinkSync(path.join(seeded.modelDir, 'model-512.mlmodelc/part-0.bin'), seededLast);
  const healed = await seedBundledMemory({source, home, record});
  assert.deepEqual([healed.published, healed.retained], [['models'], ['memory-runtimes']]);
});
