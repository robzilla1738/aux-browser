// End-to-end daemon tests for Proactive Follow-Up Routine suggestions and one-time scheduled Routine execution.
import assert from 'node:assert/strict';
import {writeFileSync} from 'node:fs';
import path from 'node:path';
import {after, test} from 'node:test';
import {loadBundle, REPO, startTestDaemon, tempHome} from './helpers.mjs';

const {resolveOneTimeRunAt, oneTimeRRule} = await import('../src/services/wall-time.ts');
const {getNextRunAt, normalizeRRule} = await (await loadBundle()).loadServices();
const {createFollowupRoutineTool} = await import('../src/tools/followup-routine.ts');
const {chatToolset} = await import('../src/engine/toolset.ts');
const {FOLLOWUP_ROUTINE_TOOL_NAME} = await import('../src/prompts/aux-tools.ts');
const {buildSystemPrompt} = await import('../src/prompts/system.ts');
const {buildCliPrompt} = await import('../src/prompts/cli.ts');
const {CORE_DIRECT_TOOLS} = await import('../src/engine/model-tools.ts');
const {AUX_TOOL_NAMES} = await import('../src/skills/definitions.ts');
const {create: createRoutineStore} = await import('../../../vendor/aux-daemon/stores/routines.mjs');

test('resolveOneTimeRunAt handles UTC, explicit offsets, local wall-clock across DST, and date-only strings', () => {
  // Explicit UTC instant
  assert.equal(resolveOneTimeRunAt('2026-12-11T15:00:00Z', 'America/Chicago').toISOString(), '2026-12-11T15:00:00.000Z');
  // Explicit offset (-06:00 -> +6h UTC)
  assert.equal(resolveOneTimeRunAt('2026-12-11T09:00:00-06:00', 'UTC').toISOString(), '2026-12-11T15:00:00.000Z');
  // Floating wall-clock in Chicago winter (CST = UTC-6) vs summer (CDT = UTC-5)
  assert.equal(resolveOneTimeRunAt('2026-12-11T09:00', 'America/Chicago').toISOString(), '2026-12-11T15:00:00.000Z');
  assert.equal(resolveOneTimeRunAt('2026-07-11T09:00:00', 'America/Chicago').toISOString(), '2026-07-11T14:00:00.000Z');
  // Date-only defaults to 09:00 local time
  assert.equal(resolveOneTimeRunAt('2026-12-11', 'America/Chicago').toISOString(), '2026-12-11T15:00:00.000Z');
  // Canonical one-time RRULE round-trips cleanly with getNextRunAt
  const target = new Date('2026-12-11T15:00:00.000Z');
  const rule = oneTimeRRule(target);
  assert.equal(rule, 'DTSTART:20261211T150000Z\nRRULE:FREQ=DAILY;COUNT=1');
  assert.equal(normalizeRRule(rule, Date.parse('2026-12-09T18:00:00Z'), 'America/Chicago'), rule);
  assert.equal(getNextRunAt(rule, Date.parse('2026-12-09T18:00:00Z'), {timezone: 'America/Chicago'})?.toISOString(), '2026-12-11T15:00:00.000Z');
  assert.equal(getNextRunAt(rule, Date.parse('2026-12-11T15:00:00Z'), {timezone: 'America/Chicago'}), null);
  // Rejects invalid inputs and impossible calendar dates
  for (const bad of ['', 'tomorrow at 9am', '2026-02-30T09:00:00', '2026-13-01', '2026-12-11T25:00:00', '2026-12-11T09:00:00+25:00']) {
    assert.throws(() => resolveOneTimeRunAt(bad, 'America/Chicago'), /runAt/);
  }
});

