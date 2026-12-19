// Focused verification for M3 daemon memory tuning:
// right-sized SQLite per-DB page caches (preserving WAL + 256 MiB mmap + on-disk compatibility),
// lazy feed driver keeping linkedom out of core/idle chunks, and trimmed core/cli closures.
import assert from 'node:assert/strict';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {openDriveDb} from '../src/data/drive-state.ts';
import {migrateStateDatabase} from '../src/data/migrate.ts';
import {connect, openLedgerDatabase, openStateDatabase} from '../src/data/sqlite.ts';
import {createLiveFolders} from '../src/live-folders/runtime.ts';
import {record as readRecord} from './helpers.mjs';

function staticClosure(bundle, startFile) {
  const seen = new Set();
  const queue = [startFile];
  while (queue.length) {
    const file = queue.shift();
    if (seen.has(file) || !bundle.files[file]) continue;
    seen.add(file);
    for (const dep of bundle.files[file].imports ?? []) {
      if (!seen.has(dep)) queue.push(dep);
    }
  }
  return [...seen];
}

test('SQLite connections right-size private page caches per DB while keeping WAL, 256 MiB mmap, and foreign keys', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'aux-m3-sqlite-'));
  try {
    const stateFile = path.join(dir, 'state.db');
    migrateStateDatabase({file: stateFile, accountRoot: dir, memoryHistoryFile: path.join(dir, 'memory/history.md')});
    const stateDb = openStateDatabase(stateFile);
    const ledgerDb = openLedgerDatabase(path.join(dir, 'ledger.db'));
    const driveDb = openDriveDb(path.join(dir, 'drive.db'), connect);
    try {
      const pragma = (db, name) => Object.values(db.prepare(`PRAGMA ${name}`).get())[0];

      assert.equal(pragma(stateDb, 'cache_size'), -8192, 'state.db uses 8 MiB private cache');
      assert.equal(pragma(stateDb, 'mmap_size'), 268435456, 'state.db keeps 256 MiB mmap reads');
      assert.equal(pragma(stateDb, 'temp_store'), 2, 'state.db keeps MEMORY temp_store');
      assert.equal(String(pragma(stateDb, 'journal_mode')).toLowerCase(), 'wal');
      assert.equal(pragma(stateDb, 'synchronous'), 1, 'NORMAL synchronous mode');
      assert.equal(pragma(stateDb, 'foreign_keys'), 1);

      assert.equal(pragma(ledgerDb, 'cache_size'), -2048, 'ledger.db uses 2 MiB private cache');
      assert.equal(pragma(ledgerDb, 'mmap_size'), 268435456);
      assert.equal(pragma(ledgerDb, 'secure_delete'), 1);

      assert.equal(pragma(driveDb, 'cache_size'), -2048, 'drive.db uses 2 MiB private cache');
      assert.equal(pragma(driveDb, 'mmap_size'), 268435456);
    } finally {
      stateDb.close();
      ledgerDb.close();
      driveDb.close();
    }
  } finally {
    rmSync(dir, {recursive: true, force: true});
  }
});

test('core and cli chunks exclude linkedom and the aux-modules barrel so idle boot avoids loading them', () => {
  const bundle = readRecord();
  const coreChunk = Object.keys(bundle.files).find(name => /^chunks\/core-/.test(name));
  const cliChunk = Object.keys(bundle.files).find(name => /^chunks\/cli-/.test(name));
  assert.ok(coreChunk, 'expected chunks/core-*');
  assert.ok(cliChunk, 'expected chunks/cli-*');

  for (const [label, chunk] of [['core', coreChunk], ['cli', cliChunk]]) {
    const closure = staticClosure(bundle, chunk);
    const packages = closure.flatMap(file => bundle.files[file].packages);
    assert.equal(packages.some(pkg => pkg.startsWith('linkedom@')), false, `${label} must not statically pull linkedom`);
    assert.equal(closure.some(file => /^chunks\/aux-modules-/.test(file)), false, `${label} must not statically pull aux-modules barrel`);
  }
});

test('live-folders lazy feed driver parses RSS feeds identically on first demand', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'aux-m3-feed-'));
  try {
    const rss = `<?xml version="1.0" encoding="UTF-8"?>
      <rss version="2.0"><channel><title>Aux Feed</title>
        <item><title>First Post</title><link>https://example.com/1</link><guid>id-1</guid></item>
      </channel></rss>`;
    const runtime = createLiveFolders({
      browser: () => ({export: async () => ({spaces: []}), apply: async () => ({ok: true})}),
      exclusive: (_id, work) => work(),
      changed: () => {},
      marksChanged: () => {},
      listChanged: () => {},
      controlRoot: () => dir,
      write: work => work(),
      accounts: () => [0],
      fetch: async () => new Response(rss, {status: 200, headers: {'content-type': 'application/rss+xml'}}),
      githubToken: async () => null,
      cloud: {enabled: () => false, read: async () => null, write: async () => {}, sha: () => ''},
    });
    const preview = await runtime.preview(0, {kind: 'feed', url: 'https://example.com/feed.xml'});
    assert.equal(preview.title, 'Aux Feed');
    assert.equal(preview.items.length, 1);
    assert.equal(preview.items[0].title, 'First Post');
    assert.equal(preview.items[0].url, 'https://example.com/1');
    await runtime.close();
  } finally {
    rmSync(dir, {recursive: true, force: true});
  }
});
