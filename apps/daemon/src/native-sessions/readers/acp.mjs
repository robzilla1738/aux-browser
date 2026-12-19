/** The ACP agents Aux runs (Gemini CLI, GitHub Copilot CLI, Kiro, Antigravity): their sessions are listed through the
 * agent's own `session/list` and read by replaying them through `session/load`, so nothing of
 * theirs on disk is parsed. A list or a read only initializes the agent: no prompt is sent and no session created.
 *
 * `acpRows` turns ACP `session/update`s into a transcript the way the live ACP parser (stream.mjs acpParser) reads them;
 * Grok Build's own session log is in this shape too (readers/grok.mjs). */
import {existsSync} from 'node:fs';
import {homedir} from 'node:os';
import path from 'node:path';
import {acpContentText, acpMessageText} from '../../provider-cli/acp-content.mjs';
import {LOOKUP_TOOLS, cliTodos} from '../../provider-cli/aux-daemon.mjs';
import {probe} from '../../provider-cli/rpc.mjs';
import {acpName, todosOf} from '../../provider-cli/stream.mjs';
import {createTranscript, millis} from '../rows.mjs';

const TOOLS = Object.freeze(['gemini', 'copilot', 'kiro', 'antigravity']);
const LABELS = Object.freeze({gemini: 'Gemini', copilot: 'GitHub Copilot', kiro: 'Kiro', antigravity: 'Antigravity'});
const PROVIDERS = Object.freeze({gemini: 'gemini-cli', copilot: 'copilot-cli', kiro: 'kiro-cli', antigravity: 'antigravity-cli'});
const RESUME = Object.freeze({gemini: id => ['gemini', '--resume', id], copilot: id => ['copilot', `--resume=${id}`],
  kiro: id => ['kiro-cli', 'chat', '--resume-id', id], antigravity: id => ['agy', '-r', id],
  fx: id => ['fx', 'session', 'resume', id]});
/** How long an agent has to page through its whole list, or to replay one session, before it is stopped: only so a
 * hung agent can't hold the import open. */
const LIST_MS = 120_000, READ_MS = 600_000;
/** A replay that has gone quiet this long stands in for a `session/load` answer that never comes (acp.mjs). */
const REPLAY_IDLE_MS = 2000;
/** A CLI's todo tools (aux-daemon.mjs TODO_TOOLS): their list is drawn as Aux's write_todos step. */
const TODO_TOOL = /^(?:TodoWrite|todowrite|todo_write|write_todos|update_plan)$/;

const object = value => value && typeof value === 'object' && !Array.isArray(value) ? value : undefined;
/** A content block as one of the person's: text, or a picture. */
const userBlock = block => block?.type === 'image' && typeof block.data === 'string' && block.data
  ? {type: 'image', data: block.data, mimeType: block.mimeType || 'image/png'} : {type: 'text', text: acpContentText(block)};
const textOf = blocks => blocks.map(block => block.text ?? '').join('');
/** The person's blocks with adjacent text joined and empty text dropped. */
const joined = blocks => blocks.reduce((out, block) => {
  if (block.type !== 'text') out.push(block);
  else if (block.text && out.at(-1)?.type === 'text') out.at(-1).text += block.text;
  else if (block.text) out.push({...block});
  return out;
}, []);

/**
 * ACP session updates as a transcript (createTranscript), fed one at a time with `push(update, at, options)`:
 * the person's messages (chunks or v2 whole messages, grouped by `messageId`), replies and thoughts, tool calls with
 * their result (an edit's diffs as `detail.changes`, a failed call as an error, the pictures it returned), plans as
 * Aux's write_todos step. A call is drawn once it ends, when its diffs and output are known.
 * `toolName(update)`: the call's name for its step (acpName); `agentOf(update)`: a sub-agent call's run (rows.mjs `result`).
 * `push` options: `steer` (said while a reply ran), `mark` (the tool's mark of the turn the message starts), `model`.
 */
