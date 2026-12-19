// Tests for portable `aux mcp` stdio MCP server + `aux swarm` & `aux routines` CLI commands.
import assert from 'node:assert/strict';
import http from 'node:http';
import {PassThrough} from 'node:stream';
import test from 'node:test';
import {main, parse, useServiceTrust} from './aux.mjs';
import {PORTABLE_MCP_TOOLS, servePortableMcpStdio} from './mcp-server.mjs';

useServiceTrust([]);

test('parse accepts mcp, swarm, and routines commands and flags', () => {
  assert.deepEqual(parse(['mcp', '--host', 'mac', '--profile', 'p1', '--client', 'claude-code']), {
    command: 'mcp',
    words: [],
    options: {host: 'mac', profile: 'p1', client: 'claude-code'},
  });
  assert.deepEqual(parse(['swarm', 'post', 'sw-1', '--channel', 'ops', '@tools status', '--json']), {
    command: 'swarm',
    words: ['post', 'sw-1', '@tools status'],
    options: {channel: 'ops', json: true},
  });
  assert.deepEqual(parse(['routines', 'toggle', 'rt-1', 'paused', '--json']), {
    command: 'routines',
    words: ['toggle', 'rt-1', 'paused'],
    options: {json: true},
  });
});

test('servePortableMcpStdio serves newline-delimited JSON-RPC, all 20 tools, browser_screenshot image blocks, and cleans up REPL on close', async () => {
  const calls = [];
  const rpc = async (procedure, input, method) => {
    calls.push({procedure, input, method});
    switch (procedure) {
      case 'cli.browserRoute':
        return {ok: true, operation: input.operation, url: input.url ?? null, tabs: [{id: 1, url: 'https://example.com'}]};
      case 'spaces.list':
        return [{id: 'sp-1', name: 'Work'}];
      case 'projects.list':
        return [{id: 'proj-1', name: 'Aux'}];
      case 'cli.replStart':
        return {id: 'repl-42'};
      case 'cli.replRun':
        if (input.code.includes('page.screenshot')) {
          return {eval: {ok: true, value: {mimeType: 'image/png', base64: 'iVBORw0KGgo='}}};
        }
        return {eval: {ok: true, value: {entries: [{type: 'error', text: 'Boom'}] }}};
      case 'cli.replClose':
        return {ok: true};
      case 'playbooks.run':
        return {ok: true, playbookName: 'Deploy', steps: [{}], durationMs: 50, llmCalls: 0};
      case 'swarm.post':
        return {head: 12, message: {seq: 12, agent: 'you', text: input.text}};
      default:
        return {ok: true, procedure, input};
    }
  };

  const input = new PassThrough();
  const output = new PassThrough();
  const chunks = [];
  output.on('data', chunk => chunks.push(chunk.toString('utf8')));

  const serverDone = servePortableMcpStdio({rpc, profile: 'p1', controller: 'test-mcp', serverVersion: '1.5.1', input, output});

  const send = obj => input.write(`${JSON.stringify(obj)}\n`);
  send({jsonrpc: '2.0', id: 1, method: 'initialize', params: {protocolVersion: '2025-03-26'}});
  send({jsonrpc: '2.0', method: 'notifications/initialized'});
  send({jsonrpc: '2.0', id: 2, method: 'tools/list'});
  send({jsonrpc: '2.0', id: 3, method: 'tools/call', params: {name: 'open', arguments: {url: 'https://withaux.com'}}});
  send({jsonrpc: '2.0', id: 4, method: 'tools/call', params: {name: 'browser_console', arguments: {action: 'read'}}});
  send({jsonrpc: '2.0', id: 5, method: 'tools/call', params: {name: 'browser_screenshot', arguments: {fullPage: true}}});
  send({jsonrpc: '2.0', id: 6, method: 'tools/call', params: {name: 'playbooks', arguments: {action: 'run', id: 'deploy'}}});
  send({jsonrpc: '2.0', id: 7, method: 'tools/call', params: {name: 'swarm', arguments: {action: 'post', swarmId: 'sw-1', text: '@engine hello'}}});
  input.end();

  const exitCode = await serverDone;
  assert.equal(exitCode, 0);

  const responses = chunks.join('').trim().split('\n').map(line => JSON.parse(line));
  const byId = new Map(responses.map(r => [r.id, r]));

  assert.equal(byId.get(1).result.serverInfo.name, 'aux');
  const listedNames = byId.get(2).result.tools.map(t => t.name);
  assert.equal(listedNames.length, PORTABLE_MCP_TOOLS.length);
  for (const required of [
    'open', 'tabs', 'spaces', 'chats', 'status', 'resolve', 'ask',
    'project_list', 'project_models', 'project_launch', 'project_tasks', 'project_status', 'project_stop',
    'browser_console', 'browser_network', 'browser_snapshot', 'browser_screenshot', 'browser_eval',
    'playbooks', 'swarm',
  ]) {
    assert.ok(listedNames.includes(required), `missing MCP tool ${required}`);
  }

  assert.match(byId.get(3).result.content[0].text, /withaux\.com/);
  assert.match(byId.get(4).result.content[0].text, /Boom/);
  assert.equal(byId.get(5).result.content[0].type, 'image');
  assert.equal(byId.get(5).result.content[0].data, 'iVBORw0KGgo=');
  assert.match(byId.get(6).result.content[0].text, /Deploy/);
  assert.match(byId.get(7).result.content[0].text, /@engine hello/);

  // REPL opened once and reused across browser_console + browser_screenshot, then closed on EOF.
  assert.equal(calls.filter(c => c.procedure === 'cli.replStart').length, 1);
  assert.equal(calls.filter(c => c.procedure === 'cli.replClose').length, 1);
});

