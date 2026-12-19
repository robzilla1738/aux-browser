import {randomUUID} from 'node:crypto';

export const MCP_PROTOCOL_VERSION = '2025-03-26';

export const PORTABLE_MCP_TOOLS = Object.freeze([
  {
    name: 'open',
    description: 'Open a URL in Aux on the connected Mac (optionally targeting a specific browser profile or Space).',
    inputSchema: {
      type: 'object',
      properties: {
        url: {type: 'string', description: 'HTTP(S) URL to open.'},
        profile: {type: 'string', description: 'Optional browser profile id or name.'},
        space: {type: 'string', description: 'Optional Space id or name.'},
      },
      required: ['url'],
    },
  },
  {
    name: 'tabs',
    description: 'List open tabs and browser profiles in Aux.',
    inputSchema: {
      type: 'object',
      properties: {
        profile: {type: 'string', description: 'Optional browser profile id or name.'},
        space: {type: 'string', description: 'Optional Space id or name.'},
      },
    },
  },
  {
    name: 'spaces',
    description: 'List Spaces configured in Aux.',
    inputSchema: {type: 'object', properties: {}},
  },
  {
    name: 'chats',
    description: 'List recent Aux chats/sessions.',
    inputSchema: {
      type: 'object',
      properties: {
        projectId: {type: 'string', description: 'Optional Project id filter.'},
        limit: {type: 'integer', minimum: 1, maximum: 200, description: 'Maximum chats to return (default 25).'},
      },
    },
  },
  {
    name: 'status',
    description: 'Check Aux Remote Control status, connected browser profiles, and active chat count.',
    inputSchema: {type: 'object', properties: {}},
  },
  {
    name: 'resolve',
    description: 'Resolve which Aux profile and Space handle a given HTTP(S) URL.',
    inputSchema: {
      type: 'object',
      properties: {
        url: {type: 'string', description: 'HTTP(S) URL to resolve.'},
        profile: {type: 'string'},
        space: {type: 'string'},
      },
      required: ['url'],
    },
  },
  {
    name: 'ask',
    description: 'Send a prompt to Aux (starting a new thread or continuing an existing `sessionId`) and wait for its reply.',
    inputSchema: {
      type: 'object',
      properties: {
        prompt: {type: 'string', description: 'Prompt text to send to Aux.'},
        sessionId: {type: 'string', description: 'Optional existing chat/session id to continue.'},
        projectId: {type: 'string', description: 'Optional Project id for a new chat.'},
        cwd: {type: 'string', description: 'Optional working directory.'},
        model: {type: 'string', description: 'Optional provider/modelId string.'},
        permissionMode: {type: 'string', enum: ['read-only', 'guard', 'full-access']},
        timeoutMs: {type: 'integer', minimum: 1000, maximum: 600000},
      },
      required: ['prompt'],
    },
  },
  {
    name: 'project_list',
    description: 'List Aux Projects on the connected Mac.',
    inputSchema: {type: 'object', properties: {}},
  },
  {
    name: 'project_models',
    description: 'List models available in Aux (optionally scoped to a Project).',
    inputSchema: {
      type: 'object',
      properties: {
        projectId: {type: 'string', description: 'Optional Project id.'},
      },
    },
  },
  {
    name: 'project_launch',
    description: 'Launch a new agent task/chat inside an Aux Project.',
    inputSchema: {
      type: 'object',
      properties: {
        projectId: {type: 'string', description: 'Target Project id.'},
        prompt: {type: 'string', description: 'Initial task prompt.'},
        cwd: {type: 'string', description: 'Optional subfolder inside the Project.'},
        worktree: {type: 'boolean', description: 'Start in a fresh git worktree.'},
        model: {type: 'string', description: 'Optional provider/modelId string.'},
        permissionMode: {type: 'string', enum: ['read-only', 'guard', 'full-access']},
      },
      required: ['projectId', 'prompt'],
    },
  },
  {
    name: 'project_tasks',
    description: 'List tasks/chats belonging to an Aux Project.',
    inputSchema: {
      type: 'object',
      properties: {
        projectId: {type: 'string', description: 'Target Project id.'},
        limit: {type: 'integer', minimum: 1, maximum: 200},
      },
      required: ['projectId'],
    },
  },
  {
    name: 'project_status',
    description: 'Inspect the current status and latest turn of a Project task/chat.',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: {type: 'string', description: 'Chat/task session id.'},
      },
      required: ['sessionId'],
    },
  },
  {
    name: 'project_stop',
    description: 'Stop/interrupt a running Project task/chat.',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: {type: 'string', description: 'Chat/task session id to interrupt.'},
      },
      required: ['sessionId'],
    },
  },
  {
    name: 'browser_console',
    description: 'Inspect or clear browser console messages, exceptions, and unhandled rejections (via an active chat session or the live browser REPL).',
    inputSchema: {
      type: 'object',
      properties: {
        action: {type: 'string', enum: ['read', 'clear'], description: 'Default "read".'},
        sessionId: {type: 'string', description: 'Optional chat session id to read console logs from.'},
        url: {type: 'string', description: 'Optional URL to navigate to before reading console output.'},
        levels: {type: 'array', items: {type: 'string', enum: ['log', 'info', 'warn', 'error', 'debug', 'exception']}},
        limit: {type: 'integer', minimum: 1, maximum: 500},
      },
    },
  },
  {
    name: 'browser_network',
    description: 'Inspect HTTP/WebSocket/SSE network activity or configure request mocking, network/CPU throttling, or device/media emulation.',
    inputSchema: {
      type: 'object',
      properties: {
        action: {type: 'string', enum: ['read', 'start', 'stop', 'mock', 'unmock', 'throttle', 'emulate'], description: 'Default "read".'},
        sessionId: {type: 'string', description: 'Optional chat session id for `read`.'},
        url: {type: 'string', description: 'Optional URL to open before inspecting network.'},
        failedOnly: {type: 'boolean'},
        filter: {type: 'string'},
        limit: {type: 'integer', minimum: 1, maximum: 500},
        pattern: {type: 'string', description: 'URL glob pattern for `mock`.'},
        status: {type: 'integer', description: 'HTTP status code for `mock`.'},
        body: {type: 'string', description: 'Mock response body.'},
        preset: {type: 'string', description: 'Throttle preset (e.g. "slow-3g", "fast-3g", "offline", "none").'},
        cpuRate: {type: 'number', description: 'CPU slowdown multiplier for `throttle`.'},
        colorScheme: {type: 'string', enum: ['light', 'dark', 'no-preference']},
      },
    },
  },
  {
    name: 'browser_snapshot',
    description: 'Capture a structured page/accessibility snapshot of the active Aux browser tab (optionally navigating to `url` first).',
    inputSchema: {
      type: 'object',
      properties: {
        url: {type: 'string', description: 'Optional URL to navigate to before snapshotting.'},
        selector: {type: 'string', description: 'Optional CSS selector to scope snapshot.'},
      },
    },
  },
  {
    name: 'browser_screenshot',
    description: 'Capture a PNG screenshot of the active Aux browser tab (optionally navigating to `url` first).',
    inputSchema: {
      type: 'object',
      properties: {
        url: {type: 'string', description: 'Optional URL to navigate to first.'},
        fullPage: {type: 'boolean', description: 'Capture full scrollable page.'},
      },
    },
  },
  {
    name: 'browser_eval',
    description: 'Run JavaScript in Aux’s persistent browser REPL sandbox (full access to `page`, `browser`, `console`, `network`, etc.).',
    inputSchema: {
      type: 'object',
      properties: {
        code: {type: 'string', description: 'JavaScript code to evaluate in the browser REPL.'},
        timeoutMs: {type: 'integer', minimum: 1000, maximum: 300000},
      },
      required: ['code'],
    },
  },
  {
    name: 'playbooks',
    description: 'List or execute compiled deterministic ($0 LLM) Aux browser Playbooks.',
    inputSchema: {
      type: 'object',
      properties: {
        action: {type: 'string', enum: ['list', 'run'], description: 'Default "list".'},
        id: {type: 'string', description: 'Playbook id or slug (required for `run`).'},
        space: {type: 'string'},
        params: {type: 'object', additionalProperties: {type: 'string'}},
        selfHeal: {type: 'boolean'},
      },
    },
  },
  {
    name: 'swarm',
    description: 'List, inspect, start, post to, or stop multi-agent Aux Swarms.',
    inputSchema: {
      type: 'object',
      properties: {
        action: {type: 'string', enum: ['list', 'status', 'start', 'post', 'stop'], description: 'Default "list".'},
        swarmId: {type: 'string', description: 'Swarm id (for status, post, stop).'},
        prompt: {type: 'string', description: 'Prompt (for start).'},
        title: {type: 'string', description: 'Optional swarm title (for start).'},
        sessionId: {type: 'string', description: 'Optional coordinator session id (for start).'},
        text: {type: 'string', description: 'Board message text (for post; supports @mentions).'},
        channel: {type: 'string', description: 'Optional board channel (for post).'},
        archived: {type: 'boolean', description: 'Include archived swarms (for list).'},
      },
    },
  },
]);

