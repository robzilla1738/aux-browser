import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';
import {WebSocketServer} from 'ws';
import {main, mapAgentChatFrameToNdjson, parse, useServiceTrust} from './aux.mjs';

useServiceTrust([]);

test('parse accepts --stream-json for exec, attach, and thread', () => {
  assert.deepEqual(parse(['exec', '--host', 'mac', '--stream-json', 'run tests']), {
    command: 'exec',
    words: ['run tests'],
    options: {host: 'mac', streamJson: true},
  });
  assert.deepEqual(parse(['thread', 'start', '--stream-json', '--wait', 'fix lint']), {
    command: 'thread',
    words: ['start', 'fix lint'],
    options: {streamJson: true, wait: true},
  });
});

test('mapAgentChatFrameToNdjson normalizes deltas, tool lifecycle, live command_output, messages, and errors', () => {
  const sid = 'sess-1';
  assert.deepEqual(mapAgentChatFrameToNdjson({op: 'event', seq: 1, runId: 'r1', event: {type: 'agent_start'}}, sid), [
    {type: 'agent_start', sessionId: sid, runId: 'r1', seq: 1},
  ]);
  assert.deepEqual(mapAgentChatFrameToNdjson({op: 'event', seq: 2, event: {type: 'message_update', assistantMessageEvent: {type: 'text_delta', delta: 'Hello '}}}, sid), [
    {type: 'delta', channel: 'text', delta: 'Hello ', sessionId: sid, seq: 2},
  ]);
  assert.deepEqual(mapAgentChatFrameToNdjson({op: 'event', seq: 3, event: {type: 'message_update', assistantMessageEvent: {type: 'thinking_delta', delta: 'hmm'}}}, sid), [
    {type: 'delta', channel: 'thinking', delta: 'hmm', sessionId: sid, seq: 3},
  ]);
  assert.deepEqual(mapAgentChatFrameToNdjson({op: 'event', seq: 4, event: {type: 'tool_execution_start', toolCallId: 't1', toolName: 'bash', args: {command: 'ls'}}}, sid), [
    {type: 'tool_start', sessionId: sid, seq: 4, toolCallId: 't1', toolName: 'bash', args: {command: 'ls'}},
  ]);
  assert.deepEqual(mapAgentChatFrameToNdjson({
    op: 'event',
    seq: 5,
    event: {type: 'tool_execution_update', toolCallId: 't1', toolName: 'bash', partialResult: {content: [], details: {outputDelta: 'file.ts\n'}}},
  }, sid), [
    {type: 'command_output', sessionId: sid, seq: 5, toolCallId: 't1', toolName: 'bash', delta: 'file.ts\n'},
  ]);
  assert.deepEqual(mapAgentChatFrameToNdjson({op: 'event', seq: 6, event: {type: 'tool_execution_end', toolCallId: 't1', toolName: 'bash', isError: false, result: {ok: true}}}, sid), [
    {type: 'tool_end', sessionId: sid, seq: 6, toolCallId: 't1', toolName: 'bash', isError: false, result: {ok: true}},
  ]);
  assert.deepEqual(mapAgentChatFrameToNdjson({op: 'event', seq: 7, event: {type: 'message_end', message: {role: 'assistant', content: [{type: 'text', text: 'Done'}], auxTelemetry: {tokens: 42}}}}, sid), [
    {type: 'message', sessionId: sid, seq: 7, role: 'assistant', text: 'Done', telemetry: {tokens: 42}},
  ]);
  assert.deepEqual(mapAgentChatFrameToNdjson({op: 'event', seq: 8, event: {type: 'agent_end', telemetry: {durationMs: 123}}}, sid), [
    {type: 'agent_end', sessionId: sid, seq: 8, telemetry: {durationMs: 123}},
  ]);
  // Live CommandOutputHub frames emitted by agent-chat.ts (`op: 'commandOutput'`, `data`, `mode`, `totalBytes`, `truncated`).
  assert.deepEqual(mapAgentChatFrameToNdjson({
    op: 'commandOutput',
    protocolVersion: 1,
    sessionId: sid,
    toolCallId: 't1',
    mode: 'append',
    data: 'chunk 1\n',
    totalBytes: 8,
    truncated: false,
  }, sid), [
    {type: 'command_output', sessionId: sid, toolCallId: 't1', mode: 'append', delta: 'chunk 1\n', totalBytes: 8, truncated: false},
  ]);
  assert.deepEqual(mapAgentChatFrameToNdjson({
    op: 'commandOutput',
    protocolVersion: 1,
    sessionId: sid,
    toolCallId: 't1',
    mode: 'replace',
    data: 'tail\n',
    totalBytes: 99999,
    truncated: true,
  }, sid), [
    {type: 'command_output', sessionId: sid, toolCallId: 't1', mode: 'replace', delta: 'tail\n', totalBytes: 99999, truncated: true},
  ]);
  assert.deepEqual(mapAgentChatFrameToNdjson({op: 'error', message: 'boom'}, sid), [
    {type: 'error', sessionId: sid, message: 'boom'},
  ]);
});

