// Dedicated resumable FSEvents (`watchFs`) wiring across all four daemon watchers:
// - apps/daemon/src/sync/agent-triggers.ts
// - apps/daemon/src/memory/manager.ts
// - apps/daemon/src/native-sessions/catalog.mjs
// - vendor/aux-daemon/namespaces/code-watch.mjs
import assert from 'node:assert/strict';
import {
  appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync,
} from 'node:fs';
import {createRequire} from 'node:module';
import os from 'node:os';
import path from 'node:path';
import {Writable} from 'node:stream';
import {after, test} from 'node:test';
import {setTimeout as sleep} from 'node:timers/promises';
import {createMemoryManager} from '../src/memory/manager.ts';
import {createCatalog} from '../src/native-sessions/catalog.mjs';
import {isPositiveEventId, maxEventId, parseWatchCursor, relativePosixPath} from '../src/open-apps.ts';
import {startAgentTriggers} from '../src/sync/agent-triggers.ts';

const {createFolderWatch} = await import(new URL('../../../vendor/aux-daemon/namespaces/code-watch.mjs', import.meta.url).href);

const scratchRoots = [];
after(() => {
  for (const dir of scratchRoots) rmSync(dir, {recursive: true, force: true});
});
const makeTemp = prefix => {
  const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), prefix)));
  scratchRoots.push(dir);
  return dir;
};

const until = async (check, ms = 10_000) => {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(40)) {
    const value = await check();
    if (value) return value;
  }
  return check();
};

function makeProducers() {
  const stops = [], timers = [];
  return {
    subscribe: (register, work) => (stops.push(register(work)), () => {}),
    timer: (work, ms, repeat) => (timers.push({work, ms, repeat}), () => {}),
    stopAll: () => stops.forEach(stop => stop()),
    timers,
  };
}

/** Deterministic mock `watchFs` recording every opened stream, its options, stop calls, and letting tests emit batches. */
function makeMockWatchFs({deviceUuid = 'UUID-A', initialEventId = '100', mismatch = false} = {}) {
  const streams = [];
  const watchFs = (paths, optionsOrCb, maybeCb) => {
    const opts = typeof optionsOrCb === 'function' ? {} : (optionsOrCb ?? {});
    const cb = typeof optionsOrCb === 'function' ? optionsOrCb : maybeCb;
    const resolved = paths.map(p => (existsSync(p) ? realpathSync(p) : p));
    const uuidMismatch = mismatch || (Boolean(opts.expectedDeviceUuid) && opts.expectedDeviceUuid !== deviceUuid);
    const resumed = Boolean(opts.sinceWhen) && !uuidMismatch;
    let latest = resumed ? String(opts.sinceWhen) : initialEventId;
    let stopped = false;
    const record = {
      paths: resolved,
      options: opts,
      resumed,
      deviceUuidMismatch: uuidMismatch,
      get stopped() { return stopped; },
      stopCount: 0,
      emit(batch) {
        if (stopped) return;
        const lastEventId = batch.lastEventId ?? latest;
        if (isPositiveEventId(lastEventId)) latest = maxEventId(latest, lastEventId) ?? lastEventId;
        cb({
          deviceUuid: batch.deviceUuid ?? deviceUuid,
          lastEventId,
          mustRescan: Boolean(batch.mustRescan),
          historyDone: Boolean(batch.historyDone),
          events: (batch.events ?? []).map(ev => ({
            path: ev.path,
            eventId: ev.eventId ?? lastEventId,
            flags: ev.flags ?? 0,
            created: Boolean(ev.created),
            removed: Boolean(ev.removed),
            modified: Boolean(ev.modified),
            renamed: Boolean(ev.renamed),
            isFile: ev.isFile ?? true,
            isDir: Boolean(ev.isDir),
            isSymlink: Boolean(ev.isSymlink),
            mustScanSubDirs: Boolean(ev.mustScanSubDirs),
            rootChanged: Boolean(ev.rootChanged),
            historyDone: Boolean(ev.historyDone),
          })),
        });
      },
      handle: {
        paths: resolved,
        deviceUuid,
        deviceUuidMismatch: uuidMismatch,
        resumed,
        stop() {
          record.stopCount++;
          stopped = true;
        },
        flush() {},
        currentEventId() { return latest; },
      },
    };
    streams.push(record);
    return record.handle;
  };
  return {watchFs, streams};
}

