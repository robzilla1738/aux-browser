// Regression tests for Provider CLIs, Harnesses, Custom ACP Agents, Warm Pool Dashboard & Upstream Updates:
// 1. OpenCode persistent HTTP/SSE server mode (`opencode-server.mjs`) + automatic fallback to `opencode acp`
// 2. First-class `amp` (`amp-stream-json`) & `aider` (`aider-cli`) harnesses + hardened `gemini`/`copilot` ACP flags & auth diagnostics
// 3. Custom `local` ACP agents (`env`, explicit `model`, `fullAccessArgs`, `noToolsArgs`, `auth`, `updateCommand`) & ACP registry `env`
// 4. Warm Process Pool Dashboard (`models.providerCliPoolStatus`, `models.providerCliRecycleWarm`) with live RSS bytes
// 5. Upstream latest-version checks in `updates.ts` (npm / Homebrew / PyPI / GitHub Releases) + custom agent updates
import assert from 'node:assert/strict';
import http from 'node:http';
import {chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {after, test} from 'node:test';
import {fileURLToPath} from 'node:url';
import {startTestDaemon} from '../helpers.mjs';

const {providerById, parseAuthStatus} = await import(new URL('../../src/provider-cli/catalog.mjs', import.meta.url).href);
const {buildArgs, runTurn} = await import(new URL('../../src/provider-cli/drivers.mjs', import.meta.url).href);
const {PARSERS} = await import(new URL('../../src/provider-cli/stream.mjs', import.meta.url).href);
const {signedOut} = await import(new URL('../../src/provider-cli/turn.mjs', import.meta.url).href);
const {registryAgents} = await import(new URL('../../src/provider-cli/acp-registry.mjs', import.meta.url).href);
const {createLocalAgents} = await import(new URL('../../src/provider-cli/local-agents.mjs', import.meta.url).href);
const {API, createAuxProviderCli} = await import(new URL('../../src/provider-cli/aux-daemon.mjs', import.meta.url).href);
const {
  acquireOpenCodeServer, listOpenCodeServers, mapOpenCodeEvent,
  parseOpenCodeModelRef, recycleOpenCodeServers, runOpenCodeServer, stopAllOpenCodeServers,
} = await import(new URL('../../src/provider-cli/opencode-server.mjs', import.meta.url).href);
const {
  compareCliVersions, createUpdateProcedures, fetchUpstreamLatestVersion,
} = await import(new URL('../../src/namespaces/updates.ts', import.meta.url).href);

const scratch = mkdtempSync(path.join(tmpdir(), 'aux-clis-'));
const bin = path.join(scratch, 'bin');
const runs = path.join(scratch, 'runs');
mkdirSync(bin, {recursive: true});
mkdirSync(runs, {recursive: true});
after(async () => {
  await stopAllOpenCodeServers();
  rmSync(scratch, {recursive: true, force: true});
});

const fixture = fileURLToPath(new URL('./fixtures/fake-cli.mjs', import.meta.url));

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

test('OpenCode persistent server mode streams text, live shell progress, permissions, forms, steering, and recycles cleanly', async () => {
  assert.deepEqual(parseOpenCodeModelRef('anthropic/claude-sonnet-5', 'high'), {
    providerID: 'anthropic', id: 'claude-sonnet-5', variant: 'high',
  });
  assert.equal(parseOpenCodeModelRef('bare-model'), undefined);

  const sseStreams = new Set();
  const received = {authHeaders: [], mcpPut: null, sessionCreate: null, prompts: [], permReplies: [], formReplies: [], interrupted: false};
  const pushEvent = obj => {
    const line = `data: ${JSON.stringify(obj)}\n\n`;
    for (const res of sseStreams) res.write(line);
  };

  const httpServer = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    received.authHeaders.push(req.headers.authorization || '');
    if (req.headers.authorization !== 'Basic b3BlbmNvZGU6dGVzdHBhc3M=') {
      res.writeHead(401, {'Content-Type': 'application/json'});
      res.end(JSON.stringify({_tag: 'UnauthorizedError'}));
      return;
    }
    if (req.method === 'GET' && url.pathname === '/api/info') {
      res.writeHead(200, {'Content-Type': 'application/json'});
      res.end(JSON.stringify({version: '2.5.1'}));
      return;
    }
    if (req.method === 'GET' && url.pathname === '/api/event') {
      res.writeHead(200, {'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive'});
      res.write('data: {"type":"server.connected"}\n\n');
      sseStreams.add(res);
      req.on('close', () => sseStreams.delete(res));
      return;
    }
    let body = '';
    req.on('data', c => { body += c; });
    req.on('end', () => {
      const json = body.trim() ? JSON.parse(body) : {};
      if (req.method === 'PUT' && url.pathname === '/api/experimental/mcp/aux') {
        received.mcpPut = json;
        res.writeHead(200, {'Content-Type': 'application/json'});
        res.end(JSON.stringify({ok: true}));
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/session') {
        received.sessionCreate = json;
        res.writeHead(200, {'Content-Type': 'application/json'});
        res.end(JSON.stringify({data: {id: 'ses_oc_1'}}));
        return;
      }
      if (req.method === 'PUT' && url.pathname.includes('/instructions/entries/')) {
        res.writeHead(200, {'Content-Type': 'application/json'});
        res.end(JSON.stringify({ok: true}));
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/session/ses_oc_1/permission/perm_1/reply') {
        received.permReplies.push(json);
        res.writeHead(200, {'Content-Type': 'application/json'});
        res.end(JSON.stringify({ok: true}));
        pushEvent({type: 'session.tool.progress', data: {sessionID: 'ses_oc_1', callID: 't1', tool: 'shell', delta: 'line 1\n'}});
        pushEvent({type: 'session.tool.success', data: {sessionID: 'ses_oc_1', callID: 't1', tool: 'shell', output: 'line 1\n'}});
        pushEvent({type: 'session.form.create', data: {sessionID: 'ses_oc_1', id: 'form_1', fields: [{key: 'target', label: 'Target env'}]}});
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/session/ses_oc_1/form/form_1/reply') {
        received.formReplies.push(json);
        res.writeHead(200, {'Content-Type': 'application/json'});
        res.end(JSON.stringify({ok: true}));
        pushEvent({type: 'session.text.delta', data: {sessionID: 'ses_oc_1', messageID: 'msg_oc_2', delta: 'All done!'}});
        pushEvent({type: 'session.usage.recorded', data: {sessionID: 'ses_oc_1', input: 120, output: 45, contextUsed: 120, contextSize: 200000}});
        pushEvent({type: 'session.execution.succeeded', data: {sessionID: 'ses_oc_1'}});
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/session/ses_oc_1/prompt') {
        received.prompts.push(json);
        res.writeHead(200, {'Content-Type': 'application/json'});
        res.end(JSON.stringify({ok: true}));
        if (!json.delivery) {
          setTimeout(() => {
            pushEvent({type: 'session.reasoning.delta', data: {sessionID: 'ses_oc_1', messageID: 'msg_oc_1', delta: 'Thinking...'}});
            pushEvent({type: 'session.tool.called', data: {sessionID: 'ses_oc_1', callID: 't1', tool: 'shell', input: {command: 'ls'}}});
            pushEvent({type: 'session.permission.create', data: {sessionID: 'ses_oc_1', id: 'perm_1', action: 'shell', resource: 'ls'}});
          }, 10);
        }
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/session/ses_oc_1/interrupt') {
        received.interrupted = true;
        res.writeHead(200).end('{}');
        return;
      }
      res.writeHead(404).end('{}');
    });
  });

  await new Promise(resolve => httpServer.listen(0, '127.0.0.1', resolve));
  const {port} = httpServer.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  const authHeader = 'Basic b3BlbmNvZGU6dGVzdHBhc3M=';
  const listeners = new Map();
  const sseAbort = new AbortController();
  const sseDone = (async () => {
    const res = await fetch(`${baseUrl}/api/event`, {headers: {Authorization: authHeader, Accept: 'text/event-stream'}, signal: sseAbort.signal});
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buf = '';
    for (;;) {
      const {done, value} = await reader.read();
      if (done) break;
      buf += decoder.decode(value, {stream: true});
      for (let nl = buf.indexOf('\n'); nl >= 0; nl = buf.indexOf('\n')) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line.startsWith('data:')) continue;
        const mapped = mapOpenCodeEvent(JSON.parse(line.slice(5).trim()));
        for (const fn of listeners.get(mapped.sessionId) ?? []) fn(mapped);
      }
    }
  })().catch(() => {});

  const injectedServer = {
    pid: 99999,
    child: {pid: 99999, exitCode: null},
    activeTurns: new Set(),
    idleTimer: null,
    mcpStatus: 'none',
    touchIdle() {},
    async close() {},
    subscribe(sid, fn) {
      const set = listeners.get(sid) ?? new Set();
      set.add(fn);
      listeners.set(sid, set);
      return () => set.delete(fn);
    },
    async api(method, route, body) {
      const res = await fetch(`${baseUrl}${route}`, {
        method,
        headers: {Authorization: authHeader, Accept: 'application/json', ...(body !== undefined ? {'Content-Type': 'application/json'} : {})},
        ...(body !== undefined ? {body: JSON.stringify(body)} : {}),
      });
      return res.json();
    },
  };

  try {
    const fed = [];
    const ctx = {
      attempt: 1,
      current: {},
      ended: () => false,
      whenEnded: new Promise(() => {}),
      dispatch() {},
      feed(_attempt, evs) { fed.push(...evs); },
    };
    const handled = await runOpenCodeServer(
      providerById('opencode'),
      {
        cwd: scratch,
        prompt: 'List files',
        model: 'anthropic/claude-sonnet-5',
        effort: 'high',
        mcp: {url: 'http://127.0.0.1:21520/mcp/v1/t', token: 'tok'},
        approve: async () => ({allow: true, always: false}),
        ask: async () => ({answers: [{answer: 'staging'}]}),
      },
      ctx,
      {},
      {server: injectedServer},
    );
    assert.equal(handled, true);
    assert.equal(received.mcpPut?.config?.url, 'http://127.0.0.1:21520/mcp/v1/t');
    assert.deepEqual(received.sessionCreate?.model, {providerID: 'anthropic', id: 'claude-sonnet-5', variant: 'high'});
    assert.deepEqual(received.permReplies, [{decision: 'once'}]);
    assert.deepEqual(received.formReplies, [{answer: {target: 'staging'}}]);
    assert.equal(fed.some(e => e.type === 'reasoning' && e.delta === 'Thinking...'), true);
    assert.equal(fed.some(e => e.type === 'tool' && e.phase === 'progress' && e.outputDelta === 'line 1\n'), true);
    assert.equal(fed.some(e => e.type === 'text' && e.delta === 'All done!'), true);
    assert.equal(fed.some(e => e.type === 'usage' && e.input === 120 && e.output === 45), true);
    assert.equal(fed.some(e => e.type === 'native' && e.id === 'msg_oc_2'), true);
    assert.equal(fed.some(e => e.type === 'done' && e.reason === 'end'), true);
  } finally {
    sseAbort.abort();
    await sseDone;
    for (const s of sseStreams) s.end();
    await new Promise(resolve => httpServer.close(resolve));
  }
});