test('aux exec --stream-json emits NDJSON session_started, status, and result lines', async t => {
  const priorToken = process.env.AUX_API_TOKEN;
  process.env.AUX_API_TOKEN = 'synthetic-test-token';
  t.after(() => { if (priorToken === undefined) delete process.env.AUX_API_TOKEN; else process.env.AUX_API_TOKEN = priorToken; });

  let polls = 0;
  t.mock.method(globalThis, 'fetch', async (url, request) => {
    const procedure = new URL(url).pathname.split('/').at(-1);
    if (procedure === 'remoteControl.status') return Response.json({result: {capabilities: {protocolVersion: 1, features: []}}});
    if (procedure === 'sessions.createAndPrompt') return Response.json({result: {id: 's-ndjson', status: 'running'}});
    if (procedure === 'sessions.get') {
      polls++;
      return Response.json({result: {id: 's-ndjson', status: polls >= 1 ? 'idle' : 'running'}});
    }
    if (procedure === 'sessions.turns.list') {
      return Response.json({result: {turnId: 't1', revision: 1, finished: true, reply: 'Streamed reply'}});
    }
    throw new Error(`Unexpected procedure ${procedure}: ${request.body}`);
  });

  const lines = [];
  const origWrite = process.stdout.write.bind(process.stdout);
  t.mock.method(process.stdout, 'write', (chunk, ...args) => {
    if (typeof chunk === 'string') {
      lines.push(...chunk.split('\n').filter(Boolean));
      return true;
    }
    return origWrite(chunk, ...args);
  });

  const code = await main(['exec', '--host', '00000000-0000-4000-8000-000000000001', '--stream-json', 'say hi']);
  t.mock.restoreAll();

  assert.equal(code, 0);
  const parsed = lines.map(line => JSON.parse(line));
  assert.equal(parsed[0].type, 'session_started');
  assert.equal(parsed[0].sessionId, 's-ndjson');
  assert.ok(parsed.some(ev => ev.type === 'status' && ev.to === 'idle'));
  const result = parsed.at(-1);
  assert.equal(result.type, 'result');
  assert.equal(result.reply, 'Streamed reply');
  assert.equal(result.exitCode, 0);
});

test('aux thread start --stream-json streams live WebSocket frames in real time and exits with semantic code', async t => {
  let statusCalls = 0;
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    if (u.pathname === '/trpc/cli.threadStart') {
      res.writeHead(200, {'Content-Type': 'application/json'});
      res.end(JSON.stringify({result: {data: {sessionId: 'thr-live', status: 'running'}}}));
      return;
    }
    if (u.pathname === '/trpc/cli.threadStatus') {
      statusCalls++;
      res.writeHead(200, {'Content-Type': 'application/json'});
      res.end(JSON.stringify({result: {data: {sessionId: 'thr-live', status: 'idle', finalReply: 'All tests passed', exitCode: 0}}}));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  const wss = new WebSocketServer({server});
  wss.on('connection', ws => {
    ws.send(JSON.stringify({op: 'ready', running: true}));
    ws.send(JSON.stringify({op: 'event', seq: 1, event: {type: 'message_update', assistantMessageEvent: {type: 'text_delta', delta: 'All tests '}}}));
    ws.send(JSON.stringify({op: 'event', seq: 2, event: {type: 'tool_execution_update', toolCallId: 'c1', toolName: 'bash', partialResult: {content: [], details: {outputDelta: 'ok 1\n'}}}}));
    ws.send(JSON.stringify({op: 'commandOutput', protocolVersion: 1, sessionId: 'thr-live', toolCallId: 'c1', mode: 'append', data: 'hub chunk\n', totalBytes: 15, truncated: false}));
    setTimeout(() => {
      ws.send(JSON.stringify({op: 'event', seq: 3, event: {type: 'agent_end'}}));
    }, 25);
  });

  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const prevUrl = process.env.AUX_DAEMON_URL;
  process.env.AUX_DAEMON_URL = `http://127.0.0.1:${port}`;

  const lines = [];
  const origWrite = process.stdout.write.bind(process.stdout);
  t.mock.method(process.stdout, 'write', (chunk, ...args) => {
    if (typeof chunk === 'string') {
      lines.push(...chunk.split('\n').filter(Boolean));
      return true;
    }
    return origWrite(chunk, ...args);
  });

  try {
    const code = await main(['thread', 'start', '--stream-json', 'run test suite']);
    t.mock.restoreAll();
    assert.equal(code, 0);
    assert.ok(statusCalls >= 1);
    const parsed = lines.map(line => JSON.parse(line));
    assert.equal(parsed[0].type, 'session_started');
    assert.ok(parsed.some(ev => ev.type === 'delta' && ev.channel === 'text' && ev.delta === 'All tests '), JSON.stringify(parsed));
    assert.ok(parsed.some(ev => ev.type === 'command_output' && ev.delta === 'ok 1\n'), JSON.stringify(parsed));
    assert.ok(parsed.some(ev => ev.type === 'command_output' && ev.mode === 'append' && ev.delta === 'hub chunk\n' && ev.totalBytes === 15), JSON.stringify(parsed));
    assert.ok(parsed.some(ev => ev.type === 'agent_end'), JSON.stringify(parsed));
    const final = parsed.at(-1);
    assert.equal(final.type, 'result');
    assert.equal(final.finalReply, 'All tests passed');
    assert.equal(final.exitCode, 0);
  } finally {
    if (prevUrl === undefined) delete process.env.AUX_DAEMON_URL;
    else process.env.AUX_DAEMON_URL = prevUrl;
    wss.close();
    await new Promise(resolve => server.close(resolve));
  }
});