/** Tries to load the locally compiled native utilities addon if present so we also run real FSEvents end-to-end checks. */
function loadRealWatchFs() {
  const addonPath = new URL('../../macos-utilities-addon/.build/aux-macos-utilities.node', import.meta.url).pathname;
  if (!existsSync(addonPath)) return undefined;
  try {
    const req = createRequire(import.meta.url);
    const mod = req(addonPath);
    return typeof mod?.watchFs === 'function' ? mod.watchFs.bind(mod) : undefined;
  } catch {
    return undefined;
  }
}

test('watch cursor and relative path helpers validate uint64 ids and canonical boundaries', () => {
  assert.equal(isPositiveEventId('1'), true);
  assert.equal(isPositiveEventId('18446744073709551615'), true);
  assert.equal(isPositiveEventId('0'), false);
  assert.equal(isPositiveEventId('-5'), false);
  assert.equal(isPositiveEventId('012'), false);
  assert.equal(maxEventId('9', '10'), '10');
  assert.equal(maxEventId('9007199254740993', '9007199254740994'), '9007199254740994');
  assert.deepEqual(parseWatchCursor({eventId: '42', deviceUuid: 'DEV-1'}), {eventId: '42', deviceUuid: 'DEV-1'});
  assert.deepEqual(parseWatchCursor({eventId: '42', deviceUuid: null}), {eventId: '42', deviceUuid: null});
  assert.equal(parseWatchCursor({eventId: '0', deviceUuid: 'DEV-1'}), undefined);
  assert.equal(parseWatchCursor({eventId: '42', deviceUuid: ''}), undefined);
  assert.equal(parseWatchCursor(null), undefined);

  assert.equal(relativePosixPath('/tmp/root', '/tmp/root'), '');
  assert.equal(relativePosixPath('/tmp/root/', '/tmp/root/a/b.md'), 'a/b.md');
  assert.equal(relativePosixPath('/tmp/root', '/tmp/root2/a.md'), undefined);
  assert.equal(relativePosixPath('/', '/a/b.md'), 'a/b.md');
});

