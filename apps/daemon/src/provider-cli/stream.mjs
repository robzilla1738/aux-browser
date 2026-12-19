/* See THIRD_PARTY.md for applicable source credits. */
import path from 'node:path';
import {codexChanges} from './approval.mjs';
import {acpContentText, acpMessageText} from './acp-content.mjs';
import {exitError, isoFromEpoch} from './turn.mjs';
import {auxToolOf} from './rpc.mjs';

const text = value => typeof value === 'string' ? value : '';
const object = value => value && typeof value === 'object' && !Array.isArray(value) ? value : undefined;
const contentText = content => typeof content === 'string' ? content
  : Array.isArray(content) ? content.map(part => text(part?.text)).join('') : '';
const percent = value => Math.min(100, Math.max(0, Math.round(value * 10) / 10));
const TODO_STATUSES = new Set(['pending', 'in_progress', 'completed', 'cancelled']);
/** A plan's entries as Aux todos: text and a known status, empty entries dropped. */
export const todosOf = (entries, {textKey = 'content'} = {}) => (Array.isArray(entries) ? entries : []).flatMap(entry => {
  const content = text(entry?.[textKey]).trim();
  if (!content) return [];
  const status = String(entry?.status ?? 'pending').replace(/^inProgress$/, 'in_progress');
  return [{content, status: TODO_STATUSES.has(status) ? status : 'pending'}];
});

function terminalGuard(parser) {
  let ended = false;
  const gate = events => {
    const out = [];
    for (const event of events) {
      if (ended) break;
      out.push(event);
      if (event.type === 'done' || event.type === 'error') ended = true;
    }
    return out;
  };
  return {
    ...parser,
    push: record => gate(parser.push(record)),
    finish: info => gate(ended ? [] : parser.finish(info)),
    get ended() { return ended; },
  };
}
// A subagent's own calls, by id: their names and inputs, in the order it made them.
const newAgent = (id, now, model) => ({id, model, tools: new Map(), text: '', startedAt: now()});
const agentActivity = agent => ({...(agent.model ? {model: agent.model} : {}), steps: agent.tools.size, startedAt: agent.startedAt});
/** A subagent's end carries the calls it made (`work`), so its row can say what it did, as a turn's work line does. */
const subagentEnd = (id, agent, output, isError, now) => ({type: 'tool', phase: 'end', id, output, isError,
  subagent: {...agentActivity(agent), work: [...agent.tools.values()], ...(agent.interrupted ? {interrupted: true} : {}), endedAt: now()}});
const childWriting = agent => {
  if (agent.latestAction === 'Writing') return [];
  agent.latestAction = 'Writing';
  return [{type: 'tool', phase: 'progress', id: agent.id, subagent: {...agentActivity(agent), latestAction: agent.latestAction}}];
};
const childTool = (agent, id, name, input) => {
  if (!id || agent.tools.has(id)) return [];
  agent.tools.set(id, {name, input});
  agent.latestAction = name;
  return [{type: 'tool', phase: 'progress', id: agent.id, subagent: {...agentActivity(agent), latestAction: name}}];
};

const CLAUDE_WINDOWS = Object.freeze({five_hour: {kind: 'session', label: 'Session'}, seven_day: {kind: 'weekly', label: 'Weekly'}});
// A priority "now" steer stops the turn it reaches; the stopped turn's result carries one of these.
const STEER_ABORTS = new Set(['aborted_streaming', 'aborted_tools']);

// Claude Code's subagent tool (Agent; Task before 2.1), and the wrapping of its report (ClaudeAdapterV2.ts).
const SUBAGENT_TOOLS = new Set(['Agent', 'Task']);
const TOOLS_USED = /^\s*<tools-used-before-summary>[^<]*<\/tools-used-before-summary>\s*/;
const HAND_BACK = /^\[Subagent hand-back\] The text below is the final report of a subagent [^\n]* The report follows:\n/;
const USAGE_TRAILER = /(?:^|\n)<usage>[^<]*<\/usage>\s*$/;
const AGENT_ID_TRAILER = /(?:^|\n)agentId: ([\w-]+) \(use SendMessage with to: '\1'[^\n]*\)\s*$/;
const reportText = content => typeof content === 'string' ? content : Array.isArray(content) ? content.map(part => text(part?.text)).filter(Boolean).join('\n') : '';
/** A subagent's report without what Claude Code wraps it in. */
export function subagentReport(content) {
  const unwrapped = reportText(content).replace(TOOLS_USED, '').replace(USAGE_TRAILER, '').replace(AGENT_ID_TRAILER, '');
  const report = unwrapped.replace(HAND_BACK, '');
  return report === unwrapped ? report : report.replace(/^ {2}/gm, '');
}
/** A background launch answers its call at once; the subagent reports later, in a task_notification. */
const launchedAsync = (record, block) => {
  const result = object(record.tool_use_result);
  return result?.isAsync === true || result?.status === 'async_launched' || reportText(block.content).replace(TOOLS_USED, '').startsWith('Async agent launched successfully.');
};
const addUsage = (sum, usage) => !object(usage) ? sum : !sum ? {...usage}
  : Object.fromEntries([...new Set([...Object.keys(sum), ...Object.keys(usage)])].map(key => [key, Number.isFinite(sum[key]) && Number.isFinite(usage[key]) ? sum[key] + usage[key] : usage[key] ?? sum[key]]));

