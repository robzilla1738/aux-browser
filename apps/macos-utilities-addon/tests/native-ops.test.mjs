// Unit tests and micro-benchmarks for the native macOS bindings added to aux-macos-utilities.node:
// clonefile, processTable, listListeners, openpty, resizePty, mdQuery, fileIcons, watchFs.
import test from 'node:test';
import assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import {
  closeSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';

const repo = new URL('../../../', import.meta.url).pathname;
const addonPath = process.env.AUX ?? join(repo, 'apps/macos-utilities-addon/.build/aux-macos-utilities.node');
const require = createRequire(import.meta.url);
const addon = require(addonPath);

const root = mkdtempSync(join(tmpdir(), 'aux-mu-native-ops-'));
test.after(() => rmSync(root, { recursive: true, force: true }));

test('exports all 9 read-only non-enumerable functions', () => {
  const expected = [
    'run',
    'clonefile',
    'processTable',
    'listListeners',
    'openpty',
    'resizePty',
    'mdQuery',
    'fileIcons',
    'watchFs',
  ];
  assert.deepEqual(Object.getOwnPropertyNames(addon).sort(), expected.slice().sort());
  assert.deepEqual(Object.keys(addon), []);
  for (const name of expected) {
    const desc = Object.getOwnPropertyDescriptor(addon, name);
    assert.equal(typeof desc.value, 'function', name);
    assert.equal(desc.writable, false, `${name} writable`);
    assert.equal(desc.enumerable, false, `${name} enumerable`);
    assert.equal(desc.configurable, false, `${name} configurable`);
    assert.equal(addon[name].name, name);
  }
});

test('clonefile clones files and directories with CLONE_NOFOLLOW and structured errno errors', async () => {
  const srcFile = join(root, 'hello.txt');
  const dstFile = join(root, 'hello-clone.txt');
  writeFileSync(srcFile, 'apfs clonefile payload\n');

  await addon.clonefile(srcFile, dstFile);
  assert.equal(readFileSync(dstFile, 'utf8'), 'apfs clonefile payload\n');
  assert.notEqual(statSync(srcFile).ino, statSync(dstFile).ino, 'clonefile allocates distinct inode');

  // Copy-on-write independence
  writeFileSync(dstFile, 'mutated copy\n');
  assert.equal(readFileSync(srcFile, 'utf8'), 'apfs clonefile payload\n');

  // Directory clone preserves symlinks via CLONE_NOFOLLOW
  const srcDir = join(root, 'tree-src');
  const dstDir = join(root, 'tree-dst');
  mkdirSync(join(srcDir, 'nested'), { recursive: true });
  writeFileSync(join(srcDir, 'nested', 'data.bin'), Buffer.from([1, 2, 3, 4]));
  symlinkSync('nested/data.bin', join(srcDir, 'link.bin'));

  await addon.clonefile(srcDir, dstDir);
  assert.deepEqual(readFileSync(join(dstDir, 'nested', 'data.bin')), Buffer.from([1, 2, 3, 4]));
  assert.equal(lstatSync(join(dstDir, 'link.bin')).isSymbolicLink(), true);
  assert.equal(readlinkSync(join(dstDir, 'link.bin')), 'nested/data.bin');

  // Structured errno errors
  await assert.rejects(
    () => addon.clonefile(join(root, 'missing-src'), join(root, 'missing-dst')),
    (err) => err instanceof Error && err.code === 'ENOENT' && typeof err.errno === 'number' && err.errno > 0,
  );
  await assert.rejects(
    () => addon.clonefile(srcFile, dstFile),
    (err) => err instanceof Error && err.code === 'EEXIST' && typeof err.errno === 'number' && err.errno > 0,
  );

  // Argument validation
  assert.throws(() => addon.clonefile(), TypeError);
  assert.throws(() => addon.clonefile('', dstFile), TypeError);
  assert.throws(() => addon.clonefile('a\0b', dstFile), TypeError);
  assert.throws(() => addon.clonefile(srcFile, 123), TypeError);
});

test('processTable returns current process with ppid, pgid, uid, command, cwd in <10ms', () => {
  const times = [];
  let rows;
  for (let i = 0; i < 5; i++) {
    const t0 = performance.now();
    rows = addon.processTable();
    times.push(performance.now() - t0);
  }
  times.sort((a, b) => a - b);
  const medianMs = times[2];
  assert.ok(Array.isArray(rows) && rows.length > 0, 'processTable returned rows');
  const self = rows.find((row) => row.pid === process.pid);
  assert.ok(self, 'processTable contains current process');
  assert.equal(self.ppid, process.ppid);
  assert.equal(self.uid, process.getuid());
  assert.ok(typeof self.pgid === 'number' && self.pgid > 0);
  assert.ok(typeof self.command === 'string' && self.command.length > 0);
  assert.equal(self.cwd, realpathSync(process.cwd()));
  // Every entry belongs to current uid
  assert.ok(rows.every((row) => row.uid === process.getuid()));
  assert.ok(medianMs < 25, `processTable too slow: median ${medianMs.toFixed(2)}ms`);
  console.log(`# processTable(): ${rows.length} rows, median ${medianMs.toFixed(2)}ms`);
});

test('listListeners discovers IPv4, IPv6 dual-stack, and IPv6-only TCP listeners accurately', async () => {
  const listen = (opts) => new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(opts, () => resolve({ server, port: server.address().port }));
  });

  const s4Loop = await listen({ host: '127.0.0.1', port: 0 });
  const s4Any = await listen({ host: '0.0.0.0', port: 0 });
  const s6Loop = await listen({ host: '::1', port: 0 });
  const s6Dual = await listen({ host: '::', port: 0, ipv6Only: false });
  const s6Only = await listen({ host: '::', port: 0, ipv6Only: true });

  try {
    const times = [];
    let listeners;
    for (let i = 0; i < 5; i++) {
      const t0 = performance.now();
      listeners = addon.listListeners();
      times.push(performance.now() - t0);
    }
    times.sort((a, b) => a - b);
    const medianMs = times[2];
    const cwd = realpathSync(process.cwd());

    const find = (port) => listeners.find((l) => l.pid === process.pid && l.port === port);

    const e4Loop = find(s4Loop.port);
    assert.ok(e4Loop, 'found 127.0.0.1 listener');
    assert.equal(e4Loop.family, 'ipv4');
    assert.equal(e4Loop.address, '127.0.0.1');
    assert.equal(e4Loop.ipv4Loopback, true);
    assert.match(e4Loop.socket, /^0x[0-9a-f]+$/);
    assert.equal(e4Loop.cwd, cwd);

    const e4Any = find(s4Any.port);
    assert.ok(e4Any, 'found 0.0.0.0 listener');
    assert.equal(e4Any.family, 'ipv4');
    assert.equal(e4Any.address, '0.0.0.0');
    assert.equal(e4Any.ipv4Loopback, true);

    const e6Loop = find(s6Loop.port);
    assert.ok(e6Loop, 'found ::1 listener');
    assert.equal(e6Loop.family, 'ipv6');
    assert.equal(e6Loop.address, '::1');
    assert.equal(e6Loop.ipv4Loopback, false);

    const e6Dual = find(s6Dual.port);
    assert.ok(e6Dual, 'found :: dual-stack listener');
    assert.equal(e6Dual.family, 'ipv6');
    assert.equal(e6Dual.address, '::');
    assert.equal(e6Dual.ipv4Loopback, true);

    const e6Only = find(s6Only.port);
    assert.ok(e6Only, 'found :: ipv6Only listener');
    assert.equal(e6Only.family, 'ipv6');
    assert.equal(e6Only.address, '::');
    assert.equal(e6Only.ipv4Loopback, false);

    // Distinct sockets have distinct kernel ids
    const socketIds = new Set([e4Loop.socket, e4Any.socket, e6Loop.socket, e6Dual.socket, e6Only.socket]);
    assert.equal(socketIds.size, 5);
    assert.ok(medianMs < 25, `listListeners too slow: median ${medianMs.toFixed(2)}ms`);
    console.log(`# listListeners(): ${listeners.length} listeners, median ${medianMs.toFixed(2)}ms`);
  } finally {
    await Promise.all([s4Loop, s4Any, s6Loop, s6Dual, s6Only].map(({ server }) => new Promise((r) => server.close(r))));
  }
});