test('agent-triggers: watchFs resumes from durable checkpoint, commits only after sync, reconciles on mustRescan/mismatch, and stops non-blockingly', () => {
  const root = makeTemp('aux-watchfs-agent-');
  const taskDir = path.join(root, 'task');
  const projDir = path.join(root, 'proj');
  mkdirSync(path.join(taskDir, 'memory'), {recursive: true});
  mkdirSync(projDir, {recursive: true});

  const savedByAccount = new Map();
  const writes = [];
  const checkpoint = {
    read: id => savedByAccount.get(id),
    write: (id, cursor) => {
      savedByAccount.set(id, cursor);
      writes.push([id, cursor]);
    },
  };

  // Run 1: fresh start, emits events, commits ONLY when commitCheckpoint(id, snap) is called.
  const mock1 = makeMockWatchFs({deviceUuid: 'VOL-1', initialEventId: '500'});
  const prod1 = makeProducers();
  const asked1 = [];
  const triggers1 = startAgentTriggers({
    producers: prod1,
    accounts: () => [0],
    enabled: () => true,
    taskRoot: () => taskDir,
    projectWorkspaces: () => [{id: 'site', created_at: 100, workspace_path: projDir}],
    schedule: (id, ms) => asked1.push([id, ms]),
    watchFs: mock1.watchFs,
    checkpoint,
    pollMs: 3_600_000,
  });

  assert.equal(mock1.streams.length, 2, 'task root watcher + project workspace watcher');
  const [taskStream1, projStream1] = mock1.streams;
  assert.equal(taskStream1.options.sinceWhen, undefined);

  // Ignored file never schedules a pass, nor writes a checkpoint.
  taskStream1.emit({lastEventId: '505', events: [{path: path.join(taskDir, 'memory/.local-memory/cache.md'), modified: true}]});
  assert.deepEqual(asked1, []);
  assert.equal(writes.length, 0);

  // Watched file schedules pass, STILL does not persist checkpoint until durable commit.
  taskStream1.emit({lastEventId: '510', events: [{path: path.join(taskDir, 'memory/USER.md'), modified: true}]});
  assert.deepEqual(asked1, [[0, undefined]]);
  assert.equal(writes.length, 0, 'checkpoint must NOT be persisted on event receipt');

  // Snapshot before pass starts; another event arrives mid-pass; commit uses snapshot (510), never skipping 520!
  const snapBeforePass = triggers1.snapshotCheckpoint(0);
  assert.deepEqual(snapBeforePass, {eventId: '510', deviceUuid: 'VOL-1'});
  taskStream1.emit({lastEventId: '520', events: [{path: path.join(taskDir, 'AGENTS.md'), modified: true}]});
  triggers1.commitCheckpoint(0, snapBeforePass);
  assert.deepEqual(savedByAccount.get(0), {eventId: '510', deviceUuid: 'VOL-1'});

  // mustRescan triggers immediate reconcile (ms === 0).
  asked1.length = 0;
  taskStream1.emit({lastEventId: '525', mustRescan: true, events: []});
  assert.deepEqual(asked1, [[0, 0]]);

  // Project workspace watcher ignores nested or non-project files and accepts direct AGENTS.md / MEMORY.md.
  asked1.length = 0;
  projStream1.emit({lastEventId: '526', events: [{path: path.join(projDir, 'sub/AGENTS.md'), modified: true}]});
  projStream1.emit({lastEventId: '527', events: [{path: path.join(projDir, 'notes.md'), modified: true}]});
  assert.deepEqual(asked1, []);
  projStream1.emit({lastEventId: '528', events: [{path: path.join(projDir, 'MEMORY.md'), modified: true}]});
  assert.deepEqual(asked1, [[0, undefined]]);

  // Non-blocking stop actually calls handle.stop() on watchFs (unlike fs.watch fallback) and ignores post-stop events.
  prod1.stopAll();
  assert.equal(taskStream1.stopCount, 1);
  assert.equal(projStream1.stopCount, 1);
  asked1.length = 0;
  taskStream1.emit({lastEventId: '530', events: [{path: path.join(taskDir, 'SOUL.md'), modified: true}]});
  assert.deepEqual(asked1, []);

  // Run 2: restart resumes from durable checkpoint {eventId: '510', deviceUuid: 'VOL-1'}.
  const mock2 = makeMockWatchFs({deviceUuid: 'VOL-1', initialEventId: '600'});
  const prod2 = makeProducers();
  const asked2 = [];
  startAgentTriggers({
    producers: prod2,
    accounts: () => [0],
    enabled: () => true,
    taskRoot: () => taskDir,
    schedule: (id, ms) => asked2.push([id, ms]),
    watchFs: mock2.watchFs,
    checkpoint,
    pollMs: 3_600_000,
  });
  assert.equal(mock2.streams[0].options.sinceWhen, '510');
  assert.equal(mock2.streams[0].options.expectedDeviceUuid, 'VOL-1');
  assert.equal(mock2.streams[0].resumed, true);
  assert.deepEqual(asked2, [], 'clean resume does not force blind reconcile');
  prod2.stopAll();

  // Run 3: volume UUID mismatch triggers immediate reconcile (ms === 0).
  const mock3 = makeMockWatchFs({deviceUuid: 'VOL-2', initialEventId: '20'});
  const prod3 = makeProducers();
  const asked3 = [];
  startAgentTriggers({
    producers: prod3,
    accounts: () => [0],
    enabled: () => true,
    taskRoot: () => taskDir,
    schedule: (id, ms) => asked3.push([id, ms]),
    watchFs: mock3.watchFs,
    checkpoint,
    pollMs: 3_600_000,
  });
  assert.equal(mock3.streams[0].deviceUuidMismatch, true);
  assert.deepEqual(asked3, [[0, 0]], 'deviceUuidMismatch triggers immediate reconcile');
  prod3.stopAll();
});