function claudeRecords({suggestions = false, now = Date.now} = {}) {
  const streamed = new Set(), steers = new Set();
  // Root Agent calls → their subagent; a subagent's own calls → the root call they count toward; background tasks
  // still working → their call; open regular tools → their call ids.
  const agents = new Map(), owner = new Map(), pending = new Map(), openTools = new Set();
  let current, lastCall, lastModel, limited, signedOut, usage, cost, waking = false, awaiting = null;
  const rootOf = id => owner.get(id) ?? id;
  const subagentFrame = record => {
    const root = rootOf(record.parent_tool_use_id), agent = agents.get(root), message = object(record.message);
    if (!agent) return [];
    if (record.type === 'stream_event' && record.event?.delta?.type === 'text_delta') return childWriting(agent);
    if (record.type !== 'assistant' || !message) return [];
    const events = [];
    if (message.model) agent.model = message.model;
    for (const block of Array.isArray(message.content) ? message.content : []) {
      if (block?.type === 'tool_use') { owner.set(block.id, root); events.push(...childTool(agent, block.id, block.name, block.input)); }
      if (block?.type === 'text' && text(block.text).trim()) { agent.text = block.text; events.push(...childWriting(agent)); }
    }
    return events;
  };
  const end = (id, output, isError) => {
    const agent = agents.get(id);
    agents.delete(id);
    return subagentEnd(id, agent, output, isError, now);
  };
  return {
    // A steer, or more of the CLI's own work, means a held result was not the last.
    steered: uuid => { steers.add(uuid); awaiting = null; },
    pending: () => openTools.size > 0 || pending.size > 0 || agents.size > 0,
    push(record) {
      if (record.parent_tool_use_id != null && ['assistant', 'user', 'stream_event'].includes(record.type)) return subagentFrame(record);
      switch (record.type) {
        case 'system':
          if (record.subtype === 'init') {
            waking = false;
            awaiting = null;
            return record.session_id ? [{type: 'session', id: record.session_id}] : [];
          }
          // Claude Code retries an API error itself; the turn is not idle meanwhile.
          if (record.subtype === 'api_retry') return [{type: 'retry', attempt: Number(record.attempt) || 1, ...(Number.isFinite(record.max_retries) ? {maxAttempts: record.max_retries} : {}),
            ...(Number.isFinite(record.retry_delay_ms) ? {waitMs: record.retry_delay_ms} : {}), message: text(record.error).replaceAll('_', ' ') || 'API error'}];
          if (record.subtype === 'task_started' && record.task_type === 'local_agent' && record.tool_use_id && !owner.has(record.tool_use_id)) pending.set(record.task_id, record.tool_use_id);
          // A foreground subagent's report is its call's answer; a background one's (or one SendMessage resumed) wakes
          // Claude Code to react to it.
          if (record.subtype === 'task_notification' && pending.has(record.task_id)) {
            const call = pending.get(record.task_id), agent = agents.get(call);
            pending.delete(record.task_id);
            if (agent && !agent.background) return [];
            waking = true;
            if (agent) {
              agent.interrupted = record.status === 'stopped';
              return [end(call, text(record.summary), record.status === 'failed' || agent.interrupted)];
            }
          }
          return [];
        case 'prompt_suggestion': {
          const said = text(record.suggestion).trim(), done = suggestions && !steers.size && !waking ? awaiting : null;
          if (done) awaiting = null;
          return [...(said ? [{type: 'suggestion', text: said}] : []), ...(done ? [done] : [])];
        }
        case 'rate_limit_event': {
          const info = object(record.rate_limit_info) ?? {};
          if (info.status === 'rejected') limited = {resetAt: isoFromEpoch(info.resetsAt)};
          const window = CLAUDE_WINDOWS[info.rateLimitType];
          if (!window || typeof info.utilization !== 'number') return [];
          const resetsAt = isoFromEpoch(info.resetsAt);
          return [{type: 'limits', windows: [{id: info.rateLimitType, ...window, usedPercent: percent(info.utilization * 100), ...(resetsAt ? {resetsAt} : {})}]}];
        }
        case 'command_lifecycle':
          // A steer Claude has taken up is no longer waiting for a turn of its own.
          if (record.state !== 'queued') steers.delete(record.command_uuid);
          return [];
        case 'stream_event': {
          const event = object(record.event) ?? {};
          if (event.type === 'message_start') {
            awaiting = null;
            current = event.message?.id ?? '';
            if (event.message?.model) lastModel = event.message.model;
            lastCall = object(event.message?.usage) ?? lastCall;
            return [{type: 'break'}];
          }
          if (event.type === 'message_delta' && object(event.usage)) {
            lastCall = {...lastCall, ...event.usage};
            return [];
          }
          if (event.type !== 'content_block_delta') return [];
          streamed.add(current ?? '');
          if (event.delta?.type === 'text_delta') return [{type: 'text', delta: text(event.delta.text)}];
          if (event.delta?.type === 'thinking_delta') return [{type: 'reasoning', delta: text(event.delta.thinking)}];
          return [];
        }
        case 'assistant': {
          const message = object(record.message) ?? {};
          /* See THIRD_PARTY.md for applicable source credits. */
          if (typeof record.error === 'string' || record.is_api_error_message === true) {
            if (record.error === 'rate_limit') limited ??= {resetAt: isoFromEpoch(object(record.api_error_params)?.rate_limit_info?.resetsAt)};
            if (record.error === 'authentication_failed') signedOut = true;
            return [];
          }
          if (message.model) lastModel = message.model;
          if (object(message.usage)) {
            const output = message.id === current ? Math.max(lastCall?.output_tokens ?? 0, message.usage.output_tokens ?? 0) : message.usage.output_tokens;
            lastCall = {...message.usage, ...output !== undefined ? {output_tokens: output} : {}};
          }
          // Its uuid is where a later resume can stop (--resume-session-at; native-history.mjs): the turn's last one counts.
          const out = typeof record.uuid === 'string' && record.uuid ? [{type: 'native', id: record.uuid}] : [];
          for (const block of Array.isArray(message.content) ? message.content : []) {
            if (block?.type === 'text' && !streamed.has(message.id ?? '')) out.push({type: 'text', delta: text(block.text)});
            if (block?.type !== 'tool_use') continue;
            if (SUBAGENT_TOOLS.has(block.name)) agents.set(block.id, newAgent(block.id, now, typeof block.input?.model === 'string' ? block.input.model : undefined));
            else if (block.id) openTools.add(block.id);
            out.push({type: 'tool', phase: 'start', id: block.id, name: block.name, input: block.input, ...(agents.has(block.id) ? {subagent: agentActivity(agents.get(block.id))} : {})});
          }
          return out;
        }
        case 'user': {
          // The echo of a message Aux wrote (--replay-user-messages).
          if (record.isReplay) { steers.delete(record.uuid); return []; }
          const content = record.message?.content;
          return (Array.isArray(content) ? content : []).filter(block => block?.type === 'tool_result').flatMap(block => {
            const id = block.tool_use_id, agent = agents.get(id);
            openTools.delete(id);
            if (agent && !block.is_error && launchedAsync(record, block)) { agent.background = true; return []; }
            // A call that has answered leaves no task of its own running, unless it handed one on (SendMessage resumes one).
            if (typeof object(record.tool_use_result)?.resumedAgentId !== 'string') for (const [task, call] of pending) if (call === id) pending.delete(task);
            if (agent) return [end(id, subagentReport(block.content), block.is_error === true)];
            return [{type: 'tool', phase: 'end', id, output: contentText(block.content), isError: block.is_error === true}];
          });
        }
        case 'result': {
          if (STEER_ABORTS.has(record.terminal_reason)) { steers.clear(); return []; }
          if (record.is_error || (record.subtype && record.subtype !== 'success')) {
            const message = text(record.result) || text(record.error) || [].concat(record.errors ?? []).map(text).join(' ') || record.subtype || 'The provider reported an error.';
            const usage = limited || record.api_error_status === 429;
            if (signedOut) return [{type: 'error', code: 'auth', message, failure: {class: 'signed_out', retryable: false}}];
            return [{type: 'error', code: record.subtype ?? 'error', message, ...(usage ? {failure: {class: 'usage_limit', retryable: true, ...(limited?.resetAt ? {resetAt: limited.resetAt} : {})}} : {})}];
          }
          // The result is aggregate billable usage; only the last request describes its context.
          const size = record.modelUsage?.[lastModel]?.contextWindow;
          const used = lastCall && ['input_tokens', 'cache_read_input_tokens', 'cache_creation_input_tokens', 'output_tokens']
            .reduce((sum, key) => sum + (lastCall[key] ?? 0), 0);
          const context = Number.isSafeInteger(used) && used > 0 && Number.isSafeInteger(size) && size > 0
            ? [{type: 'context', used, size}] : [];
          // Each wake has a result of its own: the turn's usage is theirs together, its cost the session's so far.
          usage = addUsage(usage, record.usage);
          cost = record.total_cost_usd ?? cost;
          const done = {type: 'done', reason: 'end', usage, costUsd: cost};
          openTools.clear();
          if (pending.size || [...agents.values()].some(agent => agent.background)) return context;
          // A steer still queued, or a report still to react to, runs on: this result ends the turn only if nothing follows.
          if (!steers.size && !waking && !suggestions) return [...context, done];
          // What may still follow: its own next turn, or its suggestion. The process ending first ends the turn so.
          awaiting = done;
          return [...context, {type: 'settle', event: done}];
        }
      }
      return [];
    },
    finish: info => [awaiting ?? exitError(info, 'Claude Code ended without a result.')],
  };
}

export function claudeParser(options) { return terminalGuard(claudeRecords(options)); }

/** Cursor `agent -p --output-format stream-json --stream-partial-output`. Its records as cursor-agent 2026.10.22 writes them
 * (dist-package 8008.index.js): `thinking` deltas, and each tool call as its protobuf JSON, `{<kind>ToolCall: {args, result}}`,
 * where an MCP call's args name its server and tool (`providerIdentifier`, `toolName`) around the tool's own `args`. */
export function cursorParser() {
  let segment = '';
  return terminalGuard({
    push(record) {
      switch (record.type) {
        case 'system':
          return record.subtype === 'init' && record.session_id ? [{type: 'session', id: record.session_id}] : [];
        case 'thinking':
          return record.subtype === 'delta' && text(record.text) ? [{type: 'reasoning', delta: record.text}] : [];
        case 'assistant': {
          const chunk = contentText(record.message?.content);
          if (!chunk || chunk === segment) return []; // a complete restatement of the streamed segment
          if (segment && chunk.startsWith(segment)) { const delta = chunk.slice(segment.length); segment = chunk; return [{type: 'text', delta}]; }
          segment += chunk;
          return [{type: 'text', delta: chunk}];
        }
        case 'tool_call': {
          segment = '';
          const call = object(record.tool_call) ?? {};
          const [kind] = Object.keys(call);
          const detail = object(call[kind]) ?? {}, mcp = kind === 'mcpToolCall' && typeof detail.args?.toolName === 'string' ? detail.args : undefined;
          const name = mcp ? `${mcp.providerIdentifier || 'mcp'}.${mcp.toolName}` : detail.name ?? detail.toolName ?? kind?.replace(/ToolCall$/, '') ?? 'tool';
          if (record.subtype === 'started') return [{type: 'tool', phase: 'start', id: record.call_id, name, input: mcp ? mcp.args : detail.args}];
          if (record.subtype === 'completed') {
            const result = object(detail.result) ?? {};
            return [{type: 'tool', phase: 'end', id: record.call_id, name, output: result.success ?? result.error ?? detail.result, isError: !!result.error}];
          }
          return [];
        }
        case 'result':
          if (record.is_error || (record.subtype && record.subtype !== 'success'))
            return [{type: 'error', code: record.subtype ?? 'error', message: text(record.result) || 'Cursor reported an error.'}];
          return [{type: 'done', reason: 'end', usage: record.usage}];
      }
      return [];
    },
    finish: info => [exitError(info, 'Cursor ended without a result.')],
  });
}