test('suggest_followup_routine validates input, resolves local timezone, rejects past times, and mutates nothing', async () => {
  const now = Date.parse('2026-12-09T17:32:00.000Z'); // 11:32 AM CST
  const tool = createFollowupRoutineTool({timeZone: () => 'America/Chicago', now: () => now});
  assert.equal(tool.name, FOLLOWUP_ROUTINE_TOOL_NAME);

  const result = await tool.execute('call-1', {
    title: '  Re-check sample.example Google indexing  ',
    prompt: '  Open Google Search Console for sample.example and check whether /faq is indexed.  ',
    runAt: '2026-12-11T09:00:00',
    reason: '  Google Search Console needs 1-2 days to process indexing data.  ',
    url: 'https://search.example/search-console/index',
    permissionMode: 'guard',
  });
  assert.equal(result.details.kind, 'followup-routine-suggestion');
  assert.equal(result.details.title, 'Re-check sample.example Google indexing');
  assert.equal(result.details.prompt, 'Open Google Search Console for sample.example and check whether /faq is indexed.');
  assert.equal(result.details.runAt, '2026-12-11T15:00:00.000Z');
  assert.equal(result.details.timezone, 'America/Chicago');
  assert.equal(result.details.reason, 'Google Search Console needs 1-2 days to process indexing data.');
  assert.equal(result.details.url, 'https://search.example/search-console/index');
  assert.equal(result.details.permissionMode, 'guard');
  assert.match(result.content[0].text, /Nothing has been scheduled yet/);

  // Rejects past timestamps with helpful current-time hint
  await assert.rejects(
    () => tool.execute('call-2', {
      title: 'Past check',
      prompt: 'Check something.',
      runAt: '2026-12-08T09:00:00',
      reason: 'Too late.',
    }),
    /runAt must be in the future.*America\/Chicago/,
  );

  // Rejects non-http URLs and blank fields
  await assert.rejects(
    () => tool.execute('call-3', {
      title: 'Check',
      prompt: 'Check.',
      runAt: '2026-12-11T09:00:00',
      reason: 'Later.',
      url: 'javascript:alert(1)',
    }),
    /http or https/,
  );
  await assert.rejects(
    () => tool.execute('call-4', {title: '   ', prompt: 'Check.', runAt: '2026-12-11T09:00:00', reason: 'Later.'}),
    /title is required/,
  );
});

test('chatToolset offers suggest_followup_routine in interactive chats across all modes without asking, and excludes headless/subagent/onboarding chats', () => {
  const made = tempHome('aux-followup-toolset-');
  try {
    const baseHost = {
      controlHome: path.join(made.home, 'control'),
      taskHome: path.join(made.home, 'task'),
      accountRoot: path.join(made.home, 'task/u/0'),
      saveToolState() {},
      timeZone: () => 'America/Chicago',
      routines: {
        get: () => undefined,
        create: async () => { throw new Error('must not be called by suggest_followup_routine'); },
        update: async () => { throw new Error('must not be called'); },
        remove: async () => {},
        accessMode: () => 'guard',
        lastUserMessage: async () => undefined,
        notifyParent: async () => true,
      },
    };
    const makeChat = (extra = {}) => ({id: 'c1', cwd: made.home, permissionMode: 'guard', ...extra});

    // Offered and allowed without asking in read-only, plan, guard, finalConfirm, full-access, and even default: 'ask'
    for (const extra of [
      {permissionMode: 'read-only'},
      {permissionMode: 'guard'},
      {permissionMode: 'full-access'},
      {permissionMode: 'full-access', toolState: {plan: true}},
      {permissionMode: 'guard', runtimeConfig: {finalConfirm: true}},
      {permissionMode: 'guard', permission: {rules: {default: 'ask'}}},
      {harnessId: 'coder', permissionMode: 'guard'},
    ]) {
      const ts = chatToolset(makeChat(extra), baseHost);
      assert.equal(ts.names.includes(FOLLOWUP_ROUTINE_TOOL_NAME), true, `expected tool in ${JSON.stringify(extra)}`);
      assert.equal(ts.permit({tool: FOLLOWUP_ROUTINE_TOOL_NAME, args: {}}).verdict, 'allow', `expected allow in ${JSON.stringify(extra)}`);
    }

    // Respects explicit deny rule
    const denied = chatToolset(makeChat({permission: {rules: {deny: [{type: 'tool', tool: FOLLOWUP_ROUTINE_TOOL_NAME}]}}}), baseHost);
    assert.equal(denied.permit({tool: FOLLOWUP_ROUTINE_TOOL_NAME, args: {}}).verdict, 'deny');

    // Excluded from headless/subagent/routine/onboarding/unpaired-channel chats
    for (const extra of [
      {trigger: {type: 'onboarding'}},
      {trigger: {type: 'routine'}, routineId: 'r1'},
      {trigger: {type: 'channel'}},
      {trigger: {type: 'channel', unpaired: true}},
      {trigger: {headless: true}},
      {parentId: 'parent-1', trigger: {type: 'subagent'}},
    ]) {
      const ts = chatToolset(makeChat(extra), baseHost);
      assert.equal(ts.names.includes(FOLLOWUP_ROUTINE_TOOL_NAME), false, `did not expect tool in ${JSON.stringify(extra)}`);
    }

    assert.equal(CORE_DIRECT_TOOLS.has(FOLLOWUP_ROUTINE_TOOL_NAME), true);
    assert.equal(AUX_TOOL_NAMES.has(FOLLOWUP_ROUTINE_TOOL_NAME), true);
  } finally {
    made.remove();
  }
});