test('memory/manager: watchFs persists cursor only after durable helper sync, handles mid-sync edits, resumes, and reconciles on mismatch/mustRescan', async () => {
  const dir = makeTemp('aux-watchfs-memory-');
  writeFileSync(path.join(dir, 'MEMORY.md'), '# Memory\n\nInitial note.\n');
  const cursorPath = path.join(dir, '.local-memory', 'fsevents-cursor.json');

  let syncCalls = 0, failNextSync = false, holdSync = null;
  const makeHelper = () => ({
    start: (_accountId, io) => {
      let finish;
      return {
        done: new Promise(resolve => { finish = resolve; }),
        close: () => finish({exitCode: 0, signal: null}),
        kill: () => finish({exitCode: null, signal: 'SIGTERM'}),
        stdin: new Writable({
          write(chunk, _enc, next) {
            const req = JSON.parse(chunk.toString());
            const reply = payload => io.onStdout(Buffer.from(`${JSON.stringify({id: req.id, ...payload})}\n`));
            if (req.method === 'accelerator') reply({result: {accelerator: 'ready'}});
            else if (req.method === 'sync') {
              syncCalls++;
              if (failNextSync) {
                failNextSync = false;
                reply({error: {message: 'disk full'}});
              } else if (holdSync) {
                const release = () => reply({result: {}});
                holdSync(release);
                holdSync = null;
              } else {
                reply({result: {}});
              }
            } else {
              reply({result: {count: 1, indexing: false, error: null, processedFiles: 1, totalFiles: 1}});
            }
            next();
          },
        }),
      };
    },
  });

  // Run 1: initial rebuild writes cursor 1000 only after helper sync completes.
  const mock1 = makeMockWatchFs({deviceUuid: 'MEM-VOL-1', initialEventId: '1000'});
  const mgr1 = createMemoryManager({launcher: () => { throw new Error('unused'); }, helper: makeHelper(), memoryDir: () => dir, watchFs: mock1.watchFs});
  const mem1 = mgr1.forAccount(0);
  try {
    await mem1.startRebuild();
    await until(() => !mem1.indexing && existsSync(cursorPath));
    assert.deepEqual(JSON.parse(readFileSync(cursorPath, 'utf8')), {eventId: '1000', deviceUuid: 'MEM-VOL-1'});
    const stream = mock1.streams[0];

    // Ignored .local-memory write must NOT trigger sync or touch cursor.
    const beforeIgnored = syncCalls;
    stream.emit({lastEventId: '1005', events: [{path: cursorPath, modified: true}]});
    await sleep(900);
    assert.equal(syncCalls, beforeIgnored);

    // Failed sync must NOT advance durable cursor.
    failNextSync = true;
    stream.emit({lastEventId: '1010', events: [{path: path.join(dir, 'notes.md'), modified: true}]});
    await until(() => syncCalls > beforeIgnored);
    await until(() => !mem1.indexing);
    assert.deepEqual(JSON.parse(readFileSync(cursorPath, 'utf8')), {eventId: '1000', deviceUuid: 'MEM-VOL-1'}, 'failed sync leaves durable cursor unchanged');

    // Mid-sync edit: first sync commits 1020, follow-up sync commits 1030.
    let releaseFirst;
    holdSync = release => { releaseFirst = release; };
    await mem1.startRebuild(); // clears failure backoff and starts sync
    await until(() => Boolean(releaseFirst));
    stream.emit({lastEventId: '1030', events: [{path: path.join(dir, 'later.md'), created: true, modified: true}]});
    releaseFirst();
    await until(() => !mem1.indexing);
    // Wait for debounced follow-up sync for 1030.
    await until(() => JSON.parse(readFileSync(cursorPath, 'utf8')).eventId === '1030', 5000);
    assert.deepEqual(JSON.parse(readFileSync(cursorPath, 'utf8')), {eventId: '1030', deviceUuid: 'MEM-VOL-1'});
  } finally {
    await mgr1.close();
  }
  assert.equal(mock1.streams[0].stopCount, 1, 'close stops watchFs handle');

  // Run 2: restart resumes with saved cursor {sinceWhen: '1030', expectedDeviceUuid: 'MEM-VOL-1'}.
  const mock2 = makeMockWatchFs({deviceUuid: 'MEM-VOL-1', initialEventId: '2000'});
  const mgr2 = createMemoryManager({launcher: () => { throw new Error('unused'); }, helper: makeHelper(), memoryDir: () => dir, watchFs: mock2.watchFs});
  try {
    await mgr2.forAccount(0).flushIfIndexed();
    assert.equal(mock2.streams[0].options.sinceWhen, '1030');
    assert.equal(mock2.streams[0].options.expectedDeviceUuid, 'MEM-VOL-1');
    // mustRescan triggers reconcile sync.
    const beforeRescan = syncCalls;
    mock2.streams[0].emit({lastEventId: '2050', mustRescan: true, events: []});
    await until(() => syncCalls > beforeRescan && !mgr2.forAccount(0).indexing, 5000);
    assert.equal(JSON.parse(readFileSync(cursorPath, 'utf8')).eventId, '2050');
  } finally {
    await mgr2.close();
  }
});