test('OpenCode server mode falls back to ACP when the binary does not implement serve', async () => {
  const fakeOc = path.join(bin, 'fake-opencode-acp-only');
  writeFileSync(fakeOc, `#!/bin/sh\nif [ "$1" = "serve" ]; then exit 1; fi\nexec "${process.execPath}" "${fixture}" opencode "$@"\n`, {mode: 0o755});
  chmodSync(fakeOc, 0o755);
  const srv = await acquireOpenCodeServer({file: fakeOc, env: {}, cwd: scratch, trusted: true});
  assert.equal(srv, null, 'non-serve opencode returns null so driver falls back to ACP');
});

test('OpenCode starts a local server, lists it in the pool and recycles it', async () => {
  const fixture = fileURLToPath(new URL('./fixtures/local-server.mjs', import.meta.url));
  const file = path.join(bin, 'fixture-opencode');
  writeFileSync(file, `#!/bin/sh\nexec "${process.execPath}" "${fixture}" "$@"\n`, {mode: 0o755});
  const server = await acquireOpenCodeServer({file, env: {}, cwd: scratch, trusted: false});
  assert.ok(server && server.pid > 0);
  const {pid} = server;
  assert.ok(listOpenCodeServers().some(s => s.pid === pid && s.driver === 'opencode-server'));
  assert.deepEqual(await recycleOpenCodeServers({pid}), [pid]);
  assert.equal(listOpenCodeServers().some(s => s.pid === pid), false);
});

