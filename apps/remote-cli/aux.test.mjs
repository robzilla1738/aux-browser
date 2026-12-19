import assert from 'node:assert/strict';
import {randomBytes, randomUUID} from 'node:crypto';
import test from 'node:test';
import {spawnSync} from 'node:child_process';
import {mkdtempSync, readFileSync, symlinkSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {CliError, POLL_MS, RETRY_DELAYS_MS, VERSION, deviceNameOf, main, matchHost, messageText, nextPoll, parse, sealedCalls, sessionKeys, shouldRetry, useServiceTrust} from './aux.mjs';

// The stand-in service in these tests is plain, whatever roots the build pins.
useServiceTrust([]);

test('arguments: flags anywhere, values inline or next, -- ends them', () => {
  assert.deepEqual(parse(['exec', '--host', 'studio', '-m', 'openai/gpt-5', 'find', 'a', 'hotel']),
    {command: 'exec', words: ['find', 'a', 'hotel'], options: {host: 'studio', model: 'openai/gpt-5'}});
  assert.deepEqual(parse(['login', '--email=r@example.com']), {command: 'login', words: [], options: {email: 'r@example.com'}});
  assert.deepEqual(parse(['exec', '--host', 'x', '--', '--json', 'literal']).words, ['--json', 'literal']);
  assert.throws(() => parse(['exec', '--host']), CliError);
});

test('hosts: an id, remote:<id>, or a unique name prefix', () => {
  const hosts = [{id: '7d7c4e3a-1b2c-4d5e-8f90-123456789abc', deviceName: 'Studio'}, {id: '00000000-0000-4000-8000-000000000001', deviceName: 'Stage MacBook'}];
  assert.equal(matchHost('stu', hosts), hosts[0].id);
  assert.equal(matchHost(`remote:${hosts[1].id.toUpperCase()}`, []), hosts[1].id);
  assert.throws(() => matchHost('st', hosts), /ambiguous/);
  assert.throws(() => matchHost('laptop', hosts), /Host not found/);
});

test('retries: anything while the Mac is offline, otherwise only what cannot repeat an action', () => {
  const offline = new CliError('x', {code: 'HOST_OFFLINE'}), cut = new CliError('x', {code: 'HOST_DISCONNECTED'}), host = new CliError('x', {code: 'NOT_FOUND', status: 404});
  assert.ok(shouldRetry('sessions.createAndPrompt', {}, offline, 1));
  assert.ok(!shouldRetry('sessions.createAndPrompt', {}, cut, 1), 'a task may already have started');
  assert.ok(shouldRetry('sessions.createAndPrompt', {requestId: 'retry-key'}, cut, 1));
  assert.ok(shouldRetry('sessions.get', {}, cut, 1));
  assert.ok(shouldRetry('cli.replRun', {runId: 'r'}, cut, 1));
  assert.ok(!shouldRetry('cli.replRun', {}, cut, 1));
  assert.ok(!shouldRetry('sessions.get', {}, host, 1));
  assert.ok(!shouldRetry('sessions.get', {}, offline, RETRY_DELAYS_MS.length + 1));
  // The relay's 429 comes before anything is sent, so even a new task retries (P-6).
  assert.ok(shouldRetry('sessions.createAndPrompt', {}, new CliError('x', {code: 'RATE_LIMITED', status: 429}), 1));
});

test('exec polls quickly while the task changes and backs off while it sits still', () => {
  let wait = POLL_MS.first;
  const waits = Array.from({length: 8}, () => (wait = nextPoll(wait, false)));
  assert.deepEqual(waits.slice(0, 3), [2_250, 3_375, 5_063]);
  assert.equal(waits.at(-1), POLL_MS.max);
  assert.equal(nextPoll(POLL_MS.max, true), POLL_MS.first);
});

test('reply text from either message shape', () => {
  assert.equal(messageText({content: 'plain'}), 'plain');
  assert.equal(messageText({content: [{type: 'thinking', thinking: 'x'}, {type: 'text', text: 'a'}, {type: 'text', text: 'b'}]}), 'ab');
  assert.equal(messageText(undefined), '');
});

test('exec binds the requested data group before creating a task; a refused binding creates nothing', async t => {
  const priorToken = process.env.AUX_API_TOKEN;
  process.env.AUX_API_TOKEN = 'synthetic-test-token';
  t.after(() => { if (priorToken === undefined) delete process.env.AUX_API_TOKEN; else process.env.AUX_API_TOKEN = priorToken; });
  const binding = {profileId: 'chosen-group', browserMode: 'default', windowId: 42};
  const calls = [];
  let refuse = false;
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const procedure = new URL(url).pathname.split('/').at(-1), input = JSON.parse(options.body);
    calls.push({procedure, input});
    if (procedure === 'cli.browserProfiles') return Response.json({result: [{profileId: binding.profileId, label: 'Test group', connected: true}]});
    if (procedure === 'cli.resolveBrowserBinding') {
      assert.equal(input.profileId, binding.profileId);
      return Response.json(refuse ? {error: 'Profile is unavailable'} : {result: binding}, {status: refuse ? 403 : 200});
    }
    if (procedure === 'remoteControl.status') return Response.json({result: {capabilities: {protocolVersion: 1, features: ['task-start-request-id-v1']}}});
    if (procedure === 'sessions.createAndPrompt') return Response.json({result: {id: 'test-session', status: 'running'}});
    if (procedure === 'sessions.get') return Response.json({result: {id: 'test-session', status: 'idle'}});
    if (procedure === 'sessions.turns.list') {
      assert.deepEqual(input, {sessionId: 'test-session', limit: 1, replyOffset: 0});
      return Response.json({result: {turns: [{finishedAt: 1, finalMessage: [{role: 'assistant', content: 'synthetic result'}]}]}});
    }
    throw Error(`Unexpected request: ${procedure}`);
  });
  const args = ['exec', '--host', '00000000-0000-4000-8000-000000000001', '--profile', binding.profileId, '--json', 'Read the synthetic page'];
  assert.equal(await main(['host', 'profiles', '--host', args[2], '--json']), 0);
  assert.equal(calls[0].procedure, 'cli.browserProfiles');
  calls.length = 0;
  assert.equal(await main(args), 0);
  assert.deepEqual(calls[2].input.browserBinding, binding);
  assert.match(calls[2].input.requestId, /^[0-9a-f-]{36}$/);
  calls.length = 0;
  refuse = true;
  await assert.rejects(main(args), /Profile is unavailable/);
  assert.deepEqual(calls.map(call => call.procedure), ['cli.resolveBrowserBinding']);
});

