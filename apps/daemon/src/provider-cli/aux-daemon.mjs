/** Daemon side of the provider CLIs (design.md, "Integration"). The release build copies this
 * folder beside aux-native-entry.mjs and the composed entry calls one instance from its model
 * manager, model runtime, tRPC router, auth middleware and shutdown (integration.mjs). It reads
 * no credential: detection runs --version, the CLI's own status command and Codex's model list,
 * and a turn runs the CLI with the user's own login, its own actions asked through Aux's approvals. */
import {createHash, randomBytes, randomUUID, timingSafeEqual} from 'node:crypto';
import {existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync} from 'node:fs';
import {mkdir, rename, writeFile} from 'node:fs/promises';
import {homedir} from 'node:os';
import path from 'node:path';
import {CURSOR_SDK_PROVIDER, PROVIDERS, compatibilityNote, fastModel, modelSpecs, parseAuthStatus, providerById, settingsRow} from './catalog.mjs';
import {RUNNERS, createAcpRegistry} from './acp-registry.mjs';
import {detectAll, childEnvironment, resolveCommand} from './detect.mjs';
import {providerAnswers} from './choice-answer.mjs';
import {acpAnswers, acpNativeSessions} from './acp.mjs';
import {runTurn, prepareRunDirectory, removeRunDirectory, claudePermissionRequest, claudePermissionAnswer, PERMISSION_TOOL} from './drivers.mjs';
// SSH Projects: chats' run folders on hosts, and Codex's images read there.
import {forgetHostRuns, hostCodexImage, keepHostRunsIn} from './drivers.mjs';
import {KNOWN_ACP_AGENTS, createLocalAgents, parseCommand, resolveProgram, showCommand} from './local-agents.mjs';
import {admitChildren, capture, terminateAll, installExitCleanup} from './process.mjs';
import {failureClass, failureOf, redactFailure} from './turn.mjs';
import {answerOf, approvalKey, commandScope, payload} from './approval.mjs';
import {READ_HISTORY_TOOL, handoff, readHistory} from './handoff.mjs';
import {nativeRewind, recordFailure, recordTurn, rollbackClaudeAutoMemory, savedTurns} from './native-history.mjs';
import {retainCodexImage} from './codex-images.mjs';
import {codexMcpApps} from './codex-mcp-apps.mjs';
import {todosOf} from './stream.mjs';
import {auxToolOf, dropWarm, imagesNotice, isWarm, listWarmPool, loginNotice, noticeWords, recycleWarmPool, workMovedNotice} from './rpc.mjs';
import {listOpenCodeServers, recycleOpenCodeServers, stopAllOpenCodeServers} from './opencode-server.mjs';
import {CONFIG_ENV, DEFAULT_LOGIN, createClaudeLogins} from './claude-logins.mjs';
import {DEFAULT_CODEX_PROVIDER, codexLoginEnvironment, createCodexLogins, isNamedCodex} from './codex-logins.mjs';
import {CLAUDE_INSTRUCTIONS, adoptRunFolderWork, chatFolder, claudeTrusted, personTrusts, projectInstructions, shareAttachments} from './workspace.mjs';
import {CODE_MCP_TOOLS} from './code-tools.mjs';
import {buildCliPrompt} from '../prompts/cli.ts';
import {modelNotes} from '../prompts/system.ts';
import {modelFamily} from '../engine/model-tools.ts';

/** pi-ai `api` id of every CLI-backed model; the wrapped model runtime routes it here. */
export const API = 'aux-provider-cli';
/** Daemon provider id → CLI id. Codex and Claude Code take over the supplied subscription rows. */
export const DAEMON_PROVIDERS = Object.freeze({'openai-codex': 'codex', 'claude-code': 'claude', 'cursor-cli': 'cursor',
  'grok-cli': 'grok', 'opencode-cli': 'opencode', 'muse-cli': 'muse', 'droid-cli': 'droid', 'fx-cli': 'fx', 'kiro-cli': 'kiro', 'antigravity-cli': 'antigravity', 'pi-cli': 'pi',
  'copilot-cli': 'copilot', 'gemini-cli': 'gemini', 'amp-cli': 'amp', 'aider-cli': 'aider', 'local-agent-cli': 'local'});
/** The CLI (its catalog id) a recorded provider id names: a daemon id (`claude-code`, `muse-cli`), a named Codex connection,
 * the id a CLI replaces (catalog.mjs `replaces`: `xai-grok-oauth`, `github-copilot`), or a catalog id; else none. */
export const cliIdOf = provider => DAEMON_PROVIDERS[provider] ?? (isNamedCodex(provider) ? 'codex' : undefined)
  ?? PROVIDERS.find(entry => entry.replaces === provider)?.id ?? (providerById(provider) ? provider : undefined);
/** The Agent's tools a CLI turn may call over MCP: the browser, asking the user, Aux's settings and feedback, and Aux's coding tools. A CLI has its
 * own shell and file tools. A turn gets only those its session has, so the browser_ tools (Aux's
 * background computer use) reach a CLI only when the session was offered them, behind their
 * setting and bridge handshake (aux-daemon/computer/runtime.mjs TOOL_NAMES). */
export const MCP_TOOLS = Object.freeze(['repl', 'webfetch', 'websearch', 'download', 'get_time', 'ask_user_question',
  'memory_search', 'memory_read', 'memory_write', 'read_chat', 'desk_note',
  'audio_brain_transcript', 'audio_brain_search', 'audio_brain_jump',
  'generate_image', 'attach_image', 'history_search', 'history_read', 'message_agent', 'notification', 'aux_settings', 'submit_feedback', 'suggest_followup_routine', 'widget',
  'browser_open', 'browser_observe', 'browser_act', 'browser_look', 'browser_close', 'open_tabs', 'mac_windows', 'mac_open', 'mac_observe', 'mac_act', 'mac_pointer', 'mac_keys', 'mac_look', 'mac_script', 'computer_handoff',
  ...CODE_MCP_TOOLS]);
// Grok Build reads granted folders through these, since it takes no --add-dir, and so does the Cursor SDK, which has an
// empty filesystem; each path is checked against the chat's permissions.
export const GROK_FILE_TOOLS = Object.freeze(['read_file', 'fd', 'rg']);
export const MUSE_FILE_TOOLS = Object.freeze(['write_file', 'edit_file']);
// Cursor's print mode has no approval channel, so outside Full access its own writes and commands are off (drivers.mjs)
// and it writes and runs commands through these, which ask under the chat's access; the Cursor SDK has only Aux's tools.
export const CLI_ASKING_TOOLS = Object.freeze(['write_file', 'edit_file', 'bash']);
const FILE_TOOL_DRIVERS = new Set(['grok-streaming-json', 'cursor-stream-json', CURSOR_SDK_PROVIDER]);
/** The drivers whose process can stay warm between a chat's turns (OC-08, rpc.mjs park). */
const WARM_DRIVERS = new Set(['codex-app-server', 'acp', 'muse-msp', 'claude-stream-json', 'pi-rpc']);

/** Progressive deferred MCP tool exposure on Aux's per-turn CLI MCP bridge: when more than this many
 * eligible tools are attached, core tools stay direct while the rest are searchable via `tool_search`
 * and invocable via `tool_call` (and dynamically promoted via `notifications/tools/list_changed`). */
export const DEFERRED_TOOL_THRESHOLD = 16;
export const TOOL_SEARCH_NAME = 'tool_search';
export const TOOL_CALL_NAME = 'tool_call';
const CORE_DIRECT_TOOLS = new Set(['repl', 'webfetch', 'websearch', 'ask_user_question', 'suggest_followup_routine', 'widget',
  'memory_search', 'memory_read', 'memory_write', 'desk_note', 'audio_brain_transcript', 'audio_brain_search', 'audio_brain_jump', 'generate_image', 'attach_image', 'browser_open', 'mac_open',
  ...GROK_FILE_TOOLS, ...MUSE_FILE_TOOLS, ...CLI_ASKING_TOOLS]);
const AUTO_PROMOTE = Object.freeze({
  browser_open: ['browser_observe', 'browser_act', 'browser_look', 'browser_close'],
  mac_open: ['mac_observe', 'mac_act', 'mac_pointer', 'mac_keys', 'mac_look', 'mac_script'],
});
/** CLI/ACP tools that render live in-progress cards or run long enough to show immediately while executing
 * (instead of waiting behind a generic "Working" label). Fast read/edit tools and `repl` wait until
 * completion so ACP's final edit diff arrives with the call and short calls stay one atomic step. */
const EARLY_CARD_TOOLS = new Set([
  'generate_image', 'start_coder', 'workflow', 'simulator', 'dev_server',
  'bash', 'websearch', 'webfetch', 'download',
  'browser_open', 'browser_act', 'browser_observe', 'browser_look',
  'mac_open', 'mac_act', 'mac_observe', 'mac_look', 'mac_script',
]);
const hasValue = value => typeof value === 'string' ? value.length > 0 : Array.isArray(value) ? value.length > 0 : value !== undefined && value !== null;
const canRecordEarly = step => {
  if (step.name === 'subagent') return Boolean(step.args?.description || step.args?.prompt);
  if (step.name === 'generate_image') return !!step.args && Object.values(step.args).some(hasValue);
  return EARLY_CARD_TOOLS.has(step.name) && !!step.args && Object.values(step.args).some(hasValue);
};

export const MCP_PATH = /^\/mcp\/v1\/([A-Za-z0-9_-]{1,80})\/?$/;
const MCP_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'];
// Settings checks reuse a result for 30 s, or 2 s while a CLI is signed out or failing so a
// window-focus check sees a fresh `claude auth login`; model lists and chat reuse it for 5 min,
// so CLIs are not started in the background on every inventory read. A sign-in error drops it
// at once. A re-check runs only the CLIs that are signed out or failing, whose binary changed or
// whose result is 5 min old; the rest keep theirs. The login-shell PATH is reused for 5 min.
// Results are saved, so a restart shows them at once; the daemon's first detection waits for the
// first read or IDLE_MS, whichever is first, so it never competes with startup.
// A turn's MCP token lives as long as the turn; past an approval card's own longest wait it ends
// anyway. Detection gives up after DETECT_DEADLINE_MS and keeps what it knew. A CLI step's result
// keeps its head and tail up to MAX_STEP_OUTPUT characters in the transcript.
const CACHE_MS = 30000, RECHECK_MS = 2000, PASSIVE_MS = 5 * 60000, IDLE_MS = 10000, TOKEN_BACKSTOP_MS = 26 * 3600000, MAX_BODY = 32 << 20;
const DETECT_DEADLINE_MS = 120000, MAX_STEP_OUTPUT = 64 * 1024, WAKE_QUIET_MS = 10000, MAX_SUGGESTION = 500;
/* See THIRD_PARTY.md for applicable source credits. */
const CODEX_GOAL_GRACE_MS = 5000;
/** How long Quit waits for the turns it stopped to record how they ended. */
const STOP_RECORD_MS = 2000;
const SETTLED = new Set(['ready', 'not-installed']);
const sameBinary = (a, b) => !!a && !!b && a.size === b.size && a.mtimeMs === b.mtimeMs;
// Folder names for native CLI history and turn files.
const RUN_FOLDER = /^[0-9a-f]{32}$/;
const COST = Object.freeze({input: 0, output: 0, cacheRead: 0, cacheWrite: 0});
// `ultra`: Codex's level above max (codex 0.166), offered where the CLI lists it (integration.mjs ULTRA_EDITS).
const THINKING_LEVELS = new Set(['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra']);

// A CLI runs denied Aux's own folders; Cursor refuses a whole turn over a folder it can't stat.
const reachable = folder => !['Library/Application Support/Aux', 'Library/Caches/Aux'].some(denied => {
  const root = path.join(homedir(), denied);
  return folder === root || folder.startsWith(`${root}/`);
});

const owns = id => typeof id === 'string' && (Object.hasOwn(DAEMON_PROVIDERS, id) || isNamedCodex(id));
const efforts = spec => (spec.efforts ?? []).filter(level => THINKING_LEVELS.has(level));
const capability = (entry, spec) => ({name: spec.name ?? (spec.id === 'default' ? `${entry.product} default` : spec.id), reasoning: efforts(spec).length > 0,
  vision: entry.images && spec.vision !== false, contextWindow: spec.contextWindow ?? entry.contextWindow});
const modelInfo = (provider, entry, spec) => {
  const {name, reasoning, vision, contextWindow} = capability(entry, spec);
  return {id: spec.id, name, provider, ...(entry.providerName ? {providerName: entry.providerName} : {}), reasoning, contextWindow, maxTokens: 32000, availableThinkingLevels: ['off', ...efforts(spec)],
    supportsTools: spec.tools !== false, supportsFastMode: !!spec.fast, supportsVision: vision, isCustom: false, steering: entry.steering,
    planMode: !!(entry.plan || spec.plan)};
};
/** Whether the chat asked for Fast: the agent marks the turn's payload (package-edits.json), the
 * one place a CLI model's speed toggle reaches the stream. */
const askedFast = async options => {
  try { return (await options.onPayload?.({}))?.auxFastMode === true; } catch { return false; }
};
/** The model id the CLI takes: a Cursor model's variant for the effort and speed, else the model. */
const cliModelId = (spec, effort, fast) => {
  if (!spec.variants) return spec.id === 'default' ? undefined : spec.id;
  return spec.variants[`${effort ?? 'medium'}|${fast ? 1 : 0}`] ?? spec.variants[`${effort ?? 'medium'}|0`]
    ?? spec.variants['medium|0'] ?? Object.values(spec.variants)[0];
};
const piModel = (provider, entry, spec) => {
  const {name, reasoning, vision, contextWindow} = capability(entry, spec);
  return {id: spec.id, name, api: API, provider, baseUrl: '', supportsTools: spec.tools !== false, reasoning, input: vision ? ['text', 'image'] : ['text'], cost: {...COST}, contextWindow, maxTokens: 32000};
};
const digest = token => createHash('sha256').update(token).digest();
const json = (body, status = 200) => new Response(JSON.stringify(body), {status, headers: {'content-type': 'application/json'}});
const ok = (id, result) => ({jsonrpc: '2.0', id, result});
const rpcError = (id, code, message) => ({jsonrpc: '2.0', id, error: {code, message}});
const message = error => error instanceof Error ? error.message : String(error);

const textOf = (content, image = '[image omitted]') => typeof content === 'string' ? content : Array.isArray(content)
  ? content.map(part => part?.type === 'text' ? part.text : part?.type === 'image' ? image : '').filter(Boolean).join('\n') : '';
const imagesOf = message => (Array.isArray(message?.content) ? message.content : [])
  .filter(part => part?.type === 'image' && part.data).map(part => ({data: part.data, mimeType: part.mimeType ?? 'image/png'}));
const conversation = context => (context?.messages ?? []).filter(entry => entry && entry.role !== 'system');
/** A message with `map` applied to its text. */
const withText = (message, map) => ({...message, content: typeof message.content === 'string' ? map(message.content)
  : Array.isArray(message.content) ? message.content.map(part => part?.type === 'text' && typeof part.text === 'string' ? {...part, text: map(part.text)} : part) : message.content});
/** Steering messages as one CLI input: their text, and their images. */
const steerInput = messages => ({prompt: messages.map(entry => textOf(entry.content, '')).filter(Boolean).join('\n\n'), images: messages.flatMap(imagesOf)});

/** What a CLI turn is told about Aux (prompts/cli.ts), all of it built from the tools the turn offers, and then the
 * notes for its model's family (prompts/system.ts `modelNotes`), which the chat's prompt carries only for Aux's own engine. */
export const aboutAux = ({tools, model, ...folders}) =>
  [buildCliPrompt({tools, ...folders}), model ? modelNotes(modelFamily(model), tools) : ''].filter(Boolean).join('\n\n');

/** The system prompt from either context shape: pi's `systemPrompt` or a leading system message. */
export function systemPromptOf(context) {
  if (typeof context?.systemPrompt === 'string') return context.systemPrompt || undefined;
  return textOf(context?.messages?.find(entry => entry?.role === 'system')?.content) || undefined;
}

/** Keep the user's instructions and briefing pages intact. The CLI has its own workspace and receives
 * tool instructions that match the tools it can call. Older chats still carry the previous format. */