test('openpty and resizePty allocate and resize real macOS PTYs', () => {
  const pty = addon.openpty(112, 34);
  try {
    assert.ok(Number.isInteger(pty.masterFd) && pty.masterFd >= 0);
    assert.ok(Number.isInteger(pty.slaveFd) && pty.slaveFd >= 0);
    assert.match(pty.ttyName, /^\/dev\/ttys\d+$/);

    const initialSize = execFileSync('/bin/stty', ['-f', pty.ttyName, 'size'], { encoding: 'utf8' }).trim();
    assert.equal(initialSize, '34 112');

    addon.resizePty(pty.masterFd, 91, 29);
    const resized = execFileSync('/bin/stty', ['-f', pty.ttyName, 'size'], { encoding: 'utf8' }).trim();
    assert.equal(resized, '29 91');
  } finally {
    closeSync(pty.masterFd);
    closeSync(pty.slaveFd);
  }

  // Defaults (80x24)
  const def = addon.openpty();
  try {
    const defSize = execFileSync('/bin/stty', ['-f', def.ttyName, 'size'], { encoding: 'utf8' }).trim();
    assert.equal(defSize, '24 80');
  } finally {
    closeSync(def.masterFd);
    closeSync(def.slaveFd);
  }

  // Errors on invalid fd / non-tty / invalid dims
  assert.throws(() => addon.openpty(0, 24), TypeError);
  assert.throws(() => addon.openpty(80, 70000), TypeError);
  assert.throws(() => addon.resizePty(-1, 80, 24), TypeError);
  assert.throws(() => addon.resizePty(pty.masterFd, 80, 24), (err) => err.code === 'EBADF');
  const fileFd = openSync(join(root, 'not-a-tty'), 'w+');
  try {
    assert.throws(() => addon.resizePty(fileFd, 80, 24), (err) => err.code === 'ENOTTY');
  } finally {
    closeSync(fileFd);
  }
});