/** Generic shapes for streams whose schema is not published (Grok streaming-json). */
function genericRecord(record) {
  const kind = text(record.type).toLowerCase();
  const payload = text(record.delta) || text(record.text) || (typeof record.content === 'string' ? record.content : '');
  if (/^(text|text_delta|delta|content_delta|message_delta|assistant_delta)$/.test(kind)) return payload ? [{type: 'text', delta: payload}] : [];
  if (/^(thinking|thinking_delta|reasoning|reasoning_delta)$/.test(kind)) return payload ? [{type: 'reasoning', delta: payload}] : [];
  if (/^(tool_call|tool_use|tool_start|tool_call_start)$/.test(kind)) return [{type: 'tool', phase: 'start', id: record.id ?? record.call_id, name: record.name ?? record.tool, input: record.input ?? record.arguments}];
  if (/^(tool_result|tool_end|tool_call_end|tool_call_result)$/.test(kind)) return [{type: 'tool', phase: 'end', id: record.id ?? record.call_id ?? record.tool_use_id, output: record.output ?? record.result, isError: record.is_error === true || record.isError === true}];
  if (/^(done|end|complete|completed|finish|finished|turn_end)$/.test(kind)) return [{type: 'done', reason: 'end', usage: record.usage}];
  if (kind === 'error') return [{type: 'error', code: 'error', message: text(record.message) || text(record.error?.message) || text(record.error) || 'The provider reported an error.'}];
  if (kind === 'session' && record.id) return [{type: 'session', id: record.id}];
  return [];
}

/** Grok Build `-p --output-format streaming-json --include-partial-messages`. Accepts the
 * Claude-compatible records Grok advertises compat aliases for, then generic shapes. */
export function grokParser() {
  const claude = claudeRecords();
  return terminalGuard({
    push: record => ['system', 'stream_event', 'assistant', 'user', 'result'].includes(record.type) ? claude.push(record) : genericRecord(record),
    finish: info => info.exitCode === 0 ? [{type: 'done', reason: 'end'}] : [exitError(info, 'Grok ended with an error.')],
  });
}

// Codex and Muse send deltas and then the item's authoritative text. Remember open items until completion
// so the common case sends no repeated text. A closed id retains no text and ignores a replayed completion.
function replyItems() {
  const items = new Map();
  const piece = (messageId, delta, replace = false) => ({type: 'text', delta, ...(messageId && {messageId}), ...(replace && {replace})});
  return {
    delta(id, value) {
      if (!text(value) || items.get(id) === null) return [];
      if (id) items.set(id, (items.get(id) ?? '') + value);
      return [piece(id, value)];
    },
    complete(id, value) {
      const previous = items.get(id);
      if (previous === null) return [];
      if (id) items.set(id, null);
      if (typeof value !== 'string' || value === (previous ?? '')) return [];
      if (previous && !value.startsWith(previous)) return [piece(id, value, true)];
      return [piece(id, value.slice(previous?.length ?? 0))];
    },
  };
}

const CODEX_LIMIT_CODES = new Set(['usageLimitExceeded', 'rateLimitExceeded']);
const SESSION_MINS = 5 * 60, WEEK_MINS = 7 * 24 * 60, MONTH_MINS = 30 * 24 * 60;
const codexErrorCode = info => typeof info === 'string' ? info : object(info) ? Object.keys(info)[0] : undefined;
const codexHttpStatus = info => object(info) ? Object.values(info)[0]?.httpStatusCode : undefined;
/* See THIRD_PARTY.md for applicable source credits. */
function codexWindows(snapshot = {}) {
  if (snapshot.limitId && snapshot.limitId !== 'codex') return [];
  const monthly = snapshot.planType === 'free' || snapshot.planType === 'go';
  return [['primary', snapshot.primary, monthly ? MONTH_MINS : SESSION_MINS], ['secondary', snapshot.secondary, WEEK_MINS]].flatMap(([id, window, fallback]) => {
    if (!window || !Number.isFinite(window.usedPercent)) return [];
    const minutes = typeof window.windowDurationMins === 'number' ? window.windowDurationMins : fallback;
    const kind = minutes >= MONTH_MINS ? 'monthly' : minutes >= WEEK_MINS ? 'weekly' : 'session';
    const resetsAt = isoFromEpoch(window.resetsAt);
    return [{id, kind, label: kind === 'session' ? 'Session' : kind === 'weekly' ? 'Weekly' : 'Monthly', usedPercent: percent(window.usedPercent), ...(resetsAt ? {resetsAt} : {})}];
  });
}

const CODEX_TOOL_ITEMS = new Set(['mcpToolCall', 'dynamicToolCall', 'commandExecution', 'fileChange', 'webSearch', 'imageGeneration']);
/** A Codex tool item as a call: the tool's name and what it was given. */
const codexCall = item => ({name: item.type === 'mcpToolCall' ? `${item.server}.${item.tool}` : item.tool ?? item.type,
  input: item.arguments ?? item.command ?? item.query ?? item.changes?.map(change => change.path)});