test('First-class Amp & Aider harnesses stream turns cleanly, and Gemini/Copilot flags & auth diagnostics are hardened', async () => {
  // 1. Hardened Gemini & Copilot catalog flags + auth diagnostics
  const gemini = providerById('gemini');
  assert.deepEqual(gemini.acpArgs, ['--acp']);
  assert.deepEqual(gemini.fullAccess.acpArgs, ['--acp', '--approval-mode=yolo']);
  assert.deepEqual(gemini.noTools.acpArgs, ['--acp', '--approval-mode=plan']);
  assert.equal(gemini.plan, true);
  const copilot = providerById('copilot');
  assert.deepEqual(copilot.fullAccess.acpArgs, ['--acp', '--stdio', '--allow-all']);
  assert.deepEqual(copilot.noTools.acpArgs, ['--acp', '--stdio', '--available-tools=']);
  assert.equal(signedOut('GEMINI_API_KEY is not set. Please sign in with Google.'), true);
  assert.equal(signedOut('No Copilot entitlement found for this GitHub account.'), true);
  assert.equal(signedOut('AMP_API_KEY missing; run amp login'), true);
  assert.equal(signedOut('No API key found for model'), true);
  assert.deepEqual(parseAuthStatus('amp', {exitCode: 0, stdout: '', stderr: ''}), {state: 'ready', account: null});
  assert.deepEqual(parseAuthStatus('aider', {exitCode: 0, stdout: '', stderr: ''}), {state: 'ready', account: null});

  // 2. Amp CLI buildArgs & end-to-end streaming turn
  const ampBin = path.join(bin, 'amp');
  const ampLog = path.join(scratch, 'amp-args.json');
  writeFileSync(ampBin, `#!/usr/bin/env node
const fs = require('node:fs');
fs.writeFileSync(${JSON.stringify(ampLog)}, JSON.stringify(process.argv.slice(2)));
const send = o => process.stdout.write(JSON.stringify(o) + '\\n');
send({type: 'system', subtype: 'init', session_id: 'T-amp-123', tools: ['Bash']});
send({type: 'assistant', message: {id: 'm1', content: [{type: 'thinking', thinking: 'Checking repo'}, {type: 'tool_use', id: 'tu1', name: 'Read', input: {path: 'README.md'}}]}});
send({type: 'user', message: {content: [{type: 'tool_result', tool_use_id: 'tu1', content: '# Aux'}]}});
send({type: 'assistant', message: {id: 'm2', content: [{type: 'text', text: 'Done with Amp!'}], usage: {input_tokens: 80, output_tokens: 15}}});
send({type: 'result', subtype: 'success', is_error: false, session_id: 'T-amp-123', result: 'Done with Amp!'});
`, {mode: 0o755});
  chmodSync(ampBin, 0o755);

  const ampEvents = [];
  for await (const ev of runTurn({
    provider: 'amp',
    file: ampBin,
    prompt: 'Inspect README',
    cwd: scratch,
    runDir: path.join(runs, 'amp-1'),
    env: process.env,
    model: 'rush',
    access: 'full-access',
    resume: 'T-prev-1',
  })) ampEvents.push(ev);
  const ampArgs = JSON.parse(readFileSync(ampLog, 'utf8'));
  assert.deepEqual(ampArgs.slice(0, 3), ['threads', 'continue', 'T-prev-1']);
  assert.equal(ampArgs.includes('--dangerously-allow-all'), true);
  assert.equal(ampArgs.includes('--mode'), true);
  assert.equal(ampEvents.some(e => e.type === 'session' && e.id === 'T-amp-123'), true);
  assert.equal(ampEvents.some(e => e.type === 'reasoning' && e.delta === 'Checking repo'), true);
  assert.equal(ampEvents.some(e => e.type === 'tool' && e.phase === 'start' && e.name === 'Read'), true);
  assert.equal(ampEvents.some(e => e.type === 'tool' && e.phase === 'end' && e.output === '# Aux'), true);
  assert.equal(ampEvents.some(e => e.type === 'text' && e.delta === 'Done with Amp!'), true);
  assert.equal(ampEvents.some(e => e.type === 'done' && e.reason === 'end'), true);

  // 3. Aider CLI buildArgs (plan mode vs edit mode) & end-to-end plain-text streaming + token footer parsing
  const aiderPlanArgs = buildArgs('aider-cli', {prompt: 'Plan refactor', cwd: scratch, runDir: path.join(runs, 'aider-p'), plan: true, model: 'claude-sonnet-5'});
  assert.equal(aiderPlanArgs.args.includes('--chat-mode'), true);
  assert.equal(aiderPlanArgs.args.includes('--dry-run'), true);
  assert.equal(aiderPlanArgs.args.includes('--model'), true);

  const aiderBin = path.join(bin, 'aider');
  writeFileSync(aiderBin, `#!/usr/bin/env node
console.log('Aider v0.82.0');
console.log('Main model: claude-sonnet-5');
console.log('Refactored foo.ts cleanly.');
console.log('Tokens: 1.5k sent, 250 received. Cost: $0.02 message, $0.02 session.');
`, {mode: 0o755});
  chmodSync(aiderBin, 0o755);

  const aiderEvents = [];
  for await (const ev of runTurn({
    provider: 'aider',
    file: aiderBin,
    prompt: 'Refactor foo',
    cwd: scratch,
    runDir: path.join(runs, 'aider-1'),
    env: process.env,
    access: 'full-access',
  })) aiderEvents.push(ev);
  assert.equal(aiderEvents.some(e => e.type === 'text' && e.delta.includes('Refactored foo.ts cleanly.')), true);
  assert.equal(aiderEvents.some(e => e.type === 'usage' && e.input === 1500 && e.output === 250), true);
  assert.equal(aiderEvents.some(e => e.type === 'done' && e.reason === 'end'), true);
  assert.ok(PARSERS['amp-stream-json'] && PARSERS['aider-cli']);
});

