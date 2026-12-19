import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {test} from 'node:test';

test('Cursor SDK uses native image input and only the Aux tool family', async () => {
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAIAAAD8GO2jAAAAKklEQVR4nGOYGFRIU8QwasGoBaMWjFowasGoBaMWjFowasGoBaMWDBULAG9ZUEyNXMxvAAAAAElFTkSuQmCC', 'base64');
  const calls = [];
  const fixture = createServer(async (request, response) => {
    const chunks = [];
    for await (const bytes of request) chunks.push(bytes);
    calls.push({url: request.url, body: Buffer.concat(chunks), tools: request.headers['x-cursor-agent-allowed-tools']});
    if (request.url === '/v1/models' || request.url === '/auth/exchange_user_api_key') {
      response.writeHead(200, {'content-type': 'application/json'});
      response.end(JSON.stringify(request.url === '/v1/models'
        ? {items: [{id: 'auto', displayName: 'Auto'}]} : {accessToken: 'cursor-fixture-token'}));
      return;
    }
    if (request.url === '/agent.v1.AgentService/RunSSE') {
      // A valid Connect end envelope. The fixture inspects the outbound prompt
      // and then ends the synthetic model request.
      const end = Buffer.from('{}'), header = Buffer.alloc(5);
      header[0] = 2;
      header.writeUInt32BE(end.length, 1);
      response.writeHead(200, {'content-type': 'application/connect+proto'});
      response.end(Buffer.concat([header, end]));
      return;
    }
    response.writeHead(200, {'content-type': 'application/proto'});
    response.end();
  });
  await new Promise(resolve => fixture.listen(0, '127.0.0.1', resolve));
  const origin = 'http://127.0.0.1:' + fixture.address().port;
  process.env.CURSOR_BACKEND_URL = origin;
  process.env.CURSOR_API_BASE_URL = origin;
  const cwd = mkdtempSync(path.join(tmpdir(), 'aux-cursor-sdk-wire-'));
  try {
    const {Agent, Cursor, emptyFs} = await import('@cursor/sdk');
    Cursor.configure({local: {useHttp1ForAgent: true}});
    const {runTurn} = await import('../../src/provider-cli/drivers.mjs');
    const image = {mimeType: 'image/png', data: png.toString('base64')};
    const events = [];
    const request = {provider: 'cursor-sdk', cwd, prompt: 'A screenshot of the project', images: [image], sdkApiKey: 'fixture-cursor-key',
      idleTimeoutMs: 5000, sdkTools: () => ({read_file: {description: 'Read an approved file', inputSchema: {type: 'object'},
        execute: () => ({content: [{type: 'text', text: 'Fixture'}]})}})};
    for await (const event of runTurn(request)) events.push(event);
    const runs = calls.filter(call => /\/(?:RunSSE|BidiAppend)$/.test(call.url));
    assert.ok(runs.length >= 2);
    assert.deepEqual([...new Set(runs.map(call => call.tools))], ['mcp_tool_call,get_mcp_tools_tool_call']);
    assert.ok(runs.some(call => call.body.includes(Buffer.from(png.toString('hex')))));
    assert.ok(runs.some(call => call.body.includes(Buffer.from(Buffer.from(request.prompt).toString('hex')))));
    assert.ok(events.some(event => event.type === 'session' && event.id.startsWith('agent-')));
    await assert.rejects(Agent.create({apiKey: request.sdkApiKey, model: {id: 'auto'}, tools: ['shell'],
      local: {cwd, fs: emptyFs(), settingSources: []}}), /filesystem|file.system|unsupported|cannot/i);
  } finally {
    fixture.closeAllConnections();
    await new Promise(resolve => fixture.close(resolve));
    rmSync(cwd, {recursive: true, force: true});
  }
});