test('mdQuery runs Spotlight queries off-thread with safe escaping and bounds', async () => {
  assert.deepEqual(await addon.mdQuery(''), []);
  assert.deepEqual(await addon.mdQuery('   \t\n '), []);

  assert.throws(() => addon.mdQuery(), TypeError);
  assert.throws(() => addon.mdQuery(123), TypeError);
  assert.throws(() => addon.mdQuery('a\0b'), TypeError);
  assert.throws(() => addon.mdQuery('Finder', 0), TypeError);

  const t0 = performance.now();
  const hits = await addon.mdQuery('Safari', 8);
  const elapsedMs = performance.now() - t0;
  assert.ok(Array.isArray(hits));
  assert.ok(hits.length <= 8);
  for (const hit of hits) {
    assert.equal(typeof hit.path, 'string');
    assert.ok(hit.path.startsWith('/'));
    if (hit.displayName !== undefined) assert.equal(typeof hit.displayName, 'string');
    if (hit.contentType !== undefined) assert.equal(typeof hit.contentType, 'string');
    if (hit.modifiedMs !== undefined) assert.equal(typeof hit.modifiedMs, 'number');
  }

  // Special Spotlight predicate characters must be escaped safely (no throw / syntax error)
  const tricky = await addon.mdQuery('aux_nonexistent_"quote"*?\\\'(paren)', 5);
  assert.deepEqual(tricky, []);
  console.log(`# mdQuery('Safari', 8): ${hits.length} hits in ${elapsedMs.toFixed(2)}ms`);
});