test('ACP registry keeps agents with env, and custom local ACP agents support env, explicit model, flags, auth, and updateCommand', async () => {
  // 1. Registry entries with `env` are no longer skipped!
  const listed = registryAgents({
    agents: [
      {
        id: 'env-agent',
        name: 'Env Agent',
        version: '1.2.3',
        distribution: {
          npx: {package: '@example/agent@1.2.3', args: ['--acp'], env: {AGENT_MODE: 'acp', LOG_LEVEL: 'info'}},
        },
      },
      {
        id: 'bad-env-agent',
        name: 'Bad Env Agent',
        version: '1.0.0',
        distribution: {
          npx: {package: '@example/bad@1.0.0', args: ['--acp'], env: {'BAD-KEY!': '1'}},
        },
      },
    ],
  });
  assert.equal(listed.length, 1);
  assert.deepEqual(listed[0].env, {AGENT_MODE: 'acp', LOG_LEVEL: 'info'});

  // 2. Local agents store CRUD with custom env, model, fullAccessArgs, noToolsArgs, auth, updateCommand
  const storeFile = path.join(scratch, 'local-agents.json');
  const store = createLocalAgents(storeFile);
  const fakeAcp = path.join(bin, 'my-custom-acp');
  writeFileSync(fakeAcp, `#!/bin/sh\nexec "${process.execPath}" "${fixture}" gemini "$@"\n`, {mode: 0o755});
  chmodSync(fakeAcp, 0o755);

  const id = store.add({
    name: 'My ACP',
    file: fakeAcp,
    args: ['--acp'],
    env: {CUSTOM_FLAG: 'yes'},
    model: 'custom/pro-1',
    fullAccessArgs: ['--acp', '--yolo'],
    noToolsArgs: ['--acp', '--no-tools'],
    auth: 'oauth-personal',
    updateCommand: 'my-custom-acp upgrade',
  });
  const saved = store.find(id);
  assert.deepEqual(saved.env, {CUSTOM_FLAG: 'yes'});
  assert.equal(saved.model, 'custom/pro-1');
  assert.deepEqual(saved.fullAccessArgs, ['--acp', '--yolo']);
  assert.equal(saved.updateCommand, 'my-custom-acp upgrade');

  const updated = store.update(id, {model: 'custom/pro-2', env: {CUSTOM_FLAG: 'v2'}, noToolsArgs: null});
  assert.equal(updated.model, 'custom/pro-2');
  assert.deepEqual(updated.env, {CUSTOM_FLAG: 'v2'});
  assert.equal(updated.noToolsArgs, undefined);

  // 3. aux-daemon forwards custom agent's env, explicit model (NOT undefined!), fullAccessArgs, noToolsArgs, and auth
  const seenRequests = [];
  const cli = createAuxProviderCli({
    log: {warn() {}, info() {}},
    detect: async () => ({directories: [bin], providers: []}),
    answers: async () => true,
    run: async function* (request) {
      seenRequests.push(request);
      yield {type: 'session', id: 'local-s1'};
      yield {type: 'text', delta: 'ok'};
      yield {type: 'done', reason: 'end'};
    },
  });
  cli.start({runRoot: runs, localAgentsFile: path.join(scratch, 'daemon-local.json')});
  try {
    const added = await cli.addLocalAgent({
      name: 'Super ACP',
      command: `${fakeAcp} --acp`,
      env: {MY_AGENT_OPT: '42'},
      model: 'super/v3',
      fullAccessArgs: ['--acp', '--allow-all'],
      noToolsArgs: ['--acp', '--read-only'],
      auth: 'token-auth',
      updateCommand: 'super-acp update',
    });
    assert.equal(added.agents[0].model, 'super/v3');
    assert.deepEqual(added.agents[0].env, {MY_AGENT_OPT: '42'});

    await cli.stream(
      {id: added.id, api: API, provider: 'local-agent-cli'},
      {messages: [{role: 'user', content: 'hi', timestamp: 1}]},
      {sessionId: 'local-chat', auxProviderCli: {tools: () => [], emit() {}, access: () => 'full-access'}},
      () => new TestStream(),
    ).result();
    assert.equal(seenRequests[0].model, 'super/v3', 'custom local agent explicit model must be forwarded');
    assert.equal(seenRequests[0].env.MY_AGENT_OPT, '42', 'custom local agent env must be forwarded');
    assert.deepEqual(seenRequests[0].fullAccessArgs, ['--acp', '--allow-all']);
    assert.equal(seenRequests[0].acpAuth, 'token-auth');

    const edited = await cli.updateLocalAgent({id: added.id, model: 'super/v4', updateCommand: 'super-acp self-update'});
    assert.equal(edited.agent.model, 'super/v4');
    assert.equal(edited.agent.updateCommand, 'super-acp self-update');
  } finally {
    await cli.stop();
  }
});

