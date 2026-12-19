// Automated correctness and stress tests for watchFs (dedicated resumable macOS FSEventStream).
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';

const repo = new URL('../../../', import.meta.url).pathname;
const addonPath = process.env.AUX ?? join(repo, 'apps/macos-utilities-addon/.build/aux-macos-utilities.node');
const require = createRequire(import.meta.url);
const addon = require(addonPath);

const root = realpathSync(mkdtempSync(join(tmpdir(), 'aux-mu-fswatch-')));
test.after(() => rmSync(root, { recursive: true, force: true }));

function waitFor(predicate, timeoutMs = 4000, label = 'condition') {
  return new Promise((resolve, reject) => {
    const start = performance.now();
    const check = () => {
      const hit = predicate();
      if (hit) {
        resolve(hit);
        return;
      }
      if (performance.now() - start >= timeoutMs) {
        reject(new Error(`Timed out after ${timeoutMs}ms waiting for ${label}`));
        return;
      }
      setTimeout(check, 15);
    };
    check();
  });
}

test('watchFs validates arguments and returns structured ENOENT on missing path', () => {
  assert.throws(() => addon.watchFs(), TypeError);
  assert.throws(() => addon.watchFs([], () => {}), TypeError);
  assert.throws(() => addon.watchFs('/tmp', () => {}), TypeError);
  assert.throws(() => addon.watchFs(['/tmp'], 'not-a-fn'), TypeError);
  assert.throws(() => addon.watchFs(['/tmp'], { sinceWhen: '0' }, () => {}), TypeError);
  assert.throws(() => addon.watchFs(['/tmp'], { sinceWhen: 0n }, () => {}), TypeError);
  assert.throws(() => addon.watchFs(['/tmp'], { sinceWhen: 'not-a-number' }, () => {}), TypeError);
  assert.throws(() => addon.watchFs(['/tmp'], { sinceWhen: '-5' }, () => {}), TypeError);
  assert.throws(() => addon.watchFs(['/tmp'], { latencyMs: -1 }, () => {}), TypeError);
  assert.throws(() => addon.watchFs(['/tmp'], { latencyMs: 120000 }, () => {}), TypeError);
  assert.throws(() => addon.watchFs(['/tmp'], { fileEvents: 'yes' }, () => {}), TypeError);
  assert.throws(() => addon.watchFs(['/tmp'], { expectedDeviceUuid: 42 }, () => {}), TypeError);
  assert.throws(() => addon.watchFs(['a\0b'], () => {}), TypeError);

  assert.throws(
    () => addon.watchFs([join(root, 'definitely-does-not-exist')], () => {}),
    (err) => err instanceof Error && err.code === 'ENOENT' && typeof err.errno === 'number',
  );
});

test('watchFs delivers final write with zero follow-up under concurrent watcher add/close churn', async () => {
  const dirA = join(root, 'churn-a');
  const dirB = join(root, 'churn-b');
  mkdirSync(dirA);
  mkdirSync(dirB);

  const seenPaths = new Set();
  const watcherA = addon.watchFs([dirA], { latencyMs: 10 }, (batch) => {
    for (const ev of batch.events) seenPaths.add(ev.path);
  });

  try {
    assert.match(watcherA.deviceUuid, /^[0-9A-F-]{36}$/i);
    assert.equal(watcherA.deviceUuidMismatch, false);
    assert.equal(watcherA.resumed, false);
    assert.deepEqual(watcherA.paths, [dirA]);

    // Warm up stream delivery with one sentinel
    const warmup = join(dirA, 'warmup.txt');
    writeFileSync(warmup, 'ready\n');
    await waitFor(() => seenPaths.has(warmup), 4000, 'warmup event');

    // 10 rounds: write ONE final file in dirA with ZERO follow-up writes while rapidly
    // creating, writing under, and closing sibling watchers on dirB (libuv shared-stream drop race).
    const rounds = 10;
    for (let r = 0; r < rounds; r++) {
      const churners = [];
      for (let k = 0; k < 4; k++) {
        const w = addon.watchFs([dirB], { latencyMs: 10 }, () => {});
        churners.push(w);
      }
      writeFileSync(join(dirB, `noise-${r}.txt`), `churn ${r}\n`);
      // Stop half the churners right before the final write and half immediately after
      churners[0].stop();
      churners[1].stop();

      const target = join(dirA, `final-no-followup-${r}.txt`);
      writeFileSync(target, `round ${r}\n`);

      churners[2].stop();
      churners[3].stop();
      // Open & immediately close another sibling watcher right after the final write
      const extra = addon.watchFs([dirB], { latencyMs: 10 }, () => {});
      extra.stop();

      await waitFor(() => seenPaths.has(target), 4000, `final write round ${r}`);
    }
    console.log(`# watchFs churn stress: ${rounds}/${rounds} final writes delivered with 0 drops`);
  } finally {
    watcherA.stop();
  }
});

