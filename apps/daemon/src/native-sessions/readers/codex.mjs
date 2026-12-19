import {readdir, readFile, realpath} from 'node:fs/promises';
import path from 'node:path';
import {eachJsonLine, foldOn, holdersOf, keptWhileUsed, linesOf, othersOf, parseJson, readJson, rowsOf, statOf, tablesOf, using, whileUnchanged} from '../files.mjs';
import {createTranscript, millis} from '../rows.mjs';

const PROVIDER = 'openai-codex', STATE_DB = 'state_5.sqlite', HISTORY_DB = 'thread_history_1.sqlite';

const tilde = (file, home) => file === home ? '~' : file.startsWith(home + path.sep) ? `~${file.slice(home.length)}` : file;
const inside = (root, file) => !!root && typeof file === 'string' && (file === root || file.startsWith(root + path.sep));

/** Codex's own default home, each Aux login with a home of its own (one that overlays ~/.codex shares its sessions and is
 * that store), and every other `~/.codex*` folder that holds a state database (a named CODEX_HOME). */
async function stores({home, auxLogins}) {
  const found = [], seen = new Set();
  const add = async (root, extra) => {
    if (!await statOf(path.join(root, STATE_DB))) return;
    const real = await realpath(root).catch(() => root);
    if (seen.has(real)) return;
    seen.add(real);
    found.push({id: `codex:${tilde(root, home)}`, root, ...extra});
  };
  await add(path.join(home, '.codex'), {});
  for (const login of auxLogins?.codex ?? [])
    if (login?.home && login.mode !== 'authOverlay') await add(login.home, {login: login.name || tilde(login.home, home), loginId: login.id, env: {CODEX_HOME: login.home}});
  for (const name of (await readdir(home).catch(() => [])).filter(each => each.startsWith('.codex') && each !== '.codex').sort()) {
    const root = path.join(home, name);
    await add(root, {login: tilde(root, home), env: {CODEX_HOME: root}});
  }
  return found;
}

const COLUMNS = ['id', 'rollout_path', 'created_at', 'updated_at', 'created_at_ms', 'updated_at_ms', 'source', 'originator', 'cwd', 'title', 'name',
  'first_user_message', 'git_branch', 'model', 'attached_thread_parent_id'];

/** Names the person gave threads in Codex's own index (the latest wins), read again once Codex has written to it. */
const sessionNames = root => whileUnchanged(path.join(root, 'session_index.jsonl'), async file => {
  const records = linesOf(await readFile(file, 'utf8').catch(() => ''));
  return new Map(records.filter(record => typeof record.id === 'string' && record.thread_name).map(record => [record.id, String(record.thread_name)]));
});
/** How many prompts the composer's history holds per thread, read again once Codex has written to it. */
const typedCounts = root => whileUnchanged(path.join(root, 'history.jsonl'), async file => {
  const typed = new Map();
  for (const record of linesOf(await readFile(file, 'utf8').catch(() => '')))
    if (typeof record.session_id === 'string') typed.set(record.session_id, (typed.get(record.session_id) ?? 0) + 1);
  return typed;
});

/** The person's prompts per thread: Codex's parsed history (`userMessage` items, a covering partial index; the literal
 * keeps SQLite on it) for the threads it has projected, the composer's prompt history for the rest. Codex's databases
 * are read on connections kept open while lists follow one another (a write by Codex lists its home again). */
async function promptCounts(root) {
  const typed = await typedCounts(root);
  const parsed = await using(path.join(root, HISTORY_DB), async database => {
    const tables = tablesOf(database);
    if (!tables.has('thread_items') || !tables.has('thread_history_projection_state')) return undefined;
    return {projected: new Set((await rowsOf(database.prepare('SELECT thread_id FROM thread_history_projection_state'))).map(row => row.thread_id)),
      counts: new Map((await rowsOf(database.prepare("SELECT thread_id, count(*) AS n FROM thread_items WHERE item_type = 'userMessage' GROUP BY thread_id"))).map(row => [row.thread_id, row.n]))};
  });
  return id => parsed?.projected.has(id) ? parsed.counts.get(id) ?? 0 : typed.get(id) ?? 0;
}

/** Every thread of the home, archived too. A sub-agent (a spawned thread, or a side chat attached to its thread) is read
 * as part of its parent; Codex's own reviewers (a sub-agent with no parent, as its guardian) are not the person's. */