test('native-sessions/catalog: watchFs persists cursors after catalog persist, isolates stores without global catchUp, and resumes cleanly', async () => {
  const scratch = makeTemp('aux-watchfs-catalog-');
  const home = path.join(scratch, 'home');
  const project = path.join(scratch, 'app');
  const cacheFile = path.join(scratch, 'cache', 'native-sessions.jsonl');
  const cursorFile = `${cacheFile}.cursors.json`;
  mkdirSync(project, {recursive: true});

  const claudeSessions = path.join(home, '.claude', 'projects', project.replace(/[^A-Za-z0-9-]/g, '-'));
  mkdirSync(claudeSessions, {recursive: true});
  const writeClaudeSession = (id, prompt, atMs = Date.parse('2026-12-01')) => {
    const rec = (uuid, parentUuid, type, message, at) => JSON.stringify({
      uuid, parentUuid, sessionId: id, cwd: project, entrypoint: 'cli', type, timestamp: new Date(at).toISOString(), message,
    });
    writeFileSync(path.join(claudeSessions, `${id}.jsonl`), `${rec('u1', null, 'user', {role: 'user', content: prompt}, atMs)}\n${
      rec('a1', 'u1', 'assistant', {id: 'm1', model: 'claude-sonnet-5', role: 'assistant', content: [{type: 'text', text: 'Done.'}]}, atMs + 1000)}\n`);
  };
  writeClaudeSession('s-1', 'Initial task');

  const ctx = () => ({home, env: {}, runRoot: path.join(scratch, 'runs'), auxLogins: {claude: [], codex: []}});

  // Run 1: scan opens fresh watchFs stream, settle reconciles and persists cursor.
  const mock1 = makeMockWatchFs({deviceUuid: 'CAT-VOL-1', initialEventId: '300'});
  const changes1 = [], listings1 = [];
  const cat1 = createCatalog({
    ctx, agentOf: async () => undefined, cacheFile, watchFs: mock1.watchFs,
    changed: stores => changes1.push(stores),
    log: {debug: (_msg, id, found) => listings1.push([id, found])},
  });
  try {
    await cat1.scan({refresh: true});
    await cat1.settled();
    assert.equal(mock1.streams.length, 1);
    const claudeStream = mock1.streams[0];
    // Initial fresh watchFs schedules one settle for the newly added store; cursor is written once settle finishes.
    await until(() => existsSync(cursorFile), 6000);
    const saved1 = JSON.parse(readFileSync(cursorFile, 'utf8'));
    assert.equal(saved1.version, 1);
    const storeId = Object.keys(saved1.stores)[0];
    assert.ok(storeId.startsWith('claude:'));
    assert.deepEqual(saved1.stores[storeId], {eventId: '300', deviceUuid: 'CAT-VOL-1'});

    // Unrelated file outside watched targets (e.g. ~/.claude/unrelated.txt) does NOT trigger settle.
    const listCountBefore = listings1.length;
    claudeStream.emit({lastEventId: '310', events: [{path: path.join(home, '.claude', 'unrelated.txt'), modified: true}]});
    await sleep(1700);
    assert.equal(listings1.length, listCountBefore, 'unrelated sibling file outside store watch targets does not trigger settle');

    // Adding a second store (pi) must NOT close or reset the existing Claude watchFs stream.
    const piDir = path.join(home, '.pi', 'agent', 'sessions');
    mkdirSync(piDir, {recursive: true});
    const piSession = path.join(piDir, 'p-1.jsonl');
    writeFileSync(piSession, `${JSON.stringify({type: 'session', id: 'p-1', timestamp: '2026-12-01T00:00:00Z', cwd: project})}\n${
      JSON.stringify({type: 'message', id: 'm1', parentId: null, timestamp: '2026-12-01T00:00:01Z', message: {role: 'user', content: 'Pi session'}})}\n`);
    await cat1.scan({refresh: true});
    await cat1.settled();
    assert.equal(claudeStream.stopCount, 0, 'existing store dedicated watchFs stream is untouched when another store is added');
    assert.equal(mock1.streams.length, 2, 'second store gets its own dedicated watchFs stream');

    // Real session append triggers settle, persists catalog, and advances cursor to 320.
    appendFileSync(path.join(claudeSessions, 's-1.jsonl'), `${JSON.stringify({
      uuid: 'u2', parentUuid: 'a1', sessionId: 's-1', cwd: project, entrypoint: 'cli', type: 'user',
      timestamp: new Date(Date.parse('2026-12-02')).toISOString(), message: {role: 'user', content: 'Follow up'},
    })}\n`);
    changes1.length = 0;
    claudeStream.emit({lastEventId: '320', events: [{path: path.join(claudeSessions, 's-1.jsonl'), modified: true}]});
    // Stop only after the append has been reported and both streams have committed.
    // The first scan of the new store can finish after the Claude notification.
    assert.ok(await until(() => changes1.some(stores => stores?.includes(storeId))), 'missing Claude change');
    assert.ok(await until(() => {
      const {stores} = JSON.parse(readFileSync(cursorFile, 'utf8'));
      return stores[storeId]?.eventId === '320' && Object.keys(stores).some(id => id.startsWith('pi:'));
    }), 'both store cursors must be durable before restart');
  } finally {
    cat1.stop();
  }
  assert.equal(mock1.streams[0].stopCount, 1);

  // Run 2: watch() loads saved cursor, resumes cleanly without blind settle, and replays offline event.
  const mock2 = makeMockWatchFs({deviceUuid: 'CAT-VOL-1', initialEventId: '400'});
  const listings2 = [], changes2 = [];
  const cat2 = createCatalog({
    ctx, agentOf: async () => undefined, cacheFile, watchFs: mock2.watchFs,
    changed: stores => changes2.push(stores),
    log: {debug: (_msg, id, found) => listings2.push([id, found])},
  });
  try {
    await cat2.watch();
    const claudeStream2 = mock2.streams.find(s => s.paths.some(p => p.includes('.claude')));
    assert.ok(claudeStream2, 'claude stream opened on watch()');
    assert.equal(claudeStream2.options.sinceWhen, '320');
    assert.equal(claudeStream2.options.expectedDeviceUuid, 'CAT-VOL-1');
    assert.equal(claudeStream2.resumed, true);
    await sleep(1700);
    assert.equal(listings2.filter(([id]) => id.startsWith('claude:')).length, 0, 'clean resumed watch does not run redundant blind catchUp settle');

    // Offline write replayed by FSEvents triggers settle and updates catalog + cursor (committed before changed fires).
    writeClaudeSession('s-2', 'Offline session', Date.parse('2026-12-03'));
    claudeStream2.emit({lastEventId: '350', historyDone: true, events: [{path: path.join(claudeSessions, 's-2.jsonl'), created: true}]});
    await until(() => changes2.some(stores => stores?.some(id => id.startsWith('claude:'))), 6000);
    assert.ok(cat2.rows().some(r => r.nativeId === 's-2'));
    const saved2 = JSON.parse(readFileSync(cursorFile, 'utf8'));
    const storeId = Object.keys(saved2.stores).find(k => k.startsWith('claude:'));
    assert.equal(saved2.stores[storeId].eventId, '350');
  } finally {
    cat2.stop();
  }

  // Run 3: deviceUuidMismatch triggers automatic settle reconcile.
  const mock3 = makeMockWatchFs({deviceUuid: 'CAT-VOL-2', initialEventId: '15'});
  const listings3 = [];
  const cat3 = createCatalog({
    ctx, agentOf: async () => undefined, cacheFile, watchFs: mock3.watchFs,
    log: {debug: (_msg, id, found) => listings3.push([id, found])},
  });
  try {
    await cat3.watch();
    const claudeStream3 = mock3.streams.find(s => s.paths.some(p => p.includes('.claude')));
    assert.equal(claudeStream3.deviceUuidMismatch, true);
    await until(() => {
      const saved = JSON.parse(readFileSync(cursorFile, 'utf8'));
      const storeId = Object.keys(saved.stores).find(k => k.startsWith('claude:'));
      return saved.stores[storeId]?.deviceUuid === 'CAT-VOL-2';
    }, 6000);
    assert.ok(listings3.some(([id]) => id.startsWith('claude:')));
    const saved3 = JSON.parse(readFileSync(cursorFile, 'utf8'));
    const storeId = Object.keys(saved3.stores).find(k => k.startsWith('claude:'));
    assert.deepEqual(saved3.stores[storeId], {eventId: '15', deviceUuid: 'CAT-VOL-2'});
  } finally {
    cat3.stop();
  }
});