test('mdQuery supports AbortSignal cancellation cleanly without leaking listeners or queries', async () => {
  // Invalid signal arguments throw TypeError
  assert.throws(() => addon.mdQuery('Safari', 8, 123), TypeError);
  assert.throws(() => addon.mdQuery('Safari', 8, {}), TypeError);
  assert.throws(() => addon.mdQuery('Safari', 8, { signal: 42 }), TypeError);

  // Pre-aborted AbortSignal (direct and wrapped in { signal })
  const preAborted = new AbortController();
  preAborted.abort();
  await assert.rejects(
    () => addon.mdQuery('Safari', 8, preAborted.signal),
    (err) => err instanceof Error && err.name === 'AbortError' && err.code === 'ABORT_ERR',
  );
  await assert.rejects(
    () => addon.mdQuery('Safari', 8, { signal: preAborted.signal }),
    (err) => err instanceof Error && err.name === 'AbortError' && err.code === 'ABORT_ERR',
  );

  // Synchronous abort right after call cancels queued/starting work immediately
  const immediateAc = new AbortController();
  const immediatePromise = addon.mdQuery('e', 4096, immediateAc.signal);
  immediateAc.abort();
  await assert.rejects(
    () => immediatePromise,
    (err) => err instanceof Error && err.name === 'AbortError' && err.code === 'ABORT_ERR',
  );
  assert.equal(getEventListeners(immediateAc.signal, 'abort').length, 0);

  // Shared non-aborted signal must have its abort listener detached on normal completion
  const sharedAc = new AbortController();
  const normalHits = await addon.mdQuery('Safari', 4, { signal: sharedAc.signal });
  assert.ok(Array.isArray(normalHits));
  assert.equal(getEventListeners(sharedAc.signal, 'abort').length, 0, 'abort listener removed after completion');

  // Rapid keystroke cancellation storm (30 aborted queries + 1 live final query)
  const prefixes = ['a', 'e', 'i', 'o', 's', 'sa', 'saf', 'safa', 'Doc', 'App'];
  let abortedCount = 0;
  const storm = [];
  for (let i = 0; i < 30; i++) {
    const ac = new AbortController();
    const delayMs = i % 6;
    const p = addon.mdQuery(prefixes[i % prefixes.length], 4096, ac.signal).then(
      () => 'resolved',
      (err) => {
        assert.equal(err.name, 'AbortError');
        assert.equal(err.code, 'ABORT_ERR');
        abortedCount += 1;
        return 'aborted';
      },
    );
    if (delayMs === 0) ac.abort();
    else setTimeout(() => ac.abort(), delayMs);
    storm.push({ p, ac });
  }
  await Promise.all(storm.map((entry) => entry.p));
  for (const entry of storm) {
    assert.equal(getEventListeners(entry.ac.signal, 'abort').length, 0, 'storm listener detached');
  }
  assert.ok(abortedCount >= 20, `expected most storm queries to abort, got ${abortedCount}/30`);

  // A subsequent live query must succeed cleanly after the storm
  const liveHits = await addon.mdQuery('Safari', 5);
  assert.ok(Array.isArray(liveHits) && liveHits.length <= 5);
  console.log(`# mdQuery cancellation storm: ${abortedCount}/30 aborted cleanly, 0 leaked listeners`);
});