test('exec inherits model defaults, accepts explicit effort and fast, and follows paged reply offsets', async t => {
  t.mock.method(globalThis, 'fetch', async (url, request) => {
    const procedure = new URL(url).pathname.split('/').at(-1);
    const input = JSON.parse(request.body);
    if (procedure === 'settings.get') return Response.json({result: {provider: 'fixture', modelId: 'default', thinkingLevel: 'max', fastMode: true}});
    if (procedure === 'remoteControl.status') return Response.json({result: {capabilities: {protocolVersion: 1, features: ['task-start-request-id-v1']}}});
    if (procedure === 'sessions.createAndPrompt') {
      models.push(input.model);
      assert.equal(input.message.content, 'fixture task');
      return Response.json({result: {id: 'fixture', status: 'idle'}});
    }
    assert.equal(procedure, 'sessions.turns.list');
    assert.equal(input.limit, 1);
    const page = {turnId: 'latest', revision: 1, finished: true};
    if (input.replyOffset === 0) return Response.json({result: {...page, reply: 'long ', nextReplyOffset: 5}});
    assert.equal(input.replyOffset, 5);
    return Response.json({result: {...page, reply: 'answer'}});
  });
  const previous = process.env.AUX_API_TOKEN;
  process.env.AUX_API_TOKEN = 'synthetic-test-token';
  t.after(() => { if (previous === undefined) delete process.env.AUX_API_TOKEN; else process.env.AUX_API_TOKEN = previous; });
  const models = [], host = '00000000-0000-4000-8000-000000000001';
  assert.equal(await main(['exec', '--host', host, '-m', 'fixture/chosen', 'fixture task']), 0);
  assert.equal(await main(['exec', '--host', host, '--thinking', 'high', '--no-fast', 'fixture task']), 0);
  assert.deepEqual(models, [
    {provider: 'fixture', modelId: 'chosen', thinkingLevel: 'max', fastMode: true},
    {provider: 'fixture', modelId: 'default', thinkingLevel: 'high', fastMode: false},
  ]);
});