test('servePortableMcpStdio supports Content-Length framing and replies in Content-Length framing', async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  const raw = [];
  output.on('data', chunk => raw.push(chunk.toString('utf8')));

  const done = servePortableMcpStdio({rpc: async () => ({ok: true}), input, output});
  const body = JSON.stringify({jsonrpc: '2.0', id: 9, method: 'ping'});
  input.write(`Content-Length: ${Buffer.byteLength(body, 'utf8')}\r\n\r\n${body}`);
  input.end();

  await done;
  const text = raw.join('');
  assert.match(text, /^Content-Length: \d+\r\n\r\n/);
  const jsonPart = text.split('\r\n\r\n')[1];
  assert.deepEqual(JSON.parse(jsonPart), {jsonrpc: '2.0', id: 9, result: {}});
});

test('aux swarm and aux routines CLI subcommands hit expected local/remote daemon RPCs', async t => {
  const seen = [];
  const server = http.createServer(async (req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    const proc = u.pathname.replace(/^\/trpc\//, '');
    let input;
    if (req.method === 'GET') {
      input = JSON.parse(u.searchParams.get('input') ?? '{}');
    } else {
      const bufs = [];
      for await (const chunk of req) bufs.push(chunk);
      input = JSON.parse(Buffer.concat(bufs).toString('utf8') || '{}');
    }
    seen.push({proc, method: req.method, input});
    const reply = data => {
      res.writeHead(200, {'Content-Type': 'application/json'});
      res.end(JSON.stringify({result: {data}}));
    };
    if (proc === 'swarm.list') return reply({swarms: [{swarmId: 'sw-1', title: 'Launch', status: 'working', counts: {working: 2, waiting: 1, total: 3}}]});
    if (proc === 'swarm.get') return reply({swarm: {swarmId: 'sw-1', title: 'Launch', status: 'working', head: 5}, members: [{name: 'tools', state: 'working', model: 'gpt-5'}]});
    if (proc === 'swarm.board') return reply({head: 5, messages: [{seq: 5, agent: 'tools', text: 'ready'}]});
    if (proc === 'swarm.start') return reply({swarmId: 'sw-2', coordinatorId: 'c-1'});
    if (proc === 'swarm.post') return reply({head: 6, message: {seq: 6, agent: 'you', text: input.text}});
    if (proc === 'swarm.stop') return reply({stopped: ['tools']});
    if (proc === 'routines.list') return reply([{id: 'rt-1', name: 'Morning Brief', status: 'active', rrule: 'FREQ=DAILY'}]);
    if (proc === 'routines.runNow') return reply({sessionId: 'sess-rt-1'});
    if (proc === 'routines.get') return reply({id: input.routineId, name: 'Morning Brief', status: 'active'});
    if (proc === 'routines.update') return reply({id: input.routineId, status: input.status});
    res.writeHead(404);
    res.end();
  });

  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const prevUrl = process.env.AUX_DAEMON_URL;
  process.env.AUX_DAEMON_URL = `http://127.0.0.1:${port}`;

  const outLines = [];
  const origWrite = process.stdout.write.bind(process.stdout);
  t.mock.method(process.stdout, 'write', (chunk, ...args) => {
    if (typeof chunk === 'string') {
      outLines.push(chunk);
      return true;
    }
    return origWrite(chunk, ...args);
  });

  try {
    assert.equal(await main(['swarm', 'list']), 0);
    assert.equal(await main(['swarm', 'status', 'sw-1']), 0);
    assert.equal(await main(['swarm', 'start', '--title', 'Test Swarm', 'ship wave 3']), 0);
    assert.equal(await main(['swarm', 'post', 'sw-1', '--channel', 'ops', '@all go']), 0);
    assert.equal(await main(['swarm', 'stop', 'sw-1']), 0);
    assert.equal(await main(['routines', 'list']), 0);
    assert.equal(await main(['routines', 'run', 'rt-1']), 0);
    assert.equal(await main(['routines', 'toggle', 'rt-1']), 0);

    const joined = outLines.join('');
    assert.match(joined, /Launch/);
    assert.match(joined, /Started swarm sw-2/);
    assert.match(joined, /Posted #6 to swarm sw-1/);
    assert.match(joined, /Stopped swarm sw-1/);
    assert.match(joined, /Morning Brief/);
    assert.match(joined, /Triggered routine rt-1/);
    assert.match(joined, /Routine rt-1 is now paused/);

    const runCall = seen.find(c => c.proc === 'routines.runNow');
    assert.ok(runCall, 'routines run calls routines.runNow');
    assert.equal(runCall.input.routineId, 'rt-1');
    const getCall = seen.find(c => c.proc === 'routines.get');
    assert.equal(getCall.input.routineId, 'rt-1');
    const toggleUpdate = seen.find(c => c.proc === 'routines.update');
    assert.equal(toggleUpdate.input.routineId, 'rt-1');
    assert.equal(toggleUpdate.input.status, 'paused');
  } finally {
    t.mock.restoreAll();
    if (prevUrl === undefined) delete process.env.AUX_DAEMON_URL;
    else process.env.AUX_DAEMON_URL = prevUrl;
    await new Promise(resolve => server.close(resolve));
  }
});