function parseModelString(model) {
  if (!model || typeof model !== 'string') return undefined;
  const at = model.indexOf('/');
  if (at <= 0 || at === model.length - 1) return undefined;
  return {provider: model.slice(0, at), modelId: model.slice(at + 1)};
}

function jsonText(value) {
  return {content: [{type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value, null, 2)}]};
}

/** Creates a stateful handler for all portable `aux mcp` JSON-RPC 2.0 requests. */
export function createPortableMcpHandler({rpc, profile, controller, serverVersion = '1.5.1'}) {
  let replId;
  let replStarting;

  async function ensureRepl() {
    if (replId) return replId;
    if (!replStarting) {
      replStarting = rpc('cli.replStart', {
        ...(profile ? {profileId: profile} : {}),
        ...(controller ? {controller} : {}),
      }, 'POST').then(started => {
        replId = started.id;
        return replId;
      }).finally(() => {
        replStarting = undefined;
      });
    }
    return replStarting;
  }

  async function runRepl(code, timeoutMs) {
    const id = await ensureRepl();
    return rpc('cli.replRun', {
      id,
      code,
      runId: randomUUID(),
      ...(timeoutMs ? {timeout_ms: timeoutMs} : {}),
    }, 'POST');
  }

  async function close() {
    if (replStarting) await replStarting.catch(() => undefined);
    if (!replId) return;
    const id = replId;
    replId = undefined;
    await rpc('cli.replClose', {id}, 'POST').catch(() => undefined);
  }

  async function callTool(name, rawArgs = {}) {
    const args = rawArgs && typeof rawArgs === 'object' ? rawArgs : {};
    switch (name) {
      case 'open': {
        const res = await rpc('cli.browserRoute', {
          operation: 'open',
          url: String(args.url),
          ...(args.profile || profile ? {profile: String(args.profile ?? profile)} : {}),
          ...(args.space ? {space: String(args.space)} : {}),
          ...(controller ? {controller} : {}),
        }, 'POST');
        return jsonText(res);
      }
      case 'tabs': {
        const res = await rpc('cli.browserRoute', {
          operation: 'list',
          ...(args.profile || profile ? {profile: String(args.profile ?? profile)} : {}),
          ...(args.space ? {space: String(args.space)} : {}),
        }, 'POST');
        return jsonText(res);
      }
      case 'spaces': {
        const res = await rpc('spaces.list', {}, 'GET');
        return jsonText(res);
      }
      case 'chats': {
        const list = await rpc('sessions.list', {
          ...(args.limit ? {limit: Number(args.limit)} : {limit: 25}),
          ...(args.projectId ? {projectId: String(args.projectId)} : {}),
        }, 'GET');
        return jsonText(list);
      }
      case 'status': {
        const [rc, profiles, sessions] = await Promise.all([
          rpc('remoteControl.status', {}, 'GET').catch(e => ({error: e.message})),
          rpc('cli.browserProfiles', {}, 'GET').catch(() => []),
          rpc('sessions.list', {limit: 10}, 'GET').catch(() => []),
        ]);
        const list = Array.isArray(sessions) ? sessions : (sessions?.sessions ?? sessions?.items ?? []);
        return jsonText({remoteControl: rc, profiles, recentChats: list.length});
      }
      case 'resolve': {
        const res = await rpc('cli.browserRoute', {
          operation: 'resolve',
          url: String(args.url),
          ...(args.profile || profile ? {profile: String(args.profile ?? profile)} : {}),
          ...(args.space ? {space: String(args.space)} : {}),
        }, 'POST');
        return jsonText(res);
      }
      case 'ask': {
        const model = parseModelString(args.model);
        if (args.sessionId) {
          const res = await rpc('cli.threadSend', {
            sessionId: String(args.sessionId),
            message: String(args.prompt),
            wait: true,
            ...(args.timeoutMs ? {timeoutMs: Number(args.timeoutMs)} : {}),
          }, 'POST');
          return jsonText(res);
        }
        const res = await rpc('cli.threadStart', {
          prompt: String(args.prompt),
          wait: true,
          ...(args.projectId ? {projectId: String(args.projectId)} : {}),
          ...(args.cwd ? {cwd: String(args.cwd)} : {}),
          ...(model ? {model} : {}),
          ...(args.permissionMode ? {permissionMode: String(args.permissionMode)} : {}),
          ...(args.timeoutMs ? {timeoutMs: Number(args.timeoutMs)} : {}),
        }, 'POST');
        return jsonText(res);
      }
      case 'project_list': {
        return jsonText(await rpc('projects.list', {}, 'GET'));
      }
      case 'project_models': {
        const models = await rpc('models.listAvailable', {}, 'GET');
        return jsonText(models);
      }
      case 'project_launch': {
        const model = parseModelString(args.model);
        const res = await rpc('sessions.createAndPrompt', {
          projectId: String(args.projectId),
          requestId: randomUUID(),
          message: {role: 'user', content: String(args.prompt), timestamp: Date.now()},
          trigger: {type: 'user', source: 'cli'},
          ...(args.cwd ? {cwd: String(args.cwd)} : {}),
          ...(args.worktree ? {worktree: true} : {}),
          ...(args.permissionMode ? {permissionMode: String(args.permissionMode)} : {}),
          ...(model ? {model: {...model, thinkingLevel: 'high', fastMode: false}} : {}),
        }, 'POST');
        return jsonText(res);
      }
      case 'project_tasks': {
        const all = await rpc('sessions.list', {limit: Number(args.limit ?? 50)}, 'GET');
        const list = Array.isArray(all) ? all : (all?.sessions ?? all?.items ?? []);
        const filtered = list.filter(item => item?.projectId === args.projectId);
        return jsonText({projectId: args.projectId, tasks: filtered});
      }
      case 'project_status': {
        const sessionId = String(args.sessionId);
        const [session, turns] = await Promise.all([
          rpc('sessions.get', {sessionId}, 'GET'),
          rpc('sessions.turns.list', {sessionId, limit: 1}, 'GET').catch(() => null),
        ]);
        return jsonText({session, latestTurn: turns});
      }
      case 'project_stop': {
        return jsonText(await rpc('sessions.interrupt', {sessionId: String(args.sessionId)}, 'POST'));
      }
      case 'browser_console': {
        const action = args.action ?? 'read';
        if (args.sessionId && action === 'read') {
          return jsonText(await rpc('code.contextConsole', {
            sessionId: String(args.sessionId),
            ...(Array.isArray(args.levels) ? {levels: args.levels} : {}),
            ...(args.limit ? {limit: Number(args.limit)} : {}),
          }, 'GET'));
        }
        const nav = args.url ? `await page.goto(${JSON.stringify(String(args.url))});\n` : '';
        const code = action === 'clear'
          ? `${nav}await page.console.clear(); return {cleared: true};`
          : `${nav}const entries = await page.console.logs(${JSON.stringify({...(Array.isArray(args.levels) ? {levels: args.levels} : {}), ...(args.limit ? {limit: Number(args.limit)} : {})})}); return {entries};`;
        const res = await runRepl(code);
        return jsonText(res?.eval?.value ?? res);
      }
      case 'browser_network': {
        const action = args.action ?? 'read';
        if (args.sessionId && action === 'read') {
          return jsonText(await rpc('code.contextNetwork', {
            sessionId: String(args.sessionId),
            ...(args.failedOnly ? {failedOnly: true} : {}),
            ...(args.filter ? {filter: String(args.filter)} : {}),
            ...(args.limit ? {limit: Number(args.limit)} : {}),
            includeWebSockets: true,
          }, 'GET'));
        }
        const nav = args.url ? `await page.goto(${JSON.stringify(String(args.url))});\n` : '';
        let body = '';
        if (action === 'start') body = `await page.network.start(); return {recording: true};`;
        else if (action === 'stop') body = `return await page.network.stop();`;
        else if (action === 'mock') body = `return await page.network.mock(${JSON.stringify({pattern: args.pattern ?? '*', status: args.status ?? 200, body: args.body ?? ''})});`;
        else if (action === 'unmock') body = `await page.network.unmock(${args.pattern ? JSON.stringify(String(args.pattern)) : ''}); return {unmocked: true};`;
        else if (action === 'throttle') body = `await page.network.throttle(${JSON.stringify({...(args.preset ? {preset: args.preset} : {}), ...(args.cpuRate !== undefined ? {cpuRate: args.cpuRate} : {})})}); return {throttled: true};`;
        else if (action === 'emulate') body = `await page.network.emulate(${JSON.stringify({...(args.colorScheme ? {colorScheme: args.colorScheme} : {})})}); return {emulated: true};`;
        else body = `await page.network.start(); const entries = page.network.entries(${JSON.stringify({...(args.failedOnly ? {failedOnly: true} : {}), ...(args.filter ? {filter: args.filter} : {}), ...(args.limit ? {limit: Number(args.limit)} : {})})}); return {entries};`;
        const res = await runRepl(`${nav}${body}`);
        return jsonText(res?.eval?.value ?? res);
      }
      case 'browser_snapshot': {
        const nav = args.url ? `await page.goto(${JSON.stringify(String(args.url))});\n` : '';
        const code = `${nav}if (typeof page.snapshot === 'function') return await page.snapshot(${args.selector ? JSON.stringify({selector: String(args.selector)}) : ''});
return {url: await page.url(), title: await page.title(), text: await page.evaluate(() => document.body?.innerText?.slice(0, 20000) ?? '')};`;
        const res = await runRepl(code);
        return jsonText(res?.eval?.value ?? res);
      }
      case 'browser_screenshot': {
        const nav = args.url ? `await page.goto(${JSON.stringify(String(args.url))});\n` : '';
        const code = `${nav}const shot = await page.screenshot(${JSON.stringify({...(args.fullPage ? {fullPage: true} : {})})});
if (Buffer.isBuffer(shot)) return {mimeType: 'image/png', base64: shot.toString('base64')};
if (typeof shot === 'string') return {mimeType: 'image/png', base64: shot};
return shot;`;
        const res = await runRepl(code);
        const val = res?.eval?.value;
        if (val && typeof val === 'object' && typeof val.base64 === 'string') {
          return {
            content: [
              {type: 'image', data: val.base64, mimeType: val.mimeType ?? 'image/png'},
              {type: 'text', text: `Captured screenshot (${val.mimeType ?? 'image/png'}).`},
            ],
          };
        }
        return jsonText(val ?? res);
      }
      case 'browser_eval': {
        const res = await runRepl(String(args.code ?? ''), args.timeoutMs ? Number(args.timeoutMs) : undefined);
        return jsonText(res?.eval ?? res);
      }
      case 'playbooks': {
        const action = args.action ?? 'list';
        if (action === 'run') {
          if (!args.id) throw new Error('playbooks action="run" requires id.');
          return jsonText(await rpc('playbooks.run', {
            id: String(args.id),
            ...(args.params ? {params: args.params} : {}),
            ...(args.selfHeal !== undefined ? {selfHeal: Boolean(args.selfHeal)} : {}),
            ...(args.space ? {space: String(args.space)} : {}),
          }, 'POST'));
        }
        return jsonText(await rpc('playbooks.list', args.space ? {space: String(args.space)} : {}, 'GET'));
      }
      case 'swarm': {
        const action = args.action ?? 'list';
        if (action === 'list') {
          return jsonText(await rpc('swarm.list', args.archived ? {archived: true} : {}, 'GET'));
        }
        if (action === 'status') {
          if (!args.swarmId) throw new Error('swarm action="status" requires swarmId.');
          const [detail, board] = await Promise.all([
            rpc('swarm.get', {swarmId: String(args.swarmId)}, 'GET'),
            rpc('swarm.board', {swarmId: String(args.swarmId), limit: 20}, 'GET').catch(() => null),
          ]);
          return jsonText({...detail, recentMessages: board?.messages ?? []});
        }
        if (action === 'start') {
          if (!args.prompt) throw new Error('swarm action="start" requires prompt.');
          return jsonText(await rpc('swarm.start', {
            prompt: String(args.prompt),
            ...(args.title ? {title: String(args.title)} : {}),
            ...(args.sessionId ? {sessionId: String(args.sessionId)} : {}),
          }, 'POST'));
        }
        if (action === 'post') {
          if (!args.swarmId || !args.text) throw new Error('swarm action="post" requires swarmId and text.');
          return jsonText(await rpc('swarm.post', {
            swarmId: String(args.swarmId),
            text: String(args.text),
            ...(args.channel ? {channel: String(args.channel)} : {}),
          }, 'POST'));
        }
        if (action === 'stop') {
          if (!args.swarmId) throw new Error('swarm action="stop" requires swarmId.');
          return jsonText(await rpc('swarm.stop', {swarmId: String(args.swarmId)}, 'POST'));
        }
        throw new Error(`Unknown swarm action: ${action}`);
      }
      default:
        throw new Error(`Unknown tool: ${name}`);
    }
  }

  async function handleMessage(msg) {
    if (!msg || typeof msg !== 'object') return null;
    const {id, method, params} = msg;
    const isNotification = id === undefined;

    if (method === 'notifications/initialized' || method === 'notifications/cancelled') {
      return null;
    }
    try {
      let result;
      switch (method) {
        case 'initialize':
          result = {
            protocolVersion: typeof params?.protocolVersion === 'string' ? params.protocolVersion : MCP_PROTOCOL_VERSION,
            capabilities: {tools: {listChanged: false}},
            serverInfo: {name: 'aux', version: serverVersion},
          };
          break;
        case 'ping':
          result = {};
          break;
        case 'tools/list':
          result = {tools: PORTABLE_MCP_TOOLS};
          break;
        case 'tools/call': {
          const toolName = params?.name;
          if (typeof toolName !== 'string' || !toolName) {
            throw Object.assign(new Error('tools/call requires params.name'), {code: -32602});
          }
          try {
            result = await callTool(toolName, params?.arguments);
          } catch (toolError) {
            result = {
              isError: true,
              content: [{type: 'text', text: toolError instanceof Error ? toolError.message : String(toolError)}],
            };
          }
          break;
        }
        default:
          if (isNotification) return null;
          return {jsonrpc: '2.0', id, error: {code: -32601, message: `Method not found: ${method}`}};
      }
      if (isNotification) return null;
      return {jsonrpc: '2.0', id, result};
    } catch (error) {
      if (isNotification) return null;
      const code = typeof error?.code === 'number' ? error.code : -32603;
      return {jsonrpc: '2.0', id, error: {code, message: error instanceof Error ? error.message : String(error)}};
    }
  }

  return {handleMessage, callTool, close};
}