test('repl forwards a caller-selected deadline to capable Macs', async t => {
  const previous = process.env.AUX_API_TOKEN;
  process.env.AUX_API_TOKEN = 'synthetic-test-token';
  t.after(() => { if (previous === undefined) delete process.env.AUX_API_TOKEN; else process.env.AUX_API_TOKEN = previous; });
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (url, request) => {
    const procedure = new URL(url).pathname.split('/').at(-1);
    const input = JSON.parse(request.body);
    requests.push([procedure, input]);
    if (procedure === 'cli.replStart') return Response.json({result: {id: 'fixture', configurableTimeout: true, idempotentRuns: true}});
    if (procedure === 'cli.replRun') return Response.json({result: {content: [{type: 'text', text: ''}], details: {elapsedMs: 1}, eval: {ok: true, value: 2, console: '', notes: ''}}});
    if (procedure === 'cli.replClose') return Response.json({result: {ok: true}});
    throw Error(procedure);
  });
  const printed = [], write = process.stdout.write.bind(process.stdout);
  t.mock.method(process.stdout, 'write', (chunk, ...args) => typeof chunk === 'string' ? (printed.push(chunk), true) : write(chunk, ...args));
  assert.equal(await main(['repl', '--host', '00000000-0000-4000-8000-000000000001', '--timeout', '300', '1 + 1']), 0);
  t.mock.restoreAll();
  assert.deepEqual(printed, ['2\n', '[ok | 1ms]\n']);
  assert.deepEqual(requests.map(([procedure]) => procedure), ['cli.replStart', 'cli.replRun', 'cli.replClose']);
  const {runId, ...input} = requests[1][1];
  assert.match(runId, /^[a-f0-9-]{36}$/);
  assert.deepEqual(input, {id: 'fixture', code: '1 + 1', timeout_ms: 300_000});
});

test('repl echoes a step\'s value as JavaScript writes it, prints its error, and exits 1 when it threw', async t => {
  const previous = process.env.AUX_API_TOKEN;
  process.env.AUX_API_TOKEN = 'synthetic-test-token';
  t.after(() => { if (previous === undefined) delete process.env.AUX_API_TOKEN; else process.env.AUX_API_TOKEN = previous; });
  const answers = [
    {content: [{type: 'text', text: 'logged'}], details: {elapsedMs: 3}, eval: {ok: true, value: {$aux: 'number', value: 'NaN'}, console: 'logged', notes: ''}},
    {content: [{type: 'text', text: ''}], details: {elapsedMs: 1}, eval: {ok: true, value: {$aux: 'bigint', value: '9'}, console: '', notes: ''}},
    {content: [{type: 'text', text: ''}], details: {elapsedMs: 1}, eval: {ok: true, value: {$aux: 'undefined'}, console: '', notes: ''}},
    {content: [{type: 'text', text: 'Error: boom'}], isError: true, details: {elapsedMs: 2}, eval: {ok: false, console: '', error: 'boom', notes: ''}},
  ];
  t.mock.method(globalThis, 'fetch', async url => {
    const procedure = new URL(url).pathname.split('/').at(-1);
    if (procedure === 'cli.replStart') return Response.json({result: {id: 'fixture', idempotentRuns: true}});
    if (procedure === 'cli.replRun') return Response.json({result: answers.shift()});
    if (procedure === 'cli.replClose') return Response.json({result: {ok: true}});
    throw Error(procedure);
  });
  const printed = [], write = process.stdout.write.bind(process.stdout);
  t.mock.method(process.stdout, 'write', (chunk, ...args) => typeof chunk === 'string' ? (printed.push(chunk), true) : write(chunk, ...args));
  const host = '00000000-0000-4000-8000-000000000001', codes = [];
  for (const code of ['NaN', '9n', 'undefined', 'throw new Error("boom")']) codes.push(await main(['repl', '--host', host, code]));
  t.mock.restoreAll();
  assert.deepEqual(codes, [0, 0, 0, 1]);
  assert.deepEqual(printed, ['logged\n', 'NaN\n', '[ok | 3ms]\n', '9n\n', '[ok | 1ms]\n', '[ok | 1ms]\n', 'Error: boom\n', '[error | 2ms]\n']);
});