test('Warm Process Pool Dashboard (`poolStatus` & `recycleWarm`) reports live PID/RSS and recycles warm processes via daemon tRPC', async () => {
  const fakeCodex = path.join(bin, 'codex');
  writeFileSync(fakeCodex, `#!/bin/sh\nexec "${process.execPath}" "${fixture}" codex "$@"\n`, {mode: 0o755});
  chmodSync(fakeCodex, 0o755);

  const cli = createAuxProviderCli({
    log: {warn() {}, info() {}},
    detect: async () => ({
      directories: [bin],
      providers: [{id: 'codex', state: 'ready', path: fakeCodex, version: '0.169.0', models: [{id: 'gpt-5', name: 'GPT-5'}]}],
    }),
    env: () => ({...process.env, FAKE_CLI_MODE: 'ready'}),
  });
  cli.start({runRoot: runs});
  try {
    await cli.refresh();
    await cli.stream(
      {id: 'gpt-5', api: API, provider: 'openai-codex'},
      {messages: [{role: 'user', content: 'hello warm pool', timestamp: Date.now()}]},
      {sessionId: 'warm-pool-chat', auxProviderCli: {tools: () => [], emit() {}, access: () => 'full-access'}},
      () => new TestStream(),
    ).result();

    const status = await cli.poolStatus();
    assert.equal(status.summary.total, 1);
    assert.equal(status.summary.idle, 1);
    const proc = status.processes[0];
    assert.equal(proc.provider, 'openai-codex');
    assert.equal(proc.driver, 'codex-app-server');
    assert.equal(proc.sessionId, 'warm-pool-chat');
    assert.equal(proc.state, 'idle');
    assert.ok(proc.pid > 0);
    assert.ok(proc.rssBytes === null || proc.rssBytes > 0);

    const rec = await cli.recycleWarm({provider: 'openai-codex'});
    assert.equal(rec.recycled, 1);
    assert.deepEqual(rec.pids, [proc.pid]);
    const afterRecycle = await cli.poolStatus();
    assert.equal(afterRecycle.summary.total, 0);
  } finally {
    await cli.stop();
  }

  // Also verify tRPC endpoints through a real test daemon.
  const server = await startTestDaemon();
  try {
    const api = await server.running.api();
    const caller = api.core.createCallerFactory(api.router)({honoCtx: undefined, clientKind: undefined});
    const A = {accountId: 0};
    const pool = await caller.models.providerCliPoolStatus(A);
    assert.deepEqual(pool.processes, []);
    assert.deepEqual(pool.summary, {total: 0, busy: 0, idle: 0, totalRssBytes: 0});
    const rec = await caller.models.providerCliRecycleWarm({...A, all: true});
    assert.deepEqual(rec, {recycled: 0, pids: []});
  } finally {
    await server.close();
  }
});