test('code-watch: watchFs classifies created/modified/ignored/mustRescan events, stops cleanly, and falls back to fs.watch when absent', async () => {
  const repo = makeTemp('aux-watchfs-code-');
  const mock = makeMockWatchFs({deviceUuid: 'CODE-VOL', initialEventId: '700'});
  const batches = [], notified = [];
  const fw = createFolderWatch({
    changed: (root, changes) => batches.push({root, changes}),
    notify: (accountId, sessionId) => notified.push([accountId, sessionId]),
    key: (a, s) => `${a}:${s}`,
    watchFs: mock.watchFs,
  });
  try {
    assert.equal(fw.watchFolder(repo, 1, 'chat-1'), true);
    assert.equal(fw.isWatching(repo), true);
    assert.equal(mock.streams.length, 1);
    const stream = mock.streams[0];

    // Ignored paths produce no batch.
    stream.emit({lastEventId: '701', events: [
      {path: path.join(repo, 'node_modules/pkg/index.js'), modified: true},
      {path: path.join(repo, '.git/objects/ab/cd'), created: true},
    ]});
    await sleep(500);
    assert.equal(batches.length, 0);

    // Modified file -> changedPaths, files=false.
    stream.emit({lastEventId: '702', events: [{path: path.join(repo, 'src/app.ts'), modified: true}]});
    await until(() => batches.length === 1, 3000);
    assert.deepEqual(batches[0].changes, {
      metadata: false, files: false, fullRescan: false, renamePaths: [], changedPaths: ['src/app.ts'],
    });
    assert.deepEqual(notified, [[1, 'chat-1']]);

    // Created file -> renamePaths, files=true.
    stream.emit({lastEventId: '703', events: [{path: path.join(repo, 'src/new.ts'), created: true}]});
    await until(() => batches.length === 2, 3000);
    assert.deepEqual(batches[1].changes, {
      metadata: false, files: true, fullRescan: false, renamePaths: ['src/new.ts'], changedPaths: [],
    });

    // mustRescan -> fullRescan + metadata + files.
    stream.emit({lastEventId: '704', mustRescan: true, events: []});
    await until(() => batches.length === 3, 3000);
    assert.deepEqual(batches[2].changes, {
      metadata: true, files: true, fullRescan: true, renamePaths: [], changedPaths: [],
    });
  } finally {
    fw.stop();
  }
  assert.equal(mock.streams[0].stopCount, 1);

  // Fallback to fs.watch when watchFs is null.
  const fallbackBatches = [];
  const fb = createFolderWatch({
    changed: (root, changes) => fallbackBatches.push({root, changes}),
    notify: () => {},
    key: (a, s) => `${a}:${s}`,
    watchFs: null,
  });
  try {
    assert.equal(fb.watchFolder(repo, 1, 'chat-fb'), true);
    assert.equal(fb.isWatching(repo), true);
  } finally {
    fb.stop();
  }
});

