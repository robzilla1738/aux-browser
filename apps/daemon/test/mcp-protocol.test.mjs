// MCP Protocol Parity regression tests:
// - Recursive nested schema `\_` unescaping
// - Rich `mcpResultToAgentContent` (audio, embedded resource, embedded image resource, resource_link)
// - Legacy SSEClientTransport fallback when Streamable HTTP responds 404/405
// - onprogress forwarding -> onUpdate, elicitation/create (form & url), roots/list, sampling/createMessage access gating,
//   notifications/tools/list_changed live refresh, Resources & Prompts tRPC endpoints, and MCP server instructions.
import assert from 'node:assert/strict';
import http from 'node:http';
import {writeFileSync} from 'node:fs';
import path from 'node:path';
import {after, test} from 'node:test';
import {REPO, startTestDaemon, tempHome} from './helpers.mjs';

const mcp = await import(new URL('../src/mcp/mcp.ts', import.meta.url).href);
const {create: createMcpManager} = await import(new URL('../../../vendor/aux-daemon/mcp/manager.mjs', import.meta.url).href);
const SDK = path.join(REPO, 'apps/daemon/node_modules/@modelcontextprotocol/sdk/dist/esm');
const {Client} = await import(path.join(SDK, 'client/index.js'));
const {StdioClientTransport} = await import(path.join(SDK, 'client/stdio.js'));
const {SSEClientTransport} = await import(path.join(SDK, 'client/sse.js'));
const {StreamableHTTPClientTransport} = await import(path.join(SDK, 'client/streamableHttp.js'));
const {UnauthorizedError} = await import(path.join(SDK, 'client/auth.js'));
const {
  McpError, ErrorCode, CallToolResultSchema, ListRootsRequestSchema,
  ElicitRequestSchema, CreateMessageRequestSchema, ToolListChangedNotificationSchema,
} = await import(path.join(SDK, 'types.js'));

const made = tempHome('aux-mcp-');
after(made.remove);