test('attach reads an existing Mac run and stop is a separate explicit command', async t => {
  const priorToken = process.env.AUX_API_TOKEN;
  process.env.AUX_API_TOKEN = 'synthetic-test-token';
  t.after(() => { if (priorToken === undefined) delete process.env.AUX_API_TOKEN; else process.env.AUX_API_TOKEN = priorToken; });
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const procedure = new URL(url).pathname.split('/').at(-1), input = JSON.parse(options.body);
    calls.push({procedure, input});
    if (procedure === 'sessions.get') return Response.json({result: {id: 'existing-run', status: 'idle'}});
    if (procedure === 'sessions.turns.list') return Response.json({code: 'FORBIDDEN', error: 'Use the legacy reply route.'}, {status: 403});
    if (procedure === 'sessions.messages') return Response.json({result: [{role: 'assistant', content: 'Finished on the Mac.'}]});
    if (procedure === 'sessions.abort') return Response.json({result: {stopped: true}});
    throw Error(`Unexpected request: ${procedure}`);
  });
  const host = '00000000-0000-4000-8000-000000000001';
  assert.equal(await main(['attach', '--host', host, 'existing-run']), 0);
  assert.deepEqual(calls.map(call => call.procedure), ['sessions.get', 'sessions.turns.list', 'sessions.messages']);
  calls.length = 0;
  assert.equal(await main(['stop', '--host', host, 'existing-run']), 0);
  assert.deepEqual(calls, [{procedure: 'sessions.abort', input: {sessionId: 'existing-run'}}]);
});

test('doctor reports relay status with fixed guidance and leaves device identity out of its report', async t => {
  let output;
  const write = process.stdout.write.bind(process.stdout);
  t.mock.method(process.stdout, 'write', (chunk, ...args) => {
    if (typeof chunk === 'string' && chunk.startsWith('{\n  "cliVersion"')) { output = chunk; return true; }
    return write(chunk, ...args);
  });
  const priorToken = process.env.AUX_API_TOKEN;
  process.env.AUX_API_TOKEN = 'synthetic-test-token';
  t.after(() => { if (priorToken === undefined) delete process.env.AUX_API_TOKEN; else process.env.AUX_API_TOKEN = priorToken; });
  const id = '786c4e3a-1b2c-4d5e-8f90-123456789abc';
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(new URL(url).pathname, '/remote/hosts');
    assert.equal(options.method, 'GET');
    return Response.json({hosts: [{id, deviceName: 'Private host name', remoteControlEnabled: true, online: false}]});
  });
  assert.equal(await main(['doctor', '--host', id, '--json']), 1);
  const report = JSON.parse(output);
  assert.equal(report.state, 'Mac offline on relay');
  assert.doesNotMatch(output, /Private host name|786c4e3a|synthetic-test-token/);
});

test('the installed symlink entrypoint runs the CLI', () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'aux-cli-link-'));
  const link = path.join(directory, 'aux');
  symlinkSync(fileURLToPath(new URL('./aux.mjs', import.meta.url)), link);
  const ran = spawnSync(process.execPath, [link, '--version'], {encoding: 'utf8'});
  assert.equal(ran.status, 0, ran.stderr);
  assert.equal(ran.stdout.trim(), VERSION);
});