async function list(store, ctx) {
  const [named, turnsOf] = await Promise.all([sessionNames(store.root), promptCounts(store.root)]);
  const rows = await using(path.join(store.root, STATE_DB), async database => {
    const present = new Set(database.prepare('PRAGMA table_info(threads)').all().map(column => column.name));
    return present.has('id') ? rowsOf(database.prepare(`SELECT ${COLUMNS.map(column => present.has(column) ? column : `NULL AS ${column}`).join(', ')} FROM threads`)) : [];
  }) ?? [];
  return rows.flatMap(row => {
    const subagent = row.source?.startsWith('{') ? parseJson(row.source)?.subagent : undefined;
    const parentId = subagent?.thread_spawn?.parent_thread_id ?? row.attached_thread_parent_id ?? undefined;
    if (subagent && !parentId) return [];
    const lastActive = row.updated_at_ms ?? millis(row.updated_at);
    return [{nativeId: row.id, title: row.name || named.get(row.id) || row.title || undefined, firstPrompt: row.first_user_message || undefined, cwd: row.cwd,
      ...(row.git_branch ? {branch: row.git_branch} : {}), created: row.created_at_ms ?? millis(row.created_at), lastActive, turns: turnsOf(row.id),
      ...(row.model ? {model: row.model} : {}), ...(parentId ? {parentId} : {}),
      ...(/^aux(?:-|$)/.test(row.originator ?? '') || inside(ctx?.runRoot, row.cwd) ? {aux: true} : {}),
      path: row.rollout_path, sig: `${lastActive}:${row.rollout_path}`, ...(row.originator ? {data: {originator: row.originator}} : {})}];
  });
}

const watch = store => [STATE_DB, `${STATE_DB}-wal`, 'session_index.jsonl'].map(name => path.join(store.root, name));

/** The rollout as it is now: Codex compresses a closed one in place (`.jsonl.zst`) and moves an archived one, while the
 * state database keeps the name it was written under. */
async function rolloutOf(file, root) {
  if (typeof file !== 'string' || !file) return undefined;
  const plain = file.replace(/\.zst$/, ''), archived = path.join(root, 'archived_sessions', path.basename(plain));
  for (const each of [plain, `${plain}.zst`, archived, `${archived}.zst`]) if (await statOf(each)) return each;
  return undefined;
}

const rolloutPathOf = (root, id) => using(path.join(root, STATE_DB), database => database.prepare('SELECT rollout_path FROM threads WHERE id = ?').get(id)?.rollout_path);

/** Completed items that are not a step: the person's and Codex's messages, reasoning and plans come as response items. */
const UNDRAWN_ITEMS = new Set(['UserMessage', 'AgentMessage', 'Reasoning', 'Plan', 'ContextCompaction']);
const KEEP_MS = 60_000;

/** A rollout's head: the thread a fork was cut from (`history_base`) and where a sub-agent's own history starts after its
 * copy of its parent's (`subagent_history_start_ordinal`, the records before it are never replayed). */
const headOf = (record, index) => index === 0 && record.type === 'session_meta'
  ? {base: record.payload?.history_base, from: Number.isFinite(record.payload?.subagent_history_start_ordinal) ? record.payload.subagent_history_start_ordinal : -Infinity} : undefined;
const ordinalOf = (record, index) => Number.isFinite(record.ordinal) ? record.ordinal : index;

/** A rollout's records as a read takes them (`[ordinal, record]`), and its head, without what no read looks at: a
 * sub-agent's copy of its parent's history, encrypted reasoning, a compaction's replacement history, the totals beside a
 * request's own token count, the body of an item that is not a step, the session's instructions, and a code cell's script
 * and output (a cell is drawn from the items it ran). `cells`: the calls that are code cells, by call id. */
const ROLLOUT = {
  init: () => ({head: undefined, records: [], cells: new Set()}),
  each(rollout, record, index) {
    const payload = record.payload;
    rollout.head ??= headOf(record, index);
    if (index === 0 && record.type === 'session_meta') record.payload = {};
    else if (payload && typeof payload === 'object') {
      if (record.type === 'token_usage_record') record.payload = {usage: payload.usage};
      else if (record.type === 'compacted') delete payload.replacement_history;
      else if (record.type === 'event_msg' && payload.type === 'token_count') record.payload = {type: payload.type, info: {last_token_usage: payload.info?.last_token_usage}};
      else if (record.type === 'event_msg' && payload.type === 'item_completed' && UNDRAWN_ITEMS.has(payload.item?.type)) payload.item = {type: payload.item.type};
      else if (record.type === 'response_item' && payload.type === 'reasoning') delete payload.encrypted_content;
      else if (record.type === 'response_item' && /^(?:function|custom_tool)_call$/.test(payload.type) && payload.call_id) {
        const cell = codeCell(callOf(payload));
        rollout.cells[cell ? 'add' : 'delete'](payload.call_id);
        if (cell && payload.name === 'exec') payload.input = '';
      } else if (record.type === 'response_item' && /^(?:function|custom_tool)_call_output$/.test(payload.type) && rollout.cells.has(payload.call_id)) delete payload.output;
    }
    const ordinal = ordinalOf(record, index);
    if (ordinal >= (rollout.head?.from ?? -Infinity)) rollout.records.push([ordinal, record]);
  },
};
/** Rollouts and sub-agent runs as last read, read on from there while a thread is followed. */
const rollouts = keptWhileUsed(KEEP_MS), agents = keptWhileUsed(KEEP_MS);
/** `fold` of a rollout: a plain one read on from its last read (held in `folds`), a compressed one (closed, written anew)
 * read whole. */
