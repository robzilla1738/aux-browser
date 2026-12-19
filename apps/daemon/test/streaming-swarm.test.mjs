import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {existsSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {createAssistantMessageEventStream} from '@earendil-works/pi-ai';
import {createChatStreams} from '../src/routes/agent-chat.ts';
import {createCommandOutputHub} from '../src/engine/command-output-hub.ts';
import {preemptible} from '../src/engine/preempt.ts';
import {stripSuppressedThinking, thinkingFingerprint} from '../src/engine/thinking-signature.ts';
import {convertToLlm} from '../src/engine/convert.ts';
import {CORE_DIRECT_TOOLS, smallToolCatalog, toolsForModel} from '../src/engine/model-tools.ts';
import {inspectWorkspace, prepareWorkspace, pruneSwarmShareWorkspaces} from '../src/swarm/workspaces.ts';

function fakeSocket() {
  return {
    readyState: 1,
    bufferedAmount: 0,
    sent: [],
    closed: undefined,
    send(text, done) { this.sent.push(JSON.parse(text)); done?.(); },
    close(code, reason) { this.closed = [code, reason]; this.readyState = 3; },
  };
}

function fakeEngine(chats = {c1: {status: 'running'}}) {
  const running = new Set(Object.entries(chats).filter(([, c]) => c.status === 'running').map(([id]) => id));
  return {
    running,
    chat: (_a, id) => chats[id],
    isRunning: (_a, id) => running.has(id),
    begin: async () => {},
    steer: async () => {},
    interruptSteer: async () => 'interrupted',
    queue: async () => {},
    unqueue: async () => false,
    steerQueued: async () => {},
    continue: async () => {},
    interrupt: async () => {},
  };
}

test('agent_error during an active run preserves runId, monotonic seq, and replay buffer until agent_end', async () => {
  const engine = fakeEngine({c1: {status: 'running'}});
  const streams = createChatStreams(engine);
  const s1 = fakeSocket();
  await streams.attach(s1, 1, 'c1');

  streams.publish(1, 'c1', {type: 'agent_start'});
  streams.publish(1, 'c1', {type: 'message_start', message: {role: 'assistant', content: [], timestamp: 1}});
  streams.publish(1, 'c1', {type: 'agent_error', errorMessage: 'Upstream 500'});
  streams.publish(1, 'c1', {type: 'message_end', message: {role: 'assistant', content: [], stopReason: 'error', errorMessage: 'Upstream 500', timestamp: 2}});

  // Reconnect BEFORE agent_end with cursor after seq 1: must replay seq 2..4 in the SAME runId without gap/resync!
  const eventFrames = s1.sent.filter(f => f.op === 'event');
  assert.equal(eventFrames.length, 4);
  const runId = eventFrames[0].runId;
  assert.deepEqual(eventFrames.map(f => [f.runId, f.seq]), [
    [runId, 1], [runId, 2], [runId, 3], [runId, 4],
  ]);

  const s2 = fakeSocket();
  await streams.attach(s2, 1, 'c1', {runId, afterSeq: 1});
  assert.equal(s2.sent.some(f => f.op === 'resync'), false, 'replay buffer stays intact across agent_error');
  assert.deepEqual(s2.sent.filter(f => f.op === 'event').map(f => f.seq), [2, 3, 4]);

  streams.publish(1, 'c1', {type: 'agent_end', messages: []});
  const endFrame = s1.sent.at(-1);
  assert.equal(endFrame.runId, runId);
  assert.equal(endFrame.seq, 5);
  assert.equal(endFrame.event.type, 'agent_end');

  // Standalone agent_error when idle closes immediately without leaking a dangling run.
  engine.running.delete('c1');
  streams.detach(s1, 1, 'c1');
  streams.detach(s2, 1, 'c1');
  assert.equal(streams.size(), 0);
  streams.publish(1, 'c1', {type: 'agent_error', errorMessage: 'Start refused'});
  assert.equal(streams.size(), 0, 'standalone idle agent_error releases stream cleanly');
});

test('CommandOutputHub routes CLI shell tools emitting outputDelta/output and replays snapshot on re-subscribe', async () => {
  const engine = fakeEngine({c1: {status: 'running'}});
  const hub = createCommandOutputHub({appendCoalesceMs: 20, replaceCoalesceMs: 40});
  const streams = createChatStreams(engine, undefined, hub);
  const sock = fakeSocket();
  await streams.attach(sock, 1, 'c1');

  // CLI shell tool (`command_execution` / `custom_cli_shell`) emitting `outputDelta`
  streams.publish(1, 'c1', {
    type: 'tool_execution_update',
    toolName: 'custom_cli_shell',
    toolCallId: 'tc_cli_1',
    partialResult: {content: [], details: {outputDelta: 'hello '}},
  });
  streams.publish(1, 'c1', {
    type: 'tool_execution_update',
    toolName: 'command_execution',
    toolCallId: 'tc_cli_1',
    partialResult: {content: [], details: {outputDelta: 'world\n'}},
  });

  // Subscribe once -> immediate replace snapshot
  await streams.command(sock, 1, 'c1', {op: 'command', commandId: 'sub1', command: {type: 'subscribe_output', toolCallId: 'tc_cli_1'}});
  const firstOut = sock.sent.filter(f => f.op === 'commandOutput');
  assert.equal(firstOut.length, 1);
  assert.equal(firstOut[0].mode, 'replace');
  assert.equal(firstOut[0].data, 'hello world\n');

  // Re-subscribe on the same socket -> immediately replays current snapshot again
  await streams.command(sock, 1, 'c1', {op: 'command', commandId: 'sub2', command: {type: 'subscribe_output', toolCallId: 'tc_cli_1'}});
  const secondOut = sock.sent.filter(f => f.op === 'commandOutput');
  assert.equal(secondOut.length, 2);
  assert.equal(secondOut[1].mode, 'replace');
  assert.equal(secondOut[1].data, 'hello world\n');

  // publicEvent preserves telemetry on message_update
  streams.publish(1, 'c1', {
    type: 'message_update',
    assistantMessageEvent: {type: 'text_delta', contentIndex: 0, delta: 'ok'},
    telemetry: {ttftMs: 120, elapsedMs: 200, outputTokens: 5, tokensPerSec: 25, estimated: true},
  });
  const updateFrame = sock.sent.filter(f => f.op === 'event' && f.event.type === 'message_update').at(-1);
  assert.deepEqual(updateFrame.event.telemetry, {ttftMs: 120, elapsedMs: 200, outputTokens: 5, tokensPerSec: 25, estimated: true});
});

test('preempt.ts: cloud sleepAware defaults true, extended HTTP fetch APIs, and mid-thinking preemption avoids empty stop reply', async () => {
  // 1) Cloud model with host sleep gap does NOT falsely time out when sleepAware defaults true
  let wall = 1000;
  let mono = 1000;
  const cloudModel = {api: 'anthropic-messages', provider: 'anthropic', id: 'claude-sonnet-5', reasoning: false};
  const stalledGuard = preemptible(() => {
    const s = createAssistantMessageEventStream();
    setTimeout(() => {
      // Simulate 60s macOS lid-close sleep (wall jumps 60s, monotonic advances 10ms)
      wall += 60_000;
      mono += 10;
    }, 20);
    setTimeout(() => {
      const msg = {role: 'assistant', content: [{type: 'text', text: 'Awake!'}], api: cloudModel.api, provider: cloudModel.provider, model: cloudModel.id, usage: {input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: {input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0}}, stopReason: 'stop', timestamp: Date.now()};
      s.push({type: 'text_delta', contentIndex: 0, delta: 'Awake!', partial: msg});
      s.push({type: 'done', reason: 'stop', message: msg});
      s.end(msg);
    }, 60);
    return s;
  }, {watchdog: {firstTokenWindowMs: 5_000, chunkWindowMs: 5_000, pollMs: 10, now: () => wall, monotonicMs: () => mono}});
  const res = await stalledGuard.streamFn(cloudModel, {messages: []}).result();
  assert.equal(res.stopReason, 'stop');
  assert.equal(res.content[0].text, 'Awake!');

  // 2) Extended HTTP adapters receive wrapped fetch hook
  const hookedApis = [];
  for (const api of ['azure-openai-responses', 'openai-codex-responses', 'mistral-conversations', 'pi-messages']) {
    const p = preemptible((_m, _c, opts) => {
      if (typeof opts?.fetch === 'function') hookedApis.push(api);
      const s = createAssistantMessageEventStream();
      const msg = {role: 'assistant', content: [{type: 'text', text: 'ok'}], api, provider: 'test', model: 'm', usage: {input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: {input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0}}, stopReason: 'stop', timestamp: Date.now()};
      s.push({type: 'done', reason: 'stop', message: msg});
      s.end(msg);
      return s;
    }, {watchdog: {enabled: false}});
    await p.streamFn({api, provider: 'test', id: 'm'}, {messages: []}).result();
  }
  assert.deepEqual(hookedApis, ['azure-openai-responses', 'openai-codex-responses', 'mistral-conversations', 'pi-messages']);

  // 3) Preempting mid-thinking before visible output emits aborted instead of content: [] stop
  let emitStream;
  const pThinking = preemptible(() => {
    emitStream = createAssistantMessageEventStream();
    const partial = {role: 'assistant', content: [{type: 'thinking', thinking: 'planning...'}], api: 'anthropic-messages', provider: 'anthropic', model: 'claude-sonnet-5', usage: {input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: {input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0}}, stopReason: 'stop', timestamp: Date.now()};
    emitStream.push({type: 'thinking_delta', contentIndex: 0, delta: 'planning...', partial});
    return emitStream;
  }, {watchdog: {enabled: false}});
  const stream = pThinking.streamFn(cloudModel, {messages: []});
  await new Promise(r => setTimeout(r, 10));
  assert.equal(pThinking.preempt(), true);
  const cutResult = await stream.result();
  assert.equal(cutResult.stopReason, 'aborted');
  assert.equal(cutResult.content.length, 0);
});

test('stripSuppressedThinking and convertToLlm drop assistant rows left with empty content: []', () => {
  const sig = 'bad-sig-only';
  const hash = thinkingFingerprint('thinking', sig);
  const rows = [
    {role: 'user', content: 'Hi', timestamp: 1},
    {role: 'assistant', content: [{type: 'thinking', thinking: 'secret', thinkingSignature: sig}], stopReason: 'stop', provider: 'anthropic', model: 'claude-sonnet-5', api: 'anthropic-messages', timestamp: 2},
    {role: 'user', content: 'Again', timestamp: 3},
  ];
  const stripped = stripSuppressedThinking(rows, new Set([hash]));
  assert.equal(stripped.stripped, 1);
  assert.deepEqual(stripped.rows.map(r => r.role), ['user', 'user'], 'empty assistant row omitted');

  const converted = convertToLlm(
    [
      {role: 'user', content: 'Hi', timestamp: 1},
      {role: 'assistant', content: [], stopReason: 'stop', timestamp: 2},
      ...rows.slice(1),
    ],
    {model: {api: 'anthropic-messages', provider: 'anthropic', id: 'claude-sonnet-5'}, suppressedThinkingHashes: new Set([hash])},
  );
  assert.equal(converted.some(r => r.role === 'assistant'), false, 'never sends content: [] assistant messages to provider');
});

test('CORE_DIRECT_TOOLS, apply_patch across all API models, and tool_call forwarding terminate/endTurn', async () => {
  assert.equal(CORE_DIRECT_TOOLS.has('bg_output'), false);
  for (const name of [
    'swarm', 'post_message', 'read_board', 'swarm_wait', 'swarm_publish_view', 'swarm_start',
    'lsp_definition', 'lsp_references', 'lsp_diagnostics', 'lsp_rename', 'lsp_code_actions', 'lsp_implementation', 'lsp_call_hierarchy',
    'browser_console', 'browser_network', 'browser_screenshot_diff',
  ]) {
    assert.equal(CORE_DIRECT_TOOLS.has(name), true, `CORE_DIRECT_TOOLS must contain ${name}`);
  }

  // apply_patch enabled across non-CLI API models (GPT-5+ replaces edit_file/write_file; others keep all three; CLI drops apply_patch)
  const sampleTools = ['read_file', 'edit_file', 'write_file', 'apply_patch'].map(name => ({name}));
  assert.deepEqual(toolsForModel(sampleTools, {id: 'claude-sonnet-5', provider: 'anthropic', api: 'anthropic-messages'}).map(t => t.name), ['read_file', 'edit_file', 'write_file', 'apply_patch']);
  assert.deepEqual(toolsForModel(sampleTools, {id: 'gpt-5.4', provider: 'openai', api: 'openai-responses'}).map(t => t.name), ['read_file', 'apply_patch']);
  assert.deepEqual(toolsForModel(sampleTools, {id: 'gpt-5.4', provider: 'codex', api: 'aux-provider-cli'}).map(t => t.name), ['read_file', 'edit_file', 'write_file']);

  // tool_call forwards terminate & endTurn (and prefers 'stop' over 'park' in batch)
  const deferredPark = {
    name: 'custom_park',
    label: 'Park',
    description: 'Parks the turn',
    parameters: {type: 'object', properties: {}},
    async execute() { return {content: [{type: 'text', text: 'parked'}], details: {ok: true}, terminate: true, endTurn: 'park'}; },
  };
  const deferredStop = {
    name: 'custom_stop',
    label: 'Stop',
    description: 'Stops the turn',
    parameters: {type: 'object', properties: {}},
    async execute() { return {content: [{type: 'text', text: 'stopped'}], details: {ok: true}, endTurn: 'stop'}; },
  };
  const catalog = smallToolCatalog([deferredPark, deferredStop], 200_000, {force: true});
  const toolCall = catalog.tools().find(t => t.name === 'tool_call');
  const single = await toolCall.execute('tc1', {name: 'custom_park', arguments: {}});
  assert.equal(single.terminate, true);
  assert.equal(single.endTurn, 'park');

  const batch = await toolCall.execute('tc2', {calls: [{name: 'custom_park', arguments: {}}, {name: 'custom_stop', arguments: {}}]});
  assert.equal(batch.terminate, true);
  assert.equal(batch.endTurn, 'stop', 'stop takes precedence over park in a batch');
});

test('swarm workspaces prune detached share worktrees on kill/stop/archive and support ssh:// identities', async () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'aux-swarm-prune-'));
  try {
    const repo = path.join(tmp, 'repo');
    const boardDir = path.join(tmp, 'board');
    execFileSync('/usr/bin/git', ['init', '-b', 'main', repo]);
    execFileSync('/usr/bin/git', ['-C', repo, 'config', 'user.email', 'test@example.com']);
    execFileSync('/usr/bin/git', ['-C', repo, 'config', 'user.name', 'Test']);
    writeFileSync(path.join(repo, 'README.md'), 'hello\n');
    execFileSync('/usr/bin/git', ['-C', repo, 'add', '.']);
    execFileSync('/usr/bin/git', ['-C', repo, 'commit', '-m', 'init']);

    const git = async (cwd, args) => {
      try {
        const stdout = execFileSync('/usr/bin/git', ['-C', cwd, '-c', 'core.hooksPath=/dev/null', ...args], {encoding: 'utf8'});
        return {code: 0, stdout, stderr: ''};
      } catch (err) {
        return {code: err.status ?? 1, stdout: String(err.stdout ?? ''), stderr: String(err.stderr ?? err.message)};
      }
    };

    const w1Path = path.join(boardDir, 'workspaces', 'w1');
    const w2Path = path.join(boardDir, 'workspaces', 'w2');
    await prepareWorkspace(git, {from: repo, at: w1Path, mode: 'share'});
    await prepareWorkspace(git, {from: repo, at: w2Path, mode: 'share'});
    assert.equal(existsSync(w1Path), true);
    assert.equal(existsSync(w2Path), true);

    // Kill w1 -> only w1 is pruned, w2 remains
    const prunedKill = await pruneSwarmShareWorkspaces(git, {
      dir: boardDir,
      meta: {folder: repo, stopped: false, archivedAt: null},
      members: {
        w1: {state: 'killed', workspace: {mode: 'share', path: w1Path}},
        w2: {state: 'working', workspace: {mode: 'share', path: w2Path}},
      },
    });
    assert.deepEqual(prunedKill, [w1Path]);
    assert.equal(existsSync(w1Path), false);
    assert.equal(existsSync(w2Path), true);

    // Stop swarm -> w2 is pruned too, and git worktree list only has main repo
    const prunedStop = await pruneSwarmShareWorkspaces(git, {
      dir: boardDir,
      meta: {folder: repo, stopped: true, archivedAt: null},
      members: {
        w1: {state: 'killed', workspace: {mode: 'share', path: w1Path}},
        w2: {state: 'stopped', workspace: {mode: 'share', path: w2Path}},
      },
    });
    assert.deepEqual(prunedStop, [w2Path]);
    assert.equal(existsSync(w2Path), false);
    const listOut = (await git(repo, ['worktree', 'list', '--porcelain'])).stdout;
    assert.equal(listOut.includes(w1Path), false);
    assert.equal(listOut.includes(w2Path), false);

    // SSH host identity inspection & prepareWorkspace
    const sshCalls = [];
    const sshGit = async (cwd, args) => {
      sshCalls.push([cwd, args]);
      if (args[0] === 'rev-parse' && args.includes('--is-inside-work-tree')) return {code: 0, stdout: 'true\n', stderr: ''};
      if (args[0] === 'rev-parse' && args.includes('--show-toplevel')) return {code: 0, stdout: '/srv/app\n/srv/app/.git\n', stderr: ''};
      if (args[0] === 'log') return {code: 0, stdout: 'abc123\x00abc\x00init\x002026-12-14T00:00:00Z\n', stderr: ''};
      if (args[0] === 'symbolic-ref') return {code: 0, stdout: 'main\n', stderr: ''};
      if (args[0] === 'status') return {code: 0, stdout: '', stderr: ''};
      return {code: 0, stdout: '', stderr: ''};
    };
    const remoteCwd = 'ssh://devbox/srv/app';
    assert.deepEqual(await prepareWorkspace(sshGit, {from: remoteCwd, at: '/local/board/workspaces/w3', mode: 'branch'}), {worktree: true});
    const inspected = await inspectWorkspace(sshGit, remoteCwd);
    assert.equal(inspected.exists, true);
    assert.equal(inspected.isGit, true);
    assert.equal(inspected.branch, 'main');
    assert.equal(sshCalls.every(([cwd]) => cwd === remoteCwd), true);
  } finally {
    rmSync(tmp, {recursive: true, force: true});
  }
});
