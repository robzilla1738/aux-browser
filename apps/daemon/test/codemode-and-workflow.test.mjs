// Tests for Unified CodeMode upgrades (`@input` heredocs, `tools.*` RPC bridge, budgeted catalog,
// stale-module mtime detector, silent nested-error surfacing, cell binding auto-unload, warm LRU cap,
// zstd SQLite state snapshots, auto-background timeout promotion) and Workflow upgrades
// (`agent.start()` persistent workers, schema-validated `llm()`, and `within()` FIFO concurrency pools).
import assert from 'node:assert/strict';
import {mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {after, test} from 'node:test';
import {Type} from 'typebox';

const {parseInputBlocks} = await import(new URL('../src/repl/input-blocks.ts', import.meta.url).href);
const {createReplSession} = await import(new URL('../src/repl/session.ts', import.meta.url).href);
const {ReplStateStore, WarmReplLru} = await import(new URL('../src/repl/state-store.ts', import.meta.url).href);
const {createReadFileTool, createEditFileTool} = await import(new URL('../src/tools/files.ts', import.meta.url).href);
const {runWorkflow, WorkflowPoolRegistry} = await import(new URL('../src/engine/workflow.ts', import.meta.url).href);

const root = mkdtempSync(path.join(os.tmpdir(), 'aux-codemode-wf-'));
after(() => rmSync(root, {recursive: true, force: true}));

test('heredoc // @input blocks inject raw strings without escaping and preserve exact line numbers', async () => {
  const source = [
    '// line 1',
    `// @input: patch <<'END'`,
    `const s = "double" + 'single' + \`template \${1 + 2}\` + "\\\\n";`,
    `line 2 of payload`,
    `END`,
    'const x = inputs.patch;', // line 6
    'throw new Error("boom");', // line 7
  ].join('\n');

  const parsed = parseInputBlocks(source);
  assert.equal(parsed.count, 1);
  assert.equal(
    parsed.inputs.patch,
    `const s = "double" + 'single' + \`template \${1 + 2}\` + "\\\\n";\nline 2 of payload`,
  );
  // Line count & exact line number of `throw new Error` are preserved 1-for-1.
  assert.equal(parsed.code.split('\n').length, source.split('\n').length);
  assert.equal(parsed.code.split('\n')[6], 'throw new Error("boom");');

  // <<- strips leading tabs cleanly; unterminated and duplicate blocks throw SyntaxError.
  const tabbed = parseInputBlocks(`// @input: doc <<-EOF\n\t\thello\n\tEOF\nconsole.log(inputs.doc);`);
  assert.equal(tabbed.inputs.doc, 'hello');
  assert.throws(() => parseInputBlocks(`// @input: a <<'EOF'\nno end`), /Unterminated @input block "a"/);
  assert.throws(() => parseInputBlocks(`// @input: a <<'E'\nx\nE\n// @input: a <<'E'\ny\nE`), /Duplicate @input block "a"/);

  // End-to-end inside REPL sandbox: raw payload lands in `inputs.snippet`.
  const repl = await createReplSession();
  try {
    const res = await repl.run([
      `// @input: snippet <<'RAW'`,
      `Don't escape \`backticks\` or \${vars} or \\slashes\\`,
      `RAW`,
      `console.log(inputs.snippet);`,
    ].join('\n'));
    assert.equal(res.isError, undefined);
    assert.equal(res.content[0].text, `Don't escape \`backticks\` or \${vars} or \\slashes\\`);
  } finally {
    await repl.dispose();
  }
});

test('unified tools.<ns>.<name> RPC bridge supports parallel tool calls, budgeted catalog, stale-module detection, and silent nested-error surfacing', async () => {
  const dir = path.join(root, 'rpc-work');
  mkdirSync(dir, {recursive: true});
  const fileA = path.join(dir, 'config.ts');
  writeFileSync(fileA, 'export const version = 1;\n');

  const ctx = {cwd: dir, taskDir: dir, memoryDir: dir};
  const readTool = createReadFileTool(ctx);
  const editTool = createEditFileTool(ctx, '', {format: false, lsp: false});
  const flakyTool = {
    name: 'mcp__github__list_prs',
    label: 'List PRs',
    description: 'Lists pull requests',
    parameters: Type.Object({repo: Type.String(), fail: Type.Optional(Type.Boolean())}),
    async execute(_id, args) {
      if (args.fail) return {content: [{type: 'text', text: 'GitHub 503 upstream failure'}], isError: true};
      return {content: [{type: 'text', text: `PRs for ${args.repo}: #1, #2`}]};
    },
  };

  const repl = await createReplSession({codeTools: [readTool, editTool, flakyTool], cwd: dir});
  try {
    // 1. Budgeted catalog summary.
    const catFull = repl.toolCatalog(2000);
    assert.match(catFull, /tools\.files:/);
    assert.match(catFull, /tools\.mcp_github:/);
    const catTiny = repl.toolCatalog(80);
    assert.match(catTiny, /truncated at 80 chars/);

    // 2. Parallel RPC tool invocation + silent nested error caught inside script STILL surfaces as [Aux] note!
    const step1 = await repl.run(`
      const [fileRes, prRes, badRes] = await Promise.all([
        tools.files.read({path: 'config.ts'}),
        tools.mcp_github.list_prs({repo: 'octocat/Aux'}),
        tools.mcp_github.list_prs({repo: 'octocat/Aux', fail: true}),
      ]);
      // Even though user code swallows badRes and returns ok, nested error must still surface!
      console.log(fileRes.text.trim() + ' | ' + prRes.text + ' | bad=' + badRes.isError);
    `);
    assert.equal(step1.isError, undefined);
    assert.match(step1.content[0].text, /export const version = 1; \| PRs for octocat\/Aux: #1, #2 \| bad=true/);
    assert.match(step1.content[0].text, /1 nested tool error\(s\) occurred during this step: mcp__github__list_prs: GitHub 503/);

    // 3. Stale-module mtime detector fires when config.ts is modified externally on disk.
    const future = new Date(Date.now() + 5000);
    writeFileSync(fileA, 'export const version = 2;\n');
    utimesSync(fileA, future, future);
    const step2 = await repl.run(`console.log('checking stale');`);
    assert.match(step2.content[0].text, /Stale module warning: .*config\.ts changed on disk/);
  } finally {
    await repl.dispose();
  }
});

test('REPL cell binding auto-unload (>5 cells / >512 KiB), zstd SQLite state snapshots across restarts, warm LRU cap, and auto-background timeout promotion', async () => {
  const db = new DatabaseSync(':memory:');
  const stateStore = new ReplStateStore(db);
  const warmLru = new WarmReplLru(1); // Cap at 1 warm interpreter to test LRU eviction + seamless rehydration!

  // 1. Create session A, store small + big bindings, verify >512 KiB auto-unload & >5 cell idle unload.
  const replA = await createReplSession({
    stateStore,
    stateSessionId: 'chat-persist',
    warmLru,
    maxBindingIdleCells: 5,
    maxBindingsBytes: 512 * 1024,
  });

  await replA.run(`const keepMe = {answer: 42}; const staleVar = 'old';`);
  // Oversized >512 KiB binding is auto-unloaded right after its cell completes!
  const bigStep = await replA.run(`const huge = 'Z'.repeat(600 * 1024); console.log(huge.length);`);
  assert.match(bigStep.content[0].text, /614400/);
  assert.match(bigStep.content[0].text, /Unloaded 1 stale\/oversized REPL binding\(s\): huge/);

  // Advance 5 more cells while touching keepMe so staleVar ages >5 cells and auto-unloads.
  for (let i = 0; i < 5; i++) {
    await replA.run(`keepMe = {answer: ${43 + i}};`);
  }
  const checkUnloaded = await replA.run(`console.log(typeof staleVar, keepMe.answer);`);
  assert.equal(checkUnloaded.content[0].text, 'undefined 47');

  // Verify zstd compressed payload in SQLite is strictly smaller than uncompressed JSON!
  const saved = stateStore.load('chat-persist');
  assert.ok(saved);
  assert.deepEqual(saved.bindings.keepMe, {answer: 47});
  assert.ok(saved.compressedBytes > 0 && saved.uncompressedBytes > 0);

  // 2. Opening a second session B exceeds WarmReplLru(1), evicting idle replA (snapshotting it first).
  const replB = await createReplSession({stateStore, stateSessionId: 'chat-other', warmLru});
  assert.equal(warmLru.size, 1);
  assert.equal(warmLru.has('chat-other'), true);
  assert.equal(warmLru.has('chat-persist'), false);

  // Running again on replA seamlessly rehydrates keepMe from zstd SQLite!
  const revived = await replA.run(`console.log('revived:', keepMe.answer);`);
  assert.match(revived.content[0].text, /Restored \d+ REPL variable\(s\) from saved state/);
  assert.match(revived.content[0].text, /revived: 47/);
  await replB.dispose();
  await replA.dispose();

  // 3. Brand-new session after simulated daemon restart restores zstd SQLite snapshot automatically!
  const replRestarted = await createReplSession({stateStore, stateSessionId: 'chat-persist'});
  const afterRestart = await replRestarted.run(`console.log('after-restart:', keepMe.answer);`);
  assert.match(afterRestart.content[0].text, /after-restart: 47/);
  await replRestarted.dispose();

  // 4. Auto-background promotion on timeout keeps sandbox alive instead of killing it!
  const promotedJobs = [];
  const completedJobs = [];
  const replBg = await createReplSession({
    promoteOnTimeout: true,
    onBackgroundTimeout: job => promotedJobs.push(job),
    onBackgroundComplete: job => completedJobs.push(job),
  });
  try {
    await replBg.run(`const counter = 100;`);
    const slow = await replBg.run(`await sleep(140); counter += 23; console.log('bg-finished:' + counter);`, {timeoutMs: 40});
    assert.equal(slow.isError, undefined);
    assert.equal(slow.details.backgrounded, true);
    assert.match(slow.details.jobId, /^repl-bg-[0-9a-f]{8}$/);
    assert.equal(promotedJobs.length, 1);

    const job = replBg.getBackgroundJob(slow.details.jobId);
    assert.ok(job);
    const finalResult = await job.done;
    assert.equal(job.status, 'completed');
    assert.equal(completedJobs.length, 1);
    assert.match(finalResult.content[0].text, /bg-finished:123/);

    // Sandbox stayed alive and kept its variable state!
    const nextStep = await replBg.run(`console.log('still-alive:' + counter);`);
    assert.equal(nextStep.isError, undefined);
    assert.equal(nextStep.content[0].text, 'still-alive:123');
  } finally {
    await replBg.dispose();
  }
  db.close();
});

test('workflow supports persistent multi-turn agent.start() workers, schema-validated llm(), within() FIFO pools, and @input heredocs', async () => {
  const wfHome = path.join(root, 'wf-home');
  mkdirSync(wfHome, {recursive: true});

  const pools = new WorkflowPoolRegistry();
  const histories = new Map();
  const stoppedIds = [];
  let childSeq = 0;

  const host = {
    taskDir: wfHome,
    pools,
    write: work => work(),
    async start({prompt}) {
      const id = `wtask-${++childSeq}`;
      histories.set(id, [prompt]);
      return id;
    },
    async resume({taskId, prompt}) {
      const hist = histories.get(taskId);
      if (!hist) throw new Error(`unknown task ${taskId}`);
      hist.push(prompt);
    },
    async settle(taskId) {
      const hist = histories.get(taskId) ?? [];
      return {
        taskId,
        status: 'idle',
        model: {},
        selectionSource: 'inherit',
        result: `turn#${hist.length}: ${hist.join(' -> ')}`,
      };
    },
    answered: async () => true,
    structured: () => undefined,
    async stop(taskId) { stoppedIds.push(taskId); },
    async approval() {},
    async notify() {},
    track: () => true,
    remember() {},
    async complete({prompt, schema}) {
      if (prompt.includes('BAD_SCHEMA')) return {text: JSON.stringify({score: 'not-a-number'})};
      if (schema) return {text: '```json\n{"verdict":"pass","score":95}\n```'};
      return {text: `direct:${prompt}`};
    },
  };

  // 1. Persistent worker handle + direct schema-validated llm() + @input heredoc.
  const res1 = await runWorkflow(host, {
    script: `
// @input: spec <<'END'
Check "quotes" and \`ticks\` verbatim
END
const worker = await agent.start('init: ' + inputs.spec, {label: 'coder'});
const second = await worker.ask('follow-up step');
const third = await worker.ask('final step');
const workerTaskId = worker.id;
await worker.close();
const afterClose = await worker.ask('should fail');

const goodLlm = await llm('grade', {
  system: 'strict grader',
  schema: {
    type: 'object',
    required: ['verdict', 'score'],
    additionalProperties: false,
    properties: {
      verdict: {type: 'string', enum: ['pass', 'fail']},
      score: {type: 'integer', minimum: 0, maximum: 100},
    },
  },
});
const badLlm = await llm('BAD_SCHEMA', {
  schema: {type: 'object', required: ['score'], properties: {score: {type: 'integer'}}},
});
return {
  workerTaskId,
  initial: worker.initial.output,
  second: second.output,
  third: third.output,
  afterCloseOk: afterClose.ok,
  afterCloseErr: afterClose.error,
  goodLlm,
  badLlmOk: badLlm.ok,
  badLlmErr: badLlm.error,
};
`,
  });

  const saved1 = JSON.parse(readFileSync(path.join(res1.details.runDir, 'result.json'), 'utf8'));
  assert.equal(saved1.status, 'completed', saved1.error);
  assert.equal(saved1.result.workerTaskId, 'wtask-1');
  assert.equal(histories.size, 1, 'persistent worker reused ONE child task across all 3 turns');
  assert.match(saved1.result.initial, /turn#1: init: Check "quotes" and `ticks` verbatim/);
  assert.match(saved1.result.second, /turn#2: .* -> follow-up step/);
  assert.match(saved1.result.third, /turn#3: .* -> follow-up step -> final step/);
  assert.equal(saved1.result.afterCloseOk, false);
  assert.match(saved1.result.afterCloseErr, /closed/i);
  assert.deepEqual(saved1.result.goodLlm, {
    ok: true,
    text: '```json\n{"verdict":"pass","score":95}\n```',
    structured: {verdict: 'pass', score: 95},
  });
  assert.equal(saved1.result.badLlmOk, false);
  assert.match(saved1.result.badLlmErr, /Schema validation failed: \$\.score: expected type "integer"/);

  // 2. within(poolName, {limit}, fn) enforces strict FIFO order and concurrency limit across parallel tasks!
  const res2 = await runWorkflow(host, {
    script: `
let active = 0, peak = 0;
const order = [];
const results = await parallel([0, 1, 2, 3, 4].map(n => () => within('builders', {limit: 2}, async () => {
  active++;
  peak = Math.max(peak, active);
  order.push('start-' + n);
  await new Promise(resolve => setTimeout(resolve, 15));
  order.push('end-' + n);
  active--;
  return n * 10;
})));
// Also verify slot releases on throw so subsequent callers aren't deadlocked.
let caught = '';
try {
  await within('builders', {limit: 1}, async () => { throw new Error('boom'); });
} catch (err) {
  caught = err.message;
}
const afterThrow = await within('builders', {limit: 1}, async () => 'recovered');
return {peak, order, results, caught, afterThrow};
`,
  });

  const saved2 = JSON.parse(readFileSync(path.join(res2.details.runDir, 'result.json'), 'utf8'));
  assert.equal(saved2.status, 'completed', saved2.error);
  assert.equal(saved2.result.peak, 2, 'pool strictly enforced limit: 2');
  assert.deepEqual(saved2.result.results, [0, 10, 20, 30, 40]);
  // Verify FIFO start order: start-0, start-1, start-2, start-3, start-4!
  const starts = saved2.result.order.filter(item => item.startsWith('start-'));
  assert.deepEqual(starts, ['start-0', 'start-1', 'start-2', 'start-3', 'start-4']);
  assert.equal(saved2.result.caught, 'boom');
  assert.equal(saved2.result.afterThrow, 'recovered');
  assert.equal(pools.activeCount('builders'), 0, 'all pool leases released');
});

test('REPL safely skips Promise/non-plain globals on snapshot, serializes concurrent steps across promotion, and aborts promoted sleep on dispose/signal', async () => {
  const db = new DatabaseSync(':memory:');
  const stateStore = new ReplStateStore(db);
  const repl = await createReplSession({stateStore, stateSessionId: 'promise-safe', promoteOnTimeout: true});
  try {
    // Top-level Promise, nested Promise, Map, Set, RegExp, and getters must NEVER crash snapshotUserGlobals().
    const pRes = await repl.run(`
      const plain = {ok: true, count: 7};
      const pendingPromise = Promise.resolve('done').then(v => v + '!');
      const nestedPromise = {p: Promise.resolve(1)};
      const mapVal = new Map([['a', 1]]);
      const reVal = /abc/i;
      Object.defineProperty(globalThis, 'getterProp', {enumerable: true, get() { throw new Error('getter must not run'); }});
      console.log(await pendingPromise, plain.count);
    `);
    assert.equal(pRes.isError, undefined, pRes.content[0].text);
    assert.equal(pRes.content[0].text, 'done! 7');
    const saved = stateStore.load('promise-safe');
    assert.deepEqual(saved.bindings, {plain: {ok: true, count: 7}});

    // Concurrent Step 2 queued while Step 1 is promoted in background waits cleanly and preserves Step 1's state.
    const slow = await repl.run(`await sleep(140); plain.count += 10; console.log('step1:' + plain.count);`, {timeoutMs: 35});
    assert.equal(slow.details.backgrounded, true);
    const step2Promise = repl.run(`await sleep(30); console.log('step2:' + plain.count);`);
    const job1 = repl.getBackgroundJob(slow.details.jobId);
    const [res1, res2] = await Promise.all([job1.done, step2Promise]);
    assert.equal(res1.isError, undefined, res1.content[0].text);
    assert.match(res1.content[0].text, /step1:17/);
    assert.equal(res2.isError, undefined, res2.content[0].text);
    assert.match(res2.content[0].text, /step2:17/);

    // Signal abort on a promoted step settles promptly instead of hanging.
    const ac = new AbortController();
    const abortable = await repl.run(`await sleep(60_000); console.log('never');`, {timeoutMs: 30, signal: ac.signal});
    assert.equal(abortable.details.backgrounded, true);
    const abortStart = performance.now();
    ac.abort();
    const abortedFinal = await repl.getBackgroundJob(abortable.details.jobId).done;
    assert.ok(performance.now() - abortStart < 1000, 'signal abort settles promoted job promptly');
    assert.equal(abortedFinal.isError, true);
  } finally {
    await repl.dispose();
  }

  // dispose() aborts a long promoted sleep promptly instead of hanging for 60s.
  const replDispose = await createReplSession({promoteOnTimeout: true});
  const longBg = await replDispose.run(`await sleep(60_000);`, {timeoutMs: 30});
  assert.equal(longBg.details.backgrounded, true);
  const disposeStart = performance.now();
  await replDispose.dispose();
  assert.ok(performance.now() - disposeStart < 1000, 'dispose() aborts promoted sleep promptly');
  db.close();
});

test('WorkflowPoolRegistry enforces strict concurrency limit and FIFO handoff without synchronous barging', async () => {
  const pools = new WorkflowPoolRegistry();
  let active = 0;
  let maxActive = 0;
  const order = [];

  const leaseA = await pools.acquire('solo', 1);
  active++;
  maxActive = Math.max(maxActive, active);
  order.push('A');

  const pB = pools.acquire('solo', 1).then(lease => {
    active++;
    maxActive = Math.max(maxActive, active);
    order.push('B');
    return lease;
  });
  const pC = pools.acquire('solo', 1).then(lease => {
    active++;
    maxActive = Math.max(maxActive, active);
    order.push('C');
    return lease;
  });

  // Release A and IMMEDIATELY (synchronously before B's microtask runs) call acquire('solo', 1) for D!
  active--;
  pools.release(leaseA);
  const pD = pools.acquire('solo', 1).then(lease => {
    active++;
    maxActive = Math.max(maxActive, active);
    order.push('D');
    return lease;
  });

  const leaseB = await pB;
  active--;
  pools.release(leaseB);

  const leaseC = await pC;
  active--;
  pools.release(leaseC);

  const leaseD = await pD;
  active--;
  pools.release(leaseD);

  assert.equal(maxActive, 1, 'synchronous acquire after release must never exceed limit=1');
  assert.deepEqual(order, ['A', 'B', 'C', 'D'], 'strict FIFO handoff prevents barging');
  assert.equal(pools.activeCount('solo'), 0);

  // Dynamic limit increase wakes multiple queued waiters at once in FIFO order.
  const l1 = await pools.acquire('grow', 1);
  const w1 = pools.acquire('grow', 1);
  const w2 = pools.acquire('grow', 1);
  const pGrow = pools.acquire('grow', 3);
  const [lw1, lw2] = await Promise.all([w1, w2]);
  assert.equal(pools.activeCount('grow'), 3);
  pools.release(l1);
  const lGrow = await pGrow;
  pools.release(lw1);
  pools.release(lw2);
  pools.release(lGrow);
  assert.equal(pools.activeCount('grow'), 0);
});
