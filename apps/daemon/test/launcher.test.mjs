import assert from 'node:assert/strict';
import {readdirSync} from 'node:fs';
import {chmod, mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, utimes, writeFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {DIST, startTestDaemon} from './helpers.mjs';

let launcherModule;
for (const name of readdirSync(path.join(DIST, 'chunks'))) {
  if (!name.startsWith('launcher-') || !name.endsWith('.mjs')) continue;
  const imported = await import(path.join(DIST, 'chunks', name));
  if (typeof imported.fileMatchScore === 'function') {
    launcherModule = imported;
    break;
  }
}
if (!launcherModule) throw new Error('The built launcher namespace chunk is missing.');
const {fileMatchScore, readAppBundleId} = launcherModule;

const origin = 'chrome-extension://gokkffaiccpmoeodpmeamcjajcagjmkm';

test('Mini opens the chosen indexed file, rejects a replacement, and keeps private files within their own account paths', async t => {
  const server = await startTestDaemon();
  t.after(() => server.close());
  const folder = await realpath(await mkdtemp(path.join(os.tmpdir(), 'aux-mini-results-')));
  t.after(() => rm(folder, {recursive: true, force: true}));
  const title = 'Launch 📄\nplan.txt', file = path.join(folder, 'node_modules', title);
  await mkdir(path.dirname(file));
  // A fresh task home can be missing when the lazy namespace first loads, and have a symlinked ancestor.
  const newHome = path.join(folder, 'fresh-home');
  await mkdir(newHome);
  await symlink(newHome, path.join(folder, 'home-link'));
  server.running.daemon.config.taskHome = path.join(folder, 'home-link', 'task');
  const secret = path.join(newHome, 'task', 'private.txt');
  await writeFile(file, 'first');
  const calls = [];
  server.running.daemon.launcher = (program, args, {onStdout}) => {
    calls.push({program, args});
    return {done: Promise.resolve().then(() => {
      if (program === '/usr/bin/mdfind') {
        const bytes = Buffer.from(`${secret}\0${file}\0`);
        const split = bytes.indexOf(Buffer.from('📄')) + 1;
        onStdout(bytes.subarray(0, split));
        onStdout(bytes.subarray(split));
      }
      return {exitCode: 0};
    }), kill() {}};
  };
  const target = '/trpc/launcher.files?input=' + encodeURIComponent(JSON.stringify({query: 'Launch'}));
  // The extension is known by its signed session (Chrome sends its GETs with no Origin, launcher-access.test.mjs): an
  // Origin without that session is refused, as is another client's session that names the extension's Origin.
  assert.ok([401, 403].includes((await server.ask('GET', target, {headers: {origin}})).status));
  const cliToken = await server.token('cli');
  assert.equal((await server.ask('GET', target, {headers: {origin, authorization: `AuxDaemonSessionToken ${cliToken}`}})).status, 403);
  assert.deepEqual(calls, []);
  const fresh = await server.authorized('GET', target, {headers: {origin}});
  assert.equal(fresh.status, 200);
  assert.deepEqual(fresh.body.result.data.map(row => row.path), [file]);
  await mkdir(path.dirname(secret), {recursive: true});
  await writeFile(secret, 'private');
  const found = await server.authorized('GET', target, {headers: {origin}});
  assert.equal(found.status, 200, JSON.stringify(found.body));
  const [row] = found.body.result.data;
  assert.equal(found.body.result.data.length, 1);
  assert.equal(row.title, title);
  const act = (item, action) => server.authorized('POST', '/launcher/selection', {headers: {origin}, body: {...item, action}});
  assert.equal((await act({...row, path: secret}, 'open')).status, 404);
  const bytes = await act(row, 'attach');
  assert.equal(bytes.status, 200);
  assert.equal(bytes.type, 'application/octet-stream');
  assert.equal(bytes.text, 'first');
  assert.equal((await act(row, 'reveal')).status, 200);
  assert.deepEqual(calls.at(-1), {program: '/usr/bin/open', args: ['-R', file]});
  await rename(file, file + '.saved');
  await writeFile(file, 'new item');
  assert.equal((await act(row, 'open')).status, 404);
});

test('equal file scores preserve Spotlight order at the 64-result cutoff', async t => {
  const server = await startTestDaemon();
  t.after(() => server.close());
  const folder = await realpath(await mkdtemp(path.join(os.tmpdir(), 'aux-mini-ties-')));
  t.after(() => rm(folder, {recursive: true, force: true}));
  const tied = Array.from({length: 64}, (_, i) => path.join(folder, `Document ${String(63 - i).padStart(2, '0')}.txt`));
  const exact = path.join(folder, 'Document.txt');
  const current = new Date(Date.now() + 60_000);
  const matches = [...tied, exact];
  await Promise.all(matches.map(async file => {
    await writeFile(file, 'synthetic');
    await utimes(file, current, current);
  }));
  server.running.daemon.launcher = (program, args, {onStdout}) => ({
    done: Promise.resolve().then(() => {
      assert.equal(program, '/usr/bin/mdfind');
      assert.deepEqual(args, ['-0', '-name', 'Document.txt']);
      onStdout(Buffer.from(matches.join('\0') + '\0'));
      return {exitCode: 0};
    }),
    kill() {},
  });

  const target = '/trpc/launcher.files?input=' + encodeURIComponent(JSON.stringify({query: 'Document.txt'}));
  const answer = await server.authorized('GET', target);
  assert.equal(answer.status, 200);
  assert.deepEqual(answer.body.result.data.map(row => row.path), [exact, ...tied.slice(0, 63)]);
});

test('abandoning a Mini search stops its Spotlight process', {timeout: 15000}, async t => {
  const server = await startTestDaemon();
  t.after(() => server.close());
  const started = Promise.withResolvers(), killed = Promise.withResolvers(), done = Promise.withResolvers();
  t.signal.addEventListener('abort', () => { started.resolve(); killed.resolve(); done.resolve({exitCode: 0}); }, {once: true});
  server.running.daemon.launcher = program => {
    assert.equal(program, '/usr/bin/mdfind');
    started.resolve();
    return {done: done.promise, kill(signal) {
      killed.resolve(signal);
      done.resolve({exitCode: null});
    }};
  };
  const controller = new AbortController();
  const input = encodeURIComponent(JSON.stringify({query: 'old query'}));
  const token = await server.token();
  const request = fetch(`http://127.0.0.1:${server.port}/trpc/launcher.files?input=${input}`, {
    headers: {origin, authorization: `AuxDaemonSessionToken ${token}`}, signal: controller.signal,
  });
  try {
    await started.promise;
    controller.abort();
    await assert.rejects(request, {name: 'AbortError'});
    assert.equal(await killed.promise, 'SIGKILL');
  } finally {
    done.resolve({exitCode: 0});
  }
});


test('Spotlight ranking prefers a good name, then recency, and boosts active Project folders', () => {
  const now = Date.UTC(2026, 11, 1);
  const day = 86_400_000;
  assert.ok(fileMatchScore('/tmp/new.txt', 'new.txt', now - day, [], now) > fileMatchScore('/tmp/new.txt', 'new.txt', now - 30 * day, [], now));
  assert.ok(fileMatchScore('/tmp/exact.txt', 'exact.txt', now, [], now) > fileMatchScore('/tmp/path-only/exact.txt', 'missing', now, [], now));
  const outside = fileMatchScore('/tmp/outside/report.txt', 'report.txt', now, [], now);
  const inside = fileMatchScore('/work/project/report.txt', 'report.txt', now, ['/work/project'], now);
  assert.ok(inside > outside, `${inside} should outrank ${outside}`);
  assert.equal(fileMatchScore('/work/archived/report.txt', 'report.txt', now, [], now), outside);
});

test('app bundle identifiers are read from XML Info.plist fixtures without spawning plutil', async t => {
  const folder = await realpath(await mkdtemp(path.join(os.tmpdir(), 'aux-launcher-app-')));
  t.after(() => rm(folder, {recursive: true, force: true}));
  const app = path.join(folder, 'Fixture.app');
  await mkdir(path.join(app, 'Contents'), {recursive: true});
  await writeFile(path.join(app, 'Contents', 'Info.plist'), '<?xml version="1.0"?><plist><dict><key>CFBundleIdentifier</key>\n<string>dev.aux.fixture</string></dict></plist>');
  assert.equal(await readAppBundleId(app, {}), 'dev.aux.fixture');
});

test('launcher icons use the exact verified app and file paths and cache successful draws', async t => {
  const server = await startTestDaemon();
  t.after(() => server.close());
  const folder = await realpath(await mkdtemp(path.join(os.tmpdir(), 'aux-launcher-icons-')));
  t.after(() => rm(folder, {recursive: true, force: true}));
  const file = path.join(folder, 'Report with spaces.txt');
  await writeFile(file, 'test');
  const apps = (await server.authorized('GET', '/trpc/launcher.apps')).body.result.data;
  const app = apps.find(row => row.path === '/System/Library/CoreServices/Finder.app');
  assert.equal(app.bundleId, 'com.apple.finder');

  const draws = [];
  server.running.daemon.launcher = (program, args, {onStdout}) => ({done: Promise.resolve().then(() => {
    if (program === '/usr/bin/mdfind') onStdout(Buffer.from(file + '\0'));
    if (program === '/usr/bin/osascript') {
      const paths = JSON.parse(args.at(-1));
      draws.push(paths);
      onStdout(Buffer.from(JSON.stringify(paths.map(() => 'aWNvbg=='))));
    }
    return {exitCode: 0};
  }), kill() {}});
  const search = '/trpc/launcher.files?input=' + encodeURIComponent(JSON.stringify({query: 'Report'}));
  const [document] = (await server.authorized('GET', search)).body.result.data;
  const lookup = async items => {
    const query = '/trpc/launcher.icons?input=' + encodeURIComponent(JSON.stringify({items}));
    return (await server.authorized('GET', query)).body.result.data;
  };
  assert.deepEqual(await lookup([{...document, key: 'forged'}]), {});
  const expected = Object.fromEntries([app, document].map(row => [row.key, 'data:image/png;base64,aWNvbg==']));
  assert.deepEqual(await lookup([app, document]), expected);
  assert.deepEqual(await lookup([app, document]), expected);
  assert.deepEqual(draws, [[app.path, file]]);

  // Concurrent requests for the same uncached file coalesce into one icon draw.
  const file2 = path.join(folder, 'Concurrent.txt');
  await writeFile(file2, 'concurrent');
  draws.length = 0;
  let releaseDraw;
  const drawGate = new Promise(resolve => { releaseDraw = resolve; });
  server.running.daemon.launcher = (program, args, {onStdout}) => ({done: (async () => {
    if (program === '/usr/bin/mdfind') onStdout(Buffer.from(file2 + '\0'));
    if (program === '/usr/bin/osascript') {
      const paths = JSON.parse(args.at(-1));
      draws.push(paths);
      await drawGate;
      onStdout(Buffer.from(JSON.stringify(paths.map(() => 'Y29uY3VycmVudA=='))));
    }
    return {exitCode: 0};
  })(), kill() {}});
  const [doc2] = (await server.authorized('GET', '/trpc/launcher.files?input=' + encodeURIComponent(JSON.stringify({query: 'Concurrent'})))).body.result.data;
  const reqA = lookup([doc2]), reqB = lookup([doc2]);
  await new Promise(resolve => setTimeout(resolve, 20));
  releaseDraw();
  const [resA, resB] = await Promise.all([reqA, reqB]);
  assert.deepEqual(resA, {[doc2.key]: 'data:image/png;base64,Y29uY3VycmVudA=='});
  assert.deepEqual(resB, resA);
  assert.deepEqual(draws, [[file2]]);
});

test('launcher signals and embeddings come from the memory helper, with clean fallback', async t => {
  const server = await startTestDaemon();
  t.after(() => server.close());
  const input = {text: 'draft a note', context: {surface: 'mini', pageAvailable: false, selectedTabCount: 3, invokingApp: {bundleId: 'com.microsoft.VSCodeInsiders', name: 'Code'}, topLexicalTier: 1}};
  const target = '/trpc/launcher.querySignals?input=' + encodeURIComponent(JSON.stringify(input));
  const unavailable = await server.authorized('GET', target);
  assert.equal(unavailable.status, 200);
  assert.deepEqual(unavailable.body.result.data, {available: false});

  const folder = await realpath(await mkdtemp(path.join(os.tmpdir(), 'aux-launcher-memory-')));
  t.after(() => rm(folder, {recursive: true, force: true}));
  const modelDir = path.join(folder, 'model'), executable = path.join(folder, 'fake-memory'), requests = path.join(folder, 'requests.jsonl');
  await mkdir(modelDir);
  const script = `#!/usr/bin/env python3
import base64, json, sys
vector = base64.b64encode(bytes(range(256)) + bytes(range(128))).decode()
log = ${JSON.stringify(requests)}
for line in sys.stdin:
    request = json.loads(line)
    method = request['method']
    with open(log, 'a') as seen:
        seen.write(json.dumps({'method': method, 'params': request['params']}) + '\\n')
    if method == 'query_signals':
        result = {'intentProbs': [0.05, 0.1, 0.7, 0.1, 0.03, 0.02], 'scale': 0.01, 'vectorSq8': vector}
    elif method == 'embed_batch':
        result = [{'scale': 0.01, 'vectorSq8': vector} for _ in request['params']['texts']]
    elif method == 'shutdown':
        result = {'shutdown': True}
    else:
        result = {}
    sys.stdout.write(json.dumps({'id': request['id'], 'result': result}) + '\\n')
    sys.stdout.flush()
    if method == 'shutdown':
        break
`;
  await writeFile(executable, script);
  await chmod(executable, 0o755);
  server.running.daemon.memoryHelper = {executable, modelDir};

  const signals = await server.authorized('GET', target);
  assert.equal(signals.status, 200, JSON.stringify(signals.body));
  assert.equal(signals.body.result.data.available, true);
  assert.deepEqual(signals.body.result.data.intentProbs, [0.05, 0.1, 0.7, 0.1, 0.03, 0.02]);
  assert.equal(signals.body.result.data.scale, 0.01);
  assert.equal(typeof signals.body.result.data.vectorSq8, 'string');

  const batch = await server.authorized('POST', '/trpc/launcher.embedBatch', {body: {texts: ['first', 'second']}});
  assert.equal(batch.status, 200, JSON.stringify(batch.body));
  assert.equal(batch.body.result.data.available, true);
  assert.equal(batch.body.result.data.vectors.length, 2);
  assert.ok(batch.body.result.data.vectors.every(vector => typeof vector.vectorSq8 === 'string' && vector.scale === 0.01));

  const seen = (await readFile(requests, 'utf8')).trim().split('\n').map(JSON.parse);
  assert.equal(seen.find(row => row.method === 'query_signals')?.params.context, '[s=mini p=0 t=2 a=code l=1]');
  assert.deepEqual(seen.find(row => row.method === 'embed_batch')?.params.texts, ['first', 'second']);
});

test('drawLauncherIcons prefers native utilities.fileIcons and falls back cleanly to osascript', async () => {
  const {drawLauncherIcons} = await import('../src/launcher-icons.ts');
  let osascriptCalls = 0;
  const fakeDaemon = {
    launcher(program, args, {onStdout}) {
      assert.equal(program, '/usr/bin/osascript');
      osascriptCalls++;
      const paths = JSON.parse(args.at(-1));
      onStdout(Buffer.from(JSON.stringify(paths.map(() => 'ZmFsbGJhY2s='))));
      return {done: Promise.resolve({exitCode: 0}), kill() {}};
    },
  };

  assert.deepEqual(await drawLauncherIcons(fakeDaemon, [], {fileIcons: async () => { throw new Error('unused'); }}), []);

  let seenArgs;
  const nativeIcons = await drawLauncherIcons(fakeDaemon, ['/a.txt', '/b.txt'], {
    fileIcons: async (paths, size) => {
      seenArgs = {paths, size};
      return ['bmF0aXZl', null];
    },
  });
  assert.deepEqual(seenArgs, {paths: ['/a.txt', '/b.txt'], size: 64});
  assert.deepEqual(nativeIcons, ['data:image/png;base64,bmF0aXZl', null]);
  assert.equal(osascriptCalls, 0, 'native fileIcons avoids osascript completely');

  // Falls back to osascript when utilities.fileIcons is absent or throws.
  const withoutNative = await drawLauncherIcons(fakeDaemon, ['/a.txt'], undefined);
  assert.deepEqual(withoutNative, ['data:image/png;base64,ZmFsbGJhY2s=']);
  assert.equal(osascriptCalls, 1);

  const afterError = await drawLauncherIcons(fakeDaemon, ['/b.txt'], {
    fileIcons: async () => { throw new Error('native closing'); },
  });
  assert.deepEqual(afterError, ['data:image/png;base64,ZmFsbGJhY2s=']);
  assert.equal(osascriptCalls, 2);
});

test('spotlightFiles forwards AbortSignal to native mdQuery without falling back on rapid-typing abort', async () => {
  const {spotlightFiles} = await import('../src/namespaces/launcher.ts');
  let mdfindSpawns = 0;
  const fakeLauncher = (_program, _args, {onStdout}) => {
    mdfindSpawns++;
    onStdout(Buffer.from('/tmp/fallback.txt\0'));
    return {done: Promise.resolve({exitCode: 0}), kill() {}};
  };

  // Forwarded AbortSignal cancels superseded native query immediately without invoking mdfind.
  let seenSignal;
  const ac = new AbortController();
  const pending = spotlightFiles(fakeLauncher, 'superseded', ac.signal, {
    mdQuery: (_query, _limit, signal) => {
      seenSignal = signal;
      return new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(Object.assign(new Error('Aborted'), {name: 'AbortError', code: 'ABORT_ERR'})), {once: true});
      });
    },
  });
  ac.abort();
  await assert.rejects(pending, {name: 'AbortError'});
  assert.strictEqual(seenSignal, ac.signal);
  assert.equal(mdfindSpawns, 0, 'aborted native mdQuery must not fall back to mdfind');

  // Native results filter out .app bundles and non-absolute paths, deduplicating cleanly.
  const liveAc = new AbortController();
  const hits = await spotlightFiles(fakeLauncher, 'doc', liveAc.signal, {
    mdQuery: async (query, limit, signal) => {
      assert.equal(query, 'doc');
      assert.equal(limit, 256);
      assert.strictEqual(signal, liveAc.signal);
      return [{path: '/Applications/Safari.app'}, {path: 'relative/path.txt'}, {path: '/tmp/doc.txt'}, {path: '/tmp/doc.txt'}];
    },
  });
  assert.deepEqual(hits, ['/tmp/doc.txt']);
  assert.equal(mdfindSpawns, 0);

  // Non-abort native error falls back cleanly to mdfind.
  const fallback = await spotlightFiles(fakeLauncher, 'doc', new AbortController().signal, {
    mdQuery: async () => { throw new Error('mdquery unavailable'); },
  });
  assert.deepEqual(fallback, ['/tmp/fallback.txt']);
  assert.equal(mdfindSpawns, 1);
});

