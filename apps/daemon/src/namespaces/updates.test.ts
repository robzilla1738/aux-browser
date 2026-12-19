import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import type {Daemon} from '../daemon.ts';
import type {Launcher} from '../direct-launcher.ts';
import {createCore} from '../trpc/core.ts';
import {
  createUpdateJobs,
  createUpdateProcedures,
  describeSparkleStatus,
  detectHomebrewStatus,
  parseBrowserVersion,
  resolveCliUpdateInfo,
  runShellUpdate,
  tailOutput,
} from './updates.ts';

test('resolveCliUpdateInfo prefers Homebrew upgrade when binary is in Caskroom/Cellar', () => {
  const entry = {
    id: 'claude',
    label: 'Claude',
    product: 'Claude Code',
    compatibility: {update: 'claude update'},
  };
  const res = resolveCliUpdateInfo(entry, '/opt/homebrew/Caskroom/claude-code/2.1.42/claude', {
    hasBrew: true,
    hasNpm: true,
  });
  assert.equal(res.installMethod, 'homebrew');
  assert.match(res.updateCommand ?? '', /^brew upgrade\b/);
});

test('resolveCliUpdateInfo falls back to vendor update command outside Homebrew', () => {
  const entry = {
    id: 'claude',
    label: 'Claude',
    product: 'Claude Code',
    compatibility: {update: 'claude update'},
  };
  const res = resolveCliUpdateInfo(entry, '/Users/example/.local/bin/claude', {
    hasBrew: true,
    hasNpm: true,
  });
  assert.equal(res.installMethod, 'vendor');
  assert.equal(res.updateCommand, 'claude update');
});

test('resolveCliUpdateInfo supports npm-installed CLIs like Copilot and Gemini', () => {
  const entry = {
    id: 'gemini',
    label: 'Gemini',
    product: 'Gemini CLI',
    install: {commands: ['npm install -g @google/gemini-cli']},
    compatibility: null,
  };
  const res = resolveCliUpdateInfo(entry, '/usr/local/lib/node_modules/@google/gemini-cli/bin/gemini', {
    hasBrew: false,
    hasNpm: true,
  });
  assert.equal(res.installMethod, 'npm');
  assert.equal(res.updateCommand, 'npm install -g @google/gemini-cli@latest');

  // Standalone/curl binary must NOT be hijacked by npm just because npm is on PATH.
  const standalone = resolveCliUpdateInfo(entry, '/Users/example/.local/bin/gemini', {
    hasBrew: false,
    hasNpm: true,
  });
  assert.equal(standalone.installMethod, 'unknown');
  assert.equal(standalone.updateCommand, null);
});

test('detectHomebrewStatus reports cask metadata cleanly', () => {
  const status = detectHomebrewStatus(['/usr/bin'], ['/nonexistent/Caskroom/aux']);
  assert.equal(status.caskName, 'aux');
  assert.equal(status.auxInstalledViaHomebrew, false);
  assert.equal(status.installCommand, 'brew install --cask withaux/tap/aux');
  assert.equal(status.upgradeCommand, 'brew upgrade --cask aux');
});

test('tailOutput keeps short output intact and trims long output cleanly', () => {
  assert.equal(tailOutput('  hello\r\nworld  ', 1024), 'hello\nworld');
  const longText = Array.from({length: 50}, (_, i) => `line-${i}: ${'x'.repeat(20)}`).join('\n');
  const trimmed = tailOutput(longText, 120);
  assert.ok(trimmed.startsWith('…\n'));
  assert.ok(Buffer.byteLength(trimmed, 'utf8') <= 125);
  assert.ok(trimmed.includes('line-49'));
});

test('parseBrowserVersion handles both plain string and structured object payloads', () => {
  const fromString = parseBrowserVersion('1.0.0');
  assert.equal(fromString.version, '1.0.0');
  assert.equal(fromString.chromiumVersion, null);

  const fromObject = parseBrowserVersion({version: '1.0.1', chromiumVersion: '159.0.8154.59', channel: 'beta'});
  assert.equal(fromObject.version, '1.0.1');
  assert.equal(fromObject.chromiumVersion, '159.0.8154.59');
  assert.equal(fromObject.channel, 'beta');

  const preserved = parseBrowserVersion(undefined, fromObject);
  assert.deepEqual(preserved, fromObject);
});

