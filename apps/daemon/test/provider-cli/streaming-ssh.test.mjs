import assert from 'node:assert/strict';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {after, test} from 'node:test';
import {API, createAuxProviderCli} from '../../src/provider-cli/aux-daemon.mjs';
import {acpParser, codexParser, museParser, piParser} from '../../src/provider-cli/stream.mjs';
import {repairToolCalls} from '../../src/engine/convert.ts';

const scratch = mkdtempSync(path.join(tmpdir(), 'aux-stream-ssh-'));
after(() => rmSync(scratch, {recursive: true, force: true}));

class TestStream {
  #events = [];
  #done;
  #resolve;
  constructor() { this.#done = new Promise(resolve => { this.#resolve = resolve; }); }
  push(event) { this.#events.push(event); }
  end() { this.#resolve(this.#events); }
  async result() {
    const events = await this.#done;
    const end = events.findLast(event => event.type === 'done' || event.type === 'error');
    return end?.message ?? end?.error;
  }
}

test('live CLI command output streaming parses Codex, Pi, Muse, and ACP deltas cleanly', () => {
  // Codex: item/commandExecution/outputDelta + item/mcpToolCall/progress
  const codex = codexParser();
  codex.thread('thr-1');
  assert.deepEqual(codex.push({method: 'item/started', params: {threadId: 'thr-1', item: {type: 'commandExecution', id: 'cmd-1', command: 'echo hi'}}}),
    [{type: 'tool', phase: 'start', id: 'cmd-1', name: 'commandExecution', input: 'echo hi'}]);
  assert.deepEqual(codex.push({method: 'item/commandExecution/outputDelta', params: {threadId: 'thr-1', itemId: 'cmd-1', delta: 'line 1\n'}}),
    [{type: 'tool', phase: 'progress', id: 'cmd-1', name: 'commandExecution', outputDelta: 'line 1\n'}]);
  assert.deepEqual(codex.push({method: 'item/mcpToolCall/progress', params: {threadId: 'thr-1', itemId: 'mcp-1', message: 'Fetching records'}}),
    [{type: 'tool', phase: 'progress', id: 'mcp-1', outputDelta: 'Fetching records\n'}]);

  // Pi: tool_execution_update with explicit outputDelta, incremental cumulative content, and truncated replacement
  const pi = piParser();
  pi.push({type: 'tool_execution_start', toolCallId: 'p1', toolName: 'bash', args: {command: 'npm test'}});
  assert.deepEqual(pi.push({type: 'tool_execution_update', toolCallId: 'p1', toolName: 'bash', partialResult: {content: [{type: 'text', text: 'pass 1\n'}]}}),
    [{type: 'tool', phase: 'progress', id: 'p1', name: 'bash', outputDelta: 'pass 1\n'}]);
  assert.deepEqual(pi.push({type: 'tool_execution_update', toolCallId: 'p1', toolName: 'bash', partialResult: {content: [{type: 'text', text: 'pass 1\npass 2\n'}]}}),
    [{type: 'tool', phase: 'progress', id: 'p1', name: 'bash', outputDelta: 'pass 2\n'}]);
  assert.deepEqual(pi.push({type: 'tool_execution_update', toolCallId: 'p1', toolName: 'bash', partialResult: {details: {outputDelta: 'pass 3\n'}}}),
    [{type: 'tool', phase: 'progress', id: 'p1', name: 'bash', outputDelta: 'pass 3\n'}]);
  assert.deepEqual(pi.push({type: 'tool_execution_update', toolCallId: 'p1', toolName: 'bash', partialResult: {details: {output: 'truncated tail'}}}),
    [{type: 'tool', phase: 'progress', id: 'p1', name: 'bash', output: 'truncated tail'}]);
  pi.push({type: 'tool_execution_end', toolCallId: 'p1', toolName: 'bash', result: 'ok', isError: false});

  // Muse: item/delta for tool output (ignoring args field)
  const muse = museParser();
  muse.push({method: 'turn/started', params: {turnId: 't1'}});
  muse.push({method: 'item/started', params: {item: {itemId: 'm1', turnId: 't1', kind: 'toolCall', tool: 'bash', args: '{"command":"ls"}'}}});
  assert.deepEqual(muse.push({method: 'item/delta', params: {itemId: 'm1', field: 'args', delta: 'ignored'}}), []);
  assert.deepEqual(muse.push({method: 'item/delta', params: {itemId: 'm1', field: 'visibleOutput', delta: 'file.txt\n'}}),
    [{type: 'tool', phase: 'progress', id: 'm1', name: 'bash', outputDelta: 'file.txt\n'}]);

  // ACP: non-final tool_call_update content/rawOutput incremental deltas + explicit delta
  const acp = acpParser();
  acp.push({method: 'session/update', params: {update: {sessionUpdate: 'tool_call', toolCallId: 'a1', title: 'shell', kind: 'execute', rawInput: {command: 'pnpm test'}}}});
  assert.deepEqual(acp.push({method: 'session/update', params: {update: {sessionUpdate: 'tool_call_update', toolCallId: 'a1', status: 'in_progress', content: [{type: 'content', content: {type: 'text', text: 'step 1\n'}}]}}}),
    [{type: 'tool', phase: 'progress', id: 'a1', name: 'shell', command: 'pnpm test', outputDelta: 'step 1\n'}]);
  assert.deepEqual(acp.push({method: 'session/update', params: {update: {sessionUpdate: 'tool_call_update', toolCallId: 'a1', status: 'in_progress', content: [{type: 'content', content: {type: 'text', text: 'step 1\nstep 2\n'}}]}}}),
    [{type: 'tool', phase: 'progress', id: 'a1', name: 'shell', command: 'pnpm test', outputDelta: 'step 2\n'}]);
  assert.deepEqual(acp.push({method: 'session/update', params: {update: {sessionUpdate: 'tool_call_update', toolCallId: 'a1', status: 'in_progress', delta: 'step 3\n'}}}),
    [{type: 'tool', phase: 'progress', id: 'a1', name: 'shell', command: 'pnpm test', outputDelta: 'step 3\n'}]);
});

test('aux-daemon forwards live outputDelta as tool_execution_update, keeps parallel early-recorded tools valid for repairToolCalls, and updates revisedPrompt & ACP edit diffs', async () => {
  const runs = mkdtempSync(path.join(scratch, 'runs-'));
  const emitted = [];
  const cli = createAuxProviderCli({
    log: {warn() {}},
    detect: async () => ({directories: [], providers: [{id: 'codex', state: 'ready', path: '/bin/echo'}]}),
    run: async function* () {
      // Two parallel bash commands where b2 finishes before b1, plus live outputDelta on both
      yield {type: 'tool', phase: 'start', id: 'b1', name: 'commandExecution', input: 'slow-cmd'};
      yield {type: 'tool', phase: 'start', id: 'b2', name: 'commandExecution', input: 'fast-cmd'};
      yield {type: 'tool', phase: 'progress', id: 'b1', name: 'commandExecution', outputDelta: 'slow-1\n'};
      yield {type: 'tool', phase: 'progress', id: 'b2', name: 'commandExecution', outputDelta: 'fast-1\n'};
      yield {type: 'tool', phase: 'end', id: 'b2', name: 'commandExecution', output: 'fast-1\n', isError: false};
      yield {type: 'tool', phase: 'end', id: 'b1', name: 'commandExecution', output: 'slow-1\n', isError: false};

      // Codex imageGeneration with empty prompt at start, revisedPrompt at end
      yield {type: 'tool', phase: 'start', id: 'img1', name: 'generate_image', input: {prompt: ''}};
      yield {type: 'tool', phase: 'end', id: 'img1', name: 'generate_image', input: {prompt: 'A snowy mountain peak'}, output: 'Codex generated an image.', isError: false};

      // ACP edit whose initial name isn't edit_file and whose diff arrives only at end
      yield {type: 'tool', phase: 'start', id: 'ed1', name: 'Modify file', input: {path: 'src/app.ts'}};
      yield {type: 'tool', phase: 'end', id: 'ed1', name: 'Modify file', output: 'ok', isError: false,
        changes: [{path: 'src/app.ts', oldText: 'const x = 1;', newText: 'const x = 2;'}]};

      yield {type: 'text', delta: 'All done.'};
      yield {type: 'done', reason: 'end'};
    },
  });
  cli.start({runRoot: runs});
  try {
    await cli.stream({id: 'gpt-5.5', api: API, provider: 'openai-codex'}, {messages: [{role: 'user', content: 'run'}]}, {
      sessionId: 'parallel-chat',
      auxProviderCli: {tools: () => [], emit: event => emitted.push(event)},
    }, () => new TestStream()).result();

    // 1. Live outputDelta forwarded to tool_execution_update for CommandOutputHub
    const updates = emitted.filter(e => e.type === 'tool_execution_update');
    assert.deepEqual(updates.map(u => [u.toolCallId, u.partialResult.details.outputDelta]), [
      ['cli_b1', 'slow-1\n'],
      ['cli_b2', 'fast-1\n'],
    ]);

    // 2. Transcript rows pass repairToolCalls untouched (zero orphaned results, zero synthetic didNotComplete errors)
    const rows = emitted.filter(e => e.type === 'message_end').map(e => e.message);
    const repaired = repairToolCalls(rows);
    assert.deepEqual(repaired, rows, 'parallel early-recorded CLI tool transcript passes repairToolCalls cleanly');
    assert.equal(repaired.some(r => r.role === 'toolResult' && r.isError), false);

    // 3. Codex imageGeneration captured revisedPrompt from completion
    const imgCall = rows.flatMap(r => r.role === 'assistant' ? r.content : []).find(b => b.type === 'toolCall' && b.id === 'cli_img1');
    assert.deepEqual(imgCall?.arguments, {prompt: 'A snowy mountain peak'});

    // 4. ACP edit upgraded to edit_file with final diff
    const editCall = rows.flatMap(r => r.role === 'assistant' ? r.content : []).find(b => b.type === 'toolCall' && b.id === 'cli_ed1');
    assert.equal(editCall?.name, 'edit_file');
    assert.deepEqual(editCall?.arguments, {path: 'src/app.ts', edits: [{oldText: 'const x = 1;', newText: 'const x = 2;'}]});
  } finally {
    await cli.stop();
  }
});

test('SSH remote CLI turns survive cold start (null snapshot) and never misclassify remote errors or invalidate local detection', async () => {
  const runs = mkdtempSync(path.join(scratch, 'runs-ssh-'));
  let detectCalls = 0;
  let nextError = null;
  const cli = createAuxProviderCli({
    log: {warn() {}},
    detect: async () => {
      detectCalls++;
      return {directories: ['/usr/bin'], providers: [{id: 'claude', state: 'ready', path: '/bin/echo', version: '2.1.311'}]};
    },
    run: async function* (request) {
      if (nextError) { yield nextError; return; }
      yield {type: 'text', delta: `ran ${request.file} in ${request.cwd}`};
      yield {type: 'done', reason: 'end'};
    },
  });
  cli.start({runRoot: runs});
  const remoteScope = () => ({
    tools: () => [],
    remote: () => ({workspace: {hostId: 'h1', name: 'devbox', host: 'devbox.local'}, folder: '/srv/app'}),
  });
  try {
    // 1. Cold start: snapshot is null (detect never called) — must NOT throw TypeError on snapshot.directories
    const ok = await cli.stream({id: 'sonnet', api: API, provider: 'claude-code'}, {messages: [{role: 'user', content: 'hi'}]}, {
      sessionId: 'ssh-cold',
      auxProviderCli: remoteScope(),
    }, () => new TestStream()).result();
    assert.equal(ok.stopReason, 'stop');
    assert.equal(ok.content[0].text, 'ran claude in /srv/app');
    assert.equal(detectCalls, 0, 'remote turn skipped local detection');

    // 2. Populate local detection, then hit remote timeout and remote auth errors:
    //    neither should misclassify as "Install Claude Code" or invalidate local Mac detection!
    await cli.refresh({force: true, providerId: 'claude-code'});
    assert.equal(detectCalls, 1);

    nextError = {type: 'error', code: 'timeout', message: 'SSH connection timed out'};
    const timeoutErr = await cli.stream({id: 'sonnet', api: API, provider: 'claude-code'}, {messages: [{role: 'user', content: 'hi'}]}, {
      sessionId: 'ssh-err-1',
      auxProviderCli: remoteScope(),
    }, () => new TestStream()).result();
    assert.equal(timeoutErr.stopReason, 'error');
    assert.match(timeoutErr.errorMessage, /SSH connection timed out/);
    assert.doesNotMatch(timeoutErr.errorMessage, /Install Claude Code/);

    nextError = {type: 'error', code: 'auth', message: 'Not logged in on remote host', failure: {class: 'auth', retryable: false}};
    const authErr = await cli.stream({id: 'sonnet', api: API, provider: 'claude-code'}, {messages: [{role: 'user', content: 'hi'}]}, {
      sessionId: 'ssh-err-2',
      auxProviderCli: remoteScope(),
    }, () => new TestStream()).result();
    assert.equal(authErr.stopReason, 'error');
    assert.match(authErr.errorMessage, /Not logged in on remote host/);
    assert.doesNotMatch(authErr.errorMessage, /Run claude auth login/);

    // Local detection must still be fresh (cached, not invalidated to -Infinity)
    await cli.refresh({maxAge: 60_000, providerId: 'claude-code'});
    assert.equal(detectCalls, 1, 'remote errors did not invalidate local Mac detection cache');
  } finally {
    await cli.stop();
  }
});
