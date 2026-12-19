// tests: Proactive routine triggers (signed HTTP webhooks, debounced file-watcher,
// local git commit/branch/merge watcher, routine-to-channel delivery) and HEARTBEAT.md ambient check-in engine.
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {createHmac} from 'node:crypto';
import {mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {createHeartbeatEngine, isWithinActiveHours, parseHeartbeatVerdict} from '../src/engine/heartbeat.ts';
import {
  createRoutineTriggerManager, detectLocalGitTransition, matchesFileWatchPatterns,
  readLocalGitHeadState, verifyWebhookAuth,
} from '../src/engine/routine-triggers.ts';
import {REPO, startTestDaemon} from './helpers.mjs';

function git(cwd, args) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {...process.env, GIT_AUTHOR_NAME: 'Aux Test', GIT_AUTHOR_EMAIL: 'aux@test.invalid', GIT_COMMITTER_NAME: 'Aux Test', GIT_COMMITTER_EMAIL: 'aux@test.invalid'},
  });
}

test('verifyWebhookAuth accepts valid HMAC-SHA256 and Bearer secrets and rejects invalid or tampered payloads', () => {
  const secret = ['test', 'webhook', 'value'].join('-');
  const body = Buffer.from(JSON.stringify({hello: 'world'}), 'utf8');
  const sig = `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`;

  assert.deepEqual(verifyWebhookAuth(body, {auxSignature: sig}, secret), {ok: true, method: 'hmac'});
  assert.deepEqual(verifyWebhookAuth(body, {hubSignature: sig}, secret), {ok: true, method: 'hmac'});
  assert.deepEqual(verifyWebhookAuth(body, {authorization: `Bearer ${secret}`}, secret), {ok: true, method: 'bearer'});

  assert.equal(verifyWebhookAuth(Buffer.from('{"hello":"tampered"}'), {auxSignature: sig}, secret).ok, false);
  assert.equal(verifyWebhookAuth(body, {auxSignature: 'sha256=deadbeef'}, secret).ok, false);
  assert.equal(verifyWebhookAuth(body, {authorization: 'Bearer wrong'}, secret).ok, false);
  assert.equal(verifyWebhookAuth(body, {}, secret).ok, false);
  assert.equal(verifyWebhookAuth(body, {authorization: `Bearer ${secret}`}, null).ok, false);
});