test('one RPC timeout fails only that call on the shared sealed connection', async t => {
  t.mock.timers.enable({apis: ['setTimeout']});
  const sent = [], receivers = [];
  let closed = 0, forgotten = 0;
  const transport = {admit() {}, send: frame => sent.push(JSON.parse(frame.toString())), receive: () => new Promise(resolve => receivers.push(resolve)), close: () => closed++};
  const session = {seal: () => 'outbound', open: (_wire, frame) => JSON.parse(Buffer.from(frame, 'base64').toString())};
  const link = sealedCalls(transport, session, () => forgotten++);
  const first = link.call('sessions.list', {});
  t.mock.timers.tick(199_999);
  const second = link.call('sessions.get', {sessionId: 'kept'});
  const timedOut = assert.rejects(first, error => error?.code === 'HOST_RPC_TIMEOUT');
  t.mock.timers.tick(1);
  await timedOut;
  assert.deepEqual([closed, forgotten], [0, 0], 'the shared connection stays open');

  const id = sent[1].id, envelope = {ch: 'rpc', id, dir: 'res', path: 'sessions.get', payload: {ok: true}};
  const wire = {...envelope, frame: Buffer.from(JSON.stringify(envelope)).toString('base64')};
  receivers.shift()(Buffer.from(JSON.stringify(wire)));
  assert.deepEqual(await second, {ok: true});
  assert.deepEqual([closed, forgotten], [0, 0]);
  link.close();
});

function rpcFixture(t) {
  const requests = [];
  let receive;
  const transport = {
    admit() {}, close() {},
    send(frame) { requests.push(JSON.parse(frame).frame); },
    receive() { return new Promise(resolve => { receive = resolve; }); },
  };
  const link = sealedCalls(transport, {seal: (_header, body) => body, open: (_header, body) => body}, () => {});
  t.after(() => link.close());
  const header = index => ({ch: 'rpc', id: requests[index].id, dir: 'res', path: requests[index].path});
  const deliver = async (index, body) => {
    const wire = header(index);
    receive(Buffer.from(JSON.stringify({...wire, frame: {...wire, ...body}})));
    await Promise.resolve();
  };
  function split(index, body) {
    const raw = Buffer.from(JSON.stringify({...header(index), ...body}));
    const emoji = raw.indexOf('🙂');
    const cut = emoji >= 0 ? emoji + 2 : Math.floor(raw.length / 2);
    return [raw.subarray(0, cut), raw.subarray(cut)].map((part, i) => ({i, n: 2, data: part.toString('base64')}));
  }
  return {requests, link, deliver, split};
}

test('sealed RPC joins UTF-8 segments by call while older Macs can answer in one frame', async t => {
  const {requests, link, deliver, split} = rpcFixture(t);
  const one = link.call('sessions.get', {sessionId: 'a'});
  const two = link.call('sessions.get', {sessionId: 'b'});
  const three = link.call('sessions.list', {});
  assert.equal(requests[0].seg, true);
  assert.deepEqual(requests[0].payload, {sessionId: 'a'});
  const [a, b] = split(0, {payload: {text: 'split 🙂 here'}});
  const [c, d] = split(1, {error: {code: 'NOT_FOUND', message: 'No such session'}});
  const missing = assert.rejects(two, error => error.code === 'NOT_FOUND' && error.message === 'No such session');
  await deliver(0, {seg: a});
  await deliver(1, {seg: c});
  await deliver(2, {payload: [{id: 'a'}]});
  assert.deepEqual(await three, [{id: 'a'}]);
  await deliver(1, {seg: d});
  await missing;
  await deliver(0, {seg: b});
  assert.deepEqual(await one, {text: 'split 🙂 here'});
});