const TOKEN_FIELDS = ['inputTokens', 'cachedInputTokens', 'cacheWriteInputTokens', 'outputTokens'];
/** One Codex token breakdown less another, field by field (a missing count is none, a negative difference none). */
const tokenDifference = (from, less) => Object.fromEntries(TOKEN_FIELDS.map(field => {
  const count = value => Number.isFinite(value) && value > 0 ? value : 0;
  return [field, Math.max(0, count(from[field]) - count(less[field]))];
}));
/* See THIRD_PARTY.md for applicable source credits. */
export function codexParser({now = Date.now, goalActive = () => false} = {}) {
  let usage, baseline, snapshot, main, turnId, held = null, imageTurnDone = null, rounds = 1;
  // The tool items under way: a stopped turn with one still running is not between turns (rpc.mjs settleHost).
  const running = new Set();
  const replies = replyItems();
  // Each message's phase (`commentary` while it works, `final_answer` for the answer), named on its item/started only.
  const phases = new Map(), phased = (events, id) => phases.has(id) ? events.map(event => ({...event, phase: phases.get(id)})) : events;
  const images = new Set(), completedImages = new Set();
  // A subagent's thread → its step; a thread one of them started → the subagent it counts toward.
  const agents = new Map(), owner = new Map();
  const rootOf = thread => owner.get(thread) ?? thread;
  const subagentFrame = (message, thread) => {
    const item = object(message.params?.item), agent = agents.get(rootOf(thread));
    if (item?.type === 'subAgentActivity' && item.agentThreadId) owner.set(item.agentThreadId, rootOf(thread));
    if (!agent) return [];
    if (message.method === 'item/agentMessage/delta') return childWriting(agent);
    if (!item || !['item/started', 'item/completed'].includes(message.method)) return [];
    if (item.type === 'agentMessage' && text(item.text).trim()) agent.text = item.text;
    if (CODEX_TOOL_ITEMS.has(item.type)) {
      const {name, input} = codexCall(item);
      return childTool(agent, item.id, name, input);
    }
    return [];
  };
  // A spent allowance lifts when its window resets: the latest reset among the exhausted ones.
  const limitFailure = () => {
    const windows = codexWindows(snapshot), spent = windows.filter(window => window.usedPercent >= 100 && window.resetsAt);
    const resetAt = (spent.length ? spent : windows.filter(window => window.resetsAt)).map(window => window.resetsAt).sort().at(-1);
    return {class: 'usage_limit', retryable: true, ...(resetAt ? {resetAt} : {})};
  };
  const failed = (error = {}, code) => {
    const name = codexErrorCode(error.codexErrorInfo);
    const limit = CODEX_LIMIT_CODES.has(name) || codexHttpStatus(error.codexErrorInfo) === 429;
    return {type: 'error', code, message: text(error.additionalDetails).trim() || text(error.message) || 'Codex reported an error.', ...(limit ? {failure: limitFailure()} : {})};
  };
  return terminalGuard({
    thread: id => { main = id; },
    pending: () => running.size > 0 || agents.size > 0 || images.size > 0,
    push(message) {
      const params = object(message.params) ?? {}, thread = params.threadId ?? params.thread?.id;
      if (message.method === 'thread/started') main ??= thread;
      if (main && typeof thread === 'string' && thread !== main) return subagentFrame(message, thread);
      switch (message.method) {
        case 'thread/started': return thread ? [{type: 'session', id: thread}] : [];
        case 'thread/goal/updated':
        case 'thread/goal/cleared': {
          const goal = message.method === 'thread/goal/cleared' ? null : {status: text(params.goal?.status), objective: text(params.goal?.objective)};
          const released = !goalActive() && held ? [held] : [];
          if (released.length) held = null;
          return [{type: 'goal', goal}, ...released];
        }
        case 'turn/started':
          turnId = text(params.turn?.id) || turnId;
          if (!goalActive()) return [];
          held = null;
          return [{type: 'goal', round: ++rounds}];
        case 'thread/name/updated': return text(params.threadName).trim() ? [{type: 'title', title: params.threadName.trim()}] : [];
        case 'item/agentMessage/delta': return phased(replies.delta(params.itemId, params.delta), params.itemId);
        case 'item/plan/delta': return replies.delta(params.itemId, params.delta);
        case 'item/reasoning/textDelta':
        case 'item/reasoning/summaryTextDelta': return [{type: 'reasoning', delta: text(params.delta)}];
        case 'item/commandExecution/outputDelta': {
          const id = text(params.itemId || params.id), delta = text(params.delta);
          return id && delta ? [{type: 'tool', phase: 'progress', id, name: 'commandExecution', outputDelta: delta}] : [];
        }
        case 'item/mcpToolCall/progress': {
          const id = text(params.itemId || params.id), delta = text(params.delta) || (text(params.message) ? `${text(params.message)}\n` : '');
          return id && delta ? [{type: 'tool', phase: 'progress', id, outputDelta: delta}] : [];
        }
        // Codex's `total` spans the thread and `last` is its latest request. The turn used what `total` grew by across it
        // (from before its first request: that update's total less its `last`); only `last` measures the context now.
        case 'thread/tokenUsage/updated': {
          const reported = params.tokenUsage;
          const last = object(reported?.last), total = object(reported?.total);
          if (!last) return [];
          // Only this turn's requests count: an update for another turn (the totals a resumed thread reports for its
          // last one) neither starts the baseline nor adds to it.
          const ours = !params.turnId || params.turnId === turnId;
          if (ours && total) baseline ??= tokenDifference(total, last);
          if (ours) {
            const spent = total ? tokenDifference(total, baseline) : tokenDifference(last, {});
            usage = {input_tokens: spent.inputTokens - spent.cachedInputTokens - spent.cacheWriteInputTokens, cache_read_input_tokens: spent.cachedInputTokens,
              cache_creation_input_tokens: spent.cacheWriteInputTokens, output_tokens: spent.outputTokens};
          }
          const used = last.totalTokens ?? (last.inputTokens + last.outputTokens), size = reported.modelContextWindow;
          return Number.isSafeInteger(used) && used > 0 && Number.isSafeInteger(size) && size > 0 ? [{type: 'context', used, size}] : [];
        }
        case 'account/rateLimits/updated': {
          snapshot = object(params.rateLimits) ?? snapshot;
          const windows = codexWindows(snapshot);
          return windows.length ? [{type: 'limits', windows}] : [];
        }
        case 'turn/plan/updated': return [{type: 'todos', todos: todosOf(params.plan, {textKey: 'step'})}];
        case 'item/started':
        case 'item/completed': {
          const item = object(params.item) ?? {};
          if (item.type === 'agentMessage' || item.type === 'plan') {
            if (typeof item.phase === 'string' && item.phase) phases.set(item.id, item.phase);
            if (message.method === 'item/started') return [{type: 'break'}];
            const completed = phased(replies.complete(item.id, item.text), item.id);
            phases.delete(item.id);
            return completed;
          }
          if (item.type === 'imageGeneration' && typeof item.id === 'string') {
            if (completedImages.has(item.id)) return [];
            const prompt = text(item.revisedPrompt).slice(0, 8000);
            const started = images.has(item.id) ? [] : [{type: 'tool', phase: 'start', id: item.id, name: 'generate_image',
              input: {prompt}}];
            if (message.method === 'item/started') {
              images.add(item.id);
              return started;
            }
            images.delete(item.id);
            completedImages.add(item.id);
            const isError = item.status !== 'completed' || !!item.failure;
            const image = isError ? undefined : {thread, path: item.savedPath, inline: item.image?.result ?? item.result};
            const result = {type: 'tool', phase: 'end', id: item.id, name: 'generate_image', ...(prompt ? {input: {prompt}} : {}), image, isError,
              output: isError ? 'Codex did not complete the image.' : 'Codex generated an image.'};
            if (images.size || !imageTurnDone) return [...started, result];
            const done = imageTurnDone;
            imageTurnDone = null;
            if (!goalActive()) return [...started, result, done];
            held = done;
            return [...started, result, {type: 'settle', event: done}];
          }
          if (item.type === 'subAgentActivity') {
            if (item.kind === 'started' && message.method === 'item/started' && item.agentThreadId && !agents.has(item.agentThreadId)) {
              const agent = newAgent(item.id, now, item.model);
              agents.set(item.agentThreadId, agent);
              return [{type: 'tool', phase: 'start', id: item.id, name: 'subAgentActivity', subagent: agentActivity(agent), input: {description: text(item.agentPath).split('/').at(-1), agentPath: item.agentPath}}];
            }
            const agent = agents.get(item.agentThreadId);
            if (!agent || message.method !== 'item/completed' || !['completed', 'interrupted'].includes(item.kind)) return [];
            agents.delete(item.agentThreadId);
            agent.interrupted = item.kind === 'interrupted';
            return [subagentEnd(agent.id, agent, agent.text, agent.interrupted, now)];
          }
          if (!CODEX_TOOL_ITEMS.has(item.type)) return [];
          const {name, input} = codexCall(item);
          // A file change carries its diffs, which the step draws.
          const changes = item.type === 'fileChange' ? {changes: codexChanges(item.changes)} : {};
          if (message.method === 'item/started') { running.add(item.id); return [{type: 'tool', phase: 'start', id: item.id, name, input, ...changes}]; }
          running.delete(item.id);
          const command = item.type === 'commandExecution' && Number.isSafeInteger(item.exitCode) ? {exitCode: item.exitCode, cwd: item.cwd} : {};
          return [{type: 'tool', phase: 'end', id: item.id, name, output: item.result ?? item.aggregatedOutput ?? item.error, isError: item.status === 'failed' || !!item.error, ...changes, ...command}];
        }
        case 'error': {
          // Codex retries a dropped stream itself ("Reconnecting... 2/5"); the turn is not idle meanwhile.
          if (params.willRetry) {
            const [, attempt, maxAttempts] = /(\d+)\s*\/\s*(\d+)/.exec(text(params.error?.message)) ?? [];
            return [{type: 'retry', attempt: Number(attempt) || 1, ...(maxAttempts ? {maxAttempts: Number(maxAttempts)} : {}), message: text(params.error?.message) || 'Reconnecting'}];
          }
          return [failed(params.error, params.error?.codexErrorInfo ? 'codex' : 'error')];
        }
        case 'turn/completed': {
          const turn = object(params.turn) ?? {};
          if (turn.status === 'failed') return [{...failed(turn.error, 'failed'), message: text(turn.error?.message) || 'The Codex turn failed.'}];
          const done = {type: 'done', reason: turn.status === 'interrupted' ? 'cancelled' : 'end', ...(usage ? {usage} : {})};
          if (turn.status === 'completed' && images.size) {
            imageTurnDone = done;
            return [];
          }
          if (turn.status !== 'completed' || !goalActive()) return [done];
          held = done;
          return [{type: 'settle', event: done}];
        }
      }
      return [];
    },
    finish: info => [exitError(info, 'Codex ended before the turn completed.')],
  });
}