async function foldOf(folds, file, fold) {
  if (!file.endsWith('.zst')) return (await foldOn(folds, file, fold)).value;
  const value = fold.init();
  await eachJsonLine(file, (record, index) => { fold.each(value, record, index); });
  return value;
}

/** Each record of a thread's own history, in order: a fork's base (`history_base`, the records of the thread it was cut
 * from) first; a sub-agent's copy of its parent's history (before `subagent_history_start_ordinal`) left out. */
async function replay(file, root, visit, {before = Infinity, seen = new Set()} = {}) {
  const {head, records} = await foldOf(rollouts, file, ROLLOUT), {base} = head ?? {};
  const baseFile = base?.thread_id && !seen.has(base.thread_id) ? await rolloutOf(await rolloutPathOf(root, base.thread_id), root) : undefined;
  if (baseFile) await replay(baseFile, root, visit, {before: base.end_ordinal_exclusive ?? Infinity, seen: new Set([...seen, base.thread_id])});
  // The records as of this read: a read that follows it adds to them.
  for (const [ordinal, record] of records.slice()) if (ordinal < before) await visit(record);
}

/** The person's own words and pictures in a user message: Codex marks each part it wrote itself (AGENTS.md, the
 * environment, goals, notices) with a kind of its own; an older message without kinds is Codex's when it opens with one of
 * its context tags, as Codex itself tells them apart (core/src/context). Image labels around a picture are not words. */