test('invalid segmented replies fail only their own call and expired fragments cannot answer a later call', async t => {
  t.mock.timers.enable({apis: ['setTimeout']});
  const {requests, link, deliver, split} = rpcFixture(t);
  for (const fault of ['order', 'count', 'base64', 'path', 'id', 'truncated', 'nested', 'excess']) {
    const index = requests.length;
    const failed = assert.rejects(link.call('sessions.get', {}), error => error.code === 'BAD_RESPONSE');
    const body = {payload: 'data'};
    if (fault === 'path') body.path = 'sessions.list';
    if (fault === 'id') body.id = 'wrong';
    if (fault === 'nested') body.seg = {i: 0};
    const [first, last] = split(index, body);
    if (fault === 'excess') first.n = 145;
    if (fault === 'order') last.i = 0;
    if (fault === 'count') last.n = 3;
    if (fault === 'base64') last.data += '!';
    await deliver(index, {seg: first});
    await deliver(index, fault === 'truncated' ? {payload: 'unrelated'} : {seg: last});
    await failed;
  }
  const index = requests.length;
  const expired = assert.rejects(link.call('sessions.get', {}), error => error.code === 'HOST_RPC_TIMEOUT');
  const [first, last] = split(index, {payload: 'late'});
  await deliver(index, {seg: first});
  t.mock.timers.tick(200_000);
  await expired;
  const fresh = link.call('sessions.get', {});
  await deliver(index, {seg: last});
  await deliver(index + 1, {payload: 'fresh'});
  assert.equal(await fresh, 'fresh');
});

test('a sealed stream goes both ways: a chat command out, frames in, and the daemon\'s close code', async () => {
  const sent = [], receivers = [];
  const transport = {admit() {}, send: frame => sent.push(JSON.parse(frame.toString())), receive: () => new Promise(resolve => receivers.push(resolve)), close() {}};
  const session = {seal: (_header, payload) => Buffer.from(JSON.stringify(payload)).toString('base64'), open: (_wire, frame) => JSON.parse(Buffer.from(frame, 'base64').toString())};
  const link = sealedCalls(transport, session, () => {});
  const frames = [], closes = [];
  const stream = link.open('/agents/chat/c1?checkpoint=1', frame => frames.push(frame), code => closes.push(code));
  stream.send({op: 'command', commandId: 'k', command: {type: 'prompt'}});
  const sealed = sent.map(wire => JSON.parse(Buffer.from(wire.frame, 'base64').toString()));
  assert.deepEqual(sealed.map(({dir, payload}) => [dir, payload?.op]), [['open', undefined], ['frame', 'command']]);
  const deliver = envelope => receivers.shift()(Buffer.from(JSON.stringify({...envelope, frame: Buffer.from(JSON.stringify(envelope)).toString('base64')})));
  const id = sent[0].id, path = '/agents/chat/c1?checkpoint=1';
  deliver({ch: 'ws', id, dir: 'frame', path, payload: {op: 'ready'}});
  await new Promise(resolve => setImmediate(resolve));
  deliver({ch: 'ws', id, dir: 'close', path, code: 1008});
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual([frames, closes], [[{op: 'ready'}], [1008]]);
  link.close();
});

test('the key schedule matches the Mac\'s and the phone\'s on the shared hybrid vector', () => {
  const vector = JSON.parse(readFileSync(new URL('../daemon/test/remote-hybrid-handshake.json', import.meta.url), 'utf8'));
  for (const each of vector.cases) {
    const keys = sessionKeys({ephemeralShared: Buffer.from(vector.p256.ephemeralShared, 'hex'), staticShared: Buffer.from(vector.p256.staticShared, 'hex'),
      kemShared: each.hybrid ? Buffer.from(vector.mlKem768.sharedSecret, 'hex') : undefined, secret: each.secret ? Buffer.from(each.secret, 'hex') : undefined,
      hello: Buffer.from(each.clientHello), hostHello: Buffer.from(each.hostHello)});
    const {clientProof: _client, hostProof: _host, ...expected} = each.expected;
    assert.deepEqual(Object.fromEntries(Object.entries(keys).map(([name, value]) => [name, value.toString('hex')])), expected, each.name);
  }
});

