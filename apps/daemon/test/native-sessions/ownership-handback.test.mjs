import assert from 'node:assert/strict';
import {closeSync, mkdirSync, mkdtempSync, openSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {after, test} from 'node:test';
import piReader from '../../src/native-sessions/readers/pi.mjs';
import droidReader from '../../src/native-sessions/readers/droid.mjs';
import cursorReader from '../../src/native-sessions/readers/cursor.mjs';
import grokReader from '../../src/native-sessions/readers/grok.mjs';
import opencodeReader from '../../src/native-sessions/readers/opencode.mjs';
import codexReader from '../../src/native-sessions/readers/codex.mjs';
import acpReader from '../../src/native-sessions/readers/acp.mjs';
import {API, createAuxProviderCli} from '../../src/provider-cli/aux-daemon.mjs';

const scratch = mkdtempSync(path.join(tmpdir(), 'aux-ownership-'));
after(() => rmSync(scratch, {recursive: true, force: true}));

test('Pi, Droid, Cursor, Grok, and OpenCode owner() respect ctx.ours and never self-fork within 5 seconds of Aux writing', async () => {
  const mine = async pid => pid === process.pid;
  const external = async () => false;

  // Pi
  const piFile = path.join(scratch, 'pi-session.jsonl');
  writeFileSync(piFile, '{"type":"session","id":"p1"}\n');
  const piWriteAt = Date.now();
  const piHandle = openSync(piFile, 'r');
  try {
    assert.deepEqual(await piReader.owner({nativeId: 'p1', path: piFile}, {id: 'pi', root: scratch}, {ours: mine}), {state: 'none'});
    assert.deepEqual(await piReader.owner({nativeId: 'p1', path: piFile}, {id: 'pi', root: scratch}, {ours: external}), {state: 'running', holder: 'Pi'});
  } finally { closeSync(piHandle); }
  assert.deepEqual(await piReader.owner({nativeId: 'p1', path: piFile}, {id: 'pi', root: scratch}, {ours: mine, lastWriteAt: piWriteAt}), {state: 'none'});

  // Droid
  const droidFile = path.join(scratch, 'droid-session.jsonl');
  writeFileSync(droidFile, '{"type":"session_start","id":"d1"}\n');
  const droidWriteAt = Date.now();
  const droidHandle = openSync(droidFile, 'r');
  try {
    assert.deepEqual(await droidReader.owner({nativeId: 'd1', path: droidFile}, {id: 'droid', root: scratch}, {ours: mine}), {state: 'none'});
    assert.deepEqual(await droidReader.owner({nativeId: 'd1', path: droidFile}, {id: 'droid', root: scratch}, {ours: external}), {state: 'running', holder: 'Droid'});
  } finally { closeSync(droidHandle); }
  assert.deepEqual(await droidReader.owner({nativeId: 'd1', path: droidFile}, {id: 'droid', root: scratch}, {ours: mine, lastWriteAt: droidWriteAt}), {state: 'none'});

  // Cursor: print mode exits immediately leaving fresh store.db-wal with zero holders — must NOT drop session when ctx.ours is supplied
  const cursorDir = path.join(scratch, 'cursor-chat');
  mkdirSync(cursorDir, {recursive: true});
  const cursorDb = path.join(cursorDir, 'store.db');
  const cursorWal = path.join(cursorDir, 'store.db-wal');
  writeFileSync(cursorDb, '');
  writeFileSync(cursorWal, '');
  assert.deepEqual(await cursorReader.owner({nativeId: 'c1', path: cursorDir}, {id: 'cursor', root: scratch}, {ours: mine}), {state: 'none'});
  const cursorHandle = openSync(cursorDb, 'r');
  try {
    assert.deepEqual(await cursorReader.owner({nativeId: 'c1', path: cursorDir}, {id: 'cursor', root: scratch}, {ours: mine}), {state: 'none'});
    assert.deepEqual(await cursorReader.owner({nativeId: 'c1', path: cursorDir}, {id: 'cursor', root: scratch}, {ours: external}), {state: 'running', holder: 'Cursor'});
  } finally { closeSync(cursorHandle); }

  // Grok
  const grokRoot = path.join(scratch, 'grok-root');
  const grokSess = path.join(grokRoot, 's1');
  mkdirSync(grokSess, {recursive: true});
  writeFileSync(path.join(grokSess, 'updates.jsonl'), '');
  writeFileSync(path.join(grokRoot, 'active_sessions.json'), JSON.stringify([{session_id: 'g1', pid: process.pid}]));
  assert.deepEqual(await grokReader.owner({nativeId: 'g1', path: grokSess}, {id: 'grok', root: grokRoot}, {ours: mine}), {state: 'none'});
  assert.deepEqual(await grokReader.owner({nativeId: 'g1', path: grokSess}, {id: 'grok', root: grokRoot}, {ours: external}), {state: 'running', holder: 'Grok'});

  // OpenCode
  const ocDbPath = path.join(scratch, 'opencode.db');
  const ocDb = new DatabaseSync(ocDbPath);
  const ocNow = Date.now();
  ocDb.exec('CREATE TABLE session_v2 (id TEXT PRIMARY KEY, time_busy INTEGER, time_idle INTEGER, time_suspended INTEGER, time_updated INTEGER)');
  ocDb.prepare('INSERT INTO session_v2 VALUES (?, ?, ?, NULL, ?)').run('ses_1', ocNow, ocNow - 1000, ocNow);
  try {
    assert.deepEqual(await opencodeReader.owner({nativeId: 'ses_1', data: {source: 'v2'}}, {id: 'opencode', root: ocDbPath}, {ours: mine}), {state: 'none'});
    assert.deepEqual(await opencodeReader.owner({nativeId: 'ses_1', data: {source: 'v2'}}, {id: 'opencode', root: ocDbPath}, {ours: external}), {state: 'running', holder: 'OpenCode'});
  } finally { ocDb.close(); }
});

test('Codex loaded-threads.json parses JSON strictly and verifies PID liveness + ctx.ours', async () => {
  const root = path.join(scratch, 'codex-home');
  const daemonDir = path.join(root, 'app-server-daemon');
  mkdirSync(daemonDir, {recursive: true});
  const store = {id: 'codex', root};
  const entry = {nativeId: 'thr_1', path: path.join(root, 'rollout.jsonl')};

  // Substring collision ("thr_10" must not match "thr_1")
  writeFileSync(path.join(daemonDir, 'loaded-threads.json'), JSON.stringify([{threadId: 'thr_10'}]));
  assert.deepEqual(await codexReader.owner(entry, store, {}), {state: 'none'});

  // Dead PID -> stale file -> none
  writeFileSync(path.join(daemonDir, 'loaded-threads.json'), JSON.stringify([{threadId: 'thr_1', pid: 99999999}]));
  assert.deepEqual(await codexReader.owner(entry, store, {}), {state: 'none'});

  // Live external PID -> openElsewhere
  writeFileSync(path.join(daemonDir, 'loaded-threads.json'), JSON.stringify([{threadId: 'thr_1', pid: process.pid}]));
  assert.deepEqual(await codexReader.owner(entry, store, {ours: async () => false}), {state: 'openElsewhere', holder: 'Codex'});

  // Live Aux PID -> none
  assert.deepEqual(await codexReader.owner(entry, store, {ours: async pid => pid === process.pid}), {state: 'none'});

  // daemon.pid dead -> none even when entry has no pid field
  writeFileSync(path.join(daemonDir, 'loaded-threads.json'), JSON.stringify([{threadId: 'thr_1'}]));
  writeFileSync(path.join(daemonDir, 'daemon.pid'), '99999999\n');
  assert.deepEqual(await codexReader.owner(entry, store, {}), {state: 'none'});
});

test('ACP resume supports fx and warmSpec keeps same key across ACP/Muse model and effort changes while notifyToolsChanged fires listeners', async () => {
  assert.deepEqual(acpReader.resume('fx', {nativeId: 'fx-123', cwd: '/repo'}), {
    argv: ['fx', 'session', 'resume', 'fx-123'],
    cwd: '/repo',
  });

  // Verify ACP and Muse warm keys do not hash model or effort
  const runs = mkdtempSync(path.join(scratch, 'runs-warm-'));
  const seenKeys = [];
  let notified = 0;
  class S {
    #resolve; #p;
    constructor() { this.#p = new Promise(r => { this.#resolve = r; }); }
    push() {}
    end() { this.#resolve(); }
    result() { return this.#p; }
  }
  const cli = createAuxProviderCli({
    log: {warn() {}},
    detect: async () => ({directories: [], providers: [
      {id: 'opencode', state: 'ready', path: '/bin/echo', models: [{id: 'm1', efforts: ['low', 'high']}, {id: 'm2', efforts: ['low', 'high']}]},
      {id: 'muse', state: 'ready', path: '/bin/echo', models: [{id: 'e1', efforts: ['low', 'high']}, {id: 'e2', efforts: ['low', 'high']}]},
    ]}),
    run: async function* (request) {
      seenKeys.push({provider: request.provider, key: request.warm?.key});
      const off = request.mcp?.onToolsChanged?.(() => { notified++; });
      cli.notifyToolsChanged('warm-chat');
      off?.();
      yield {type: 'text', delta: 'ok'};
      yield {type: 'done', reason: 'end'};
    },
  });
  // Without mcpOrigin, session.binding is not rotated by the stub runner not parking in rpc.mjs, isolating warmSpec hashing.
  cli.start({runRoot: runs});
  try {
    const scope = {tools: () => []};
    await cli.stream({id: 'm1', api: API, provider: 'opencode-cli'}, {messages: [{role: 'user', content: '1'}]}, {sessionId: 'warm-chat', reasoning: 'low', auxProviderCli: scope}, () => new S()).result();
    await cli.stream({id: 'm2', api: API, provider: 'opencode-cli'}, {messages: [{role: 'user', content: '2'}]}, {sessionId: 'warm-chat', reasoning: 'high', auxProviderCli: scope}, () => new S()).result();
    await cli.stream({id: 'e1', api: API, provider: 'muse-cli'}, {messages: [{role: 'user', content: '1'}]}, {sessionId: 'warm-chat', reasoning: 'low', auxProviderCli: scope}, () => new S()).result();
    await cli.stream({id: 'e2', api: API, provider: 'muse-cli'}, {messages: [{role: 'user', content: '2'}]}, {sessionId: 'warm-chat', reasoning: 'high', auxProviderCli: scope}, () => new S()).result();

    assert.equal(seenKeys[0].key, seenKeys[1].key, 'ACP warm key stays stable across model and effort switches');
    assert.equal(seenKeys[2].key, seenKeys[3].key, 'Muse warm key stays stable across model and effort switches');
  } finally {
    await cli.stop();
  }

  // With mcpOrigin, verify notifyToolsChanged reaches active CLI MCP turns.
  const cliMcp = createAuxProviderCli({
    log: {warn() {}},
    detect: async () => ({directories: [], providers: [{id: 'opencode', state: 'ready', path: '/bin/echo'}]}),
    run: async function* (request) {
      const off = request.mcp?.onToolsChanged?.(() => { notified++; });
      cliMcp.notifyToolsChanged('mcp-chat');
      off?.();
      yield {type: 'text', delta: 'ok'};
      yield {type: 'done', reason: 'end'};
    },
  });
  cliMcp.start({runRoot: runs, mcpOrigin: 'http://127.0.0.1:21520'});
  try {
    await cliMcp.stream({id: 'm1', api: API, provider: 'opencode-cli'}, {messages: [{role: 'user', content: '1'}]}, {sessionId: 'mcp-chat', auxProviderCli: {tools: () => []}}, () => new S()).result();
    assert.equal(notified, 1, 'notifyToolsChanged delivered to active CLI MCP turn');
  } finally {
    await cliMcp.stop();
  }
});