/* See THIRD_PARTY.md for applicable source credits. */
const MUSE_SUBAGENT_TOOL = /^subagent_/;
export function museParser({now = Date.now} = {}) {
  const kinds = new Map(), toolNames = new Map(), streamedThoughts = new Set(), opened = new Set(), replies = replyItems();
  // The turns this one started, the first ending it; each subagent's step by item, and by its child session.
  const turns = new Set(), agents = new Map(), children = new Map();
  let main;
  const parse = value => { try { return JSON.parse(value ?? '{}'); } catch { return value; } };
  const modelCalls = [];
  const usageOf = value => {
    const usage = object(value);
    if (!usage) return undefined;
    const cached = usage.cacheReadTokens ?? usage.cachedTokens;
    return {...Number.isFinite(usage.inputTokens) && {input_tokens: Math.max(0, usage.inputTokens - (cached ?? 0))},
      ...Number.isFinite(cached) && {cache_read_input_tokens: cached},
      ...Number.isFinite(usage.cacheWriteTokens) && {cache_creation_input_tokens: usage.cacheWriteTokens},
      ...Number.isFinite(usage.outputTokens) && {output_tokens: usage.outputTokens}};
  };
  const window = (value, id, kind, label) => {
    const entry = object(value);
    return entry && Number.isFinite(entry.usedPercent)
      ? [{id, kind, label, usedPercent: percent(entry.usedPercent), ...(Number.isFinite(entry.resetsAtMs) ? {resetsAt: isoFromEpoch(entry.resetsAtMs / 1000)} : {})}] : [];
  };
  const tool = item => item.kind === 'webSearch' ? 'web_search' : text(item.tool) || item.kind;
  const foreign = turnId => typeof turnId === 'string' && turns.size > 0 && !turns.has(turnId);
  /** A subagent's own item: its tools count as its steps, its last words are its report unless its result says. */
  const childItem = (agent, method, item) => {
    if (agent.ended || !['item/started', 'item/completed'].includes(method)) return [];
    if (item.kind === 'agentMessage') {
      if (text(item.text).trim()) agent.text = item.text;
      return childWriting(agent);
    }
    if (item.kind === 'toolCall' || item.kind === 'webSearch') return childTool(agent, item.itemId, tool(item), parse(item.args));
    return [];
  };
  /** The `subagent` item's revisions: its step opens once, and ends when its result is ready or it stops. */
  const subagent = item => {
    let agent = agents.get(item.itemId);
    const events = [];
    if (!agent) {
      agent = newAgent(item.itemId, now);
      agents.set(item.itemId, agent);
      events.push({type: 'tool', phase: 'start', id: item.itemId, name: 'Task', subagent: agentActivity(agent),
        input: {description: text(item.role) || text(item.objective), ...(text(item.objective) ? {prompt: item.objective} : {})}});
    }
    if (text(item.childSessionId)) children.set(item.childSessionId, agent);
    /* See THIRD_PARTY.md for applicable source credits. */
    const status = text(item.status) || 'inProgress', result = object(item.result);
    if (agent.ended || (status === 'inProgress' && item.controlStatus !== 'resultReady')) return events;
    agent.ended = true;
    agent.interrupted = ['cancelled', 'interrupted', 'stopped'].includes(status);
    const failed = !!result?.errorKind || !['inProgress', 'completed'].includes(status);
    const report = text(result?.text) || text(result?.summary) || agent.text || (failed ? text(item.failureReason) : '');
    return [...events, subagentEnd(item.itemId, agent, report, failed, now)];
  };
  return terminalGuard({
    pending: () => opened.size > 0 || [...agents.values()].some(agent => !agent.ended),
    push(message) {
      const params = object(message.params) ?? {};
      if (message.method === 'turn/started' && typeof params.turnId === 'string' && !children.has(params.turnId)) {
        main ??= params.turnId;
        turns.add(params.turnId);
      }
      if (message.method?.startsWith('item/') && message.method !== 'item/delta') {
        const item = object(params.item) ?? {};
        if (foreign(item.turnId)) {
          const agent = children.get(item.turnId);
          return agent ? childItem(agent, message.method, item) : [];
        }
        if (item.kind === 'subagent') return subagent(item);
        if (item.kind === 'toolCall' && MUSE_SUBAGENT_TOOL.test(text(item.tool))) return [];
      }
      switch (message.method) {
        case 'item/started': {
          const item = object(params.item) ?? {};
          kinds.set(item.itemId, item.kind);
          if (item.kind === 'agentMessage') return [{type: 'break'}];
          if (item.kind === 'toolCall' || item.kind === 'webSearch') {
            const name = tool(item);
            opened.add(item.itemId);
            toolNames.set(item.itemId, name);
            return [{type: 'tool', phase: 'start', id: item.itemId, name, input: parse(item.args)}];
          }
          return [];
        }
        case 'item/delta': {
          const kind = kinds.get(params.itemId), field = text(params.field) || 'text';
          if (kind === 'agentMessage' && field === 'text') return replies.delta(params.itemId, params.delta);
          if (kind === 'reasoning' && (field === 'text' || field.startsWith('summary.'))) { streamedThoughts.add(params.itemId); return [{type: 'reasoning', delta: text(params.delta)}]; }
          if ((kind === 'toolCall' || kind === 'webSearch' || opened.has(params.itemId)) && field !== 'args') {
            const delta = text(params.delta);
            if (delta) return [{type: 'tool', phase: 'progress', id: params.itemId, ...(toolNames.has(params.itemId) ? {name: toolNames.get(params.itemId)} : {}), outputDelta: delta}];
          }
          return [];
        }
        case 'item/completed': {
          const item = object(params.item) ?? {};
          kinds.delete(item.itemId);
          toolNames.delete(item.itemId);
          if (item.kind === 'agentMessage') return replies.complete(item.itemId, item.text);
          if (item.kind === 'reasoning') return !streamedThoughts.has(item.itemId) && text(item.text) ? [{type: 'reasoning', delta: item.text}] : [];
          if (item.kind === 'toolCall' || item.kind === 'webSearch') {
            // A call that waited on an approval can open and settle in one event.
            const start = opened.delete(item.itemId) ? [] : [{type: 'tool', phase: 'start', id: item.itemId, name: tool(item), input: parse(item.args)}];
            /* See THIRD_PARTY.md for applicable source credits. */
            const output = item.visibleOutput ?? item.result?.summary ?? item.text ?? (Array.isArray(item.summary) ? item.summary.join('\n') : undefined)
              ?? item.finalSummary ?? item.fallbackText ?? '';
            const failed = item.status !== 'completed', reason = failed ? text(item.failureReason).trim() : '', said = text(output);
            const shown = !reason ? output : said.replace(/^tool failed:\s*/i, '').trim() === reason ? reason
              : said.includes(reason) ? said : [reason, output].filter(Boolean).join('\n');
            return [...start, {type: 'tool', phase: 'end', id: item.itemId, name: tool(item), output: shown, isError: failed}];
          }
          return [];
        }
        case 'session/todoListChanged': return [{type: 'todos', todos: todosOf(params.items ?? params.todos, {textKey: 'content'}).length
          ? todosOf(params.items ?? params.todos, {textKey: 'content'}) : todosOf(params.items ?? params.todos, {textKey: 'text'})}];
        case 'session/tokenUsage':
          // A per-request duration, never the session's cumulative bill. Ignore subagent requests.
          if (params.turnId === main && Number.isFinite(params.durationMs)) modelCalls.push(params.durationMs);
          return [];
        case 'session/contextUsage': return Number.isFinite(params.usedTokens) && Number.isFinite(params.windowTokens) ? [{type: 'context', used: params.usedTokens, size: params.windowTokens}] : [];
        case 'session/nameChanged': return text(params.name) ? [{type: 'title', title: params.name}] : [];
        case 'turn/retryScheduled':
        case 'turn/modelRetryScheduled':
          return [{type: 'retry', attempt: Number(params.attempt) || 1, ...(Number.isFinite(params.delayMs) ? {waitMs: params.delayMs} : {}), message: text(params.reason) || 'Retrying'}];
        case 'usage/changed': {
          const windows = [...window(params.window, 'session', 'session', 'Session'), ...window(params.weekly, 'weekly', 'weekly', 'Weekly')];
          return windows.length ? [{type: 'limits', windows}] : [];
        }
        case 'turn/completed': {
          if (main && typeof params.turnId === 'string' && params.turnId !== main) return [];
          const usage = usageOf(params.usage);
          if (params.terminal === 'failed') {
            const error = object(params.error) ?? {};
            return [{type: 'error', code: 'failed', message: text(error.message) || text(params.reason) || 'The Muse turn failed.',
              ...(object(error.quota) ? {failure: {class: 'usage_limit', retryable: true}} : {})}];
          }
          return [{type: 'done', reason: params.terminal === 'cancelled' ? 'cancelled' : 'end', ...(usage ? {usage} : {}), ...modelCalls.length && {modelCalls}}];
        }
      }
      return [];
    },
    finish: info => [exitError(info, 'Muse ended before the turn completed.')],
  });
}