export function cliSystemPrompt(text, {nativeFolder} = {}) {
  if (!text) return text;
  const prompt = text
    .replace(/<skills_instructions>[^]*?<\/skills_instructions>/g, '')
    .replace(/^# Working directory\n\nYour current working directory is:[^]*?(?=<contexts>|<skills_instructions>|^# (?!Filesystem Access$|Memory$)|(?![^]))/m, '')
    .replace(/^## Artifacts\n[^]*?(?=^#{1,2} )/m, '')
    .replace(/^- Skills provide a good strategy\..*\n/m, '')
    .replace(/^Project memory: .*\(empty\)\. .*$/m, '');
  const sections = prompt.split('\n\n');
  const ownAgent = sections.findIndex(section => section.startsWith('## Agent: ') && section.includes('\nThe user chose this agent for the work.'));
  const generated = ownAgent < 0 ? sections.length : ownAgent;
  for (let index = 0; index < generated; index++) {
    const section = sections[index];
    // The skills list stays: each names its SKILL.md by full path, which any CLI reads with its own tools.
    if (/^## Memory\nYour memory of the user[^\n]+\nAux saves what matters[^\n]+$/.test(section)) {
      sections[index] = '';
    } else if (nativeFolder && section.startsWith(`## Files\nThe project is \`${nativeFolder}\`; relative paths start there.`)) {
      const remaining = section.split('\n').slice(2);
      sections[index] = remaining.length ? ['## Files', ...remaining].join('\n') : '';
    }
  }
  return sections.filter(Boolean).join('\n\n').trim() || undefined;
}

/** One prompt for a CLI that has no session for this thread yet: the latest user message, after
 * the earlier messages that fit the target model's window (handoff.mjs). `attached`: the latest
 * message's images travel beside the text. */
export const buildPrompt = (context, {window, attached = false} = {}) => handoff(conversation(context), {window, attached}).prompt;

function applyUsage(output, {usage, costUsd}) {
  if (usage && typeof usage === 'object') {
    const n = (value, key) => {
      if (!Number.isFinite(value) || value < 0) return 0;
      if (key) output.auxUsage.push(key);
      return value;
    };
    const cacheRead = n(usage.cache_read_input_tokens ?? usage.cache_read ?? usage.cache?.read ?? usage.cachedReadTokens, 'cacheRead');
    const cacheWrite = n(usage.cache_creation_input_tokens ?? usage.cache_write ?? usage.cache?.write ?? usage.cachedWriteTokens ?? usage.cacheCreationTokens, 'cacheWrite');
    // ACP's counts say by their total what they include. Reasoning tokens (`thoughtTokens`, Grok Build's `reasoningTokens`) are
    // output: counted beside the output tokens (OpenCode) they are added, within them (Antigravity, Grok) not again. Cached
    // tokens are kept apart from input here: an agent that counts them within its input (Grok, Gemini CLI: input and output
    // make the total) has them taken out of it, one that counts them beside it (OpenCode, Antigravity) not.
    const listed = n(usage.output_tokens ?? usage.output ?? usage.outputTokens, 'output'), thought = n(usage.thoughtTokens ?? usage.reasoningTokens);
    const given = n(usage.input_tokens ?? usage.input ?? usage.inputTokens, 'input'), cache = cacheRead + cacheWrite, total = usage.totalTokens;
    const within = cache > 0 && cache <= given && (total === given + listed || total === given + listed + thought);
    const input = within ? given - cache : given;
    const out = thought && (total === given + listed + thought + (within ? 0 : cache)) ? listed + thought : listed;
    Object.assign(output.usage, {input, output: out, cacheRead, cacheWrite, totalTokens: input + out + cacheRead + cacheWrite});
  }
  if (Number.isFinite(costUsd) && costUsd >= 0) {
    output.auxUsage.push('cost');
    output.usage.cost.total = costUsd;
    output.auxCostKind = 'cli-estimate';
  }
}

/** Whether a CLI is signed in on the person's plan, where a next-prompt suggestion costs no API money: Claude Code with
 * a subscription, Codex with ChatGPT. Its status says so (catalog.mjs). */
const onPlan = (entry, found) => entry.id === 'claude' ? !!found?.account?.plan : entry.id === 'codex' && /chatgpt/i.test(found?.account?.method ?? '');

// "Authentication error" is what the panel's error card files under sign-in problems.
const notReady = (entry, found) => entry.id === 'local' ? 'Add a custom agent in Settings › Models.' : found?.state === 'signed-out'
  ? `Authentication error: ${entry.product} is not signed in. Run ${entry.login} in Terminal, then check again in Settings › Models.`
  : !found || found.state === 'not-installed' ? `Install ${entry.product} to use your ${entry.label} plan in Aux.`
  : found.detail ?? `${entry.product} is not ready.`;

/** Whether Aux has a tool of its own to check a CLI's request as: a command, a fetch that names its URL, or a file
 * action that names its file. Aux's rules have nothing to say about anything else (they let an unknown tool run, and a
 * file or fetch tool with no target), so the chat's access decides it instead (approve). */
const named = value => typeof value === 'string' && value !== '';
const checkable = request => request.kind === 'command' || (request.kind === 'fetch' && named(request.url))
  || ((request.kind === 'write' || request.kind === 'read') && named(request.path));
/** The Aux tool call an approval request is checked as, so Aux's permission rules and approval
 * card see a CLI's own shell, file and fetch actions as the Agent's own, in the native tools'
 * argument shapes where Aux has the texts, with the card's payload in `auxApproval` (approval.mjs). */
function auxToolCall(request, product, confined = false) {
  // An action with no tool of Aux's is asked as kind `tool`, under the CLI's name for it and then the CLI's own:
  // a name the CLI chose can then never be taken for one of Aux's tools, with that tool's rules and its
  // read-only standing.
  if (!checkable(request)) return [`${request.name ?? request.kind ?? 'tool'} (${product})`, {...(request.input ?? {}), auxApproval: payload({...request, kind: 'tool'}, product)}];
  const auxApproval = {...payload(request, product), ...(confined ? {confined: true} : {})}, [change] = request.changes?.length === 1 ? request.changes : [];
  switch (request.kind) {
    case 'command': return ['bash', {command: request.command, ...(request.cwd ? {cwd: request.cwd} : {}), auxApproval}];
    case 'write':
      if (change?.oldText === null && typeof change.newText === 'string') return ['write_file', {file_path: request.path, content: change.newText, auxApproval}];
      if (typeof change?.oldText === 'string' && typeof change.newText === 'string') return ['edit_file', {path: request.path, edits: [{oldText: change.oldText, newText: change.newText}], auxApproval}];
      return ['edit_file', {path: request.path, auxApproval}];
    case 'read': return ['read_file', {path: request.path, auxApproval}];
    default: return ['webfetch', {url: request.url, auxApproval}];
  }
}
const toolName = name => String(name ?? 'tool').replace(/^(?:mcp__aux__|mcp_aux_|aux_{2,3}|aux[._/:-])/, '');
/** A CLI's tool lookups (Grok's search_tool, Muse's tool_search, Claude Code's ToolSearch): bookkeeping, not
 * work, so the transcript leaves them out. */
export const LOOKUP_TOOLS = Object.freeze(new Set(['search_tool', 'tool_search', 'ToolSearch', 'search_tools', 'list_tools', 'list_mcp_resources',
  'list_mcp_resource_templates', 'ListMcpResourcesTool']));
/** A CLI's call-another-tool wrappers (Grok's use_tool {tool_name, tool_input}, Aux's deferred tool_call {name, arguments}): drawn as the tool they called. */
const WRAPPERS = new Set(['use_tool', 'call_tool', 'invoke_tool', 'mcp_call', TOOL_CALL_NAME]);
const wrapped = (rawName, input) => {
  const base = toolName(rawName);
  const target = WRAPPERS.has(base) ? (typeof input?.tool_name === 'string' && input.tool_name ? input.tool_name
    : typeof input?.name === 'string' && input.name ? input.name : undefined) : undefined;
  return target ? [target, input.tool_input ?? input.arguments ?? input.input ?? input.args ?? {}] : undefined;
};
// A CLI's own tool under the Aux name the transcript draws a step for.
const STEP_NAMES = Object.freeze({commandExecution: 'bash', Bash: 'bash', run_terminal_command: 'bash', webSearch: 'websearch', fileChange: 'edit_file',
  Read: 'read_file', Write: 'write_file', Edit: 'edit_file', MultiEdit: 'edit_file', Grep: 'rg', Glob: 'fd', WebFetch: 'webfetch', WebSearch: 'websearch',
  // Pi's own tools, and Cursor's (its stream's `<name>ToolCall` kinds: readToolCall, shellToolCall, globToolCall …).
  read: 'read_file', write: 'write_file', edit: 'edit_file', grep: 'rg', find: 'fd', shell: 'bash', glob: 'fd', webFetch: 'webfetch',
  // Muse's web search item (stream.mjs museParser).
  web_search: 'websearch',
  // Droid's own tools, and Cursor's as its saved chats name them (native-sessions/readers).
  Execute: 'bash', Create: 'write_file', Shell: 'bash', StrReplace: 'edit_file'});
/** A CLI's own todo tools; their input becomes Aux's write_todos step (OC-09). */
const TODO_TOOLS = Object.freeze({TodoWrite: 'todos', todowrite: 'todos', todo_write: 'todos', update_plan: 'plan', write_todos: 'todos'});
export const cliTodos = (name, input) => TODO_TOOLS[toolName(name)] === 'plan' ? todosOf(input?.plan, {textKey: 'step'}) : todosOf(input?.todos);
/* See THIRD_PARTY.md for applicable source credits. */
const SUBAGENT_STEPS = new Set(['Agent', 'Task', 'subAgentActivity']);
/* See THIRD_PARTY.md for applicable source credits. */
export function patchOf({path: file, kind, movePath, diff}) {
  if (/^(?:diff --git |--- )/.test(diff)) return diff;
  const header = (before, after) => `--- ${before}\n+++ ${after}\n`;
  if (kind === 'add' || kind === 'delete') {
    const lines = diff.replace(/\n$/, '').split('\n'), range = `1,${lines.length}`, added = kind === 'add';
    return header(added ? '/dev/null' : `a/${file}`, added ? `b/${file}` : '/dev/null') + `@@ -${added ? '0,0' : range} +${added ? range : '0,0'} @@\n`
      + lines.map(line => (added ? '+' : '-') + line).join('\n');
  }
  return header(`a/${file}`, `b/${movePath ?? file}`) + diff;
}
export function stepOf(rawName, input, detail = {}) {
  const inner = wrapped(rawName, input);
  if (inner) return stepOf(inner[0], inner[1], detail);
  if (SUBAGENT_STEPS.has(rawName)) {
    const given = input && typeof input === 'object' ? input : {};
    return {name: 'subagent', args: {action: 'spawn', description: String(given.description ?? ''), ...(typeof given.prompt === 'string' ? {prompt: given.prompt} : {}),
      ...(typeof given.subagent_type === 'string' ? {agent: given.subagent_type} : {})}};
  }
  // A Codex file change draws as Aux's edit_file step with the CLI's own diffs, one file after another.
  const changes = detail.changes ?? [];
  if (changes.length && changes.every(each => typeof each.diff === 'string'))
    return {name: 'edit_file', cliName: rawName, cliInput: input, args: {path: changes[0].path, ...(changes.length > 1 ? {paths: changes.map(each => each.path)} : {}), diff: changes.map(patchOf).join('\n')}};
  // An ACP tool whose update carries a diff draws as Aux's edit_file step with that diff (one too large to show, as the plain step).
  const change = changes.length === 1 && typeof changes[0].newText === 'string' ? changes[0] : undefined;
  if (change) return {name: 'edit_file', cliName: rawName, cliInput: input, args: {path: change.path, edits: [{oldText: change.oldText ?? '', newText: change.newText ?? ''}]}};
  const name = STEP_NAMES[rawName] ?? toolName(rawName);
  // A shell step keeps the CLI's own input and reads its command where the CLI named it otherwise (ACP's `command`, stream.mjs).
  if (name === 'bash' && (input === undefined || (input && typeof input === 'object' && !Array.isArray(input)))) {
    const given = typeof input?.command === 'string' ? input.command : detail.command;
    return {name, args: {...input, ...(typeof given === 'string' ? {command: given} : {})}};
  }
  if (detail.paths?.length && (!input || typeof input !== 'object')) return {name, args: {paths: detail.paths, ...(input === undefined ? {} : {input})}};
  if (input && typeof input === 'object' && !Array.isArray(input)) return {name, args: detail.paths?.length ? {...input, paths: detail.paths} : input};
  if (name === 'bash') return {name, args: {command: [].concat(input ?? []).join(' ')}};
  if (name === 'edit_file') return {name, args: {path: [].concat(input ?? [])[0] ?? ''}};
  if (name === 'websearch') return {name, args: {query: String(input ?? '')}};
  return {name, args: input === undefined ? {} : {input}};
}
/** What a subagent's call says about the work, as Aux's step names it: the file, page, setting or action it was about,
 * without its contents (a write's text, an edit's replacements), which the row that sums the work up never reads. */
const WORK_ARGUMENTS = ['path', 'file_path', 'notebook_path', 'paths', 'url', 'action', 'key', 'procedure'];
export function workCall(rawName, input) {
  const {name, args} = stepOf(rawName, input);
  return {name, arguments: Object.fromEntries(WORK_ARGUMENTS.filter(key => args[key] !== undefined).map(key => [key, args[key]]))};
}
const ENVELOPE_KEYS = ['OkayOutput', 'ErrOutput', 'Ok', 'Err', 'text'];
const CALL_KEYS = new Set(['type', 'server', 'tool', 'server_name', 'tool_name', 'serverName', 'toolName']);
/** A step's result out of the envelope a CLI wraps it in: MCP content parts, Grok's
 * {type: 'MCP', output: {OkayOutput | ErrOutput}}, a {server, tool, result} record, {text}, or any of them as JSON text. `error` when the envelope says so.
 * Anything else, a tool's own JSON included, stays as it is. */
export function unwrapOutput(value, depth = 0) {
  if (depth > 4) return undefined;
  if (typeof value === 'string') {
    if (!/^\s*[{[]/.test(value)) return undefined;
    try { return unwrapOutput(JSON.parse(value), depth + 1); } catch { return undefined; }
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  if (Array.isArray(value.content) && value.content.every(part => part && typeof part === 'object' && typeof part.type === 'string'))
    return {text: textOf(value.content), error: value.isError === true};
  const keys = Object.keys(value), body = ['output', 'result'].filter(key => key in value);
  // A call record around the result: Grok's {type: 'MCP', tool_name, server_name, output}, fx's {server, tool, result}.
  if (body.length === 1 && keys.every(key => key === body[0] || CALL_KEYS.has(key))) {
    const inner = value[body[0]];
    return unwrapOutput(inner, depth + 1) ?? {text: typeof inner === 'string' ? inner : JSON.stringify(inner)};
  }
  if (keys.length === 1 && ENVELOPE_KEYS.includes(keys[0])) {
    const inner = value[keys[0]], error = /^Err/.test(keys[0]);
    const text = typeof inner === 'string' ? unwrapOutput(inner, depth + 1)?.text ?? inner : unwrapOutput(inner, depth + 1)?.text ?? JSON.stringify(inner);
    return {text, error};
  }
  return undefined;
}
/** A CLI step's result as transcript text, out of its envelope: its head and tail when it is long. */
export function outputText(value, limit = MAX_STEP_OUTPUT) {
  const text = unwrapOutput(value)?.text ?? (typeof value === 'string' ? value : JSON.stringify(value ?? '') ?? '');
  if (text.length <= limit) return text;
  const half = Math.floor(limit / 2);
  return `${text.slice(0, half)}\n…[${text.length - 2 * half} characters left out]…\n${text.slice(-half)}`;
}

const PLAN_DECLINE = 'Plan mode is on, so Aux changes no files. Finish the plan and stop: the person turns plan mode off when they want it carried out.';
const READ_ONLY_DECLINE = 'This chat is Read only, and Aux can\'t tell what this action would change, so it did not run. The person can change the chat\'s access if they want it.';
/** What a saved "always for this chat" answer allows, as Settings lists it (OC-24): never the file's text.
 * `access`: the chat's access when it was given, the only one it holds under (approve). */
export function grantOf(request, product, at, access) {
  // What it covers, as approvalKey keys it: a command's programs and subcommands, a fetch's site.
  const what = request.kind === 'command' ? commandScope(request.command) : request.kind === 'fetch' ? (URL.canParse(request.url ?? '') ? new URL(request.url).origin : request.url)
    : request.kind === 'tool' ? request.name : request.changes?.map(change => change.path).join(', ') || request.path;
  return {kind: request.kind, product, what: String(what ?? '').slice(0, 2000), ...(request.cwd ? {cwd: request.cwd} : {}), at, access};
}
const grantId = key => createHash('sha256').update(key).digest('hex').slice(0, 16);

/** JSON with every object's keys in order, so two spellings of the same arguments compare equal. */
const canonical = value => JSON.stringify(value ?? {}, (key, item) => item && typeof item === 'object' && !Array.isArray(item)
  ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) : item);
/** Aux's result for a CLI's step that called one of its tools (`call`: the tool's name and the input the step shows), from
 * the turn's `results` in the order they ran: the one whose request named the step's id, else the first of that tool with
 * the same arguments, else, for a step that shows no input, the first of that tool. Each result goes to one step. */
function takeResult(results, {name, input}, id) {
  const open = results.filter(result => !result.taken && result.name === name);
  const blank = input === undefined || canonical(input) === '{}';
  // A CLI may show the call with fields of its own beside what Aux received (Antigravity adds `toolSummary`): it is the
  // same call when every field Aux received is there with the same value.
  const covers = args => !!input && typeof input === 'object' && !!args && typeof args === 'object'
    && Object.entries(args).every(([key, value]) => canonical(input[key]) === canonical(value));
  const found = open.find(result => result.ids.includes(id)) ?? open.find(result => canonical(result.args) === canonical(input))
    ?? open.find(result => covers(result.args)) ?? (blank ? open[0] : undefined);
  if (found) found.taken = true;
  return found;
}

/** Each question's answer from ask_user_question's result text, whose lines are `- <header>: <answer>` in the
 * questions' order. Read by each known header in turn, so a header with a colon, two questions with one
 * header and an answer of several lines all come back whole. */
export function questionAnswers(text, questions) {
  const marks = [];
  let from = 0;
  for (const {header} of questions) {
    const mark = `\n- ${header}: `, at = text.indexOf(mark, from);
    marks.push(at === -1 ? null : {at, end: at + mark.length});
    if (at !== -1) from = at + mark.length;
  }
  return marks.map((mark, index) => mark ? text.slice(mark.end, marks.slice(index + 1).find(Boolean)?.at).trim() : '');
}

/** One daemon instance. Options exist for tests: detection, turn runner, environment and clock. */
export function createAuxProviderCli({detect = detectAll, run = runTurn, env = () => process.env, now = Date.now, cacheMs = CACHE_MS, passiveMs = PASSIVE_MS, log = console, answers = acpAnswers,
  detectDeadlineMs = DETECT_DEADLINE_MS, fetch = globalThis.fetch} = {}) {
  let snapshot = null, pending = null, config = {}, local = null, sessionsFile = null, detectionFile = null, idle = null, registry = null, logins = null, nativeHeld = null;
  let codexLogins;
  const listeners = new Map(), turns = new Map(), sessions = new Map(), chats = new Map(), runtimeControls = new Map(), statusListeners = new Set(), running = new Set();
  // The MCP event streams (GET) of a warm process's binding, which outlive its turns: the process keeps its stream from one
  // turn to the next instead of reconnecting between them with a token that works only while a turn is open.
  const bindings = new Map();
  /** Event streams that end with `signal`, each told when the tools change. */
  const eventStreams = (signal, digest) => {
    const sends = new Set();
    return {digest, signal, sends, changed: () => { for (const send of [...sends]) send(); }};
  };
  /** A chat's warm process is gone, or wasn't kept: its address, token, streams and promoted deferred tools go with it. */
  const unbind = session => {
    const bound = session.binding && bindings.get(session.binding.id);
    if (bound) {
      bindings.delete(session.binding.id);
      bound.end.abort();
    }
    delete session.binding;
    delete session.promoted;
  };
  const defaultCodexHome = () => {
    const base = env();
    return base.CODEX_HOME || path.join(base.HOME || homedir(), '.codex');
  };
  const namedCodex = (strict = false) => {
    try { return codexLogins?.list(defaultCodexHome()) ?? []; }
    catch (error) { if (strict) throw error; return []; }
  };
  const providerIds = () => [...Object.keys(DAEMON_PROVIDERS), ...namedCodex().map(login => login.id)];
  const namedEntry = login => ({...providerById('codex'), label: login.name, providerName: login.name,
    detectionId: login.id, login: login.login, logout: null, hiddenUnlessInstalled: true,
    ...(login.mode === 'authOverlay' && login.sharedHome ? {codexOverlay: {home: login.home, sharedHome: login.sharedHome}} : {}),
    configureEnvironment: value => codexLoginEnvironment(value, login.home, {mode: login.mode, sharedHome: login.sharedHome})});
  const sharesCodexHome = id => id === 'openai-codex'
    || (isNamedCodex(id) && namedCodex().find(login => login.id === id)?.mode === 'authOverlay');
  function entryFor(id) {
    if (id === CURSOR_SDK_PROVIDER) return providerById(id);
    if (!isNamedCodex(id)) return providerById(DAEMON_PROVIDERS[id]);
    const login = namedCodex().find(login => login.id === id);
    return login?.home ? namedEntry(login) : undefined;
  }
  /** Per chat, while Aux runs: actions the user allowed for this chat (approvalKey → what it allows, for the
   * saved-grants list, OC-24) and the CLI's last todo list. Past 64 chats the ones longest unused go, but never one
   * that holds a grant: "for this chat" lasts until the chat closes or the grant is taken back. */
  function chatFor(sessionId) {
    const state = chats.get(sessionId) ?? {always: new Map(), todos: [], turnSeq: 0, active: false, suggestionPublished: false};
    chats.delete(sessionId);
    chats.set(sessionId, state);
    for (const [key, kept] of chats) {
      if (chats.size <= 64) break;
      if (!kept.always.size && !kept.active) chats.delete(key);
    }
    return state;
  }
  function publish(sessionId, provider, event) {
    if (!sessionId || !statusListeners.size) return;
    const change = event.type === 'retry'
      ? {retry: event.cleared ? null : {attempt: event.attempt, ...(event.maxAttempts ? {maxAttempts: event.maxAttempts} : {}),
        ...(Number.isFinite(event.waitMs) ? {retryAt: new Date(now() + event.waitMs).toISOString()} : {}), message: redactFailure(event.message, 300)}}
      : event.type === 'limits' ? {limits: event.windows} : event.type === 'context' ? {context: {used: event.used, size: event.size, modelId: event.modelId}}
      : event.type === 'runtime' ? {runtime: event.runtime}
      : event.type === 'suggestion' ? {suggestion: event.text ?? null}
      : {title: event.title};
    for (const listener of statusListeners) try { listener({sessionId, provider, ...change}); } catch {}
  }
  const detectionIdOf = id => isNamedCodex(id) ? id : DAEMON_PROVIDERS[id];
  const detection = id => snapshot?.providers.find(found => found.id === detectionIdOf(id));
  // Local agents the person disconnected: Aux doesn't offer them; their CLI's sign-in stays.
  const off = new Set();
  const runnable = id => detection(id)?.state === 'ready' && !off.has(id) && (!isNamedCodex(id) || !!entryFor(id));
  const settled = () => !snapshot || snapshot.providers.every(found => SETTLED.has(found.state));
  const fresh = (maxAge = cacheMs) => !!snapshot && now() - snapshot.checkedAt < maxAge;
  const providerFresh = (id, maxAge = cacheMs) => {
    if (!snapshot) return false;
    if (fresh(maxAge)) return !isNamedCodex(id) || !!detection(id);
    if (detectionIdOf(id) === 'local') return true;
    const found = detection(id);
    return !!found && Number.isFinite(found.checkedAt) && now() - found.checkedAt < maxAge;
  };
  const key = () => JSON.stringify([snapshot?.providers.map(found => [found.id, found.state, found.version ?? null, found.models ?? null, found.modelCatalogUnavailable ?? false]) ?? null, [...off]]);
  const notifyListeners = () => { for (const notify of listeners.values()) try { notify(); } catch {} };

  /** The added commands, as the local provider's models. A command is never run to detect it. */
  function localDetection() {
    const agents = local?.list() ?? [];
    return {id: 'local', state: agents.length ? 'ready' : 'not-installed', path: null, models: agents.map(({id, name}) => ({id, name}))};
  }
  function updateLocalDetection() {
    if (!snapshot) return;
    const before = key();
    snapshot = {...snapshot, providers: [...snapshot.providers.filter(found => found.id !== 'local'), localDetection()]};
    save();
    if (key() !== before) notifyListeners();
  }
  function mergeProvider(found, directories, {notify = true, pathCheckedAt} = {}) {
    const before = key();
    const retained = (snapshot?.providers ?? []).filter(entry => entry.id !== found.id && entry.id !== 'local');
    const dirs = directories?.length ? directories : snapshot?.directories ?? [];
    const pathAt = pathCheckedAt ?? (directories?.length ? now() : snapshot?.pathCheckedAt ?? -Infinity);
    snapshot = {checkedAt: snapshot?.checkedAt ?? -Infinity, pathCheckedAt: pathAt, directories: dirs,
      providers: [...retained, found, localDetection()]};
    if (notify && key() !== before) notifyListeners();
  }

  /** Detect every CLI at most once per cache period; concurrent callers share one run. A forced
   * check (Check again) never joins a passive one that began before it: it runs right after. A
   * detection that hasn't finished by its deadline keeps the last result. */
  const queuedChecks = new Map(), pendingByProvider = new Map();
  function queueAfter(queueKey, prior, nextArgs) {
    if (!queuedChecks.has(queueKey)) {
      const next = () => { queuedChecks.delete(queueKey); return refresh(nextArgs); };
      queuedChecks.set(queueKey, prior.then(next, next));
    }
    return queuedChecks.get(queueKey);
  }
  function waitForProvider(run, detId) {
    if (run.settled.has(detId)) return Promise.resolve(snapshot);
    return new Promise(resolve => {
      const list = run.waiters.get(detId);
      if (list) list.push(resolve); else run.waiters.set(detId, [resolve]);
    });
  }
  function detectWithDeadline(args) {
    let deadline;
    return Promise.race([
      detect(args),
      new Promise((resolve, reject) => { deadline = setTimeout(() => reject(Error('Detection did not finish in time.')), detectDeadlineMs); deadline.unref?.(); }),
    ]).finally(() => clearTimeout(deadline));
  }
  const reuseDirectories = () => !!(snapshot?.directories.length && now() - snapshot.pathCheckedAt < passiveMs);
  const keepSettled = force => force ? undefined : (id, file, binary) => {
    const prior = snapshot?.providers.find(found => found.id === id);
    return prior && SETTLED.has(prior.state) && prior.path === file && sameBinary(prior.binary, binary) && now() - prior.checkedAt < passiveMs ? prior : undefined;
  };
  /** `light` (one provider, forced): its version and sign-in only, its model list read only when it has none yet, and the
   * login PATH read again while the CLI isn't found, as an install may have added a folder to it (setup's live check). */
  function refresh({force = false, maxAge = cacheMs, providerId, light = false} = {}) {
    if (providerId) {
      const selected = entryFor(providerId);
      if (!selected) return Promise.reject(Error('This Codex connection is unavailable.'));
      if (!force && providerFresh(providerId, maxAge)) return Promise.resolve(snapshot);
      const detId = selected.detectionId ?? selected.id;
      const inFlight = pendingByProvider.get(detId);
      if (inFlight) return !force || inFlight.forced ? inFlight : queueAfter(`${detId}:${light ? 'light' : 'true'}`, inFlight, {force, maxAge, providerId, light});
      if (pending && pending.covered.has(detId) && !pending.settled.has(detId)) {
        if (detId === 'local') {
          if (!snapshot) snapshot = {checkedAt: -Infinity, pathCheckedAt: -Infinity, directories: [], providers: [localDetection()]};
          return Promise.resolve(snapshot);
        }
        const waited = waitForProvider(pending, detId);
        return !force || pending.forced ? waited : queueAfter(`${detId}:${light ? 'light' : 'true'}`, waited, {force, maxAge, providerId, light});
      }
      const before = key();
      const promise = (async () => {
        const reuse = reuseDirectories() && !(light && !detection(providerId)?.path);
        try {
          const result = await detectWithDeadline({env: env(), log, previous: snapshot?.providers, reuse: keepSettled(force), freshModels: force && !light,
            providers: selected.id === 'local' ? [] : [selected], ...(reuse ? {searchDirectories: snapshot.directories} : {})});
          const checkedAt = now();
          const checked = result.providers.filter(found => found.id !== 'local').map(found => Number.isFinite(found.checkedAt) ? found : {...found, checkedAt});
          const retained = (snapshot?.providers ?? []).filter(found => found.id !== detId && found.id !== 'local');
          snapshot = {checkedAt: snapshot?.checkedAt ?? -Infinity, pathCheckedAt: reuse ? snapshot.pathCheckedAt : checkedAt,
            directories: result.directories, providers: [...retained, ...checked, localDetection()]};
          if (pending) pending.overridden.add(detId);
          save();
        } catch (error) {
          log.warn?.('[provider-cli] detection failed', message(error));
          throw Error(`Could not check ${selected.product}. Try again.`);
        } finally {
          pendingByProvider.delete(detId);
        }
        if (key() !== before) notifyListeners();
        return snapshot;
      })();
      promise.forced = force;
      pendingByProvider.set(detId, promise);
      return promise;
    }

    if (!force && fresh(maxAge)) return Promise.resolve(snapshot);
    if (pending) return !force || pending.forced ? pending : queueAfter('*:true', pending, {force, maxAge});
    const named = namedCodex().filter(login => login.home).map(namedEntry);
    const providers = named.length ? [...PROVIDERS, ...named] : undefined;
    const covered = new Set((providers ?? PROVIDERS).map(entry => entry.detectionId ?? entry.id));
    const before = key();
    const settled = new Set(), overridden = new Set(), waiters = new Map();
    const run = (async () => {
      const reuse = reuseDirectories();
      let active = true;
      const onProvider = (found, directories) => {
        if (!active || !found || typeof found.id !== 'string' || found.id === 'local') return;
        const stamped = Number.isFinite(found.checkedAt) ? found : {...found, checkedAt: now()};
        if (!overridden.has(stamped.id)) mergeProvider(stamped, directories, {notify: !force, pathCheckedAt: reuse ? snapshot.pathCheckedAt : undefined});
        settled.add(stamped.id);
        const waiting = waiters.get(stamped.id);
        if (waiting) {
          waiters.delete(stamped.id);
          for (const resolve of waiting) resolve(snapshot);
        }
      };
      try {
        const result = await detectWithDeadline({env: env(), log, previous: snapshot?.providers, reuse: keepSettled(force), freshModels: force,
          ...(providers ? {providers} : {}), ...(reuse ? {searchDirectories: snapshot.directories} : {}), onProvider});
        const checkedAt = now();
        const priorById = new Map((snapshot?.providers ?? []).map(found => [found.id, found]));
        const checked = result.providers.filter(found => found.id !== 'local').map(found =>
          overridden.has(found.id) && priorById.has(found.id) ? priorById.get(found.id) : (Number.isFinite(found.checkedAt) ? found : {...found, checkedAt}));
        const checkedIds = new Set(checked.map(found => found.id));
        const extra = (snapshot?.providers ?? []).filter(found => found.id !== 'local' && !checkedIds.has(found.id) && isNamedCodex(found.id) && !!entryFor(found.id));
        const beforeFinal = force ? before : key();
        snapshot = {checkedAt, pathCheckedAt: reuse ? snapshot.pathCheckedAt : checkedAt,
          directories: result.directories, providers: [...extra, ...checked, localDetection()]};
        save();
        if (key() !== beforeFinal) notifyListeners();
        if (!force) readEfforts();
      } catch (error) {
        log.warn?.('[provider-cli] detection failed', message(error));
        const beforeFail = force ? before : key();
        snapshot = {checkedAt: now(), pathCheckedAt: snapshot?.pathCheckedAt ?? 0, directories: snapshot?.directories ?? [], providers: snapshot?.providers ?? []};
        if (key() !== beforeFail) notifyListeners();
      } finally {
        active = false;
        pending = null;
        for (const list of waiters.values()) for (const resolve of list) resolve(snapshot);
        waiters.clear();
      }
      return snapshot;
    })();
    run.forced = force;
    run.covered = covered;
    run.settled = settled;
    run.overridden = overridden;
    run.waiters = waiters;
    pending = run;
    return pending;
  }
  const background = () => { if (!fresh(passiveMs)) refresh({maxAge: passiveMs}).catch(() => {}); };
  /** An agent that states its effort levels per model in an ACP session (OpenCode) has them read once for each version it
   * is found at, in the background, as Settings' refresh reads them: a passive check opens no session (it would start the
   * agent's MCP servers), so without this its levels would wait for a refresh by hand. One try per version per run. */
  const effortsRead = new Map();
  function readEfforts() {
    for (const providerId of Object.keys(DAEMON_PROVIDERS)) {
      const entry = entryFor(providerId), found = detection(providerId);
      const tried = JSON.stringify([found?.path, found?.version, found?.account?.id ?? found?.account?.email, found?.models?.map(model => model.id)]);
      if (!entry?.effortsPerModel || found?.state !== 'ready' || !found.models?.length || found.modelsSaid || effortsRead.get(providerId) === tried) continue;
      effortsRead.set(providerId, tried);
      refresh({force: true, providerId}).catch(error => log.warn?.(`[provider-cli] could not read ${entry.product}'s effort levels`, message(error)));
    }
  }

  /** Keeps the last detection for the next start. Local agents are listed from their own file. */
  function save() {
    if (!detectionFile) return true;
    const {pathCheckedAt, directories, providers} = snapshot ?? {pathCheckedAt: 0, directories: [], providers: []};
    const temporary = `${detectionFile}.${process.pid}.tmp`;
    try {
      mkdirSync(path.dirname(detectionFile), {recursive: true});
      writeFileSync(temporary, JSON.stringify({version: 1, pathCheckedAt, directories, providers: providers.filter(found => found.id !== 'local'), off: [...off]}), {mode: 0o600});
      renameSync(temporary, detectionFile);
      return true;
    } catch (error) {
      log.warn?.('[provider-cli] could not save detection', message(error));
      return false;
    }
  }
  /** The saved detection, shown at once. It counts as stale, so the first read checks it again. */
  function load() {
    try {
      const saved = JSON.parse(readFileSync(detectionFile, 'utf8'));
      if (saved?.version !== 1 || !Array.isArray(saved.directories) || !Array.isArray(saved.providers)) return;
      const providers = saved.providers.filter(found => typeof found?.id === 'string' && found.id !== 'local' && typeof found.state === 'string' && Number.isFinite(found.checkedAt));
      // Older detections used a static Claude list and saved no inventory. Discover it on the first read.
      for (const found of providers) if (found.id === 'claude' && found.state === 'ready' && !found.models?.length) found.checkedAt = -Infinity;
      for (const id of Array.isArray(saved.off) ? saved.off : []) if (owns(id)) off.add(id);
      snapshot = {checkedAt: -Infinity, pathCheckedAt: Number.isFinite(saved.pathCheckedAt) ? saved.pathCheckedAt : -Infinity, directories: saved.directories.filter(entry => typeof entry === 'string'),
        providers: [...providers, localDetection()]};
    } catch {}
  }

  function rows() {
    const tools = new Map(), has = tool => tools.get(tool) ?? tools.set(tool, !!resolveCommand([tool], snapshot?.directories ?? [])).get(tool);
    return Object.fromEntries(providerIds().flatMap(id => {
      const entry = entryFor(id);
      return entry ? [[id, {...settingsRow(entry, detection(id) ?? {state: 'not-installed'}, has), providerId: id, off: off.has(id)}]] : [];
    }));
  }

  const specs = id => modelSpecs(entryFor(id), detection(id));
  const models = () => providerIds().filter(runnable).flatMap(id => specs(id).map(spec => modelInfo(id, entryFor(id), spec)));
  /** Replace any supplied model for a CLI-owned provider with the CLI's own models.
   * Registers `notify` so background CLI detection always publishes `models:inventory-changed`
   * even when Settings > Models was never opened. */
  function decorateModels(list, accountId, notify) {
    if (notify) listeners.set(accountId ?? null, notify);
    background();
    return [...list.filter(model => !owns(model.provider)), ...models()];
  }

  /** Settings inventory: CLI providers are connected while their CLI is ready. Copilot and Gemini
   * appear only when their CLI is installed, unconnected while it fails. `notify` re-publishes the
   * inventory after a detection changes what it would contain. */
  function decorateInventory(value, accountId, notify) {
    if (notify) listeners.set(accountId ?? null, notify);
    const connectedProviders = value.connectedProviders.filter(entry => !owns(entry.providerId));
    const visibleModelIdsByProvider = {...value.visibleModelIdsByProvider};
    for (const id of providerIds()) {
      delete visibleModelIdsByProvider[id];
      const entry = entryFor(id);
      if (off.has(id) || !entry) continue;
      const found = detection(id), label = entry.providerName ? {name: entry.providerName} : {};
      if (runnable(id)) {
        connectedProviders.push({providerId: id, ...label, type: 'cli', driver: entry.driver, linked: true, state: 'active'});
        visibleModelIdsByProvider[id] = specs(id).map(spec => spec.id);
      } else if (entry.hiddenUnlessInstalled && found && found.state !== 'not-installed') {
        connectedProviders.push({providerId: id, ...label, type: 'cli', driver: entry.driver, linked: false, state: 'active'});
      }
    }
    return {...value, availableModels: decorateModels(value.availableModels), connectedProviders, visibleModelIdsByProvider};
  }

  /** The quick model for titles and file names: the provider's own, on a CLI, of the selection's maker where the CLI serves
   * many. A selection on another provider stays as it is. */
  function quickModel(selection) {
    if (!selection || !owns(selection.provider)) return selection;
    const entry = entryFor(selection.provider);
    if (!entry) return selection;
    const modelId = fastModel(entry, detection(selection.provider), selection.modelId);
    return modelId ? {...selection, modelId} : selection;
  }

  async function resolveModel(modelId, provider) {
    if (runnable(provider)) background();
    else if (entryFor(provider)) {
      await refresh({maxAge: passiveMs, providerId: provider}).catch(() => {});
      background();
    }
    if (!runnable(provider)) return undefined;
    const spec = specs(provider).find(candidate => candidate.id === modelId);
    return spec ? {model: piModel(provider, entryFor(provider), spec), apiKey: ''} : undefined;
  }

  /** The kept CLI session of one Aux thread: its private run folder (the CLI's cwd in private
   * mode, which Claude Code keys sessions by, and Grok's home for the turn), the CLI's session id
   * and how many messages that session has seen. Named Codex logins in `authOverlay` mode share
   * `~/.codex`'s thread store with `openai-codex` so mid-chat account switches resume natively. */
  const sessionBucket = provider => sharesCodexHome(provider) ? 'openai-codex' : provider;
  const sessionKey = (provider, sessionId) => createHash('sha256').update(`${sessionBucket(provider)}\0${sessionId}`).digest('hex').slice(0, 32);
  function sessionFor(provider, sessionId) {
    const key = sessionKey(provider, sessionId);
    const state = sessions.get(key) ?? {key};
    sessions.set(key, state);
    return state;
  }
  /** How a turn takes up the CLI session behind the chat as it is now (native-history.mjs): `{cli, sent, turns, at?,
   * before?, fork?}`, or null to start afresh. A chat with no session of its own that was forked from one (`forkedFrom`)
   * forks that chat's session where the two still agree, on a CLI that can. A session kept before turns were recorded
   * continues as it did. */
  function keptHistory(provider, session, messages, forkedFrom, by, login) {
    // A session lives in the Claude Code login it ran on (claude-logins.mjs): a chat that moved starts afresh on the new one.
    const on = record => (record.login ?? DEFAULT_LOGIN) === (login ?? DEFAULT_LOGIN);
    if (session.cli && !on(session)) return null;
    if (session.cli && !session.turns?.length && session.native) return {cli: session.cli, sent: session.sent ?? 0, turns: []};
    if (session.cli && !session.turns) return null;
    const providerMatch = sharesCodexHome(provider) ? candidate => sharesCodexHome(candidate) : provider;
    if (session.cli) {
      const standing = nativeRewind(session.turns, messages, by, providerMatch);
      // A copy of another tool's session (Continue in Aux's Copy) forks it natively on its first turn, on a CLI that can;
      // one that can't starts afresh with the whole chat, and the original is never touched.
      if (session.copy) return by && standing ? {cli: session.cli, ...standing, fork: true, from: session} : null;
      return standing && {cli: session.cli, ...standing};
    }
    const source = by && forkedFrom ? sessions.get(sessionKey(provider, forkedFrom)) : undefined;
    const shared = source?.cli && source.turns && on(source) ? nativeRewind(source.turns, messages, by, providerMatch) : null;
    return shared && {cli: source.cli, ...shared, fork: true, from: source};
  }
  const runRoot = () => typeof config.runRoot === 'function' ? config.runRoot() : config.runRoot;
  /** A chat's run folder is its own for as long as the chat is (its name is the chat's session key), so it outlives Quit and
   * a session cleared after a failed first turn: what a CLI made there is never lost while the chat lives. The folders there
   * at start are listed, so `keepChats` can take those of chats that are gone, and of quick calls a crash left. */
  function runFoldersAtStart() {
    try { return readdirSync(runRoot()).filter(name => RUN_FOLDER.test(name)); } catch { return []; }
  }

  /** The kept CLI sessions outlive a daemon restart, so a chat's next turn resumes rather than
   * resending its history. Only the CLI's session id, message count and turn records (native-history.mjs) are
   * stored, 0600, in Aux's own home, which no CLI can read. */
  const keptOptions = rows => Array.isArray(rows) ? rows.flatMap(row =>
    typeof row?.modelId === 'string' && row.modelId.length <= 4096 && Array.isArray(row.values) ?
      [{modelId: row.modelId, ...typeof row.owner === 'string' && {owner: row.owner}, values: row.values.filter(choice => typeof choice?.id === 'string' && choice.id.length <= 256 &&
        typeof choice.value === 'string' && choice.value.length <= 4096)}] : []) : [];
  // Only a Follow interrupted between its transcript append and session save has one of these.
  // Keep native boundaries and a digest of the expected rows, never a second copy of chat content.
  function savedFollow(value, key) {
    if (!value || !Number.isSafeInteger(value.accountId) || typeof value.providerId !== 'string' || typeof value.chatId !== 'string'
      || sessionKey(value.providerId, value.chatId) !== key || !Number.isSafeInteger(value.at) || value.at < 0 || !Number.isSafeInteger(value.count) || value.count < 1
      || typeof value.digest !== 'string' || !/^[a-f0-9]{64}$/.test(value.digest) || !Number.isSafeInteger(value.sent) || value.sent < 0
      || typeof value.cwd !== 'string' || !path.isAbsolute(value.cwd)) return;
    const turns = savedTurns(value.turns);
    if (!turns) return;
    return {accountId: value.accountId, providerId: value.providerId, chatId: value.chatId,
      at: value.at, count: value.count, digest: value.digest, turns, sent: value.sent, replace: value.replace === true, cwd: value.cwd,
      ...typeof value.nativeFile === 'string' && path.isAbsolute(value.nativeFile) ? {nativeFile: value.nativeFile} : {}};
  }
  function loadSessions() {
    let rows;
    try { rows = JSON.parse(readFileSync(sessionsFile, 'utf8')); } catch { return; }
    for (const [key, row] of Object.entries(rows ?? {})) {
      if (!/^[0-9a-f]{32}$/.test(key) || !(typeof row?.cli === 'string' && row.cli.length <= 256 || typeof row?.login === 'string' || keptOptions(row?.threadOptions).length > 0)
        || !Number.isInteger(row.sent) || row.sent < 0) continue;
      sessions.set(key, {key, follow: savedFollow(row.follow, key), ...(typeof row.cli === 'string' ? {cli: row.cli} : {}), sent: row.sent, ...(savedTurns(row.turns) ? {turns: savedTurns(row.turns)} : {}),
        ...(typeof row.login === 'string' && row.login.length <= 64 ? {login: row.login} : {}), threadOptions: keptOptions(row.threadOptions), planning: row.planning === true,
        ...(row.native === true && typeof row.nativeCwd === 'string' && path.isAbsolute(row.nativeCwd) ? {native: true, nativeCwd: row.nativeCwd,
          ...typeof row.nativeFile === 'string' && path.isAbsolute(row.nativeFile) ? {nativeFile: row.nativeFile} : {}, ...row.copy === true ? {copy: true} : {}} : {}),
        ...typeof row.shared?.chatId === 'string' && row.shared.chatId.length <= 256 && typeof row.shared.providerId === 'string' && row.shared.providerId.length <= 128
          ? {shared: {chatId: row.shared.chatId, providerId: row.shared.providerId}} : {}});
      loadedKeys.add(key);
    }
  }
  /** The kept sessions as the file holds them. */
  const sessionRows = () => Object.fromEntries([...sessions].filter(([, state]) => state.cli || state.login || state.threadOptions?.length).map(([key, {cli, sent, turns, login, native, nativeCwd, nativeFile, copy, shared, threadOptions, planning, follow}]) =>
    [key, {cli, sent: sent ?? 0, ...(follow ? {follow} : {}), ...(threadOptions?.length ? {threadOptions} : {}), ...(turns ? {turns} : {}), ...(login ? {login} : {}), ...(shared ? {shared} : {}),
      ...(native ? {native: true, nativeCwd, ...nativeFile ? {nativeFile} : {}, ...copy ? {copy: true} : {}} : {}), ...(planning ? {planning: true} : {})}]));
  async function writeSessions(file) {
    try {
      await mkdir(path.dirname(file), {recursive: true, mode: 0o700});
      const next = `${file}.${process.pid}.tmp`;
      await writeFile(next, JSON.stringify(sessionRows()), {mode: 0o600});
      await rename(next, file);
      return true;
    } catch (error) { log.warn?.('[provider-cli] could not keep CLI sessions', message(error)); return false; }
  }
  /** Saves the kept sessions off the turn's path: one write at a time, through a temporary file renamed over the last, each
   * of the sessions as they are when it starts, so the saves asked for while one is under way become one more. Resolves
   * whether the write that covers this call succeeded. */
  let lastWrite = Promise.resolve(true), nextWrite = null;
  function saveSessions() {
    if (!sessionsFile) return Promise.resolve(true);
    const file = sessionsFile;
    nextWrite ??= lastWrite = lastWrite.then(() => { nextWrite = null; return writeSessions(file); });
    return nextWrite;
  }
  /** Each CLI's session key for a chat: every provider Aux runs a chat turn on. */
  const chatKeys = sessionId => [...providerIds(), CURSOR_SDK_PROVIDER].map(provider => sessionKey(provider, sessionId));
  /** The sessions and run folders of chats that are gone, and what Aux kept for them while it runs. */
  async function forget(keys) {
    const root = runRoot();
    let removed = false;
    for (const key of keys) removed = sessions.delete(key) || removed;
    // SSH Projects: their run folders on hosts too, now or when the host next connects.
    if (root) void forgetHostRuns(keys.map(key => path.join(root, key))).catch(error => log.warn?.('[provider-cli] a run folder on a host was not removed', message(error)));
    if (root) await Promise.all(keys.map(key => removeRunDirectory(path.join(root, key))
      .catch(error => log.warn?.('[provider-cli] a run folder was not removed', message(error)))));
    return removed ? saveSessions() : true;
  }
  // The rows read and the run folders found at start: only these can belong to a chat deleted while Aux was not running.
  const loadedKeys = new Set(), startFolders = new Set();

  /** What holds the turn: approval cards and Aux tool runs. The CLI's turn machine hears each change. */
  function hold(turn, kind, delta) {
    turn[kind] += delta;
    for (const listener of turn.watchers) try { listener({approvals: turn.approvals, running: turn.running}); } catch {}
  }
  /* See THIRD_PARTY.md for applicable source credits. */
  function whileOpen(turn, work) {
    const {signal} = turn.controller, settled = Promise.resolve(work);
    // Once a Stop has answered, the hook's own late rejection (its suspension already gone) is no error.
    settled.catch(() => {});
    return new Promise((resolve, reject) => {
      const stopped = () => reject(signal.reason instanceof Error ? signal.reason : Error('Stopped.'));
      if (signal.aborted) return stopped();
      signal.addEventListener('abort', stopped, {once: true});
      settled.then(resolve, reject).finally(() => signal.removeEventListener('abort', stopped));
    });
  }
  /** Gate one tool call through the session's own hooks; an open approval card holds the turn. */
  async function gate(turn, toolCall) {
    const {scope, controller: {signal}} = turn;
    // After a Stop nothing more is asked: no second card for an action the CLI sends on its way out.
    if (signal.aborted) throw signal.reason instanceof Error ? signal.reason : Error('Stopped.');
    const call = {assistantMessage: {role: 'assistant', content: [toolCall], timestamp: now()}, toolCall, args: toolCall.arguments, context: scope.context?.()};
    hold(turn, 'approvals', 1);
    try {
      return {call, verdict: await whileOpen(turn, scope.beforeToolCall?.(call, signal))};
    } finally {
      hold(turn, 'approvals', -1);
    }
  }
  /** A CLI's own action, asked as the matching Aux tool call. Without the session's hooks the
   * answer is no. The card's answer (approval.mjs): "always for this chat" lets the same action
   * through while the chat keeps the access it was given under, "cancel" stops the turn, and
   * "reply" declines with the user's words, which reach the agent as the deny reason where the CLI
   * takes one and as a steer where it doesn't (`replyAsReason`).
   *
   * CONTRACT, the chat's access (producer: the session, in the turn's `auxProviderCli` scope): `access()` answers
   * 'read-only', 'guard' (Auto) or 'full-access' for the chat as it is now, read at every action since the
   * person can change it while a turn runs. A scope without it has no known access. */
  async function approve(turn, request, {replyAsReason = false} = {}) {
    if (!turn.scope?.beforeToolCall) return {allow: false, reason: 'Aux cannot ask for approval here.'};
    if (turn.plan && request.kind === 'write') return {allow: false, reason: PLAN_DECLINE};
    const access = turn.scope.access?.();
    // An action Aux has no tool to check as goes on to the session's hooks only where they settle it: Full access
    // runs it and Auto asks. Read only refuses it here, and so does a chat whose access isn't known, since the
    // hooks' own rules would let it run.
    if (!checkable(request) && access !== 'guard' && access !== 'full-access')
      return {allow: false, reason: access === 'read-only' ? READ_ONLY_DECLINE : 'Aux cannot ask for approval here.'};
    const key = approvalKey(request);
    // A remembered answer was given under one access, so it answers under no other: Read only is not held to
    // what Auto was told.
    if (access && turn.chat?.always.get(key)?.access === access) return {allow: true};
    const [name, args] = auxToolCall(request, turn.product, turn.confined);
    try {
      const {verdict} = await gate(turn, {type: 'toolCall', id: `aux_cli_${randomUUID().replaceAll('-', '')}`, name, arguments: args});
      const answer = answerOf(verdict);
      if (answer.always && access) turn.chat?.always.set(key, grantOf(request, turn.product, now(), access));
      if (answer.cancel) turn.cancel.abort(Error('Stopped.'));
      if (answer.reply && !replyAsReason) turn.reply?.(answer.reply);
      return answer;
    } catch (error) {
      // A Stop answers the card: the session's hook then finds no suspension left to resolve,
      // which is that same answer, not an error.
      return {allow: false, reason: turn.controller.signal.aborted ? 'Stopped.' : message(error)};
    }
  }
  /** A CLI's form question, asked on Aux's question card (ask_user_question) as the Agent's own
   * tool call would be. Resolves each question's answer, in the questions' order, or null. */
  async function ask(turn, questions, {structured = false} = {}) {
    const tool = available(turn).find(entry => entry.name === 'ask_user_question') ?? turn.scope?.tools?.()?.find(entry => entry.name === 'ask_user_question');
    if (!tool) return null;
    // Not one of the CLI's own calls, so no step of its shows it: runTool, not callTool.
    const result = await runTool(turn, {name: 'ask_user_question', arguments: {questions: questions.map(({question, header, options, multiple, secret}) => ({question, header, options, ...(multiple ? {multiple} : {}), ...(secret ? {secret} : {})}))}}, tool, {form: true});
    if (result.isError) return null;
    const answers = result.formAnswers ?? result.details?.answers;
    if (Array.isArray(answers)) {
      // ACP and Muse forms accept only schema values. Deliver the validated paths through
      // the chat's durable steering queue, once, even when native steering is unavailable.
      const evidence = answers.flatMap(({attachments}, index) => (attachments ?? []).map(file =>
        `Evidence for question ${index + 1}: ${JSON.stringify(file.name)} at ${JSON.stringify(file.path)}`));
      if (evidence.length) turn.reply(evidence.join('\n'));
      return answers.map(({answer, selectedIndices}) => structured && Array.isArray(selectedIndices)
        ? {answer: String(answer ?? ''), selectedIndices} : String(answer ?? ''));
    }
    return questionAnswers(result.content.map(part => part.text ?? '').join('\n'), questions);
  }

  /** The turn's private run folder (the thread's kept folder, or one removed with the turn) and,
   * when the turn carries the Agent's tools, a turn token and MCP URL. The token is valid while
   * the turn is open, with an absolute backstop, and is revoked when it closes (SM-23). */
  function openTurn(scope, session, driver, {product, chat, sessionId, supportsMcpApps} = {}) {
    const root = runRoot();
    if (!root) throw Error('Provider CLIs are not started.');
    // While a chat's CLI process is warm it keeps the MCP address and token it started with, so the turn takes
    // them up again. The token works only while one of the chat's turns is open (handleMcp), as for any turn.
    const binding = session?.binding;
    const id = binding?.id ?? randomUUID().replaceAll('-', ''), runDir = prepareRunDirectory(root, session?.key ?? id);
    if (session) session.runDir = runDir;
    const fileTools = FILE_TOOL_DRIVERS.has(driver);
    // Aux's writing tools go to a CLI that has none of its own to ask with: the Cursor SDK always (its only tools are
    // Aux's), Cursor's print mode outside Full access, and Muse in Auto (`guard`, where Muse runs `:read-only` so its
    // own write tools stay off while Aux's `write_file`/`edit_file` write inside chat roots and ask outside).
    const asking = driver === CURSOR_SDK_PROVIDER || (driver === 'cursor-stream-json' && scope?.access?.() !== 'full-access');
    const museWriting = driver === 'muse-msp' && scope?.access?.() === 'guard';
    // `cancel` is a card's "cancel" answer, which stops the turn; `history`, the chat that
    // read_chat_history reads; `reply`, where a card's typed reply goes (set by stream()).
    const warmEligible = WARM_DRIVERS.has(driver) || driver === 'grok-streaming-json';
    const promoted = session && warmEligible ? (session.promoted ??= new Set()) : new Set();
    const turn = {scope, sessionId, controller: new AbortController(), cancel: new AbortController(), approvals: 0, running: 0, watchers: new Set(), toolListeners: new Set(),
      promoted, noDefer: driver === CURSOR_SDK_PROVIDER, permissionTool: driver === 'claude-stream-json',
      tools: fileTools ? [...MCP_TOOLS, ...GROK_FILE_TOOLS, ...(asking ? CLI_ASKING_TOOLS : [])] : museWriting ? [...MCP_TOOLS, ...MUSE_FILE_TOOLS] : MCP_TOOLS, product, chat, history: [], reply: null, cwd: null, results: []};
    let mcp;
    if (scope?.tools && config.mcpOrigin) {
      if (supportsMcpApps) turn.mcpApps = codexMcpApps();
      const token = binding?.token ?? randomBytes(32).toString('base64url');
      Object.assign(turn, {digest: digest(token), expires: now() + TOKEN_BACKSTOP_MS});
      turns.set(id, turn);
      if (session && warmEligible) {
        session.binding = {id, token};
        if (!bindings.has(id)) {
          const end = new AbortController();
          bindings.set(id, {...eventStreams(end.signal, turn.digest), end, sessionId});
        }
        turn.streams = bindings.get(id);
        // MSP can report session/start before its tool discovery POSTs arrive. Keep a
        // declaration snapshot for that handshake only. It carries no tool implementations.
        if (scope.prepareLive && driver === 'muse-msp') turn.streams.discovery = {tools: listed(turn)};
        else delete turn.streams.discovery;
      } else {
        turn.streams = eventStreams(turn.controller.signal, turn.digest);
      }
      turn.toolListeners.add(turn.streams.changed);
      mcp = {
        url: `${config.mcpOrigin}/mcp/v1/${id}`,
        token,
        answer: request => answer(turn, request),
        onToolsChanged: listener => { turn.toolListeners.add(listener); return () => turn.toolListeners.delete(listener); },
      };
    }
    const sdkTools = () => {
      if (!scope?.tools) return {};
      return Object.fromEntries(listed(turn).map(({name, description, inputSchema}) => [name, {description, inputSchema,
        execute: args => turn.controller.signal.aborted ? toolResult({content: [{type: 'text', text: 'The turn ended.'}]}, true) : callTool(turn, {name, arguments: args})}]));
    };
    const offered = () => mcp
      ? [...available(turn).map(tool => tool.name), READ_HISTORY_TOOL.name, ...(isDeferred(turn) ? [TOOL_SEARCH_NAME, TOOL_CALL_NAME] : [])]
      : [];
    return {id, runDir, mcp, fileTools, sdkTools, takeMcpApp: turn.mcpApps?.take, offered, approve: request => approve(turn, request),
      ask: (questions, options) => ask(turn, questions, options), cancelSignal: turn.cancel.signal, auxResult: (call, id) => takeResult(turn.results, call, id),
      set: extras => Object.assign(turn, extras),
      paused: () => turn.approvals + turn.running > 0,
      watchHolds: listener => { turn.watchers.add(listener); return () => turn.watchers.delete(listener); },
      stop: reason => turn.controller.abort(reason),
      live: () => turns.has(id),
      async close() {
        turns.delete(id);
        turn.watchers.clear();
        turn.controller.abort(Error('The turn ended.'));
        turn.toolListeners.clear();
        if (!session) await removeRunDirectory(runDir).catch(error => log.warn?.('[provider-cli] a quick call\'s run folder was not removed', message(error)));
      }};
  }

  /** CLI tool activity as the Agent's own events and transcript rows: each finished step is an
   * assistant tool call and its result, after the text before it (`takeText`), so it reads and
   * reloads like a native turn. The loop never sees these calls, so it can't run them. */
  function toolEvents(scope, takeText, chat, language, provider, ranIn = () => undefined, auxResult = () => undefined) {
    const open = new Map(), pendingRows = [];
    let rows = 0, plans = 0, queue = Promise.resolve(), openRecordedId = null;
    // A row that fails to reach the transcript doesn't stop the turn, but it is said: the chat would miss a step.
    const send = event => { if (scope?.emit) queue = queue.then(() => scope.emit(event)).catch(error => log.warn?.('[provider-cli] a CLI step did not reach the transcript', message(error))); };
    const row = message => { rows++; send({type: 'message_start', message}); send({type: 'message_end', message}); };
    const flushPending = () => {
      if (openRecordedId !== null || !pendingRows.length) return;
      let index = 0;
      while (index < pendingRows.length) {
        if (pendingRows[index].kind === 'tool') {
          const batch = [];
          while (index < pendingRows.length && pendingRows[index].kind === 'tool') batch.push(pendingRows[index++]);
          row(takeText(batch.map(item => item.call)));
          for (const item of batch) row(item.result);
        } else {
          row(pendingRows[index++].message);
        }
      }
      pendingRows.length = 0;
    };
    const emitOrQueue = entry => {
      if (!scope?.emit) return;
      if (openRecordedId !== null) pendingRows.push(entry);
      else if (entry.kind === 'tool') {
        row(takeText(entry.call));
        row(entry.result);
      } else row(entry.message);
    };
    const promoteNextEarly = () => {
      if (openRecordedId !== null || !scope?.emit) return;
      for (const [id, step] of open) {
        if (step.todo || step.lookup || !step.announced || step.recorded || !canRecordEarly(step)) continue;
        recordEarly(id, step);
        if (openRecordedId !== null) return;
      }
    };
    /** The CLI's plan as Aux's own write_todos step, which the transcript already draws (OC-09).
     * The list replaces the last one; an unchanged list adds no step. */
    const todoStep = (todos, id) => {
      const previous = chat?.todos ?? [], updated = todos.map((todo, index) => ({id: `todo-${index + 1}`, ...todo}));
      if (JSON.stringify(previous) === JSON.stringify(updated)) return;
      if (chat) chat.todos = updated;
      const toolCallId = `cli_${id}`, args = {todos: updated, merge: false}, details = {previousTodos: previous, updatedTodos: updated};
      const content = [{type: 'text', text: updated.length ? `Todo list updated:\n${updated.map(todo => `- [${todo.status}] ${todo.id}: ${todo.content}`).join('\n')}` : 'Todo list updated.'}];
      send({type: 'tool_execution_start', toolCallId, toolName: 'write_todos', args});
      send({type: 'tool_execution_end', toolCallId, toolName: 'write_todos', result: {content, details}, isError: false});
      emitOrQueue({kind: 'tool',
        call: {type: 'toolCall', id: toolCallId, name: 'write_todos', arguments: args},
        result: {role: 'toolResult', toolCallId, toolName: 'write_todos', content, details, isError: false, timestamp: now()}});
    };
    // A CLI subagent's row (its model, when it ran, what it did) has no chat of Aux's to read them from, so its result
    // carries them.
    const cliAgent = activity => ({...activity, provider, ...(activity.model ? {model: {provider, modelId: activity.model}} : {}),
      ...(activity.latestAction ? {latestAction: STEP_NAMES[activity.latestAction] ?? toolName(activity.latestAction)} : {}),
      ...(activity.work ? {work: activity.work.map(({name, input}) => workCall(name, input))} : {})});
    const end = (id, output, isError, subagent, command, {closing = false} = {}) => {
      const {name, args, recorded, recordedCall, call} = open.get(id), toolCallId = `cli_${id}`;
      // A step for one of Aux's own tools reads as the Agent's own call: Aux's result as its tool gave it (its pictures,
      // and details such as the sources a reply cites), not the CLI's echo of it, which may be empty.
      const aux = call && auxResult(call, id);
      const content = aux?.content.length ? aux.content : [{type: 'text', text: outputText(output)}];
      // The folder the CLI ran in (the chat's folder, worktree or Project): a path its step names, a diff's files, is
      // relative to it, not to the chat's own folder. A CLI's own folder for the step may be relative to that one.
      const folder = command?.cwd && ranIn() ? path.resolve(ranIn(), command.cwd) : command?.cwd ?? ranIn();
      const details = {...aux?.details, ...(subagent ? {cliAgent: cliAgent(subagent)} : {}),
        ...(command?.savedImage ? {images: [command.savedImage], providerName: 'Codex'} : {}),
        ...(command?.mcpApp ? {mcpApp: command.mcpApp} : {}),
        ...(folder ? {cwd: folder} : {}), ...(Number.isSafeInteger(command?.exitCode) ? {exitCode: command.exitCode} : {})};
      isError ||= aux?.isError === true || unwrapOutput(output)?.error === true;
      open.delete(id);
      if (recordedCall) { recordedCall.name = name; recordedCall.arguments = args; }
      send({type: 'tool_execution_end', toolCallId, toolName: name, result: {content, details}, isError});
      if (!scope?.emit) return;
      const resultRow = {role: 'toolResult', toolCallId, toolName: name, content, details, isError, timestamp: now()};
      if (recorded) {
        row(resultRow);
        if (openRecordedId === id) {
          openRecordedId = null;
          flushPending();
          if (!closing) promoteNextEarly();
        }
      } else {
        emitOrQueue({kind: 'tool', call: {type: 'toolCall', id: toolCallId, name, arguments: args}, result: resultRow});
      }
    };
    const recordEarly = (id, step) => {
      // Keep at most one early-recorded assistant toolCall row awaiting its toolResult so parallel
      // CLI tool calls never emit interleaved assistant rows that corrupt repairToolCalls.
      if (!scope?.emit || step.recorded || openRecordedId !== null || !canRecordEarly(step)) return;
      const call = {type: 'toolCall', id: `cli_${id}`, name: step.name, arguments: step.args};
      row(takeText(call));
      step.recorded = true;
      step.recordedCall = call;
      openRecordedId = id;
    };
    return {
      push(event) {
        // A notice of Aux's own reads in the person's language.
        if (event.notice) {
          const words = noticeWords(event.notice, language?.());
          event = event.phase === 'start' ? {...event, input: words} : {...event, output: words.message};
        }
        if (event.phase === 'start' && !open.has(event.id)) {
          const inner = wrapped(event.name, event.input);
          const [raw, input] = inner ?? [event.name, event.input];
          const baseName = toolName(raw);
          if (TODO_TOOLS[baseName]) { open.set(event.id, {todo: true, name: raw, input}); return; }
          if (LOOKUP_TOOLS.has(baseName)) { open.set(event.id, {lookup: true}); return; }
          const step = stepOf(event.name, event.input, event);
          // The call as Aux's MCP endpoint saw it, if it was one of Aux's tools: matched to Aux's result when it ends.
          const pendingWrapper = !inner && WRAPPERS.has(baseName);
          const entry = {...step, cliName: step.cliName ?? raw, cliInput: step.cliInput ?? input, call: {name: auxToolOf(raw) ?? raw, input}, announced: !pendingWrapper};
          open.set(event.id, entry);
          if (entry.announced) {
            send({type: 'tool_execution_start', toolCallId: `cli_${event.id}`, toolName: entry.name, args: entry.args});
            // A call announced before its input is final (ACP `pending`) is recorded once its input comes (progress).
            if (!event.subagent && !event.pending) recordEarly(event.id, entry);
          }
        }
        if (event.phase !== 'end' && open.has(event.id)) {
          const step = open.get(event.id);
          if (step.todo || step.lookup) return;
          if (event.phase === 'progress' && (event.input !== undefined || event.changes?.length)) {
            const nextName = event.name ?? step.cliName;
            const nextInput = event.input !== undefined ? event.input : step.cliInput;
            const inner = wrapped(nextName, nextInput);
            const [raw, input] = inner ?? [nextName, nextInput];
            const baseName = toolName(raw);
            if (LOOKUP_TOOLS.has(baseName)) { open.set(event.id, {lookup: true}); return; }
            if (TODO_TOOLS[baseName]) { open.set(event.id, {todo: true, name: raw, input}); return; }
            const updated = stepOf(nextName, nextInput, event);
            step.name = updated.name;
            step.args = updated.args;
            step.cliName = updated.cliName ?? raw;
            step.cliInput = updated.cliInput ?? input;
            step.call = {name: auxToolOf(raw) ?? raw, input};
            if (step.recordedCall) { step.recordedCall.name = step.name; step.recordedCall.arguments = step.args; }
            if (!step.announced) {
              step.announced = true;
              send({type: 'tool_execution_start', toolCallId: `cli_${event.id}`, toolName: step.name, args: step.args});
            }
          }
          if (event.subagent) {
            step.activity = event.subagent;
            // ACP can announce a task before its arguments arrive. Record the assigned work as
            // soon as the provider names it, in launch order even when reports race.
            recordEarly(event.id, step);
            send({type: 'tool_execution_update', toolCallId: `cli_${event.id}`, toolName: step.name, args: step.args,
              partialResult: {content: [], details: {cliAgent: cliAgent(step.activity)}}});
          } else if (event.phase === 'progress' && step.announced) {
            recordEarly(event.id, step);
            if (typeof event.outputDelta === 'string' && event.outputDelta) {
              send({type: 'tool_execution_update', toolCallId: `cli_${event.id}`, toolName: step.name, args: step.args,
                partialResult: {content: [], details: {outputDelta: event.outputDelta}}});
            } else if (typeof event.output === 'string' && event.output) {
              send({type: 'tool_execution_update', toolCallId: `cli_${event.id}`, toolName: step.name, args: step.args,
                partialResult: {content: [], details: {output: event.output}}});
            }
          }
        } else if (event.phase === 'end' && open.has(event.id)) {
          const started = open.get(event.id);
          if (started.todo) { open.delete(event.id); if (!event.isError) todoStep(cliTodos(started.name, started.input), event.id); return; }
          if (started.lookup) { open.delete(event.id); return; }
          if (!started.announced) {
            started.announced = true;
            send({type: 'tool_execution_start', toolCallId: `cli_${event.id}`, toolName: started.name, args: started.args});
          }
          // An ACP edit's final diff arrives with its end (even if the initial step wasn't yet edit_file),
          // and Codex's imageGeneration revisedPrompt can arrive or refine at completion.
          if (event.changes?.length) {
            const updated = stepOf(started.cliName ?? event.name ?? started.name, started.cliInput ?? event.input, event);
            started.name = updated.name;
            started.args = updated.args;
          } else if (event.input !== undefined) {
            const updated = stepOf(started.cliName ?? event.name ?? started.name, event.input, event);
            if (Object.values(updated.args ?? {}).some(hasValue)) started.args = updated.args;
          }
          end(event.id, event.output, event.isError === true, event.subagent, event);
        }
      },
      todos: todos => todoStep(todos, `plan_${++plans}`),
      /** A message of the turn's own (a steer the CLI took): rows count toward the session's history. */
      message: message => emitOrQueue({kind: 'message', message}),
      continueWith: message => { send({type: 'message_start', message}); return queue; },
      close: isError => {
        if (openRecordedId !== null && open.has(openRecordedId)) {
          const step = open.get(openRecordedId);
          end(openRecordedId, '', isError || !!step.activity, step.activity && {...step.activity, interrupted: true, endedAt: now()}, undefined, {closing: true});
        }
        for (const [id, step] of [...open]) {
          if (step.todo || step.lookup) open.delete(id);
          else end(id, '', isError || !!step.activity, step.activity && {...step.activity, interrupted: true, endedAt: now()}, undefined, {closing: true});
        }
        flushPending();
      },
      rows: () => rows,
      settled: () => queue,
    };
  }

  /** pi-ai stream for one CLI turn. `createStream` is pi's createAssistantMessageEventStream. */
  function stream(model, context, options = {}, createStream) {
    const events = createStream();
    const output = {role: 'assistant', content: [], api: model.api, provider: model.provider, model: model.id,
      // Pi requires numeric defaults. Keep the provider's reported fields distinct from those zeros.
      auxUsage: [], usage: {input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: {...COST, total: 0}}, stopReason: 'stop', timestamp: now()};
    let block = null, ended = false, paragraph = false, planning = false;
    const messageBlocks = new Map();
    const close = () => {
      if (!block) return;
      const part = output.content[block.index];
      events.push({type: `${block.kind}_end`, contentIndex: block.index, content: block.kind === 'text' ? part.text : part.thinking, partial: output});
      block = null;
    };
    const append = (kind, delta, {messageId, replace, phase} = {}) => {
      const key = messageId ? `${kind}:${messageId}` : null;
      let target = key ? messageBlocks.get(key) : undefined;
      if (!target && block?.kind === kind && (messageId === undefined || !block.messageId || block.messageId === messageId)) target = block;
      if (!delta && (!replace || !target)) return;
      if (!target) {
        close();
        // Reasoning that comes after the message's text (Codex's unstreamed reasoning on item/completed, an ACP agent's
        // whole thought) is that message's thinking, so it goes before the text, not under the answer.
        const at = kind === 'thinking' ? output.content.findIndex(part => part.type === 'text') : -1;
        // A message's phase rides in its text's signature as the OpenAI Responses API marks it (pi-ai's v1 text signature), so
        // the session tells the CLI's narration while it works from its final answer as for Aux's own engine (session.ts
        // isFinalAnswer); the chat shows both as it shows any provider's text.
        if (at < 0) output.content.push(kind === 'text' ? {type: 'text', text: '', ...(phase ? {textSignature: JSON.stringify({v: 1, id: messageId, phase})} : {})} : {type: 'thinking', thinking: ''});
        else {
          output.content.splice(at, 0, {type: 'thinking', thinking: ''});
          for (const tracked of messageBlocks.values()) if (tracked.index >= at) tracked.index++;
          // The chat joins a message's pieces by index, so each block moved on is sent again, whole, at its new place.
          for (let index = at + 1; index < output.content.length; index++) {
            const moved = output.content[index], movedKind = moved.type === 'text' ? 'text' : 'thinking', whole = moved.type === 'text' ? moved.text : moved.thinking;
            events.push({type: `${movedKind}_start`, contentIndex: index, partial: output});
            if (whole) events.push({type: `${movedKind}_delta`, contentIndex: index, delta: whole, partial: output});
            events.push({type: `${movedKind}_end`, contentIndex: index, content: whole, partial: output});
          }
        }
        target = block = {kind, index: at < 0 ? output.content.length - 1 : at};
      }
      if (key) {
        target.messageId = messageId;
        messageBlocks.set(key, target);
      }
      const part = output.content[target.index], field = kind === 'text' ? 'text' : 'thinking';
      if (replace && part[field]) {
        if (part[field] === delta) return;
        if (delta.startsWith(part[field])) delta = delta.slice(part[field].length);
        else part[field] = '';
      }
      if (part[field] === '') {
        events.push({type: `${kind}_start`, contentIndex: target.index, partial: output});
      }
      if (kind === 'text') {
        if (!key && !replace && paragraph && part.text) delta = `\n\n${delta}`;
        paragraph = false;
      }
      part[field] += delta;
      if (delta) events.push({type: `${kind}_delta`, contentIndex: target.index, delta, partial: output});
    };
    const finish = event => {
      if (ended) return;
      ended = true;
      close();
      if (event.type === 'done') events.push({type: 'done', reason: 'stop', message: output});
      else {
        output.stopReason = event.reason;
        output.errorMessage = event.message;
        // The failure contract (turn.mjs FAILURES), for the chat's state and Resume at reset.
        if (event.failure) output.failure = event.failure;
        events.push({type: 'error', reason: event.reason, error: output});
      }
      events.end();
    };
    const failure = (text, kind) => ({type: 'error', reason: options.signal?.aborted ? 'aborted' : 'error', message: text, ...(kind && !options.signal?.aborted ? {failure: kind} : {})});
    events.push({type: 'start', partial: output});
    // The terminal event is published only after the CLI's process group and turn folder are gone.
    const work = (async () => {
      let needsContinuation = false, myTurnSeq, turnCompleted = false, pendingSuggestion = null;
      let turn, terminal, session, cliSession, reportedContext, stopTurn, unsteer, warmKey, kept, continued, restarted = false, native, login, codexEligible = false, activeCodexId, prompted = false, reverted = false, instructionsKey, compacted = false, recheck = false;
      const entry = entryFor(model.provider), scope = options.auxProviderCli, woken = scope?.woken?.() === true;
      const preparing = scope?.prepareLive === true;
      const chat = !preparing && scope && options.sessionId ? chatFor(options.sessionId) : undefined;
      if (chat) {
        myTurnSeq = ++chat.turnSeq;
        chat.active = true;
        if (chat.suggestionPublished) {
          chat.suggestionPublished = false;
          publish(options.sessionId, model.provider, {type: 'suggestion', text: null});
        }
      }
      const deliverSuggestion = text => {
        if (chat) chat.suggestionPublished = true;
        publish(options.sessionId, model.provider, {type: 'suggestion', text});
        try { scope?.onSuggestion?.(text); } catch {}
      };
      const onSuggestion = given => {
        const raw = typeof given === 'string' ? given : given?.text;
        const clean = typeof raw === 'string' ? raw.trim().slice(0, MAX_SUGGESTION) : '';
        if (!clean) return;
        if (chat && (chats.get(options.sessionId) !== chat || chat.turnSeq !== myTurnSeq)) return;
        if (!ended) { pendingSuggestion = clean; return; }
        if (!turnCompleted || (chat && chat.active)) return;
        deliverSuggestion(clean);
      };
      // The text so far goes out with the step, so the transcript keeps its order.
      const takeText = (call, stopReason = 'toolUse') => {
        close();
        const extra = Array.isArray(call) ? call : call ? [call] : [];
        const content = [...output.content, ...extra];
        const message = {...output, content, stopReason, usage: {...output.usage, cost: {...COST, total: 0}}};
        output.content = [];
        // A timestamp identifies an assistant message on the wire and in saved chat history.
        output.timestamp = Math.max(now(), message.timestamp + 1);
        needsContinuation = true;
        block = null;
        messageBlocks.clear();
        return message;
      };
      // The UI language, asked once per turn for Aux's own notices; English until it answers.
      let language, ranIn;
      Promise.resolve().then(() => scope?.language?.()).then(tag => { language = tag; }, () => {});
      const tools = toolEvents(scope, takeText, chat, () => language, model.provider, () => ranIn, (call, id) => turn?.auxResult(call, id));
      /** A steer the CLI took joins the transcript where it landed: the reply so far, then the message. */
      const tookSteer = messages => {
        if (!scope?.emit) return;
        if (output.content.length || block) tools.message(takeText(undefined, 'stop'));
        for (const message of messages) tools.message(message);
      };
      try {
        if (!entry) { terminal = failure(isNamedCodex(model.provider) ? 'This Codex connection is unavailable. Check it in Settings › Models.' : `No provider CLI owns ${model.provider}.`); return; }
        const sdk = entry.id === CURSOR_SDK_PROVIDER;
        if (sdk && !options.apiKey) { terminal = failure('Connect Cursor SDK with your API key in Settings › Models.'); return; }
        // SSH Projects: a chat in an SSH Project runs its CLI on the host (drivers.mjs `onHostAttempt`),
        // which says itself when the CLI isn't there; whether it is installed on this Mac doesn't matter.
        const remote = sdk ? undefined : scope?.remote?.();
        if (preparing && ((entry.driver !== 'muse-msp' && entry.driver !== 'acp') || remote || !options.sessionId || options.signal?.aborted)) {
          terminal = {type: 'done'};
          return;
        }
        if (!sdk && !remote) {
          // A provider the last check found ready starts now; the check runs again once the turn is over, so its CLI
          // probes don't compete with the CLI's own start.
          if (runnable(model.provider)) recheck = true; else await refresh({maxAge: passiveMs, providerId: model.provider});
          const status = detection(model.provider);
          if (!runnable(model.provider)) { terminal = failure(notReady(entry, status), failureOf(undefined, {notInstalled: status?.state !== 'signed-out'})); return; }
        }
        const found = sdk ? undefined : detection(model.provider);
        const identity = found?.account?.id ?? found?.account?.email;
        const owner = scope?.accountId == null && !identity ? undefined :
          createHash('sha256').update(JSON.stringify([scope?.accountId, identity, remote?.workspace?.hostId])).digest('hex');
        // A version known to skip Aux's approvals doesn't run (catalog.mjs compatibility).
        if (!remote && found?.compatibility?.status === 'broken') { terminal = failure(compatibilityNote(entry, found.compatibility, found.version), {class: 'provider', retryable: false}); return; }
        const added = entry.id === 'local' ? local?.find(model.id) : undefined;
        if (entry.id === 'local' && !added) { terminal = failure('That local agent was removed. Choose another model.'); return; }
        // Chat turns keep one CLI session per thread; quick calls (titles, names) run fresh.
        const existing = scope && options.sessionId ? sessionFor(model.provider, options.sessionId) : undefined;
        if (preparing && (existing.cli || existing.binding || options.signal?.aborted)) {
          terminal = {type: 'done'};
          return;
        }
        session = existing;
        // Bind the legacy chat-scoped overrides on first load. Subsequent account switches
        // can retain their own explicit choices without modifying the old login's options.
        if (owner && (entry.driver === 'acp' || entry.id === 'grok')) {
          for (const row of session?.threadOptions ?? []) row.owner ??= owner;
        }
        turn = openTurn(scope, session, entry.driver, {product: entry.product, chat, sessionId: options.sessionId,
          supportsMcpApps: entry.driver === 'codex-app-server' && found?.compatibility?.status === 'supported'});
        const goal = session ? scope.goal?.turn?.(entry.goals) : undefined;
        // A Stop reaches Aux's side of the turn too: open approval cards and Aux tool runs end.
        stopTurn = () => turn.stop(Error('Stopped.'));
        options.signal?.addEventListener('abort', stopTurn, {once: true});
        if (options.signal?.aborted) stopTurn();
        // The chat's attachments are in its folder in Aux's own, which a CLI can't read: it reads copies in its run folder,
        // and every path that names one names the copy. A CLI on an SSH host reads them there (drivers.mjs shareOnHost).
        const attached = scope?.attachmentFolder && (remote || !reachable(scope.attachmentFolder)) ? await shareAttachments(scope.attachmentFolder, turn.runDir) : undefined;
        const toCopies = text => attached ? text.replaceAll(path.join(scope.attachmentFolder, 'attachments') + '/', attached + '/') : text;
        const messages = attached ? conversation(context).map(message => withText(message, toCopies)) : conversation(context);
        const spec = (sdk ? entry.models : specs(model.provider)).find(candidate => candidate.id === model.id) ?? {id: model.id};
        const effort = efforts(spec).includes(options.reasoning) ? options.reasoning : undefined;
        const requestedEffort = options.reasoning === 'off' ? undefined : options.reasoning;
        const selection = {provider: model.provider, modelId: model.id, version: found?.version ?? null, generation: null,
          settings: [{id: 'thought_level', requested: requestedEffort ?? null, advertised: !!effort,
            sent: !!effort, confirmed: null, status: !requestedEffort ? 'inherited' : effort ? 'unconfirmed' : 'unavailable'}]};
        if (requestedEffort || entry.driver === 'acp' || entry.id === 'grok') output.auxProviderSettings = selection;
        const fast = !!spec.fast && await askedFast(options);
        const ownFolder = session ? await scope?.workFolder?.() : undefined;
        // The chat's own folder, and the folders the user granted in Settings › Agent.
        // On an SSH host the chat's folder is the host's, and folders granted on this Mac aren't there.
        const own = remote ? remote.folder : chatFolder(scope?.cwd?.(), reachable);
        const folders = remote ? [own] : [...new Set([...(own ? [own] : []), ...(scope?.folders?.() ?? []).filter(reachable)])];
        // Every CLI but those kept private (catalog `workspace: 'private'`) works in the chat's folder (workspace.mjs), Muse
        // included; one whose repository settings Aux switches off doesn't read the project's instructions there, so they
        // travel with Aux's.
        const madeByAux = !!own && !!ownFolder && own === path.resolve(ownFolder);
        const folder = session?.nativeCwd ?? (entry.workspace === 'folder' ? own : null);
        // What a CLI made in the run folder before it worked in the chat's folder moves there first (workspace.mjs).
        // The chat is told once, as the move happens.
        if (!preparing && madeByAux && folder === own) {
          const adopted = await adoptRunFolderWork(turn.runDir, own);
          for (const {name, error} of adopted.failed) log.warn?.('[provider-cli] an item stayed in the run folder', name, error);
          if (adopted.moved.length) for (const event of workMovedNotice(entry.product, adopted)) { paragraph = true; tools.push(event); }
        }
        const processEnvironment = sdk ? undefined : childEnvironment(env(), snapshot?.directories ?? []);
        // The Claude Code login the chat is on (claude-logins.mjs): a fork starts on its source's, which holds the session.
        const forkedFrom = scope?.forkedFrom?.();
        // A session kept before logins were recorded is the person's own login's; a chat with none yet starts where new chats do.
        const loginOf = record => record?.cli ? record.login ?? DEFAULT_LOGIN : record?.login;
        login = entry.id === 'claude' && logins ? logins.pick(loginOf(session) ?? (forkedFrom ? loginOf(sessions.get(sessionKey(model.provider, forkedFrom))) : undefined)) : undefined;
        // Whether the person trusts this folder, for a CLI whose repository settings Aux decides (7): Claude Code by the trust
        // its own config (the chat's login's, CLAUDE_CONFIG_DIR) records; OpenCode and Pi, which keep no record, by whether
        // the person trusted it in Claude Code, Codex or Cursor. A folder Aux made for the chat is theirs.
        const claudeDir = chosen => (chosen && logins?.folderOf(chosen)) || processEnvironment?.CLAUDE_CONFIG_DIR;
        const trusts = (chosen = login) => !!folder && ((madeByAux && folder === own) || scope?.inProject?.() === true
          || (entry.driver === 'claude-stream-json' ? claudeTrusted(folder, {configDir: claudeDir(chosen)}) : personTrusts(folder, {claudeConfigDir: claudeDir()})));
        const projectTrusted = trusts();
        // Every CLI working in a folder reads its own instructions there (CLAUDE.md, AGENTS.md), with one exception:
        // Claude Code in a folder the person never trusted in it, whose project settings stay off and with them its
        // CLAUDE.md, which then travels in Aux's instructions.
        const instructions = entry.driver === 'claude-stream-json' && folder && !projectTrusted
          ? projectInstructions(folder, {names: CLAUDE_INSTRUCTIONS, scope: 'ancestors'}) : '';
        const told = !folder && !!own && !!(entry.additionalDirectories || turn.fileTools);
        // Grok reaches granted folders by path (it takes no --add-dir); the others get them as working folders.
        const byPath = entry.driver === 'grok-streaming-json' || sdk;
        planning = scope?.plan?.() === true;
        const offered = turn.offered();
        // A quick call that asks for no tools (`noTools`: a commit message, a pull request's text) runs as a plain completion:
        // each CLI with its tools dropped as far as it lets them be (drivers.mjs `noTools`), and without Aux's server. It has no
        // chat to ask approvals of, so what a CLI keeps is declined (`approve`).
        const noTools = !scope && options.noTools === true;
        const baseSystemPrompt = cliSystemPrompt(systemPromptOf(context), {nativeFolder: folder});
        const mcpInstr = !(baseSystemPrompt ?? '').includes('## MCP server instructions') && !noTools && scope?.tools
          ? (() => {
            const seen = new Map();
            for (const tool of scope.tools() ?? []) {
              if (tool?.mcpServer && typeof tool.mcpInstructions === 'string' && tool.mcpInstructions.trim() && !seen.has(tool.mcpServer)) {
                seen.set(tool.mcpServer, tool.mcpInstructions.trim());
              }
            }
            return seen.size ? `## MCP server instructions\n\n${[...seen.entries()].map(([server, text]) => `### ${server}\n${text}`).join('\n\n')}` : '';
          })()
          : '';
        const request = {provider: entry.id, daemonProvider: model.provider, driver: entry.driver, sessionId: options.sessionId,
          file: added?.file ?? found?.path ?? (remote ? entry.commands?.[0] : undefined), acpArgs: added?.args,
          ...(added?.fullAccessArgs ? {fullAccessArgs: added.fullAccessArgs} : {}),
          ...(added?.noToolsArgs ? {noToolsArgs: added.noToolsArgs} : {}),
          ...(added?.auth ? {acpAuth: added.auth} : {}),
          cwd: folder ?? turn.runDir, runDir: turn.runDir,
          // A session imported from the CLI's own store works where it was made, and Pi's is found by its file.
          ...session?.native ? {nativeCwd: session.nativeCwd, ...session.nativeFile ? {nativeFile: session.nativeFile} : {}} : {},
          // On a host, the person's own key goes with it when they chose that for the host (ssh/host-agents.ts): only in the
          // host program's environment (drivers.mjs hostPreamble), never this Mac's.
          ...remote ? {remote: {...remote, env: await remote.keyEnv?.(entry.id)}} : {},
          // The folder Aux made for this chat: a server left running there is the chat's (code.mjs ownProcess).
          ...madeByAux && folder === own ? {chatFolder: own} : {},
          env: {...(entry.configureEnvironment?.(processEnvironment) ?? processEnvironment), ...(added?.env ?? {})},
          systemPrompt: toCopies([baseSystemPrompt, instructions && `# Project instructions\n\n${instructions}`, mcpInstr,
            // A quick call (a title, a file name) is not a chat turn: no notes for how the model works in one.
            aboutAux({tools: offered, model: scope ? model : undefined, chatFolder: told ? own : undefined, grantedFolders: byPath ? folders : [], attachments: attached})].filter(Boolean).join('\n\n')) || undefined,
          // A custom agent uses its configured `model` if set, rather than forcing undefined.
          model: added ? (added.model ?? undefined) : cliModelId(spec, effort, fast),
          // A Cursor variant carries the effort in its id; Codex takes its Fast tier per turn.
          effort: spec.variants ? undefined : effort, ...(sdk && requestedEffort ? {requestedEffort} : {}), serviceTier: spec.fast && !spec.variants ? (fast ? spec.fast : 'default') : undefined, keep: !!session,
          ...(sdk ? {sdkApiKey: options.apiKey, sdkTools: turn.sdkTools} : noTools ? {} : {mcp: turn.mcp}), auxTools: turn.offered, takeMcpApp: turn.takeMcpApp, clientVersion: config.version, launcherSandbox: config.launcherSandbox, approve: turn.approve, paused: turn.paused, watchHolds: turn.watchHolds,
          folders: byPath ? [] : folders, log,
          // The chat's access as the turn starts, which picks the CLI's own mode (drivers.mjs autonomous); a change takes
          // effect from the next turn. `projectTrusted`: whether the person trusts the folder (above).
          access: scope?.access?.(), projectTrusted,
          // A card's "cancel" stops the turn as a Stop does; a form question goes to Aux's card.
          signal: options.signal ? AbortSignal.any([options.signal, turn.cancelSignal]) : turn.cancelSignal,
          ask: scope?.tools ? turn.ask : undefined, question: scope?.question, control: {}, ...scope?.processes ? {processes: scope.processes} : {},
          ...((entry.driver === 'acp' || (entry.id === 'grok' && !noTools)) && options.sessionId ? {
            requestedEffort,
            onSettings: settings => { selection.settings = settings; },
            threadOptions: session?.threadOptions?.find(row => row.modelId === model.id && row.owner === owner)?.values,
            controls: (runtime, set, generation) => {
              const prior = runtimeControls.get(options.sessionId);
              if (!runtime && prior?.generation !== generation) return;
              if (runtime) selection.generation = generation;
              if (runtime) runtimeControls.set(options.sessionId, {provider: model.provider, modelId: model.id, generation, set, session, owner});
              else runtimeControls.delete(options.sessionId);
              publish(options.sessionId, model.provider, {type: 'runtime', runtime: runtime ? {...runtime, provider: model.provider, modelId: model.id, settings: selection.settings} : null});
            },
          } : {}),
          plan: planning && !!(entry.plan || spec.plan || entry.driver === 'grok-streaming-json' || sdk),
          ...(noTools ? {noTools: true} : {}),
          // The person's likely next message (Settings › Agent): only where the CLI makes one on the person's plan,
          // never on an API key's money.
          suggest: scope?.suggestions?.() === true && !sdk && onPlan(entry, found),
          onSuggestion,
          ...(entry.codexOverlay ? {codexOverlay: entry.codexOverlay} : {}),
          title: scope?.title?.() || undefined, woken,
          // A woken turn has no prompt result to end it: it ends once the agent has been quiet this long.
          ...(woken ? {settleMs: WAKE_QUIET_MS} : {}), ...(goal ? {goal, settleMs: CODEX_GOAL_GRACE_MS} : {})};
        // Whether the CLI's process runs under the launcher's sandbox profile (process.mjs): outside Full access on this Mac,
        // in a packaged Aux. Its shell commands are then held to the profile, as Aux's own bash is (approvals.ts 4.4).
        turn.set({confined: !!config.launcherSandbox && !sdk && !remote && request.access !== 'full-access'});
        // Aux's private run folder is not one: what a CLI names there is gone with it, and outside what a chat may open.
        ranIn = folder ?? undefined;
        instructionsKey = request.systemPrompt ? createHash('sha256').update(request.systemPrompt).digest('hex').slice(0, 16) : undefined;
        const grokUsesAcp = entry.id === 'grok' && !noTools && ((request.access !== 'full-access' && !request.plan) || messages.some(m => imagesOf(m).length > 0));
        // A chat's Codex app-server, ACP agent (including Grok ACP mode), Muse host, Claude Code or Pi RPC process stays up
        // for its next turn (OC-08): the key holds everything the process was started with, so a turn that would start it
        // differently starts a new one. `activeProvider` is always in it so switching authOverlay Codex logins swaps accounts.
        const warmSpec = (chosenLogin = login, trusted = projectTrusted, activeProvider = model.provider) => {
          if (!session || (!WARM_DRIVERS.has(entry.driver) && !grokUsesAcp)) return undefined;
          // ACP and Muse switch model & effort live on a warm session; Codex switches effort per turn.
          const liveModelSwitch = entry.driver === 'acp' || entry.driver === 'muse-msp';
          const liveEffortSwitch = liveModelSwitch || entry.driver === 'codex-app-server';
          // A CLI on an SSH host is kept for the same host and folder only.
          const started = [entry.id, activeProvider, session.key, request.file, request.acpArgs ?? null, request.cwd, request.folders,
            remote ? [remote.workspace.hostId, remote.folder] : null,
            liveModelSwitch ? null : request.model ?? null, request.access ?? null, liveEffortSwitch ? null : request.effort ?? null, session.binding?.id ?? null,
            ...(grokUsesAcp ? ['grok-acp', !!request.plan, instructionsKey ?? null] : []),
            ...(entry.driver === 'claude-stream-json' || entry.driver === 'pi-rpc'
              ? [request.plan, trusted, instructionsKey ?? null, chosenLogin ?? null, entry.driver === 'claude-stream-json' ? !!request.suggest : null]
              : [])];
          return {
            key: createHash('sha256').update(JSON.stringify(started)).digest('hex'),
            chat: options.sessionId,
            onClose: () => { if (!turn.live()) unbind(session); },
            ...(scope?.wake ? {wake: scope.wake} : {}),
          };
        };
        const warm = warmSpec();
        if (warm) {
          request.warm = warm;
          warmKey = warm.key;
        }
        // The chat started this turn for work the agent did by itself (acp.mjs listenIdle): it shows that, once its
        // process is still up to show it.
        if (woken && !(warmKey && isWarm(warmKey))) { terminal = {type: 'done'}; return; }
        // Initialize with the real workspace, permissions, and MCP address. No user turn or history yet.
        if (preparing) {
          for await (const event of run({...request, prepareLive: true, prepareMuse: entry.driver === 'muse-msp', idleTimeoutMs: 5000})) {
            if (event.type === 'done') terminal = {type: 'done'};
            if (event.type === 'error') terminal = failure(event.message);
          }
          return;
        }
        const attachImages = capability(entry, spec).vision;
        // A model that takes no images gets the message's text alone, and the chat says so, as for an ACP agent that takes
        // none (acp.mjs). A woken turn sends no message.
        if (!woken && !attachImages && imagesOf(messages.findLast(message => message.role === 'user')).length)
          for (const event of imagesNotice(entry.product)) { paragraph = true; tools.push(event); }
        // The user's images the CLI has not seen go with the prompt (handoff.mjs), not only the latest message's.
        const promptOf = (list, since = 0) => handoff(list, {
          window: model.contextWindow, attached: attachImages, since, codex: entry.driver === 'codex-app-server' && !since,
          brief: scope?.handoffBrief?.(since > 0) ?? '', quoteSlash: true,
        });
        /* See THIRD_PARTY.md for applicable source credits. */
        if (session?.cli && !session.copy && (session.native || session.shared) && await nativeHeld?.(model.provider, session.cli, session.lastTurnAt).catch(() => false)) session.copy = true;
        kept = session ? keptHistory(model.provider, session, messages, forkedFrom, entry.rewind, login) : null;
        continued = !!kept && messages.length > kept.sent && (session.native || kept.partial || messages[kept.sent - 1]?.role === 'assistant');
        // A CLI with no system-prompt field (Muse, ACP agents) is told Aux's instructions in its session's first message;
        // when they change (the person's instructions, Settings › Agent), or the CLI compacted its context since (`compacted`),
        // its next turn is told them again.
        if (continued && instructionsKey && session.instructions !== instructionsKey) request.instructionsChanged = true;
        const heldPlan = kept?.fork && forkedFrom ? sessions.get(sessionKey(model.provider, forkedFrom))?.planning : session?.planning;
        if (continued && planning !== (heldPlan === true)) request.planDirective = planning
          ? 'Aux Plan Mode is on. Research and plan without making changes. Present the plan for the user to review.'
          : 'Aux Plan Mode is off. Follow the user’s latest request and the current tool permissions.';
        // Codex is told its thread's goal is set, in place of the kickoff Aux keeps for any other model.
        const asked = list => goal?.prompt ? [...list.slice(0, -1), {role: 'user', content: [{type: 'text', text: goal.prompt}]}] : list;
        const askedMessages = asked(messages);
        const now$ = promptOf(askedMessages, continued ? kept.sent : 0);
        let whole;
        const fullPrompt = () => (whole ??= continued ? promptOf(askedMessages) : now$);
        // What a handoff left out stays readable through read_chat_history, offered on every turn so the tool list a CLI
        // read once never changes under a kept MCP session (`listChanged: false`).
        turn.set({cwd: request.cwd, plan: planning, history: messages,
          reply: text => {
            const reply = {role: 'user', content: [{type: 'text', text}], timestamp: now()};
            if (scope?.steering?.enqueue) {
              scope.steering.enqueue(reply);
              offer(true);
            } else schedule(() => steer([reply], true));
          }});
        const requeue = messages => {
          if (!messages.length) return;
          if (scope?.steering?.requeueBatch) {
            scope.steering.requeueBatch(messages);
            return;
          }
          for (let index = messages.length - 1; index >= 0; index--) scope?.steering?.requeue?.(messages[index]);
        };
        const retained = !!scope?.steering?.pending && !!scope.steering.accepted;
        let listening = true, waiting = false, declined = false, pending = Promise.resolve();
        const schedule = fn => {
          pending = pending.then(fn).catch(error => log.warn?.('[provider-cli] steering failed', message(error)));
        };
        const active = () => listening && !request.signal.aborted && !declined;
        const steer = async (messages, fromReply, durable = false) => {
          let accepted = false;
          try {
            if (active() && request.control.native?.()) {
              const rendered = await scope?.steering?.render?.(messages) ?? messages;
              if (active()) accepted = Boolean(await request.control.steer(steerInput(rendered)));
            }
          } finally {
            if (!accepted) {
              // A later arrival must not offer the same batch again, or jump ahead of it.
              declined = true;
              if (!durable) requeue(messages);
              if (listening && !fromReply && entry.steering === 'restart') request.control.restart?.();
            }
          }
          if (accepted) {
            if (durable) scope.steering.accepted(messages);
            tookSteer(messages);
          }
        };
        const offer = (fromReply = false) => schedule(async () => {
          if (!active()) return;
          // An ACP agent can advertise native steering before its first prompt is live.
          const native = request.control.native?.();
          waiting = !native || request.control.readyToSteer?.() === false;
          if (waiting) {
            if (!native && !fromReply && entry.steering === 'restart') request.control.restart?.();
            return;
          }
          const messages = retained ? scope.steering.pending() : await scope.steering.take();
          if (messages?.length) await steer(messages, fromReply, retained);
        });
        // Close admission immediately. Let the last native receipt settle before the chat loop
        // drains its FIFO, even if the turn ended before the RPC response arrived.
        let stop;
        unsteer = () => { listening = false; stop?.(); return pending; };
        if (scope?.steering && session && entry.steering !== 'queue') {
          // A process can be live before it has a turn ID. Wake only a waiting offer.
          request.control.onSteerReady = () => { if (waiting) offer(); };
          stop = scope.steering.watch(() => offer());
        }
        // On a Claude Code rewind (never a fork), roll back retracted auto-memory writes when untouched externally.
        if (entry.driver === 'claude-stream-json' && continued && kept.at && !kept.fork) {
          try {
            rollbackClaudeAutoMemory({sessionId: kept.cli, cursorUuid: kept.at, cwd: request.cwd, configDir: claudeDir(login), home: processEnvironment?.HOME});
          } catch (error) {
            log.warn?.('[provider-cli] Claude auto-memory rollback skipped', message(error));
          }
        }
        // A turn a Claude Code or Codex plan's usage limit refuses, or that finds a login signed out, before it showed anything
        // goes on with the person's next login (claude-logins.mjs, codex-logins.mjs); the chat says so.
        const tried = new Set(), triedCodex = new Set();
        codexEligible = entry.driver === 'codex-app-server' && !!codexLogins && !remote;
        activeCodexId = codexEligible && session?.codexRollover?.requested === model.provider && entryFor(session.codexRollover.active) && !off.has(session.codexRollover.active)
          ? session.codexRollover.active : model.provider;
        const codexLabel = id => id === DEFAULT_CODEX_PROVIDER ? 'Default' : (namedCodex().find(row => row.id === id)?.name ?? id);
        const nextCodexLogin = currentId => {
          const seen = new Set(triedCodex);
          for (;;) {
            const candidate = codexLogins.next(currentId, seen);
            if (!candidate) return undefined;
            seen.add(candidate);
            if (off.has(candidate) || !entryFor(candidate)) continue;
            const state = detection(candidate)?.state;
            if (state === 'signed-out' || state === 'not-installed') continue;
            return candidate;
          }
        };
        let given = {resume: continued ? kept.cli : undefined, prompt: now$.prompt, nativeHandoff: now$.nativeHandoff, images: now$.images,
          ...(continued && (kept.at || kept.before) ? {rewind: {at: kept.at, before: kept.before}} : {}),
          // A fork's source: its run folder, where an Aux-made session of a CLI that keeps it there (Pi) is, or its file.
          ...(continued && kept.fork ? {fork: true, forkFrom: {runDir: kept.from.runDir ?? path.join(runRoot(), kept.from.key), ...kept.from.nativeFile ? {nativeFile: kept.from.nativeFile} : {}}} : {})};
        for (;;) {
          tried.add(login);
          if (codexEligible) triedCodex.add(activeCodexId);
          const activeCodexEntry = codexEligible ? entryFor(activeCodexId) ?? entry : entry;
          const folder = login && logins.folderOf(login);
          const trusted = trusts(login);
          const nextWarm = warmSpec(login, trusted, activeCodexId);
          if (nextWarm) { request.warm = nextWarm; warmKey = nextWarm.key; }
          const activeEnv = codexEligible
            ? (activeCodexEntry.configureEnvironment?.(processEnvironment) ?? processEnvironment)
            : (folder ? {...request.env, [CONFIG_ENV]: folder} : request.env);
          const activeOverlay = codexEligible ? activeCodexEntry.codexOverlay : request.codexOverlay;
          let shown = false, moveTo, moveToCodex, why;
          for await (const event of run({...request, ...given, env: activeEnv, ...(activeOverlay ? {codexOverlay: activeOverlay} : {codexOverlay: undefined}),
            ...(folder ? {projectTrusted: trusted} : {}),
            fresh: () => { restarted = true; native = undefined; prompted = false; const full = fullPrompt(); return {prompt: full.prompt, nativeHandoff: full.nativeHandoff, images: full.images}; }})) {
            shown ||= ['text', 'reasoning', 'tool', 'todos'].includes(event.type);
            if (event.type === 'error' && !shown) {
              why = failureClass(event) === 'auth' ? 'signed-out' : failureOf(event).class === 'usage_limit' ? 'limit' : undefined;
              if (login && why) {
                moveTo = logins.next(login, tried);
                if (moveTo) break;
              }
              if (codexEligible && why) {
                moveToCodex = nextCodexLogin(activeCodexId);
                if (moveToCodex) break;
              }
            }
            if (needsContinuation && (event.type === 'text' || event.type === 'reasoning' || event.name === 'ExitPlanMode')) {
              needsContinuation = false;
              // The already-running Pi call sends only deltas from here. Open their new
              // message after the inline rows commit, before any of those deltas can arrive.
              await tools.continueWith({...output, content: []});
            }
            if (event.type === 'session') cliSession = event.id;
            // The CLI's own mark of this turn, which a later rewind or fork goes back to (native-history.mjs).
            else if (event.type === 'native') native = event.id;
            else if (event.type === 'prompted') prompted = true;
            else if (event.type === 'reverted') reverted = true;
            else if (event.type === 'todos') tools.todos(event.todos);
            else if (event.type === 'context') {
              reportedContext = {used: event.used, size: event.size};
              // A context that shrank by half or more was compacted, and with it, maybe, Aux's instructions in the session's first
              // message (Muse, ACP agents): the next turn is told them again.
              if (session?.contextUsed > 0 && event.used < session.contextUsed / 2) compacted = true;
              if (session) session.contextUsed = event.used;
              publish(options.sessionId, model.provider, {...event, modelId: model.id});
            }
            else if (['retry', 'limits', 'title'].includes(event.type)) {
              if (event.type === 'retry' && !event.cleared) output.auxRetryCount = (output.auxRetryCount ?? 0) + 1;
              publish(options.sessionId, model.provider, event);
            }
            else if (event.type === 'suggestion') output.auxSuggestion = event.text.slice(0, MAX_SUGGESTION);
            else if (event.type === 'goal') { if (scope?.goal?.update?.(event) === 'pause') request.control.pauseGoal?.(); }
            else if (event.type === 'text') append('text', event.delta, event);
            else if (event.type === 'reasoning') append('thinking', event.delta, event);
            else if (event.type === 'tool' && event.name === 'ExitPlanMode') { if (event.phase === 'start' && typeof event.input?.plan === 'string') { paragraph = true; append('text', event.input.plan); paragraph = true; } }
            else if (event.type === 'tool') {
              if (event.phase !== 'progress') paragraph = true;
              if (!event.image) tools.push(event);
              else {
                const savedImage = await retainCodexImage(event.image, {id: event.id, cwd: request.cwd, env: request.env, save: scope?.saveArtifact,
                  ...remote ? {fromHost: image => hostCodexImage(remote.workspace, {...image, cwd: request.cwd, env: request.env})} : {}}).catch(() => undefined);
                tools.push({...event, savedImage, output: savedImage ? `Saved ${savedImage.path}.` : 'Codex generated an image. Its local file is unavailable to this chat.'});
              }
            }
            else if (event.type === 'break') paragraph = true;
            else if (event.type === 'done') {
              // `steered`: the turn stopped for a steer; the loop's next turn carries the message.
              if (event.reason === 'cancelled') terminal = {type: 'error', reason: 'aborted', message: 'Stopped.'};
              else {
                if (event.modelCalls?.length) output.auxModelDurationsMs = event.modelCalls;
                applyUsage(output, event);
                if (reportedContext) output.auxContext = reportedContext;
                terminal = {type: 'done'};
              }
              break;
            } else if (event.type === 'error') {
              if (sdk) terminal = failure(event.message || 'Cursor SDK failed.', failureOf(event));
              else if (failureClass(event) === 'auth' && folder) terminal = failure(`${entry.product} isn’t signed in on ${loginLabel(login)}. Sign in to it again, or remove it, in Settings › Models.`, failureOf(event));
              else if (failureClass(event) === 'auth' && remote) {
                terminal = failure(redactFailure(event.message) || `${entry.product} isn’t signed in on ${remote.workspace?.name || remote.workspace?.host || 'the remote host'}.`, failureOf(event));
              } else if (failureClass(event) === 'auth') {
                if (snapshot) snapshot.checkedAt = -Infinity;
                const current = detection(model.provider);
                if (current) current.checkedAt = -Infinity;
                terminal = failure(notReady(entry, {state: 'signed-out'}), failureOf(event));
              }
              // A CLI removed since the last check: the watchdog's exec fails, so look at the file (local Mac only).
              else if (!remote && (!request.file || !existsSync(request.file))) {
                if (snapshot) snapshot.checkedAt = -Infinity;
                const current = detection(model.provider);
                if (current) current.checkedAt = -Infinity;
                terminal = failure(notReady(entry, {state: 'not-installed'}), failureOf(event, {notInstalled: true}));
              }
              else terminal = failure(redactFailure(event.message) || `${entry.product} failed.`, failureOf(event));
              break;
            }
          }
          if (moveToCodex) {
            for (const event of loginNotice(entry.product, codexLabel(activeCodexId), codexLabel(moveToCodex), why)) { paragraph = true; tools.push(event); }
            const sharedThread = sharesCodexHome(activeCodexId) && sharesCodexHome(moveToCodex);
            activeCodexId = moveToCodex;
            if (!sharedThread) {
              [restarted, native, cliSession] = [true, undefined, undefined];
              const full = fullPrompt();
              given = {prompt: full.prompt, images: full.images};
            }
            continue;
          }
          if (!moveTo) break;
          for (const event of loginNotice(entry.product, loginLabel(login), loginLabel(moveTo), why)) { paragraph = true; tools.push(event); }
          [login, restarted, native, cliSession] = [moveTo, true, undefined, undefined];
          const full = fullPrompt();
          given = {prompt: full.prompt, images: full.images};
        }
        terminal ??= failure(`${entry.product} ended without a reply.`);
      } catch (error) {
        terminal = failure(message(error));
      } finally {
        if (stopTurn) options.signal?.removeEventListener('abort', stopTurn);
        await unsteer?.();
        publish(options.sessionId, model.provider, {type: 'retry', cleared: true});
        tools.close(terminal?.type !== 'done');
        await tools.settled();
        if (session && !preparing) {
          // A user turn now owns this session, including when it forked or rewound.
          delete session.follow;
          const sent = conversation(context).length + tools.rows() + 1;
          // A fork's session is the CLI's new one; a turn that started afresh records from itself.
          if (terminal?.type === 'done') Object.assign(session, {cli: cliSession ?? (kept?.fork ? undefined : session.cli), copy: undefined, sent, planning, instructions: instructionsKey,
            turns: kept === undefined ? session.turns : recordTurn(continued && !restarted ? kept.turns : [], {messages: conversation(context), sent, native})});
          // A turn that ended otherwise (a Stop, a limit, a stall, an error) on the session it continued keeps that session.
          // A CLI that can go back does so next turn, to the last turn that ended well (native-history.mjs recordFailure):
          // Codex before the stopped turn, or, when it reverted and then started none, nowhere further. One that can't holds
          // the request once it was given it, so that request and the rows it made count as seen (`partial`: its unfinished
          // reply is not replayed, convert.ts) and the next turn is sent only what came after. A fork's first turn has no
          // session of its own to keep.
          else if (continued && !restarted && !kept.fork) {
            if (entry.rewind) session.turns = recordFailure(kept.turns, entry.rewind, {native, before: reverted ? undefined : kept.before});
            else if (prompted) session.turns = recordTurn(kept.turns, {messages: conversation(context), sent: conversation(context).length + tools.rows(), native, partial: true});
          }
          // One that had started afresh leaves no session worth keeping, except a session imported from an ACP agent's
          // own list, whose link is the chat's. A process it left warm holds that session, so it goes too.
          else if (!session.native) {
            Object.assign(session, {cli: undefined, turns: undefined});
            dropWarm(options.sessionId);
          }
          // However the turn ended, a session that compacted its context has Aux's instructions told again next turn.
          if (compacted) session.instructions = undefined;
          if (login) session.login = login;
          if (codexEligible && terminal?.type === 'done') {
            if (activeCodexId !== model.provider) session.codexRollover = {requested: model.provider, active: activeCodexId};
            else delete session.codexRollover;
          }
          if (terminal?.type === 'done' || prompted) session.lastTurnAt = now();
          saveSessions();
          if (login && terminal?.type === 'done') logins.used(login);
          if (codexEligible && terminal?.type === 'done') codexLogins.used(activeCodexId);
        }
        await turn?.close();
        // A process that wasn't kept takes its MCP address, token, and promoted deferred tools with it.
        if (session?.binding && !(warmKey && isWarm(warmKey))) unbind(session);
        turnCompleted = terminal?.type === 'done';
        const stillCurrent = !chat || (chats.get(options.sessionId) === chat && chat.turnSeq === myTurnSeq);
        if (pendingSuggestion && turnCompleted && stillCurrent) output.auxSuggestion ??= pendingSuggestion;
        if (chat && chat.turnSeq === myTurnSeq) chat.active = false;
        finish(terminal ?? failure('The provider CLI turn failed.'));
        if (pendingSuggestion && turnCompleted && stillCurrent) deliverSuggestion(pendingSuggestion);
        if (recheck) background();
      }
    })();
    running.add(work);
    const done = () => running.delete(work);
    work.then(done, done);
    return events;
  }

  /** Route CLI-backed models (api === API) to `stream`; every other model keeps pi's runtime. */
  function wrapRuntime(runtime, createStream) {
    for (const method of ['stream', 'streamSimple']) {
      const original = runtime[method].bind(runtime);
      runtime[method] = (model, context, options) => model?.api === API ? stream(model, context, options, createStream) : original(model, context, options);
    }
    return runtime;
  }

  const available = turn => {
    const raw = (turn.scope.tools() ?? []).filter(tool => turn.tools.includes(tool.name) || tool.mcpServer || turn.mcpApps && tool.mcpAppResource);
    const builtin = [], external = [];
    for (const tool of raw) (tool.mcpServer ? external : builtin).push(tool);
    external.sort((a, b) => String(a.mcpServer).localeCompare(String(b.mcpServer)) || a.name.localeCompare(b.name));
    return [...builtin, ...external];
  };
  const PERMISSION_SCHEMA = {type: 'object', properties: {tool_name: {type: 'string'}, input: {type: 'object'}, tool_use_id: {type: 'string'}}, required: ['tool_name', 'input']};
  const TOOL_SEARCH_TOOL = Object.freeze({
    name: TOOL_SEARCH_NAME,
    description: 'Search and load additional Aux and MCP tools not shown in the initial list. Returns full input schemas and exposes matching tools for direct or tool_call invocation.',
    inputSchema: Object.freeze({
      type: 'object',
      properties: {
        query: {type: 'string', description: 'Keyword, tool name, or MCP server name to search deferred tools. Omit or pass "*" to list all deferred tools.'},
        limit: {type: 'integer', minimum: 1, maximum: 50, description: 'Maximum matching tools to return (default 10).'},
      },
    }),
  });
  const TOOL_CALL_TOOL = Object.freeze({
    name: TOOL_CALL_NAME,
    description: 'Invoke any Aux or MCP tool by exact name, including deferred tools found with tool_search.',
    inputSchema: Object.freeze({
      type: 'object',
      properties: {
        name: {type: 'string', description: 'Exact name of the Aux or MCP tool to call.'},
        arguments: {type: 'object', description: 'Arguments matching the tool input schema.'},
      },
      required: ['name'],
    }),
  });
  const toListed = (turn, tool) => ({
    name: tool.name,
    description: tool.description ?? '',
    inputSchema: schema(tool.parameters),
    ...(turn.mcpApps && tool.mcpAppResource ? {_meta: {ui: {resourceUri: tool.mcpAppResource, visibility: ['model']}}} : {}),
  });
  const isDeferred = turn => !turn.noDefer && available(turn).length > DEFERRED_TOOL_THRESHOLD;
  const isDirectTool = (turn, tool) => CORE_DIRECT_TOOLS.has(tool.name) || Boolean(turn.mcpApps && tool.mcpAppResource);
  const listed = turn => {
    const all = available(turn);
    if (turn.noDefer || all.length <= DEFERRED_TOOL_THRESHOLD) {
      return [...all.map(tool => toListed(turn, tool)),
        {...READ_HISTORY_TOOL},
        ...(turn.permissionTool ? [{name: PERMISSION_TOOL, description: 'Aux asks the user before Claude Code runs one of its own tools.', inputSchema: PERMISSION_SCHEMA}] : [])];
    }
    const direct = [], byName = new Map();
    for (const tool of all) {
      byName.set(tool.name, tool);
      if (isDirectTool(turn, tool)) direct.push(tool);
    }
    const directNames = new Set(direct.map(tool => tool.name));
    const promoted = [];
    for (const name of turn.promoted) {
      if (directNames.has(name)) continue;
      const tool = byName.get(name);
      if (tool) promoted.push(tool);
    }
    return [
      ...direct.map(tool => toListed(turn, tool)),
      {...TOOL_SEARCH_TOOL},
      {...TOOL_CALL_TOOL},
      {...READ_HISTORY_TOOL},
      ...(turn.permissionTool ? [{name: PERMISSION_TOOL, description: 'Aux asks the user before Claude Code runs one of its own tools.', inputSchema: PERMISSION_SCHEMA}] : []),
      ...promoted.map(tool => toListed(turn, tool)),
    ];
  };
  const notifyToolsChanged = turn => {
    for (const listener of turn.toolListeners) try { listener(); } catch {}
  };
  const promoteTools = (turn, names) => {
    if (!names.length || !isDeferred(turn)) return;
    const all = available(turn), byName = new Map(all.map(tool => [tool.name, tool]));
    let changed = false;
    for (const name of names) {
      const tool = byName.get(name);
      if (tool && !isDirectTool(turn, tool) && !turn.promoted.has(name)) {
        turn.promoted.add(name);
        changed = true;
      }
    }
    if (changed) notifyToolsChanged(turn);
  };
  function searchDeferredTools(turn, {query = '', limit = 10} = {}) {
    const deferred = available(turn).filter(tool => !isDirectTool(turn, tool));
    const cap = Number.isInteger(limit) ? Math.min(Math.max(limit, 1), 50) : 10;
    const raw = String(query ?? '').trim().toLowerCase();
    let matches;
    if (!raw || raw === '*') {
      matches = deferred.slice(0, cap);
    } else {
      const terms = raw.split(/[\s,/_.:-]+/).filter(Boolean);
      const scored = [];
      for (const tool of deferred) {
        const name = tool.name.toLowerCase();
        const server = String(tool.mcpServer ?? '').toLowerCase();
        const desc = String(tool.description ?? '').toLowerCase();
        const props = tool.parameters && typeof tool.parameters === 'object' && tool.parameters.properties
          ? Object.keys(tool.parameters.properties).join(' ').toLowerCase() : '';
        let score = 0;
        if (name === raw) score += 100;
        else if (name.includes(raw)) score += 50;
        if (server && server === raw) score += 45;
        else if (server && server.includes(raw)) score += 25;
        if (desc.includes(raw)) score += 20;
        for (const term of terms) {
          if (name.includes(term)) score += 15;
          else if (server.includes(term)) score += 10;
          else if (desc.includes(term)) score += 6;
          else if (props.includes(term)) score += 4;
        }
        if (score > 0) scored.push({tool, score});
      }
      scored.sort((a, b) => b.score - a.score || a.tool.name.localeCompare(b.tool.name));
      matches = scored.slice(0, cap).map(entry => entry.tool);
    }
    let changed = false;
    for (const tool of matches) {
      if (!turn.promoted.has(tool.name)) { turn.promoted.add(tool.name); changed = true; }
    }
    if (changed) notifyToolsChanged(turn);
    return {
      isError: false,
      content: [{type: 'text', text: JSON.stringify({
        totalDeferred: deferred.length,
        returned: matches.length,
        tools: matches.map(tool => ({
          name: tool.name,
          ...(tool.mcpServer ? {mcpServer: tool.mcpServer} : {}),
          description: tool.description ?? '',
          inputSchema: schema(tool.parameters),
        })),
      })}],
    };
  }
  const EMPTY_SCHEMA = Object.freeze({type: 'object'});
  const schemaCache = new WeakMap();
  const schema = parameters => {
    if (!parameters || typeof parameters !== 'object') return EMPTY_SCHEMA;
    let cached = schemaCache.get(parameters);
    if (!cached) schemaCache.set(parameters, cached = {type: 'object', ...JSON.parse(JSON.stringify(parameters))});
    return cached;
  };
  const toolResult = (value, isError) => ({isError, content: (value?.content ?? []).flatMap(part =>
    part?.type === 'text' ? [{type: 'text', text: String(part.text ?? '')}]
    : part?.type === 'image' && part.data ? [{type: 'image', data: part.data, mimeType: part.mimeType ?? 'image/png'}] : [])});

  /** One tool call through the Agent's own path (runTool), kept for the turn with what the call carried that can name
   * the CLI's own step for it (Claude Code's `_meta` `claudecode/toolUseId`), so that step shows Aux's result
   * (toolEvents `end`, takeResult). The CLI is sent the result without its details, as an MCP result has none. */
  async function callTool(turn, {name, arguments: args = {}, _meta} = {}, known) {
    if (name === TOOL_SEARCH_NAME && isDeferred(turn)) return searchDeferredTools(turn, args);
    if (name === TOOL_CALL_NAME && isDeferred(turn)) {
      const target = typeof args?.name === 'string' ? args.name.trim() : '';
      const targetArgs = args?.arguments && typeof args.arguments === 'object' && !Array.isArray(args.arguments) ? args.arguments : {};
      if (!target || target === TOOL_CALL_NAME || target === PERMISSION_TOOL)
        return toolResult({content: [{type: 'text', text: `Unknown tool: ${target || '(empty)'}`}]}, true);
      if (target === TOOL_SEARCH_NAME) return searchDeferredTools(turn, targetArgs);
      promoteTools(turn, [target, ...(AUTO_PROMOTE[target] ?? [])]);
      return callTool(turn, {name: target, arguments: targetArgs, _meta});
    }
    if (name && name !== PERMISSION_TOOL && name !== READ_HISTORY_TOOL.name) {
      promoteTools(turn, [name, ...(AUTO_PROMOTE[name] ?? [])]);
    }
    const {details, ...result} = await runTool(turn, {name, arguments: args}, known);
    if (details !== undefined) turn.results.push({name, args, ids: Object.values(_meta ?? {}).filter(value => typeof value === 'string'),
      content: result.content, details, isError: result.isError});
    return result;
  }
  /** One tool call through the Agent's own path: argument validation, before/after hooks and the
   * browser-tool owner wrapper the session passes in `scope`. Answers the MCP result and, for a tool that ran, `details`. */
  async function runTool(turn, {name, arguments: args = {}} = {}, known, {form = false} = {}) {
    /* See THIRD_PARTY.md for applicable source credits. */
    if (name === PERMISSION_TOOL && turn.permissionTool && args.tool_name === 'ExitPlanMode')
      return {isError: false, content: [{type: 'text', text: claudePermissionAnswer(false, args.input, 'Aux showed the person your plan. Stop here and wait: they will turn plan mode off and ask you to go ahead, or tell you what to change.')}]};
    if (name === PERMISSION_TOOL && turn.permissionTool) {
      // Claude Code shows a deny reason to the model, so a card's typed reply travels as that reason.
      const decision = await approve(turn, claudePermissionRequest(args, turn.cwd), {replyAsReason: true});
      return {isError: false, content: [{type: 'text', text: claudePermissionAnswer(decision.allow, args.input, decision.reason)}]};
    }
    if (name === READ_HISTORY_TOOL.name) return {isError: false, content: [{type: 'text', text: readHistory(turn.history, args)}]};
    const tool = known ?? available(turn).find(entry => entry.name === name);
    if (!tool) return toolResult({content: [{type: 'text', text: `Unknown tool: ${name}`}]}, true);
    const {scope, controller: {signal}} = turn;
    const toolCall = {type: 'toolCall', id: `aux_cli_${randomUUID().replaceAll('-', '')}`, name, arguments: args};
    try {
      const parsed = scope.prepareArguments ? scope.prepareArguments(tool, toolCall) : args;
      const {call, verdict} = await gate(turn, {...toolCall, arguments: parsed});
      if (verdict?.block) return {...toolResult({content: [{type: 'text', text: verdict.reason || 'Tool execution was blocked.'}]}, true), details: {}};
      const execute = () => tool.execute(toolCall.id, parsed, signal, () => {});
      hold(turn, 'running', 1);
      let value;
      try {
        value = await whileOpen(turn, scope.execute ? scope.execute({toolCall, tool, args: parsed}, execute) : execute());
      } finally {
        hold(turn, 'running', -1);
      }
      let isError = value?.isError === true;
      const formAnswers = form && providerAnswers.get(value?.details);
      providerAnswers.delete(value?.details);
      const after = await scope.afterToolCall?.({...call, result: value, isError}, signal);
      // The session fits a long result to the message's budget (its content and details), as for the Agent's own call.
      if (after) { value = {...value, content: after.content ?? value.content, details: after.details ?? value?.details}; isError = after.isError ?? isError; }
      const result = {...toolResult(value, isError), details: value?.details ?? {}, ...(formAnswers && {formAnswers})};
      const app = value?.details?.mcpApp, meta = !isError && turn.mcpApps?.publish(tool, args, app);
      return meta ? {...result, _meta: meta} : result;
    } catch (error) {
      return {...toolResult({content: [{type: 'text', text: message(error)}]}, true), details: {}};
    }
  }

  async function answer(turn, request, discovery) {
    if (!request || typeof request !== 'object' || request.jsonrpc !== '2.0' || typeof request.method !== 'string') return rpcError(request?.id ?? null, -32600, 'Invalid request');
    if (request.id === undefined) return null;
    const {id, method, params = {}} = request;
    try {
      switch (method) {
        case 'initialize':
          return ok(id, {protocolVersion: MCP_VERSIONS.includes(params.protocolVersion) ? params.protocolVersion : MCP_VERSIONS[0],
            capabilities: {tools: {listChanged: true}}, serverInfo: {name: 'aux', title: 'Aux browser', version: config.version ?? '1.0.0'}});
        case 'ping': return ok(id, {});
        case 'tools/list': return ok(id, turn ? {tools: listed(turn)} : discovery);
        case 'tools/call':
          if (!turn || turn.scope?.prepareLive) return rpcError(id, -32600, 'No active turn.');
          return ok(id, await callTool(turn, params));
        default: return rpcError(id, -32601, `Method not found: ${method}`);
      }
    } catch (error) {
      return rpcError(id, -32603, message(error));
    }
  }

  /** Streamable-HTTP MCP endpoint for one live turn. The caller has already limited it to loopback
   * connections with no browser origin; this checks the turn token against the path. Supports
   * `GET` with `Accept: text/event-stream` for `notifications/tools/list_changed`. */
  async function handleMcp(request) {
    const id = MCP_PATH.exec(new URL(request.url).pathname)?.[1], turn = id && turns.get(id);
    const token = /^Bearer\s+(\S+)$/i.exec(request.headers.get('authorization') ?? '')?.[1];
    if (turn && turn.expires < now()) turns.delete(id);
    const listening = request.method === 'GET' && /(?:^|,)\s*text\/event-stream\b/i.test(request.headers.get('accept') ?? '');
    // Between turns a warm process may still hold (or open) its event stream, which carries no tool access.
    const binding = id && bindings.get(id);
    const active = turn && turn.expires >= now() ? turn : undefined;
    const streams = active?.streams ?? (listening || binding?.discovery ? binding : undefined);
    if (!streams || !token || !timingSafeEqual(digest(token), streams.digest)) return json({error: {code: 'UNAUTHORIZED', message: 'Missing or invalid turn token.'}}, 401);
    if (listening) {
      const encoder = new TextEncoder();
      let cleanup = () => {};
      const body = new ReadableStream({
        start(controller) {
          let closed = false;
          const finish = () => {
            if (closed) return;
            closed = true;
            cleanup();
            try { controller.close(); } catch {}
          };
          const sendChanged = () => {
            if (closed) return;
            try { controller.enqueue(encoder.encode('data: {"jsonrpc":"2.0","method":"notifications/tools/list_changed"}\n\n')); }
            catch { finish(); }
          };
          streams.sends.add(sendChanged);
          const onAbort = () => finish();
          streams.signal.addEventListener('abort', onAbort, {once: true});
          request.signal?.addEventListener('abort', onAbort, {once: true});
          cleanup = () => {
            streams.sends.delete(sendChanged);
            streams.signal.removeEventListener('abort', onAbort);
            request.signal?.removeEventListener('abort', onAbort);
          };
          if (streams.signal.aborted || request.signal?.aborted) finish();
        },
        cancel() { cleanup(); },
      });
      return new Response(body, {status: 200, headers: {'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive'}});
    }
    if (request.method !== 'POST') return new Response(null, {status: 405, headers: {allow: 'POST'}});
    const body = await boundedBody(request);
    if (body === null) return json(rpcError(null, -32600, 'Request too large'), 413);
    let parsed;
    try { parsed = JSON.parse(body); } catch { return json(rpcError(null, -32700, 'Parse error'), 400); }
    const replies = (await Promise.all((Array.isArray(parsed) ? parsed : [parsed]).map(entry => answer(active, entry, streams.discovery)))).filter(Boolean);
    if (!replies.length) return new Response(null, {status: 202});
    return json(Array.isArray(parsed) ? replies : replies[0]);
  }

  /** The request body, or null once it passes MAX_BODY: a declared length is checked before reading,
   * and the read stops at the limit. */
  async function boundedBody(request) {
    if (Number(request.headers.get('content-length') ?? 0) > MAX_BODY) return null;
    if (!request.body) return '';
    const reader = request.body.getReader(), chunks = [];
    let size = 0;
    for (;;) {
      const {done, value} = await reader.read();
      if (done) break;
      if ((size += value.byteLength) > MAX_BODY) { await reader.cancel().catch(() => {}); return null; }
      chunks.push(value);
    }
    return Buffer.concat(chunks).toString('utf8');
  }

  /** A command as the exact program and arguments Aux would run; nothing is started. */
  async function checkLocalAgent(command) {
    await refresh({maxAge: passiveMs});
    const [program, ...args] = parseCommand(command);
    const file = resolveProgram(program, snapshot.directories, resolveCommand);
    return {file, args, command: showCommand([file, ...args])};
  }
  /** After the person confirmed the command: it has to answer as an ACP agent to be kept. */
  async function addLocalAgent({name, command, env: agentEnv, model, fullAccessArgs, noToolsArgs, auth, updateCommand}) {
    if (!local) throw Error('Provider CLIs are not started.');
    const {file, args} = await checkLocalAgent(command);
    const root = typeof config.runRoot === 'function' ? config.runRoot() : config.runRoot;
    const cwd = prepareRunDirectory(root, `probe-${randomUUID().replaceAll('-', '')}`);
    try {
      const probeEnv = {...childEnvironment(env(), snapshot.directories), ...(agentEnv ?? {})};
      if (!await answers(file, args, {env: probeEnv, cwd}))
        throw Error('That command didn’t answer as an ACP agent. Check its flags: most agents need one such as --acp.');
    } finally {
      await removeRunDirectory(cwd);
    }
    const id = local.add({
      name: String(name).trim().slice(0, 64) || showCommand([file]),
      file, args,
      ...(agentEnv ? {env: agentEnv} : {}),
      ...(model ? {model} : {}),
      ...(fullAccessArgs ? {fullAccessArgs} : {}),
      ...(noToolsArgs ? {noToolsArgs} : {}),
      ...(auth ? {auth} : {}),
      ...(updateCommand ? {updateCommand} : {}),
    });
    updateLocalDetection();
    return {id, agents: localAgents()};
  }
  async function updateLocalAgent({id, name, command, env: agentEnv, model, fullAccessArgs, noToolsArgs, auth, updateCommand}) {
    if (!local) throw Error('Provider CLIs are not started.');
    const existing = local.find(id);
    if (!existing) throw Error('That custom agent was not found.');
    let file = existing.file, args = existing.args;
    if (command !== undefined) {
      const checked = await checkLocalAgent(command);
      file = checked.file;
      args = checked.args;
      const root = typeof config.runRoot === 'function' ? config.runRoot() : config.runRoot;
      const cwd = prepareRunDirectory(root, `probe-${randomUUID().replaceAll('-', '')}`);
      try {
        const nextEnv = agentEnv === null ? {} : (agentEnv ?? existing.env ?? {});
        const probeEnv = {...childEnvironment(env(), snapshot.directories), ...nextEnv};
        if (!await answers(file, args, {env: probeEnv, cwd}))
          throw Error('That command didn’t answer as an ACP agent. Check its flags: most agents need one such as --acp.');
      } finally {
        await removeRunDirectory(cwd);
      }
    }
    const updated = local.update(id, {
      ...(name !== undefined ? {name} : {}),
      ...(command !== undefined ? {file, args} : {}),
      ...(agentEnv !== undefined ? {env: agentEnv} : {}),
      ...(model !== undefined ? {model} : {}),
      ...(fullAccessArgs !== undefined ? {fullAccessArgs} : {}),
      ...(noToolsArgs !== undefined ? {noToolsArgs} : {}),
      ...(auth !== undefined ? {auth} : {}),
      ...(updateCommand !== undefined ? {updateCommand} : {}),
    });
    updateLocalDetection();
    recycleWarmPool({provider: 'local-agent-cli'});
    return {agent: formatLocalAgent(updated), agents: localAgents()};
  }
  const formatLocalAgent = ({id, name, file, args, env: agentEnv, model, fullAccessArgs, noToolsArgs, auth, updateCommand}) => ({
    id, name, command: showCommand([file, ...args]),
    ...(agentEnv ? {env: agentEnv} : {}),
    ...(model ? {model} : {}),
    ...(fullAccessArgs ? {fullAccessArgs} : {}),
    ...(noToolsArgs ? {noToolsArgs} : {}),
    ...(auth ? {auth} : {}),
    ...(updateCommand ? {updateCommand} : {}),
  });
  const localAgents = () => (local?.list() ?? []).map(formatLocalAgent);

  /** Live snapshot of all warm & active CLI processes (plus persistent OpenCode servers) with live RSS memory. */
  async function poolStatus() {
    const raw = [...listWarmPool(), ...listOpenCodeServers()];
    const pids = [...new Set(raw.map(item => item.pid).filter(pid => Number.isInteger(pid) && pid > 0))];
    const rssByPid = new Map();
    if (pids.length) {
      const ps = await capture('/bin/ps', ['-o', 'pid=,rss=', '-p', pids.join(',')], {timeoutMs: 1500}).catch(() => undefined);
      if (ps?.exitCode === 0 && ps.stdout) {
        for (const line of ps.stdout.split('\n')) {
          const match = /^\s*(\d+)\s+(\d+)\s*$/.exec(line);
          if (match) rssByPid.set(Number(match[1]), Number(match[2]) * 1024);
        }
      }
    }
    const processes = raw.map(item => ({...item, rssBytes: rssByPid.get(item.pid) ?? null}))
      .sort((a, b) => (a.state === b.state ? b.uptimeMs - a.uptimeMs : a.state === 'busy' ? -1 : 1));
    const busy = processes.filter(p => p.state === 'busy').length;
    const totalRssBytes = processes.reduce((sum, p) => sum + (p.rssBytes ?? 0), 0);
    return {processes, summary: {total: processes.length, busy, idle: processes.length - busy, totalRssBytes}};
  }

  /** Recycle one or all warm CLI processes / persistent OpenCode servers cleanly. */
  async function recycleWarm({provider, pid, all = false} = {}) {
    const targetAll = all || (provider === undefined && pid === undefined);
    const warmPids = recycleWarmPool({provider, pid, all: targetAll});
    const ocPids = await recycleOpenCodeServers({provider, pid, all: targetAll});
    const pids = [...new Set([...warmPids, ...ocPids])];
    return {recycled: pids.length, pids};
  }
  /** Known ACP agents installed on this Mac and not added yet, to offer in Settings. */
  async function foundLocalAgents() {
    await refresh({maxAge: passiveMs});
    const added = new Set((local?.list() ?? []).map(agent => agent.file));
    return KNOWN_ACP_AGENTS.flatMap(({name, command}) => {
      try {
        const file = resolveProgram(parseCommand(command)[0], snapshot.directories, resolveCommand);
        return added.has(file) ? [] : [{name, command}];
      } catch { return []; }
    });
  }

  /** The ACP registry's agents for Settings (acp-registry.mjs), each with the command a custom agent would run
   * (`command`), whether its program is on this Mac (`installed`) and whether it is added already (`added`). An npx or
   * uvx agent's program is its runner, which fetches the agent the first time the command runs. */
  async function registryAgentsFound({refresh: again = false} = {}) {
    if (!registry) throw Error('The ACP registry isn’t available.');
    const [listed] = await Promise.all([registry.list({refresh: again}), refresh({maxAge: passiveMs})]);
    const added = new Set((local?.list() ?? []).map(agent => JSON.stringify([agent.file, agent.args])));
    return {...listed, agents: listed.agents.map(({argv, ...agent}) => {
      let file;
      try { file = resolveProgram(argv[0], snapshot.directories, resolveCommand); } catch {}
      return {...agent, command: showCommand(argv), installed: !!file, added: !!file && added.has(JSON.stringify([file, argv.slice(1)])),
        ...(RUNNERS[agent.kind] ? {runner: RUNNERS[agent.kind]} : {})};
    })};
  }

  /** Claude Code logins (claude-logins.mjs) for Settings: each one's sign-in, read with `claude auth status` under its
   * folder and kept CACHE_MS (the person's own is the detection's), and which one new chats start on (`inUse`). A login
   * that isn't signed in carries the command that signs it in, which Aux shows and never runs. */
  const loginStates = new Map();
  async function loginState(login, file, again) {
    const held = loginStates.get(login.id);
    if (held && !again && now() - held.at < cacheMs) return held.found;
    const result = await capture(file, ['auth', 'status', '--json'], {env: childEnvironment(env(), snapshot.directories, {[CONFIG_ENV]: login.folder}), timeoutMs: 30000});
    const found = parseAuthStatus('claude', result);
    loginStates.set(login.id, {at: now(), found});
    return found;
  }
  /** How the chat names a login: its masked email, with its place in the list when another login reads the same; else
   * "login <n>", the person's own being the first. */
  function loginLabel(id) {
    const emailOf = other => (other === DEFAULT_LOGIN ? detection('claude-code') : loginStates.get(other)?.found)?.account?.email;
    const all = logins?.list() ?? [], place = `login ${all.findIndex(login => login.id === id) + 1}`, email = emailOf(id);
    return !email ? place : all.some(login => login.id !== id && emailOf(login.id) === email) ? `${email} (${place})` : email;
  }
  async function claudeLoginsFound({refresh: again = false} = {}) {
    if (!logins) throw Error('Claude Code logins aren’t available.');
    await refresh(again ? {force: true, providerId: 'claude-code'} : {maxAge: passiveMs});
    const found = detection('claude-code'), inUse = logins.last();
    const rows = await Promise.all(logins.list().map(async login => {
      const state = login.id === DEFAULT_LOGIN ? found : found?.path ? await loginState(login, found.path, again) : undefined;
      return {id: login.id, state: state?.state ?? 'not-installed', inUse: login.id === inUse, ...(state?.account?.email ? {email: state.account.email} : {}),
        ...(state?.account?.plan ? {plan: state.account.plan} : {}), ...(state?.state === 'error' && state.detail ? {detail: state.detail} : {}),
        ...(state?.state === 'signed-out' ? {signIn: login.id === DEFAULT_LOGIN ? entryFor('claude-code').login : showCommand(['env', `${CONFIG_ENV}=${login.folder}`, 'claude', 'auth', 'login'])} : {})};
    }));
    return {logins: rows};
  }

  /** An ACP agent as Continue in Aux reads its own sessions (`session/list`, `session/load`): its command, arguments,
   * environment and sign-in method, or undefined while it isn't detected here. `modelId` names a registered local agent
   * where several share `local-agent-cli`. No session is opened for it. */
  async function nativeAgent(providerId, modelId) {
    await refresh({maxAge: passiveMs});
    const entry = entryFor(providerId), found = detection(providerId);
    if (!entry || entry.driver !== 'acp' || !runnable(providerId)) return undefined;
    const added = entry.id === 'local' ? local?.find(modelId) : undefined;
    if (entry.id === 'local' && !added) return undefined;
    return {file: added?.file ?? found.path, args: added?.args ?? entry.acpArgs,
      env: {...childEnvironment(env(), snapshot?.directories ?? []), ...(entry.acpEnv ?? {}), ...(added?.env ?? {})}, auth: added?.auth ?? entry.acpAuth};
  }

  /** One page of an ACP agent's own sessions in `cwd`, as the agent lists them (models.providerCliNativeSessions). */
  async function nativeSessions({providerId, modelId, cwd, cursor}) {
    if (!specs(providerId).some(spec => spec.id === modelId)) throw Error('Choose an available model for this ACP agent.');
    const agent = await nativeAgent(providerId, modelId);
    if (!agent) throw Error('This ACP agent is not available on this Mac.');
    return acpNativeSessions(agent.file, agent.args, {...agent, cwd, cursor});
  }

  /** Continue in Aux (native-sessions): the chat takes up the CLI's own session `nativeId`, which it continues where it
   * was made (`cwd`; Pi's by its file) on the login that holds it, with the turns the chat already holds of it (`turns`,
   * native-history.mjs records, `sent` the messages they cover), so its next turn resumes, rewinds or forks it natively.
   * `copy`: its first turn forks the session (Copy), leaving the original as it was. Continuing again updates the record. */
  async function attachNative({providerId, chatId, nativeId, cwd, nativeFile, turns, sent, login, copy = false}) {
    const session = sessionFor(providerId, chatId);
    Object.assign(session, {cli: nativeId, native: true, nativeCwd: cwd, nativeFile, turns, sent, login, copy: copy || undefined});
    delete session.follow;
    await persistNative(session);
  }

  async function persistNative(session) {
    session.nativeUnsaved = true;
    if (!await saveSessions()) throw Error('Aux could not keep the continued session.');
    delete session.nativeUnsaved;
  }

  function followDigest(rows) {
    const hash = createHash('sha256');
    for (const row of rows) hash.update(JSON.stringify(row)).update('\n');
    return hash.digest('hex');
  }

  /** Prepare only the additional native records. The previous history remains authoritative until
   * the append succeeds. A restart can prove exactly which rows landed even if the source changed. */
  async function prepareNativeFollow({accountId, providerId, chatId, previous, at, rows, turns, sent, replace, cwd, nativeFile}) {
    const session = sessions.get(sessionKey(providerId, chatId));
    if (!session || session.cli !== previous.nativeId || (session.sent ?? 0) !== previous.sent ||
      (session.turns && session.turns !== previous.turns) || chats.get(chatId)?.active) return false;
    const follow = {accountId, providerId, chatId, at, count: rows.length, digest: followDigest(rows), turns, sent, replace, cwd, nativeFile};
    session.follow = follow;
    if (!await saveSessions()) throw Error('Aux could not keep the pending native turns.');
    return sessions.get(session.key) === session && session.follow === follow && !chats.get(chatId)?.active;
  }

  async function recoverNativeFollow(providerId, chatId, rows) {
    const session = sessions.get(sessionKey(providerId, chatId));
    if (chats.get(chatId)?.active) return false;
    if (!session?.cli || (!session.follow && !session.nativeUnsaved)) return true;
    const follow = session.follow;
    if (follow && rows.length >= follow.at + follow.count &&
      followDigest(rows.slice(follow.at, follow.at + follow.count)) === follow.digest) {
      const earlier = session.turns ?? [];
      Object.assign(session, {native: true, nativeCwd: follow.cwd, nativeFile: follow.nativeFile, sent: follow.sent,
        turns: [...(follow.replace ? earlier.slice(0, -1) : earlier), ...follow.turns]});
    }
    // A failed or edited append has no matching rows. Recompute its delta from the unchanged history.
    delete session.follow;
    await persistNative(session);
    return !chats.get(chatId)?.active;
  }

  /** The CLI session behind a chat on `providerId`, as Aux keeps it: its id, the folder it works in (a session Aux made in
   * the chat's private run folder works there), its file (Pi), the login and that login's folder, and the turns it holds. */
  function nativeOf(providerId, chatId) {
    const session = sessions.get(sessionKey(providerId, chatId));
    if (!session?.cli) return undefined;
    const login = session.login && session.login !== DEFAULT_LOGIN ? session.login : undefined;
    return {nativeId: session.cli, cwd: session.nativeCwd ?? path.join(runRoot(), session.key), ...session.nativeFile ? {nativeFile: session.nativeFile} : {},
      native: session.native === true, ...login ? {login, loginFolder: logins?.folderOf(login)} : {}, turns: session.turns ?? [], sent: session.sent ?? 0,
      ...isNamedCodex(providerId) ? {codexHome: codexLogins?.list(defaultCodexHome()).find(row => row.id === providerId)?.home} : {}};
  }

  /** The model of `providerId` a session made on `nativeModel` continues on: the same one, else the one whose id its id
   * names (`claude-sonnet-4-5` on `sonnet`), else the provider's first. */
  function matchModel(providerId, nativeModel) {
    const listed = specs(providerId).map(spec => spec.id);
    if (!nativeModel) return listed[0] ?? 'default';
    const wanted = String(nativeModel).toLowerCase();
    return listed.find(id => id.toLowerCase() === wanted)
      ?? listed.filter(id => wanted.includes(id.toLowerCase()) || id.toLowerCase().includes(wanted)).sort((a, b) => b.length - a.length)[0]
      ?? listed[0] ?? 'default';
  }

  return Object.freeze({
    owns, providerIds, quickModel,
    /** A selection of a custom agent that is no longer added: it can never run again, where a CLI not detected yet may. */
    isRemovedModel: (providerId, modelId) => !!local && entryFor(providerId)?.id === 'local' && local.isRemoved(modelId),
    async codexLogins({refresh: check = false} = {}) {
      const list = namedCodex(true);
      if (check) await Promise.all(list.filter(login => login.home).map(login => refresh({force: true, providerId: login.id})));
      else if (list.length) background();
      const activeProviderId = codexLogins?.last?.() ?? DEFAULT_CODEX_PROVIDER;
      return {
        defaultInUse: activeProviderId === DEFAULT_CODEX_PROVIDER,
        activeProviderId,
        rolloverEnabled: list.length > 0,
        logins: list.map(({id, name, login, home, mode}) => ({id, name, login, mode, inUse: activeProviderId === id,
          account: detection(id)?.account?.method, state: home ? detection(id)?.state ?? 'unchecked' : 'unavailable'})),
      };
    },
    addCodexLogin(name, home, options) {
      if (!codexLogins) throw Error('Codex connections aren’t available.');
      const id = codexLogins.add(name, home, defaultCodexHome(), options);
      const added = namedCodex(true).find(row => row.id === id);
      return {id, mode: added?.mode ?? options?.mode ?? (home ? 'isolated' : 'authOverlay')};
    },
    setCodexLoginMode(id, mode) {
      if (!isNamedCodex(id) || !codexLogins) throw Error('Choose a named Codex connection.');
      const updated = codexLogins.setMode(id, mode, defaultCodexHome());
      dropWarm();
      for (const notify of listeners.values()) try { notify(); } catch {}
      return {id, mode: updated.mode};
    },
    removeCodexLogin(id) {
      if (!isNamedCodex(id) || !codexLogins) throw Error('Choose a named Codex connection.');
      codexLogins.remove(id);
      if (snapshot) snapshot = {...snapshot, providers: snapshot.providers.filter(found => found.id !== id)};
      off.delete(id);
      save();
      for (const notify of listeners.values()) try { notify(); } catch {}
      return {removed: true};
    },
    watchStatus: listener => { statusListeners.add(listener); return () => statusListeners.delete(listener); },
    /** Notify active and warm CLI MCP sessions that the available tool list changed (e.g. MCP servers toggled/reloaded). */
    notifyToolsChanged(sessionId) {
      const notified = new Set();
      for (const activeTurn of turns.values()) {
        if (sessionId && activeTurn.sessionId !== sessionId) continue;
        for (const listener of activeTurn.toolListeners) {
          if (notified.has(listener)) continue;
          notified.add(listener);
          try { listener(); } catch {}
        }
      }
      for (const binding of bindings.values()) {
        if (sessionId && binding.sessionId !== sessionId) continue;
        if (notified.has(binding.changed)) continue;
        notified.add(binding.changed);
        try { binding.changed(); } catch {}
      }
    },
    dropWarm: sessionId => dropWarm(sessionId),
    poolStatus,
    recycleWarm,
    localAgentFor: modelId => local?.find(modelId),
    localAgents, foundLocalAgents, registryAgents: registryAgentsFound, checkLocalAgent, addLocalAgent, updateLocalAgent, nativeSessions,
    claudeLogins: claudeLoginsFound,
    /** Adds a Claude Code login: an empty folder of Aux's own, which the person then signs in. */
    async addClaudeLogin() {
      if (!logins) throw Error('Claude Code logins aren’t available.');
      logins.add();
      return claudeLoginsFound();
    },
    /** Aux stops using a login: its folder and sign-in stay, and its chats go on with the login new chats use. */
    async removeClaudeLogin(id) {
      if (!logins || id === DEFAULT_LOGIN) throw Error('Your own Claude Code login can’t be removed here.');
      logins.remove(id);
      loginStates.delete(id);
      return claudeLoginsFound();
    }, nativeAgent, attachNative, prepareNativeFollow, recoverNativeFollow, nativeOf, matchModel,
    pendingNativeFollows: () => [...sessions.values()].flatMap(({follow}) =>
      follow ? [{accountId: follow.accountId, providerId: follow.providerId, chatId: follow.chatId}] : []),
    /** Hand back (native-sessions): Aux lets go of the chat's session on `providerId` (its warm process goes); from then
     * on the tool's own turns there come back to the chat (Follow), and Aux forks the session rather than writing to it
     * while the tool holds it. */
    async release(providerId, chatId) {
      const session = sessions.get(sessionKey(providerId, chatId));
      dropWarm(chatId);
      if (!session?.cli || session.shared) return;
      session.shared = {chatId, providerId};
      await saveSessions();
    },
    /** The chats handed back to their tool: `{chatId, providerId, nativeId}`. */
    handedBack: () => [...sessions.values()].flatMap(session => session.shared && session.cli ? [{...session.shared, nativeId: session.cli}] : []),
    /** `check(providerId, nativeId)`: whether the session's own tool holds it now (native-sessions/catalog.mjs owner). */
    onNativeHeld(check) { nativeHeld = check; },
    /** Aux's Claude Code logins' folders and its Codex logins' homes, for the session readers. */
    loginHomes: () => ({claude: (logins?.list() ?? []).filter(login => login.folder), codex: namedCodex()}),
    /** Whether a turn of the chat is running now. */
    busy: sessionId => chats.get(sessionId)?.active === true,
    /** The Claude Code login that is the config folder `folder` (claude-logins.mjs adopt). */
    adoptClaudeLogin(folder) {
      if (!logins) throw Error('Claude Code logins aren’t available.');
      return logins.adopt(folder);
    },
    /** Disconnect (on) or Connect (off) a CLI provider in Aux; nothing is signed out. */
    setTurnedOff(id, turnedOff) {
      if (!owns(id) || off.has(id) === turnedOff) return {off: off.has(id)};
      if (turnedOff) off.add(id); else off.delete(id);
      if (!save()) {
        if (turnedOff) off.delete(id); else off.add(id);
        throw Error('Aux could not save the provider connection.');
      }
      for (const notify of listeners.values()) try { notify(); } catch {}
      return {off: turnedOff};
    },
    async removeLocalAgent(id) {
      if (local?.remove(id)) updateLocalDetection();
      return {agents: localAgents()};
    },
    /** Opens Terminal for a login command the person copied; Aux never runs it for them. */
    openTerminal: async () => ({opened: (await capture('/usr/bin/open', ['-a', 'Terminal'])).exitCode === 0}),
    /** One CLI found, versioned and its sign-in read again now, for setup while it installs or signs one in: its row, and
     * whether Aux can now run it where it couldn't before, or the other way round. */
    async check(providerId) {
      if (!owns(providerId)) throw Error('Unknown CLI provider.');
      const could = runnable(providerId);
      await refresh({force: true, providerId, light: true});
      return {row: rows()[providerId], changed: runnable(providerId) !== could};
    },
    refresh, status: async ({refresh: force = false, providerId} = {}) => {
      if (providerId && !owns(providerId)) throw Error('Unknown CLI provider.');
      await refresh({force, providerId, maxAge: settled() ? cacheMs : RECHECK_MS});
      // `checking`: a detection is still running, so a row may change soon.
      return {checkedAt: snapshot.checkedAt, checking: !!pending, rows: rows()};
    },
    inventoryKey: () => { background(); return key(); },
    decorateModels, decorateInventory, resolveModel, wrapRuntime, stream,
    isMcpPath: pathname => typeof pathname === 'string' && pathname.startsWith('/mcp/v1/'), handleMcp,
    /** Daemon start: where turns run, the MCP origin, the abrupt-exit cleanup and the saved
     * detection. Detection itself waits for the first read or IDLE_MS (see CACHE_MS). A CLI can't
     * read Aux's own folders, so its turn folders live outside them; `detectionFile` lives in them.
     * `launcherSandbox`: outside Full access the daemon's launcher runs a CLI under a sandbox profile (Aux's
     * native host), so a CLI's own sandbox can't start inside it; a Full access turn's has none (rpc.mjs `unconfined`). */
    start({runRoot = path.join(homedir(), 'Library/Caches/dev.aux.agent-cli'), mcpOrigin, version, launcherSandbox = false, localAgentsFile, sessionsFile: file, detectionFile: saved, registryFile, claudeLoginsFile, claudeLoginsRoot, codexLoginsFile, codexLoginsRoot} = {}) {
      config = {runRoot, mcpOrigin, version, launcherSandbox};
      keepHostRunsIn(runRoot); // SSH Projects: what earlier runs left on hosts is swept when each connects.
      if (localAgentsFile) local = createLocalAgents(localAgentsFile);
      if (claudeLoginsFile && claudeLoginsRoot) logins = createClaudeLogins(claudeLoginsFile, {root: claudeLoginsRoot});
      if (codexLoginsFile && codexLoginsRoot) codexLogins = createCodexLogins(codexLoginsFile, codexLoginsRoot);
      if (registryFile) registry = createAcpRegistry({file: registryFile, fetch, now, skip: new Set(PROVIDERS.flatMap(entry => entry.registry ?? []))});
      if (file) { sessionsFile = file; loadSessions(); }
      for (const name of runFoldersAtStart()) startFolders.add(name);
      if (saved) { detectionFile = saved; load(); }
      installExitCleanup();
      admitChildren(true);
      idle = setTimeout(background, IDLE_MS);
      idle.unref?.();
    },
    async setThreadOption({sessionId, provider, modelId, generation, optionId, value}) {
      const controls = runtimeControls.get(sessionId);
      if (off.has(provider) || !controls || controls.provider !== provider || controls.modelId !== modelId || controls.generation !== generation) {
        throw Object.assign(Error('This provider session changed. Open the model picker again.'), {code: 'CONFLICT'});
      }
      const runtime = await controls.set(optionId, value);
      if (runtimeControls.get(sessionId)?.generation === generation && controls.session) {
        const matches = row => row.modelId === modelId && row.owner === controls.owner;
        const options = controls.session.threadOptions ?? [], before = options.find(matches)?.values ?? [];
        const current = runtime.options.find(option => option.id === optionId);
        if (current) {
          const values = [...before.filter(choice => choice.id !== optionId), {id: optionId, value: current.value}];
          controls.session.threadOptions = [...options.filter(row => !matches(row)), {modelId, owner: controls.owner, values}];
          if (sessionsFile && !await saveSessions()) throw Error('The provider changed the option, but Aux could not save it for this chat.');
        }
      }
      return {...runtime, provider, modelId};
    },
    /** The saved-grants list (OC-24): every action a chat was allowed "for this chat", newest first, each with the
     * `access` it holds under. They last until Aux restarts; `revokeGrant` takes one back, or all of a chat's
     * without an id. */
    grants: () => [...chats].flatMap(([sessionId, state]) => [...state.always].map(([key, grant]) => ({sessionId, id: grantId(key), ...grant})))
      .sort((a, b) => b.at - a.at),
    revokeGrant(sessionId, id) {
      const always = chats.get(sessionId)?.always;
      if (!always) return {revoked: 0};
      const keys = [...always.keys()].filter(key => id === undefined || grantId(key) === id);
      for (const key of keys) always.delete(key);
      return {revoked: keys.length};
    },
    /** A chat closed (the daemon disposed its session): its warm CLI process goes, and what Aux kept for the chat. */
    closeChat(sessionId, keepGrants = false) {
      const chat = chats.get(sessionId);
      if (chat) { chat.turnSeq++; chat.active = false; }
      dropWarm(sessionId);
      if (!keepGrants) chats.delete(sessionId);
    },
    /** Chats deleted: every CLI's session of theirs and its run folder go (Grok's and Pi's transcripts live there), with
     * their warm processes and grants, in one save. */
    forgetChats(sessionIds) {
      for (const sessionId of sessionIds) {
        const chat = chats.get(sessionId);
        if (chat) { chat.turnSeq++; chat.active = false; }
        dropWarm(sessionId);
        chats.delete(sessionId);
        runtimeControls.delete(sessionId);
      }
      return forget(sessionIds.flatMap(chatKeys));
    },
    /** At start, the sessions read from the file and the run folders found whose chat is no longer any of `sessionIds`
     * (every chat of every account) go: chats deleted while Aux was not running, or before their sessions were removed, and
     * quick calls a crash left. A session or folder made since start is this run's and stays. Hashing runs in slices, off
     * the event loop's way. */
    async keepChats(sessionIds) {
      const live = new Set();
      for (let index = 0; index < sessionIds.length; index++) {
        for (const key of chatKeys(sessionIds[index])) live.add(key);
        if (index % 256 === 255) await new Promise(resolve => setImmediate(resolve));
      }
      const gone = [...new Set([...loadedKeys, ...startFolders])].filter(key => !live.has(key));
      loadedKeys.clear();
      startFolders.clear();
      return forget(gone);
    },
    /** Daemon shutdown: revoke every turn token and stop every CLI process group. Run folders stay for
     * their chats; the next start's `keepChats` takes those of chats that are gone. */
    async stop() {
      clearTimeout(idle);
      admitChildren(false);
      dropWarm();
      await stopAllOpenCodeServers();
      for (const turn of turns.values()) turn.controller.abort(Error('Aux is shutting down.'));
      turns.clear();
      await terminateAll();
      // The stopped turns record how they ended (a Stop keeps the session to go back to), then the last write lands.
      await Promise.race([Promise.allSettled(running), new Promise(resolve => setTimeout(resolve, STOP_RECORD_MS).unref?.())]);
      await saveSessions();
      sessionsFile = null;
      sessions.clear();
    },
    liveTurns: () => turns.size,
  });
}