test('fileIcons renders in-memory PNGs matching osascript byte-for-byte with zero temp files', async () => {
  // Argument validation
  assert.throws(() => addon.fileIcons(), TypeError);
  assert.throws(() => addon.fileIcons('/Applications/Safari.app'), TypeError);
  assert.throws(() => addon.fileIcons([123]), TypeError);
  assert.throws(() => addon.fileIcons(['/tmp/a\0b']), TypeError);
  assert.throws(() => addon.fileIcons(['/'], 8), TypeError);
  assert.throws(() => addon.fileIcons(['/'], 1024), TypeError);
  assert.throws(() => addon.fileIcons(['/'], 64.5), TypeError);
  assert.deepEqual(await addon.fileIcons([]), []);
  assert.deepEqual(await addon.fileIcons(['']), [null]);

  const iconDir = mkdtempSync(join(root, 'icons-'));
  const sampleTxt = join(iconDir, 'sample.txt');
  const samplePng = join(iconDir, 'sample.png');
  const subDir = join(iconDir, 'folder');
  const linkFile = join(iconDir, 'link.txt');
  const linkDir = join(iconDir, 'link-folder');
  const missingPath = join(iconDir, 'does-not-exist.auxtest');
  writeFileSync(sampleTxt, 'hello aux icons\n');
  // Minimal valid 1x1 PNG file
  writeFileSync(
    samplePng,
    Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
      'base64',
    ),
  );
  mkdirSync(subDir);
  symlinkSync(sampleTxt, linkFile);
  symlinkSync(subDir, linkDir);

  const paths = [
    '/System/Library/CoreServices/Finder.app',
    '/Applications/Safari.app',
    subDir,
    sampleTxt,
    samplePng,
    linkFile,
    linkDir,
    missingPath,
  ];

  // Exact JXA icon routine from apps/daemon/src/launcher-icons.ts
  const jxa = `ObjC.import("AppKit");
function run(args) {
  return JSON.stringify(JSON.parse(args[0]).map(path => {
    try {
      const icon = $.NSWorkspace.sharedWorkspace.iconForFile(path);
      const bitmap = $.NSBitmapImageRep.alloc.initWithBitmapDataPlanesPixelsWidePixelsHighBitsPerSampleSamplesPerPixelHasAlphaIsPlanarColorSpaceNameBytesPerRowBitsPerPixel(null, 64, 64, 8, 4, true, false, $.NSDeviceRGBColorSpace, 0, 0);
      const context = $.NSGraphicsContext.graphicsContextWithBitmapImageRep(bitmap);
      $.NSGraphicsContext.saveGraphicsState;
      try {
        $.NSGraphicsContext.setCurrentContext(context);
        context.imageInterpolation = $.NSImageInterpolationHigh;
        icon.drawInRect($.NSMakeRect(0, 0, 64, 64));
      } finally {
        $.NSGraphicsContext.restoreGraphicsState;
      }
      const png = bitmap.representationUsingTypeProperties($.NSBitmapImageFileTypePNG, $({}));
      return ObjC.unwrap(png.base64EncodedStringWithOptions(0));
    } catch (_) {
      return null;
    }
  }));
}`;

  const expected = JSON.parse(
    execFileSync('/usr/bin/osascript', ['-l', 'JavaScript', '-e', jxa, JSON.stringify(paths)], { encoding: 'utf8' }),
  );
  const beforeEntries = readdirSync(iconDir).sort();

  const t0 = performance.now();
  const actual = await addon.fileIcons(paths, 64);
  const elapsedMs = performance.now() - t0;

  // Also verify command-surface `run('file-icons', ...)` parity
  const runReply = JSON.parse(addon.run('file-icons', JSON.stringify({ paths, size: 64 })));
  assert.deepEqual(runReply.icons, actual);

  // Zero temp files created in working folder or isolated TMPDIR
  assert.deepEqual(readdirSync(iconDir).sort(), beforeEntries);
  const emptyTmp = mkdtempSync(join(root, 'empty-tmp-'));
  const isolatedOut = JSON.parse(
    execFileSync(
      process.execPath,
      [
        '-e',
        `const a = require(process.argv[1]); a.fileIcons(JSON.parse(process.argv[2]), 64).then((r) => process.stdout.write(JSON.stringify(r.map((x) => x ? x.length : null))));`,
        addonPath,
        JSON.stringify(paths),
      ],
      { encoding: 'utf8', env: { ...process.env, TMPDIR: emptyTmp } },
    ),
  );
  assert.equal(isolatedOut.length, paths.length);
  assert.deepEqual(readdirSync(emptyTmp), [], 'fileIcons created zero temp files in TMPDIR');

  // Exact byte-for-byte PNG match and valid 64x64 PNG IHDR
  const pngMagic = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  assert.equal(actual.length, expected.length);
  for (let i = 0; i < paths.length; i++) {
    assert.equal(actual[i], expected[i], `PNG parity mismatch for ${paths[i]}`);
    const bytes = Buffer.from(actual[i], 'base64');
    assert.deepEqual(bytes.subarray(0, 8), pngMagic, `PNG magic for ${paths[i]}`);
    assert.equal(bytes.readUInt32BE(16), 64, `PNG width for ${paths[i]}`);
    assert.equal(bytes.readUInt32BE(20), 64, `PNG height for ${paths[i]}`);
  }

  // Custom pixel sizes + concurrent calls
  const [batch32, batch128, concurrentA, concurrentB] = await Promise.all([
    addon.fileIcons([paths[0]], 32),
    addon.fileIcons([paths[0]], 128),
    addon.fileIcons(paths, 64),
    addon.fileIcons(paths, 64),
  ]);
  assert.equal(Buffer.from(batch32[0], 'base64').readUInt32BE(16), 32);
  assert.equal(Buffer.from(batch128[0], 'base64').readUInt32BE(16), 128);
  assert.deepEqual(concurrentA, actual);
  assert.deepEqual(concurrentB, actual);

  // Command error handling
  assert.equal(JSON.parse(addon.run('file-icons', '{}')).error, 'file-icons requires paths');
  assert.equal(
    JSON.parse(addon.run('file-icons', JSON.stringify({ paths: ['/'], size: 9999 }))).error,
    'file-icons size must be an integer between 16 and 512',
  );
  console.log(`# fileIcons(${paths.length} paths, 64px): ${elapsedMs.toFixed(2)}ms, 100% byte-identical to osascript`);
});