const OPENCODE_RETRY = 'opencode/retry';
/** An ACP tool update's file changes and the paths it names, for the tool card. */
function acpDetail(update) {
  const changes = (Array.isArray(update.content) ? update.content : []).filter(part => part?.type === 'diff' && part.path)
    .map(part => ({path: part.path, oldText: part.oldText ?? null, newText: part.newText ?? ''}));
  const paths = [...new Set((Array.isArray(update.locations) ? update.locations : []).map(location => location?.path).filter(Boolean))];
  return {...(changes.length ? {changes} : {}), ...(paths.length ? {paths} : {})};
}

/** An ACP tool call's name for the step. Its title reads well for the agent's own tools; one of Aux's MCP tools
 * goes by its own name, from its MCP metadata, the agent's machine name (`aux___repl`) or a title that is only that
 * name (Antigravity's "Run mcp_aux_webfetch"), and a tool lookup (ToolSearch) by its name too, so the daemon draws them
 * as Aux's (aux-daemon.mjs stepOf) and an agent's own check for one is known as Aux's (acp.mjs isAuxTool). */
const auxStep = text => typeof text === 'string' ? auxToolOf(text.trim().replace(/^Run\s+/, '')) : undefined;
export function acpName(update, fallback) {
  const mcp = Object.values(object(update._meta) ?? {}).map(object).find(meta => meta?.server === 'aux' && typeof meta.tool === 'string');
  if (mcp) return `aux.${mcp.tool}`;
  const aux = auxStep(update.name) ?? auxStep(update.title);
  if (aux) return `aux.${aux}`;
  if (typeof update.name === 'string' && /^(?:ToolSearch|search_tool|tool_search)$/.test(update.name)) return update.name;
  /* See THIRD_PARTY.md for applicable source credits. */
  if (typeof update.name === 'string' && /^(?:task|subagent)$/i.test(update.name)) return 'Task';
  // A shell call is Aux's bash step (`shell`, aux-daemon.mjs STEP_NAMES), whatever its title (Antigravity's and Gemini CLI's
  // are the command itself); never Aux's own `bash` tool, whose result it would take.
  if (acpShell(update)) return ACP_SHELL;
  return update.title ?? fallback ?? update.kind ?? 'tool';
}
/* See THIRD_PARTY.md for applicable source credits. */
const ACP_SHELL = 'shell';
const SHELL_TOOLS = new Set(['shell', 'bash', 'run_command', 'run_terminal_command', 'run_shell_command']);
const acpShell = update => update.kind === 'execute' || [update.name, update.title].some(name => SHELL_TOOLS.has(name));
/** A shell call's command: its input's (`command`, Antigravity's `CommandLine`, `cmd`), else its title, which Antigravity and
 * Gemini CLI (which sends no input) make the command itself. */
const acpCommand = (input, title) => [object(input)?.command, object(input)?.CommandLine, object(input)?.cmd]
  .map(value => Array.isArray(value) ? value.join(' ') : value).find(value => typeof value === 'string' && value) ?? (typeof title === 'string' ? title : undefined);
/* See THIRD_PARTY.md for applicable source credits. */
const RUN_FOLDER_KEYS = ['workdir', 'cwd', 'Cwd', 'working_directory', 'workingDirectory'];
const COMMAND_FOLDER_KEYS = [...RUN_FOLDER_KEYS, 'dir_path', 'directory'];
/* See THIRD_PARTY.md for applicable source credits. */
export function acpRunFolder(input, base, command = false) {
  const given = (command ? COMMAND_FOLDER_KEYS : RUN_FOLDER_KEYS).map(key => object(input)?.[key]).find(value => typeof value === 'string' && value);
  if (!given) return base;
  return path.isAbsolute(given) || !path.isAbsolute(base ?? '') ? given : path.resolve(base, given);
}
/** OpenCode 2.x's tool rawOutput: `{metadata}` alone, with none of the output. */
const acpMetadataOnly = output => !!object(output) && Object.keys(output).length > 0 && Object.keys(output).every(key => key === 'metadata');
const outputSize = output => typeof output === 'string' ? output.length : output === undefined ? 0 : JSON.stringify(output).length;
/* See THIRD_PARTY.md for applicable source credits. */
const OUTPUT_KEYS = ['output', 'stdout', 'output_for_prompt', 'content', 'Content', 'text', 'result', 'error'];
const bytes = value => Array.isArray(value) && value.length > 0 && value.every(byte => Number.isInteger(byte) && byte >= 0 && byte < 256);
function acpOutputText(output, depth = 0) {
  if (typeof output === 'string') return output;
  if (bytes(output)) return Buffer.from(output).toString('utf8');
  if (depth > 1 || !object(output)) return undefined;
  for (const key of OUTPUT_KEYS) {
    const found = acpOutputText(output[key], depth + 1);
    if (found) return found;
  }
  return undefined;
}
/* See THIRD_PARTY.md for applicable source credits. */
const acpExitCode = output => [object(object(output)?.metadata)?.exit, object(output)?.exitCode, object(output)?.exit_code].find(Number.isSafeInteger);
/* See THIRD_PARTY.md for applicable source credits. */
const acpNoInput = input => !object(input) || Object.keys(input).every(key => RUN_FOLDER_KEYS.includes(key));

/** Non-final ACP tool_call_update output text from content blocks (text/terminal) or rawOutput. */
function acpUpdateOutput(update) {
  const parts = Array.isArray(update.content) ? update.content : [];
  const words = parts.map(part => {
    if (!part || typeof part !== 'object' || part.type === 'diff') return '';
    if (typeof part.text === 'string') return part.text;
    if (typeof part.output === 'string') return part.output;
    if (typeof part.content?.text === 'string') return part.content.text;
    return contentText(part.content);
  }).join('');
  const raw = acpMetadataOnly(update.rawOutput) ? undefined : acpOutputText(update.rawOutput);
  return raw && raw.length > words.length ? raw : words;
}

// OpenCode marks a child (subagent) session's updates it streams into the parent's with this (packages/cli/src/acp/child.ts).
const ACP_CHILD = 'opencode/child-session';

/** Agent Client Protocol `session/update` notifications. The driver feeds the session/prompt
 * result in as `aux/prompt-result`; its stopReason ends the turn. A child session's updates are its subagent's and
 * stay out of the reply. `woken`: a turn the agent started on its own (acp.mjs), which no prompt result ends: it ends
 * once it has been quiet a while with no tool running. `pending()`: a tool still runs (a background shell). */