test('system and CLI prompts include strict non-spam follow-up guidance only when suggest_followup_routine is offered', () => {
  const base = {harness: 'agent', agent: {}, chat: {timeZone: 'America/Chicago'}};
  const withTool = buildSystemPrompt({...base, tools: ['get_time', FOLLOWUP_ROUTINE_TOOL_NAME]});
  const withoutTool = buildSystemPrompt({...base, tools: ['get_time']});
  assert.match(withTool, /suggest_followup_routine/);
  assert.match(withTool, /never call it for ordinary completed answers/i);
  assert.doesNotMatch(withoutTool, /suggest_followup_routine/);

  assert.match(buildCliPrompt({tools: ['routine_update', FOLLOWUP_ROUTINE_TOOL_NAME]}), /suggest_followup_routine/);
  assert.doesNotMatch(buildCliPrompt({tools: ['routine_update']}), /suggest_followup_routine/);
});

test('one-time scheduled routine runs once at its target instant, auto-completes, notifies parent, and never repeats', async () => {
  const cases = await import('./sample-model.mjs');
  const server = await startTestDaemon();
  after(() => server.close());
  const api = await server.running.api();
  const caller = api.core.createCallerFactory(api.router)({honoCtx: undefined, clientKind: 'chromium'});
  writeFileSync(path.join(server.home, 'control/u/0/models.json'), JSON.stringify(cases.SESSION_MODELS_JSON));
  const sql = (text, ...args) => server.running.daemon.data.stateSqlite(0).prepare(text)[/^\s*select/i.test(text) ? 'all' : 'run'](...args);
  const model = {...cases.SESSION_MODEL, thinkingLevel: 'off', fastMode: false};

  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, options) => (await cases.modelServiceStandIn(url, options)) ?? Promise.reject(new Error('network request refused'));
  try {
    // Schedule 1 hour in the future so createRoutine leaves it active with nextRunAt set.
    const target = new Date(Date.now() + 3_600_000);
    target.setMilliseconds(0);
    const created = await caller.routines.create({
      accountId: 0,
      environment: 'device',
      type: 'standalone',
      name: 'Re-check Search Console',
      prompt: 'Check Google Search Console indexing for /faq.',
      rrule: oneTimeRRule(target),
      sessionConfig: {model, permissionMode: 'guard', notificationsEnabled: true},
    });
    assert.equal(created.status, 'active');
    assert.equal(new Date(created.nextRunAt).toISOString(), target.toISOString());

    const bindings = await api.bindings();
    const store = createRoutineStore({
      stateDb: bindings.stateDb,
      stores: {
        routines: {
          tables: bindings.stores.sessions.tables,
          operators: bindings.stores.sessions.operators,
          settings: bindings.settings,
          routineSchema: bindings.schema('routineSchema'),
          EventBus: server.running.daemon.bus,
          launchPolicy: {paymentsEnabled: false},
          AccountRegistry: server.running.daemon.data.accounts,
          SessionStore: server.running.daemon.lifecycle.sessions,
          normalizeRRule,
          getNextRunAt,
          runRoutine: (accountId, routine) => caller.routines.runNow({accountId, routineId: routine.id}),
          logger: server.running.daemon.logger,
          getAccountRoot: server.running.daemon.data.paths.accountRoot,
        },
      },
    });
    const tickAt = new Date(target.getTime() + 5_000);
    const due = store.listDueRoutines(0, tickAt);
    assert.equal(due.some(item => item.id === created.id), true, 'one-time routine is due once its instant arrives');

    await store.runDueRoutine(0, created, tickAt);

    // Immediately transitions to completed with no nextRunAt
    const afterRun = await caller.routines.get({accountId: 0, routineId: created.id});
    assert.equal(afterRun.status, 'completed');
    assert.equal(afterRun.nextRunAt, null);

    // Wait for the spawned run chat to finish and verify parent notification
    const [run] = sql('select id, parent_id as parentId from sessions where routine_id = ? and parent_id is not null', created.id);
    assert.ok(run?.id, 'one-time routine started a run chat');
    await server.running.daemon.lifecycle.waitForIdle(0, run.id);

    let notified;
    for (const deadline = Date.now() + 5000; !notified && Date.now() < deadline; await new Promise(resolve => setTimeout(resolve, 20))) {
      notified = (await server.running.daemon.lifecycle.sessions.listAllMessageRows(0, run.parentId))
        .map(row => row.msg)
        .find(msg => msg.role === 'system-message' && msg.kind === 'routine_notification');
    }
    assert.equal(notified?.content, 'Noted: Check Google Search Console indexing for /faq.');

    // Subsequent scheduler checks must never re-fire the completed one-time routine
    const laterTick = new Date(target.getTime() + 86_400_000);
    assert.equal(store.listDueRoutines(0, laterTick).some(item => item.id === created.id), false);
    await store.runDueRoutine(0, created, laterTick);
    const runs = sql('select id from sessions where routine_id = ? and parent_id is not null', created.id);
    assert.equal(runs.length, 1, 'one-time routine ran exactly once');
  } finally {
    globalThis.fetch = realFetch;
  }
});
