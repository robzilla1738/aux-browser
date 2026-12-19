// Focused verification for Step S1 daemon V8 compile-cache activation, safe stale-directory pruning,
// and NODE_DISABLE_COMPILE_CACHE opt-out.
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {generateKeyPairSync, sign} from 'node:crypto';
import {existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync} from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {readConfig} from '../src/config.ts';
import {activeCompileCacheKey, pruneStaleCompileCaches} from '../src/startup/compile-cache.ts';
import {DIST, record as readRecord} from './helpers.mjs';

const freePort = () => new Promise((resolve, reject) => {
  const probe = net.createServer().listen(0, '127.0.0.1', () => {
    const {port} = probe.address();
    probe.close(() => resolve(port));
  }).on('error', reject);
});

const requestJson = (port, target, headers = {}, method = 'GET', body) => new Promise((resolve, reject) => {
  const req = http.request({
    host: '127.0.0.1',
    port,
    path: target,
    method,
    agent: false,
    headers: {...headers, ...(body ? {'content-type': 'application/json', 'content-length': Buffer.byteLength(body)} : {})},
  }, res => {
    let text = '';
    res.on('data', chunk => { text += chunk; });
    res.on('end', () => resolve({status: res.statusCode, body: JSON.parse(text)}));
  });
  req.on('error', reject);
  req.end(body);
});

test('readConfig isolates packaged compileCacheRoot outside ~/Library/Caches/Aux while AUX_HOME stays in temp cache', () => {
  const packaged = readConfig({}, () => ({controlHome: '/tmp/aux-control', taskHome: '/tmp/aux-task'}));
  assert.equal(packaged.cacheHome, path.join(os.homedir(), 'Library', 'Caches', 'Aux'));
  assert.equal(packaged.compileCacheRoot, path.join(os.homedir(), 'Library', 'Caches', 'dev.aux.daemon-compile-cache'));
  assert.notEqual(path.dirname(packaged.compileCacheRoot), packaged.cacheHome);

  const standalone = readConfig({AUX_HOME: '/tmp/aux-test-home'}, () => undefined);
  assert.equal(standalone.cacheHome, '/tmp/aux-test-home/cache');
  assert.equal(standalone.compileCacheRoot, '/tmp/aux-test-home/cache/daemon-compile-cache');
});

test('activeCompileCacheKey accepts only 16-hex directories directly beneath compileCacheRoot', () => {
  const scratch = mkdtempSync(path.join(os.tmpdir(), 'aux-cc-key-'));
  try {
    const root = path.join(scratch, 'dev.aux.daemon-compile-cache');
    const active = path.join(root, '0123456789abcdef', 'v26.5.0-arm64-deadbeef-501');
    mkdirSync(active, {recursive: true});
    assert.equal(activeCompileCacheKey(root, active), '0123456789abcdef');
    assert.equal(activeCompileCacheKey(root, undefined), undefined);
    assert.equal(activeCompileCacheKey(root, path.join(root, 'not-a-hex-key', 'v26')), undefined);
    assert.equal(activeCompileCacheKey(root, path.join(scratch, 'other-dir', '0123456789abcdef', 'v26')), undefined);
    assert.equal(activeCompileCacheKey(root, path.join(root, '0123456789abcdef')), undefined);
  } finally {
    rmSync(scratch, {recursive: true, force: true});
  }
});

test('pruneStaleCompileCaches removes stale 16-hex dirs while preserving active key, sibling Aux root, symlinks, and non-matching entries', async () => {
  const scratch = mkdtempSync(path.join(os.tmpdir(), 'aux-cc-prune-'));
  try {
    const root = path.join(scratch, 'dev.aux.daemon-compile-cache');
    const siblingAux = path.join(scratch, 'Aux');
    const activeKey = 'aaaaaaaaaaaaaaaa';
    const staleA = 'bbbbbbbbbbbbbbbb';
    const staleB = '0123456789abcdef';
    const outside = path.join(scratch, 'outside-target');
    mkdirSync(path.join(root, activeKey, 'v26'), {recursive: true});
    mkdirSync(path.join(root, staleA, 'v26'), {recursive: true});
    mkdirSync(path.join(root, staleB, 'v26'), {recursive: true});
    mkdirSync(path.join(root, 'custom-dir'), {recursive: true});
    mkdirSync(siblingAux, {recursive: true});
    writeFileSync(path.join(siblingAux, '.aux-browser-ordinary-lease.v1'), 'lease');
    mkdirSync(outside, {recursive: true});
    writeFileSync(path.join(outside, 'keep.txt'), 'keep');
    writeFileSync(path.join(root, 'cccccccccccccccc'), 'regular-file');
    symlinkSync(outside, path.join(root, 'dddddddddddddddd'));

    const removed = await pruneStaleCompileCaches(root, activeKey);
    assert.deepEqual(removed.sort(), [staleB, staleA].sort());
    assert.equal(existsSync(path.join(root, activeKey)), true);
    assert.equal(existsSync(path.join(root, staleA)), false);
    assert.equal(existsSync(path.join(root, staleB)), false);
    assert.equal(existsSync(path.join(root, 'custom-dir')), true);
    assert.equal(existsSync(path.join(root, 'cccccccccccccccc')), true);
    assert.equal(existsSync(path.join(root, 'dddddddddddddddd')), true);
    assert.equal(existsSync(path.join(outside, 'keep.txt')), true);
    assert.deepEqual(readdirSync(siblingAux), ['.aux-browser-ordinary-lease.v1']);

    // Invalid active keys or symlinked compileCacheRoot must delete nothing.
    assert.deepEqual(await pruneStaleCompileCaches(root, undefined), []);
    assert.deepEqual(await pruneStaleCompileCaches(root, 'not-valid'), []);
    const symRoot = path.join(scratch, 'sym-cache-root');
    symlinkSync(outside, symRoot);
    assert.deepEqual(await pruneStaleCompileCaches(symRoot, activeKey), []);
    assert.equal(existsSync(path.join(outside, 'keep.txt')), true);
  } finally {
    rmSync(scratch, {recursive: true, force: true});
  }
});