/** Runs the portable stdio MCP server loop on `input` / `output`, auto-detecting Content-Length vs newline JSON framing. */
export async function servePortableMcpStdio({rpc, profile, controller, serverVersion, input = process.stdin, output = process.stdout}) {
  const handler = createPortableMcpHandler({rpc, profile, controller, serverVersion});
  let buffer = Buffer.alloc(0);
  let useContentLength = false;
  let inFlight = 0;
  let ended = false;
  let resolveDone;
  const done = new Promise(resolve => { resolveDone = resolve; });

  const writeResponse = payload => {
    if (!payload) return;
    const body = JSON.stringify(payload);
    if (useContentLength) {
      output.write(`Content-Length: ${Buffer.byteLength(body, 'utf8')}\r\n\r\n${body}`);
    } else {
      output.write(`${body}\n`);
    }
  };

  const maybeFinish = () => {
    if (ended && inFlight === 0) {
      void handler.close().finally(() => resolveDone(0));
    }
  };

  const dispatch = rawJson => {
    let msg;
    try {
      msg = JSON.parse(rawJson);
    } catch {
      writeResponse({jsonrpc: '2.0', id: null, error: {code: -32700, message: 'Parse error'}});
      return;
    }
    inFlight++;
    void handler.handleMessage(msg)
      .then(response => { if (response) writeResponse(response); })
      .catch(error => {
        if (msg?.id !== undefined) {
          writeResponse({jsonrpc: '2.0', id: msg.id, error: {code: -32603, message: error instanceof Error ? error.message : String(error)}});
        }
      })
      .finally(() => {
        inFlight--;
        maybeFinish();
      });
  };

  const drain = () => {
    while (buffer.length > 0) {
      // Skip leading CR/LF whitespace between messages
      let offset = 0;
      while (offset < buffer.length && (buffer[offset] === 0x0a || buffer[offset] === 0x0d)) offset++;
      if (offset > 0) buffer = buffer.subarray(offset);
      if (!buffer.length) break;

      const head = buffer.subarray(0, Math.min(buffer.length, 64)).toString('ascii');
      if (/^Content-Length:\s*\d+/i.test(head)) {
        useContentLength = true;
        const sep = buffer.indexOf('\r\n\r\n');
        const altSep = sep >= 0 ? sep : buffer.indexOf('\n\n');
        const sepLen = sep >= 0 ? 4 : 2;
        if (altSep < 0) return;
        const headers = buffer.subarray(0, altSep).toString('ascii');
        const match = /Content-Length:\s*(\d+)/i.exec(headers);
        if (!match) {
          buffer = buffer.subarray(altSep + sepLen);
          continue;
        }
        const length = Number(match[1]);
        const total = altSep + sepLen + length;
        if (buffer.length < total) return;
        const body = buffer.subarray(altSep + sepLen, total).toString('utf8');
        buffer = buffer.subarray(total);
        dispatch(body);
        continue;
      }

      const nl = buffer.indexOf(0x0a);
      if (nl < 0) return;
      const line = buffer.subarray(0, nl).toString('utf8').trim();
      buffer = buffer.subarray(nl + 1);
      if (line) dispatch(line);
    }
  };

  const onData = chunk => {
    const bytes = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
    buffer = Buffer.concat([buffer, bytes]);
    drain();
  };
  const onEnd = () => {
    if (buffer.length) {
      const leftover = buffer.toString('utf8').trim();
      buffer = Buffer.alloc(0);
      if (leftover && leftover.startsWith('{')) dispatch(leftover);
    }
    ended = true;
    maybeFinish();
  };

  input.on('data', onData);
  input.once('end', onEnd);
  input.once('close', onEnd);
  if (typeof input.resume === 'function') input.resume();
  return done;
}