const fullServerScript = path.join(made.home, 'full-mcp-server.mjs');
writeFileSync(fullServerScript, `
let refreshed = false;
let nextReqId = 1;
const pending = new Map();
const send = msg => process.stdout.write(JSON.stringify({jsonrpc: '2.0', ...msg}) + '\\n');
const askClient = (method, params) => new Promise((resolve, reject) => {
  const id = 'srv-' + (nextReqId++);
  pending.set(id, {resolve, reject});
  send({id, method, params});
});

let buf = '';
process.stdin.on('data', chunk => {
  buf += chunk;
  for (let nl = buf.indexOf('\\n'); nl >= 0; nl = buf.indexOf('\\n')) {
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.id !== undefined && !msg.method) {
      const p = pending.get(msg.id);
      if (p) {
        pending.delete(msg.id);
        if (msg.error) p.reject(new Error(msg.error.message || 'client error'));
        else p.resolve(msg.result);
      }
      continue;
    }
    if (msg.id === undefined) continue;
    void handle(msg).then(
      result => {
        send({id: msg.id, result});
        if (msg.params?.name === 'slow_progress') process.stdout.uncork();
      },
      error => send({id: msg.id, error: {code: -32000, message: error?.message || String(error)}}),
    );
  }
});

async function handle({method, params}) {
  if (method === 'initialize') {
    return {
      protocolVersion: params.protocolVersion,
      capabilities: {tools: {listChanged: true}, resources: {}, prompts: {}},
      serverInfo: {name: 'protocol-test', version: '1.0.0'},
      instructions: 'Always pass workspace_id when querying docs.',
    };
  }
  if (method === 'ping') return {};
  if (method === 'tools/list') {
    const base = [
      {name: 'slow_progress', description: 'Emits progress', inputSchema: {type: 'object', properties: {}}},
      {name: 'ask_form', description: 'Elicits form', inputSchema: {type: 'object', properties: {}}},
      {name: 'ask_url', description: 'Elicits url', inputSchema: {type: 'object', properties: {}}},
      {name: 'check_roots', description: 'Reads client roots', inputSchema: {type: 'object', properties: {}}},
      {name: 'do_sample', description: 'Requests sampling', inputSchema: {type: 'object', properties: {}}},
      {name: 'trigger_refresh', description: 'Adds tool and notifies', inputSchema: {type: 'object', properties: {}}},
    ];
    if (refreshed) base.push({name: 'beta_search', description: 'Dynamically added tool', inputSchema: {type: 'object', properties: {}}});
    return {tools: base};
  }
  if (method === 'resources/list') {
    if (!params?.cursor) {
      return {
        resources: [{uri: 'docs://guide/intro', name: 'intro', title: 'Intro Guide', mimeType: 'text/markdown'}],
        nextCursor: 'page2',
      };
    }
    return {resources: [{uri: 'docs://guide/api', name: 'api', mimeType: 'text/plain'}]};
  }
  if (method === 'resources/templates/list') {
    return {resourceTemplates: [{uriTemplate: 'docs://guide/{slug}', name: 'guide', description: 'Fetch any guide by slug'}]};
  }
  if (method === 'resources/read') {
    return {contents: [{uri: params.uri, mimeType: 'text/markdown', text: '# Loaded ' + params.uri}]};
  }
  if (method === 'prompts/list') {
    return {prompts: [{name: 'summarize', title: 'Summarize', description: 'Summarize a topic', arguments: [{name: 'topic', required: true}]}]};
  }
  if (method === 'prompts/get') {
    const topic = params.arguments?.topic || 'general';
    return {
      description: 'Summary prompt',
      messages: [
        {role: 'user', content: {type: 'text', text: 'Summarize: ' + topic}},
        {role: 'user', content: {type: 'resource', resource: {uri: 'docs://ref', text: 'Ref body'}}},
      ],
    };
  }
  if (method === 'tools/call') {
    if (params.name === 'slow_progress') {
      // Deliver both notifications and the reply together, as a busy host
      // can receive them even when the server writes at distinct times.
      process.stdout.cork();
      const token = params._meta?.progressToken;
      if (token !== undefined) {
        send({method: 'notifications/progress', params: {progressToken: token, progress: 1, total: 2, message: 'Step 1'}});
        send({method: 'notifications/progress', params: {progressToken: token, progress: 2, total: 2, message: 'Step 2'}});
      }
      return {content: [{type: 'text', text: 'progress-complete'}]};
    }
    if (params.name === 'ask_form') {
      const res = await askClient('elicitation/create', {
        mode: 'form',
        message: 'Configure deployment',
        requestedSchema: {
          type: 'object',
          properties: {
            env: {type: 'string', title: 'Environment', enum: ['staging', 'prod']},
            confirm: {type: 'boolean', title: 'Dry run?'},
            replicas: {type: 'integer', title: 'Replicas'},
          },
          required: ['env'],
        },
      });
      return {content: [{type: 'text', text: JSON.stringify(res)}]};
    }
    if (params.name === 'ask_url') {
      const res = await askClient('elicitation/create', {
        mode: 'url',
        elicitationId: 'elicit-sso-1',
        message: 'Finish SSO in browser',
        url: 'https://example.com/sso',
      });
      return {content: [{type: 'text', text: JSON.stringify(res)}]};
    }
    if (params.name === 'check_roots') {
      const res = await askClient('roots/list', {});
      return {content: [{type: 'text', text: JSON.stringify(res)}]};
    }
    if (params.name === 'do_sample') {
      const res = await askClient('sampling/createMessage', {
        messages: [{role: 'user', content: {type: 'text', text: 'Say hello'}}],
        maxTokens: 64,
      });
      return {content: [{type: 'text', text: JSON.stringify(res)}]};
    }
    if (params.name === 'trigger_refresh') {
      refreshed = true;
      send({method: 'notifications/tools/list_changed', params: {}});
      return {content: [{type: 'text', text: 'refreshed'}]};
    }
  }
  throw new Error('Unhandled method: ' + method);
}
`);