const USER_KINDS = /^user\.(?:text|image)$/;
const MEDIA_LABEL = /^\s*<\/?image(?:\s[^>]*)?>\s*$/;
const CONTEXT_TEXT = /^\s*(?:# AGENTS\.md instructions|<(?:environment_context|user_instructions|environments_instructions|turn_aborted|user_shell_command|subagent_notification|codex_internal_context|goal_context|skill|external_\w+|recommended_plugins|model_switch|image_resize_notice|content_filter_guidance|command_sessions|current_time_reminder|realtime_delegation|user_verification_notice|rollout_budget|token_budget|context_window)[\s>]|Warning: (?:The maximum number of unified exec|apply_patch was requested|Your account was flagged))/;
const imageOf = url => { const [, mimeType, data] = /^data:([^;,]+);base64,(.*)$/s.exec(url ?? '') ?? []; return data ? [{type: 'image', data, mimeType}] : []; };
/** Before kinds, Codex Desktop sent its own blocks (attached skills, the time, its tools and hooks) in the person's text,
 * with their words in `<user_query>`: a text made only of those blocks is theirs inside it, and Codex's without it. */
const CLIENT_BLOCKS = new Set(['user_query', 'timestamp', 'manually_attached_skills', 'uploaded_documents', 'dynamic_tools', 'dynamic_tool_catalog', 'hooks_context',
  'available_subagent_types', 'available_subagent_models', 'mcp_server_catalog', 'mcp_meta_tools', 'recommended_plugins', 'environment_context', 'open_subagent_context']);
function clientWords(text) {
  const block = /\s*<([a-z_]+)(?:\s[^>]*)?>([\s\S]*?)<\/\1>\s*/y;
  let query, found;
  while ((found = block.exec(text)) && CLIENT_BLOCKS.has(found[1])) {
    if (found[1] === 'user_query') query = found[2].trim();
    if (block.lastIndex === text.length) return query;
  }
  return text;
}
function personsContent({content, internal_chat_message_metadata_passthrough: meta}) {
  const parts = Array.isArray(content) ? content : [], kinds = meta?.content_item_kinds, tagged = Array.isArray(kinds) && kinds.length === parts.length;
  const own = tagged ? parts.filter((_, index) => USER_KINDS.test(kinds[index]))
    : parts.some(part => part?.type === 'input_text' && CONTEXT_TEXT.test(part.text ?? '')) ? [] : parts;
  return own.flatMap(part => {
    if (part?.type === 'input_image') return imageOf(part.image_url);
    const text = part?.type === 'input_text' && typeof part.text === 'string' && !MEDIA_LABEL.test(part.text) ? (tagged ? part.text : clientWords(part.text)) : undefined;
    return text ? [{type: 'text', text}] : [];
  });
}
const textOf = parts => (Array.isArray(parts) ? parts : []).map(part => part?.text).filter(text => typeof text === 'string' && text.trim()).join('\n\n');
const assistantText = message => (Array.isArray(message.content) ? message.content : []).filter(part => part?.type === 'output_text').map(part => part.text ?? '').join('');

/** A command as the person would type it: the script a shell was asked to run, or the words joined. */
const commandOf = command => Array.isArray(command) ? (command.length === 3 && /^-l?c$/.test(command[1]) ? command[2] : command.join(' ')) : String(command ?? '');
/** A file change's diffs as rows.mjs takes them; Codex records each file as {type, unified_diff | content, move_path}. */
const changesOf = changes => Object.entries(changes && typeof changes === 'object' ? changes : {}).map(([file, change]) => ({path: file,
  kind: change?.move_path ? 'move' : change?.type === 'add' || change?.type === 'delete' ? change.type : 'update',
  diff: String(change?.unified_diff ?? change?.content ?? ''), ...(change?.move_path ? {movePath: change.move_path} : {})}));
const searchOf = action => action?.query ?? (Array.isArray(action?.queries) ? action.queries.join(', ') : undefined) ?? action?.url ?? '';
const resultsText = results => (Array.isArray(results) ? results : []).map(each => [each?.title, each?.url].filter(Boolean).join('\n')).filter(Boolean).join('\n\n');
/** An MCP result's pictures, and the result without them (which its text would otherwise mark as left out). */
const mcpImages = result => (Array.isArray(result?.content) ? result.content : []).filter(part => part?.type === 'image' && part.data);
const mcpText = result => Array.isArray(result?.content) ? {...result, content: result.content.filter(part => part?.type !== 'image')} : result;

/** A completed item as the step Aux's live driver draws for it: `[rawName, input, detail]` and what it gave back. Items
 * that are not a step of the person's chat (Codex's waits, a sub-agent's messages, plans) give none. */
function toolOf(item) {
  switch (item?.type) {
    case 'CommandExecution': return {name: 'commandExecution', input: {command: commandOf(item.command), ...(item.cwd ? {cwd: item.cwd} : {})},
      output: item.aggregated_output ?? item.formatted_output ?? [item.stdout, item.stderr].filter(Boolean).join('\n'), isError: item.status === 'failed'};
    case 'FileChange': {
      const changes = changesOf(item.changes);
      return {name: 'fileChange', input: changes.map(change => change.path), detail: {changes}, output: [item.stdout, item.stderr].filter(Boolean).join('\n'), isError: item.status === 'failed'};
    }
    case 'McpToolCall': return {name: `${item.server}.${item.tool}`, input: item.arguments ?? {}, output: mcpText(item.result) ?? item.error ?? '',
      isError: item.status === 'failed' || !!item.error || item.result?.isError === true, images: mcpImages(item.result)};
    case 'DynamicToolCall': return {name: item.namespace ? `${item.namespace}.${item.tool}` : item.tool, input: item.arguments ?? {},
      output: textOf(item.content_items), isError: item.status === 'failed' || item.success === false};
    case 'WebSearch': return {name: 'webSearch', input: item.query || searchOf(item.action), output: resultsText(item.results)};
    case 'ImageGeneration': return {name: 'generate_image', input: {prompt: item.revised_prompt ?? ''}, output: item.result ? 'Codex generated an image.' : '',
      isError: item.status === 'failed', images: item.result ? [{type: 'image', data: item.result, mimeType: 'image/png'}] : []};
    case 'ImageView': return {name: 'view_image', input: {path: item.path}, output: ''};
    case 'Extension':
      if (item.kind === 'web.search') return {name: 'webSearch', input: searchOf(item.action), output: resultsText(item.results)};
      if (item.kind === 'image_gen.generation') return {name: 'generate_image', input: {}, output: ''};
  }
  return undefined;
}

/** A model call as a step: Codex's shell tools as the command they ran, any other under its own name. */
function callOf(record) {
  const input = record.type === 'function_call' ? parseJson(record.arguments ?? '') ?? record.arguments : record.input;
  if (['exec_command', 'shell', 'local_shell'].includes(record.name) && input && typeof input === 'object')
    return {name: 'commandExecution', input: {command: commandOf(input.cmd ?? input.command), ...(input.workdir ? {cwd: input.workdir} : {})}};
  return {name: record.namespace ? `${record.namespace}.${record.name}` : record.name, input};
}
/** A code-mode cell (`exec` runs a script, `wait` waits on one): what it ran is drawn from its items, as Aux draws it live. */
const codeCell = ({name, input}) => name === 'exec' && typeof input === 'string' || name === 'wait' && input?.cell_id !== undefined;
/** A call's output: text, or input_text/input_image parts. */
const outputOf = output => Array.isArray(output) ? {text: textOf(output), images: output.flatMap(part => part?.type === 'input_image' ? imageOf(part.image_url) : [])}
  : {text: typeof output === 'string' ? output : JSON.stringify(output ?? ''), images: []};

/** One request's tokens in Aux's terms: Codex counts cached and cache-written input inside `input_tokens`. */
const usageOf = usage => ({input: (usage?.input_tokens ?? 0) - (usage?.cached_input_tokens ?? 0) - (usage?.cache_write_input_tokens ?? 0),
  cacheRead: usage?.cached_input_tokens ?? 0, cacheWrite: usage?.cache_write_input_tokens ?? 0, output: usage?.output_tokens ?? 0});
const sumOf = list => list.reduce((sum, each) => ({input: sum.input + each.input, cacheRead: sum.cacheRead + each.cacheRead, cacheWrite: sum.cacheWrite + each.cacheWrite,
  output: sum.output + each.output}), {input: 0, cacheRead: 0, cacheWrite: 0, output: 0});

/** A record of a sub-agent's thread taken into its run: the steps it took, its last reply, its model, and whether it was
 * stopped. */
function runOn(agent, record) {
  const payload = record.payload ?? {}, at = millis(record.timestamp);
  if (at) [agent.startedAt, agent.endedAt] = [agent.startedAt ?? at, at];
  if (record.type === 'turn_context' && payload.model) agent.model = payload.model;
  if (record.type === 'event_msg' && payload.type === 'item_completed') { const tool = toolOf(payload.item); if (tool) agent.calls.push([tool.name, tool.input]); }
  if (record.type === 'event_msg' && payload.type === 'task_started') agent.interrupted = false;
  if (record.type === 'event_msg' && payload.type === 'turn_aborted') agent.interrupted = true;
  if (record.type === 'response_item' && payload.type === 'message' && payload.role === 'assistant') agent.text = assistantText(payload) || agent.text;
}
/** A sub-agent's run as its own thread's records give it, kept without the records. */
const AGENT = {
  init: () => ({head: undefined, calls: [], text: '', interrupted: false}),
  each(agent, record, index) {
    agent.head ??= headOf(record, index);
    if (ordinalOf(record, index) >= (agent.head?.from ?? -Infinity)) runOn(agent, record);
  },
};
/** A sub-agent's run from its own thread; a fork's goes on from its base's, so its records are replayed. */
async function agentRun(file, root) {
  const {head, calls, ...run} = await foldOf(agents, file, AGENT);
  if (!head?.base) return {...run, calls: [...calls]};
  const agent = {calls: [], text: '', interrupted: false};
  await replay(file, root, record => runOn(agent, record));
  return agent;
}

/** The whole thread. Its turns are marked with Codex's turn id, the id Aux's Codex driver records for a turn and
 * `thread/revert`/`thread/fork {beforeTurnId}` cut at: `task_started` names it before the person's message, `turn_context`
 * (all an older rollout has) may name it after. A message while a turn runs is a steer of it. Usage is summed per turn from one source, `token_usage_record` where Codex wrote it (each
 * request has a `token_count` too), as Aux's driver gives a turn's usage. */
async function read(entry, store) {
  const file = await rolloutOf(entry.path, store.root);
  if (!file) throw Object.assign(Error('This Codex session\'s file is no longer on this Mac.'), {code: 'ENOENT'});
  const children = new Map(await using(path.join(store.root, STATE_DB), async database => (await rowsOf(database.prepare('SELECT id, rollout_path FROM threads WHERE id <> ? AND instr(source, ?) > 0'),
    entry.nativeId, entry.nativeId)).map(row => [row.id, row.rollout_path])) ?? []);
  const transcript = createTranscript({provider: PROVIDER, model: entry.model, cwd: entry.cwd});
  // The turn under way, whether it runs, the turn the person last spoke in, and a turn of theirs Codex had not named yet.
  let turnId, open = false, userTurn, unmarked = false, model = entry.model, cwd;
  const started = id => {
    if (unmarked && id && id !== turnId) {
      transcript.mark(id);
      [userTurn, unmarked] = [id, false];
    }
    turnId = id ?? turnId;
    open = true;
  };
  // Calls waiting for their output (an item may speak for them first), the ids items spoke for, and the turn's usage.
  const waiting = new Map(), covered = new Set();
  let records = [], counts = [];
  const drawWaiting = () => {
    for (const [id, call] of waiting) if (!covered.has(id) && !codeCell(call)) transcript.call(id, call.name, call.input, call.at, {model});
    waiting.clear();
  };
  const endTurn = () => {
    drawWaiting();
    const spent = records.length ? records : counts;
    if (spent.length) transcript.usage(sumOf(spent), {model});
    [records, counts] = [[], []];
  };
  const step = async (item, at) => {
    if (item?.type === 'SubAgentActivity') {
      covered.add(item.id);
      if (item.kind !== 'started') return;
      const prompt = waiting.get(item.id)?.input?.message;
      transcript.call(item.id, 'subAgentActivity', {description: String(item.agent_path ?? '').split('/').at(-1), ...(typeof prompt === 'string' ? {prompt} : {})}, at, {model});
      const childFile = children.has(item.agent_thread_id) ? await rolloutOf(children.get(item.agent_thread_id), store.root) : undefined;
      const agent = childFile ? await agentRun(childFile, store.root) : undefined;
      transcript.result(item.id, agent?.text ?? '', at, {agent: {startedAt: agent?.startedAt ?? at, ...(agent?.endedAt ? {endedAt: agent.endedAt} : {}),
        model: item.model ?? agent?.model, calls: agent?.calls ?? [], ...(agent?.interrupted ? {interrupted: true} : {})}});
      return;
    }
    if (item?.id) covered.add(item.id);
    const tool = toolOf(item);
    if (!tool) return;
    transcript.call(item.id, tool.name, tool.input, at, {model, detail: tool.detail});
    transcript.result(item.id, tool.output, at, {isError: tool.isError, images: tool.images});
  };
  await replay(file, store.root, async record => {
    const payload = record.payload ?? {}, at = millis(record.timestamp);
    switch (record.type) {
      case 'turn_context':
        started(payload.turn_id);
        model = payload.model || model;
        cwd = payload.cwd || cwd;
        return;
      case 'compacted':
        endTurn();
        transcript.compaction(payload.message ?? '', at, Number.isFinite(payload.latest_token_usage_record?.usage?.total_tokens) ? {tokensBefore: payload.latest_token_usage_record.usage.total_tokens} : {});
        return;
      case 'token_usage_record':
        if (payload.usage) records.push(usageOf(payload.usage));
        return;
      case 'event_msg':
        if (payload.type === 'task_started') started(payload.turn_id);
        else if (payload.type === 'task_complete' || payload.type === 'turn_aborted') open = false;
        else if (payload.type === 'item_completed' && !UNDRAWN_ITEMS.has(payload.item?.type)) await step(payload.item, at);
        else if (payload.type === 'token_count' && payload.info?.last_token_usage) counts.push(usageOf(payload.info.last_token_usage));
        if (payload.type === 'turn_aborted') { drawWaiting(); transcript.stopped(at); }
        if (payload.type === 'task_complete' && payload.error) { drawWaiting(); transcript.failed(payload.error.message ?? 'Codex reported an error.', at); }
        return;
      case 'response_item':
        if (payload.type === 'message' && payload.role === 'user') {
          const content = personsContent(payload);
          if (!content.length) return;
          const steer = open && userTurn === turnId;
          if (!steer) endTurn();
          transcript.user(content, at, {steer});
          if (steer) return;
          if (!open) unmarked = true;
          else {
            transcript.mark(turnId);
            userTurn = turnId;
          }
        } else if (payload.type === 'message' && payload.role === 'assistant') transcript.text(assistantText(payload), at, {model});
        else if (payload.type === 'reasoning') transcript.thinking(textOf(payload.content) || textOf(payload.summary), at, {model});
        else if (/^(?:function|custom_tool)_call$/.test(payload.type) && payload.call_id) waiting.set(payload.call_id, {...callOf(payload), at});
        else if (/^(?:function|custom_tool)_call_output$/.test(payload.type) && waiting.has(payload.call_id)) {
          const call = waiting.get(payload.call_id);
          waiting.delete(payload.call_id);
          if (covered.has(payload.call_id) || codeCell(call)) return;
          const {text, images} = outputOf(payload.output);
          transcript.call(payload.call_id, call.name, call.input, call.at, {model});
          transcript.result(payload.call_id, text, at, {images});
          covered.add(payload.call_id);
        }
    }
  });
  endTurn();
  return {turns: transcript.done(), ...(cwd && cwd !== entry.cwd ? {cwd} : {})};
}

const alive = pid => { try { process.kill(pid, 0); return true; } catch (error) { return error?.code === 'EPERM'; } };

async function daemonLoadedThread(daemonDir, nativeId, ours) {
  const data = await readJson(path.join(daemonDir, 'loaded-threads.json'));
  if (!data) return false;
  const list = Array.isArray(data) ? data : Array.isArray(data.threads) ? data.threads : Array.isArray(data.loadedThreads) ? data.loadedThreads : [];
  const matched = list.find(item => item === nativeId || item?.threadId === nativeId || item?.id === nativeId);
  if (!matched) return false;
  // Verify daemon PID liveness when a PID or lock is recorded alongside loaded-threads.json so a stale
  // file left after a crash never falsely holds a thread open.
  const pids = [];
  for (const candidate of [matched?.pid, data?.pid, data?.daemonPid]) {
    if (Number.isInteger(candidate) && candidate > 0) pids.push(candidate);
  }
  for (const name of ['daemon.pid', 'pid', 'app-server.pid']) {
    const raw = await readFile(path.join(daemonDir, name), 'utf8').catch(() => '');
    const parsed = Number.parseInt(raw.trim(), 10);
    if (Number.isInteger(parsed) && parsed > 0) pids.push(parsed);
  }
  for (const name of ['daemon.json', 'state.json']) {
    const meta = await readJson(path.join(daemonDir, name));
    const parsed = meta?.pid ?? meta?.daemonPid;
    if (Number.isInteger(parsed) && parsed > 0) pids.push(parsed);
  }
  if (pids.length) {
    const living = [...new Set(pids)].filter(alive);
    return living.length > 0 && (await othersOf(living, ours)).length > 0;
  }
  for (const name of ['daemon.lock', 'app-server.lock', 'daemon.sock']) {
    const file = path.join(daemonDir, name);
    if (await statOf(file)) return (await holdersOf(file, ours)).length > 0;
  }
  return true;
}

/** Codex holds the thread: a writer has its lock (`thread-writer-locks/<id>.lock`, an flock Codex keeps open for as long as
 * it owns the thread; asked of lsof, since taking the lock to test it could make Codex refuse its own thread), or Codex's
 * background server saved it as loaded (`app-server-daemon/loaded-threads.json`) with a live non-Aux daemon. A writer that
 * is Aux's own Codex (`ctx.ours`) doesn't count. It is running while a turn is under way (the rollout written moments ago,
 * or Codex's history showing its last turn in progress). */
async function owner(entry, store, ctx = {}) {
  const lock = path.join(store.root, 'thread-writer-locks', `${entry.nativeId}.lock`);
  const held = !!await statOf(lock) && (await holdersOf(lock, ctx.ours)).length > 0;
  const loaded = !held && await daemonLoadedThread(path.join(store.root, 'app-server-daemon'), entry.nativeId, ctx.ours);
  if (!held && !loaded) return {state: 'none'};
  if (!held) return {state: 'openElsewhere', holder: 'Codex'};
  const written = (await statOf(await rolloutOf(entry.path, store.root) ?? ''))?.mtimeMs ?? 0;
  const turning = Date.now() - written < 5000 || await using(path.join(store.root, HISTORY_DB), database => tablesOf(database).has('thread_turns')
    && database.prepare('SELECT status FROM thread_turns WHERE thread_id = ? ORDER BY rollout_ordinal DESC LIMIT 1').get(entry.nativeId)?.status === 'inProgress');
  return {state: turning ? 'running' : 'openElsewhere', holder: 'Codex'};
}

const command = verb => (entry, store) => ({argv: ['codex', verb, entry.nativeId], ...(store.env ? {env: store.env} : {}), cwd: entry.cwd});

/** The TOML Codex's config.toml is written in: tables and arrays of tables, dotted and quoted keys, basic and literal
 * strings (multi-line too), numbers, booleans, arrays and inline tables; a date stays its text. Throws on what isn't TOML. */
export function parseToml(text) {
  const root = Object.create(null);
  let at = 0, table = root;
  const fail = () => { throw new SyntaxError(`Not TOML at character ${at}`); };
  const take = pattern => { pattern.lastIndex = at; const found = pattern.exec(text); if (found) at = pattern.lastIndex; return found; };
  const space = () => take(/[ \t]*/y);
  const blank = () => take(/(?:[ \t\r\n]|#[^\n]*)*/y);
  const expect = token => { if (!text.startsWith(token, at)) fail(); at += token.length; };
  const ESCAPES = {b: '\b', t: '\t', n: '\n', f: '\f', r: '\r', '"': '"', '\\': '\\'};
  const basic = multi => {
    let out = '';
    for (;;) {
      const char = text[at];
      if (char === undefined || (!multi && char === '\n')) fail();
      if (multi ? text.startsWith('"""', at) : char === '"') {
        if (!multi) { at++; return out; }
        const end = take(/"{3,5}/y)[0];
        return out + end.slice(3);
      }
      if (char !== '\\') { out += char; at++; continue; }
      const next = text[at + 1];
      if (multi && take(/\\[ \t]*\r?\n[ \t\r\n]*/y)) continue;
      if (next === 'u' || next === 'U') {
        const digits = text.slice(at + 2, at + (next === 'u' ? 6 : 10));
        if (!/^[\da-fA-F]+$/.test(digits)) fail();
        out += String.fromCodePoint(parseInt(digits, 16));
        at += 2 + digits.length;
        continue;
      }
      if (!(next in ESCAPES)) fail();
      out += ESCAPES[next];
      at += 2;
    }
  };
  const literal = multi => {
    const end = text.indexOf(multi ? "'''" : "'", at);
    if (end < 0 || (!multi && text.slice(at, end).includes('\n'))) fail();
    const body = text.slice(at, end);
    at = end;
    return multi ? body + take(/'{3,5}/y)[0].slice(3) : (at++, body);
  };
  const key = () => {
    const parts = [];
    do {
      space();
      if (text[at] === '"') { at++; parts.push(basic(false)); }
      else if (text[at] === "'") { at++; parts.push(literal(false)); }
      else parts.push((take(/[A-Za-z0-9_-]+/y) ?? fail())[0]);
      space();
    } while (text[at] === '.' && ++at);
    return parts;
  };
  const node = (from, keys) => keys.reduce((parent, part) => {
    let next = parent[part];
    if (Array.isArray(next)) next = next.at(-1);
    else if (next === undefined) next = parent[part] = Object.create(null);
    if (!next || typeof next !== 'object') fail();
    return next;
  }, from);
  const value = () => {
    if (text.startsWith('"""', at)) { at += 3; take(/\r?\n/y); return basic(true); }
    if (text[at] === '"') { at++; return basic(false); }
    if (text.startsWith("'''", at)) { at += 3; take(/\r?\n/y); return literal(true); }
    if (text[at] === "'") { at++; return literal(false); }
    if (text[at] === '[') {
      at++;
      const list = [];
      for (blank(); text[at] !== ']'; blank()) {
        list.push(value());
        blank();
        if (text[at] !== ',') break;
        at++;
      }
      expect(']');
      return list;
    }
    if (text[at] === '{') {
      at++;
      const object = Object.create(null);
      for (blank(); text[at] !== '}'; blank()) {
        assign(object);
        blank();
        if (text[at] !== ',') break;
        at++;
      }
      expect('}');
      return object;
    }
    const token = (take(/\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}[^\s,\]}#]*|[^\s,\]}#]+/y) ?? fail())[0];
    if (token === 'true' || token === 'false') return token === 'true';
    if (/^[+-]?(?:inf|nan)$/.test(token)) return token.endsWith('nan') ? NaN : token.startsWith('-') ? -Infinity : Infinity;
    const number = Number(token.replaceAll('_', ''));
    return Number.isNaN(number) ? token : number;
  };
  function assign(target) {
    const keys = key();
    expect('=');
    space();
    node(target, keys.slice(0, -1))[keys.at(-1)] = value();
  }
  for (blank(); at < text.length; blank()) {
    if (text.startsWith('[[', at)) {
      at += 2;
      const keys = key(), parent = node(root, keys.slice(0, -1)), list = parent[keys.at(-1)] ??= [];
      expect(']]');
      if (!Array.isArray(list)) fail();
      list.push(table = Object.create(null));
    } else if (text[at] === '[') {
      at++;
      table = node(root, key());
      expect(']');
    } else assign(table);
    space();
    take(/#[^\n]*/y);
    if (at < text.length && !take(/\r?\n/y)) fail();
  }
  return root;
}

const strings = table => Object.fromEntries(Object.entries(table && typeof table === 'object' ? table : {}).filter(([, value]) => typeof value === 'string'));
const named = (list, env) => Object.fromEntries((Array.isArray(list) ? list : []).map(each => typeof each === 'string' ? each : each?.name)
  .filter(name => typeof name === 'string' && typeof env[name] === 'string').map(name => [name, env[name]]));

/** A `[mcp_servers.<name>]` table as Aux adds a server: a command it starts (its args, env and the variables it passes
 * through) or a URL with its headers (static, from variables, and the bearer token's variable). One Codex turned off
 * (`enabled = false`) is left out. */
function mcpServer(name, server, env) {
  if (!server || typeof server !== 'object' || server.enabled === false) return undefined;
  if (typeof server.url === 'string') {
    const fromEnv = Object.entries(strings(server.env_http_headers)).flatMap(([header, variable]) => typeof env[variable] === 'string' ? [[header, env[variable]]] : []);
    const token = typeof server.bearer_token_env_var === 'string' ? env[server.bearer_token_env_var] : undefined;
    const headers = {...strings(server.http_headers), ...Object.fromEntries(fromEnv), ...(typeof token === 'string' ? {Authorization: `Bearer ${token}`} : {})};
    const shown = URL.canParse(server.url) ? `${new URL(server.url).origin}${new URL(server.url).pathname}` : server.url;
    return {id: `mcp:codex:${name}`, kind: 'mcpServer', label: name, detail: shown, value: {name, transport: 'http', url: server.url, ...(Object.keys(headers).length ? {headers} : {})}};
  }
  if (typeof server.command !== 'string' || !server.command) return undefined;
  const args = Array.isArray(server.args) ? server.args.map(String) : [], vars = {...named(server.env_vars, env), ...strings(server.env)};
  return {id: `mcp:codex:${name}`, kind: 'mcpServer', label: name, detail: server.command,
    value: {name, transport: 'stdio', command: server.command, ...(args.length ? {args} : {}), ...(Object.keys(vars).length ? {env: vars} : {}),
      ...(typeof server.cwd === 'string' ? {cwd: server.cwd} : {})}};
}

/** The MCP servers each Codex home configures (the default home's first, where two share a name) and the named homes on
 * disk that aren't Aux logins yet. */
async function setup(ctx) {
  const items = new Map();
  for (const store of await stores(ctx)) {
    let config = {};
    try { config = parseToml(await readFile(path.join(store.root, 'config.toml'), 'utf8')); } catch {}
    for (const [name, server] of Object.entries(config.mcp_servers ?? {})) {
      const item = mcpServer(name, server, ctx.env ?? {});
      if (item && !items.has(item.id)) items.set(item.id, item);
    }
    if (store.env && !store.loginId)
      items.set(`login:codex:${store.root}`, {id: `login:codex:${store.root}`, kind: 'login', label: path.basename(store.root), detail: tilde(store.root, ctx.home), value: {tool: 'codex', folder: store.root}});
  }
  return [...items.values()];
}

export default {tool: 'codex', label: 'Codex', provider: PROVIDER, stores, list, watch, read, owner, resume: command('resume'), fork: command('fork'), setup};