export function acpParser({now = Date.now, woken = false} = {}) {
  const open = new Map();
  const end = (update, status) => {
    const started = open.get(update.toolCallId) ?? {};
    open.delete(update.toolCallId);
    // What the tool gave back: the fuller of its rawOutput, as text where it holds some, and its content's text (a
    // subagent's, its text). OpenCode 2.x's rawOutput holds only its metadata (the exit code, whether it cut the output),
    // which is no output at all.
    const words = contentText((update.content ?? []).map(part => part?.content));
    const raw = acpMetadataOnly(update.rawOutput) ? undefined : update.rawOutput, rawText = acpOutputText(raw);
    const fuller = rawText ?? raw;
    const output = raw === undefined || (started.agent && words) || outputSize(words) >= outputSize(fuller) ? words : fuller;
    const exitCode = acpExitCode(update.rawOutput);
    const folder = acpRunFolder(update.rawInput, started.folder, (update.kind ?? started.kind) === 'execute');
    const event = {type: 'tool', phase: 'end', id: update.toolCallId, name: started.name ?? acpName(update), output, isError: status === 'failed', ...acpDetail({...started, ...update}),
      ...(folder ? {cwd: folder} : {}), ...(exitCode === undefined ? {} : {exitCode})};
    return started.agent ? {...subagentEnd(update.toolCallId, started.agent, output, status === 'failed', now), ...event} : event;
  };
  const prompted = message => {
    if (message.method !== 'aux/prompt-result') return [];
    const reason = message.result?.stopReason;
    if (reason === 'refusal') return [{type: 'error', code: 'refusal', message: 'The agent declined this request.'}];
    // Grok Build gives the turn's usage in its result's `_meta.usage` (its `_meta` counts alone are the last model call's).
    const usage = message.result?.usage ?? object(object(message.result?._meta)?.usage);
    return [{type: 'done', reason: reason === 'cancelled' ? 'cancelled' : 'end', ...(usage ? {usage} : {})}];
  };
  const message = (update, type, replace = false) => {
    const delta = replace ? acpMessageText(update.content) : acpContentText(update.content);
    if (!delta && (!replace || !Array.isArray(update.content))) return [];
    const messageId = typeof update.messageId === 'string' && update.messageId ? update.messageId : null;
    return [{type, delta, messageId, ...(replace ? {replace} : {})}];
  };
  const updated = update => {
    // Projected ACP child updates identify their session and its parent session, but not the
    // spawning tool call. Two simultaneous tasks cannot be attributed by arrival order.
    if (object(update._meta)?.[ACP_CHILD]) return [];
    const finished = update.status === 'completed' || update.status === 'failed';
    switch (update.sessionUpdate) {
      case 'agent_message_chunk': return message(update, 'text');
      case 'agent_message': return message(update, 'text', true);
      case 'agent_thought_chunk': return message(update, 'reasoning');
      case 'agent_thought': return message(update, 'reasoning', true);
      case 'tool_call': {
        const name = acpName(update);
        const agent = name === 'Task' ? newAgent(update.toolCallId, now) : undefined;
        /* See THIRD_PARTY.md for applicable source credits. */
        const pending = update.status === 'pending' || acpNoInput(update.rawInput);
        open.set(update.toolCallId, {name, title: update.title, kind: update.kind, content: update.content, locations: update.locations, agent, input: update.rawInput, pending,
          folder: acpRunFolder(update.rawInput, undefined, update.kind === 'execute')});
        const command = name === ACP_SHELL ? acpCommand(update.rawInput, update.title) : undefined;
        const start = {type: 'tool', phase: 'start', id: update.toolCallId, name, input: update.rawInput, ...(command ? {command} : {}), ...(pending ? {pending} : {}),
          ...(agent ? {subagent: agentActivity(agent)} : {}), ...acpDetail(update)};
        return finished ? [start, end(update, update.status)] : [start];
      }
      case 'tool_call_update': {
        const started = open.get(update.toolCallId);
        if (started && (update.content || update.locations)) Object.assign(started, {...(update.content ? {content: update.content} : {}), ...(update.locations ? {locations: update.locations} : {})});
        if (started && update.kind) started.kind = update.kind;
        if (started && update.rawInput) Object.assign(started, {input: update.rawInput, folder: acpRunFolder(update.rawInput, started.folder, started.kind === 'execute')});
        // The input a pending call starts running with is its final one, given again or not; a call with none yet has its
        // input once one comes.
        const settled = started?.pending && ((update.status && update.status !== 'pending') || !acpNoInput(update.rawInput));
        if (settled) started.pending = false;
        const command = started?.name === ACP_SHELL ? acpCommand(started.input, started.title) : undefined;
        if (!finished && started) {
          const explicitDelta = typeof update.delta === 'string' ? update.delta
            : typeof object(update._meta)?.outputDelta === 'string' ? update._meta.outputDelta : '';
          let outputDelta, output;
          if (explicitDelta) {
            outputDelta = explicitDelta;
            started.streamedOutput = (started.streamedOutput ?? '') + explicitDelta;
          } else if (update.content !== undefined || update.rawOutput !== undefined) {
            const full = acpUpdateOutput(update), prev = started.streamedOutput ?? '';
            if (full && full !== prev) {
              if (full.startsWith(prev)) outputDelta = full.slice(prev.length);
              else output = full;
              started.streamedOutput = full;
            }
          }
          const detail = acpDetail(update);
          if (update.rawInput || settled || outputDelta || output !== undefined || detail.changes?.length) {
            return [{type: 'tool', phase: 'progress', id: update.toolCallId, name: started.name,
              ...(update.rawInput || settled ? {input: started.input} : {}),
              ...(command ? {command} : {}),
              ...(started.agent ? {subagent: agentActivity(started.agent)} : {}),
              ...detail,
              ...(outputDelta ? {outputDelta} : output !== undefined ? {output} : {})}];
          }
          return [];
        }
        return finished && started ? [end(update, update.status)] : [];
      }
      case 'plan': return [{type: 'todos', todos: todosOf(update.entries)}];
      case 'plan_update': return update.plan?.type === 'items' ? [{type: 'todos', todos: todosOf(update.plan.entries)}] : [];
      case 'usage_update':
        if (!Number.isFinite(update.used) || !Number.isFinite(update.size)) return [];
        return [{type: 'context', used: update.used, size: update.size}];
      case 'session_info_update': {
        const out = typeof update.title === 'string' && update.title.trim() ? [{type: 'title', title: update.title.trim()}] : [];
        // OpenCode reports its own retries here: {attempt, nextRetryAt, error}, or null once it goes on.
        const meta = object(update._meta);
        if (meta && Object.hasOwn(meta, OPENCODE_RETRY)) {
          const retry = object(meta[OPENCODE_RETRY]);
          const at = Date.parse(retry?.nextRetryAt ?? '');
          out.push(retry ? {type: 'retry', attempt: Number(retry.attempt) || 1, ...(Number.isFinite(at) ? {waitMs: Math.max(0, at - now())} : {}),
            message: text(retry.error?.message) || text(retry.error) || 'Retrying'} : {type: 'retry', cleared: true});
        }
        return out;
      }
    }
    return [];
  };
  return terminalGuard({
    pending: () => open.size > 0,
    push(message) {
      if (message.method !== 'session/update') return prompted(message);
      const events = updated(object(message.params?.update) ?? {});
      return woken && !open.size ? [...events, {type: 'settle', event: {type: 'done', reason: 'end'}}] : events;
    },
    finish: info => [exitError(info, 'The agent ended before the turn completed.')],
  });
}

/* See THIRD_PARTY.md for applicable source credits. */
export function piParser() {
  let usage, ended = false, active = false, failure;
  const openTools = new Set(), streamedOutputs = new Map();
  const add = used => {
    const sum = (key, value) => Number.isFinite(value) && value >= 0 ? (usage?.[key] ?? 0) + value : usage?.[key];
    usage = {input_tokens: sum('input_tokens', used.input), output_tokens: sum('output_tokens', used.output), cache_read_input_tokens: sum('cache_read_input_tokens', used.cacheRead),
      cache_creation_input_tokens: sum('cache_creation_input_tokens', used.cacheWrite)};
  };
  const end = aborted => !aborted && failure ? failure : {type: 'done', reason: aborted ? 'cancelled' : 'end', ...(usage ? {usage} : {})};
  // After agent_end, an end Pi may still take back.
  const again = () => ended ? [{type: 'settle', event: end(false)}] : [];
  const busy = [{type: 'busy'}];
  return terminalGuard({
    pending: () => active || openTools.size > 0,
    push(record) {
      switch (record.type) {
        case 'agent_start': ended = false; active = true; failure = undefined; return busy;
        case 'compaction_start':
        case 'auto_compaction_start': active = true; return busy;
        case 'compaction_end':
        case 'auto_compaction_end': active = record.willRetry === true; return record.willRetry === true ? busy : again();
        case 'message_start': return record.message?.role === 'assistant' ? [{type: 'break'}] : [];
        case 'message_update': {
          const event = object(record.assistantMessageEvent) ?? {};
          if (event.type === 'text_delta') return [{type: 'text', delta: text(event.delta)}];
          if (event.type === 'thinking_delta') return [{type: 'reasoning', delta: text(event.delta)}];
          return [];
        }
        case 'message_end': {
          const message = object(record.message) ?? {};
          if (message.role !== 'assistant') return [];
          const used = object(message.usage);
          if (used) add(used);
          if (message.stopReason === 'error') failure = {type: 'error', code: 'provider', message: text(message.errorMessage) || 'Pi reported a model error.'};
          return [];
        }
        case 'tool_execution_start': if (record.toolCallId) openTools.add(record.toolCallId); return [{type: 'tool', phase: 'start', id: record.toolCallId, name: record.toolName, input: record.args}];
        case 'tool_execution_update': {
          const id = record.toolCallId;
          if (!id) return [];
          const partial = object(record.partialResult), details = object(partial?.details);
          let outputDelta, output;
          if (typeof details?.outputDelta === 'string' && details.outputDelta) {
            outputDelta = details.outputDelta;
            streamedOutputs.set(id, (streamedOutputs.get(id) ?? '') + outputDelta);
          } else {
            const full = typeof details?.output === 'string' ? details.output : contentText(partial?.content);
            const prev = streamedOutputs.get(id) ?? '';
            if (full && full !== prev) {
              if (full.startsWith(prev)) outputDelta = full.slice(prev.length);
              else output = full;
              streamedOutputs.set(id, full);
            }
          }
          if (!outputDelta && output === undefined && record.args === undefined) return [];
          return [{type: 'tool', phase: 'progress', id, ...(record.toolName ? {name: record.toolName} : {}),
            ...(record.args !== undefined ? {input: record.args} : {}),
            ...(outputDelta ? {outputDelta} : output !== undefined ? {output} : {})}];
        }
        case 'tool_execution_end': openTools.delete(record.toolCallId); streamedOutputs.delete(record.toolCallId); return [{type: 'tool', phase: 'end', id: record.toolCallId, name: record.toolName, output: record.result, isError: record.isError === true}];
        case 'auto_retry_start':
          active = true;
          failure = undefined;
          return [{type: 'retry', attempt: Number(record.attempt) || 1, ...(Number.isFinite(record.maxAttempts) ? {maxAttempts: record.maxAttempts} : {}),
            ...(Number.isFinite(record.delayMs) ? {waitMs: record.delayMs} : {}), message: text(record.errorMessage) || 'Retrying'}];
        case 'auto_retry_end':
          active = false;
          if (record.success === false) failure = {type: 'error', code: 'provider', message: text(record.finalError) || failure?.message || 'Pi could not get a reply.'};
          return [{type: 'retry', cleared: true}, ...again()];
        case 'response':
          return record.success === false ? [{type: 'error', code: record.command ?? 'error', message: text(record.error) || 'Pi refused the request.'}] : [];
        case 'agent_end':
          ended = true;
          active = record.willRetry === true;
          return record.aborted === true ? [end(true)] : record.willRetry === true ? busy : again();
        case 'agent_settled':
          active = false;
          return [end(record.aborted === true)];
      }
      return [];
    },
    finish: info => [failure ?? exitError(info, 'Pi ended before the turn completed.')],
  });
}

