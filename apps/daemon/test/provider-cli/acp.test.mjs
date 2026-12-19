import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {existsSync, mkdtempSync, readFileSync, readdirSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {fileURLToPath} from 'node:url';
import {runTurn} from '../../src/provider-cli/drivers.mjs';
import {dropWarm, isWarm} from '../../src/provider-cli/rpc.mjs';

const agent = fileURLToPath(new URL('./fixtures/fake-cli.mjs', import.meta.url));

function fixture(t) {
  const cwd = mkdtempSync(path.join(tmpdir(), 'aux-acp-live-'));
  const log = path.join(cwd, 'wire');
  const warm = {key: randomUUID(), chat: randomUUID()};
  t.after(() => { dropWarm(warm.chat); rmSync(cwd, {recursive: true, force: true}); });
  const messages = () => existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line)).filter(row => row.rpc) : [];
  const pids = [];
  async function turn(overrides) {
    const events = [];
    for await (const event of runTurn({
      provider: 'opencode', file: process.execPath, acpArgs: [agent, 'opencode', 'acp'], opencodeMode: 'acp',
      env: {FAKE_CLI_LOG: log, FAKE_CLI_MODE: 'runtime-controls'}, cwd, warm, keep: true,
      processes: {started: pid => pids.push(pid), ending() {}}, idleTimeoutMs: 5000, ...overrides,
    })) events.push(event);
    return events;
  }
  return {turn, messages, pids, cwd, warm};
}

test('Live prepares only the ACP host. The first request owns session, tools, model and instructions', async t => {
  const {turn, messages, pids, cwd, warm} = fixture(t);
  const stop = new AbortController();
  let subscriptions = 0;
  const prepared = await turn({prepareLive: true, signal: stop.signal, systemPrompt: 'old instructions', prompt: 'never send',
    mcp: {url: 'http://127.0.0.1:1/old', token: 'old', onToolsChanged() { subscriptions++; }}});
  assert.deepEqual(prepared.map(event => event.type), ['done']);
  assert.equal(subscriptions, 0);
  assert.deepEqual(messages().map(row => row.rpc), ['initialize']);
  assert.deepEqual(readdirSync(cwd), ['wire']);
  assert.equal(isWarm(warm.key), true);
  const events = await turn({systemPrompt: 'first instructions', prompt: 'first task', model: 'anthropic/sonnet', effort: 'high',
    mcp: {url: 'http://127.0.0.1:1/new', token: 'new'}});
  assert.equal(events.at(-1).type, 'done', events.at(-1).message);
  assert.deepEqual(events.filter(event => event.type === 'session').map(event => event.id), ['acp-1']);
  const rows = messages();
  assert.equal(rows.filter(row => row.rpc === 'initialize').length, 1);
  assert.deepEqual(rows.filter(row => row.rpc === 'session/new').map(row => row.params.mcpServers[0].url), ['http://127.0.0.1:1/new']);
  assert.deepEqual(rows.filter(row => row.rpc === 'session/set_config_option').map(row => row.params.value), ['anthropic/sonnet', 'high']);
  assert.equal(pids[0], pids[1]);
  stop.abort();
  assert.equal(isWarm(warm.key), true, 'the preparation signal no longer owns a claimed session');
  await turn({resume: 'acp-1', systemPrompt: 'first instructions', prompt: 'follow up'});
  assert.deepEqual(messages().filter(row => row.rpc === 'session/prompt').map(row => row.params.prompt.map(block => block.text)),
    [['<aux-instructions>\nfirst instructions\n</aux-instructions>', 'first task'], ['follow up']]);
  assert.equal(pids[1], pids[2]);
});

test('Stop or closing the chat discards an unclaimed ACP host without opening a session', async t => {
  const {turn, messages, pids, warm} = fixture(t);
  const stop = new AbortController();
  await turn({prepareLive: true, signal: stop.signal});
  assert.equal(isWarm(warm.key), true);
  stop.abort();
  assert.equal(isWarm(warm.key), false);
  await turn({prepareLive: true});
  assert.equal(isWarm(warm.key), true);
  dropWarm(warm.chat);
  assert.equal(isWarm(warm.key), false);
  assert.notEqual(pids[0], pids[1]);
  assert.deepEqual(messages().map(row => row.rpc), ['initialize', 'initialize']);
});

test('An ACP agent cannot ask for approval, run tools or write files while initializing for Live', async t => {
  const {turn, cwd} = fixture(t);
  // This agent waits for all its requests to be refused before acknowledging initialize.
  const source = `
    const send = message => console.log(JSON.stringify({jsonrpc: '2.0', ...message}));
    let init;
    const pending = new Set([10, 11, 12, 13]);
    require('node:readline').createInterface({input: process.stdin}).on('line', line => {
      const {method, id, result, error} = JSON.parse(line);
      if (method === 'initialize') {
        init = id;
        send({id: 10, method: 'session/request_permission', params: {toolCall: {kind: 'edit'},
          options: [{kind: 'allow_once', optionId: 'once'}, {kind: 'reject_always', optionId: 'never'}]}});
        send({id: 11, method: 'elicitation/create', params: {requestedSchema: {type: 'object'}}});
        send({id: 12, method: 'mcp/message', params: {method: 'tools/call', params: {name: 'write_file'}}});
        send({id: 13, method: 'fs/write_text_file', params: {path: 'unexpected', content: 'no'}});
        return;
      }
      if (!pending.delete(id) || (id === 10 ? result?.outcome?.outcome !== 'cancelled' : error?.code !== -32601)) process.exit(1);
      if (!pending.size) send({id: init, result: {protocolVersion: 2, agentCapabilities: {}}});
    });`;
  let calls = 0;
  const unexpected = () => { calls++; };
  const events = await turn({prepareLive: true, acpArgs: ['-e', source], ask: unexpected, approve: unexpected,
    mcp: {url: 'http://127.0.0.1:1/mcp', token: 'unused', answer: unexpected}});
  assert.equal(events.at(-1).type, 'done', events.at(-1).message);
  assert.equal(calls, 0);
  assert.deepEqual(readdirSync(cwd), []);
});