export function acpRows({provider, model, cwd, toolName = acpName, agentOf = () => undefined} = {}) {
  const rows = createTranscript({provider, model, cwd});
  // Calls under way by id, and the ones drawn: an update after a call's end changes nothing.
  const calls = new Map(), drawn = new Set();
  let said = null, current = model, todos = '[]', plans = 0;

  const flushSaid = () => {
    if (!said) return;
    const {kind, blocks, at, options} = said;
    said = null;
    if (kind === 'user') {
      rows.user(joined(blocks), at, {steer: options.steer === true});
      // A turn keeps the mark of the message that started it; one said while it ran doesn't move it.
      if (options.steer !== true) rows.mark(options.mark);
    } else rows[kind](textOf(blocks), at, {model: current, apart: true});
  };
  /** Text of one kind, appended to the message under way or starting the next (a v2 whole message replaces). */
  function say(kind, blocks, id, at, options, replace = false) {
    if (said && (said.kind !== kind || (id && said.id && id !== said.id) || (kind === 'user' && options.mark !== undefined && said.options.mark !== options.mark))) flushSaid();
    if (!said) said = {kind, id, blocks: [], at, options};
    said.id ||= id;
    said.blocks = replace ? blocks : [...said.blocks, ...blocks];
  }
  const todoStep = (list, at) => {
    const updated = list.map((todo, index) => ({id: `todo-${index + 1}`, ...todo}));
    if (JSON.stringify(updated) === todos) return;
    todos = JSON.stringify(updated);
    const id = `plan_${++plans}`;
    rows.call(id, 'write_todos', {todos: updated, merge: false}, at, {model: current});
    rows.result(id, updated.length ? `Todo list updated:\n${updated.map(todo => `- [${todo.status}] ${todo.id}: ${todo.content}`).join('\n')}` : 'Todo list updated.', at);
  };
  /** A call drawn as its step, with its result once it has one. */
  function draw(id, at) {
    const {update, startedAt} = calls.get(id);
    calls.delete(id);
    drawn.add(id);
    const name = toolName(update), input = update.rawInput, finished = update.status === 'completed' || update.status === 'failed';
    if (LOOKUP_TOOLS.has(name)) return;
    if (TODO_TOOL.test(name)) { if (update.status !== 'failed') todoStep(cliTodos(name, input), at); return; }
    const content = Array.isArray(update.content) ? update.content : [];
    const changes = content.filter(part => part?.type === 'diff' && part.path).map(part => ({path: part.path, oldText: part.oldText ?? null, newText: part.newText ?? ''}));
    const paths = [...new Set((Array.isArray(update.locations) ? update.locations : []).map(location => location?.path).filter(Boolean))];
    rows.call(id, name, input, startedAt, {model: current, detail: {...changes.length ? {changes} : {}, ...paths.length ? {paths} : {}}});
    if (!finished) return;
    const words = content.filter(part => part?.type === 'content' && part.content?.type !== 'image').map(part => acpContentText(part.content)).join('');
    const images = content.flatMap(part => part?.type === 'content' && part.content?.type === 'image' ? [userBlock(part.content)] : []);
    const output = words || (update.rawOutput ?? '');
    rows.result(id, output, at, {isError: update.status === 'failed', images, agent: name === 'Task' ? agentOf(update) : undefined});
  }
  /** Calls still open are drawn before the person speaks again or the context restarts: their result never came. */
  const settle = at => { for (const id of [...calls.keys()]) draw(id, at); };

  function push(update, at, options = {}) {
    if (options.model) current = options.model;
    const kind = update?.sessionUpdate, id = typeof update?.messageId === 'string' ? update.messageId : undefined;
    switch (kind) {
      case 'user_message_chunk': case 'user_message': {
        const blocks = (kind === 'user_message' ? [].concat(update.content ?? []) : [update.content]).filter(Boolean).map(userBlock);
        if (said?.kind !== 'user') { flushSaid(); settle(at); }
        return say('user', blocks, id, at, options, kind === 'user_message');
      }
      case 'agent_message_chunk': case 'agent_thought_chunk':
        return say(kind === 'agent_message_chunk' ? 'text' : 'thinking', [{text: acpContentText(update.content)}], id, at, options);
      case 'agent_message': case 'agent_thought':
        return say(kind === 'agent_message' ? 'text' : 'thinking', [{text: acpMessageText(update.content)}], id, at, options, true);
      case 'tool_call': case 'tool_call_update': {
        if (typeof update.toolCallId !== 'string' || !update.toolCallId || drawn.has(update.toolCallId)) return;
        flushSaid();
        const call = calls.get(update.toolCallId) ?? {startedAt: at, update: {}};
        calls.set(update.toolCallId, call);
        for (const [key, value] of Object.entries(update)) if (value !== undefined && value !== null) call.update[key] = value;
        if (update.status === 'completed' || update.status === 'failed') draw(update.toolCallId, at);
        return;
      }
      case 'plan': flushSaid(); return todoStep(todosOf(update.entries), at);
      case 'plan_update': flushSaid(); return update.plan?.type === 'items' ? todoStep(todosOf(update.plan.entries), at) : undefined;
    }
  }
  return {
    push,
    /** Tokens the turn's replies used. */
    usage(counts) { flushSaid(); rows.usage(counts, {model: current}); },
    /** The agent compacted its context here (`summary`). */
    compaction(summary, at, options) { flushSaid(); settle(at); rows.compaction(summary, at, options); },
    done() { flushSaid(); settle(); return rows.done(); },
  };
}

