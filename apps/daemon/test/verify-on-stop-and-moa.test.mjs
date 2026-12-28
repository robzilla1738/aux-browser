// Unit & integration tests for opt-in Verify-on-Stop evidence ledger and `/moa` multi-model synthesis.
import assert from 'node:assert/strict';
import {mkdtempSync, mkdirSync, rmSync, writeFileSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {after, test} from 'node:test';
import {commandsFromMarkers, createVerifyOnStopStore, DEFAULT_VERIFY_TIMEOUT_MS, detectVerificationCommands, formatVerifyOnStopReply, normalizeVerifyOnStopInput, runVerifyCommand, runVerifyOnStop, summarizeCheckOutput, turnDidCodingWork} from '../src/engine/verify-on-stop.ts';
import {parseMoaArgs, runMoa} from '../src/engine/moa.ts';
import {BOOKKEEPING_ROLES, chatContext} from '../src/data/chat-store.ts';
import {projectTurnActivity} from '../src/data/turn-activity.ts';

const tmpRoot = mkdtempSync(path.join(os.tmpdir(), 'aux-verify-moa-'));
after(() => rmSync(tmpRoot, {recursive: true, force: true}));

test('Verify-on-Stop store: default disabled, project default, chat override precedence', () => {
  const store = createVerifyOnStopStore(id => path.join(tmpRoot, 'accounts', String(id)));

  // Default is strictly opt-in (disabled).
  const initial = store.getConfig(0, {sessionId: 'chat-1', projectId: 'proj-1'});
  assert.equal(initial.effective.enabled, false);

  // Project config enables verification for chats in that project.
  store.setConfig(0, {projectId: 'proj-1'}, {enabled: true, commands: ['pnpm test']});
  const fromProject = store.getConfig(0, {sessionId: 'chat-1', projectId: 'proj-1'});
  assert.equal(fromProject.effective.enabled, true);
  assert.deepEqual(fromProject.effective.commands, ['pnpm test']);

  // Chat-level override takes precedence over project config.
  store.setConfig(0, {sessionId: 'chat-1'}, {enabled: false});
  const fromChat = store.getConfig(0, {sessionId: 'chat-1', projectId: 'proj-1'});
  assert.equal(fromChat.effective.enabled, false);

  // Clearing chat override falls back to project config cleanly.
  store.setConfig(0, {sessionId: 'chat-1'}, null);
  assert.equal(store.getConfig(0, {sessionId: 'chat-1', projectId: 'proj-1'}).effective.enabled, true);
});

test('verification includes lint alongside existing checks and ignores interactive scripts', async () => {
  const markers = scripts => ({isDirectory: true, files: new Set(['package.json']), packageJson: JSON.stringify({scripts})});
  const detect = scripts => commandsFromMarkers(markers(scripts));
  const lint = 'eslint .';
  assert.deepEqual(detect({lint}), ['npm run lint']);
  assert.deepEqual(detect({lint, build: 'vite build'}), ['npm run build', 'npm run lint']);
  assert.deepEqual(detect({lint, test: 'node --test'}), ['npm test', 'npm run lint']);
  for (const script of ['  ', 'eslint --watch', 'eslint --watch=true .', 'jest --watchAll', undefined]) {
    assert.deepEqual(detect({lint: script}), []);
  }
  const place = {
    markers: async () => markers({lint}),
    run: async command => ({command, passed: true, durationMs: 0, exitCode: 0, summary: 'Passed.'}),
  };
  const verify = commands => runVerifyOnStop({place, cwd: '.', turnId: 'test', config: {enabled: true, commands}});
  assert.deepEqual((await verify()).checks.map(row => row.command), ['npm run lint']);
  assert.deepEqual((await verify(['my-check'])).checks.map(row => row.command), ['my-check']);
});

test('lint-only packages keep the project’s existing checks in mixed-language folders', () => {
  for (const [marker, checks] of [
    ['Cargo.toml', ['cargo check --quiet', 'cargo test --quiet']],
    ['go.mod', ['go test ./...']],
    ['Package.swift', ['swift test']],
    ['pyproject.toml', ['pytest -q']],
    ['pytest.ini', ['pytest -q']],
  ]) {
    const files = new Set(['package.json', 'pnpm-lock.yaml', marker]);
    const detect = scripts => commandsFromMarkers({isDirectory: true, files, packageJson: JSON.stringify({scripts})});
    assert.deepEqual(detect({lint: 'eslint .'}), [...checks, 'pnpm run lint']);
    assert.deepEqual(detect({lint: 'eslint --watch'}), checks);
    assert.deepEqual(detect({test: 'node --test', lint: 'eslint .'}), ['pnpm test', 'pnpm run lint']);
  }
});

test('abort releases the turn immediately but escalates only while verification is still running', async t => {
  t.mock.timers.enable({apis: ['setTimeout']});
  for (const mode of ['stuck', 'exits', 'timeout-then-stop', 'aborted-at-launch']) {
    const controller = new AbortController();
    const done = Promise.withResolvers();
    const signals = [];
    const run = runVerifyCommand('check', '.', {
      signal: controller.signal, timeoutMs: 500,
      start() {
        if (mode === 'aborted-at-launch') controller.abort();
        return {done: done.promise, kill: signal => signals.push(signal)};
      },
    });
    if (mode === 'timeout-then-stop') t.mock.timers.tick(500);
    controller.abort();
    await assert.rejects(run, {name: 'AbortError'});
    assert.deepEqual(signals, ['SIGTERM']);
    if (mode === 'exits') {
      done.resolve({exitCode: 1});
      await done.promise;
    }
    t.mock.timers.tick(2_001);
    assert.deepEqual(signals, mode === 'exits' ? ['SIGTERM'] : ['SIGTERM', 'SIGKILL']);
    done.resolve({exitCode: 1});
  }
});

test('detectVerificationCommands: detects pnpm/npm/Cargo/Go and skips watch/placeholder scripts', () => {
  const pnpmDir = path.join(tmpRoot, 'proj-pnpm');
  mkdirSync(pnpmDir, {recursive: true});
  writeFileSync(path.join(pnpmDir, 'pnpm-lock.yaml'), 'lockfileVersion: 9\n');
  writeFileSync(path.join(pnpmDir, 'package.json'), JSON.stringify({
    scripts: {typecheck: 'tsc --noEmit', test: 'node --test', build: 'node build.mjs'},
  }));
  assert.deepEqual(detectVerificationCommands(pnpmDir), ['pnpm run typecheck', 'pnpm test']);

  const watchDir = path.join(tmpRoot, 'proj-watch');
  mkdirSync(watchDir, {recursive: true});
  writeFileSync(path.join(watchDir, 'package.json'), JSON.stringify({
    scripts: {test: 'echo "Error: no test specified" && exit 1', check: 'tsc --watch', build: 'vite build'},
  }));
  assert.deepEqual(detectVerificationCommands(watchDir), ['npm run build']);

  const rustDir = path.join(tmpRoot, 'proj-rust');
  mkdirSync(rustDir, {recursive: true});
  writeFileSync(path.join(rustDir, 'Cargo.toml'), '[package]\nname = "demo"\n');
  assert.deepEqual(detectVerificationCommands(rustDir), ['cargo check --quiet', 'cargo test --quiet']);

  const goDir = path.join(tmpRoot, 'proj-go');
  mkdirSync(goDir, {recursive: true});
  writeFileSync(path.join(goDir, 'go.mod'), 'module example.com/demo\n');
  assert.deepEqual(detectVerificationCommands(goDir), ['go test ./...']);
});

test('runVerifyOnStop: runs commands, records exit codes, durations, summaries, and skips when disabled', async () => {
  const workDir = path.join(tmpRoot, 'run-dir');
  mkdirSync(workDir, {recursive: true});

  const disabled = await runVerifyOnStop({turnId: 't0', cwd: workDir, config: {enabled: false, commands: ['echo hi']}});
  assert.equal(disabled, undefined);

  const evidence = await runVerifyOnStop({
    turnId: 't1',
    cwd: workDir,
    config: {enabled: true, commands: ['echo "12 tests passed"', 'node -e "console.error(\'AssertionError: boom\'); process.exit(3)"']},
  });
  assert.ok(evidence);
  assert.equal(evidence.role, 'verify-evidence');
  assert.equal(evidence.turnId, 't1');
  assert.equal(evidence.passed, false);
  assert.equal(evidence.checks.length, 2);
  assert.equal(evidence.checks[0].passed, true);
  assert.equal(evidence.checks[0].exitCode, 0);
  assert.match(evidence.checks[0].summary, /12 tests passed/);
  assert.equal(evidence.checks[1].passed, false);
  assert.equal(evidence.checks[1].exitCode, 3);
  assert.match(evidence.checks[1].summary, /AssertionError: boom/);
  assert.equal(summarizeCheckOutput('', '', 0, true), 'Timed out before finishing.');
});

test('turnDidCodingWork and transcript bookkeeping rules for verify-evidence', () => {
  assert.equal(turnDidCodingWork([
    {role: 'user', content: 'hi'},
    {role: 'assistant', content: [{type: 'text', text: 'hello'}]},
  ]), false);
  assert.equal(turnDidCodingWork([
    {role: 'user', content: 'fix test'},
    {role: 'assistant', content: [{type: 'toolCall', id: 'c1', name: 'edit', arguments: {}}]},
    {role: 'toolResult', toolCallId: 'c1', toolName: 'edit', content: []},
    {role: 'assistant', content: [{type: 'text', text: 'done'}]},
  ]), true);

  assert.equal(BOOKKEEPING_ROLES.has('verify-evidence'), true);
  const evidenceMsg = {role: 'verify-evidence', turnId: 't1', timestamp: 20, passed: true, durationMs: 42, cwd: '/tmp', checks: []};
  const ctx = chatContext([
    {id: '1', msg: {role: 'user', content: 'hi', timestamp: 1}},
    {id: '2', msg: {role: 'assistant', content: [{type: 'text', text: 'done'}], timestamp: 10}},
    {id: '3', msg: evidenceMsg},
  ]);
  assert.equal(ctx.some(m => m.role === 'verify-evidence'), false, 'verify-evidence is kept out of model prompt context');
  const activity = projectTurnActivity([{msg: evidenceMsg}]);
  assert.equal(activity.length, 1);
  assert.equal(activity[0].role, 'verify-evidence');
});

test('parseMoaArgs & runMoa: parallel fan-out, resilient partial failure, and unified synthesis with source attribution', async () => {
  assert.deepEqual(parseMoaArgs('Compare SQLite WAL vs journal'), {
    prompt: 'Compare SQLite WAL vs journal',
    explicitModels: [],
  });
  assert.deepEqual(parseMoaArgs('--models openai/gpt-5,anthropic/claude-opus-4 Explain Raft'), {
    prompt: 'Explain Raft',
    explicitModels: [
      {provider: 'openai', modelId: 'gpt-5'},
      {provider: 'anthropic', modelId: 'claude-opus-4'},
    ],
  });

  const startedAt = new Map();
  let maxConcurrent = 0;
  let active = 0;
  const result = await runMoa({
    prompt: 'Best way to batch SQLite writes?',
    models: [
      {provider: 'anthropic', modelId: 'claude-sonnet', displayName: 'Claude Sonnet'},
      {provider: 'openai', modelId: 'gpt-5', displayName: 'GPT-5'},
      {provider: 'google', modelId: 'gemini-pro', displayName: 'Gemini Pro'},
    ],
    synthesizer: {provider: 'anthropic', modelId: 'claude-sonnet', displayName: 'Claude Sonnet'},
    modelManager: {resolve: async () => undefined, streamSimple: () => { throw new Error('unused'); }},
    callModel: async (sel, args) => {
      if (args.system.includes('synthesizing')) {
        assert.match(args.text, /Claude Sonnet/);
        assert.match(args.text, /GPT-5/);
        return {
          text: 'Unified answer: wrap up to 64 writes in BEGIN IMMEDIATE with per-item SAVEPOINTs.',
          stopReason: 'stop',
          usage: {input: 100, output: 40, cacheRead: 0, cacheWrite: 0, totalTokens: 140, cost: {input: 0.01, output: 0.01, cacheRead: 0, cacheWrite: 0, total: 0.02}},
        };
      }
      active += 1;
      maxConcurrent = Math.max(maxConcurrent, active);
      startedAt.set(sel.modelId, Date.now());
      await new Promise(resolve => setTimeout(resolve, 25));
      active -= 1;
      if (sel.modelId === 'gemini-pro') throw new Error('Rate limited');
      return {
        text: `Perspective from ${sel.displayName}: batch in one transaction.`,
        stopReason: 'stop',
        usage: {input: 50, output: 20, cacheRead: 0, cacheWrite: 0, totalTokens: 70, cost: {input: 0.005, output: 0.005, cacheRead: 0, cacheWrite: 0, total: 0.01}},
      };
    },
  });

  assert.equal(maxConcurrent, 3, 'all 3 candidate models ran in parallel');
  assert.match(result.answer, /BEGIN IMMEDIATE/);
  assert.equal(result.attribution.models.length, 3);
  assert.equal(result.attribution.models.filter(m => m.status === 'ok').length, 2);
  assert.equal(result.attribution.models.find(m => m.modelId === 'gemini-pro')?.status, 'error');
  assert.equal(result.usage?.totalTokens, 280);
});

test('runVerifyOnStop: routes command execution through supervised daemon launcher when supplied', async () => {
  const cwd = path.join(tmpRoot, 'launcher-proj');
  mkdirSync(cwd, {recursive: true});
  const calls = [];
  const fakeLauncher = (file, args, opts) => {
    calls.push({file, args, cwd: opts.cwd});
    opts.onStdout(Buffer.from('all checks ok\n'));
    return {
      done: Promise.resolve({exitCode: 0, signal: null}),
      kill() {},
    };
  };
  const evidence = await runVerifyOnStop({
    turnId: 'turn-launcher',
    cwd,
    config: {enabled: true, commands: ['echo supervised'], autoDetect: false},
    launcher: fakeLauncher,
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].cwd, cwd);
  assert.equal(evidence?.passed, true);
  assert.equal(evidence?.checks[0]?.summary, 'all checks ok');
});

test('Verify-on-Stop wire contract: accepts both flat #105 iOS inputs and nested desktop config, returns both flat and nested fields', () => {
  const acct = path.join(tmpRoot, 'acct-wire');
  mkdirSync(acct, {recursive: true});
  const store = createVerifyOnStopStore(() => acct);

  const offReply = formatVerifyOnStopReply(store.getConfig(0, {sessionId: 'c1', projectId: 'p1'}));
  assert.equal(offReply.enabled, false);
  assert.equal(offReply.source, 'off');
  assert.deepEqual(offReply.commands, []);
  assert.equal(offReply.timeoutMs, DEFAULT_VERIFY_TIMEOUT_MS);
  assert.equal(offReply.effective.enabled, false);

  const flatParsed = normalizeVerifyOnStopInput({enabled: true, commands: ['pnpm test'], timeoutMs: 30_000});
  assert.equal(flatParsed.ok, true);
  store.setConfig(0, {projectId: 'p1'}, flatParsed.config);
  const projReply = formatVerifyOnStopReply(store.getConfig(0, {sessionId: 'c1', projectId: 'p1'}));
  assert.equal(projReply.enabled, true);
  assert.equal(projReply.source, 'project');
  assert.deepEqual(projReply.commands, ['pnpm test']);
  assert.equal(projReply.timeoutMs, 30_000);
  assert.equal(projReply.project?.enabled, true);

  const nestedParsed = normalizeVerifyOnStopInput({config: {enabled: false, commands: ['pnpm check']}});
  assert.equal(nestedParsed.ok, true);
  store.setConfig(0, {sessionId: 'c1'}, nestedParsed.config);
  const chatReply = formatVerifyOnStopReply(store.getConfig(0, {sessionId: 'c1', projectId: 'p1'}));
  assert.equal(chatReply.enabled, false);
  assert.equal(chatReply.source, 'chat');
  assert.deepEqual(chatReply.commands, ['pnpm check']);
  assert.equal(chatReply.chat?.enabled, false);

  const clearParsed = normalizeVerifyOnStopInput({config: null});
  assert.equal(clearParsed.ok, true);
  assert.equal(clearParsed.config, null);

  assert.equal(normalizeVerifyOnStopInput({}).ok, false);
});

test('runMoa names a member and the synthesizer chosen without a name by the model list, never by raw id', async () => {
  const result = await runMoa({
    prompt: 'Compare',
    models: [{provider: 'meta', modelId: 'muse-spark-1.4'}, {provider: 'openai', modelId: 'gpt-6-luna', displayName: 'GPT-6 Luna'}],
    synthesizer: {provider: 'meta', modelId: 'muse-spark-1.4'},
    modelManager: {resolve: async () => undefined, streamSimple: () => { throw new Error('unused'); }},
    nameOf: (provider, modelId) => provider === 'meta' && modelId === 'muse-spark-1.4' ? 'Muse Spark 1.4' : undefined,
    callModel: async (_sel, args) => ({text: args.system.includes('synthesizing') ? args.text : 'Answer', stopReason: 'stop'}),
  });
  assert.deepEqual(result.attribution.models.map(m => m.displayName), ['Muse Spark 1.4', 'GPT-6 Luna']);
  assert.equal(result.attribution.synthesizer.displayName, 'Muse Spark 1.4');
  assert.doesNotMatch(result.answer, /meta\/muse-spark/);
});