test('Upstream version checks parse npm/Homebrew/PyPI/GitHub and surface updateAvailable + custom local agent updates in updates.status', async () => {
  assert.equal(compareCliVersions('0.169.0', '0.175.0'), -1);
  assert.equal(compareCliVersions('2026.10.22', '2026.10.22'), 0);
  assert.equal(compareCliVersions('2.5.1', '2.4.0'), 1);
  assert.equal(compareCliVersions('invalid', '1.0.0'), null);

  const mockFetch = async url => {
    const u = String(url);
    const ok = obj => ({ok: true, json: async () => obj});
    if (u.includes('registry.npmjs.org/%40openai%2Fcodex')) return ok({version: '0.180.0'});
    if (u.includes('formulae.brew.sh/api/cask/cursor-cli')) return ok({version: '2026.12.01'});
    if (u.includes('pypi.org/pypi/aider-chat')) return ok({info: {version: '0.85.0'}});
    if (u.includes('api.github.com/repos/fx-ai/fx')) return ok({tag_name: 'v0.2.0'});
    throw new Error('offline');
  };
  assert.equal((await fetchUpstreamLatestVersion('codex', 'npm', mockFetch))?.version, '0.180.0');
  assert.equal((await fetchUpstreamLatestVersion('cursor', 'homebrew', mockFetch))?.source, 'homebrew');
  assert.equal((await fetchUpstreamLatestVersion('aider', 'vendor', mockFetch))?.source, 'pypi');
  assert.equal((await fetchUpstreamLatestVersion('fx', 'vendor', mockFetch))?.version, '0.2.0');
  assert.equal(await fetchUpstreamLatestVersion('codex', 'npm', async () => { throw new Error('offline'); }), null);

  // Wire into createUpdateProcedures and check updates.status output
  const procedures = createUpdateProcedures(
    {
      accountProcedure: {
        input() { return this; },
        query(fn) { return fn; },
        mutation(fn) { return fn; },
      },
    },
    {
      config: {version: '1.0.0'},
      bridge: {listConnectedProfiles: () => []},
      bus: {emit: async () => {}},
      data: {paths: {accountRoot: () => scratch}},
      boundary: {sync: fn => fn(), noteUntracked() {}},
      logger: {warn() {}},
    },
    async () => ({
      directories: ['/usr/bin'],
      providers: [
        {id: 'codex', state: 'ready', path: '/usr/local/bin/codex', version: '0.169.0', compatibility: {status: 'supported', tested: '0.169.0'}},
      ],
    }),
    {
      fetchLatest: async id => id === 'codex' ? {version: '0.190.0', source: 'npm', checkedAt: 1700000000000} : null,
      localAgents: async () => [{id: 'agent-custom1', name: 'My Custom ACP', command: '/bin/custom --acp', updateCommand: 'custom update'}],
    },
  );

  const status = await procedures.status({ctx: {accountId: 0}, input: {refresh: true}});
  const codexRow = status.clis.find(c => c.id === 'codex');
  assert.equal(codexRow.latestVersion, '0.190.0');
  assert.equal(codexRow.latestSource, 'npm');
  assert.equal(codexRow.updateAvailable, true);
  assert.equal(codexRow.needsUpdate, false);
  assert.equal(status.summary.outdatedCliCount, 1);

  const customRow = status.clis.find(c => c.id === 'agent-custom1');
  assert.equal(customRow.product, 'My Custom ACP');
  assert.equal(customRow.updateCommand, 'custom update');
});
