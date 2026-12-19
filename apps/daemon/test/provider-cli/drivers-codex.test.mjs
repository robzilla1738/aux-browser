import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {lstatSync, mkdirSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {Readable} from 'node:stream';
import {after, test} from 'node:test';
import {API, createAuxProviderCli} from '../../src/provider-cli/aux-daemon.mjs';
import {createCodexLogins} from '../../src/provider-cli/codex-logins.mjs';
import {cursorSdkModelSelection, cursorSdkUsage} from '../../src/provider-cli/cursor-sdk.mjs';
import {grokLastPromptIndex} from '../../src/provider-cli/acp-native.mjs';
import {extensionFailure} from '../../src/provider-cli/pi.mjs';
import {PI_EXTENSION_SOURCE} from '../../src/provider-cli/pi-extension.mjs';

const scratch = mkdtempSync(path.join(tmpdir(), 'aux-drivers-'));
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

test('Pi extensionFailure waits for Pi itself: its first output, its exit with all it wrote, or a spawn error; and pi-extension watches notifications/tools/list_changed', async () => {
  const child = () => Object.assign(new EventEmitter(), {exitCode: null, signalCode: null, stdout: new Readable({read() {}}), stderr: new Readable({read() {}})});
  const pending = promise => Promise.race([promise, new Promise(resolve => setTimeout(resolve, 50, 'pending'))]);

  // 1. However slow a start is, a silent Pi is still starting; its first output says it is up.
  const slow = child();
  const up = extensionFailure(slow);
  assert.equal(await pending(up), 'pending');
  slow.stdout.push('{"type":"response"}\n');
  assert.deepEqual(await up, {failed: null, stderr: ''});

  // 2. An exit before its stderr is read waits for the rest of it, which names the extension.
  const broken = child();
  const refused = extensionFailure(broken);
  broken.stderr.push('Error: Failed to load ');
  broken.emit('exit', 1, null);
  assert.equal(await pending(refused), 'pending');
  broken.stderr.push('extension "/home/.pi/agent/extensions/broken.ts": ParseError\n');
  broken.stderr.push(null);
  assert.deepEqual(await refused, {failed: '/home/.pi/agent/extensions/broken.ts', stderr: 'Error: Failed to load extension "/home/.pi/agent/extensions/broken.ts": ParseError\n'});

  // 2b. Spawn error listener
  const errored = child();
  const pendingErr = extensionFailure(errored);
  setImmediate(() => errored.emit('error', new Error('ENOENT')));
  assert.deepEqual(await pendingErr, {failed: null, stderr: ''});

  // 3. pi-extension source contains SSE watcher for notifications/tools/list_changed & dynamic registration
  assert.match(PI_EXTENSION_SOURCE, /text\/event-stream/);
  assert.match(PI_EXTENSION_SOURCE, /notifications\/tools\/list_changed/);
  assert.match(PI_EXTENSION_SOURCE, /pi\.registerTool/);
});

test('Cursor SDK forwards reasoning effort in model.params and converts TokenUsage cleanly', () => {
  assert.deepEqual(cursorSdkModelSelection({model: 'composer-2', effort: 'high'}), {
    id: 'composer-2',
    params: [{id: 'reasoning_effort', value: 'high'}],
  });
  assert.deepEqual(cursorSdkModelSelection({model: 'auto', requestedEffort: 'xhigh'}), {
    id: 'auto',
    params: [{id: 'reasoning_effort', value: 'xhigh'}],
  });
  assert.deepEqual(cursorSdkModelSelection({model: 'auto', effort: 'off'}), {id: 'auto'});

  assert.deepEqual(cursorSdkUsage({
    inputTokens: 1200,
    outputTokens: 350,
    cacheReadTokens: 800,
    cacheWriteTokens: 100,
    reasoningTokens: 90,
    totalTokens: 2450,
  }), {
    input_tokens: 1200,
    output_tokens: 350,
    cache_read_input_tokens: 800,
    cache_creation_input_tokens: 100,
    reasoningTokens: 90,
    totalTokens: 2450,
  });
  assert.equal(cursorSdkUsage(undefined), undefined);
});

test('Grok ACP gets warm pool + controls + threadOptions in aux-daemon, and grokLastPromptIndex reads updates.jsonl prompt marks', async () => {
  // 1. grokLastPromptIndex reads latest promptIndex from disk
  const grokHome = mkdtempSync(path.join(scratch, 'grok-home-'));
  const sessDir = path.join(grokHome, 'sessions', encodeURIComponent('/repo'), 'sess-grok-1');
  mkdirSync(sessDir, {recursive: true});
  writeFileSync(path.join(sessDir, 'updates.jsonl'), [
    JSON.stringify({method: 'session/update', params: {update: {sessionUpdate: 'user_message_chunk', _meta: {promptIndex: 0}}}}),
    JSON.stringify({method: 'session/update', params: {update: {sessionUpdate: 'user_message_chunk', _meta: {promptIndex: 2}}}}),
  ].join('\n') + '\n');
  assert.equal(grokLastPromptIndex({GROK_HOME: grokHome}, 'sess-grok-1'), '2');

  // 2. Grok ACP receives warm spec + controls in Auto mode, and skips warm in headless Full-Access mode without images
  const runs = mkdtempSync(path.join(scratch, 'grok-runs-'));
  const seen = [];
  const cli = createAuxProviderCli({
    log: {warn() {}},
    detect: async () => ({directories: [], providers: [{id: 'grok', state: 'ready', path: '/bin/echo', models: [{id: 'grok-4', efforts: ['low', 'high']}]}]}),
    run: async function* (request) {
      seen.push({hasWarm: !!request.warm, hasControls: typeof request.controls === 'function', access: request.access, noTools: !!request.noTools});
      yield {type: 'text', delta: 'ok'};
      yield {type: 'done', reason: 'end'};
    },
  });
  cli.start({runRoot: runs});
  try {
    await cli.stream({id: 'grok-4', api: API, provider: 'grok-cli'}, {messages: [{role: 'user', content: 'hi'}]}, {
      sessionId: 'grok-chat',
      auxProviderCli: {tools: () => [], access: () => 'guard'},
    }, () => new TestStream()).result();
    await cli.stream({id: 'grok-4', api: API, provider: 'grok-cli'}, {messages: [{role: 'user', content: 'hi'}]}, {
      sessionId: 'grok-chat',
      auxProviderCli: {tools: () => [], access: () => 'full-access'},
    }, () => new TestStream()).result();
    assert.deepEqual(seen[0], {hasWarm: true, hasControls: true, access: 'guard', noTools: false});
    assert.deepEqual(seen[1], {hasWarm: false, hasControls: true, access: 'full-access', noTools: false});
  } finally {
    await cli.stop();
  }
});

test('Codex login mode switching (authOverlay <-> isolated) and automatic multi-login rollover on usage_limit', async () => {
  const defaultHome = mkdtempSync(path.join(scratch, 'codex-default-'));
  writeFileSync(path.join(defaultHome, 'auth.json'), '{"account":"default"}');
  const loginsRoot = mkdtempSync(path.join(scratch, 'codex-logins-root-'));
  const loginsFile = path.join(scratch, 'codex-logins.json');

  // 1. Mode toggling preserves auth.json and manages overlay symlinks
  const store = createCodexLogins(loginsFile, loginsRoot);
  const idA = store.add('Work', undefined, defaultHome, {mode: 'authOverlay'});
  const homeA = store.list(defaultHome).find(r => r.id === idA).home;
  writeFileSync(path.join(homeA, 'auth.json'), '{"account":"work"}');
  assert.equal(lstatSync(path.join(homeA, 'sessions')).isSymbolicLink(), true);

  const iso = store.setMode(idA, 'isolated', defaultHome);
  assert.equal(iso.mode, 'isolated');
  assert.throws(() => lstatSync(path.join(homeA, 'sessions')), {code: 'ENOENT'}, 'overlay symlink removed');
  assert.equal(lstatSync(path.join(homeA, 'auth.json')).isFile(), true, 'auth.json preserved');

  const back = store.setMode(idA, 'authOverlay', defaultHome);
  assert.equal(back.mode, 'authOverlay');
  assert.equal(lstatSync(path.join(homeA, 'sessions')).isSymbolicLink(), true);

  // 2. End-to-end rollover in createAuxProviderCli: default hits usage_limit -> rolls over to authOverlay login preserving resume!
  const runs = mkdtempSync(path.join(scratch, 'codex-runs-'));
  const attempts = [];
  const emitted = [];
  const cli = createAuxProviderCli({
    log: {warn() {}},
    env: () => ({HOME: scratch, CODEX_HOME: defaultHome}),
    detect: async () => ({directories: [], providers: [
      {id: 'codex', state: 'ready', path: '/bin/echo', models: [{id: 'gpt-5.5'}]},
      {id: idA, state: 'ready', path: '/bin/echo', models: [{id: 'gpt-5.5'}]},
    ]}),
    run: async function* (request) {
      attempts.push({codexHome: request.env?.CODEX_HOME, resume: request.resume, prompt: request.prompt});
      if (attempts.length === 1) {
        yield {type: 'session', id: 'thr-shared-1'};
        yield {type: 'text', delta: 'Turn 1 ok.'};
        yield {type: 'done', reason: 'end'};
        return;
      }
      if (request.env?.CODEX_HOME === defaultHome) {
        yield {type: 'error', code: 'failed', message: 'You have hit your usage limit.', failure: {class: 'usage_limit', retryable: true}};
        return;
      }
      yield {type: 'session', id: request.resume ?? 'thr-new'};
      yield {type: 'text', delta: 'Rolled over to Work.'};
      yield {type: 'done', reason: 'end'};
    },
  });
  cli.start({runRoot: runs, codexLoginsFile: loginsFile, codexLoginsRoot: loginsRoot});
  try {
    // Turn 1 establishes thread thr-shared-1 on default login
    const u1 = {role: 'user', content: 'first', timestamp: 1};
    const t1 = await cli.stream({id: 'gpt-5.5', api: API, provider: 'openai-codex'}, {messages: [u1]}, {
      sessionId: 'codex-roll-chat',
      auxProviderCli: {tools: () => [], emit: e => emitted.push(e)},
    }, () => new TestStream()).result();
    assert.equal(t1.stopReason, 'stop');

    // Turn 2: default hits usage_limit -> rolls over to Work (authOverlay) AND preserves thr-shared-1 resume!
    const t2 = await cli.stream({id: 'gpt-5.5', api: API, provider: 'openai-codex'}, {
      messages: [u1, t1, {role: 'user', content: 'second', timestamp: 2}],
    }, {
      sessionId: 'codex-roll-chat',
      auxProviderCli: {tools: () => [], emit: e => emitted.push(e)},
    }, () => new TestStream()).result();
    assert.equal(t2.stopReason, 'stop');
    assert.equal(t2.content[0].text, 'Rolled over to Work.');
    assert.equal(attempts.length, 3);
    assert.equal(attempts[1].codexHome, defaultHome);
    assert.equal(attempts[1].resume, 'thr-shared-1');
    assert.equal(attempts[2].codexHome, homeA, 'rolled over to Work login home');
    assert.equal(attempts[2].resume, 'thr-shared-1', 'authOverlay rollover preserved native thread resume');

    // Verify codexLogins RPC metadata reflects rollover activeProviderId & inUse
    const status = await cli.codexLogins();
    assert.equal(status.activeProviderId, idA);
    assert.equal(status.defaultInUse, false);
    assert.equal(status.rolloverEnabled, true);
    assert.equal(status.logins[0].inUse, true);

    // Verify setCodexLoginMode RPC updates mode cleanly
    const modeChanged = cli.setCodexLoginMode(idA, 'isolated');
    assert.deepEqual(modeChanged, {id: idA, mode: 'isolated'});
  } finally {
    await cli.stop();
  }
});