// Observe a later write in a sibling directory before replay. A closed file can still
// be waiting for FSEvents when a new stream reports that it has finished its history.
// Keep the directory under test unwatched between stop and resume.
async function waitForJournal(name) {
  const sibling = join(root, name);
  mkdirSync(sibling);
  const marker = join(sibling, 'marker');
  const batches = [];
  const fence = addon.watchFs([sibling], { latencyMs: 10 }, (batch) => batches.push(batch));
  try {
    writeFileSync(marker, 'marker\n');
    await waitFor(
      () => batches.some((batch) => batch.events.some((event) => event.path === marker)),
      4000,
      'journal marker',
    );
  } finally {
    fence.stop();
  }
}

test('watchFs resumes from sinceWhen across offline writes and reports historyDone', async () => {
  const dir = join(root, 'resume-dir');
  mkdirSync(dir);

  const seen1 = [];
  const w1 = addon.watchFs([dir], { latencyMs: 10 }, (batch) => seen1.push(batch));
  const initialFile = join(dir, 'before-stop.txt');
  writeFileSync(initialFile, 'before\n');

  await waitFor(
    () => seen1.some((b) => b.events.some((e) => e.path === initialFile)),
    4000,
    'initialFile event',
  );
  const cursor = w1.currentEventId();
  const deviceUuid = w1.deviceUuid;
  assert.match(cursor, /^[1-9][0-9]*$/);
  assert.match(deviceUuid, /^[0-9A-F-]{36}$/i);

  const stopT0 = performance.now();
  w1.stop();
  const stopMs = performance.now() - stopT0;
  assert.ok(stopMs < 10, `expected non-blocking stop <10ms, got ${stopMs.toFixed(2)}ms`);

  // Write files while NO watcher is running
  const offline1 = join(dir, 'offline-1.txt');
  const offline2 = join(dir, 'offline-2.txt');
  writeFileSync(offline1, 'offline 1\n');
  writeFileSync(offline2, 'offline 2\n');
  await waitForJournal('journal-2');

  // Resume using string cursor + expectedDeviceUuid
  const batches2 = [];
  const w2 = addon.watchFs(
    [dir],
    { sinceWhen: cursor, expectedDeviceUuid: deviceUuid.toLowerCase(), latencyMs: 10 },
    (batch) => batches2.push(batch),
  );
  try {
    assert.equal(w2.deviceUuidMismatch, false);
    assert.equal(w2.resumed, true);
    assert.equal(w2.deviceUuid, deviceUuid);

    await waitFor(() => batches2.some((b) => b.historyDone), 4000, 'historyDone batch');
    const allPaths = new Set(batches2.flatMap((b) => b.events.map((e) => e.path)));
    assert.ok(allPaths.has(offline1), 'replayed offline-1.txt');
    assert.ok(allPaths.has(offline2), 'replayed offline-2.txt');
    assert.ok(BigInt(w2.currentEventId()) > BigInt(cursor), 'eventId advanced after offline writes');
  } finally {
    w2.stop();
  }

  // Also verify BigInt sinceWhen works cleanly
  const cursor2 = BigInt(w2.currentEventId());
  const offline3 = join(dir, 'offline-3.txt');
  writeFileSync(offline3, 'offline 3\n');
  await waitForJournal('journal-3');
  const batches3 = [];
  const w3 = addon.watchFs([dir], { sinceWhen: cursor2, expectedDeviceUuid: deviceUuid, latencyMs: 10 }, (b) =>
    batches3.push(b),
  );
  try {
    assert.equal(w3.resumed, true);
    await waitFor(() => batches3.some((b) => b.historyDone), 4000, 'BigInt historyDone');
    const paths3 = new Set(batches3.flatMap((b) => b.events.map((e) => e.path)));
    assert.ok(paths3.has(offline3), 'replayed offline-3.txt via BigInt sinceWhen');
  } finally {
    w3.stop();
  }
});

test('watchFs detects atomic rename with renamed and isFile flags', async () => {
  const dir = join(root, 'atomic-rename');
  mkdirSync(dir);

  const events = [];
  const watcher = addon.watchFs([dir], { latencyMs: 10 }, (batch) => {
    for (const ev of batch.events) events.push(ev);
  });

  try {
    const tmpFile = join(dir, '.settings.json.tmp');
    const dstFile = join(dir, 'settings.json');
    writeFileSync(tmpFile, '{"atomic":true}\n');
    renameSync(tmpFile, dstFile);

    const hit = await waitFor(
      () => events.find((e) => e.path === dstFile && e.renamed),
      4000,
      'atomic rename event on destination',
    );
    assert.equal(hit.isFile, true);
    assert.equal(hit.renamed, true);
    assert.match(hit.eventId, /^[1-9][0-9]*$/);
  } finally {
    watcher.stop();
  }
});

