/* See THIRD_PARTY.md for applicable source credits. */
import {outputText, stepOf, workCall} from '../provider-cli/aux-daemon.mjs';

const ZERO_COST = Object.freeze({input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0});
const count = value => Number.isFinite(value) && value > 0 ? Math.trunc(value) : 0;
/** A usage record in pi-ai's shape from any tool's token counts. */
export function usageOf({input, output, cacheRead, cacheWrite, total} = {}) {
  const usage = {input: count(input), output: count(output), cacheRead: count(cacheRead), cacheWrite: count(cacheWrite)};
  return {...usage, totalTokens: count(total) || usage.input + usage.output + usage.cacheRead + usage.cacheWrite, cost: {...ZERO_COST}};
}
const addUsage = (a, b) => usageOf({input: a.input + b.input, output: a.output + b.output, cacheRead: a.cacheRead + b.cacheRead, cacheWrite: a.cacheWrite + b.cacheWrite});

/** A time in ms from a number (s or ms) or a date string; `fallback` when there is none. */
export function millis(value, fallback = 0) {
  if (typeof value === 'number' && Number.isFinite(value)) return value < 1e12 ? Math.round(value * 1000) : Math.round(value);
  if (typeof value === 'string' && value) {
    const parsed = /^\d+(?:\.\d+)?$/.test(value) ? millis(Number(value)) : Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return fallback;
}

/** What Aux told the CLI ahead of the person's words (its instructions, a declined call's note: acp.mjs, drivers.mjs,
 * muse.mjs, cursor-sdk.mjs; and mid-chat model-switch handoff preambles: handoff.mjs), which is Aux's, not the
 * person's: a session Aux ran reads back with the person's words alone. */
const AUX_LEAD = /^(?:\s*<aux-instructions>[\s\S]*?<\/aux-instructions>)+\s*/;
const AUX_HANDOFF_HEAD = /^(?:Conversation so far|Since your last reply in this chat)(?: \(\d+ of \d+ (?:earlier messages|messages since then); read the others with the read_chat_history tool by their numbers\))?:\n\n/;
const AUX_HANDOFF_TAIL = '\n\nReply to the latest message:\n\n';
function personText(text) {
  let clean = text.replace(AUX_LEAD, '');
  if (AUX_HANDOFF_HEAD.test(clean)) {
    const marker = clean.lastIndexOf(AUX_HANDOFF_TAIL);
    if (marker >= 0) clean = clean.slice(marker + AUX_HANDOFF_TAIL.length);
  }
  return clean;
}
/** Content blocks of a person's message: text and images (base64 `data` with its `mimeType`). */
const userContent = content => (typeof content === 'string' ? [{type: 'text', text: content}] : Array.isArray(content) ? content : [])
  .flatMap(part => part?.type === 'text' && typeof part.text === 'string' ? (text => text ? [{type: 'text', text}] : [])(personText(part.text))
    : part?.type === 'image' && typeof part.data === 'string' && part.data ? [{type: 'image', data: part.data, mimeType: part.mimeType || 'image/png'}] : []);

/**
 * `provider`: the Aux provider id the chat runs on (`claude-code`, `openai-codex` …); `model`: the native model id,
 * when a reply names none of its own; `cwd`: the folder a tool step's paths are relative to.
 */
export function createTranscript({provider, model, cwd} = {}) {
  const turns = [];
  let turn = null, reply = null, last = 0, open = new Map();
  const time = at => (last = Math.max(Number.isFinite(at) && at > 0 ? Math.round(at) : last, last + 1));
  const push = row => { if (!turn) startTurn(row.timestamp); turn.rows.push(row); return row; };
  function startTurn(at) {
    turn = {mark: undefined, at: at ?? last, rows: []};
    turns.push(turn);
  }
  /** The reply under way, opened on the first block after the person's message or a tool result. */
  function current(at, replyModel) {
    if (!reply) reply = push({role: 'assistant', content: [], api: 'aux-provider-cli', provider, model: replyModel || model || 'default',
      usage: usageOf(), stopReason: 'stop', timestamp: time(at)});
    else if (replyModel && reply.model === (model || 'default')) reply.model = replyModel;
    return reply;
  }
  /** Ends the reply: a call no result answered gets one saying so, so every call has its result (convert.ts repair). */
  function endReply() {
    if (!reply) return;
    reply = null;
    for (const [id, step] of open) {
      if (step.answered) continue;
      push({role: 'toolResult', toolCallId: id, toolName: step.name, content: [{type: 'text', text: 'No result was recorded.'}], details: cwd ? {cwd} : {}, isError: true, timestamp: time()});
    }
    open = new Map();
  }
  const api = {
    /** The person's message: a new turn. `steer`: said while the reply ran, so it stays in the turn. */
    user(content, at, {steer = false} = {}) {
      const blocks = userContent(content);
      if (!blocks.length) return;
      endReply();
      if (!steer) startTurn(at);
      push({role: 'user', content: blocks, timestamp: time(at)});
    },
    /** Reply text; streamed pieces join, `apart` starts a block of its own (a whole message of an ACP agent's). */
    text(text, at, {model: replyModel, apart = false} = {}) {
      if (typeof text !== 'string' || !text) return;
      const message = current(at, replyModel), previous = message.content.at(-1);
      if (previous?.type === 'text' && !apart) previous.text += text;
      else message.content.push({type: 'text', text});
    },
    /** Readable thinking; one with only a signature (Claude Code) is a closed "Thought". */
    thinking(text, at, {model: replyModel, signature} = {}) {
      const readable = typeof text === 'string' && text.trim() !== '';
      if (!readable && !signature) return;
      const message = current(at, replyModel), previous = message.content.at(-1);
      if (readable && previous?.type === 'thinking' && !previous.redacted) previous.thinking += text;
      else message.content.push(readable ? {type: 'thinking', thinking: text} : {type: 'thinking', thinking: '', redacted: true});
    },
    /** A tool call, drawn as Aux's step for it; `detail` is stepOf's (a Codex file change's diffs, an ACP edit's). */
    call(id, name, input, at, {model: replyModel, detail} = {}) {
      if (typeof id !== 'string' || !id || open.has(`cli_${id}`)) return;
      const step = stepOf(String(name ?? 'tool'), input, detail), toolCallId = `cli_${id}`;
      const message = current(at, replyModel);
      message.content.push({type: 'toolCall', id: toolCallId, name: step.name, arguments: step.args});
      message.stopReason = 'toolUse';
      open.set(toolCallId, {name: step.name, raw: String(name ?? 'tool'), input, answered: false});
    },
    /** A call's result: its whole output. `images`: pictures it returned; `agent`: a sub-agent's run (CliAgentActivity
     * less `work`, which is taken from its `calls`, `[name, input]` pairs). */
    result(id, output, at, {isError = false, images = [], agent} = {}) {
      const toolCallId = `cli_${id}`, step = open.get(toolCallId);
      if (!step || step.answered) return;
      reply = null;
      step.answered = true;
      const text = outputText(output, Infinity);
      const content = [...(text ? [{type: 'text', text}] : []), ...userContent(images)];
      const cliAgent = agent && {startedAt: agent.startedAt ?? last, steps: agent.calls?.length ?? 0, provider, ...agent.model ? {model: {provider, modelId: agent.model}} : {},
        ...agent.endedAt ? {endedAt: agent.endedAt} : {}, ...agent.interrupted ? {interrupted: true} : {},
        work: (agent.calls ?? []).map(([callName, callInput]) => workCall(callName, callInput))};
      push({role: 'toolResult', toolCallId, toolName: step.name, content: content.length ? content : [{type: 'text', text: ''}],
        details: {...cwd ? {cwd} : {}, ...cliAgent ? {cliAgent} : {}}, isError: isError === true, timestamp: time(at)});
      if ([...open.values()].every(each => each.answered)) open = new Map();
    },
    /** Tokens a reply used, added to the reply under way (or the last one of the turn). */
    usage(counts, {model: replyModel} = {}) {
      const target = reply ?? turn?.rows.findLast(row => row.role === 'assistant');
      if (!target) return;
      target.usage = addUsage(target.usage, usageOf(counts));
      if (replyModel && target.model === (model || 'default')) target.model = replyModel;
    },
    /** The tool compacted its context here: Aux's context starts again from this summary, as the tool's did. */
    compaction(summary, at, {tokensBefore} = {}) {
      endReply();
      startTurn(at);
      push({role: 'compaction', summary: String(summary ?? ''), timestamp: time(at), ...Number.isFinite(tokensBefore) ? {tokensBefore} : {}, native: true});
    },
    /** The tool's own mark of the turn under way (the latest one given wins). */
    mark(value) { if (turn && value !== undefined && value !== null && value !== '') turn.mark = String(value); },
    /** A reply that ended with an error, as the tool recorded it. */
    failed(message, at) {
      const target = current(at);
      target.stopReason = 'error';
      target.errorMessage = String(message ?? 'The tool reported an error.');
      endReply();
    },
    /** A reply the person stopped, as a stopped live turn ends (not replayed to the model, convert.ts). */
    stopped(at) {
      current(at).stopReason = 'aborted';
      endReply();
    },
    /** The summary of a branch the tool left (Pi's tree): context from here on, as Aux's own branch summaries are. */
    branchSummary(summary, at) {
      if (typeof summary !== 'string' || !summary) return;
      endReply();
      startTurn(at);
      push({role: 'branch-summary', summary, timestamp: time(at)});
    },
    endReply,
    /** The turns, each with its rows; empty turns go. */
    done() {
      endReply();
      return turns.filter(each => each.rows.length);
    },
  };
  return api;
}

/** Every row of `turns`, in order. */
export const rowsOf = turns => turns.flatMap(turn => turn.rows);