test('standalone built daemon populates config.cacheHome compile cache and respects NODE_DISABLE_COMPILE_CACHE', async () => {
  const bundle = readRecord();
  const entry = path.join(DIST, bundle.entry);
  const {publicKey, privateKey} = generateKeyPairSync('ec', {namedCurve: 'prime256v1'});
  const pem = publicKey.export({type: 'spki', format: 'pem'});

  async function runStandalone(extraEnv = {}) {
    const home = mkdtempSync(path.join(os.tmpdir(), 'aux-cc-run-'));
    const port = await freePort();
    const env = {
      PATH: process.env.PATH,
      AUX_HOME: home,
      AUX_PORT: String(port),
      AUX_NATIVE_STAND_IN: '1',
      AUX_INSTALLATION_PUBLIC_KEYS: pem,
      ...extraEnv,
    };
    const child = spawn(process.execPath, [entry], {env, stdio: ['ignore', 'ignore', 'pipe']});
    let stderr = '';
    child.stderr.on('data', chunk => { stderr += chunk; });
    try {
      for (const deadline = Date.now() + 15_000; Date.now() < deadline;) {
        if (child.exitCode !== null) throw new Error(`daemon exited (${child.exitCode}): ${stderr}`);
        try {
          if ((await requestJson(port, '/health')).body.ready) break;
        } catch {}
        await new Promise(resolve => setTimeout(resolve, 15));
      }
      // Exercise an authenticated tRPC call so chunks/boot-* (tRPC + zod) compiles before clean shutdown.
      const {body: challenge} = await requestJson(port, '/auth/daemon/challenge?clientKind=agent-manager-extension');
      const signed = sign('sha256', Buffer.concat([Buffer.from('Aux Daemon Auth v1\0'), Buffer.from(challenge.challenge, 'base64')]), {key: privateKey, dsaEncoding: 'der'}).toString('base64');
      const {body: session} = await requestJson(port, '/auth/daemon/session', {}, 'POST', JSON.stringify({challengeId: challenge.challengeId, signedChallenge: signed}));
      const rpc = await requestJson(port, '/trpc/accounts.current', {authorization: `AuxDaemonSessionToken ${session.access_token}`});
      assert.equal(rpc.status, 200);
      child.kill('SIGINT');
      await new Promise(resolve => child.once('exit', resolve));
      const root = path.join(home, 'cache', 'daemon-compile-cache');
      if (!existsSync(root)) return {home, keys: [], cacheFiles: 0};
      const keys = readdirSync(root).filter(name => /^[0-9a-f]{16}$/.test(name));
      let cacheFiles = 0;
      for (const key of keys) {
        const keyDir = path.join(root, key);
        for (const tag of readdirSync(keyDir)) {
          cacheFiles += readdirSync(path.join(keyDir, tag)).length;
        }
      }
      return {home, keys, cacheFiles};
    } finally {
      if (child.exitCode === null) {
        child.kill('SIGKILL');
        await new Promise(resolve => child.once('exit', resolve));
      }
      rmSync(home, {recursive: true, force: true});
    }
  }

  const enabled = await runStandalone();
  assert.equal(enabled.keys.length, 1, 'expected exactly one 16-hex compile-cache key directory');
  assert.ok(enabled.cacheFiles > 0, `expected persisted V8 bytecode files, got ${enabled.cacheFiles}`);

  const disabled = await runStandalone({NODE_DISABLE_COMPILE_CACHE: '1'});
  assert.equal(disabled.keys.length, 0, 'NODE_DISABLE_COMPILE_CACHE=1 must not create compile-cache directories');
});