test('watchFs flags deviceUuidMismatch, resets to SinceNow, and still delivers live writes', async () => {
  const dir = join(root, 'uuid-mismatch');
  mkdirSync(dir);

  const offline = join(dir, 'before-mismatch.txt');
  writeFileSync(offline, 'offline\n');

  const batches = [];
  const watcher = addon.watchFs(
    [dir],
    {
      sinceWhen: '1',
      expectedDeviceUuid: '00000000-0000-0000-0000-000000000000',
      latencyMs: 10,
    },
    (batch) => batches.push(batch),
  );

  try {
    assert.equal(watcher.deviceUuidMismatch, true);
    assert.equal(watcher.resumed, false);
    assert.match(watcher.deviceUuid, /^[0-9A-F-]{36}$/i);

    const live = join(dir, 'after-mismatch.txt');
    writeFileSync(live, 'live\n');
    await waitFor(
      () => batches.some((b) => b.events.some((e) => e.path === live)),
      4000,
      'live event after uuid mismatch',
    );
    assert.equal(
      batches.some((b) => b.historyDone),
      false,
      'must not replay history on device UUID mismatch',
    );
  } finally {
    watcher.stop();
  }
});

test('watchFs emits mustRescan and rootChanged when watched root is renamed without clobbering lastEventId', async () => {
  const watched = join(root, 'watch-root-orig');
  const moved = join(root, 'watch-root-moved');
  mkdirSync(watched);

  const batches = [];
  const watcher = addon.watchFs([watched], { latencyMs: 10, watchRoot: true }, (batch) => batches.push(batch));

  try {
    // Prime stream and ensure cursor is non-zero
    const beforeCursor = watcher.currentEventId();
    assert.match(beforeCursor, /^[1-9][0-9]*$/);
    const seed = join(watched, 'seed.txt');
    writeFileSync(seed, 'seed\n');
    await waitFor(() => batches.some((b) => b.events.some((e) => e.path === seed)), 4000, 'seed event');

    renameSync(watched, moved);

    const rescanBatch = await waitFor(
      () => batches.find((b) => b.mustRescan && b.events.some((e) => e.rootChanged)),
      4000,
      'RootChanged mustRescan batch',
    );
    assert.equal(rescanBatch.mustRescan, true);
    assert.match(rescanBatch.lastEventId, /^[1-9][0-9]*$/, 'RootChanged eventId=0 must not clobber lastEventId');
  } finally {
    watcher.stop();
  }
});

test('watchFs stop() is non-blocking (<10ms across 8 watchers), idempotent, and suppresses post-stop callbacks', async () => {
  const dirs = [];
  const watchers = [];
  let postStopCallbacks = 0;
  let stopped = false;

  for (let i = 0; i < 8; i++) {
    const d = join(root, `multi-${i}`);
    mkdirSync(d);
    dirs.push(d);
    watchers.push(
      addon.watchFs([d], { latencyMs: 10 }, () => {
        if (stopped) postStopCallbacks += 1;
      }),
    );
  }

  // Trigger writes across all 8 dirs and call flush()
  for (let i = 0; i < 8; i++) {
    writeFileSync(join(dirs[i], 'burst.txt'), `burst ${i}\n`);
    watchers[i].flush();
  }

  const t0 = performance.now();
  stopped = true;
  for (const w of watchers) w.stop();
  const stopAllMs = performance.now() - t0;

  // Idempotent repeat stop() must not crash or throw
  for (const w of watchers) w.stop();

  assert.ok(stopAllMs < 10, `expected 8 non-blocking stops <10ms, got ${stopAllMs.toFixed(2)}ms`);

  // Write again after stop and wait briefly to ensure zero post-stop callbacks
  for (let i = 0; i < 8; i++) {
    writeFileSync(join(dirs[i], 'after-stop.txt'), 'ignored\n');
  }
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(postStopCallbacks, 0, 'zero callbacks delivered after stop()');
  console.log(`# watchFs 8x non-blocking stop(): ${stopAllMs.toFixed(3)}ms`);
});