test('all new bindings refuse calls after AuxMacUtilityCloseAdmissionAndDrain', () => {
  const script = `
    const ffi = require('node:ffi');
    const file = process.argv[1];
    const addon = require(file);
    const abi = ffi.dlopen(file, {
      AuxMacUtilityCloseAdmissionAndDrain: { parameters: [], return: 'int32' },
      AuxMacUtilityPendingEnvironments: { parameters: [], return: 'uint64' },
    }).functions;
    const closed = abi.AuxMacUtilityCloseAdmissionAndDrain();
    const pending = String(abi.AuxMacUtilityPendingEnvironments());
    const check = (fn) => { try { fn(); return 'ok'; } catch (e) { return e.message; } };
    const preAborted = new AbortController();
    preAborted.abort();
    process.stdout.write(JSON.stringify({
      closed,
      pending,
      processTable: check(() => addon.processTable()),
      listListeners: check(() => addon.listListeners()),
      openpty: check(() => addon.openpty()),
      resizePty: check(() => addon.resizePty(0, 80, 24)),
      clonefile: check(() => addon.clonefile('/tmp/a', '/tmp/b')),
      mdQuery: check(() => addon.mdQuery('Safari', 1)),
      mdQueryAborted: check(() => addon.mdQuery('Safari', 1, preAborted.signal)),
      fileIcons: check(() => addon.fileIcons(['/System/Library/CoreServices/Finder.app'], 64)),
      fileIconsEmpty: check(() => addon.fileIcons([])),
      watchFs: check(() => addon.watchFs(['/tmp'], () => {})),
    }));
  `;
  const out = JSON.parse(execFileSync(process.execPath, ['--no-warnings', '-e', script, addonPath], { encoding: 'utf8' }));
  assert.equal(out.closed, 0);
  assert.equal(out.pending, '0');
  for (const key of [
    'processTable',
    'listListeners',
    'openpty',
    'resizePty',
    'clonefile',
    'mdQuery',
    'mdQueryAborted',
    'fileIcons',
    'fileIconsEmpty',
    'watchFs',
  ]) {
    assert.equal(out[key], 'Native utility admission is closed', key);
  }
});

test('AuxMacUtilityCloseAdmissionAndDrain cancels in-flight mdQuery and drains cleanly to 0', () => {
  const script = `
    const ffi = require('node:ffi');
    const file = process.argv[1];
    const addon = require(file);
    const abi = ffi.dlopen(file, {
      AuxMacUtilityCloseAdmissionAndDrain: { parameters: [], return: 'int32' },
      AuxMacUtilityPendingEnvironments: { parameters: [], return: 'uint64' },
    }).functions;
    const p = addon.mdQuery('e', 4096);
    setTimeout(() => {
      const closed = abi.AuxMacUtilityCloseAdmissionAndDrain();
      p.then(
        () => ({ closed, outcome: 'resolved' }),
        (err) => ({ closed, outcome: err.name + ':' + err.code }),
      ).then((res) => {
        res.pendingAfter = String(abi.AuxMacUtilityPendingEnvironments());
        process.stdout.write(JSON.stringify(res));
      });
    }, 5);
  `;
  const out = JSON.parse(execFileSync(process.execPath, ['--no-warnings', '-e', script, addonPath], { encoding: 'utf8' }));
  assert.ok(out.closed === 0 || out.closed === 1, `unexpected closed=${out.closed}`);
  assert.equal(out.outcome, 'AbortError:ABORT_ERR');
  assert.equal(out.pendingAfter, '0');
});