/** Every update of one session (`session/update` params' `update`, in order) as its turns. */
export function acpTranscript(updates, options) {
  const rows = acpRows(options);
  for (const update of updates) rows.push(update);
  return rows.done();
}

/** `agent` (aux-daemon.mjs nativeAgent `{file, args, env, auth}`) started and initialized, then `work(peer,
 * capabilities)`; it is stopped after. The handshake is acp.mjs's (ACP v2 offered, v1 taken). */
function withAgent(agent, {cwd, timeoutMs, onNotification}, work) {
  return probe(agent.file, agent.args, {env: agent.env, cwd, timeoutMs, jsonrpc: true, strict: true, onNotification}, undefined, async peer => {
    const init = await peer.request('initialize', {protocolVersion: 2, clientCapabilities: {fs: {readTextFile: false, writeTextFile: false}, terminal: false},
      clientInfo: {name: 'aux', title: 'Aux', version: '1.0.0'}});
    if (init?.protocolVersion !== 1 && init?.protocolVersion !== 2) throw Error('The agent answered with an unsupported ACP version.');
    if (agent.auth && (init.authMethods ?? []).some(method => method?.id === agent.auth)) await peer.request('authenticate', {methodId: agent.auth});
    return work(peer, object(init.agentCapabilities) ?? {});
  });
}
/** A folder the agent can start in: the session's, while it still exists. */
const startIn = folder => folder && existsSync(folder) ? folder : homedir();
const inside = (root, folder) => !!root && !!folder && (folder === root || folder.startsWith(root.endsWith(path.sep) ? root : root + path.sep));

export default {
  tools: TOOLS, labels: LABELS, providers: PROVIDERS,
  /** Every session the agent keeps, all pages, any folder. `ctx.runRoot`: Aux's run folders, whose sessions are Aux's own. */
  async list(tool, agent, {runRoot} = {}) {
    return withAgent(agent, {cwd: homedir(), timeoutMs: LIST_MS}, async (peer, capabilities) => {
      if (!capabilities.sessionCapabilities?.list) return [];
      const entries = new Map(), cursors = new Set();
      for (let cursor; ;) {
        const page = await peer.request('session/list', cursor ? {cursor} : {});
        for (const row of Array.isArray(page?.sessions) ? page.sessions : []) {
          if (typeof row?.sessionId !== 'string' || !row.sessionId) continue;
          const cwd = typeof row.cwd === 'string' ? row.cwd : '', lastActive = millis(row.updatedAt);
          entries.set(row.sessionId, {nativeId: row.sessionId, ...typeof row.title === 'string' && row.title ? {title: row.title} : {}, cwd,
            created: lastActive, lastActive, turns: 0, ...inside(runRoot, cwd) ? {aux: true} : {}, sig: String(row.updatedAt ?? '')});
        }
        cursor = typeof page?.nextCursor === 'string' && page.nextCursor ? page.nextCursor : undefined;
        // An agent that hands the same cursor back would page forever.
        if (!cursor || cursors.has(cursor)) break;
        cursors.add(cursor);
      }
      return [...entries.values()];
    });
  },
  /** The whole session, as the agent replays it on `session/load` (or `session/resume`, where that is all it has);
   * `provider`: the Aux provider its replies are drawn as (any ACP agent's, a local one's too). */
  async read(tool, entry, agent, {provider = PROVIDERS[tool]} = {}) {
    const updates = [];
    let lastAt = 0;
    const onNotification = message => {
      if (message?.method === 'session/update' && message.params?.sessionId === entry.nativeId && object(message.params.update)) {
        updates.push(message.params.update);
        lastAt = Date.now();
      }
      return [];
    };
    await withAgent(agent, {cwd: startIn(entry.cwd), timeoutMs: READ_MS, onNotification}, async (peer, capabilities) => {
      const params = {sessionId: entry.nativeId, cwd: entry.cwd || homedir(), mcpServers: []};
      if (!capabilities.loadSession) {
        if (!capabilities.sessionCapabilities?.resume) throw Error('This ACP agent cannot load a saved session.');
        return peer.request('session/resume', params);
      }
      /* See THIRD_PARTY.md for applicable source credits. */
      let timer;
      const quiet = new Promise(resolve => { timer = setInterval(() => { if (lastAt && Date.now() - lastAt >= REPLAY_IDLE_MS) resolve(); }, 100); });
      try { await Promise.race([peer.request('session/load', params), quiet]); } finally { clearInterval(timer); }
    });
    return {turns: acpTranscript(updates, {provider, cwd: entry.cwd}), ...entry.cwd ? {cwd: entry.cwd} : {}};
  },
  resume(tool, entry) {
    return {argv: RESUME[tool](entry.nativeId), cwd: entry.cwd};
  },
};