test('describeSparkleStatus maps exact Sparkle status codes and failures', () => {
  assert.deepEqual(describeSparkleStatus('updated'), {ok: true, message: 'Aux is up to date.'});
  assert.deepEqual(describeSparkleStatus('nearly_updated'), {ok: true, message: 'Restart Aux to finish updating.'});
  assert.deepEqual(describeSparkleStatus('failed_download'), {ok: false, message: 'Update check failed on your Mac.'});
  assert.deepEqual(describeSparkleStatus('disabled_by_admin'), {ok: false, message: 'Updates are disabled by your administrator.'});
  assert.deepEqual(describeSparkleStatus('checking', 'Custom message'), {ok: true, message: 'Custom message'});
});

test('a phone starts a four-minute batch once, sees individual outcomes and recovers after a lost response', async t => {
  const root = mkdtempSync(path.join(tmpdir(), 'aux-update-jobs-'));
  t.after(() => rmSync(root, {recursive: true, force: true}));
  t.mock.timers.enable({apis: ['Date'], now: 1000});
  const daemon = {
    boundary: {sync: (work: () => unknown) => work()},
    data: {paths: {accountRoot: (id: number) => path.join(root, String(id))}},
    bus: {emit: async () => {}},
  } as unknown as Daemon;
  const jobs = createUpdateJobs(daemon);
  const input = {async: true, jobId: 'f142981a-0df2-4ded-b27a-b999f92b21ff'};
  const resume = Promise.withResolvers<void>();
  let executions = 0;
  const start = (runner: ReturnType<typeof createUpdateJobs>) => runner.run(1, input, 'all:false', [], async progress => {
    executions++;
    const first = {id: 'cli1', ok: true, newVersion: '2', output: 'private stdout'};
    progress({targets: ['cli1', 'cli2'], results: [first]});
    await resume.promise;
    return {ok: false, updated: 1, failed: 1, results: [first, {id: 'cli2', ok: false, error: 'installer exited'}]};
  });
  const job = await start(jobs);
  assert.equal(job.status, 'running');
  assert.equal(job.jobId, input.jobId);
  assert.deepEqual(jobs.list(2), []);
  assert.deepEqual(jobs.list(1)[0]?.results, [{id: 'cli1', ok: true, newVersion: '2'}]);
  assert.equal((await start(jobs)).status, 'running');
  assert.throws(() => jobs.run(1, input, 'browser', ['browser'], async () => ({ok: true})), /another update/);
  assert.equal((await start(createUpdateJobs(daemon))).status, 'unknown', 'a restarted daemon cannot assume failure or replay');
  t.mock.timers.tick(240_000);
  resume.resolve();
  await new Promise(resolve => setImmediate(resolve));
  const finished = await start(createUpdateJobs(daemon));
  assert.equal(finished.status, 'failed');
  assert.equal(finished.updatedAt, 241_000);
  assert.deepEqual(finished.results, [{id: 'cli1', ok: true, newVersion: '2'}, {id: 'cli2', ok: false, error: 'installer exited'}]);
  assert.equal(executions, 1);
  assert.doesNotMatch(readFileSync(path.join(root, '1', 'update-jobs.json'), 'utf8'), /private stdout/);
  const old = await jobs.run(2, {}, 'cli:cli1', ['cli1'], async () => ({ok: true, output: 'unchanged'}));
  assert.deepEqual(old, {ok: true, output: 'unchanged'});
  assert.deepEqual(jobs.list(2), []);
  const single = await jobs.run(2, input, 'browser', ['browser'], async () => ({ok: true, version: 'new'}));
  assert.equal(single.status, 'running');
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(createUpdateJobs(daemon).list(2)[0]?.result, {ok: true, version: 'new'});
});

