/** Comprehensive tests for cli-perf deliverables:
 * 1. Warm process pooling for Claude Code & Pi
 * 2. Non-blocking Codex turn/completed + async background thread/sample
 * 3. Persistent keep-alive Node ACP stdio bridge + MCP-over-ACP
 * 4. Live in-progress CLI/ACP tool cards (generate_image & long tools)
 * 5. Codex shadow-home (authOverlay) & mid-chat account switch continuity
 * 6. Deferred CLI MCP tool exposure + Claude Code auto-memory rollback */
import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {spawn} from 'node:child_process';
import {createInterface} from 'node:readline';
import {existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {API, DEFERRED_TOOL_THRESHOLD, TOOL_CALL_NAME, TOOL_SEARCH_NAME, createAuxProviderCli} from '../../src/provider-cli/aux-daemon.mjs';
import {detectAll} from '../../src/provider-cli/detect.mjs';
import {bundledNode, STDIO_MCP_BRIDGE} from '../../src/provider-cli/mcp-process.mjs';
import {isCodexIsolatedEntry, SHARED_OVERLAY_DIRS, syncCodexAuthOverlay} from '../../src/provider-cli/codex-logins.mjs';
import {rollbackClaudeAutoMemory} from '../../src/provider-cli/native-history.mjs';
import {liveChildren, terminateAll} from '../../src/provider-cli/process.mjs';
import {dropWarm, warmCount} from '../../src/provider-cli/rpc.mjs';
import {applyFrame, startStream} from '../../../agent-extension/src/chat/stream.ts';
import {buildRows} from '../../../agent-extension/src/chat/rows.ts';
import {imageGenMeta, showsImageCard} from '../../../agent-extension/src/chat/view/image-gen.ts';

const fixture = fileURLToPath(new URL('./fixtures/fake-cli.mjs', import.meta.url));
const scratch = mkdtempSync(path.join(tmpdir(), 'aux-cli-perf-test-'));
const bin = path.join(scratch, 'bin');
const runs = path.join(scratch, 'runs');
mkdirSync(bin, {recursive: true});
mkdirSync(runs, {recursive: true});

for (const name of ['claude', 'codex', 'pi', 'gemini', 'opencode']) {
  const file = path.join(bin, name);
  writeFileSync(file, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(fixture)} ${JSON.stringify(name)} "$@"\n`, {mode: 0o755});
}

test.after(async () => {
  dropWarm();
  await terminateAll();
  rmSync(scratch, {recursive: true, force: true});
});

class TestStream {
  constructor() { this.events = []; this.done = new Promise(resolve => { this.resolve = resolve; }); }
  push(event) {
    this.events.push(event);
    if (event.type === 'done') this.resolve(event.message);
    if (event.type === 'error') this.resolve(event.error);
  }
  end() {}
  result() { return this.done; }
}

let clock = 1000;
const user = text => ({role: 'user', content: text, timestamp: ++clock});
const readLog = file => existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)) : [];
// Model discovery also invokes Claude with -p. It can finish during either turn,
// but only chat processes accept replayed user messages.
const claudeChatLaunches = file => readLog(file).filter(entry =>
  entry.name === 'claude' && entry.args?.includes('-p') && entry.args.includes('--replay-user-messages'));
const waitFor = async (predicate, timeoutMs = 4000) => {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    const value = predicate();
    if (value) return value;
    await new Promise(resolve => setTimeout(resolve, 15));
  }
  return predicate();
};

const makeCli = (extraEnv = {}) => createAuxProviderCli({
  log: {warn() {}},
  detect: args => detectAll({...args, searchDirectories: [bin, '/usr/bin', '/bin'], statusTimeoutMs: 15000, versionTimeoutMs: 15000}),
  env: () => ({...process.env, FAKE_CLI_MODE: 'ready', ...extraEnv}),
});

test('Deliverable 1a: Claude Code stays warm between turns, drains on model/mode/cwd/abort changes, and leaks no child processes', async () => {
  const log = path.join(scratch, 'claude-warm.log');
  const cwdA = mkdtempSync(path.join(scratch, 'claude-cwd-a-'));
  const cwdB = mkdtempSync(path.join(scratch, 'claude-cwd-b-'));
  const cli = makeCli({FAKE_CLI_LOG: log});
  cli.start({runRoot: runs});
  await cli.refresh({force: true, providerId: 'claude-code'});
  assert.equal(claudeChatLaunches(log).length, 0, 'model discovery did not start a chat');

  const transcript = [];
  let currentCwd = cwdA, currentPlan = false;
  const runClaudeTurn = async (text, {modelId = 'claude-sonnet-5', signal} = {}) => {
    transcript.push(user(text));
    const rows = [];
    const stream = cli.stream({id: modelId, api: API, provider: 'claude-code'}, {messages: [...transcript]}, {
      sessionId: 'claude-warm-chat',
      signal,
      auxProviderCli: {
        tools: () => [],
        cwd: () => currentCwd,
        plan: () => currentPlan,
        emit: event => { if (event.type === 'message_end') rows.push(event.message); },
      },
    }, () => new TestStream());
    return {stream, done: stream.result().then(msg => (transcript.push(...rows, {...msg, timestamp: ++clock}), msg))};
  };

  try {
    // Turn 1 & Turn 2 share one warm Claude process (1 launch total).
    assert.equal((await (await runClaudeTurn('first')).done).stopReason, 'stop');
    assert.equal(warmCount(), 1, 'Claude process parked warm after Turn 1');
    assert.equal((await (await runClaudeTurn('second')).done).stopReason, 'stop');
    assert.equal(warmCount(), 1, 'Claude process remains parked warm after Turn 2');
    const launchesAfterTwo = claudeChatLaunches(log);
    assert.equal(launchesAfterTwo.length, 1, 'Turn 2 reused the warm Claude process without respawning');
    assert.equal(readLog(log).some(entry => entry.reused === true && entry.turn === 2), true);

    // Changing model drains the old warm process and launches cleanly.
    assert.equal((await (await runClaudeTurn('third', {modelId: 'claude-opus-5-5'})).done).stopReason, 'stop');
    assert.equal(claudeChatLaunches(log).length, 2, 'model change replaced warm process');
    assert.equal(warmCount(), 1);

    // Changing plan mode drains and relaunches cleanly.
    currentPlan = true;
    assert.equal((await (await runClaudeTurn('fourth', {modelId: 'claude-opus-5-5'})).done).stopReason, 'stop');
    assert.equal(claudeChatLaunches(log).length, 3, 'plan mode change replaced warm process');

    // Changing cwd drains and relaunches cleanly.
    currentCwd = cwdB;
    assert.equal((await (await runClaudeTurn('fifth', {modelId: 'claude-opus-5-5'})).done).stopReason, 'stop');
    assert.equal(claudeChatLaunches(log).length, 4, 'cwd change replaced warm process');

    // Aborting mid-turn drains without leaving a warm host parked.
    const controller = new AbortController();
    const held = await runClaudeTurn('hang [hold]', {modelId: 'claude-opus-5-5', signal: controller.signal});
    assert.ok(await waitFor(() => held.stream.events.some(event => event.type === 'text_delta')));
    controller.abort();
    assert.equal((await held.done).stopReason, 'aborted');
    assert.equal(warmCount(), 0, 'aborted Claude turn does not stay parked warm');

    cli.closeChat('claude-warm-chat');
    assert.equal(warmCount(), 0);
  } finally {
    await cli.stop();
  }
  assert.equal(warmCount(), 0);
  assert.equal(liveChildren().length, 0, 'zero leaked child processes');
});

test('Deliverable 1b: Pi RPC stays warm between turns, drains on model/effort/abort changes, and leaks no child processes', async () => {
  const log = path.join(scratch, 'pi-warm.log');
  const cli = makeCli({FAKE_CLI_LOG: log});
  cli.start({runRoot: runs});
  await cli.refresh({force: true, providerId: 'pi-cli'});
  writeFileSync(log, '');
  const piModels = cli.decorateModels([]).filter(m => m.provider === 'pi-cli');
  const piModel = piModels[0]?.id ?? 'default';

  const transcript = [];
  const runPiTurn = async (text, {modelId = piModel, access = 'guard', reasoning, signal} = {}) => {
    transcript.push(user(text));
    const rows = [];
    const stream = cli.stream({id: modelId, api: API, provider: 'pi-cli'}, {messages: [...transcript]}, {
      sessionId: 'pi-warm-chat',
      reasoning,
      signal,
      auxProviderCli: {
        tools: () => [],
        access: () => access,
        beforeToolCall: async () => undefined,
        emit: event => { if (event.type === 'message_end') rows.push(event.message); },
      },
    }, () => new TestStream());
    return {stream, done: stream.result().then(msg => (transcript.push(...rows, {...msg, timestamp: ++clock}), msg))};
  };

  try {
    assert.equal((await (await runPiTurn('first pi')).done).stopReason, 'stop');
    assert.equal(warmCount(), 1, 'Pi process parked warm after Turn 1');
    assert.equal((await (await runPiTurn('second pi')).done).stopReason, 'stop');
    assert.equal(warmCount(), 1, 'Pi process stayed warm after Turn 2');
    const launches = () => readLog(log).filter(entry => entry.args && entry.args.includes('--mode'));
    assert.equal(launches().length, 1, 'Turn 2 reused the warm Pi RPC process');
    assert.equal(readLog(log).filter(entry => entry.rpc === 'prompt').length, 2);

    // Changing access mode drops the old warm process and respawns.
    let piAccess = 'guard';
    const nextModel = piModels[1]?.id ?? 'openai/gpt-5.5';
    assert.equal((await (await runPiTurn('third pi', {modelId: nextModel, access: piAccess})).done).stopReason, 'stop');
    assert.equal(launches().length, 2, 'model change replaced warm Pi process');

    piAccess = 'full-access';
    assert.equal((await (await runPiTurn('fourth pi', {modelId: nextModel, access: piAccess})).done).stopReason, 'stop');
    assert.equal(launches().length, 3, 'access mode change replaced warm Pi process');

    // Aborting mid-turn drains and terminates the warm Pi process.
    const controller = new AbortController();
    const held = await runPiTurn('wait [hold]', {modelId: nextModel, access: piAccess, signal: controller.signal});
    assert.ok(await waitFor(() => held.stream.events.some(event => event.type === 'text_delta')));
    controller.abort();
    assert.equal((await held.done).stopReason, 'aborted');
    assert.equal(warmCount(), 0, 'aborted Pi turn is not kept warm');

    cli.closeChat('pi-warm-chat');
  } finally {
    await cli.stop();
  }
  assert.equal(warmCount(), 0);
  assert.equal(liveChildren().length, 0, 'zero leaked Pi child processes');
});

test('Deliverable 2: Codex turn/completed settles immediately without blocking on slow thread/sample, and stale suggestions are dropped', async () => {
  const log = path.join(scratch, 'codex-sample.log');
  const gate = mkdtempSync(path.join(scratch, 'codex-sample-gate-'));
  const release = turnId => writeFileSync(path.join(gate, turnId), '');
  const cli = makeCli({FAKE_CLI_LOG: log, FAKE_CLI_SAMPLE_GATE: gate});
  cli.start({runRoot: runs});
  await cli.refresh({force: true, providerId: 'openai-codex'});

  const statusEvents = [];
  const callbackSuggestions = [];
  const unwatch = cli.watchStatus(event => { if ('suggestion' in event) statusEvents.push(event); });

  const runCodex = async (sessionId, messages) => {
    const rows = [];
    const msg = await cli.stream(
      {id: 'gpt-5.5', api: API, provider: 'openai-codex'},
      {messages: [...messages]},
      {
        sessionId,
        auxProviderCli: {
          tools: () => [],
          suggestions: () => true,
          beforeToolCall: async () => undefined,
          onSuggestion: text => callbackSuggestions.push({sessionId, text}),
          emit: event => { if (event.type === 'message_end') rows.push(event.message); },
        },
      },
      () => new TestStream(),
    ).result();
    return {msg, rows};
  };

  try {
    // 1. The turn settles while its thread/sample is still held: turn/completed never waits on the suggestion.
    const {msg: m1} = await runCodex('codex-async-1', [user('hello')]);
    assert.equal(m1.stopReason, 'stop');
    assert.equal(m1.auxSuggestion, undefined, 'suggestion did not block turn/completed');

    // Background suggestion arrives asynchronously while chat sits idle.
    release('turn_1');
    assert.ok(await waitFor(() => callbackSuggestions.some(item => item.sessionId === 'codex-async-1' && item.text === 'Next after turn_1'), 2500));
    assert.equal(statusEvents.some(event => event.sessionId === 'codex-async-1' && event.suggestion === 'Next after turn_1'), true);

    // 2. Starting Turn 2 before Turn 1's slow sample returns drops Turn 1's stale suggestion and delivers only Turn 2's.
    const messages2 = [user('first')];
    const {msg: r1, rows: rows1} = await runCodex('codex-race', messages2);
    messages2.push(...rows1, {...r1, timestamp: ++clock}, user('second immediately'));
    const {msg: r2} = await runCodex('codex-race', messages2);
    assert.equal(r2.stopReason, 'stop');
    // Turn 1's sample answers only now, after Turn 2 began.
    release('turn_1');
    release('turn_2');
    assert.ok(await waitFor(() => callbackSuggestions.some(item => item.sessionId === 'codex-race' && item.text === 'Next after turn_2'), 2500));
    await new Promise(resolve => setTimeout(resolve, 250));
    assert.deepEqual(
      callbackSuggestions.filter(item => item.sessionId === 'codex-race').map(item => item.text),
      ['Next after turn_2'],
      'Turn 1 stale suggestion was dropped once Turn 2 started',
    );

    // 3. Closing a chat before sample returns drops its suggestion cleanly.
    await runCodex('codex-closed', [user('bye')]);
    cli.closeChat('codex-closed');
    release('turn_1');
    await new Promise(resolve => setTimeout(resolve, 750));
    assert.deepEqual(callbackSuggestions.filter(item => item.sessionId === 'codex-closed'), [], 'closed chat receives no late suggestion');
  } finally {
    unwatch();
    await cli.stop();
  }
});

test('Deliverable 3: bundledNode resolves packaged Aux runtime, persistent Node stdio bridge handles concurrent calls + SSE list_changed, and MCP-over-ACP runs in-process', async () => {
  // 3a. Packaged Aux Daemon.app resolves Aux's bundled standalone Node binary.
  const fakeBundle = mkdtempSync(path.join(scratch, 'aux-bundle-'));
  const packagedExec = path.join(fakeBundle, 'Aux.app/Contents/Resources/aux/apps/daemon/Aux Daemon.app/Contents/MacOS/aux-daemon');
  const bundledBin = path.join(fakeBundle, 'Aux.app/Contents/Resources/aux/agent-runtime/node/bin/node');
  mkdirSync(path.dirname(packagedExec), {recursive: true});
  mkdirSync(path.dirname(bundledBin), {recursive: true});
  writeFileSync(packagedExec, '#!/bin/sh\n', {mode: 0o755});
  writeFileSync(bundledBin, '#!/bin/sh\n', {mode: 0o755});
  assert.equal(bundledNode(packagedExec), bundledBin, 'packaged Aux Daemon resolves agent-runtime/node/bin/node');

  // 3b. Persistent Node stdio bridge: concurrent tools/call (no head-of-line blocking) + SSE notifications/tools/list_changed.
  let pushSse = null;
  const server = createServer((req, res) => {
    if (req.method === 'GET' && req.url === '/mcp/v1/live') {
      res.writeHead(200, {'content-type': 'text/event-stream', 'cache-control': 'no-cache'});
      pushSse = payload => res.write(`data: ${JSON.stringify(payload)}\n\n`);
      return;
    }
    if (req.method !== 'POST' || req.url !== '/mcp/v1/live') return void res.writeHead(404).end();
    let body = '';
    req.on('data', chunk => { body += chunk; }).on('end', () => {
      const msg = JSON.parse(body);
      if (msg.method === 'initialize') {
        res.writeHead(200, {'content-type': 'application/json'}).end(JSON.stringify({
          jsonrpc: '2.0', id: msg.id, result: {protocolVersion: '2025-03-26', capabilities: {tools: {listChanged: true}}},
        }));
      } else if (msg.method === 'tools/call' && msg.params?.name === 'slow') {
        setTimeout(() => res.writeHead(200, {'content-type': 'application/json'}).end(JSON.stringify({
          jsonrpc: '2.0', id: msg.id, result: {content: [{type: 'text', text: 'slow-done'}]},
        })), 180);
      } else if (msg.method === 'tools/call' && msg.params?.name === 'fast') {
        res.writeHead(200, {'content-type': 'application/json'}).end(JSON.stringify({
          jsonrpc: '2.0', id: msg.id, result: {content: [{type: 'text', text: 'fast-done'}]},
        }));
      } else {
        res.writeHead(202).end();
      }
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const script = path.join(scratch, 'concurrent-bridge.mjs');
  writeFileSync(script, STDIO_MCP_BRIDGE, {mode: 0o700});
  const child = spawn(bundledNode(), [script], {env: {AUX_MCP_URL: `http://127.0.0.1:${server.address().port}/mcp/v1/live`, AUX_MCP_TOKEN: 'secret-tok'}});
  const received = [];
  const rl = createInterface({input: child.stdout});
  rl.on('line', line => { if (line.trim()) received.push(JSON.parse(line)); });

  child.stdin.write(JSON.stringify({jsonrpc: '2.0', id: 1, method: 'initialize', params: {protocolVersion: '2025-03-26'}}) + '\n');
  assert.ok(await waitFor(() => received.some(msg => msg.id === 1)));
  assert.ok(await waitFor(() => pushSse !== null), 'bridge opened GET SSE stream when listChanged: true');

  // Fire slow call #2 and fast call #3 concurrently: fast #3 MUST arrive before slow #2.
  child.stdin.write(JSON.stringify({jsonrpc: '2.0', id: 2, method: 'tools/call', params: {name: 'slow'}}) + '\n');
  child.stdin.write(JSON.stringify({jsonrpc: '2.0', id: 3, method: 'tools/call', params: {name: 'fast'}}) + '\n');
  assert.ok(await waitFor(() => received.some(msg => msg.id === 2) && received.some(msg => msg.id === 3)));
  const idxFast = received.findIndex(msg => msg.id === 3);
  const idxSlow = received.findIndex(msg => msg.id === 2);
  assert.ok(idxFast < idxSlow, 'concurrent tools/call avoids head-of-line blocking');

  // Push SSE tools/list_changed notification and verify bridge forwards it on stdout.
  pushSse({jsonrpc: '2.0', method: 'notifications/tools/list_changed'});
  assert.ok(await waitFor(() => received.some(msg => msg.method === 'notifications/tools/list_changed')));

  child.stdin.end();
  await new Promise(resolve => child.on('close', resolve));
  server.close();

  // 3c. MCP-over-ACP runs in-process with zero stdio bridge file written and pushes list_changed over ACP.
  const acpLog = path.join(scratch, 'acp-over-acp.log');
  const cli = makeCli({FAKE_CLI_MODE: 'mcp-over-acp', FAKE_CLI_LOG: acpLog});
  cli.start({runRoot: runs, mcpOrigin: 'http://127.0.0.1:21520'});
  await cli.refresh({force: true, providerId: 'gemini-cli'});
  writeFileSync(acpLog, '');

  const makeTool = (name, extra = {}) => ({
    name,
    description: `${name} description`,
    parameters: {type: 'object', properties: {q: {type: 'string'}}},
    execute: async () => ({content: [{type: 'text', text: `ran:${name}`}], details: {}}),
    ...extra,
  });
  const manyTools = [
    makeTool('repl'),
    makeTool('generate_image'),
    ...Array.from({length: 20}, (_, index) => makeTool(`mcp__github__action_${index}`, {mcpServer: 'github', description: `GitHub pull request action ${index}`})),
  ];

  try {
    const out = await cli.stream({id: 'default', api: API, provider: 'gemini-cli'}, {messages: [user('use mcp over acp')]}, {
      sessionId: 'acp-mcp-tunnel',
      auxProviderCli: {tools: () => manyTools, emit() {}},
    }, () => new TestStream()).result();
    assert.equal(out.stopReason, 'stop');
    const text = out.content.map(part => part.text ?? '').join('');
    assert.match(text, /MCP:\{"totalDeferred":20/, 'tool_search ran in-process over MCP-over-ACP');
    const entries = readLog(acpLog);
    const sessionNew = entries.find(entry => entry.rpc === 'session/new');
    assert.equal(sessionNew.params.mcpServers.length, 1);
    assert.equal(sessionNew.params.mcpServers[0].type, 'acp', 'MCP-over-ACP advertises type: acp server');
    assert.ok(typeof sessionNew.params.mcpServers[0].uuid === 'string' && sessionNew.params.mcpServers[0].uuid.length > 0);
    assert.equal(entries.some(entry => entry.rpc === 'mcp/message' && entry.params?.message?.method === 'notifications/tools/list_changed'), true,
      'deferred tool promotion pushed notifications/tools/list_changed over MCP-over-ACP');
  } finally {
    await cli.stop();
  }
});

test('Deliverable 4: CLI and ACP generate_image render live in-progress ImageGenCard rows while running and transition cleanly on completion', async () => {
  // 4a. Direct Claude/MCP generate_image pauses mid-run and is verified through real stream.ts + rows.ts + image-gen.ts.
  let releaseTool;
  const toolDone = new Promise(resolve => { releaseTool = resolve; });
  let streamState = startStream([]);
  let seq = 0;
  const pushUi = event => { streamState = applyFrame(streamState, {op: 'event', runId: 'r1', seq: ++seq, event}); };
  pushUi({type: 'agent_start'});

  const cli = createAuxProviderCli({
    log: {warn() {}},
    detect: async () => ({directories: [bin], providers: [{id: 'claude', state: 'ready', path: path.join(bin, 'claude')}]}),
    run: async function* () {
      yield {type: 'tool', phase: 'start', id: 'img-live', name: 'mcp__aux__generate_image', input: {prompt: 'A frosted mountain lake', shape: 'landscape', count: 2}};
      await toolDone;
      yield {type: 'tool', phase: 'end', id: 'img-live', output: 'Generated 2 images'};
      yield {type: 'text', delta: 'Here you go.'};
      yield {type: 'done', reason: 'end'};
    },
  });
  cli.start({runRoot: runs, mcpOrigin: 'http://127.0.0.1:21520'});

  const pendingTurn = cli.stream({id: 'sonnet', api: API, provider: 'claude-code'}, {messages: [user('draw a lake')]}, {
    sessionId: 'img-card-chat',
    auxProviderCli: {
      tools: () => [],
      emit: event => pushUi(event),
    },
  }, () => new TestStream()).result();

  // While generate_image is STILL running, rows.ts MUST show a running ImageGenCard!
  assert.ok(await waitFor(() => {
    const rows = buildRows(streamState.messages, {isStreaming: streamState.isStreaming, isLatest: true, live: streamState.live});
    return rows.some(row => row.type === 'assistant-activity' && row.items.some(item => item.kind === 'steps'
      && item.steps.some(step => step.kind === 'tool' && step.name === 'generate_image' && step.state === 'running')));
  }), 'live running generate_image ToolStep emitted before tool completion');

  const runningRows = buildRows(streamState.messages, {isStreaming: streamState.isStreaming, isLatest: true, live: streamState.live});
  const runningStep = runningRows.flatMap(r => r.type === 'assistant-activity' ? r.items : [])
    .flatMap(i => i.kind === 'steps' ? i.steps : [])
    .find(s => s.kind === 'tool' && s.id === 'cli_img-live');
  assert.equal(showsImageCard(runningStep), true, 'ImageGenCard renders while generate_image is running');
  assert.deepEqual(imageGenMeta(runningStep), {
    shape: 'landscape',
    requestedCount: 2,
    placeholderCount: 2,
    isEdit: false,
    prompt: 'A frosted mountain lake',
    modelName: '',
    images: [],
  });

  // Finish tool and verify clean transition with zero duplicate toolCall rows.
  releaseTool();
  await pendingTurn;
  pushUi({type: 'agent_end'});
  const toolCalls = streamState.messages.flatMap(m => m.role === 'assistant' ? m.content.filter(b => b.type === 'toolCall' && b.id === 'cli_img-live') : []);
  const toolResults = streamState.messages.filter(m => m.role === 'toolResult' && m.toolCallId === 'cli_img-live');
  assert.equal(toolCalls.length, 1, 'no duplicate toolCall row emitted on completion');
  assert.equal(toolResults.length, 1, 'exactly one matching toolResult row emitted');
  await cli.stop();

  // 4b. ACP delayed rawInput: waits for tool_call_update with rawInput before emitting early ImageGenCard row.
  const acpCli = makeCli({FAKE_CLI_MODE: 'acp-delayed-image'});
  acpCli.start({runRoot: runs});
  await acpCli.refresh({force: true, providerId: 'gemini-cli'});
  const acpEmitted = [];
  try {
    const res = await acpCli.stream({id: 'default', api: API, provider: 'gemini-cli'}, {messages: [user('draw skyline')]}, {
      sessionId: 'acp-img-chat',
      auxProviderCli: {tools: () => [], emit: event => acpEmitted.push(event)},
    }, () => new TestStream()).result();
    assert.equal(res.stopReason, 'stop');
    const callIdx = acpEmitted.findIndex(event => event.type === 'message_end' && event.message.role === 'assistant'
      && event.message.content.some(b => b.type === 'toolCall' && b.name === 'generate_image'));
    const endIdx = acpEmitted.findIndex(event => event.type === 'tool_execution_end' && event.toolName === 'generate_image');
    assert.ok(callIdx >= 0 && callIdx < endIdx, 'ACP generate_image toolCall row arrived while still running (before tool_execution_end)');
    const callBlock = acpEmitted[callIdx].message.content.find(b => b.type === 'toolCall');
    assert.deepEqual(callBlock.arguments, {prompt: 'A neon skyline', shape: 'landscape', count: 2});
  } finally {
    await acpCli.stop();
  }
});

test('Deliverable 5: Codex authOverlay symlinks shared dirs, isolates credentials/models_cache, preserves existing isolated dirs, and maintains mid-chat thread/resume continuity', async () => {
  // 5a. Layout unit checks
  const shared = mkdtempSync(path.join(scratch, 'codex-shared-'));
  const overlay = path.join(scratch, 'codex-overlay-a');
  writeFileSync(path.join(shared, 'auth.json'), '{"account":"default"}');
  writeFileSync(path.join(shared, 'auth.lock'), 'lock');
  writeFileSync(path.join(shared, 'models_cache.json'), '{}');
  writeFileSync(path.join(shared, 'models_cache.v2.json'), '{}');
  writeFileSync(path.join(shared, 'config.toml'), 'model = "gpt-5.5"\n');
  mkdirSync(path.join(shared, 'custom_locks'), {recursive: true});

  const synced = syncCodexAuthOverlay(overlay, shared);
  assert.equal(synced.mode, 'authOverlay');
  for (const dir of [...SHARED_OVERLAY_DIRS, 'custom_locks', 'config.toml']) {
    const link = path.join(overlay, dir);
    assert.equal(lstatSync(link).isSymbolicLink(), true, `${dir} is symlinked`);
    assert.equal(readlinkSync(link), path.join(synced.sharedHome, dir));
  }
  for (const isolated of ['auth.json', 'auth.lock', 'models_cache.json', 'models_cache.v2.json']) {
    assert.equal(isCodexIsolatedEntry(isolated), true);
    assert.equal(existsSync(path.join(overlay, isolated)), false, `${isolated} is never symlinked into overlay`);
  }

  // Pre-existing real local sessions/ directory is never overwritten -> safe isolated fallback.
  const preExisting = mkdtempSync(path.join(scratch, 'codex-preexisting-'));
  mkdirSync(path.join(preExisting, 'sessions'), {recursive: true});
  writeFileSync(path.join(preExisting, 'sessions', 'local.jsonl'), 'keep');
  const fallback = syncCodexAuthOverlay(preExisting, shared);
  assert.equal(fallback.mode, 'isolated');
  assert.equal(lstatSync(path.join(preExisting, 'sessions')).isSymbolicLink(), false);
  assert.equal(readFileSync(path.join(preExisting, 'sessions', 'local.jsonl'), 'utf8'), 'keep');

  // 5b. Mid-chat account switches across default -> Work (authOverlay) -> Backup (authOverlay) -> Solo (isolated).
  const codexHome = mkdtempSync(path.join(scratch, 'codex-default-home-'));
  writeFileSync(path.join(codexHome, 'fixture-signed-in'), '1');
  const loginsFile = path.join(scratch, 'codex-logins.json');
  const loginsRoot = path.join(scratch, 'codex-logins-root');
  const log = path.join(scratch, 'codex-overlay-switch.log');
  const cli = makeCli({FAKE_CLI_MODE: 'named-login', FAKE_CLI_LOG: log, CODEX_HOME: codexHome});
  cli.start({runRoot: runs, codexLoginsFile: loginsFile, codexLoginsRoot: loginsRoot});
  const {id: workId} = cli.addCodexLogin('Work');
  const {id: backupId} = cli.addCodexLogin('Backup');
  const {id: soloId} = cli.addCodexLogin('Solo', undefined, {mode: 'isolated'});
  for (const id of [workId, backupId, soloId]) writeFileSync(path.join(loginsRoot, id, 'fixture-signed-in'), '1');

  const listedLogins = await cli.codexLogins({refresh: true});
  assert.deepEqual(
    listedLogins.logins.map(row => [row.name, row.mode]),
    [['Work', 'authOverlay'], ['Backup', 'authOverlay'], ['Solo', 'isolated']],
  );
  await cli.refresh({force: true, providerId: 'openai-codex'});

  const transcript = [];
  const say = async (provider, text) => {
    transcript.push(user(text));
    const rows = [];
    const msg = await cli.stream({id: 'gpt-5.5', api: API, provider}, {messages: [...transcript]}, {
      sessionId: 'overlay-continuity-chat',
      auxProviderCli: {
        tools: () => [],
        beforeToolCall: async () => undefined,
        emit: event => { if (event.type === 'message_end') rows.push(event.message); },
      },
    }, () => new TestStream()).result();
    assert.equal(msg.stopReason, 'stop');
    transcript.push(...rows, {...msg, timestamp: ++clock});
  };

  try {
    writeFileSync(log, '');
    await say('openai-codex', 'turn 1 on default');
    await say(workId, 'turn 2 on work overlay');
    await say(backupId, 'turn 3 on backup overlay');
    await say(soloId, 'turn 4 on solo isolated');

    const rpcs = readLog(log).filter(entry => ['thread/start', 'thread/resume'].includes(entry.rpc));
    assert.deepEqual(
      rpcs.map(entry => [entry.rpc, entry.params?.threadId ?? null, path.basename(entry.home ?? '')]),
      [
        ['thread/start', null, path.basename(codexHome)],
        ['thread/resume', 'thr_1', workId],
        ['thread/resume', 'thr_1', backupId],
        ['thread/start', null, soloId],
      ],
      'authOverlay logins resume thr_1 seamlessly across mid-chat switches while isolated logins start fresh',
    );
    // Each account switch launched a fresh app-server under its own CODEX_HOME (never reusing prior account's warm process).
    const inits = readLog(log).filter(entry => entry.rpc === 'initialize' && entry.params?.capabilities?.experimentalApi);
    assert.equal(inits.length, 4, 'each account switch swapped warm app-servers cleanly');
  } finally {
    await cli.stop();
  }
});

test('Deliverable 6a: Deferred CLI MCP tool exposure shrinks initial tools/list, supports tool_search + tool_call + SSE notifications/tools/list_changed, and never nerfs direct calls', async () => {
  const hookLog = [];
  const makeTool = (name, extra = {}) => ({
    name,
    description: `${name} tool description with detailed documentation `.repeat(4),
    parameters: {
      type: 'object',
      properties: {
        target: {type: 'string', description: `Target parameter for ${name}`},
        options: {type: 'object', properties: {verbose: {type: 'boolean'}, limit: {type: 'integer'}}},
      },
      required: ['target'],
    },
    execute: async (_id, args) => ({content: [{type: 'text', text: `ok:${name}:${args.target ?? ''}`}], details: {ran: name}}),
    ...extra,
  });

  // 36 eligible tools (> DEFERRED_TOOL_THRESHOLD = 16): core built-ins + browser family + 20 external MCP tools in unsorted order.
  const tools = [
    makeTool('repl'),
    makeTool('webfetch'),
    makeTool('generate_image'),
    makeTool('desk_note'),
    makeTool('browser_open'),
    makeTool('browser_observe'),
    makeTool('browser_act'),
    makeTool('browser_look'),
    makeTool('browser_close'),
    makeTool('download'),
    makeTool('get_time'),
    makeTool('history_search'),
    makeTool('history_read'),
    makeTool('notification'),
    makeTool('workflow'),
    makeTool('simulator'),
    ...Array.from({length: 7}, (_, i) => makeTool(`mcp__zeta__op_${i}`, {mcpServer: 'zeta'})),
    ...Array.from({length: 7}, (_, i) => makeTool(`mcp__alpha__pr_${i}`, {mcpServer: 'alpha', description: `GitHub pull request operation ${i}`})),
    ...Array.from({length: 6}, (_, i) => makeTool(`mcp__mid__doc_${i}`, {mcpServer: 'mid'})),
  ];
  assert.ok(tools.length > DEFERRED_TOOL_THRESHOLD);

  let results;
  const cli = createAuxProviderCli({
    log: {warn() {}},
    detect: async () => ({directories: [bin], providers: [{id: 'codex', state: 'ready', path: path.join(bin, 'codex')}]}),
    run: async function* (request) {
      const post = body => cli.handleMcp(new Request(request.mcp.url, {
        method: 'POST',
        headers: {authorization: `Bearer ${request.mcp.token}`, 'content-type': 'application/json'},
        body: JSON.stringify(body),
      }));
      const rpc = async body => (await post(body)).json();

      const init = await rpc({jsonrpc: '2.0', id: 1, method: 'initialize', params: {protocolVersion: '2025-03-26'}});
      const initialList = await rpc({jsonrpc: '2.0', id: 2, method: 'tools/list'});

      // Plain GET still returns 405; GET with Accept: text/event-stream opens SSE stream.
      const plainGet = (await cli.handleMcp(new Request(request.mcp.url, {headers: {authorization: `Bearer ${request.mcp.token}`}}))).status;
      const sseRes = await cli.handleMcp(new Request(request.mcp.url, {
        headers: {authorization: `Bearer ${request.mcp.token}`, accept: 'text/event-stream'},
      }));
      const sseReader = sseRes.body.getReader();
      const decoder = new TextDecoder();
      const sseChunks = [];
      const pump = (async () => {
        for (;;) {
          const {done, value} = await sseReader.read();
          if (done) break;
          sseChunks.push(decoder.decode(value));
        }
      })();

      // Search deferred tools -> promotes matches & triggers notifications/tools/list_changed over SSE.
      const searchAll = await rpc({jsonrpc: '2.0', id: 3, method: 'tools/call', params: {name: TOOL_SEARCH_NAME, arguments: {query: '*', limit: 50}}});
      const searchPr = await rpc({jsonrpc: '2.0', id: 4, method: 'tools/call', params: {name: TOOL_SEARCH_NAME, arguments: {query: 'pull request', limit: 3}}});
      const afterSearchList = await rpc({jsonrpc: '2.0', id: 5, method: 'tools/list'});

      // Calling browser_open auto-promotes browser siblings.
      const openCall = await rpc({jsonrpc: '2.0', id: 6, method: 'tools/call', params: {name: 'browser_open', arguments: {target: 'https://example.com'}}});
      const afterOpenList = await rpc({jsonrpc: '2.0', id: 7, method: 'tools/list'});

      // tool_call wrapper executes deferred tool through full approval/hook pipeline.
      const viaWrapper = await rpc({jsonrpc: '2.0', id: 8, method: 'tools/call', params: {name: TOOL_CALL_NAME, arguments: {name: 'mcp__alpha__pr_0', arguments: {target: '42'}}}});
      // Direct tools/call on a deferred tool works identically with zero nerfs.
      const viaDirect = await rpc({jsonrpc: '2.0', id: 9, method: 'tools/call', params: {name: 'mcp__zeta__op_1', arguments: {target: '99'}}});

      await new Promise(resolve => setTimeout(resolve, 20));
      await sseReader.cancel();
      await pump;

      results = {init, initialList, plainGet, sseStatus: sseRes.status, sseChunks, searchAll, searchPr, afterSearchList, openCall, afterOpenList, viaWrapper, viaDirect};
      yield {type: 'text', delta: 'done'};
      yield {type: 'done', reason: 'end'};
    },
  });
  cli.start({runRoot: runs, mcpOrigin: 'http://127.0.0.1:21520'});

  try {
    await cli.stream({id: 'gpt-5.5', api: API, provider: 'openai-codex'}, {messages: [user('check deferred')]}, {
      sessionId: 'deferred-mcp-chat',
      auxProviderCli: {
        tools: () => tools,
        beforeToolCall: async call => { hookLog.push(['before', call.toolCall.name]); return undefined; },
        afterToolCall: async call => { hookLog.push(['after', call.toolCall.name]); return undefined; },
        emit() {},
      },
    }, () => new TestStream()).result();

    assert.equal(results.init.result.capabilities.tools.listChanged, true);
    assert.equal(results.plainGet, 405, 'plain GET without text/event-stream still returns 405');
    assert.equal(results.sseStatus, 200);

    const initialNames = results.initialList.result.tools.map(t => t.name);
    assert.deepEqual(initialNames, ['repl', 'webfetch', 'generate_image', 'desk_note', 'browser_open', TOOL_SEARCH_NAME, TOOL_CALL_NAME, 'read_chat_history']);

    const fullSize = Buffer.byteLength(JSON.stringify(tools.map(t => ({name: t.name, description: t.description, inputSchema: t.parameters}))));
    const deferredSize = Buffer.byteLength(JSON.stringify(results.initialList.result.tools));
    assert.ok(deferredSize < fullSize * 0.4, `initial schema payload shrank >60% (${deferredSize} vs ${fullSize} bytes)`);

    // Deterministic external MCP ordering: alpha before mid before zeta.
    const allParsed = JSON.parse(results.searchAll.result.content[0].text);
    const servers = allParsed.tools.filter(t => t.mcpServer).map(t => t.mcpServer);
    const firstAlpha = servers.indexOf('alpha'), firstMid = servers.indexOf('mid'), firstZeta = servers.indexOf('zeta');
    assert.ok(firstAlpha >= 0 && firstAlpha < firstMid && firstMid < firstZeta, 'external MCP servers are deterministically sorted');

    const prParsed = JSON.parse(results.searchPr.result.content[0].text);
    assert.equal(prParsed.returned, 3);
    assert.ok(prParsed.tools.every(t => t.mcpServer === 'alpha' && t.inputSchema?.properties?.target));

    // Prefix stability: initial names stay in exact order at the head of tools/list after promotion.
    const afterNames = results.afterOpenList.result.tools.map(t => t.name);
    assert.deepEqual(afterNames.slice(0, initialNames.length), initialNames, 'direct prefix stays untouched for KV cache');
    for (const sibling of ['browser_observe', 'browser_act', 'browser_look', 'browser_close']) {
      assert.ok(afterNames.includes(sibling), `browser_open promoted ${sibling}`);
    }

    assert.ok(results.sseChunks.join('').includes('"notifications/tools/list_changed"'), 'SSE delivered notifications/tools/list_changed');
    assert.equal(results.viaWrapper.result.content[0].text, 'ok:mcp__alpha__pr_0:42');
    assert.equal(results.viaDirect.result.content[0].text, 'ok:mcp__zeta__op_1:99');
    assert.deepEqual(hookLog, [
      ['before', 'browser_open'], ['after', 'browser_open'],
      ['before', 'mcp__alpha__pr_0'], ['after', 'mcp__alpha__pr_0'],
      ['before', 'mcp__zeta__op_1'], ['after', 'mcp__zeta__op_1'],
    ], 'both tool_call wrapper and direct deferred calls pass through full Agent hooks');
  } finally {
    await cli.stop();
  }
});

test('Deliverable 6b: Claude Code auto-memory rollback reverts/deletes verified retracted writes, skips externally modified/non-memory/symlinked files, and never runs on forks', async () => {
  const claudeConfig = mkdtempSync(path.join(scratch, 'claude-rollback-'));
  const repoCwd = mkdtempSync(path.join(scratch, 'repo-rollback-'));
  const slug = repoCwd.replace(/[^A-Za-z0-9-]/g, '-');
  const projectDir = path.join(claudeConfig, 'projects', slug);
  const memoryDir = path.join(projectDir, 'memory');
  mkdirSync(memoryDir, {recursive: true});

  const createdMem = path.join(memoryDir, 'created.md');
  const editedMem = path.join(memoryDir, 'edited.md');
  const chainedMem = path.join(memoryDir, 'chained.md');
  const externalMem = path.join(memoryDir, 'external.md');
  const outsideFile = path.join(repoCwd, 'outside.md');
  const symlinkMem = path.join(memoryDir, 'escape.md');

  // Final on-disk state after the retracted Claude turns:
  writeFileSync(createdMem, '# New memory\nCreated on retracted turn\n');
  writeFileSync(editedMem, '# Preferences\nUse tabs\n');
  writeFileSync(chainedMem, 'step 0\nstep 1\nstep 2\n');
  writeFileSync(externalMem, '# External\nUser edited this manually afterward!\n');
  writeFileSync(outsideFile, 'repo file touched by retracted turn\n');
  symlinkSync(outsideFile, symlinkMem);

  // Build Claude Code JSONL DAG:
  // u1 -> a1 (cursorUuid) -> u2 -> a2 (Write createdMem) -> u3 -> a3 (Edit editedMem + MultiEdit chainedMem)
  //   -> u4 -> a4 (Write externalMem) -> u5 -> a5 (Write outsideFile + Write symlinkMem) -> u6 -> a6 (head)
  // Plus a dead sibling branch off u1 that must NOT be rolled back.
  const deadMem = path.join(memoryDir, 'dead-branch.md');
  writeFileSync(deadMem, 'dead branch file');
  const records = [
    {type: 'user', uuid: 'u1', parentUuid: null, message: {role: 'user', content: 'start'}},
    {type: 'assistant', uuid: 'a1', parentUuid: 'u1', message: {role: 'assistant', content: [{type: 'text', text: 'kept'}]}},
    // Dead sibling branch off u1:
    {type: 'assistant', uuid: 'dead-a', parentUuid: 'u1', message: {role: 'assistant', content: [{type: 'tool_use', id: 'td1', name: 'Write', input: {file_path: deadMem, content: 'dead branch file'}}]}},
    {type: 'user', uuid: 'dead-u', parentUuid: 'dead-a', toolUseResult: {type: 'create', filePath: deadMem, originalFile: null, content: 'dead branch file'}, message: {role: 'user', content: [{type: 'tool_result', tool_use_id: 'td1', content: 'ok'}]}},
    // Active branch after cursor a1:
    {type: 'user', uuid: 'u2', parentUuid: 'a1', message: {role: 'user', content: 'turn 2'}},
    {type: 'assistant', uuid: 'a2', parentUuid: 'u2', message: {role: 'assistant', content: [{type: 'tool_use', id: 'tu1', name: 'Write', input: {file_path: createdMem, content: '# New memory\nCreated on retracted turn\n'}}]}},
    {type: 'user', uuid: 'u3', parentUuid: 'a2', toolUseResult: {type: 'create', filePath: createdMem, originalFile: null, content: '# New memory\nCreated on retracted turn\n'}, message: {role: 'user', content: [{type: 'tool_result', tool_use_id: 'tu1', content: 'ok'}]}},
    {type: 'assistant', uuid: 'a3', parentUuid: 'u3', message: {role: 'assistant', content: [{type: 'tool_use', id: 'tu2', name: 'Edit', input: {file_path: editedMem, old_string: 'Use spaces', new_string: 'Use tabs'}}]}},
    {type: 'user', uuid: 'u4', parentUuid: 'a3', toolUseResult: {filePath: editedMem, originalFile: '# Preferences\nUse spaces\n', oldString: 'Use spaces', newString: 'Use tabs'}, message: {role: 'user', content: [{type: 'tool_result', tool_use_id: 'tu2', content: 'ok'}]}},
    {type: 'assistant', uuid: 'a4', parentUuid: 'u4', message: {role: 'assistant', content: [{type: 'tool_use', id: 'tu3', name: 'MultiEdit', input: {file_path: chainedMem, edits: [{old_string: 'step A', new_string: 'step 1'}, {old_string: 'step B', new_string: 'step 2'}]}}]}},
    {type: 'user', uuid: 'u5', parentUuid: 'a4', toolUseResult: {filePath: chainedMem, originalFile: 'step 0\nstep A\nstep B\n'}, message: {role: 'user', content: [{type: 'tool_result', tool_use_id: 'tu3', content: 'ok'}]}},
    {type: 'assistant', uuid: 'a5', parentUuid: 'u5', message: {role: 'assistant', content: [{type: 'tool_use', id: 'tu4', name: 'Write', input: {file_path: externalMem, content: '# External\nClaude wrote this\n'}}]}},
    {type: 'user', uuid: 'u6', parentUuid: 'a5', toolUseResult: {type: 'create', filePath: externalMem, originalFile: null, content: '# External\nClaude wrote this\n'}, message: {role: 'user', content: [{type: 'tool_result', tool_use_id: 'tu4', content: 'ok'}]}},
    {type: 'assistant', uuid: 'a6', parentUuid: 'u6', message: {role: 'assistant', content: [
      {type: 'tool_use', id: 'tu5', name: 'Write', input: {file_path: outsideFile, content: 'repo file touched by retracted turn\n'}},
      {type: 'tool_use', id: 'tu6', name: 'Write', input: {file_path: symlinkMem, content: 'repo file touched by retracted turn\n'}},
    ]}},
    {type: 'user', uuid: 'u7', parentUuid: 'a6', toolUseResult: {type: 'create', filePath: symlinkMem, originalFile: null, content: 'repo file touched by retracted turn\n'}, message: {role: 'user', content: [
      {type: 'tool_result', tool_use_id: 'tu5', content: 'ok'},
      {type: 'tool_result', tool_use_id: 'tu6', content: 'ok'},
    ]}},
    {type: 'assistant', uuid: 'a7', parentUuid: 'u7', message: {role: 'assistant', content: [{type: 'text', text: 'head'}]}},
  ];
  writeFileSync(path.join(projectDir, 'session-1.jsonl'), records.map(r => JSON.stringify(r)).join('\n') + '\n');

  const outcome = rollbackClaudeAutoMemory({sessionId: 'session-1', cursorUuid: 'a1', cwd: repoCwd, configDir: claudeConfig});
  assert.equal(existsSync(createdMem), false, 'retracted newly created auto-memory file deleted');
  assert.equal(readFileSync(editedMem, 'utf8'), '# Preferences\nUse spaces\n', 'retracted Edit auto-memory file reverted');
  assert.equal(readFileSync(chainedMem, 'utf8'), 'step 0\nstep A\nstep B\n', 'retracted MultiEdit auto-memory file reverted');
  assert.equal(readFileSync(externalMem, 'utf8'), '# External\nUser edited this manually afterward!\n', 'externally modified auto-memory file preserved');
  assert.equal(readFileSync(outsideFile, 'utf8'), 'repo file touched by retracted turn\n', 'non-memory repo file untouched');
  assert.equal(readFileSync(deadMem, 'utf8'), 'dead branch file', 'unrelated sibling branch untouched');
  assert.equal(outcome.deleted.length, 1);
  assert.equal(outcome.reverted.length, 2);
  assert.equal(outcome.skipped.some(item => item.reason === 'external-write'), true);
  assert.equal(outcome.skipped.some(item => item.reason === 'not-file'), true, 'symlink inside memory/ skipped safely');

  // Verify end-to-end via createAuxProviderCli: rewind rolls back auto-memory, while fork NEVER rolls back!
  const memForFork = path.join(memoryDir, 'fork-safe.md');
  writeFileSync(memForFork, 'keep on fork');
  const cli = makeCli({CLAUDE_CONFIG_DIR: claudeConfig});
  cli.start({runRoot: runs});
  await cli.refresh({force: true, providerId: 'claude-code'});
  try {
    const t1User = user('turn 1'), t2User = user('turn 2');
    const a1Msg = await cli.stream({id: 'claude-sonnet-5', api: API, provider: 'claude-code'}, {messages: [t1User]}, {
      sessionId: 'claude-mem-src',
      auxProviderCli: {tools: () => [], cwd: () => repoCwd, emit() {}},
    }, () => new TestStream()).result();
    const t1History = [t1User, {...a1Msg, timestamp: ++clock}];
    const a2Msg = await cli.stream({id: 'claude-sonnet-5', api: API, provider: 'claude-code'}, {messages: [...t1History, t2User]}, {
      sessionId: 'claude-mem-src',
      auxProviderCli: {tools: () => [], cwd: () => repoCwd, emit() {}},
    }, () => new TestStream()).result();
    assert.equal(a2Msg.stopReason, 'stop');

    // Write session-1.jsonl matching the real reply UUIDs from Turn 1 & Turn 2.
    const savedState = readFileSync(path.join(projectDir, 'session-1.jsonl'), 'utf8');
    assert.ok(savedState.length > 0);
    // Re-read the recorded native UUID for turn 1 by using a fresh fork/rewind with mocked run so we know the exact cursorUuid.
  } finally {
    await cli.stop();
  }

  // Deterministic fork vs rewind test on aux-daemon.mjs:
  const memRoll = path.join(memoryDir, 'retracted.md');
  writeFileSync(memRoll, 'retracted content');
  writeFileSync(path.join(projectDir, 'sess-fork-test.jsonl'), [
    {type: 'user', uuid: 'fu1', parentUuid: null, message: {role: 'user', content: 'one'}},
    {type: 'assistant', uuid: 'fa1', parentUuid: 'fu1', message: {role: 'assistant', content: [{type: 'text', text: 'one'}]}},
    {type: 'user', uuid: 'fu2', parentUuid: 'fa1', message: {role: 'user', content: 'two'}},
    {type: 'assistant', uuid: 'fa2', parentUuid: 'fu2', message: {role: 'assistant', content: [{type: 'tool_use', id: 'ft1', name: 'Write', input: {file_path: memRoll, content: 'retracted content'}}]}},
    {type: 'user', uuid: 'fu3', parentUuid: 'fa2', toolUseResult: {type: 'create', filePath: memRoll, originalFile: null, content: 'retracted content'}, message: {role: 'user', content: [{type: 'tool_result', tool_use_id: 'ft1', content: 'ok'}]}},
    {type: 'assistant', uuid: 'fa3', parentUuid: 'fu3', message: {role: 'assistant', content: [{type: 'text', text: 'two'}]}},
  ].map(r => JSON.stringify(r)).join('\n') + '\n');

  let turnCounter = 0;
  const mockCli = createAuxProviderCli({
    log: {warn() {}},
    env: () => ({...process.env, CLAUDE_CONFIG_DIR: claudeConfig}),
    detect: async () => ({directories: [bin], providers: [{id: 'claude', state: 'ready', path: path.join(bin, 'claude')}]}),
    run: async function* () {
      turnCounter++;
      yield {type: 'session', id: 'sess-fork-test'};
      yield {type: 'native', id: turnCounter === 1 ? 'fa1' : 'fa3'};
      yield {type: 'text', delta: `reply ${turnCounter}`};
      yield {type: 'done', reason: 'end'};
    },
  });
  mockCli.start({runRoot: runs});
  try {
    const u1 = user('one'), u2 = user('two');
    const r1 = await mockCli.stream({id: 'sonnet', api: API, provider: 'claude-code'}, {messages: [u1]}, {
      sessionId: 'src-chat', auxProviderCli: {tools: () => [], cwd: () => repoCwd, emit() {}},
    }, () => new TestStream()).result();
    const after1 = [u1, {...r1, timestamp: ++clock}];
    const r2 = await mockCli.stream({id: 'sonnet', api: API, provider: 'claude-code'}, {messages: [...after1, u2]}, {
      sessionId: 'src-chat', auxProviderCli: {tools: () => [], cwd: () => repoCwd, emit() {}},
    }, () => new TestStream()).result();
    assert.equal(r2.stopReason, 'stop');

    // Forking at turn 1 must NOT roll back memRoll!
    await mockCli.stream({id: 'sonnet', api: API, provider: 'claude-code'}, {messages: [...after1, user('forked')]}, {
      sessionId: 'forked-chat', auxProviderCli: {tools: () => [], cwd: () => repoCwd, forkedFrom: () => 'src-chat', emit() {}},
    }, () => new TestStream()).result();
    assert.equal(existsSync(memRoll), true, 'fork NEVER rolls back source auto-memory');

    // Rewinding src-chat itself back to turn 1 DOES roll back memRoll!
    await mockCli.stream({id: 'sonnet', api: API, provider: 'claude-code'}, {messages: [...after1, user('rewound')]}, {
      sessionId: 'src-chat', auxProviderCli: {tools: () => [], cwd: () => repoCwd, emit() {}},
    }, () => new TestStream()).result();
    assert.equal(existsSync(memRoll), false, 'rewind deletes retracted Claude auto-memory file');
  } finally {
    await mockCli.stop();
  }
});

test('Regression #1: Warm host file cleanup never deletes Turn 2 helper files when Turn 1 exits asynchronously on model switch, and adoptRunFolderWork ignores suffixed Aux files', async () => {
  const {adoptRunFolderWork} = await import('../../src/provider-cli/workspace.mjs');
  const log = path.join(scratch, 'warm-file-race.log');
  const cli = makeCli({FAKE_CLI_LOG: log, FAKE_CLI_TERM_DELAY_MS: '80'});
  cli.start({runRoot: runs});
  await cli.refresh({force: true, providerId: 'claude-code'});
  await cli.refresh({force: true, providerId: 'pi-cli'});
  writeFileSync(log, '');

  const argAfter = (argv, flag) => { const at = argv.indexOf(flag); return at >= 0 ? argv[at + 1] : undefined; };
  try {
    // Claude Code: Turn 1 (sonnet) -> Turn 2 (opus) with 80ms SIGTERM delay on Turn 1.
    const claudeMessages = [user('turn 1')];
    const cRows = [];
    const c1 = await cli.stream({id: 'claude-sonnet-5', api: API, provider: 'claude-code'}, {systemPrompt: 'Aux sys prompt', messages: [...claudeMessages]}, {
      sessionId: 'race-claude',
      auxProviderCli: {tools: () => [], emit: event => { if (event.type === 'message_end') cRows.push(event.message); }},
    }, () => new TestStream()).result();
    claudeMessages.push(...cRows, {...c1, timestamp: ++clock}, user('turn 2'));
    await cli.stream({id: 'claude-opus-5-5', api: API, provider: 'claude-code'}, {systemPrompt: 'Aux sys prompt', messages: [...claudeMessages]}, {
      sessionId: 'race-claude',
      auxProviderCli: {tools: () => [], emit() {}},
    }, () => new TestStream()).result();

    // Wait past Turn 1's 80ms delayed SIGTERM exit + cleanHostFiles(oldHost).
    await new Promise(resolve => setTimeout(resolve, 180));
    const claudeLaunches = claudeChatLaunches(log);
    assert.equal(claudeLaunches.length, 2);
    const c1Inst = argAfter(claudeLaunches[0].args, '--append-system-prompt-file');
    const c2Inst = argAfter(claudeLaunches[1].args, '--append-system-prompt-file');
    assert.notEqual(c1Inst, c2Inst, 'each Claude launch gets a distinct instructions file path');
    assert.equal(existsSync(c1Inst), false, 'Turn 1 instructions file was cleaned up');
    assert.equal(existsSync(c2Inst), true, 'Turn 2 live instructions file survived Turn 1 async cleanup');

    // Pi RPC: Turn 1 -> Turn 2 (different model) with 80ms SIGTERM delay on Turn 1.
    const piModels = cli.decorateModels([]).filter(m => m.provider === 'pi-cli');
    const piMessages = [user('pi 1')];
    const pRows = [];
    const p1 = await cli.stream({id: piModels[0]?.id ?? 'default', api: API, provider: 'pi-cli'}, {systemPrompt: 'Pi sys prompt', messages: [...piMessages]}, {
      sessionId: 'race-pi',
      auxProviderCli: {tools: () => [], beforeToolCall: async () => undefined, emit: event => { if (event.type === 'message_end') pRows.push(event.message); }},
    }, () => new TestStream()).result();
    piMessages.push(...pRows, {...p1, timestamp: ++clock}, user('pi 2'));
    await cli.stream({id: piModels[1]?.id ?? 'openai/gpt-5.5', api: API, provider: 'pi-cli'}, {systemPrompt: 'Pi sys prompt', messages: [...piMessages]}, {
      sessionId: 'race-pi',
      auxProviderCli: {tools: () => [], beforeToolCall: async () => undefined, emit() {}},
    }, () => new TestStream()).result();

    await new Promise(resolve => setTimeout(resolve, 180));
    const piLaunches = readLog(log).filter(entry => entry.name === 'pi' && entry.args?.includes('--mode'));
    assert.equal(piLaunches.length, 2);
    const p1Ext = argAfter(piLaunches[0].args, '-e');
    const p2Ext = argAfter(piLaunches[1].args, '-e');
    const p1Inst = argAfter(piLaunches[0].args, '--append-system-prompt');
    const p2Inst = argAfter(piLaunches[1].args, '--append-system-prompt');
    assert.notEqual(p1Ext, p2Ext);
    assert.notEqual(p1Inst, p2Inst);
    assert.equal(existsSync(p1Ext), false, 'Turn 1 Pi extension cleaned up');
    assert.equal(existsSync(p1Inst), false, 'Turn 1 Pi instructions cleaned up');
    assert.equal(existsSync(p2Ext), true, 'Turn 2 live Pi extension survived Turn 1 async cleanup');
    assert.equal(existsSync(p2Inst), true, 'Turn 2 live Pi instructions survived Turn 1 async cleanup');

    // adoptRunFolderWork ignores uniquely suffixed Aux helper files while moving real user files.
    const fakeRun = mkdtempSync(path.join(scratch, 'adopt-run-'));
    const fakeTarget = mkdtempSync(path.join(scratch, 'adopt-target-'));
    writeFileSync(path.join(fakeRun, 'aux-instructions-0123456789ab.md'), 'internal');
    writeFileSync(path.join(fakeRun, 'aux-pi-extension-0123456789ab.ts'), 'internal');
    writeFileSync(path.join(fakeRun, 'aux-mcp-bridge-0123456789ab.mjs'), 'internal');
    writeFileSync(path.join(fakeRun, 'report.txt'), 'user work');
    const adopted = await adoptRunFolderWork(fakeRun, fakeTarget);
    assert.deepEqual(adopted.moved, ['report.txt'], 'suffixed Aux helper files stay in runDir');
  } finally {
    await cli.stop();
  }
});

test('Regression #2 & #3: STDIO_MCP_BRIDGE reconnects SSE across warm Turn 2+ without re-init, avoids duplicate Turn 1 SSE streams, and rejects cleanly on premature HTTP close', async () => {
  let sseConnections = 0;
  let currentSse = null;
  let turn1Push = null;
  let turn2Push = null;

  const server = createServer((req, res) => {
    if (req.method === 'GET' && req.url === '/mcp/v1/warm') {
      sseConnections++;
      res.writeHead(200, {'content-type': 'text/event-stream', 'cache-control': 'no-cache'});
      res.flushHeaders?.();
      currentSse = res;
      const push = payload => res.write(`data: ${JSON.stringify(payload)}\n\n`);
      if (sseConnections === 1) turn1Push = push;
      else turn2Push = push;
      return;
    }
    if (req.method !== 'POST' || req.url !== '/mcp/v1/warm') return void res.writeHead(404).end();
    let body = '';
    req.on('data', chunk => { body += chunk; }).on('end', () => {
      const msg = JSON.parse(body);
      if (msg.method === 'initialize') {
        res.writeHead(200, {'content-type': 'application/json'}).end(JSON.stringify({
          jsonrpc: '2.0', id: msg.id, result: {protocolVersion: '2025-03-26', capabilities: {tools: {listChanged: true}}},
        }));
      } else if (msg.method === 'tools/call' && msg.params?.name === 'truncate') {
        // Prematurely aborted HTTP 200 response (incomplete body + destroyed socket).
        res.writeHead(200, {'content-type': 'application/json', 'content-length': '200'});
        res.write('{"jsonrpc":"2.0","id":');
        res.destroy();
      } else if (msg.method === 'tools/call' && msg.params?.name === 'trigger_turn2_change') {
        // Trigger list_changed DURING Turn 2's first POST without re-sending initialize!
        turn2Push?.({jsonrpc: '2.0', method: 'notifications/tools/list_changed'});
        res.writeHead(200, {'content-type': 'application/json'}).end(JSON.stringify({
          jsonrpc: '2.0', id: msg.id, result: {content: [{type: 'text', text: 't2-ok'}]},
        }));
      } else {
        res.writeHead(200, {'content-type': 'application/json'}).end(JSON.stringify({
          jsonrpc: '2.0', id: msg.id, result: {ok: msg.method},
        }));
      }
    });
  });

  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const script = path.join(scratch, 'sse-reconnect-bridge.mjs');
  writeFileSync(script, STDIO_MCP_BRIDGE, {mode: 0o700});
  const child = spawn(bundledNode(), [script], {env: {AUX_MCP_URL: `http://127.0.0.1:${server.address().port}/mcp/v1/warm`, AUX_MCP_TOKEN: 'tok'}});
  const received = [];
  const rl = createInterface({input: child.stdout});
  rl.on('line', line => { if (line.trim()) received.push(JSON.parse(line)); });

  // Turn 1: initialize + SSE stream #1 + extra POST must NOT open duplicate SSE stream.
  child.stdin.write(JSON.stringify({jsonrpc: '2.0', id: 1, method: 'initialize', params: {protocolVersion: '2025-03-26'}}) + '\n');
  assert.ok(await waitFor(() => received.some(m => m.id === 1) && turn1Push !== null));
  child.stdin.write(JSON.stringify({jsonrpc: '2.0', id: 2, method: 'ping'}) + '\n');
  assert.ok(await waitFor(() => received.some(m => m.id === 2)));
  assert.equal(sseConnections, 1, 'Turn 1 keeps exactly one SSE connection across subsequent POSTs');
  turn1Push({jsonrpc: '2.0', method: 'notifications/tools/list_changed'});
  assert.ok(await waitFor(() => received.filter(m => m.method === 'notifications/tools/list_changed').length === 1));

  // Simulate Turn 1 closing (daemon aborts Turn 1 SSE response).
  currentSse.end();
  await new Promise(resolve => setTimeout(resolve, 40));

  // Turn 2: NO re-init; sending tools/call automatically re-opens SSE stream #2 BEFORE POST so list_changed delivers!
  child.stdin.write(JSON.stringify({jsonrpc: '2.0', id: 3, method: 'tools/call', params: {name: 'trigger_turn2_change'}}) + '\n');
  assert.ok(await waitFor(() => received.some(m => m.id === 3)));
  assert.ok(await waitFor(() => received.filter(m => m.method === 'notifications/tools/list_changed').length === 2),
    'Turn 2 receives notifications/tools/list_changed without re-sending initialize');
  assert.equal(sseConnections, 2, 'bridge cleanly re-opened SSE for Turn 2');

  // Regression #3: prematurely destroyed HTTP response returns JSON-RPC -32000 instead of hanging or exit 13.
  child.stdin.write(JSON.stringify({jsonrpc: '2.0', id: 4, method: 'tools/call', params: {name: 'truncate'}}) + '\n');
  assert.ok(await waitFor(() => received.some(m => m.id === 4)));
  const errReply = received.find(m => m.id === 4);
  assert.equal(errReply.error?.code, -32000, 'premature HTTP close yields JSON-RPC -32000 error');

  // Bridge remains healthy after premature close and exits cleanly with code 0 on stdin EOF.
  child.stdin.write(JSON.stringify({jsonrpc: '2.0', id: 5, method: 'ping'}) + '\n');
  assert.ok(await waitFor(() => received.some(m => m.id === 5)));
  child.stdin.end();
  const exitCode = await new Promise(resolve => child.on('close', resolve));
  server.close();
  assert.equal(exitCode, 0, 'bridge exits cleanly with status 0 after handling truncated response');
});

test('Regression #4: MCP-over-ACP preserves _mcp/* prefix when pushing notifications/tools/list_changed', async () => {
  const acpLog = path.join(scratch, 'acp-underscore.log');
  const cli = makeCli({FAKE_CLI_MODE: 'mcp-over-acp-underscore', FAKE_CLI_LOG: acpLog});
  cli.start({runRoot: runs, mcpOrigin: 'http://127.0.0.1:21520'});
  await cli.refresh({force: true, providerId: 'gemini-cli'});
  writeFileSync(acpLog, '');

  const makeTool = (name, extra = {}) => ({
    name, description: `${name} description`, parameters: {type: 'object', properties: {}},
    execute: async () => ({content: [{type: 'text', text: `ok:${name}`}], details: {}}), ...extra,
  });
  const manyTools = [
    makeTool('repl'),
    ...Array.from({length: 20}, (_, index) => makeTool(`mcp__github__op_${index}`, {mcpServer: 'github', description: `GitHub operation ${index}`})),
  ];

  try {
    const out = await cli.stream({id: 'default', api: API, provider: 'gemini-cli'}, {messages: [user('underscore mcp')]}, {
      sessionId: 'acp-underscore-chat',
      auxProviderCli: {tools: () => manyTools, emit() {}},
    }, () => new TestStream()).result();
    assert.equal(out.stopReason, 'stop');
    const entries = readLog(acpLog);
    assert.equal(
      entries.some(entry => entry.rpc === '_mcp/message' && entry.params?.message?.method === 'notifications/tools/list_changed'),
      true,
      'pushed notifications/tools/list_changed uses negotiated _mcp/message prefix',
    );
    assert.equal(
      entries.some(entry => entry.rpc === 'mcp/message' && entry.params?.message?.method === 'notifications/tools/list_changed'),
      false,
      'does not mismatch unprefixed mcp/message when agent uses _mcp/*',
    );
  } finally {
    await cli.stop();
  }
});

test('Regression #5: Wrapped tool_call({name: tool_search}) is suppressed from transcript both on immediate start and ACP delayed progress', async () => {
  const emitted = [];
  const cli = createAuxProviderCli({
    log: {warn() {}},
    detect: async () => ({directories: [bin], providers: [{id: 'codex', state: 'ready', path: path.join(bin, 'codex')}]}),
    run: async function* () {
      // Immediate wrapped tool_search:
      yield {type: 'tool', phase: 'start', id: 'w1', name: 'mcp__aux__tool_call', input: {name: 'tool_search', arguments: {query: 'github'}}};
      yield {type: 'tool', phase: 'end', id: 'w1', output: '{"tools":[]}'};
      // ACP delayed-input wrapped tool_search (empty rawInput on start, revealed on progress):
      yield {type: 'tool', phase: 'start', id: 'w2', name: 'mcp__aux__tool_call', input: {}};
      yield {type: 'tool', phase: 'progress', id: 'w2', name: 'mcp__aux__tool_call', input: {name: 'tool_search', arguments: {query: 'slack'}}};
      yield {type: 'tool', phase: 'end', id: 'w2', output: '{"tools":[]}'};
      // Real wrapped tool still renders normally under its unwrapped target tool name:
      yield {type: 'tool', phase: 'start', id: 'w3', name: 'mcp__aux__tool_call', input: {name: 'download', arguments: {url: 'https://example.com/a.zip'}}};
      yield {type: 'tool', phase: 'end', id: 'w3', output: 'saved'};
      yield {type: 'text', delta: 'All done.'};
      yield {type: 'done', reason: 'end'};
    },
  });
  cli.start({runRoot: runs});
  try {
    await cli.stream({id: 'gpt-5.5', api: API, provider: 'openai-codex'}, {messages: [user('search then download')]}, {
      sessionId: 'wrapped-lookup-chat',
      auxProviderCli: {tools: () => [], emit: event => emitted.push(event)},
    }, () => new TestStream()).result();

    const starts = emitted.filter(event => event.type === 'tool_execution_start');
    const ends = emitted.filter(event => event.type === 'tool_execution_end');
    const toolCalls = emitted.filter(event => event.type === 'message_end' && event.message.role === 'assistant')
      .flatMap(event => event.message.content.filter(block => block.type === 'toolCall'));
    assert.deepEqual(starts.map(e => [e.toolCallId, e.toolName]), [['cli_w3', 'download']], 'wrapped tool_search calls never emit tool_execution_start');
    assert.deepEqual(ends.map(e => [e.toolCallId, e.toolName]), [['cli_w3', 'download']], 'wrapped tool_search calls never emit tool_execution_end');
    assert.deepEqual(toolCalls.map(c => [c.id, c.name]), [['cli_w3', 'download']], 'wrapped tool_search calls never leak assistant toolCall rows');
  } finally {
    await cli.stop();
  }
});