test('a device name keeps whole characters up to the 64 UTF-16 units the Mac keeps, so a hybrid hello stays under 4096 bytes', () => {
  assert.equal(deviceNameOf('Alex’s build box'), 'Alex’s build box');
  const family = '👨‍👩‍👧‍👦', kept = deviceNameOf(family.repeat(64));
  assert.equal(kept, family.repeat(Math.floor(64 / family.length)));
  assert.ok(Buffer.byteLength(kept) <= 192);
  assert.equal(deviceNameOf('é'.repeat(70)), 'é'.repeat(64));
  // The largest a name can be in a hello: 64 three-byte characters, next to a 1184-byte ML-KEM key.
  const hello = JSON.stringify({type: 'hello', v: 2, mode: 'pair', accountId: 2 ** 53 - 1, deviceId: randomUUID(), phoneName: deviceNameOf('’'.repeat(100)),
    phonePub: 'A'.repeat(87), ephPub: 'A'.repeat(87), nonce: 'A'.repeat(22), kemPub: 'A'.repeat(1579)});
  assert.ok(Buffer.byteLength(hello) + 1024 < 4096, `${Buffer.byteLength(hello)} bytes`);
});

test('the joined key input is wiped once the keys are derived', () => {
  const concat = Buffer.concat, joined = [];
  Buffer.concat = (...args) => { const out = concat.apply(Buffer, args); joined.push(out); return out; };
  try { sessionKeys({ephemeralShared: randomBytes(32), staticShared: randomBytes(32), kemShared: randomBytes(32), hello: Buffer.from('c'), hostHello: Buffer.from('h')}); }
  finally { Buffer.concat = concat; }
  assert.deepEqual(joined.map(each => [each.length, each.every(byte => byte === 0)]), [[96, true]]);
});

test('playbooks list & run: parses repeatable --param, --space, --no-heal, --json and dispatches $0 deterministic runs', async t => {
  assert.deepEqual(
    parse(['run', 'export-billing', '--param', 'month=2026-12', '-p', 'region=us', '--no-heal', '--space', 'work', '--json']),
    {
      command: 'run',
      words: ['export-billing'],
      options: {params: ['month=2026-12', 'region=us'], selfHeal: false, space: 'work', json: true},
    },
  );
  const previous = process.env.AUX_API_TOKEN;
  process.env.AUX_API_TOKEN = 'synthetic-test-token';
  t.after(() => { if (previous === undefined) delete process.env.AUX_API_TOKEN; else process.env.AUX_API_TOKEN = previous; });
  const calls = [];
  const host = '00000000-0000-4000-8000-000000000001';
  t.mock.method(globalThis, 'fetch', async (url, request) => {
    const procedure = new URL(url).pathname.split('/').at(-1);
    const input = JSON.parse(request.body);
    calls.push({procedure, input});
    if (procedure === 'playbooks.list') {
      return Response.json({
        result: [{id: 'pb-1', slug: 'export-billing', name: 'Export billing', target: 'https://reports.example', steps: [{}], params: []}],
      });
    }
    if (procedure === 'playbooks.run') {
      return Response.json({
        result: {ok: true, runId: 'r1', playbookId: 'pb-1', playbookName: 'Export billing', status: 'ok', durationMs: 410, llmCalls: 0, repaired: false, steps: [{index: 0, domain: 'browser', intent: 'Open', status: 'ok', durationMs: 410}]},
      });
    }
    throw new Error(`Unexpected procedure ${procedure}`);
  });
  assert.equal(await main(['playbooks', 'list', '--host', host, '--space', 'work', '--json']), 0);
  assert.deepEqual(calls[0], {procedure: 'playbooks.list', input: {space: 'work'}});
  assert.equal(await main(['run', 'export-billing', '--host', host, '--param', 'month=2026-12', '--no-heal', '--json']), 0);
  assert.deepEqual(calls[1], {procedure: 'playbooks.run', input: {id: 'export-billing', params: {month: '2026-12'}, selfHeal: false}});
});