test('updates run through the daemon launcher and keep output from both streams', async () => {
  const result = await runShellUpdate('test update', ['/test/bin'], 1000, (file, args, options) => {
    assert.equal(file, '/bin/zsh');
    assert.deepEqual(args, ['-lc', 'test update']);
    assert.equal(options.env.PATH, '/test/bin');
    assert.equal(options.unconfined, true, 'CLI updater runs unconfined');
    options.onStdout(Buffer.from('updating\n'));
    options.onStderr(Buffer.from('failed\n'));
    return {done: Promise.resolve({exitCode: 7, signal: null}), kill: () => assert.fail('unexpected kill')};
  });
  assert.equal(result.ok, false);
  assert.equal(result.exitCode, 7);
  assert.equal(result.output, 'updating\nfailed');
  const refused = await runShellUpdate('test update', [], 1000, () => { throw new Error('launcher stopped'); });
  assert.equal(refused.exitCode, null);
  assert.equal(refused.output, 'launcher stopped');
});

test('accounts share installed versions and locks but keep browser checks and CLI results private', async t => {
  const root = mkdtempSync(path.join(tmpdir(), 'aux-update-accounts-'));
  t.after(() => rmSync(root, {recursive: true, force: true}));
  writeFileSync(path.join(root, 'brew'), '');
  const started = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  let version = 1;
  const launcher: Launcher = (_file, args, options) => {
    if (args.at(-1) === 'brew upgrade --cask aux') {
      options.onStdout(Buffer.from('private browser output'));
      return {done: Promise.resolve({exitCode: 0, signal: null}), kill: () => assert.fail('unexpected kill')};
    }
    options.onStdout(Buffer.from(`installer output ${version}`));
    started.resolve();
    return {
      done: resume.promise.then(() => {
        version++;
        return {exitCode: 0, signal: null};
      }),
      kill: () => assert.fail('unexpected kill'),
    };
  };
  const daemon = {
    launcher,
    config: {version: 'test'},
    boundary: {assertOwner() {}, sync: (work: () => unknown) => work()},
    data: {accounts: {getAccount: (id: number) => ({id})}, paths: {accountRoot: (id: number) => path.join(root, String(id))}},
    isRecovered: () => true,
    bus: {emit: async () => {}},
    logger: {info() {}, error() {}},
    bridge: {
      listConnectedProfiles: () => [{profileId: 'test'}],
      runCommand: async ({params}: {params: {method: string}}) => ({
        value: params.method === 'getBrowserVersion' ? '1.0' : {status: 'checking', message: 'First account check'},
      }),
    },
  } as unknown as Daemon;
  const core = createCore(daemon);
  const router = core.router(createUpdateProcedures(core, daemon, async () => ({
    directories: [root],
    providers: [{id: 'claude', version: String(version), state: 'ready', path: path.join(root, 'claude')}],
  })));
  const caller = core.createCallerFactory(router)({req: undefined, honoCtx: undefined, resHeaders: undefined, clientKind: undefined});
  const first = {accountId: 1}, second = {accountId: 2};
  await caller.triggerBrowserUpdate(first);
  const updating = caller.updateCli({...first, id: 'claude'});
  await started.promise;
  const other = await caller.status(second);
  assert.equal(other.clis[0]?.updating, true);
  assert.equal(other.browser.lastCheck, null);
  await assert.rejects(caller.updateCli({...second, id: 'claude'}), /already updating/);
  resume.resolve();
  assert.partialDeepStrictEqual(await updating, {output: 'installer output 1'});
  const after = await caller.status(second);
  assert.equal(after.clis[0]?.version, '2');
  assert.equal(after.clis[0]?.lastUpdate, null);

  await caller.updateAllClis({...second, async: true});
  await caller.triggerBrowserUpdate({...second, async: true, preferHomebrew: true});
  await new Promise(resolve => setImmediate(resolve));
  const one = await caller.status(first), two = await caller.status(second);
  assert.equal(one.browser.lastCheck?.message, 'First account check');
  assert.equal(one.clis[0]?.version, '3');
  assert.equal(one.clis[0]?.lastUpdate?.output, 'installer output 1');
  assert.deepEqual(one.jobs, []);
  assert.equal(two.clis[0]?.lastUpdate?.output, 'installer output 2');
  assert.equal(two.browser.lastCheck?.output, 'private browser output');
  assert.deepEqual(two.jobs.map(job => job.status), ['completed', 'completed']);
  assert.doesNotMatch(readFileSync(path.join(root, '2', 'update-jobs.json'), 'utf8'), /installer output|private browser output|claude update/);
});