/** Sourcegraph Amp CLI (`amp --execute --stream-json --stream-json-thinking`): JSONL events mirroring
 * system/init, assistant (content blocks + usage), user (tool_result), and result. */
function ampParser() {
  let done = false;
  const seenText = new Map(), seenTools = new Set();
  const finish = info => {
    if (done) return [];
    done = true;
    return [exitError(info, 'Amp ended before completing the turn.')];
  };
  return Object.freeze({
    push(record) {
      if (done || !record || typeof record !== 'object') return [];
      const events = [];
      if (record.type === 'system' && record.subtype === 'init') {
        if (typeof record.session_id === 'string' && record.session_id) events.push({type: 'session', id: record.session_id});
        return events;
      }
      if (record.type === 'assistant') {
        const msg = record.message && typeof record.message === 'object' ? record.message : record;
        const msgId = msg.id ?? 'msg';
        const content = Array.isArray(msg.content) ? msg.content : [];
        let textBuf = '', thinkBuf = '';
        for (const block of content) {
          if (!block || typeof block !== 'object') continue;
          if (block.type === 'text' && typeof block.text === 'string') textBuf += block.text;
          else if (block.type === 'thinking' && typeof block.thinking === 'string') thinkBuf += block.thinking;
          else if (block.type === 'tool_use' && block.id && !seenTools.has(block.id)) {
            seenTools.add(block.id);
            events.push({type: 'tool', phase: 'start', id: String(block.id), name: String(block.name ?? 'tool'), input: block.input ?? {}});
          }
        }
        const prevThink = seenText.get(`${msgId}:think`) ?? '';
        if (thinkBuf.length > prevThink.length) {
          events.push({type: 'reasoning', delta: thinkBuf.startsWith(prevThink) ? thinkBuf.slice(prevThink.length) : thinkBuf});
          seenText.set(`${msgId}:think`, thinkBuf);
        }
        const prevText = seenText.get(`${msgId}:text`) ?? '';
        if (textBuf.length > prevText.length) {
          events.push({type: 'text', delta: textBuf.startsWith(prevText) ? textBuf.slice(prevText.length) : textBuf});
          seenText.set(`${msgId}:text`, textBuf);
        }
        const u = msg.usage;
        if (u && typeof u === 'object') {
          events.push({
            type: 'usage',
            input: Number(u.input_tokens ?? 0),
            output: Number(u.output_tokens ?? 0),
            cacheRead: Number(u.cache_read_input_tokens ?? 0),
            cacheWrite: Number(u.cache_creation_input_tokens ?? 0),
          });
        }
        return events;
      }
      if (record.type === 'user') {
        const msg = record.message && typeof record.message === 'object' ? record.message : record;
        const content = Array.isArray(msg.content) ? msg.content : [];
        for (const block of content) {
          if (block?.type === 'tool_result' && block.tool_use_id) {
            const output = typeof block.content === 'string' ? block.content : contentText(block.content);
            events.push({type: 'tool', phase: 'end', id: String(block.tool_use_id), output, isError: block.is_error === true});
          }
        }
        return events;
      }
      if (record.type === 'result') {
        done = true;
        if (typeof record.session_id === 'string' && record.session_id) events.push({type: 'session', id: record.session_id});
        if (record.is_error || record.subtype === 'error') {
          events.push({type: 'error', code: 'amp', message: text(record.error) || text(record.result) || 'Amp failed.'});
        } else {
          if (typeof record.result === 'string' && record.result && !seenText.size) events.push({type: 'text', delta: record.result});
          const u = record.usage;
          events.push({
            type: 'done',
            reason: 'end',
            ...(u ? {
              input: Number(u.input_tokens ?? 0),
              output: Number(u.output_tokens ?? 0),
              cacheRead: Number(u.cache_read_input_tokens ?? 0),
              cacheWrite: Number(u.cache_creation_input_tokens ?? 0),
            } : {}),
          });
        }
        return events;
      }
      return events;
    },
    finish,
  });
}

const AIDER_TOKENS_RE = /Tokens:\s*([\d.]+)([kKmM]?)\s+sent(?:,\s*([\d.]+)([kKmM]?)\s+cache\s+\w+)*,\s*([\d.]+)([kKmM]?)\s+received(?:\.\s*Cost:\s*\$([\d.]+))?/i;
const parseCompactNum = (num, suffix = '') => {
  const n = Number(num);
  if (!Number.isFinite(n)) return 0;
  const mult = suffix.toLowerCase() === 'm' ? 1_000_000 : suffix.toLowerCase() === 'k' ? 1000 : 1;
  return Math.round(n * mult);
};

/** Aider CLI plain-text line stream parser: streams text lines and extracts token/cost summary footers. */
function aiderParser() {
  let done = false, sawAny = false;
  let lastUsage = null;
  return Object.freeze({
    push() { return []; },
    pushLine(line) {
      if (done) return [];
      const m = AIDER_TOKENS_RE.exec(line);
      if (m) {
        lastUsage = {
          input: parseCompactNum(m[1], m[2]),
          output: parseCompactNum(m[5], m[6]),
          ...(m[7] !== undefined ? {cost: Number(m[7])} : {}),
        };
        return [{type: 'usage', ...lastUsage}];
      }
      // Skip Aider startup banner noise lines.
      if (/^(?:Aider v\d|Main model:|Weak model:|Git repo:|Repo-map:|Model:|Added .+ to the chat|Warning:)/i.test(line.trim())) return [];
      sawAny = true;
      return [{type: 'text', delta: `${line}\n`}];
    },
    finish(info) {
      if (done) return [];
      done = true;
      if (info.exitCode === 0) return [{type: 'done', reason: 'end', ...(lastUsage ?? {})}];
      return [exitError(info, sawAny ? 'Aider exited with an error.' : 'Aider failed to start. Check your model/API key configuration.')];
    },
  });
}

export const PARSERS = Object.freeze({
  'claude-stream-json': claudeParser, 'cursor-stream-json': cursorParser,
  'grok-streaming-json': grokParser, 'codex-app-server': codexParser, acp: acpParser, 'muse-msp': museParser, 'pi-rpc': piParser,
  'amp-stream-json': ampParser, 'aider-cli': aiderParser,
});
