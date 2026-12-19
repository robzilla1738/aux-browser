/** Fake provider CLI for tests. argv[2] is the CLI name; FAKE_CLI_MODE picks the state:
 * ready | signed-out | crash | slow | stubborn | slow-init | malformed | warming | steer | limited | background.
 * `stubborn` is `slow` with a grandchild that ignores SIGTERM; `slow-init` answers `initialize`
 * late; `steer` waits mid-turn for a steering message; `limited` hits the plan's usage limit; `background` (OpenCode)
 * offers native steering, waits mid-turn for one, and after its turn wakes by itself as a background shell ends. A Claude
 * Code or Codex prompt that ends `[hold]` keeps its turn open until it is stopped (a Stop mid-turn, then the next turn). Output
 * shapes mirror the real CLIs' status output, their documented stream
 * formats, the Codex app-server schema (codex 0.165.0) and the Agent Client Protocol (`gemini`,
 * `opencode acp`). FAKE_CLI_SCENARIO selects a synthetic conversation in replay.mjs. */
import {appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {createInterface} from 'node:readline';

const [, , name, ...args] = process.argv;
const codexServer = args.find(arg => arg.startsWith('mcp_servers.') && arg.includes('.url='))?.split('.')[1];
const mode = process.env.FAKE_CLI_MODE ?? 'ready';
const termDelayMs = Number(process.env.FAKE_CLI_TERM_DELAY_MS ?? 0);
if (termDelayMs > 0) process.on('SIGTERM', () => { setTimeout(() => process.exit(0), termDelayMs); });
const log = record => process.env.FAKE_CLI_LOG && appendFileSync(process.env.FAKE_CLI_LOG, JSON.stringify({name,
  ...(name === 'codex' && mode === 'named-login' ? {home: process.env.CODEX_HOME, inheritedKey: !!process.env.CODEX_API_KEY} : {}), ...record}) + '\n');
const out = record => process.stdout.write(typeof record === 'string' ? record + '\n' : JSON.stringify(record) + '\n');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const has = flag => args.includes(flag);
const lingering = mode => mode === 'slow' || mode === 'stubborn';
const linger = () => {
  // A grandchild in the same process group, as real CLIs spawn MCP bridges and shells. The
  // stubborn one ignores SIGTERM, as a dev server a CLI's shell tool started can, and names itself
  // only once it does: a Stop that came before its trap killed it as plainly as a TERM-abiding one.
  const pidFile = process.env.FAKE_CLI_PIDFILE;
  if (mode === 'stubborn') spawn('/bin/sh', ['-c', 'trap "" TERM; [ -z "$1" ] || echo $$ > "$1"; while :; do sleep 1; done', 'stubborn', pidFile ?? ''], {stdio: 'ignore'});
  else {
    const child = spawn('/bin/sleep', ['300'], {stdio: 'ignore'});
    if (pidFile) writeFileSync(pidFile, String(child.pid));
  }
  setInterval(() => {}, 1000);
};
const crash = () => { process.stderr.write('fatal: provider crashed\n'); process.exit(3); };

log({args, cwd: process.cwd(), hasToken: !!process.env.AUX_MCP_TOKEN, auxLeak: Object.keys(process.env).filter(key => key.startsWith('AUX_') && key !== 'AUX_MCP_TOKEN'),
  ...(name === 'opencode' ? {opencodeEnv: {disableProject: process.env.OPENCODE_DISABLE_PROJECT_CONFIG, content: process.env.OPENCODE_CONFIG_CONTENT}} : {})});
// The key a host chat's CLI was given (SSH Projects, ssh/host-agents.ts), as the CLI there sees it.
if (process.env.ANTHROPIC_AUTH_TOKEN || process.env.ANTHROPIC_API_KEY) log({hostKey: {token: process.env.ANTHROPIC_AUTH_TOKEN, apiKey: process.env.ANTHROPIC_API_KEY, baseUrl: process.env.ANTHROPIC_BASE_URL}});
if (process.env.FAKE_CLI_SCENARIO) { await (await import('./replay.mjs')).scenario(process.env.FAKE_CLI_SCENARIO); process.exit(0); }

const versions = {codex: 'codex-cli 0.164.0', claude: '2.1.308 (Claude Code)', 'cursor-agent': '2026.10.22-27dcf5f', grok: 'grok 1.0.67 (2fe064390d07) [stable]', opencode: 'opencode v2.2.0', gemini: '0.12.0', droid: '1.27.0', 'kiro-cli': 'kiro-cli 1.20.0', agy: 'agy 1.5.1', pi: '1.4.0'};
if (has('--version')) { if (mode === 'crash') crash(); out(versions[name] ?? 'unknown 0'); process.exit(0); }

async function status() {
  if (mode === 'slow') { await sleep(60000); return; }
  if (mode === 'crash') crash();
  const ready = mode === 'ready' || mode === 'native-image' ||
    (mode === 'named-login' && process.env.CODEX_HOME && existsSync(`${process.env.CODEX_HOME}/fixture-signed-in`));
  switch (name) {
    case 'codex': process.stderr.write(ready ? 'Logged in using ChatGPT\n' : 'Not logged in\n'); process.exit(ready ? 0 : 1); break;
    case 'claude': out(JSON.stringify(ready ? {loggedIn: true, authMethod: 'claude.ai', apiProvider: 'firstParty', email: 'person@example.com', subscriptionType: 'max'} : {loggedIn: false, authMethod: 'none', apiProvider: 'firstParty'}, null, 2)); process.exit(ready ? 0 : 1); break;
    case 'cursor-agent': out(JSON.stringify(ready ? {status: 'authenticated', isAuthenticated: true, userInfo: {email: 'person@example.com', teamName: 'Team'}} : {status: 'unauthenticated', isAuthenticated: false})); process.exit(0); break;
    case 'grok': if (ready) { out('You are logged in with grok.com.\n\nDefault model: grok-4.7\n\nAvailable models:\n  * grok-4.7 (default)\n  - grok-4.6'); process.exit(0); } process.stderr.write('Not logged in. Run grok login.\n'); process.exit(1); break;
    case 'opencode':
      if (mode === 'warming') {
        const marker = process.env.FAKE_CLI_LOG + '.warm';
        if (!existsSync(marker)) { writeFileSync(marker, '1'); process.stderr.write('Location plugins did not finish activating\n'); process.exit(1); }
      }
      out(ready || ['warming', 'acp-full-reply', 'efforts-per-model'].includes(mode) ? 'OpenCode Go        API key                     stored\nOpenAI             OpenAI                      stored' : ''); process.exit(0); break;
  }
}

// Claude Code takes its MCP config as JSON text; a file path is the older form.
const mcpConfig = has('--mcp-config') ? args[args.indexOf('--mcp-config') + 1] : null;
if (mcpConfig) log(mcpConfig.trimStart().startsWith('{') ? {config: mcpConfig, inline: true} : {config: readFileSync(mcpConfig, 'utf8'), configMode: statSync(mcpConfig).mode & 0o777});
const flag = name => has(name) ? args[args.indexOf(name) + 1] : undefined;
if (flag('--append-system-prompt-file')) log({instructions: readFileSync(flag('--append-system-prompt-file'), 'utf8')});

async function claudeLike() {
  // Claude Code names the session a running process holds in its config folder's `sessions/<pid>.json` (a fork, the new
  // session's), as Continue in Aux reads it (native-sessions/readers/claude.mjs `owner`).
  const sessions = process.env.FAKE_CLI_CLAUDE_SESSIONS, holding = name === 'claude' && sessions && flag('--resume') && !has('--fork-session');
  if (holding) {
    mkdirSync(sessions, {recursive: true});
    writeFileSync(path.join(sessions, `${process.pid}.json`), JSON.stringify({pid: process.pid, sessionId: flag('--resume'), status: 'idle'}));
    process.once('exit', () => rmSync(path.join(sessions, `${process.pid}.json`), {force: true}));
  }
  // Claude Code's stdin stays open (Aux steers and reuses warm processes through it): read one message at a time.
  const rl = name === 'claude' ? createInterface({input: process.stdin}) : null;
  const stdin = rl ? rl[Symbol.asyncIterator]() : null;
  const nextMessage = async () => { const {value, done} = await stdin.next(); return done ? null : JSON.parse(value); };
  let turnIndex = 0;
  for (;;) {
    let prompt = '';
    if (name === 'claude') {
      const first = await nextMessage();
      if (!first) return;
      if (first.type === 'control_request' && first.request?.subtype === 'initialize') {
        const models = [
          {value: 'sonnet', resolvedModel: 'claude-sonnet-5', displayName: 'Claude Sonnet 5', supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max']},
          {value: 'opus', resolvedModel: 'claude-opus-5-5', displayName: 'Claude Opus 5.5'},
          {value: 'haiku', resolvedModel: 'claude-haiku-5-5', displayName: 'Claude Haiku 5.5'},
          {value: 'fixture-new-model', displayName: 'New model'}, {value: 'default', resolvedModel: 'fixture-new-model', displayName: 'Default'},
        ];
        out({type: 'control_response', response: {request_id: first.request_id, subtype: 'success', response: {models}}});
        rl.close();
        return;
      }
      const {content} = first.message;
      prompt = content.find(part => part.type === 'text').text;
      log({prompt, images: content.filter(part => part.type === 'image').length, ...(turnIndex > 0 ? {reused: true, turn: turnIndex + 1} : {})});
    }
    const held = prompt.endsWith('[hold]');
    if (turnIndex === 0) {
      if (name === 'claude' && flag('--resume') && flag('--resume') !== 'session-1') { process.stderr.write(`No conversation found with session ID: ${flag('--resume')}\n`); process.exit(1); }
      out({type: 'system', subtype: 'init', session_id: 'session-1'});
    }
    if (mode === 'crash') crash();
    if (lingering(mode)) return linger();
    // A held turn says something, then waits for its Stop (SIGINT through the watchdog, then TERM).
    if (held) {
      out({type: 'assistant', uuid: `held-${process.pid}-${turnIndex}`, message: {id: `h${turnIndex + 1}`, content: [{type: 'text', text: 'Looking'}]}});
      return new Promise(() => {});
    }
    if (mode === 'malformed') { out('not json at all'); out('[1,2,3]'); out('{"type":"stream_event"'); process.exit(0); }
    if (mode === 'signed-out') { out({type: 'result', subtype: 'success', is_error: true, result: 'Invalid API key · Please run /login'}); process.exit(1); }
    if (mode === 'limited') {
      out({type: 'rate_limit_event', rate_limit_info: {status: 'rejected', rateLimitType: 'five_hour', utilization: 1, resetsAt: 1800000000}});
      out({type: 'result', subtype: 'success', is_error: true, api_error_status: 429, result: 'Claude AI usage limit reached|1800000000'});
      process.exit(1);
    }
    if (mode === 'steer') {
      out({type: 'system', subtype: 'api_retry', attempt: 1, max_retries: 3, retry_delay_ms: 50, error: 'overloaded_error'});
      out({type: 'stream_event', event: {type: 'message_start', message: {id: 'm1'}}});
      out({type: 'stream_event', event: {type: 'content_block_delta', delta: {type: 'text_delta', text: 'Going '}}});
      // A priority-now steer stops this turn: its echo and lifecycle, the stopped turn's result, then the new turn.
      const steer = await nextMessage();
      log({steer: steer.message.content[0].text, priority: steer.priority});
      out({type: 'user', isReplay: true, uuid: steer.uuid, message: steer.message});
      out({type: 'command_lifecycle', command_uuid: steer.uuid, state: 'started'});
      out({type: 'result', subtype: 'success', is_error: false, terminal_reason: 'aborted_streaming', result: ''});
      out({type: 'assistant', message: {id: 'm2', content: [{type: 'tool_use', id: 'td1', name: 'TodoWrite', input: {todos: [{content: 'Turn left', status: 'in_progress', activeForm: 'Turning'}]}}]}});
      out({type: 'user', message: {content: [{type: 'tool_result', tool_use_id: 'td1', content: 'ok'}]}});
      out({type: 'stream_event', event: {type: 'message_start', message: {id: 'm3'}}});
      out({type: 'stream_event', event: {type: 'content_block_delta', delta: {type: 'text_delta', text: 'left'}}});
      out({type: 'result', subtype: 'success', is_error: false, result: 'left', usage: {input_tokens: 4}});
      rl?.close();
      return;
    }
    const mid = `m${turnIndex * 2 + 1}`, tid = `t${turnIndex + 1}`;
    out({type: 'stream_event', event: {type: 'message_start', message: {id: mid}}});
    out({type: 'stream_event', event: {type: 'content_block_delta', delta: {type: 'text_delta', text: 'Hello '}}});
    out({type: 'stream_event', event: {type: 'content_block_delta', delta: {type: 'text_delta', text: 'world'}}});
    const reply = turnIndex === 0 ? `reply-${process.pid}` : `reply-${process.pid}-${turnIndex + 1}`;
    if (name === 'claude') log({reply});
    out({type: 'assistant', uuid: reply, message: {id: mid, content: [{type: 'text', text: 'Hello world'}]}});
    out({type: 'assistant', message: {id: `m${turnIndex * 2 + 2}`, content: [{type: 'tool_use', id: tid, name: 'mcp__aux__open_tab', input: {url: 'https://example.com'}}]}});
    out({type: 'user', message: {content: [{type: 'tool_result', tool_use_id: tid, content: [{type: 'text', text: 'opened'}]}]}});
    out({type: 'result', subtype: 'success', is_error: false, result: 'Hello world', usage: {input_tokens: 3}});
    turnIndex++;
    if (name !== 'claude') return;
  }
}

async function cursor() {
  if (mode === 'stdin') log({stdin: readFileSync(0, 'utf8')});
  out({type: 'system', subtype: 'init', session_id: 'chat-1'});
  if (mode === 'crash') crash();
  if (lingering(mode)) return linger();
  if (mode === 'malformed') { out('garbage'); process.exit(0); }
  out({type: 'assistant', message: {content: [{type: 'text', text: 'Hel'}]}});
  out({type: 'assistant', message: {content: [{type: 'text', text: 'lo'}]}});
  out({type: 'assistant', message: {content: [{type: 'text', text: 'Hello'}]}});
  out({type: 'tool_call', subtype: 'started', call_id: 'c1', tool_call: {mcpToolCall: {name: 'aux-open_tab', args: {url: 'https://example.com'}}}});
  out({type: 'tool_call', subtype: 'completed', call_id: 'c1', tool_call: {mcpToolCall: {name: 'aux-open_tab', result: {success: {content: 'opened'}}}}});
  out({type: 'result', subtype: 'success', is_error: false, result: 'Hello'});
}

async function grok() {
  if (args.includes('agent')) return grokAcp();
  const file = args[args.indexOf('--prompt-file') + 1];
  log({prompt: readFileSync(file, 'utf8')});
  if (mode === 'crash') crash();
  if (lingering(mode)) return linger();
  if (mode === 'malformed') { out('{{{'); process.exit(2); }
  out({type: 'text_delta', delta: 'Grok '});
  out({type: 'text_delta', delta: 'here'});
  out({type: 'tool_call', id: 'g1', name: 'mcp__aux__read_page'});
  out({type: 'tool_result', id: 'g1', output: 'page'});
  out({type: 'done'});
}

async function grokAcp() {
  const profile = args.includes('--agent-profile') ? args[args.indexOf('--agent-profile') + 1] : undefined;
  const home = process.env.GROK_HOME, native = 'kept-grok-session';
  // The prompts its session holds (`_x.ai/rewind/points`): two before this process, one more per prompt.
  const points = [{prompt_index: 0, created_at: 't0'}, {prompt_index: 1, created_at: 't1'}];
  if (profile) log({profile: readFileSync(profile, 'utf8'), permissions: statSync(profile).mode & 0o777,
    discoveryHome: process.env.HOME, imported: process.env.CLAUDE_CONFIG_DIR, alwaysApprove: args.includes('--always-approve'),
    noTokenInEnvironment: process.env.AUX_MCP_TOKEN === undefined, config: readFileSync(home + '/config.toml', 'utf8')});
  if (mode === 'crash') crash();
  if (lingering(mode)) return linger();
  let prompt;
  for await (const line of createInterface({input: process.stdin})) {
    const {id, method, params, result} = JSON.parse(line);
    log({rpc: method ?? 'response', params, result});
    const reply = result => out({jsonrpc: '2.0', id, result});
    if (mode === 'malformed' && method === 'session/prompt') { out('{{{'); process.exit(2); }
    if (method === 'session/new') { reply({sessionId: native}); continue; }
    // Grok's own rewind and fork (grok 1.0.100), and the prompts its session holds.
    if (method === '_x.ai/session/fork') { reply({newSessionId: params.newSessionId, chatMessagesCopied: 4}); continue; }
    if (method === '_x.ai/rewind/execute') { reply({success: mode !== 'grok-rewind-refused', target_prompt_index: params.targetPromptIndex, error: null}); continue; }
    if (method === '_x.ai/rewind/points') { reply({rewind_points: points}); continue; }
    // A text turn (Grok over ACP outside Full access): its request, then a streamed reply.
    if (method === 'session/prompt' && !params.prompt.some(block => block.type === 'image')) {
      points.push({prompt_index: points.length, created_at: `t${points.length}`});
      log({prompt: params.prompt.map(block => block.text ?? '').join('')});
      for (const text of ['Grok ', 'here']) out({jsonrpc: '2.0', method: 'session/update', params: {sessionId: native, update: {sessionUpdate: 'agent_message_chunk', content: {type: 'text', text}}}});
      reply({stopReason: 'end_turn'});
      continue;
    }
    if (method === 'initialize') reply({protocolVersion: 1, _meta: {defaultAuthMethodId: 'cached_token'},
      authMethods: [{id: 'cached_token'}, {id: 'grok.com'}],
      agentCapabilities: {promptCapabilities: {image: mode !== 'grok-no-image'}, loadSession: true,
        sessionCapabilities: {resume: {}}}});
    else if (method === 'authenticate' || method === 'session/resume' || method === 'session/set_model') reply({});
    else if (method === 'session/prompt') {
      prompt = id;
      out({jsonrpc: '2.0', id: 602, method: 'session/request_permission', params: {
        sessionId: native, toolCall: {toolCallId: 'native-exec', title: 'Run shell', kind: 'execute'},
        options: [{optionId: 'approved', kind: 'allow_once'}, {optionId: 'denied', kind: 'reject_once'}]}});
    } else if (id === 602) {
      out({jsonrpc: '2.0', method: 'session/update', params: {
        sessionId: native, update: {sessionUpdate: 'agent_message_chunk', content: {type: 'text', text: 'Grok received the screenshot.'}}}});
      out({jsonrpc: '2.0', id: prompt, result: {stopReason: 'end_turn'}});
    }
  }
}

/** OpenCode's API (`opencode api --standalone <method> <path> [-d <json>]`): a session's messages, newest first, its fork
 * and its staged revert. */
function opencodeApi() {
  const [method, route] = args.slice(args.indexOf('--standalone') + 1), body = args.includes('-d') ? JSON.parse(args[args.indexOf('-d') + 1]) : undefined;
  log({api: method, route, body, standalone: args.includes('--standalone')});
  if (mode === 'opencode-api-down') { out('HTTP 500 Internal Server Error'); process.exit(1); }
  if (method === 'GET' && route.includes('/message?order=desc')) out({data: [{id: 'msg_6', type: 'assistant'}, {id: 'msg_5', type: 'user'}, {id: 'msg_4', type: 'model-switched'}],
    cursor: {previous: null, next: 'older'}});
  else if (method === 'GET' && route.includes('cursor=older')) out({data: [{id: 'msg_3', type: 'idle'}, {id: 'msg_last', type: 'assistant'}, {id: 'msg_1', type: 'user'}], cursor: {previous: 'newer', next: null}});
  else if (method === 'POST' && route.endsWith('/fork')) out({data: {id: 'ses_forked'}});
  else if (method === 'POST' && route.endsWith('/revert/stage')) out({data: {messageID: body.messageID}});
  else { out({_tag: 'NotFound', message: 'no such route'}); process.exit(1); }
}

/** An ACP agent: one session, a streamed reply, a tool call that asks permission. */
async function acpAgent() {
  if (mode === 'crash') crash();
  const input = createInterface({input: process.stdin});
  const update = (sessionId, value) => out({jsonrpc: '2.0', method: 'session/update', params: {sessionId, update: value}});
  let prompt, authenticated = false, backend = 'openai', acpMcpUuid = null, acpConnId = null, selected = 'opencode/big-pickle', stopping = false, settled = false;
  // OpenCode 2.5.1's effort option: the selected model's variants, absent for a model with none.
  const variants = {'opencode/big-pickle': ['low', 'high'], 'anthropic/sonnet': ['high', 'max'], 'opencode/plain': [], 'opencode/session-only': ['low']};
  for await (const line of input) {
    const message = JSON.parse(line);
    log({rpc: message.method ?? 'response', params: message.params, result: message.result});
    const reply = result => out({jsonrpc: '2.0', id: message.id, result});
    const configOptions = mode === 'efforts-per-model' ? [
      {id: 'model', category: 'model', type: 'select', currentValue: selected, options: Object.keys(variants).map(value => ({value, name: value}))},
      ...variants[selected].length ? [{id: 'effort', category: 'thought_level', type: 'select', currentValue: 'default', options: [...variants[selected], 'default'].map(value => ({value, name: value}))}] : []]
      : [{id: 'model', category: 'model', type: 'select', currentValue: 'opencode/big-pickle', options: [{value: 'opencode/big-pickle', name: 'Big Pickle'}, {value: 'anthropic/sonnet', name: 'Sonnet'}]},
        {id: 'effort', category: 'thought_level', type: 'select', currentValue: 'default', options: [{value: 'default', name: 'Default'}, {value: 'high', name: 'High'}]}];
    if (mode === 'runtime-controls' || mode === 'empty-controls') configOptions.push(
      {id: 'backend', name: 'Backend', category: 'model', type: 'select', currentValue: backend, options: [{value: 'openai', name: 'OpenAI'}, {value: 'muse', name: 'Muse'}]},
      {id: 'agent', name: 'Custom agent', category: 'agent', type: 'select', currentValue: 'reviewer', options: [{value: 'reviewer', name: 'Reviewer'}, {value: 'writer', name: 'Writer'}]},
      {id: 'approval', name: 'Approval policy', category: 'x', type: 'select', currentValue: 'ask', options: [{value: 'ask', name: 'Ask'}, {value: 'skip', name: 'Skip'}]},
    );

    if (message.method === 'initialize') {
      if (mode === 'slow-init') await sleep(1500);
      // Antigravity (`agy acp`) offers its sign-in methods and opens no session until one is used.
      const overAcp = mode === 'mcp-over-acp' || mode === 'mcp-over-acp-underscore';
      reply({protocolVersion: ['acp-v2', 'native-import-v2', 'acp-full-reply'].includes(mode) ? 2 : 1, authMethods: name === 'agy' ? [{id: 'oauth-personal', name: 'Google account'}] : [], ...(name === 'agy' ? {agentInfo: {name: 'antigravity-acp', version: '1.5.1'}} : {}), agentCapabilities: {loadSession: true, ...(mode === 'no-http' || overAcp ? {} : {mcpCapabilities: {http: true}}), promptCapabilities: {image: mode !== 'no-image'},
        ...(['opencode', 'gemini'].includes(name) ? {sessionCapabilities: {list: {}, ...(name === 'opencode' ? {additionalDirectories: {}, resume: {}} : {}),
          // OpenCode 2.5.1 closes and deletes sessions.
          ...(mode === 'efforts-per-model' ? {close: {}, delete: {}} : {})}} : {}),
        ...(name === 'droid' ? {sessionCapabilities: {list: {}, resume: {}, ...(mode === 'droid-no-fork' ? {} : {fork: {}})}} : {}),
        // Antigravity 1.5.28 closes a session and keeps it among its saved conversations (`agy conversations clean` deletes one).
        ...(name === 'agy' ? {sessionCapabilities: {close: {}}} : {})},
        ...(mode === 'background' ? {_meta: {steering: {supported: true}}} : {}),
        ...(overAcp ? {_meta: {mcp: {overAcp: true}}} : {})});
    }
    else if (message.method === '_session/steering') {
      log({steer: message.params.prompt[0].text});
      reply({outcome: 'injected'});
      update('acp-1', {sessionUpdate: 'agent_message_chunk', content: {type: 'text', text: ' Turned'}});
      out({jsonrpc: '2.0', id: prompt, result: {stopReason: 'end_turn'}});
      // The shell it left running ends, and the agent goes on by itself: no prompt is open.
      setTimeout(() => {
        update('acp-1', {sessionUpdate: 'tool_call_update', toolCallId: 'bg1', status: 'completed', content: [{type: 'content', content: {type: 'text', text: 'slept'}}]});
        update('acp-1', {sessionUpdate: 'agent_message_chunk', content: {type: 'text', text: 'Woke'}});
      }, 300);
    }
    else if (message.method === 'session/delete' || message.method === 'session/close') reply({});
    else if (message.method === 'authenticate') { authenticated = message.params?.methodId === 'oauth-personal'; reply({}); }
    else if (message.method === 'session/new') {
      const acpServer = (message.params?.mcpServers ?? []).find(server => server?.type === 'acp');
      if (acpServer?.uuid) acpMcpUuid = acpServer.uuid;
      if (mode === 'signed-out' || (name === 'agy' && !authenticated)) out({jsonrpc: '2.0', id: message.id, error: {code: -32000, message: 'Authentication required'}});
      else {
        if (mode === 'runtime-controls') update('acp-1', {sessionUpdate: 'available_commands_update', availableCommands: [{name: 'early-review'}]});
        // Grok Build and Factory Droid describe each model in its `_meta`: its own effort levels and window.
        const models = mode === 'model-facts' ? {models: {availableModels: [{modelId: 'opencode/big-pickle', _meta: {reasoningEfforts: [{id: 'low', value: 'low'}, {id: 'high', value: 'high'}], totalContextTokens: 256000}},
          {modelId: 'anthropic/sonnet', _meta: {factory: {supportedReasoningEfforts: ['none']}}}]}} : {};
        reply({sessionId: 'acp-1', ...(name === 'opencode' ? {configOptions} : {}), ...models});
      }
    } else if (message.method === 'session/resume') reply({configOptions});
    // Droid's fork opens the new session itself (droid 1.27.0 unstable_forkSession).
    else if (message.method === 'session/fork') reply({sessionId: 'droid-forked', configOptions});
    else if (message.method === 'session/list') reply({sessions: message.params.cursor
      ? [{sessionId: 'native-2', cwd: message.params.cwd, title: 'Second task', updatedAt: '2026-11-17T12:00:00Z'}]
      : [{sessionId: 'native-1', cwd: message.params.cwd, title: 'First task', updatedAt: '2026-11-17T11:00:00Z'}], nextCursor: message.params.cursor ? null : 'page-2'});
    else if (message.method === 'session/set_config_option') {
      if (mode === 'empty-controls') reply({});
      else if (mode === 'efforts-per-model' && message.params.configId === 'model') {
        selected = message.params.value;
        const options = [{id: 'model', category: 'model', type: 'select', currentValue: selected, options: Object.keys(variants).map(value => ({value, name: value}))},
          ...variants[selected].length ? [{id: 'effort', category: 'thought_level', type: 'select', currentValue: 'default', options: [...variants[selected], 'default'].map(value => ({value, name: value}))}] : []];
        reply({configOptions: options});
      } else if (mode === 'runtime-controls' && message.params.configId === 'backend') {
        backend = message.params.value;
        reply({configOptions: configOptions.map(option => option.id === 'backend' ? {...option, currentValue: backend} : option)});
      } else reply({configOptions});
    }
    else if (message.id === 701) {
      update('acp-1', {sessionUpdate: 'agent_message_chunk', content: {type: 'text', text: ` chose ${JSON.stringify(message.result.content ?? message.result.action)}`}});
      out({jsonrpc: '2.0', id: prompt, result: {stopReason: 'end_turn'}});
    } else if (message.method === 'session/load') {
      if (mode === 'native-import-v2') {
        update(message.params.sessionId, {sessionUpdate: 'user_message', messageId: 'u1', content: [{type: 'text', text: 'Hello'}]});
        update(message.params.sessionId, {sessionUpdate: 'agent_message', messageId: 'a1', content: [{type: 'text', text: 'Hello back'}]});
      } else if (mode === 'native-import') {
        update(message.params.sessionId, {sessionUpdate: 'user_message_chunk', content: {type: 'text', text: 'Hello'}});
        update(message.params.sessionId, {sessionUpdate: 'agent_message_chunk', content: {type: 'text', text: 'Hello '}});
        update(message.params.sessionId, {sessionUpdate: 'agent_message_chunk', content: {type: 'text', text: 'back'}});
      } else update('acp-1', {sessionUpdate: 'agent_message_chunk', content: {type: 'text', text: 'REPLAYED'}});
      reply(null);
    } else if (message.method === 'session/prompt') {
      prompt = message.id;
      if (lingering(mode)) { linger(); continue; }
      if (mode === 'malformed') { out('nope'); process.exit(0); }
      // OpenCode 2.5.1 on a declined call: the call fails with `{metadata, error}` and its prompt answers `cancelled`; a next
      // prompt goes on in the same session.
      if (mode === 'opencode-decline') {
        const said = message.params.prompt.map(block => block.text ?? '').join('');
        if (said.startsWith('<aux-instructions>\nThe person declined')) {
          update('acp-1', {sessionUpdate: 'agent_message_chunk', content: {type: 'text', text: `Went on: ${said.includes('`rm -rf build`')}`}});
          reply({stopReason: 'end_turn', usage: {inputTokens: 50, outputTokens: 5, totalTokens: 55}});
        } else {
          update('acp-1', {sessionUpdate: 'tool_call', toolCallId: 'd1', name: 'shell', title: 'shell', kind: 'execute', status: 'pending', rawInput: {cwd: process.cwd()}});
          out({jsonrpc: '2.0', id: 902, method: 'session/request_permission', params: {sessionId: 'acp-1', toolCall: {toolCallId: 'd1', title: 'rm -rf build', kind: 'execute', rawInput: {command: 'rm -rf build'}},
            options: [{optionId: 'once', name: 'Allow once', kind: 'allow_once'}, {optionId: 'reject', name: 'Reject', kind: 'reject_once'}]}});
        }
        continue;
      }
      // A permission the person hasn't answered when Stop comes: as ACP asks of an agent, it answers the prompt `cancelled`
      // only once the client has settled every pending permission request (logged as `permission`).
      if (mode === 'acp-stop-pending') {
        update('acp-1', {sessionUpdate: 'tool_call', toolCallId: 'p1', title: 'npm test', kind: 'execute', status: 'pending', rawInput: {command: 'npm test'}});
        out({jsonrpc: '2.0', id: 904, method: 'session/request_permission', params: {sessionId: 'acp-1', toolCall: {toolCallId: 'p1', title: 'npm test', kind: 'execute', rawInput: {command: 'npm test'}},
          options: [{optionId: 'once', name: 'Allow once', kind: 'allow_once'}, {optionId: 'reject', name: 'Reject', kind: 'reject_once'}]}});
        continue;
      }
      if (mode === 'runtime-controls' || mode === 'empty-controls') {
        update('other-session', {sessionUpdate: 'available_commands_update', availableCommands: [{name: 'wrong-session'}]});
        update('acp-1', {sessionUpdate: 'available_commands_update', availableCommands: [{name: 'clear', description: 'Clear the provider context'}, {name: '$audit', description: 'Audit the code'}]});
        update('acp-1', {sessionUpdate: 'agent_message_chunk', content: {type: 'text', text: 'Ready.'}});
        reply({stopReason: 'end_turn'});
        continue;
      }
      // A reply streamed under its message's id, as OpenCode (`<id>:reasoning:<n>` for its thinking) and Droid
      // (`<id>:segment:<n>` for a long one's parts) do.
      if (mode === 'native-marks') {
        const id = name === 'droid' ? 'droid-last' : 'msg_last';
        update(message.params.sessionId, {sessionUpdate: 'agent_message_chunk', messageId: name === 'droid' ? 'droid-first' : 'msg_first', content: {type: 'text', text: 'Step. '}});
        update(message.params.sessionId, {sessionUpdate: 'agent_thought_chunk', messageId: name === 'droid' ? id : `${id}:reasoning:0`, content: {type: 'text', text: 'Hm.'}});
        update(message.params.sessionId, {sessionUpdate: 'agent_message_chunk', messageId: name === 'droid' ? `${id}:segment:1` : id, content: {type: 'text', text: 'Done.'}});
        reply({stopReason: 'end_turn'});
        continue;
      }
      if (mode === 'acp-full-reply') {
        update('acp-1', {sessionUpdate: 'agent_message_chunk', content: {type: 'text', text: 'Not final'}});
        update('acp-1', {sessionUpdate: 'agent_message', messageId: 'answer', content: [{type: 'text', text: 'Finished.'},
          {type: 'resource_link', name: 'Report', uri: 'https://example.com/report'}]});
        update('acp-1', {sessionUpdate: 'agent_message', messageId: 'more', content: [{type: 'text', text: 'Complete only.'}]});
        reply({stopReason: 'end_turn'});
        continue;
      }
      if (mode === 'mcp-over-acp' || mode === 'mcp-over-acp-underscore') {
        const prefix = mode === 'mcp-over-acp-underscore' ? '_mcp' : 'mcp';
        out({jsonrpc: '2.0', id: 801, method: `${prefix}/connect`, params: {acpId: acpMcpUuid}});
        continue;
      }
      if (mode === 'acp-delayed-image') {
        update('acp-1', {sessionUpdate: 'tool_call', toolCallId: 'img-1', title: 'Generate image', name: 'mcp__aux__generate_image', kind: 'other', status: 'pending', rawInput: {}});
        await sleep(40);
        update('acp-1', {sessionUpdate: 'tool_call_update', toolCallId: 'img-1', status: 'in_progress', rawInput: {prompt: 'A neon skyline', shape: 'landscape', count: 2}});
        await sleep(40);
        update('acp-1', {sessionUpdate: 'tool_call_update', toolCallId: 'img-1', status: 'completed', rawOutput: {content: [{type: 'text', text: 'Generated 2 images'}]}});
        update('acp-1', {sessionUpdate: 'agent_message_chunk', content: {type: 'text', text: 'Done.'}});
        reply({stopReason: 'end_turn'});
        continue;
      }
      // OpenCode 2.5.1's shell call: announced pending with only its session folder, asked with its input (a `workdir` of
      // its own), run with that input, ended with its output as content and only metadata as rawOutput; the turn's usage
      // counts reasoning and cache tokens beside input and output.
      if (mode === 'opencode-shell') {
        const cwd = process.cwd();
        update('acp-1', {sessionUpdate: 'tool_call', toolCallId: 'sh1', title: 'shell', kind: 'execute', status: 'pending', rawInput: {cwd}, locations: [{path: cwd}]});
        const input = {command: 'npm test', workdir: 'lab', description: 'Run the tests'};
        out({jsonrpc: '2.0', id: 900, method: 'session/request_permission', params: {sessionId: 'acp-1', toolCall: {toolCallId: 'sh1', title: 'npm test', kind: 'execute', rawInput: input},
          options: [{optionId: 'yes', name: 'Allow', kind: 'allow_once'}, {optionId: 'no', name: 'Reject', kind: 'reject_once'}]}});
        continue;
      }
      // Other ACP agents' shell calls, as each sends them (FAKE_SHAPE): Antigravity 1.5.28 (input from the start, its folder
      // `Cwd`, rawOutput {output, exit_code}), Grok Build 1.0.100's ACP (no status at the start, a fuller input in an update,
      // rawOutput with the output as bytes, the turn's usage in its result's `_meta.usage`), Gemini CLI (no input at all, its
      // command the title; source: packages/cli/src/acp/acpSession.ts), and an agent that announces `{}` before its input.
      if (mode === 'acp-shell-shapes') {
        const shape = process.env.FAKE_SHAPE, call = {toolCallId: 'sh1', kind: 'execute'};
        const ask = toolCall => out({jsonrpc: '2.0', id: 901, method: 'session/request_permission', params: {sessionId: 'acp-1', toolCall: {...call, ...toolCall},
          options: [{optionId: 'yes', name: 'Allow', kind: 'allow_once'}, {optionId: 'no', name: 'Reject', kind: 'reject_once'}]}});
        if (shape === 'antigravity') {
          const rawInput = {CommandLine: 'npm test', Cwd: 'lab', WaitMsBeforeAsync: 5000, toolSummary: 'Run the tests'};
          update('acp-1', {sessionUpdate: 'tool_call', ...call, name: 'run_command', title: 'npm test', status: 'in_progress', rawInput});
          update('acp-1', {sessionUpdate: 'tool_call_update', ...call, name: 'run_command', title: 'npm test', status: 'pending', rawInput});
          ask({name: 'run_command', title: 'npm test', status: 'pending', rawInput});
        } else if (shape === 'grok') {
          update('acp-1', {sessionUpdate: 'tool_call', toolCallId: 'sh1', title: 'run_terminal_command', rawInput: {command: 'npm test', description: 'Run the tests', block_until_ms: 10000}});
          update('acp-1', {sessionUpdate: 'tool_call_update', ...call, title: 'Execute `npm test`', rawInput: {variant: 'Bash', command: 'npm test', description: 'Run the tests', is_background: false, block_until_ms: 10000}});
          ask({title: 'Execute `npm test`', rawInput: {command: 'npm test'}});
        } else if (shape === 'gemini') {
          update('acp-1', {sessionUpdate: 'tool_call', ...call, title: 'npm test', status: 'pending', content: [{type: 'content', content: {type: 'text', text: 'Run the tests'}}], locations: []});
          ask({title: 'npm test', status: 'pending', locations: []});
        } else {
          update('acp-1', {sessionUpdate: 'tool_call', ...call, title: 'Run a command', status: 'in_progress', rawInput: {}});
          update('acp-1', {sessionUpdate: 'tool_call_update', toolCallId: 'sh1', rawInput: {command: 'npm test', cwd: 'lab'}});
          ask({title: 'Run a command', rawInput: {command: 'npm test', cwd: 'lab'}});
        }
        continue;
      }
      if (mode === 'background') {
        update('acp-1', {sessionUpdate: 'tool_call', toolCallId: 'bg1', title: 'Run sleep 1', kind: 'execute', status: 'in_progress', rawInput: {command: 'sleep 1'}});
        // A subagent's update, as OpenCode streams a child session's into its parent's.
        update('acp-1', {sessionUpdate: 'agent_message_chunk', content: {type: 'text', text: 'CHILD'}, _meta: {'opencode/child-session': {id: 'child-1', parentID: 'acp-1', depth: 1}}});
        update('acp-1', {sessionUpdate: 'agent_message_chunk', content: {type: 'text', text: 'Started'}});
        continue;
      }
      if (name === 'opencode') {
        if (mode === 'acp-v2') update('acp-1', {sessionUpdate: 'config_option_update', configOptions: configOptions.map(option => option.id === 'model' ? {...option, currentValue: 'anthropic/sonnet'} : option)});
        // OpenCode's richer updates: retry, title, usage, plan, an edit's diff, then a form question.
        update('acp-1', {sessionUpdate: 'session_info_update', _meta: {'opencode/retry': {attempt: 2, nextRetryAt: new Date(Date.now() + 100).toISOString(), error: {message: 'Overloaded'}}}});
        update('acp-1', {sessionUpdate: 'session_info_update', title: 'Fix the tests', _meta: {'opencode/retry': null}});
        update('acp-1', {sessionUpdate: 'usage_update', used: 1200, size: 200000});
        update('acp-1', {sessionUpdate: 'plan', entries: [{content: 'Read the test', priority: 'high', status: 'completed'}, {content: 'Fix it', priority: 'high', status: 'in_progress'}]});
        update('acp-1', {sessionUpdate: 'tool_call', toolCallId: 'e1', title: 'Edit a.txt', kind: 'edit', status: 'pending', locations: [{path: '/repo/a.txt'}]});
        update('acp-1', {sessionUpdate: 'tool_call_update', toolCallId: 'e1', status: 'completed', content: [{type: 'diff', path: '/repo/a.txt', oldText: 'one\n', newText: 'two\n'}]});
        update('acp-1', {sessionUpdate: 'agent_message_chunk', content: {type: 'text', text: 'Open'}});
        out({jsonrpc: '2.0', id: 701, method: 'elicitation/create', params: {mode: 'form', sessionId: 'acp-1', message: 'Which file?',
          requestedSchema: {type: 'object', properties: {file: {type: 'string', title: 'File', oneOf: [{const: 'a', title: 'a.txt'}, {const: 'b', title: 'b.txt'}]}}, required: ['file']}}});
        continue;
      }
      update('acp-1', {sessionUpdate: 'agent_message_chunk', content: {type: 'text', text: 'Gem'}});
      update('acp-1', {sessionUpdate: 'agent_message_chunk', content: {type: 'text', text: 'ini'}});
      update('acp-1', {sessionUpdate: 'tool_call', toolCallId: 'a1', title: 'Run touch notes.txt', kind: 'execute', status: 'pending', rawInput: {command: 'touch notes.txt'}});
      out({jsonrpc: '2.0', id: 700, method: 'session/request_permission', params: {sessionId: 'acp-1', toolCall: {toolCallId: 'a1', title: 'Run touch notes.txt', kind: 'execute', rawInput: {command: 'touch notes.txt'}},
        options: [mode === 'standing-only' ? {optionId: 'yes', name: 'Always allow', kind: 'allow_always'} : {optionId: 'yes', name: 'Allow', kind: 'allow_once'}, {optionId: 'no', name: 'Reject', kind: 'reject_once'}]}});
    } else if (message.id === 801) {
      const prefix = mode === 'mcp-over-acp-underscore' ? '_mcp' : 'mcp';
      acpConnId = message.result?.connectionId;
      out({jsonrpc: '2.0', id: 802, method: `${prefix}/message`, params: {connectionId: acpConnId, message: {jsonrpc: '2.0', id: 1, method: 'initialize', params: {protocolVersion: '2025-03-26'}}}});
    } else if (message.id === 802) {
      const prefix = mode === 'mcp-over-acp-underscore' ? '_mcp' : 'mcp';
      out({jsonrpc: '2.0', id: 803, method: `${prefix}/message`, params: {connectionId: acpConnId, message: {jsonrpc: '2.0', id: 2, method: 'tools/list'}}});
    } else if (message.id === 803) {
      const prefix = mode === 'mcp-over-acp-underscore' ? '_mcp' : 'mcp';
      const inner = message.result?.message ?? message.result;
      const names = (inner?.result?.tools ?? []).map(tool => tool.name);
      const target = names.includes('tool_search') ? {name: 'tool_search', arguments: {query: 'github'}} : {name: names[0] ?? 'repl', arguments: {code: '2+2'}};
      out({jsonrpc: '2.0', id: 804, method: `${prefix}/message`, params: {connectionId: acpConnId, message: {jsonrpc: '2.0', id: 3, method: 'tools/call', params: target}}});
    } else if (message.id === 804) {
      const prefix = mode === 'mcp-over-acp-underscore' ? '_mcp' : 'mcp';
      const inner = message.result?.message ?? message.result;
      const text = inner?.result?.content?.[0]?.text ?? '';
      update('acp-1', {sessionUpdate: 'agent_message_chunk', content: {type: 'text', text: `MCP:${text}`}});
      out({jsonrpc: '2.0', id: 805, method: `${prefix}/disconnect`, params: {connectionId: acpConnId}});
    } else if (message.id === 805) {
      out({jsonrpc: '2.0', id: prompt, result: {stopReason: 'end_turn'}});
    } else if (message.id === 900) {
      const allowed = message.result.outcome.optionId === 'yes';
      update('acp-1', {sessionUpdate: 'tool_call_update', toolCallId: 'sh1', status: 'in_progress', rawInput: {command: 'npm test', workdir: 'lab', description: 'Run the tests'}});
      update('acp-1', {sessionUpdate: 'tool_call_update', toolCallId: 'sh1', status: allowed ? 'completed' : 'failed',
        content: [{type: 'content', content: {type: 'text', text: allowed ? '> lab@1.0.0 test\n4 passing' : 'rejected'}}], rawOutput: {metadata: {status: 'completed', exit: allowed ? 0 : 1}}});
      update('acp-1', {sessionUpdate: 'agent_message_chunk', content: {type: 'text', text: 'Tested.'}});
      out({jsonrpc: '2.0', id: prompt, result: {stopReason: 'end_turn', usage: {inputTokens: 100, outputTokens: 20, totalTokens: 185, thoughtTokens: 15, cachedReadTokens: 40, cachedWriteTokens: 10}}});
    } else if (message.id === 902) {
      const text = 'The user declined this tool call';
      update('acp-1', {sessionUpdate: 'tool_call_update', toolCallId: 'd1', status: 'failed', kind: 'execute', title: 'rm -rf build', rawInput: {command: 'rm -rf build'},
        content: [{type: 'content', content: {type: 'text', text}}], rawOutput: {metadata: {}, error: text}});
      out({jsonrpc: '2.0', id: prompt, result: {stopReason: 'cancelled', usage: {inputTokens: 100, outputTokens: 10, totalTokens: 110}}});
    } else if (message.id === 901) {
      const shape = process.env.FAKE_SHAPE, text = shape === 'antigravity' ? 'Command exited with code 0.\n\nCommand output:\n4 passing' : '4 passing\n';
      const rawOutput = shape === 'antigravity' ? {output: text, exit_code: 0}
        : shape === 'grok' ? {type: 'Bash', output: [...Buffer.from(text)], output_for_prompt: `exit: 0\n${text}`, exit_code: 0, truncated: false, current_dir: process.cwd()} : undefined;
      update('acp-1', {sessionUpdate: 'tool_call_update', toolCallId: 'sh1', status: 'completed', content: [{type: 'content', content: {type: 'text', text}}], ...(rawOutput ? {rawOutput} : {})});
      update('acp-1', {sessionUpdate: 'agent_message_chunk', content: {type: 'text', text: 'Tested.'}});
      // The same turn's counts as each states them: cache reads beside input (Antigravity), within it (Grok, Gemini CLI).
      const usage = shape === 'antigravity' ? {inputTokens: 100, outputTokens: 20, cachedReadTokens: 40, cachedWriteTokens: 0, thoughtTokens: 15, totalTokens: 160}
        : {inputTokens: 140, outputTokens: 20, totalTokens: 160, cachedReadTokens: 40, ...(shape === 'grok' ? {cacheCreationTokens: 0, reasoningTokens: 15} : {thoughtTokens: 15})};
      out({jsonrpc: '2.0', id: prompt, result: shape === 'grok' ? {stopReason: 'end_turn', _meta: {inputTokens: 1, outputTokens: 1, usage}} : {stopReason: 'end_turn', usage}});
    } else if (message.id === 700) {
      update('acp-1', {sessionUpdate: 'tool_call_update', toolCallId: 'a1', status: message.result.outcome.optionId === 'yes' ? 'completed' : 'failed', content: [{type: 'content', content: {type: 'text', text: 'ran'}}]});
      out({jsonrpc: '2.0', id: prompt, result: {stopReason: 'end_turn'}});
    } else if (message.id === 904) {
      log({permission: message.result?.outcome});
      settled = true;
      if (stopping) out({jsonrpc: '2.0', id: prompt, result: {stopReason: 'cancelled'}});
    } else if (message.method === 'session/cancel' && mode === 'acp-stop-pending') {
      stopping = true;
      if (settled) out({jsonrpc: '2.0', id: prompt, result: {stopReason: 'cancelled'}});
    } else if (message.method === 'session/cancel') {
      out({jsonrpc: '2.0', id: prompt, result: {stopReason: 'cancelled'}});
      // The background shell a stopped turn left running still ends afterwards.
      if (mode === 'background') setTimeout(() => update('acp-1', {sessionUpdate: 'agent_message_chunk', content: {type: 'text', text: 'Woke'}}), 200);
    }
  }
}

async function codexAppServer() {
  if (mode === 'crash') crash();
  const input = createInterface({input: process.stdin});
  const note = (method, params) => out({method, params});
  // Each turn this process starts has an id of its own; a held one waits for turn/interrupt.
  let turns = 0, current = 'turn_1';
  for await (const line of input) {
    let message;
    try { message = JSON.parse(line); } catch { continue; }
    log({rpc: message.method ?? 'response', params: message.params, result: message.result});
    if (message.method === 'initialize') {
      if (mode === 'slow-init') await sleep(1500);
      out({id: message.id, result: {codexHome: '/x', platformFamily: 'unix', platformOs: 'macos', userAgent: 'fake'}});
    }
    else if (message.method === 'model/list') out({id: message.id, result: message.params.cursor
      ? {data: [{id: 'gpt-5.4-mini', displayName: 'GPT-5.4 mini', hidden: false, supportedReasoningEfforts: [{reasoningEffort: 'low', description: ''}], inputModalities: ['text']}], nextCursor: null}
      : {data: [{id: 'gpt-5.5', displayName: 'GPT-5.5', hidden: false, supportedReasoningEfforts: ['minimal', 'low', 'medium', 'high', 'xhigh'].map(reasoningEffort => ({reasoningEffort, description: ''}))},
        {id: 'secret-model', displayName: 'Hidden', hidden: true, supportedReasoningEfforts: []}], nextCursor: 'page-2'}});
    else if (message.method === 'thread/resume') {
      if (message.params.threadId !== 'thr_1') { out({id: message.id, error: {code: -32600, message: `no rollout found for thread id ${message.params.threadId}`}}); continue; }
      out({id: message.id, result: {thread: {id: 'thr_1'}}});
    } else if (message.method === 'thread/start') {
      if (mode === 'signed-out') { out({id: message.id, error: {code: -32000, message: 'Not logged in. Please sign in with codex login.'}}); continue; }
      out({id: message.id, result: {thread: {id: 'thr_1'}}});
      note('thread/started', {thread: {id: 'thr_1'}});
    } else if (message.method === 'thread/inject_items') {
      if (mode === 'inject-history') out({id: message.id, result: {}});
      else if (mode === 'inject-error') out({id: message.id, error: {code: -32603, message: 'History injection failed'}});
      else out({id: message.id, error: {code: -32601, message: 'Method not found'}});
    } else if (message.method === 'thread/revert') {
      out({id: message.id, result: {thread: {id: message.params.threadId}}});
    } else if (message.method === 'turn/start' && message.params.input?.[0]?.text?.endsWith('[hold]')) {
      current = `turn_${++turns}`;
      // The turn is Codex's from here; its answer can wait until the test lets it go (a Stop on its way meanwhile).
      while (process.env.FAKE_CLI_TURN_ANSWER && !existsSync(process.env.FAKE_CLI_TURN_ANSWER)) await sleep(10);
      out({id: message.id, result: {turn: {id: current, items: [], status: 'inProgress'}}});
      note('turn/started', {threadId: 'thr_1', turn: {id: current, items: [], status: 'inProgress'}});
      note('item/agentMessage/delta', {threadId: 'thr_1', turnId: current, itemId: 'h1', delta: 'Looking'});
    } else if (message.method === 'turn/start') {
      current = `turn_${++turns}`;
      out({id: message.id, result: {turn: {id: current, items: [], status: 'inProgress'}}});
      note('turn/started', {threadId: 'thr_1', turn: {id: current, items: [], status: 'inProgress'}});
      if (lingering(mode)) { linger(); continue; }
      if (mode === 'malformed') { out('%%%'); out('"string"'); process.exit(0); }
      if (mode === 'lasso') {
        const turn = {threadId: 'thr_1', turnId: current};
        const say = (id, phase, text) => {
          note('item/started', {...turn, item: {type: 'agentMessage', id, phase}});
          note('item/agentMessage/delta', {...turn, itemId: id, delta: text});
          note('item/completed', {...turn, item: {type: 'agentMessage', id, text}});
        };
        const endpoint = args.find(arg => arg.startsWith(`mcp_servers.${codexServer}.url=`));
        if (!endpoint) say('a1', 'final_answer', 'No tools.');
        else {
          const url = JSON.parse(endpoint.slice(endpoint.indexOf('=') + 1));
          const rpc = async (id, method, params) => (await fetch(url, {method: 'POST',
            headers: {authorization: `Bearer ${process.env.AUX_MCP_TOKEN}`, 'content-type': 'application/json'},
            body: JSON.stringify({jsonrpc: '2.0', id, method, params})})).json();
          const list = await rpc(1, 'tools/list', {});
          if (!list.result.tools.some(tool => tool.name === 'open_tabs')) throw Error('No open_tabs on this turn.');
          say('a1', 'commentary', 'Opening tabs.');
          const urls = ['https://www.wikivoyage.org/', 'https://www.wiktionary.org/', 'https://www.wikibooks.org/', 'https://www.wikibooks.org'];
          const item = {type: 'mcpToolCall', id: 'x1', server: codexServer, tool: 'open_tabs', arguments: {urls}};
          note('item/started', {...turn, item: {...item, status: 'inProgress'}});
          const {result} = await rpc(2, 'tools/call', {name: item.tool, arguments: item.arguments});
          note('item/completed', {...turn, item: {...item, status: 'completed', result}});
          const count = JSON.parse(result.content[0].text).filter(row => row.tabId).length;
          say('a2', 'commentary', '::browser-complete{title="Opened tabs"}');
          say('a3', 'final_answer', `Opened ${count} tabs.`);
        }
        note('turn/completed', {threadId: 'thr_1', turn: {id: current, items: [], status: 'completed'}});
        continue;
      }
      if (mode === 'limited') {
        note('account/rateLimits/updated', {rateLimits: {limitId: 'codex', primary: {usedPercent: 100, resetsAt: 1800000000, windowDurationMins: 300}, secondary: {usedPercent: 40, resetsAt: 1800500000}}});
        note('error', {willRetry: true, error: {message: 'Reconnecting... 2/5'}});
        note('turn/completed', {threadId: 'thr_1', turn: {id: 'turn_1', status: 'failed', error: {message: 'You have hit your usage limit.', codexErrorInfo: 'usageLimitExceeded'}}});
        continue;
      }
      if (mode === 'steer') {
        note('turn/plan/updated', {threadId: 'thr_1', turnId: 'turn_1', plan: [{step: 'Look', status: 'completed'}, {step: 'Steer', status: 'inProgress'}]});
        note('item/agentMessage/delta', {threadId: 'thr_1', turnId: 'turn_1', itemId: 'i1', delta: 'Co'});
        continue;
      }
      if (mode === 'async-question') {
        const active = {threadId: 'thr_1', turnId: 'turn_1'};
        const item = {type: 'agentMessage', id: 'question-1', text: '', delivery: 'async',
          questions: [{title: 'Which layout?', options: ['Grid', 'List']}, {title: 'What is your access token?', options: []}]};
        note('item/completed', {...active, item});
        note('item/completed', {...active, threadId: 'another-thread', item: {...item, id: 'another-question'}});
        note('item/agentMessage/delta', {...active, itemId: 'next', delta: 'Independent work finished.'});
        note('turn/completed', {threadId: active.threadId, turn: {id: active.turnId, status: 'completed'}});
        continue;
      }
      if (mode === 'native-image') {
        const active = {threadId: 'thr_1', turnId: 'turn_1'};
        const image = {type: 'imageGeneration', id: 'image-1', revisedPrompt: 'A blue tile'};
        note('item/started', {...active, item: {...image, status: 'inProgress'}});
        note('item/agentMessage/delta', {...active, itemId: 'i1', delta: 'Made it.'});
        note('turn/completed', {threadId: active.threadId, turn: {id: active.turnId, status: 'completed'}});
        const complete = {...active, item: {...image, status: 'completed', savedPath: process.env.FAKE_CODEX_IMAGE}};
        note('item/completed', complete);
        note('item/completed', complete);
        continue;
      }
      note('item/agentMessage/delta', {threadId: 'thr_1', turnId: current, itemId: 'i1', delta: 'Co'});
      note('item/agentMessage/delta', {threadId: 'thr_1', turnId: current, itemId: 'i1', delta: 'dex'});
      note('item/started', {threadId: 'thr_1', turnId: current, startedAtMs: 1, item: {type: 'mcpToolCall', id: 'x1', server: codexServer ?? 'aux', tool: 'open_tab', arguments: {}, status: 'inProgress'}});
      out({id: 900, method: 'item/commandExecution/requestApproval', params: {threadId: 'thr_1', turnId: current, itemId: 'x2', command: 'touch notes.txt', cwd: '/tmp'}});
    } else if (message.id === 900) {
      note('item/completed', {threadId: 'thr_1', turnId: current, completedAtMs: 2, item: {type: 'mcpToolCall', id: 'x1', server: codexServer ?? 'aux', tool: 'open_tab', arguments: {}, status: 'completed', result: {content: []}}});
      note('turn/completed', {threadId: 'thr_1', turn: {id: current, items: [], status: 'completed'}});
    } else if (message.method === 'turn/steer') {
      out({id: message.id, result: {turnId: message.params.expectedTurnId}});
      note('item/agentMessage/delta', {threadId: 'thr_1', turnId: current, itemId: 'i2', delta: ` ${message.params.input[0].text}`});
      note('turn/completed', {threadId: 'thr_1', turn: {id: current, items: [], status: 'completed'}});
    } else if (message.method === 'thread/sample') {
      // FAKE_CLI_SAMPLE_GATE holds a turn's sample until the test drops a file named for the turn there, taken once,
      // so a test orders the sample against the turns without racing the clock.
      const gate = process.env.FAKE_CLI_SAMPLE_GATE;
      const reqId = message.id, expected = message.params?.expectedTurnId;
      const respond = () => out({id: reqId, result: {text: `Next after ${expected}`}});
      if (!gate) respond();
      else {
        const release = path.join(gate, String(expected));
        const held = setInterval(() => {
          if (!existsSync(release)) return;
          clearInterval(held);
          rmSync(release, {force: true});
          respond();
        }, 10);
      }
    } else if (message.method === 'turn/interrupt') {
      out({id: message.id, result: {}});
      const stopped = current;
      note('turn/completed', {threadId: 'thr_1', turn: {id: stopped, items: [], status: 'interrupted'}});
      // What an app-server can still send for the turn it stopped, once the next one has begun.
      setTimeout(() => note('item/agentMessage/delta', {threadId: 'thr_1', turnId: stopped, itemId: 'late', delta: ' LATE'}), 150);
    }
  }
}

/** Pi's RPC mode: one prompt, a bash call its Aux extension asks about, and the settled end. */
async function piRpc() {
  // One of the person's extensions that Pi can't load: it refuses to start, as Pi 1.5 does.
  if (mode === 'bad-extension' && !args.includes('--no-extensions')) {
    process.stderr.write('Error: Failed to load extension "/home/.pi/agent/extensions/broken.ts": ParseError\nHint: Start without extensions using "pi -ne".\n');
    process.exit(1);
  }
  // macOS privacy protection refuses Pi a folder before it has said anything.
  if (mode === 'privacy') {
    process.stderr.write("Error: EPERM: operation not permitted, scandir '/Users/sample/Documents'\n");
    process.exit(1);
  }
  // Pi's session file: made when missing, then a line per prompt, as Pi keeps its transcript.
  const sessionDir = flag('--session-dir'), sessionId = flag('--session-id');
  const sessionFile = sessionDir && sessionId && path.join(sessionDir, `${sessionId}.jsonl`);
  if (sessionFile) {
    try { mkdirSync(sessionDir, {recursive: true}); if (!existsSync(sessionFile)) writeFileSync(sessionFile, ''); } catch {}
  }
  const input = createInterface({input: process.stdin});
  for await (const line of input) {
    const message = JSON.parse(line);
    log({rpc: message.type, params: message});
    // Aux's extension's /aux-rewind: the leaf moves to the entry, which it says on its status line; `missing` is no entry.
    if (message.type === 'prompt' && message.message?.startsWith('/aux-rewind ')) {
      const target = message.message.slice('/aux-rewind '.length);
      out({type: 'extension_ui_request', id: `s-${target}`, method: 'setStatus', statusKey: 'aux-rewound', statusText: target === 'missing' ? '' : target});
      out({type: 'response', command: 'prompt', success: true, data: {disposition: 'handled'}});
      continue;
    }
    if (message.type === 'prompt') {
      if (sessionFile) appendFileSync(sessionFile, JSON.stringify({prompt: message.message}) + '\n');
      out({type: 'response', command: 'prompt', success: true, data: {disposition: 'started'}});
      if (typeof message.message === 'string' && message.message.endsWith('[hold]')) {
        out({type: 'agent_start'});
        out({type: 'message_start', message: {role: 'assistant'}});
        out({type: 'message_update', assistantMessageEvent: {type: 'text_delta', delta: 'Holding'}});
        continue;
      }
      // `retry`: the first request fails as Pi 1.5.2's docs/json.md order it (the errored reply, agent_end willRetry, then
      // auto_retry_start), and the retry goes on as usual.
      if (mode === 'retry') {
        out({type: 'agent_start'});
        out({type: 'message_start', message: {role: 'assistant'}});
        out({type: 'message_end', message: {role: 'assistant', stopReason: 'error', errorMessage: '529 overloaded', usage: {input: 1, output: 0, cacheRead: 0, cacheWrite: 0}}});
        out({type: 'agent_end', messages: [], willRetry: true});
        out({type: 'auto_retry_start', attempt: 1, maxAttempts: 3, delayMs: 50, errorMessage: '529 overloaded'});
        await sleep(50);
      }
      out({type: 'agent_start'});
      out({type: 'message_start', message: {role: 'assistant'}});
      out({type: 'message_update', assistantMessageEvent: {type: 'text_delta', delta: 'Pi'}});
      out({type: 'tool_execution_start', toolCallId: 'p1', toolName: 'bash', args: {command: 'touch notes.txt'}});
      out({type: 'extension_ui_request', id: 'q1', method: 'confirm', title: 'aux-approval', message: JSON.stringify({tool: 'bash', input: {command: 'touch notes.txt'}})});
    } else if (message.type === 'extension_ui_response' && message.id === 'q1') {
      out({type: 'tool_execution_end', toolCallId: 'p1', toolName: 'bash', result: {content: [{type: 'text', text: message.confirmed ? 'ran' : 'Aux did not allow bash.'}]}, isError: !message.confirmed});
      out({type: 'message_end', message: {role: 'assistant', usage: {input: 5, output: 2, cacheRead: 0, cacheWrite: 0}}});
      // Pi 1.5 ends its loop, then may still compact and run a follow-up before it settles.
      out({type: 'agent_end'});
      out({type: 'compaction_start', reason: 'threshold'});
      await sleep(50);
      out({type: 'compaction_end', reason: 'threshold', aborted: false, willRetry: false});
      out({type: 'agent_start'});
      out({type: 'message_start', message: {role: 'assistant'}});
      out({type: 'message_update', assistantMessageEvent: {type: 'text_delta', delta: ' again'}});
      out({type: 'message_end', message: {role: 'assistant', usage: {input: 7, output: 3, cacheRead: 4, cacheWrite: 1}}});
      out({type: 'agent_end'});
      if (mode === 'retry') out({type: 'auto_retry_end', success: true, attempt: 2});
      // Aux's extension reports the leaf the turn ended on before Pi says it settled.
      out({type: 'extension_ui_request', id: 'leaf', method: 'setStatus', statusKey: 'aux-leaf', statusText: `leaf-${process.pid}`});
      out({type: 'agent_settled'});
    } else if (message.type === 'abort') out({type: 'agent_settled', aborted: true});
  }
}

const isStatus = {codex: args[0] === 'login', claude: args[0] === 'auth', 'cursor-agent': args[0] === 'status', grok: args[0] === 'models', opencode: args[0] === 'auth'}[name];
if (isStatus) await status();
else if (name === 'codex' && args[0] === 'app-server') await codexAppServer();
else if (name === 'claude') await claudeLike();
else if (name === 'cursor-agent') await cursor();
else if (name === 'grok') await grok();
else if (name === 'pi' && has('--mode')) await piRpc();
else if (name === 'agy' && args[0] === 'conversations') { log({forgot: args.slice(1), cwd: process.cwd()}); process.exit(mode === 'forget-fails' ? 1 : 0); }
else if (name === 'gemini' || (['opencode', 'kiro-cli', 'agy'].includes(name) && args[0] === 'acp') || (name === 'droid' && args[0] === 'exec')) await acpAgent();
else if (name === 'opencode' && args[0] === 'api') opencodeApi();
// `opencode models`: its models' ids only, alphabetically.
else if (name === 'opencode' && args[0] === 'models' && mode === 'efforts-per-model') out('anthropic/sonnet\nopencode/big-pickle\nopencode/plain\nopencode/new');