test('Mini attaches an original image by history ID and stops serving it after removal', async t => {
  const server = await startTestDaemon();
  t.after(() => server.close());
  const root = server.running.daemon.data.paths.accountRoot(0);
  const images = path.join(root, 'clipboard-images');
  await mkdir(images, {recursive: true});
  const image = path.join(images, 'test.png');
  const data = await readFile(path.resolve(import.meta.dirname, '../../../assets/brand/MenuBarIcon@2x.png'));
  await writeFile(image, data);
  const now = Date.now();
  const entry = {id: 'photo1', text: '32 × 32', at: now, kind: 'image', image};
  await writeFile(path.join(root, 'clipboard-history.json'), JSON.stringify({version: 1, config: {enabled: false},
    entries: [entry, {...entry, id: 'other', image: path.join(root, 'other.png')}]}));
  const attach = id => server.authorized('POST', '/mini/clipboard-image', {headers: {origin}, body: {id}});
  const result = await attach('photo1');
  assert.equal(result.status, 200, result.status === 200 ? undefined : result.text);
  assert.equal(result.type, 'image/png');
  assert.equal(result.headers['cache-control'], 'no-store');
  assert.equal(result.headers['content-length'], String(data.length));
  assert.equal(result.text, data.toString('utf8'));
  assert.equal((await attach('other')).status, 404);
  assert.equal((await server.authorized('POST', '/trpc/mini.clipboardRemove', {headers: {origin}, body: {id: 'photo1'}})).status, 200);
  assert.equal((await attach('photo1')).status, 404);
});