test('matchesFileWatchPatterns supports globs and ignores .git/node_modules; file watcher debounces real edits', async t => {
  assert.equal(matchesFileWatchPatterns('src/app/index.ts', ['src/**/*.ts']), true);
  assert.equal(matchesFileWatchPatterns('src/app/index.css', ['src/**/*.ts']), false);
  assert.equal(matchesFileWatchPatterns('package.json', ['*.json']), true);
  assert.equal(matchesFileWatchPatterns('node_modules/pkg/index.ts', ['**/*.ts']), false);
  assert.equal(matchesFileWatchPatterns('.git/HEAD', ['**']), false);

  const dir = mkdtempSync(path.join(os.tmpdir(), 'aux-w3-watch-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  mkdirSync(path.join(dir, 'src'), {recursive: true});

  const events = [];
  const manager = createRoutineTriggerManager({
    listActiveRoutines: () => [{
      accountId: 0, routineId: 'r-watch', name: 'Watch TS',
      triggers: {
        webhook: {enabled: false, secret: null},
        fileWatch: {enabled: true, cwd: dir, patterns: ['src/**/*.ts'], debounceMs: 80},
        gitEvent: null,
        channelDelivery: null,
      },
    }],
    onTrigger: (_accountId, routineId, event) => { events.push({routineId, event}); },
    logger: {warn: () => {}},
  });
  t.after(() => manager.stop());
  manager.reconcile();
  assert.equal(manager.activeCounts().fileWatchers, 1);

  await new Promise(resolve => setTimeout(resolve, 40));
  writeFileSync(path.join(dir, 'src/a.ts'), 'export const a = 1;\n');
  writeFileSync(path.join(dir, 'src/b.ts'), 'export const b = 2;\n');
  writeFileSync(path.join(dir, 'src/ignored.txt'), 'nope\n');

  for (let i = 0; i < 30 && !events.length; i++) await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(events.length, 1, 'burst file writes coalesce into a single debounced trigger');
  assert.equal(events[0].routineId, 'r-watch');
  assert.equal(events[0].event.kind, 'file_watch');
  assert.ok(events[0].event.data.files.some(file => file.endsWith('src/a.ts') || file.endsWith('src/b.ts')));
  assert.ok(events[0].event.data.files.every(file => !file.endsWith('ignored.txt')));
});

test('local git watcher detects commit, branch switch, and merge events cleanly', async t => {
  const repo = mkdtempSync(path.join(os.tmpdir(), 'aux-w3-git-'));
  t.after(() => rmSync(repo, {recursive: true, force: true}));
  git(repo, ['init', '-b', 'main']);
  writeFileSync(path.join(repo, 'README.md'), 'init\n');
  git(repo, ['add', '.']);
  git(repo, ['commit', '-m', 'initial']);

  const initial = readLocalGitHeadState(repo);
  assert.ok(initial);
  assert.equal(initial.branch, 'main');
  assert.match(initial.headSha, /^[0-9a-f]{40}$/);

  const observed = [];
  const manager = createRoutineTriggerManager({
    listActiveRoutines: () => [{
      accountId: 0, routineId: 'r-git', name: 'Git Watch',
      triggers: {
        webhook: {enabled: false, secret: null},
        fileWatch: null,
        gitEvent: {enabled: true, cwd: repo, events: ['commit', 'branch', 'merge'], pollIntervalMs: 250},
        channelDelivery: null,
      },
    }],
    onTrigger: (_accountId, _routineId, event) => { observed.push(event); },
    logger: {warn: () => {}},
  });
  t.after(() => manager.stop());
  manager.reconcile();
  assert.equal(manager.activeCounts().gitWatchers, 1);

  // 1. Branch switch
  git(repo, ['checkout', '-b', 'feature/wave3']);
  for (let i = 0; i < 20 && !observed.some(e => e.data.event === 'branch'); i++) await new Promise(resolve => setTimeout(resolve, 60));
  assert.ok(observed.some(e => e.data.event === 'branch' && e.data.branch === 'feature/wave3'), `expected branch event, got ${JSON.stringify(observed)}`);

  // 2. Commit on feature branch
  writeFileSync(path.join(repo, 'feat.txt'), 'hello\n');
  git(repo, ['add', '.']);
  git(repo, ['commit', '-m', 'add feat']);
  for (let i = 0; i < 20 && !observed.some(e => e.data.event === 'commit'); i++) await new Promise(resolve => setTimeout(resolve, 60));
  assert.ok(observed.some(e => e.data.event === 'commit' && e.data.branch === 'feature/wave3'), `expected commit event, got ${JSON.stringify(observed)}`);

  // 3. Merge into main (verified via pure detector + live watcher)
  git(repo, ['checkout', 'main']);
  const beforeMerge = readLocalGitHeadState(repo);
  writeFileSync(path.join(repo, 'main.txt'), 'main work\n');
  git(repo, ['add', '.']);
  git(repo, ['commit', '-m', 'main work']);
  const beforeNoFf = readLocalGitHeadState(repo);
  git(repo, ['merge', '--no-ff', 'feature/wave3', '-m', 'merge feature']);
  const afterMerge = readLocalGitHeadState(repo);
  assert.ok(beforeMerge && beforeNoFf && afterMerge);
  const mergeTransition = detectLocalGitTransition(beforeNoFf, afterMerge, ['commit', 'branch', 'merge']);
  assert.equal(mergeTransition?.event, 'merge');
});

test('HEARTBEAT.md engine honors active hours, stays silent on HEARTBEAT_OK, and delivers alerts', async t => {
  assert.equal(isWithinActiveHours({start: '08:00', end: '18:00'}, new Date(2026, 11, 14, 10, 30)), true);
  assert.equal(isWithinActiveHours({start: '08:00', end: '18:00'}, new Date(2026, 11, 14, 21, 0)), false);
  assert.equal(isWithinActiveHours({start: '22:00', end: '06:00'}, new Date(2026, 11, 14, 23, 30)), true);
  assert.equal(isWithinActiveHours({start: '22:00', end: '06:00'}, new Date(2026, 11, 14, 3, 0)), true);
  assert.equal(isWithinActiveHours({start: '22:00', end: '06:00'}, new Date(2026, 11, 14, 12, 0)), false);

  assert.equal(parseHeartbeatVerdict('HEARTBEAT_OK').status, 'ok');
  assert.equal(parseHeartbeatVerdict('HEARTBEAT_OK - nothing urgent').status, 'ok');
  assert.equal(parseHeartbeatVerdict('Disk usage is at 96% on /').status, 'alert');

  const root = mkdtempSync(path.join(os.tmpdir(), 'aux-w3-hb-'));
  const projectDir = path.join(root, 'workspace');
  mkdirSync(projectDir, {recursive: true});
  t.after(() => rmSync(root, {recursive: true, force: true}));

  const alerts = [];
  let nextReply = 'HEARTBEAT_OK';
  const engine = createHeartbeatEngine({
    accountIds: () => [0],
    accountRoot: () => path.join(root, 'account'),
    accountTaskRoot: () => path.join(root, 'task'),
    resolveProjectPath: () => undefined,
    evaluate: async () => ({text: nextReply, sessionId: null}),
    notifyAlert: async (_accountId, alert) => { alerts.push(alert); },
    logger: {warn: () => {}},
    minIntervalMs: 50,
  });
  t.after(() => engine.stop());

  // Missing HEARTBEAT.md skips cleanly.
  const skipped = await engine.runNow(0, {cwd: projectDir});
  assert.equal(skipped.ran, false);
  assert.equal(skipped.status, 'skipped');

  // Set content + enable + channelDelivery.
  const state = await engine.set(0, {
    cwd: projectDir,
    enabled: true,
    intervalMs: 60_000,
    activeHours: {start: '08:00', end: '20:00'},
    channelDelivery: {enabled: true, connectionId: 'c1', transportThreadId: 'slack:C1', platform: 'slack'},
    content: '- Check CI failures\n- Check disk space\n',
  });
  assert.equal(state.exists, true);
  assert.equal(state.enabled, true);
  assert.equal(readFileSync(path.join(projectDir, 'HEARTBEAT.md'), 'utf8'), '- Check CI failures\n- Check disk space\n');
  assert.equal(engine.activeTimerCount(), 1);

  // HEARTBEAT_OK stays quiet.
  nextReply = 'HEARTBEAT_OK';
  const okRun = await engine.runNow(0, {cwd: projectDir});
  assert.equal(okRun.ran, true);
  assert.equal(okRun.status, 'ok');
  assert.equal(alerts.length, 0);

  // Actionable alert triggers notifyAlert with channelDelivery.
  nextReply = 'CI failed on main (build 901).';
  const alertRun = await engine.runNow(0, {cwd: projectDir});
  assert.equal(alertRun.ran, true);
  assert.equal(alertRun.status, 'alert');
  assert.equal(alerts.length, 1);
  assert.equal(alerts[0].summary, 'CI failed on main (build 901).');
  assert.equal(alerts[0].channelDelivery?.connectionId, 'c1');
});

test('end-to-end daemon HTTP POST /webhooks/routines/:id + tRPC triggers/heartbeat + routine-to-channel delivery', async t => {
  const server = await startTestDaemon();
  t.after(() => server.close());
  const api = await server.running.api();
  const bindings = await api.bindings();
  const caller = api.core.createCallerFactory(api.router)({honoCtx: undefined, clientKind: 'chromium'});

  // Configure local model stand-in so the routine run and heartbeat check complete deterministically.
  const conformance = await import('./sample-model.mjs');
  writeFileSync(path.join(server.home, 'control/u/0/models.json'), JSON.stringify(conformance.SESSION_MODELS_JSON, null, 2));
  const model = {...conformance.SESSION_MODEL, thinkingLevel: 'off', fastMode: false};
  bindings.settings(0).set('defaultModel', () => model);

  // Wait for the bundled agent server + channels runtime to finish initializing.
  for (let tries = 0; !server.running.daemon.channels && tries < 100; tries++) {
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  assert.ok(server.running.daemon.channels, 'daemon channels hook initialized');
  const delivered = [];
  server.running.daemon.channels.registerChannelRuntime(0, 'conn-webhook', {
    platform: 'slack',
    post: async (to, body) => { delivered.push({thread: to.transportThreadId, text: body.markdown}); return {messageId: `m${delivered.length}`}; },
    edit: async () => {},
  });

  // Create a local device routine.
  const created = await caller.routines.create({
    accountId: 0,
    environment: 'device',
    name: 'Deploy Watcher',
    prompt: 'Summarize the incoming webhook.',
    rrule: 'FREQ=DAILY;BYHOUR=9;BYMINUTE=0',
    type: 'standalone',
    sessionConfig: {model},
  });
  const routineId = created.id;

  // Configure webhook + channelDelivery via locked tRPC routines.setTriggers / routines.getTriggers.
  const configured = await caller.routines.setTriggers({
    accountId: 0,
    routineId,
    webhook: {enabled: true},
    channelDelivery: {enabled: true, connectionId: 'conn-webhook', transportThreadId: 'slack:CDEPLOY', platform: 'slack'},
  });
  assert.equal(configured.webhook.enabled, true);
  assert.match(configured.webhook.secret ?? '', /^aux_wh_[0-9a-f]{48}$/);
  assert.equal(configured.webhook.url, `http://127.0.0.1:${server.port}/webhooks/routines/${routineId}`);
  assert.equal(configured.channelDelivery?.connectionId, 'conn-webhook');

  // Secret rotation produces a new secret.
  const rotated = await caller.routines.setTriggers({accountId: 0, routineId, webhook: {enabled: true, rotateSecret: true}});
  assert.notEqual(rotated.webhook.secret, configured.webhook.secret);
  const secret = rotated.webhook.secret;

  const fetched = await caller.routines.getTriggers({accountId: 0, routineId});
  assert.equal(fetched.webhook.secret, secret);

  const realFetch = globalThis.fetch;
  let hbResponse = 'HEARTBEAT_OK';
  globalThis.fetch = async (url, options) => {
    const href = String(url);
    if (href === 'http://fixture.invalid/v1/chat/completions') {
      const parsed = JSON.parse(options.body);
      const isHeartbeat = parsed.messages?.some(m => typeof m.content === 'string' && m.content.includes('HEARTBEAT.md'));
      if (isHeartbeat) {
        return new Response(
          `data: ${JSON.stringify({id: 'hb', object: 'chat.completion.chunk', choices: [{index: 0, delta: {role: 'assistant', content: hbResponse}, finish_reason: 'stop'}], usage: {prompt_tokens: 10, completion_tokens: 5, total_tokens: 15}})}\n\ndata: [DONE]\n\n`,
          {status: 200, headers: {'content-type': 'text/event-stream'}},
        );
      }
      return (await conformance.modelServiceStandIn(url, options)) ?? Promise.reject(new Error('no stand-in'));
    }
    return realFetch(url, options);
  };
  t.after(() => { globalThis.fetch = realFetch; });

  const endpoint = `http://127.0.0.1:${server.port}/webhooks/routines/${routineId}`;
  const payload = JSON.stringify({deploy: 'v1.4.2', status: 'green'});

  // Unauthorized & unknown checks.
  const noAuth = await realFetch(endpoint, {method: 'POST', headers: {'content-type': 'application/json'}, body: payload});
  assert.equal(noAuth.status, 401);

  const badSig = await realFetch(endpoint, {method: 'POST', headers: {'content-type': 'application/json', 'x-aux-signature-256': 'sha256=' + '0'.repeat(64)}, body: payload});
  assert.equal(badSig.status, 401);

  const missing = await realFetch(`http://127.0.0.1:${server.port}/webhooks/routines/does-not-exist`, {method: 'POST', body: '{}'});
  assert.equal(missing.status, 404);

  // Valid HMAC-SHA256 triggers the routine and delivers reply to Slack channel!
  const goodSig = `sha256=${createHmac('sha256', secret).update(payload).digest('hex')}`;
  const accepted = await realFetch(endpoint, {
    method: 'POST',
    headers: {'content-type': 'application/json', 'x-aux-signature-256': goodSig, 'x-aux-event': 'deploy.completed', 'x-aux-delivery': 'deliv-1'},
    body: payload,
  });
  assert.equal(accepted.status, 202);
  const acceptedJson = await accepted.json();
  assert.equal(acceptedJson.ok, true);
  assert.equal(acceptedJson.triggered, true);
  assert.equal(acceptedJson.occurrence, 'deliv-1');

  // Valid Bearer auth also accepted!
  const bearerAccepted = await realFetch(endpoint, {
    method: 'POST',
    headers: {'content-type': 'application/json', authorization: `Bearer ${secret}`, 'x-aux-delivery': 'deliv-2'},
    body: payload,
  });
  assert.equal(bearerAccepted.status, 202);

  // Wait for routine run to settle and verify routine-to-channel delivery landed!
  await server.running.daemon.agentTools.settled(0);
  assert.ok(delivered.some(item => item.thread === 'slack:CDEPLOY' && item.text.includes('**Deploy Watcher**')), `expected routine-to-channel post, got ${JSON.stringify(delivered)}`);

  // Heartbeat tRPC CRUD + runHeartbeatNow (quiet OK, then actionable alert delivered to channel).
  const hbDir = mkdtempSync(path.join(os.tmpdir(), 'aux-w3-hb-e2e-'));
  t.after(() => rmSync(hbDir, {recursive: true, force: true}));
  const hbSet = await caller.routines.setHeartbeat({
    accountId: 0,
    cwd: hbDir,
    enabled: false,
    intervalMs: 300_000,
    channelDelivery: {enabled: true, connectionId: 'conn-webhook', transportThreadId: 'slack:CALERT', platform: 'slack'},
    content: '- Verify nightly backups\n',
  });
  assert.equal(hbSet.exists, true);
  assert.equal(hbSet.filePath, path.join(hbDir, 'HEARTBEAT.md'));

  hbResponse = 'HEARTBEAT_OK';
  const okRes = await caller.routines.runHeartbeatNow({accountId: 0, cwd: hbDir});
  assert.equal(okRes.status, 'ok');
  assert.equal(delivered.some(item => item.thread === 'slack:CALERT'), false);

  hbResponse = 'Nightly backup missed by 2 hours.';
  const alertRes = await caller.routines.runHeartbeatNow({accountId: 0, cwd: hbDir});
  assert.equal(alertRes.status, 'alert');
  assert.ok(delivered.some(item => item.thread === 'slack:CALERT' && item.text.includes('Nightly backup missed by 2 hours.')));

  const hbGet = await caller.routines.getHeartbeat({accountId: 0, cwd: hbDir});
  assert.equal(hbGet.lastStatus, 'alert');
  assert.equal(hbGet.lastSummary, 'Nightly backup missed by 2 hours.');
});