test('watchFs drains cleanly via AuxMacUtilityCloseAdmissionAndDrain, unrefs by default, and survives destructuring', () => {
  const dir = join(root, 'drain-dir');
  mkdirSync(dir);

  // 1. Subprocess: AuxMacUtilityCloseAdmissionAndDrain stops live watchers and drains PendingEnvironments to 0
  const drainScript = `
    const ffi = require('node:ffi');
    const addon = require(process.argv[1]);
    const dir = process.argv[2];
    const abi = ffi.dlopen(process.argv[1], {
      AuxMacUtilityCloseAdmissionAndDrain: { parameters: [], return: 'int32' },
      AuxMacUtilityPendingEnvironments: { parameters: [], return: 'uint64' },
    }).functions;
    const w1 = addon.watchFs([dir], { latencyMs: 10 }, () => {});
    const w2 = addon.watchFs([dir], { latencyMs: 10 }, () => {});
    const closed = abi.AuxMacUtilityCloseAdmissionAndDrain();
    let refused = 'ok';
    try { addon.watchFs([dir], () => {}); } catch (e) { refused = e.message; }
    const deadline = Date.now() + 2000;
    const poll = () => {
      const pending = String(abi.AuxMacUtilityPendingEnvironments());
      if (pending === '0' || Date.now() >= deadline) {
        process.stdout.write(JSON.stringify({ closed, refused, pending, eid: w1.currentEventId() }));
        w1.stop();
        w2.stop();
        return;
      }
      setTimeout(poll, 10);
    };
    poll();
  `;
  const drainOut = JSON.parse(
    execFileSync(process.execPath, ['--no-warnings', '-e', drainScript, addonPath, dir], { encoding: 'utf8' }),
  );
  assert.ok(drainOut.closed === 0 || drainOut.closed === 1);
  assert.equal(drainOut.refused, 'Native utility admission is closed');
  assert.equal(drainOut.pending, '0');
  assert.match(drainOut.eid, /^[1-9][0-9]*$/);

  // 2. Subprocess: default persistent:false does NOT keep Node alive even without stop(), and env cleanup exits cleanly
  const unrefScript = `
    const addon = require(process.argv[1]);
    const { stop, flush, currentEventId } = addon.watchFs([process.argv[2]], () => {});
    const eid = currentEventId();
    flush();
    // Intentionally do NOT call stop() — process must still exit immediately with code 0
    process.stdout.write(JSON.stringify({ ok: typeof stop === 'function' && /^[1-9][0-9]*$/.test(eid) }));
  `;
  const unrefOut = JSON.parse(
    execFileSync(process.execPath, ['--no-warnings', '-e', unrefScript, addonPath, dir], {
      encoding: 'utf8',
      timeout: 3000,
    }),
  );
  assert.equal(unrefOut.ok, true);
});

test('watchFs supports multiple paths, fileEvents:false, and survives worker thread termination cleanly', async () => {
  const dir1 = join(root, 'multi-path-1');
  const dir2 = join(root, 'multi-path-2');
  mkdirSync(dir1);
  mkdirSync(dir2);

  // Multiple paths in one stream + fileEvents: false (directory-level events)
  const dirEvents = new Set();
  const w = addon.watchFs([dir1, dir2], { latencyMs: 10, fileEvents: false }, (batch) => {
    for (const ev of batch.events) dirEvents.add(ev.path.replace(/\/$/, ''));
  });
  try {
    assert.deepEqual(w.paths, [dir1, dir2]);
    writeFileSync(join(dir1, 'a.txt'), '1\n');
    writeFileSync(join(dir2, 'b.txt'), '2\n');
    await waitFor(() => dirEvents.has(dir1) && dirEvents.has(dir2), 4000, 'both watched dirs notified');
  } finally {
    w.stop();
  }

  // Worker thread termination with a live watchFs must drain PendingEnvironments cleanly back to main thread (1)
  const workerScript = `
    const { Worker } = require('node:worker_threads');
    const ffi = require('node:ffi');
    const addonPath = process.argv[1];
    const dir = process.argv[2];
    const addon = require(addonPath);
    const abi = ffi.dlopen(addonPath, {
      AuxMacUtilityPendingEnvironments: { parameters: [], return: 'uint64' },
    }).functions;
    (async () => {
      const worker = new Worker(\`
        const { parentPort, workerData } = require('node:worker_threads');
        const a = require(workerData.addonPath);
        a.watchFs([workerData.dir], { latencyMs: 10 }, () => {});
        parentPort.postMessage('watching');
        setInterval(() => {}, 1000);
      \`, { eval: true, workerData: { addonPath, dir } });
      await new Promise((resolve) => worker.once('message', resolve));
      const during = String(abi.AuxMacUtilityPendingEnvironments());
      await worker.terminate();
      const deadline = Date.now() + 2000;
      while (String(abi.AuxMacUtilityPendingEnvironments()) !== '1' && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 15));
      }
      const after = String(abi.AuxMacUtilityPendingEnvironments());
      // Main thread addon still works after worker died
      const mainW = addon.watchFs([dir], () => {});
      mainW.stop();
      process.stdout.write(JSON.stringify({ during, after }));
    })();
  `;
  const workerOut = JSON.parse(
    execFileSync(process.execPath, ['--no-warnings', '-e', workerScript, addonPath, dir1], { encoding: 'utf8' }),
  );
  assert.equal(workerOut.during, '2');
  assert.equal(workerOut.after, '1');
});
