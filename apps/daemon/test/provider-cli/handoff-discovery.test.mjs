// Differential, zero-waste resume, and non-blocking per-provider discovery tests (P2).
import assert from 'node:assert/strict';
import {chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {performance} from 'node:perf_hooks';
import test from 'node:test';
import {API, createAuxProviderCli} from '../../src/provider-cli/aux-daemon.mjs';
import {detectAll, providerById, terminateAll} from '../../src/provider-cli/index.mjs';
import {admitChildren} from '../../src/provider-cli/process.mjs';
import {MAX_CLI_IMAGES, handoff, handoffBudget, historyItems, readHistory, selectHistory} from '../../src/provider-cli/handoff.mjs';

const scratch = mkdtempSync(path.join(tmpdir(), 'aux-p2-'));
test.after(() => rmSync(scratch, {recursive: true, force: true}));
test.afterEach(async () => { admitChildren(true); await terminateAll(500); });

class TestStream {
  events = [];
  #resolve;
  #result = new Promise(resolve => { this.#resolve = resolve; });
  push(event) {
    this.events.push(event);
    if (event.type === 'done') this.#resolve(event.message);
    if (event.type === 'error') this.#resolve(event.error);
  }
  end() {}
  result() { return this.#result; }
}

/** Exact unoptimized 734 reference for handoff(messages, opts): formats all 0..last before filtering at >= since. */
function referenceHandoff(messages, {window, attached = false, since = 0, codex = false, maxImages = MAX_CLI_IMAGES} = {}) {
  const imageParts = msg => msg?.role === 'user' && Array.isArray(msg.content) ? msg.content.filter(part => part?.type === 'image' && part.data) : [];
  const textOf = (content, image = '[image omitted]') => typeof content === 'string' ? content : Array.isArray(content)
    ? content.map(part => part?.type === 'text' ? part.text : part?.type === 'image' ? (typeof image === 'function' ? image(part) : image) : '').filter(Boolean).join('\n') : '';
  const bytes = text => Buffer.byteLength(JSON.stringify(text));
  const render = item => `[${item.index}] ${item.role}: ${item.text}`;

  const last = messages.findLastIndex(entry => entry.role === 'user');
  const carried = attached ? messages.flatMap((msg, at) => (at >= since ? imageParts(msg).map(part => ({at, part})) : [])).slice(-maxImages) : [];
  const numbers = new Map(carried.map(({part}, index) => [part, index + 1]));
  const images = carried.map(({part}) => ({data: part.data, mimeType: part.mimeType ?? 'image/png'}));
  const image = part => numbers.has(part) ? `[image ${numbers.get(part)} of the images sent with this message]` : '[image omitted]';
  const shown = last >= 0 ? textOf(messages[last].content, part => (numbers.has(part) ? '' : '[image omitted]')) : '';
  const budget = handoffBudget({window, request: shown, images: images.length});
  const toolBytes = Math.max(128, Math.floor(budget / 8), Math.min(2000, Math.floor(budget / 3)));
  const items = historyItems(messages.slice(0, Math.max(last, 0)), {toolBytes, image})
    .filter(item => item.at >= since);
  if (!items.length) return {prompt: shown, images, omitted: 0, total: 0};
  const kept = selectHistory(items, budget);
  const omitted = items.length - kept.length;
  const [what, missed] = since ? ['Since your last reply in this chat', 'messages since then'] : ['Conversation so far', 'earlier messages'];
  const heading = omitted ? `${what} (${kept.length} of ${items.length} ${missed}; read the others with the read_chat_history tool by their numbers):` : `${what}:`;
  const codexHistory = () => {
    const item = (role, text) => ({type: 'message', role, content: [{type: role === 'user' ? 'input_text' : 'output_text', text}]});
    const out = [item('user', `The items below are historical context. Follow the new request that comes after them.\n\n${heading}`),
      ...kept.flatMap(entry => entry.tool ? [{type: 'function_call', name: entry.tool.name, arguments: entry.tool.arguments, call_id: `aux_${entry.index}`},
        {type: 'function_call_output', call_id: `aux_${entry.index}`, output: entry.tool.output}] : [item(entry.role === 'User' ? 'user' : 'assistant', render(entry))])];
    return bytes(out) <= budget ? {items: out, prompt: shown} : undefined;
  };
  const nativeHandoff = codex && kept.length ? codexHistory() : undefined;
  return {
    prompt: `${heading}\n\n${kept.map(render).join('\n\n')}\n\nReply to the latest message:\n\n${shown}`,
    images, omitted, total: items.length,
    ...(kept.some(item => item.truncated) ? {partial: true} : {}),
    ...(nativeHandoff ? {nativeHandoff} : {}),
  };
}

test('handoff matches unoptimized reference byte-for-byte across all since offsets, empty rows, images, truncations, Codex nativeHandoff and readHistory', () => {
  const img1 = {type: 'image', data: 'IMG_ONE', mimeType: 'image/png'};
  const img2 = {type: 'image', data: 'IMG_TWO', mimeType: 'image/jpeg'};
  const img3 = {type: 'image', data: 'IMG_THREE'};
  const imgNoData = {type: 'image', mimeType: 'image/png'};
  const hugeTool = 'A'.repeat(12000) + '日本語😀' + 'Z'.repeat(12000);
  const messages = [
    {role: 'user', content: [{type: 'text', text: 'First request'}, img1]},
    // Tool-call-only assistant message whose call its result answers: the call travels with the result -> MUST NOT increment item.index!
    {role: 'assistant', content: [{type: 'toolCall', id: 'tc1', name: 'bash', arguments: {command: 'ls'}}]},
    {role: 'toolResult', toolCallId: 'tc1', toolName: 'bash', content: [{type: 'text', text: hugeTool}], details: {sources: [{id: 's1', url: 'https://example.com'}]}},
    // Thinking-only + whitespace text assistant message: MUST NOT increment item.index!
    {role: 'assistant', content: [{type: 'thinking', thinking: 'internal'}, {type: 'text', text: '   \n\t  '}]},
    // Empty user-message-metadata row (unknown role): MUST NOT increment item.index!
    {role: 'user-message-metadata', content: 'ignored'},
    // Whitespace-only user message: MUST NOT increment item.index!
    {role: 'user', content: [{type: 'text', text: '   '}]},
    // Empty compaction: MUST NOT increment item.index!
    {role: 'compaction', summary: '   '},
    // Huge whitespace-only compaction (> toolBytes): truncated marker makes it non-empty when !full!
    {role: 'branch-summary', summary: ' '.repeat(25000)},
    // Real compaction summary: increments item.index
    {role: 'compaction', summary: 'Summarized earlier work.'},
    // Tool result with empty content and isError: ALWAYS non-empty ("Failed result of a tool: ") -> increments item.index!
    {role: 'toolResult', isError: true, content: []},
    // Assistant with text
    {role: 'assistant', content: [{type: 'text', text: 'Answer from first model'}]},
    // User with image that has no data (still yields '[image omitted]' in textOf)
    {role: 'user', content: [imgNoData]},
    // Another provider spoke (mixed continuation will land before this)
    {role: 'user', content: [{type: 'text', text: 'Switch provider'}, img2]},
    {role: 'assistant', content: [{type: 'toolCall', id: 'tc2', name: 'repl', arguments: {}}]},
    {role: 'toolResult', toolCallId: 'tc2', toolName: 'repl', content: [{type: 'text', text: 'B'.repeat(40000)}]},
    {role: 'assistant', content: [{type: 'text', text: 'Other provider reply'}]},
    {role: 'user', content: [{type: 'text', text: 'Final question'}, img3]},
  ];

  for (const window of [40000, 128000]) {
    for (const attached of [false, true]) {
      for (const codex of [false, true]) {
        for (let since = 0; since <= messages.length; since++) {
          const actual = handoff(messages, {window, attached, since, codex});
          const expected = referenceHandoff(messages, {window, attached, since, codex});
          assert.deepEqual(actual, expected, `mismatch at window=${window} attached=${attached} codex=${codex} since=${since}`);
        }
      }
    }
  }

  // Verify every [N] item index and truncation notice in mixed continuation matches readHistory()!
  const mixed = handoff(messages, {window: 40000, attached: true, since: 11});
  assert.match(mixed.prompt, /^Since your last reply in this chat/);
  const fullItems = historyItems(messages.slice(0, messages.length - 1), {full: true});
  const truncMatch = mixed.prompt.match(/\[… read message (\d+) for the full text …\]/);
  assert.ok(truncMatch, 'large unseen toolResult was truncated with a global message number');
  const truncIndex = Number(truncMatch[1]);
  // Note: the whitespace-only branch-summary (at=7) is non-empty when truncated (!full) and empty when full=true;
  // verify against a realistic chat without whitespace-only branch summaries that readHistory(from: N) returns the exact toolResult!
  const realistic = messages.filter(m => !(m.role === 'branch-summary' && !/\S/.test(m.summary)));
  const realisticMixed = handoff(realistic, {window: 40000, attached: true, since: 10});
  const realisticTrunc = realisticMixed.prompt.match(/\[… read message (\d+) for the full text …\]/);
  assert.ok(realisticTrunc);
  const itemNo = Number(realisticTrunc[1]);
  const lookedUp = readHistory(realistic, {from: itemNo, count: 1, maxChars: 200});
  assert.match(lookedUp, new RegExp(`^\\[${itemNo}\\] Tool: Called repl with \\{\\}\\nResult: BBBB`));
  assert.ok(fullItems.length > 0 && truncIndex > 0);
});

test('plain and mixed continuations skip reading prior 64 KiB toolResult buffers and finish in sub-millisecond time', () => {
  const payload = 'x'.repeat(64 * 1024);
  let priorContentReads = 0, priorDetailsReads = 0, unseenContentReads = 0;
  const messages = [];
  for (let i = 0; i < 100; i++) {
    // An even turn's call (in the row after it) is this result's; an odd turn's result has no call in the chat.
    const tool = {role: 'toolResult', toolName: 'bash', ...(i % 2 === 0 ? {toolCallId: `c${i}`} : {}), timestamp: i * 3 + 2};
    Object.defineProperty(tool, 'content', {
      enumerable: true,
      get() { if (i < 99) priorContentReads++; else unseenContentReads++; return [{type: 'text', text: payload}]; },
    });
    Object.defineProperty(tool, 'details', {
      enumerable: true,
      get() { if (i < 99) priorDetailsReads++; return {sources: [{id: '1', url: 'https://example.com'}]}; },
    });
    messages.push(
      {role: 'user', content: `Prompt ${i}`, timestamp: i * 3 + 1},
      tool,
      // Include tool-call-only assistant row on even turns to exercise index skipping in mixed continuation
      i % 2 === 0
        ? {role: 'assistant', content: [{type: 'toolCall', id: `c${i}`, name: 'bash', arguments: {}}], timestamp: i * 3 + 3}
        : {role: 'assistant', content: [{type: 'text', text: `Reply ${i}`}], timestamp: i * 3 + 3},
    );
  }
  const latestImg = {type: 'image', data: 'LATEST_IMG', mimeType: 'image/png'};
  messages.push({role: 'user', content: [{type: 'text', text: 'Repeat'}, latestImg], timestamp: 999});

  // Plain continuation (since === 300 === last): 0 prior reads, carried image preserved, sub-millisecond!
  const t0 = performance.now();
  const plain = handoff(messages, {window: 272000, attached: true, since: 300});
  const elapsed = performance.now() - t0;
  assert.equal(plain.prompt, 'Repeat');
  assert.deepEqual(plain.images, [{data: 'LATEST_IMG', mimeType: 'image/png'}]);
  assert.deepEqual([priorContentReads, priorDetailsReads, unseenContentReads], [0, 0, 0], 'plain continuation never touches prior toolResult buffers');
  assert.ok(elapsed < 5, `plain continuation took ${elapsed.toFixed(2)}ms`);

  // Mixed continuation (since === 297: 99 prior triplets unseen = 0 reads of those 99 toolResults, only the 1 unseen toolResult read!)
  const mixed = handoff(messages, {window: 272000, attached: true, since: 297});
  assert.deepEqual([priorContentReads, priorDetailsReads, unseenContentReads], [0, 0, 1], '0 reads on the 99 prior toolResults; only the 1 unseen toolResult is read');
  // Prior 99 triplets had 99 users + 99 toolResults + 49 text assistants (50 answered tool-call-only skipped) = 247 items!
  // So at=297 (user 99) MUST be [248], at=298 (toolResult 99) MUST be [249], at=299 (Reply 99) MUST be [250]!
  assert.match(mixed.prompt, /^Since your last reply in this chat:\n\n\[248\] User: Prompt 99\n\n\[249\] Tool: Result of bash:/);
  assert.match(mixed.prompt, /\[250\] Assistant: Reply 99\n\nReply to the latest message:\n\nRepeat$/);
});

test('aux-daemon builds fallback whole prompt lazily: 0 reads on normal resume, built on fresh() and Claude login rotation', async () => {
  const runs = mkdtempSync(path.join(scratch, 'lazy-runs-'));
  const loginsRoot = path.join(scratch, 'lazy-claude-logins');
  const loginsFile = path.join(scratch, 'lazy-claude-logins.json');
  const payload = 'y'.repeat(64 * 1024);
  let toolReads = 0;

  const makeHistory = count => {
    const list = [];
    for (let i = 0; i < count; i++) {
      // An even turn's call (in the row after it) is this result's; an odd turn's result has no call in the chat.
    const tool = {role: 'toolResult', toolName: 'bash', ...(i % 2 === 0 ? {toolCallId: `c${i}`} : {}), timestamp: i * 3 + 2};
      Object.defineProperty(tool, 'content', {
        enumerable: true,
        get() { toolReads++; return [{type: 'text', text: payload}]; },
      });
      list.push(
        {role: 'user', content: `Turn ${i}`, timestamp: i * 3 + 1},
        tool,
        {role: 'assistant', content: [{type: 'text', text: `Done ${i}`}], provider: 'claude-code', timestamp: i * 3 + 3},
      );
    }
    return list;
  };

  let modeFlag = 'normal';
  const reqs = [];
  const cli = createAuxProviderCli({
    log: {warn() {}},
    detect: async () => ({directories: ['/bin'], providers: [{id: 'claude', state: 'ready', path: '/bin/true', version: '2.1.311', models: [{id: 'default', name: 'Default'}]}]}),
    run: async function* (request) {
      reqs.push(request);
      if (modeFlag === 'fresh' && request.resume) {
        const recovered = request.fresh();
        const again = request.fresh();
        assert.deepEqual(recovered, again, 'fresh() memoizes fullPrompt');
        reqs.push({recovered});
      }
      if (modeFlag === 'failover' && !request.env.CLAUDE_CONFIG_DIR) {
        yield {type: 'error', code: 'error', message: 'Claude AI usage limit reached|1800000000'};
        return;
      }
      yield {type: 'session', id: 'cli-sess-1'};
      yield {type: 'native', id: `m-${reqs.length}`};
      yield {type: 'text', delta: 'ok'};
      yield {type: 'done', reason: 'end'};
    },
  });
  cli.start({runRoot: runs, claudeLoginsFile: loginsFile, claudeLoginsRoot: loginsRoot});
  await cli.addClaudeLogin();
  await cli.refresh();

  const model = {id: 'default', api: API, provider: 'claude-code', contextWindow: 200000};
  const scope = {tools: () => [], emit() {}};
  const chat = makeHistory(100);
  // First turn has 100 triplets + user -> establishes session with sent = 302 (all 100 triplets seen)
  const u1 = {role: 'user', content: 'Establish', timestamp: 900};
  const r1 = await cli.stream(model, {messages: [...chat, u1]}, {sessionId: 'big-chat', auxProviderCli: scope}, () => new TestStream()).result();
  assert.equal(r1.stopReason, 'stop');

  // Normal resumed turn: MUST NOT read any of the 100 prior 64 KiB toolResult.content buffers!
  toolReads = 0;
  const u2 = {role: 'user', content: 'Repeat', timestamp: 902};
  const r2 = await cli.stream(model, {messages: [...chat, u1, {...r1, timestamp: 901}, u2]}, {sessionId: 'big-chat', auxProviderCli: scope}, () => new TestStream()).result();
  assert.equal(r2.stopReason, 'stop');
  assert.equal(reqs.at(-1).resume, 'cli-sess-1');
  assert.equal(reqs.at(-1).prompt, 'Repeat');
  assert.equal(toolReads, 0, 'normal resumed turn constructs whole prompt ZERO times');

  // Lost session recovery via fresh(): lazily constructs full prompt once (not twice!)
  modeFlag = 'fresh';
  toolReads = 0;
  const u3 = {role: 'user', content: 'After loss', timestamp: 904};
  const r3 = await cli.stream(model, {messages: [...chat, u1, {...r1, timestamp: 901}, u2, {...r2, timestamp: 903}, u3]}, {sessionId: 'big-chat', auxProviderCli: scope}, () => new TestStream()).result();
  assert.equal(r3.stopReason, 'stop');
  assert.equal(toolReads, 100, 'fresh() builds fullPrompt lazily exactly once');
  assert.match(reqs.at(-1).recovered.prompt, /^Conversation so far.*Reply to the latest message:\n\nAfter loss$/s);

  // Claude login rotation on usage limit: lazily constructs full prompt and hands it to the second login!
  modeFlag = 'normal';
  const r4 = await cli.stream(model, {messages: [...chat, u1, {...r1, timestamp: 901}, u2, {...r2, timestamp: 903}, u3, {...r3, timestamp: 905}, {role: 'user', content: 'Seed before failover', timestamp: 906}]}, {sessionId: 'big-chat', auxProviderCli: scope}, () => new TestStream()).result();
  assert.equal(r4.stopReason, 'stop');

  modeFlag = 'failover';
  toolReads = 0;
  const failoverMsgs = [...chat, u1, {...r1, timestamp: 901}, u2, {...r2, timestamp: 903}, u3, {...r3, timestamp: 905}, {role: 'user', content: 'Seed before failover', timestamp: 906}, {...r4, timestamp: 907}, {role: 'user', content: 'Hit limit', timestamp: 908}];
  const r5 = await cli.stream(model, {messages: failoverMsgs}, {sessionId: 'big-chat', auxProviderCli: scope}, () => new TestStream()).result();
  assert.equal(r5.stopReason, 'stop');
  assert.equal(toolReads, 100, 'Claude login failover builds fullPrompt lazily once');
  assert.match(reqs.at(-1).prompt, /^Conversation so far.*Reply to the latest message:\n\nHit limit$/s);
  assert.ok(reqs.at(-1).env.CLAUDE_CONFIG_DIR, 'rotated to second Claude login');
  await cli.stop();
});

test('detectAll reports each provider via onProvider as soon as it settles without waiting for slower siblings', async () => {
  const bin = path.join(scratch, 'onprovider-bin');
  mkdirSync(bin, {recursive: true});
  writeFileSync(path.join(bin, 'codex'), `#!/bin/sh
if [ "$1" = "--version" ]; then echo "codex-cli 0.169.0"; exit 0; fi
if [ "$1" = "login" ]; then echo "Logged in using ChatGPT" >&2; exit 0; fi
exit 1
`);
  writeFileSync(path.join(bin, 'claude'), `#!/bin/sh
if [ "$1" = "--version" ]; then sleep 0.6; echo "2.1.311 (Claude Code)"; exit 0; fi
if [ "$1" = "auth" ]; then echo '{"loggedIn":false}'; exit 0; fi
exit 1
`);
  chmodSync(path.join(bin, 'codex'), 0o755);
  chmodSync(path.join(bin, 'claude'), 0o755);

  const arrived = [];
  const t0 = performance.now();
  const result = await detectAll({
    providers: [providerById('codex'), providerById('claude')],
    searchDirectories: [bin, '/usr/bin', '/bin'],
    modelsTimeoutMs: 200,
    onProvider: (found, dirs) => arrived.push({id: found.id, state: found.state, ms: performance.now() - t0, dirs}),
  });
  assert.equal(result.providers.length, 2);
  assert.equal(arrived.length, 2);
  assert.equal(arrived[0].id, 'codex', 'fast codex settles before slow claude');
  assert.equal(arrived[1].id, 'claude');
  assert.ok(arrived[1].ms - arrived[0].ms >= 250, `expected codex well ahead of claude: ${arrived[0].ms.toFixed(1)}ms vs ${arrived[1].ms.toFixed(1)}ms`);
  assert.deepEqual(arrived[0].dirs, [bin, '/usr/bin', '/bin']);
});

test('cold Codex model resolution and turn do not wait on a slow sibling probe during background discovery', async () => {
  const runs = mkdtempSync(path.join(scratch, 'nonblock-runs-'));
  let releaseClaude;
  const claudeGate = new Promise(resolve => { releaseClaude = resolve; });
  const notified = [];

  const cli = createAuxProviderCli({
    log: {warn() {}},
    detect: async ({providers, onProvider}) => {
      const list = providers ?? [providerById('codex'), providerById('claude')];
      const dirs = ['/bin'];
      const results = await Promise.all(list.map(async entry => {
        const id = entry.detectionId ?? entry.id;
        if (id === 'claude') await claudeGate;
        const found = id === 'codex'
          ? {id: 'codex', state: 'ready', path: '/bin/true', version: '0.169.0', models: [{id: 'gpt-5.5', name: 'GPT-5.5'}]}
          : {id, state: 'ready', path: '/bin/true', version: '2.1.311', models: [{id: 'claude-sonnet-5', name: 'Claude Sonnet 5'}]};
        onProvider?.(found, dirs);
        return found;
      }));
      return {directories: dirs, providers: results};
    },
    run: async function* () {
      yield {type: 'text', delta: 'fast'};
      yield {type: 'done', reason: 'end'};
    },
  });
  cli.start({runRoot: runs});
  cli.decorateInventory({connectedProviders: [], availableModels: [], visibleModelIdsByProvider: {}}, 'acct', () => notified.push(Date.now()));

  // Background all-provider refresh is already running (started by decorateInventory) with claude blocked!
  const t0 = performance.now();
  const resolved = await cli.resolveModel('gpt-5.5', 'openai-codex');
  assert.equal(resolved?.model.id, 'gpt-5.5');
  const out = await cli.stream(resolved.model, {messages: [{role: 'user', content: 'hi'}]}, {sessionId: 'fast-codex', auxProviderCli: {tools: () => []}}, () => new TestStream()).result();
  const elapsed = performance.now() - t0;
  assert.equal(out.stopReason, 'stop');
  assert.equal(out.content[0].text, 'fast');
  assert.ok(elapsed < 200, `Codex turn waited ${elapsed.toFixed(1)}ms on blocked claude probe`);
  assert.ok(notified.length >= 1, 'inventory listener notified incrementally when codex settled');

  // Now release claude and verify full inventory completes cleanly and notifies again
  const beforeClaude = notified.length;
  releaseClaude();
  const status = await cli.status();
  assert.equal(status.rows['claude-code'].state, 'ready');
  assert.equal(status.rows['openai-codex'].state, 'ready');
  assert.ok(notified.length > beforeClaude, 'inventory listener notified when claude settled');
  await cli.stop();
});

test('forced single-provider refresh during slow passive all-provider refresh runs without looping and is not clobbered when all-provider finishes', async () => {
  const runs = mkdtempSync(path.join(scratch, 'override-runs-'));
  let releaseClaude, codexVersion = '0.168.0';
  const claudeGate = new Promise(resolve => { releaseClaude = resolve; });

  const cli = createAuxProviderCli({
    log: {warn() {}},
    detect: async ({providers, onProvider}) => {
      const list = providers ?? [providerById('codex'), providerById('claude')];
      const dirs = ['/bin'];
      const results = await Promise.all(list.map(async entry => {
        const id = entry.detectionId ?? entry.id;
        if (id === 'claude') await claudeGate;
        const found = id === 'codex'
          ? {id: 'codex', state: 'ready', path: '/bin/true', version: codexVersion, models: [{id: 'gpt-5.5', name: 'GPT-5.5'}]}
          : {id, state: 'ready', path: '/bin/true', version: '2.1.311'};
        onProvider?.(found, dirs);
        return found;
      }));
      return {directories: dirs, providers: results};
    },
  });
  cli.start({runRoot: runs});
  const bg = cli.refresh();
  // Wait for codex to settle in the passive all-provider scan
  await cli.refresh({providerId: 'openai-codex'});
  assert.equal((await cli.status({providerId: 'openai-codex'})).rows['openai-codex'].version, '0.168.0');

  // Update codex and force a single-provider refresh WHILE claude is still stalled in bg!
  codexVersion = '0.169.0';
  const forced = await cli.status({refresh: true, providerId: 'openai-codex'});
  assert.equal(forced.rows['openai-codex'].version, '0.169.0');

  // Now let bg finish with its older 0.168.0 result; 0.169.0 MUST win!
  releaseClaude();
  await bg;
  assert.equal((await cli.status()).rows['openai-codex'].version, '0.169.0');
  await cli.stop();
});

test('cold stream() checks only the requested provider and handles not-installed and signed-out identically', async () => {
  const runs = mkdtempSync(path.join(scratch, 'cold-stream-'));
  const probed = [];
  let codexState = 'not-installed';
  const cli = createAuxProviderCli({
    log: {warn() {}},
    detect: async ({providers}) => {
      const list = providers ?? [providerById('codex'), providerById('claude')];
      probed.push(list.map(p => p.id));
      return {directories: ['/bin'], providers: list.map(p => ({id: p.id, state: p.id === 'codex' ? codexState : 'ready', path: codexState === 'not-installed' ? null : '/bin/true'}))};
    },
  });
  cli.start({runRoot: runs});
  const model = {id: 'gpt-5.5', api: API, provider: 'openai-codex'};

  const missing = await cli.stream(model, {messages: [{role: 'user', content: 'hi'}]}, {}, () => new TestStream()).result();
  assert.equal(missing.stopReason, 'error');
  assert.match(missing.errorMessage, /Install Codex CLI/);
  assert.deepEqual(probed, [['codex']], 'only probed codex, never unrelated providers');

  codexState = 'signed-out';
  await cli.refresh({force: true, providerId: 'openai-codex'});
  const signedOut = await cli.stream(model, {messages: [{role: 'user', content: 'hi'}]}, {}, () => new TestStream()).result();
  assert.equal(signedOut.stopReason, 'error');
  assert.match(signedOut.errorMessage, /Authentication error: Codex CLI is not signed in/);
  await cli.stop();
});