test('unescapeSchemaPatterns recursively unescapes \\_ across nested objects, arrays, unions, and $defs while preserving \\\\_', () => {
  const schema = {
    type: 'object',
    properties: {
      top: {type: 'string', pattern: '^foo\\_bar$'},
      keepEscaped: {type: 'string', pattern: '^foo\\\\_bar$'},
      nested: {
        type: 'object',
        additionalProperties: {type: 'string', pattern: '^add\\_prop$'},
        properties: {
          arr: {type: 'array', items: {type: 'string', pattern: '^arr\\_item$'}},
          union: {anyOf: [{type: 'string', pattern: '^u\\_1$'}, {type: 'number'}]},
        },
      },
    },
    $defs: {
      shared: {type: 'string', pattern: '^def\\_val$'},
    },
  };
  // Verify cycle safety too.
  schema.properties.self = schema;
  mcp.unescapeSchemaPatterns(schema);
  assert.equal(schema.properties.top.pattern, '^foo_bar$');
  assert.equal(schema.properties.keepEscaped.pattern, '^foo\\\\_bar$');
  assert.equal(schema.properties.nested.additionalProperties.pattern, '^add_prop$');
  assert.equal(schema.properties.nested.properties.arr.items.pattern, '^arr_item$');
  assert.equal(schema.properties.nested.properties.union.anyOf[0].pattern, '^u_1$');
  assert.equal(schema.$defs.shared.pattern, '^def_val$');
});

test('mcpResultToAgentContent formats audio, embedded text/binary/image resources, and resource_link cleanly', async () => {
  const parts = await mcp.mcpResultToAgentContent({
    content: [
      {type: 'audio', data: 'AAAA', mimeType: 'audio/mpeg'},
      {type: 'resource', resource: {uri: 'file:///note.md', mimeType: 'text/markdown', text: 'Hello'}},
      {type: 'resource', resource: {uri: 'file:///shot.png', mimeType: 'image/png', blob: 'iVBORw=='}},
      {type: 'resource', resource: {uri: 'file:///raw.bin', mimeType: 'application/octet-stream', blob: 'AAAAAA=='}},
      {type: 'resource_link', name: 'spec', title: 'API Spec', uri: 'https://example.com/spec', mimeType: 'text/html', description: 'Full API docs'},
    ],
  });
  assert.deepEqual(parts, [
    {type: 'text', text: '[Audio: audio/mpeg, 3 bytes]'},
    {type: 'text', text: '[Resource: file:///note.md (text/markdown)]\nHello'},
    {type: 'image', data: 'iVBORw==', mimeType: 'image/png'},
    {type: 'text', text: '[Resource: file:///raw.bin (application/octet-stream, 4 bytes)]'},
    {type: 'text', text: '[Resource link: API Spec (https://example.com/spec) · text/html — Full API docs]'},
  ]);
});