const realWatchFs = loadRealWatchFs();

test('real native watchFs: final-write-with-no-follow-up survives concurrent watcher churn and stop() is non-blocking', {skip: !realWatchFs && 'build apps/macos-utilities-addon/.build/aux-macos-utilities.node to run real FSEvents checks'}, async () => {
  const root = makeTemp('aux-watchfs-real-');
  const taskDir = path.join(root, 'task');
  const repoDir = path.join(root, 'repo');
  const churnDir = path.join(root, 'churn');
  mkdirSync(path.join(taskDir, 'memory'), {recursive: true});
  mkdirSync(repoDir, {recursive: true});
  mkdirSync(churnDir, {recursive: true});

  const prod = makeProducers();
  const saved = new Map();
  const asked = [];
  const codeBatches = [];

  const triggers = startAgentTriggers({
    producers: prod,
    accounts: () => [0],
    enabled: () => true,
    taskRoot: () => taskDir,
    schedule: (id, ms) => asked.push([id, ms]),
    watchFs: realWatchFs,
    checkpoint: {
      read: id => saved.get(id),
      write: (id, cursor) => saved.set(id, cursor),
    },
    pollMs: 3_600_000,
  });
  const fw = createFolderWatch({
    changed: (r, changes) => codeBatches.push({r, changes}),
    notify: () => {},
    key: (a, s) => `${a}:${s}`,
    watchFs: realWatchFs,
  });
  fw.watchFolder(repoDir, 0, 's1');

  try {
    // Allow streams to arm, then create+stop 10 unrelated watchers concurrently with a single final write (no follow-up).
    await sleep(150);
    const tempWatchers = [];
    for (let i = 0; i < 10; i++) {
      const sub = path.join(churnDir, `d-${i}`);
      mkdirSync(sub, {recursive: true});
      tempWatchers.push(realWatchFs([sub], {latencyMs: 50}, () => {}));
    }
    writeFileSync(path.join(taskDir, 'memory/final.md'), '# Final single write\n');
    writeFileSync(path.join(repoDir, 'hello.ts'), 'export const x = 1;\n');
    for (const w of tempWatchers) w.stop();

    assert.ok(await until(() => asked.length > 0, 5000), 'agent-triggers saw the single final write despite concurrent watcher churn');
    assert.ok(await until(() => codeBatches.some(b => b.changes.renamePaths.includes('hello.ts') || b.changes.changedPaths.includes('hello.ts')), 5000),
      'code-watch saw the single final write despite concurrent watcher churn');

    // Commit durable checkpoint, stop, write offline, and restart to verify resumable replay.
    const snap = triggers.snapshotCheckpoint(0);
    assert.ok(snap && isPositiveEventId(snap.eventId));
    triggers.commitCheckpoint(0, snap);

    const stopStart = performance.now();
    prod.stopAll();
    fw.stop();
    const stopMs = performance.now() - stopStart;
    assert.ok(stopMs < 100, `non-blocking stop took ${stopMs.toFixed(2)} ms`);

    // Offline write while stopped.
    await sleep(120);
    writeFileSync(path.join(taskDir, 'AGENTS.md'), '# Written while offline\n');
    await sleep(120);

    const prod2 = makeProducers();
    const asked2 = [];
    try {
      startAgentTriggers({
        producers: prod2,
        accounts: () => [0],
        enabled: () => true,
        taskRoot: () => taskDir,
        schedule: (id, ms) => asked2.push([id, ms]),
        watchFs: realWatchFs,
        checkpoint: {
          read: id => saved.get(id),
          write: (id, cursor) => saved.set(id, cursor),
        },
        pollMs: 3_600_000,
      });
      assert.ok(await until(() => asked2.length > 0, 5000), 'restarted agent-triggers replayed offline write via sinceWhen');
    } finally {
      prod2.stopAll();
    }
  } finally {
    prod.stopAll();
    fw.stop();
  }
});