test('McpManager falls back to legacy SSEClientTransport when Streamable HTTP returns 405', async () => {
  const sseClients = new Set();
  const httpServer = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (req.method === 'POST' && url.pathname === '/mcp') {
      res.writeHead(405, {'Content-Type': 'application/json'});
      res.end(JSON.stringify({error: 'Method Not Allowed'}));
      return;
    }
    if (req.method === 'GET' && url.pathname === '/mcp') {
      res.writeHead(200, {'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive'});
      res.write('event: endpoint\ndata: /messages\n\n');
      sseClients.add(res);
      req.on('close', () => sseClients.delete(res));
      return;
    }
    if (req.method === 'POST' && url.pathname === '/messages') {
      let body = '';
      req.on('data', c => { body += c; });
      req.on('end', () => {
        const msg = JSON.parse(body);
        res.writeHead(202).end();
        if (msg.id === undefined) return;
        let result = {};
        if (msg.method === 'initialize') {
          result = {protocolVersion: msg.params.protocolVersion, capabilities: {tools: {}}, serverInfo: {name: 'legacy-sse', version: '1.0'}};
        } else if (msg.method === 'tools/list') {
          result = {tools: [{name: 'sse_ping', description: 'Ping over SSE', inputSchema: {type: 'object', properties: {}}}]};
        } else if (msg.method === 'tools/call') {
          result = {content: [{type: 'text', text: 'pong-from-sse'}]};
        }
        const payload = `event: message\ndata: ${JSON.stringify({jsonrpc: '2.0', id: msg.id, result})}\n\n`;
        for (const stream of sseClients) stream.write(payload);
      });
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise(resolve => httpServer.listen(0, '127.0.0.1', resolve));
  const {port} = httpServer.address();
  const McpManager = createMcpManager({
    mcpManager: {
      ...mcp, Client, StdioClientTransport, SSEClientTransport, StreamableHTTPClientTransport,
      McpError, ErrorCode, CallToolResultSchema, ListRootsRequestSchema, ElicitRequestSchema,
      CreateMessageRequestSchema, ToolListChangedNotificationSchema, UnauthorizedError, DAEMON_VERSION: '1.0.0',
    },
  });
  const manager = new McpManager({
    servers: {legacy: {enabled: true, transport: 'streamable-http', url: `http://127.0.0.1:${port}/mcp`, auth: {type: 'none'}}},
  });
  try {
    const listed = await manager.listTools();
    assert.deepEqual(listed.failures, {});
    assert.deepEqual(listed.tools.map(t => t.tool.name), ['sse_ping']);
    const callRes = await manager.callTool('legacy', 'sse_ping', {});
    assert.deepEqual(callRes.content, [{type: 'text', text: 'pong-from-sse'}]);
  } finally {
    await manager.shutdown();
    for (const stream of sseClients) stream.end();
    await new Promise(resolve => httpServer.close(resolve));
  }
});

test('McpManager + createMcpAgentTools: progress, elicitation (form/url), roots, sampling gating, and tools/list_changed', async () => {
  const roots = [{uri: 'file:///workspace/alpha', name: 'Alpha'}];
  const toolChanges = [];
  const McpManager = createMcpManager({
    mcpManager: {
      ...mcp, Client, StdioClientTransport, SSEClientTransport, StreamableHTTPClientTransport,
      McpError, ErrorCode, CallToolResultSchema, ListRootsRequestSchema, ElicitRequestSchema,
      CreateMessageRequestSchema, ToolListChangedNotificationSchema, UnauthorizedError, DAEMON_VERSION: '1.0.0',
      getRoots: () => roots,
      onToolsChanged: change => { toolChanges.push(change); },
    },
  });
  const manager = new McpManager({
    servers: {wave: {enabled: true, transport: 'stdio', command: process.execPath, args: [fullServerScript], env: {}}},
  }, {accountId: 0});
  try {
    const listed = await manager.listTools();
    assert.deepEqual(listed.failures, {});
    assert.equal(listed.instructions?.wave, 'Always pass workspace_id when querying docs.');

    let sampleCalls = 0;
    const caller = {
      callTool: (server, name, input, signal, opts) => manager.callTool(server, name, input, signal, opts),
      sample: async params => {
        sampleCalls++;
        return {role: 'assistant', content: {type: 'text', text: `sampled:${params.messages.length}`}, model: 'test/mock', stopReason: 'endTurn'};
      },
    };

    const elicited = [];
    const approvals = [];
    const buildTools = (mode, {allowApproval = true} = {}) => mcp.createMcpAgentTools(caller, listed.tools, {
      session: {permissionMode: mode},
      suspend: async (_kind, _id, req) => {
        approvals.push(req.scope);
        return {verdict: allowApproval ? 'allow' : 'deny'};
      },
      askQuestion: async (_id, req) => {
        elicited.push(req);
        if (req.mcpElicitation?.mode === 'url') {
          return {answers: [{answer: 'Continue', selectedIndices: [0]}]};
        }
        return {
          answers: [
            {answer: 'prod', selectedIndices: [1]},
            {answer: 'Yes', selectedIndices: [0]},
            {answer: '3'},
          ],
        };
      },
    });

    const guardTools = new Map(buildTools('guard').map(t => [t.name, t]));

    // 1. Progress forwarding -> onUpdate
    const updates = [];
    const progRes = await guardTools.get('mcp__wave__slow_progress').execute('call-prog', {}, undefined, u => updates.push(u));
    assert.equal(progRes.isError, false);
    assert.equal(updates.length, 2);
    assert.deepEqual(updates[0].details.mcpProgress, {progress: 1, total: 2, message: 'Step 1'});
    assert.equal(updates[0].details.outputDelta, 'Step 1\n');

    // 2. Elicitation (form mode)
    const formRes = await guardTools.get('mcp__wave__ask_form').execute('call-form', {});
    assert.equal(formRes.isError, false);
    assert.deepEqual(JSON.parse(formRes.content[0].text), {
      action: 'accept',
      content: {env: 'prod', confirm: true, replicas: 3},
    });
    assert.equal(elicited[0].mcpElicitation.mode, 'form');

    // 3. Elicitation (url mode) + suspend('ask-user-question') passthrough path
    const urlRes = await guardTools.get('mcp__wave__ask_url').execute('call-url', {});
    assert.equal(urlRes.isError, false);
    assert.deepEqual(JSON.parse(urlRes.content[0].text), {action: 'accept'});
    assert.equal(elicited[1].mcpElicitation.url, 'https://example.com/sso');
    assert.equal(elicited[1].mcpElicitation.elicitationId, 'elicit-sso-1');
    const passthroughSeen = [];
    const ptTools = new Map(mcp.createMcpAgentTools(caller, listed.tools, {
      session: {permissionMode: 'guard'},
      suspend: async (kind, _id, req) => {
        passthroughSeen.push({kind, req});
        return {answers: [{answer: 'Decline', selectedIndices: [1]}]};
      },
    }).map(t => [t.name, t]));
    const ptUrlRes = await ptTools.get('mcp__wave__ask_url').execute('call-url-pt', {});
    assert.equal(ptUrlRes.isError, false);
    assert.deepEqual(JSON.parse(ptUrlRes.content[0].text), {action: 'decline'});
    assert.equal(passthroughSeen[0].kind, 'ask-user-question');

    // 4. Roots
    const rootsRes = await guardTools.get('mcp__wave__check_roots').execute('call-roots', {});
    assert.deepEqual(JSON.parse(rootsRes.content[0].text), {roots});

    // 5. Sampling access gating:
    // - guard + allow: asks approval then runs sample
    const sampleGuard = await guardTools.get('mcp__wave__do_sample').execute('call-s1', {});
    assert.equal(sampleGuard.isError, false);
    assert.equal(approvals.length, 1);
    assert.equal(approvals[0].tool, 'mcp__wave__sampling');
    assert.equal(sampleCalls, 1);
    // - guard + deny: does NOT run sample
    const guardDenyTools = new Map(buildTools('guard', {allowApproval: false}).map(t => [t.name, t]));
    const sampleDenied = await guardDenyTools.get('mcp__wave__do_sample').execute('call-s2', {});
    assert.equal(sampleDenied.isError, true);
    assert.equal(sampleCalls, 1);
    // - full-access: runs sample directly with ZERO extra approval cards
    const fullTools = new Map(buildTools('full-access').map(t => [t.name, t]));
    const sampleFull = await fullTools.get('mcp__wave__do_sample').execute('call-s3', {});
    assert.equal(sampleFull.isError, false);
    assert.equal(approvals.length, 2, 'full-access must not raise an approval card');
    assert.equal(sampleCalls, 2);
    // - read-only (with tool explicitly allowed so it can execute): sampling itself is still blocked in read-only mode
    const roTools = new Map(mcp.createMcpAgentTools(caller, listed.tools, {
      session: {permissionMode: 'read-only'},
      allowed: name => name === 'mcp__wave__do_sample',
    }).map(t => [t.name, t]));
    const sampleRo = await roTools.get('mcp__wave__do_sample').execute('call-s4', {});
    assert.equal(sampleRo.isError, true);
    assert.equal(sampleCalls, 2);

    // 6. Server-pushed notifications/tools/list_changed triggers live refresh
    await guardTools.get('mcp__wave__trigger_refresh').execute('call-ref', {});
    const deadline = Date.now() + 3000;
    while (!toolChanges.length && Date.now() < deadline) await new Promise(r => setTimeout(r, 25));
    assert.equal(toolChanges.length, 1);
    assert.equal(toolChanges[0].tools.some(t => t.name === 'beta_search'), true);
  } finally {
    await manager.shutdown();
  }
});

test('through the daemon: Resources, Prompts, MCP server instructions, and session exclusions', async () => {
  const server = await startTestDaemon();
  try {
    const api = await server.running.api();
    const caller = api.core.createCallerFactory(api.router)({honoCtx: undefined, clientKind: undefined});
    const A = {accountId: 0};

    await caller.mcp.saveServer({
      ...A,
      name: 'docs',
      server: {enabled: true, transport: 'stdio', command: process.execPath, args: [fullServerScript], env: {}},
    });
    await caller.mcp.setEnabled({...A, name: 'docs', enabled: true});

    // Resources (paginated) + Templates + Read
    const resList = await caller.mcp.listResources({...A});
    assert.deepEqual(resList.failures, {});
    assert.deepEqual(resList.resources.map(r => r.uri), ['docs://guide/intro', 'docs://guide/api']);

    const tmplList = await caller.mcp.listResourceTemplates({...A});
    assert.deepEqual(tmplList.templates.map(t => t.uriTemplate), ['docs://guide/{slug}']);

    const read = await caller.mcp.readResource({...A, server: 'docs', uri: 'docs://guide/intro'});
    assert.equal(read.contents[0].text, '# Loaded docs://guide/intro');

    // Prompts + Get
    const promptList = await caller.mcp.listPrompts({...A});
    assert.deepEqual(promptList.prompts.map(p => `${p.server}:${p.name}`), ['docs:summarize']);

    const gotPrompt = await caller.mcp.getPrompt({...A, server: 'docs', name: 'summarize', arguments: {topic: 'MCP'}});
    assert.equal(gotPrompt.description, 'Summary prompt');
    assert.equal(gotPrompt.text, 'Summarize: MCP\n\nRef body');

    // Session exclusion hides resources/prompts when sessionId omits that server
    const chat = await caller.sessions.create({...A, runtimeConfig: {mcpOff: ['docs']}});
    const filteredRes = await caller.mcp.listResources({...A, sessionId: chat.id});
    assert.deepEqual(filteredRes.resources, []);

    // Verify daemon persisted MCP server `instructions` in SQLite schema cache and `mcpRuntime.instructions()` formats them
    const savedMcp = await caller.settings.get({...A, key: 'mcp'});
    const cacheDbPath = path.join(server.home, 'control', 'cache', 'mcp-schemas.db');
    const cache = mcp.createMcpSchemaCache(cacheDbPath);
    try {
      const hash = mcp.mcpConfigHash('docs', savedMcp.servers.docs, 0);
      const cached = cache.get(hash);
      assert.equal(cached?.instructions, 'Always pass workspace_id when querying docs.');
    } finally {
      cache.close();
    }

    const {mcpRuntime} = await import(new URL('../src/namespaces/mcp.ts', import.meta.url).href);
    const {EventEmitter} = await import('node:events');
    const mockDaemon = {
      port: server.port,
      config: {controlHome: path.join(server.home, 'control'), version: '1.0.0'},
      bus: new EventEmitter(),
      data: {accounts: {requireAccount() {}}},
      onStop() {},
    };
    const mockSettings = {
      get(key) {
        if (key === 'mcp') return savedMcp;
        if (key === 'projectMcpOff') return {};
        return undefined;
      },
      setAsync: async (_key, fn) => ({settings: fn(savedMcp)}),
    };
    const runtime = await mcpRuntime(mockDaemon, {settings: () => mockSettings, stateDb: () => ({}), stores: {}});
    try {
      const instrText = runtime.instructions(0);
      assert.match(instrText, /## MCP server instructions/);
      assert.match(instrText, /### docs/);
      assert.match(instrText, /Always pass workspace_id when querying docs\./);
      assert.ok(runtime.instructionsKey(0).length > 0);
      assert.equal(runtime.instructions(0, {runtimeConfig: {mcpOff: ['docs']}}), '');
      const tools = runtime.tools(0, {session: {permissionMode: 'full-access'}});
      assert.equal(tools[0]?.mcpInstructions, 'Always pass workspace_id when querying docs.');
    } finally {
      runtime.schemaCache.close();
    }
  } finally {
    await server.close();
  }
});
