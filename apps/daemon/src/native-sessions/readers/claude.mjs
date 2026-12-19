import {createReadStream} from 'node:fs';
import {readdir, readFile, realpath} from 'node:fs/promises';
import {createInterface} from 'node:readline';
import path from 'node:path';
import {LOOKUP_TOOLS} from '../../provider-cli/aux-daemon.mjs';
import {foldOn, inPool, keptWhileUsed, linesOf, othersOf, parseJson, readJson, readTail, statOf, whileUnchanged} from '../files.mjs';
import {createTranscript, millis} from '../rows.mjs';

const PROVIDER = 'claude-code', HOLDER = 'Claude Code';
/** A session written this recently is taking a turn, whatever its holder's status last said. */
const RUNNING_MS = 5000;
/** Turns Claude Code starts itself (a task's report, another session's message, a schedule, its host's own prompt). */
const NOT_THE_PERSON = new Set(['task_notification', 'peer', 'scheduled', 'system', 'host_synthetic']);
const SUBAGENT_TOOLS = new Set(['Agent', 'Task']);
/** How long a session's records are kept after its last read: a session read again as it grows (Follow) parses only what
 * was added to it and to its sub-agents' transcripts. */
const KEEP_MS = 60_000;

const tilde = (file, home) => file === home ? '~' : file.startsWith(home + path.sep) ? `~${file.slice(home.length)}` : file;
const inside = (root, file) => !!root && typeof file === 'string' && (file === root || file.startsWith(root + path.sep));
const listOf = async folder => { try { return await readdir(folder, {withFileTypes: true}); } catch { return []; } };
/** Claude Code's project folder name for a working folder (native-history.mjs `encodeClaudeProject`). */
const slugOf = folder => folder.replace(/[^A-Za-z0-9-]/g, '-');
const alive = pid => { try { process.kill(pid, 0); return true; } catch (error) { return error.code === 'EPERM'; } };
const image = block => block?.type === 'image' && block.source?.data ? [{type: 'image', data: block.source.data, mimeType: block.source.media_type || 'image/png'}] : [];
const blocksOf = content => typeof content === 'string' ? [{type: 'text', text: content}] : Array.isArray(content) ? content : [];
const textOf = content => blocksOf(content).map(block => block?.type === 'text' ? block.text ?? '' : '').join('');
const tag = (text, name) => text.match(new RegExp(`<${name}>([\\s\\S]*?)</${name}>`))?.[1];

/** What the person typed, out of the tags Claude Code wraps around it: a slash command as `/name args`, a shell command
 * as `!command`. The reminders it adds, and a message that is one tagged block (a command's output, a task's report, the
 * host's own events), are Claude Code's. */
function typed(text) {
  const command = tag(text, 'command-name');
  if (command) return [command, tag(text, 'command-args')?.trim()].filter(Boolean).join(' ');
  const shell = tag(text, 'bash-input');
  if (shell !== undefined) return `!${shell}`;
  const rest = text.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '').trim();
  return /^<([a-z][a-z-]*)>[\s\S]*<\/\1>$/.test(rest) ? '' : rest;
}
/** The person's own message in a `user` record (its text and images), or null for one Claude Code wrote. */
function promptOf(record) {
  if (record.type !== 'user' || record.isMeta || record.isCompactSummary || record.promptSource === 'system' || NOT_THE_PERSON.has(record.turnOrigin)
    || ['task-notification', 'peer'].includes(record.origin?.kind)) return null;
  const blocks = blocksOf(record.message?.content);
  if (blocks.some(block => block?.type === 'tool_result')) return null;
  const content = blocks.flatMap(block => block?.type === 'text' ? (text => text ? [{type: 'text', text}] : [])(typed(block.text ?? '')) : image(block));
  return content.length ? content : null;
}

/** Claude Code's own folder, each Aux login's, and every other Claude config folder on disk (`~/.claude-*`,
 * `~/.config/claude*` with a `projects` folder): one store per real folder. */
async function stores({home, auxLogins}) {
  const found = [], seen = new Set();
  const add = async (root, extra) => {
    if (!await statOf(root)) return;
    const real = await realpath(root).catch(() => root);
    if (seen.has(real)) return;
    seen.add(real);
    found.push({id: `claude:${tilde(root, home)}`, root, ...extra});
  };
  await add(path.join(home, '.claude'), {});
  for (const login of auxLogins?.claude ?? [])
    if (login?.folder) await add(login.folder, {login: tilde(login.folder, home), loginId: login.id, env: {CLAUDE_CONFIG_DIR: login.folder}});
  const candidates = [
    ...(await listOf(home)).filter(each => each.isDirectory() && each.name.startsWith('.claude') && each.name !== '.claude').map(each => path.join(home, each.name)),
    ...(await listOf(path.join(home, '.config'))).filter(each => each.isDirectory() && each.name.startsWith('claude')).map(each => path.join(home, '.config', each.name))];
  for (const root of candidates.sort()) if (await statOf(path.join(root, 'projects'))) await add(root, {login: tilde(root, home), env: {CLAUDE_CONFIG_DIR: root}});
  return found;
}

/** Each session's first typed prompt and how many the person typed, from Claude Code's prompt history (read again only
 * once Claude Code has written to it). */
const promptHistory = root => whileUnchanged(path.join(root, 'history.jsonl'), async file => {
  const history = new Map();
  for (const record of linesOf(await readFile(file, 'utf8').catch(() => ''))) {
    if (typeof record.sessionId !== 'string') continue;
    const seen = history.get(record.sessionId);
    history.set(record.sessionId, {first: seen?.first ?? record.display, count: (seen?.count ?? 0) + 1});
  }
  return history;
});

/** Where a session started: its first record's time, the first conversation record's folder, branch and entrypoint, and
 * the person's first prompt. Read line by line up to the first reply, which no prompt comes after unanswered. */
async function headOf(file) {
  const head = {};
  const input = createReadStream(file, {encoding: 'utf8'}), lines = createInterface({input, crlfDelay: Infinity});
  try {
    for await (const line of lines) {
      const record = line.trim() && parseJson(line);
      if (!record || typeof record !== 'object') continue;
      head.created ??= millis(record.timestamp) || undefined;
      if (record.cwd && head.cwd === undefined) Object.assign(head, {cwd: record.cwd, branch: record.gitBranch, entrypoint: record.entrypoint});
      const prompt = head.firstPrompt === undefined && promptOf(record);
      if (prompt) head.firstPrompt = prompt.map(block => block.text ?? '').join('').trim() || undefined;
      if (record.type === 'assistant' || (head.cwd !== undefined && head.firstPrompt !== undefined)) break;
    }
  } finally { lines.close(); input.destroy(); }
  return head;
}

/** What the end of a session says: its title (the person's over Claude Code's), its latest model, branch and time. A
 * long last reply can push the model further back than the first read reaches. */
async function tailOf(file, size) {
  const tail = {};
  for (const bytes of [64 * 1024, 1024 * 1024]) {
    for (const record of linesOf(await readTail(file, bytes))) {
      if (record.type === 'custom-title' && record.customTitle) tail.custom = record.customTitle;
      if (record.type === 'ai-title' && record.aiTitle) tail.ai = record.aiTitle;
      if (record.type === 'assistant' && record.message?.model && record.message.model !== '<synthetic>') tail.model = record.message.model;
      if (record.gitBranch) tail.branch = record.gitBranch;
      tail.at = millis(record.timestamp) || tail.at;
    }
    if (tail.model || size <= bytes) break;
  }
  return tail;
}

const sessionDirOf = file => file.slice(0, -'.jsonl'.length);
/** A session's title as Claude Code shows it: the person's (a `custom-title` record, or `custom-title.json` beside the
 * transcript) over Claude Code's own `ai-title`. */
const titleOf = async (file, tail, named) => tail.custom ?? (named && (await readJson(path.join(sessionDirOf(file), 'custom-title.json')))?.customTitle) ?? tail.ai;

async function list(store, ctx) {
  const projects = path.join(store.root, 'projects'), files = [], entries = [];
  for (const folder of await listOf(projects)) if (folder.isDirectory())
    for (const each of await listOf(path.join(projects, folder.name))) if (each.isFile() && each.name.endsWith('.jsonl')) files.push(path.join(projects, folder.name, each.name));
  const history = await promptHistory(store.root), auxSlug = ctx.runRoot ? slugOf(ctx.runRoot) : undefined;
  await inPool(files, async file => {
    const info = await statOf(file);
    if (!info?.size) return;
    const nativeId = path.basename(file, '.jsonl'), named = await statOf(path.join(sessionDirOf(file), 'custom-title.json'));
    const sig = `${info.mtimeMs}:${info.size}:${named?.mtimeMs ?? 0}`, known = ctx.known?.get(nativeId);
    if (known?.sig === sig) return entries.push(known);
    const [head, tail] = await Promise.all([headOf(file), tailOf(file, info.size)]);
    const title = await titleOf(file, tail, named);
    const typedHistory = history.get(nativeId), cwd = head.cwd ?? '', firstPrompt = head.firstPrompt ?? typedHistory?.first;
    const aux = inside(ctx.runRoot, cwd) || (!head.cwd && !!auxSlug && path.basename(path.dirname(file)).startsWith(auxSlug));
    entries.push({nativeId, ...title ? {title} : {}, ...firstPrompt ? {firstPrompt} : {}, cwd, ...(tail.branch ?? head.branch) ? {branch: tail.branch ?? head.branch} : {},
      created: head.created ?? info.birthtimeMs, lastActive: Math.max(tail.at ?? 0, info.mtimeMs), turns: typedHistory?.count ?? 0,
      ...tail.model ? {model: tail.model} : {}, ...aux ? {aux: true} : {}, path: file, sig, ...head.entrypoint ? {data: {entrypoint: head.entrypoint}} : {}});
  });
  return entries;
}

/** A sub-agent's id as Claude Code names its transcript (`agent-<id>.jsonl`): nothing else, so a record can't name a file
 * outside the session's `subagents` folder. */
const agentIdOf = id => typeof id === 'string' && /^[\w-]+$/.test(id) ? id : undefined;
/** The fields of a record the transcript reads (a tool result's structured record can hold whole files). */
const slim = ({type, subtype, uuid, parentUuid, timestamp, isMeta, isCompactSummary, promptSource, turnOrigin, origin, message, error, isApiErrorMessage, compactMetadata, toolUseResult}, index) =>
  ({index, type, subtype, uuid, parentUuid, timestamp, isMeta, isCompactSummary, promptSource, turnOrigin, origin, message, error, isApiErrorMessage, compactMetadata,
    ...toolUseResult && typeof toolUseResult === 'object' ? {result: {agentId: agentIdOf(toolUseResult.agentId), persisted: toolUseResult.persistedOutputPath,
      async: toolUseResult.isAsync === true || toolUseResult.status === 'async_launched'}} : {}});
const resultIds = record => record.type === 'user' ? blocksOf(record.message?.content).filter(block => block?.type === 'tool_result').map(block => block.tool_use_id) : [];

/** A session's transcript as far as it was read: each record's parent, the records a transcript is drawn from, the last
 * record and the latest leaf (`last-prompt`) with where they were, and its sub-agents' runs as far as each was read. */
const SESSION = {
  init: () => ({parents: new Map(), records: new Map(), last: undefined, lastAt: -1, leaf: undefined, leafAt: -1, agents: new Map()}),
  each(session, record, index) {
    if (record.type === 'last-prompt' && record.leafUuid) [session.leaf, session.leafAt] = [record.leafUuid, index];
    if (typeof record.uuid !== 'string') return;
    session.parents.set(record.uuid, record.type === 'system' && record.subtype === 'compact_boundary' ? record.logicalParentUuid ?? record.parentUuid : record.parentUuid);
    if (['user', 'assistant'].includes(record.type) || record.subtype === 'compact_boundary') session.records.set(record.uuid, slim(record, index));
    [session.last, session.lastAt] = [record.uuid, index];
  },
};

/** Sessions read lately, each `{value, mark}` of foldJsonLines, so the next read of one takes only what was added. */
const sessions = keptWhileUsed(KEEP_MS);
/** A session's transcript, read on from where its last read stopped (from its start when the file isn't the one it read). */
const sessionOf = file => foldOn(sessions, file, SESSION).then(held => held.value);

/** The records on the session's active branch, in the order they were written. The leaf is the latest `last-prompt`'s
 * when nothing was written after it (a resume back to an earlier message), else the last record. Parallel calls' results
 * each hang off their own call's line, so all but the last sit beside the branch: a result whose call is on it, for a
 * call the branch has no result of, is part of it too (as Claude Code's resume reads it). Taken at once, before a later
 * read adds to the session. */
function branchOf({parents, records, last, lastAt, leaf, leafAt}) {
  const onBranch = new Set();
  for (let id = leafAt > lastAt && parents.has(leaf) ? leaf : last; id && !onBranch.has(id); id = parents.get(id)) onBranch.add(id);
  const chain = [...onBranch].flatMap(id => records.has(id) ? [records.get(id)] : []), answered = new Set(chain.flatMap(resultIds));
  for (const record of records.values()) {
    const ids = onBranch.has(record.uuid) || !onBranch.has(record.parentUuid) ? [] : resultIds(record);
    if (ids.length && ids.every(id => !answered.has(id))) { chain.push(record); ids.forEach(id => answered.add(id)); }
  }
  return chain.sort((a, b) => a.index - b.index);
}

/** A sub-agent's run from its own transcript: when it ran, its model and the calls it made. */
const AGENT = {
  init: () => ({calls: [], ids: new Set()}),
  each(run, record) {
    const at = millis(record.timestamp);
    if (at) { run.startedAt ??= at; run.endedAt = at; }
    if (record.type !== 'assistant') return;
    if (record.message?.model && record.message.model !== '<synthetic>') run.model = record.message.model;
    for (const block of blocksOf(record.message?.content))
      if (block?.type === 'tool_use' && !run.ids.has(block.id)) { run.ids.add(block.id); run.calls.push([block.name, block.input]); }
  },
};
/** A sub-agent's run, read on from where the session's last read of it stopped; taken as it stands, before a later read
 * adds to it. */
const agentRun = (session, file) => foldOn(session.agents, file, AGENT).then(({value: {calls, ids: _ids, ...run}}) => ({calls: [...calls], ...run}));

/** Sub-agent transcripts by the call that started them (`.meta.json`'s `toolUseId`). */
async function subagentFiles(folder) {
  const files = new Map();
  for (const each of await listOf(folder)) {
    if (!each.name.endsWith('.meta.json')) continue;
    const meta = await readJson(path.join(folder, each.name));
    if (typeof meta?.toolUseId === 'string') files.set(meta.toolUseId, path.join(folder, each.name.replace(/\.meta\.json$/, '.jsonl')));
  }
  return files;
}

/** Background sub-agents' reports (`<task-notification>`), by the call that started them. */
function taskReports(chain) {
  const reports = new Map();
  for (const record of chain) {
    if (record.type !== 'user') continue;
    const text = textOf(record.message?.content), id = tag(text, 'tool-use-id');
    if (id && text.includes('<task-notification>')) reports.set(id.trim(), {status: tag(text, 'status')?.trim(), text: tag(text, 'result') ?? tag(text, 'summary') ?? ''});
  }
  return reports;
}

async function read(entry, store) {
  const session = await sessionOf(entry.path), chain = branchOf(session), sessionDir = entry.path.slice(0, -'.jsonl'.length), projects = path.join(store.root, 'projects');
  const rows = createTranscript({provider: PROVIDER, model: entry.model, cwd: entry.cwd});
  const reports = taskReports(chain), agents = await subagentFiles(path.join(sessionDir, 'subagents')), calls = new Map();
  // Every line of an API message carries its usage: it counts once, on the reply it ends.
  let usage;
  const flush = () => {
    if (usage) rows.usage({input: usage.input_tokens, output: usage.output_tokens, cacheRead: usage.cache_read_input_tokens, cacheWrite: usage.cache_creation_input_tokens}, {model: usage.model});
    usage = undefined;
  };
  /** A call's whole output: a large one Claude Code saved to a session's `tool-results/` and showed the model only the
   * start of (a resumed session's can be in the session it continued). */
  const outputOf = async (block, result) => {
    const text = typeof block.content === 'string' ? block.content : textOf(block.content), saved = result?.persisted && path.resolve(projects, result.persisted);
    if (!text.startsWith('<persisted-output>') || !saved || !inside(projects, saved) || path.basename(path.dirname(saved)) !== 'tool-results') return text;
    return readFile(saved, 'utf8').catch(() => text);
  };
  for (const [index, record] of chain.entries()) {
    const at = millis(record.timestamp), message = record.message ?? {};
    if (record.subtype === 'compact_boundary') {
      flush();
      const summary = chain.slice(index + 1).find(next => next.type !== 'system');
      rows.compaction(summary?.isCompactSummary ? textOf(summary.message?.content) : '', at, {tokensBefore: record.compactMetadata?.preTokens});
      continue;
    }
    if (record.type === 'assistant') {
      // Claude Code writes an API error as a stand-in reply: the turn's failure, never the reply.
      if (typeof record.error === 'string' || record.isApiErrorMessage === true) { flush(); rows.failed(textOf(message.content) || record.error, at); rows.mark(record.uuid); continue; }
      const model = message.model !== '<synthetic>' ? message.model : undefined;
      if (usage?.id !== message.id) { flush(); usage = {id: message.id}; }
      if (message.usage) Object.assign(usage, message.usage, {model, output_tokens: Math.max(usage.output_tokens ?? 0, message.usage.output_tokens ?? 0)});
      for (const block of blocksOf(message.content)) {
        if (block?.type === 'text') rows.text(block.text, at, {model});
        else if (block?.type === 'thinking') rows.thinking(block.thinking, at, {model, signature: block.signature});
        else if (block?.type === 'tool_use' && !LOOKUP_TOOLS.has(block.name)) {
          calls.set(block.id, block.name);
          rows.call(block.id, block.name, block.input, at, {model});
        }
      }
      rows.mark(record.uuid);
      continue;
    }
    if (record.type !== 'user' || record.isCompactSummary) continue;
    const results = blocksOf(message.content).filter(block => block?.type === 'tool_result');
    if (!results.length) {
      const prompt = promptOf(record);
      if (prompt) { flush(); rows.user(prompt, at); }
      continue;
    }
    flush();
    for (const block of results) {
      if (!calls.has(block.tool_use_id)) continue;
      const images = Array.isArray(block.content) ? block.content.flatMap(image) : [];
      let output = await outputOf(block, record.result), isError = block.is_error === true, agent;
      if (SUBAGENT_TOOLS.has(calls.get(block.tool_use_id))) {
        const file = record.result?.agentId ? path.join(sessionDir, 'subagents', `agent-${record.result.agentId}.jsonl`) : agents.get(block.tool_use_id);
        const report = record.result?.async ? reports.get(block.tool_use_id) : undefined;
        if (report) { output = report.text || output; isError ||= report.status === 'failed'; }
        if (file && await statOf(file)) agent = {...await agentRun(session, file), ...report?.status === 'stopped' ? {interrupted: true} : {}};
      }
      rows.result(block.tool_use_id, output, at, {isError, images, agent});
    }
  }
  flush();
  return {turns: rows.done(), cwd: entry.cwd};
}

/** A live Claude Code process holding the session (`sessions/<pid>.json`), but Aux's own (`ctx.ours`: the Claude Code Aux
 * keeps running on a chat between its turns writes one too): taking a turn while its status is `busy` or the transcript
 * has just changed, else open and idle. */
async function owner(entry, store, ctx = {}) {
  const folder = path.join(store.root, 'sessions');
  for (const each of await listOf(folder)) {
    if (!each.name.endsWith('.json')) continue;
    const held = await readJson(path.join(folder, each.name));
    if (held?.sessionId !== entry.nativeId || !Number.isInteger(held.pid) || !alive(held.pid) || !(await othersOf([held.pid], ctx.ours)).length) continue;
    const info = await statOf(entry.path);
    const running = held.status === 'busy' || (info && Date.now() - info.mtimeMs < RUNNING_MS);
    return {state: running ? 'running' : 'openElsewhere', holder: HOLDER};
  }
  return {state: 'none'};
}

const strings = table => Object.fromEntries(Object.entries(table && typeof table === 'object' ? table : {}).filter(([, value]) => typeof value === 'string'));
/** An `mcpServers` entry as Aux adds a server: a command it starts, or a URL (`http`, `sse`) with its headers. */
function mcpServer(name, server) {
  if (!server || typeof server !== 'object') return undefined;
  if (typeof server.url === 'string') {
    const headers = strings(server.headers), shown = URL.canParse(server.url) ? `${new URL(server.url).origin}${new URL(server.url).pathname}` : server.url;
    return {id: `mcp:claude:${name}`, kind: 'mcpServer', label: name, detail: shown,
      value: {name, transport: server.type === 'sse' ? 'sse' : 'http', url: server.url, ...Object.keys(headers).length ? {headers} : {}}};
  }
  if (typeof server.command !== 'string' || !server.command) return undefined;
  const args = Array.isArray(server.args) ? server.args.map(String) : [], env = strings(server.env);
  return {id: `mcp:claude:${name}`, kind: 'mcpServer', label: name, detail: server.command,
    value: {name, transport: 'stdio', command: server.command, ...args.length ? {args} : {}, ...Object.keys(env).length ? {env} : {}, ...typeof server.cwd === 'string' ? {cwd: server.cwd} : {}}};
}

/** The MCP servers each Claude Code config configures (`.claude.json`: the person's own, then each project's; the
 * default config's first where two share a name), and the named config folders on disk that aren't Aux logins yet. */
async function setup(ctx) {
  const items = new Map();
  for (const store of await stores(ctx)) {
    const config = await readJson(store.env ? path.join(store.root, '.claude.json') : path.join(ctx.home, '.claude.json')) ?? {};
    const servers = [config.mcpServers, ...Object.values(config.projects ?? {}).map(project => project?.mcpServers)];
    for (const [name, server] of servers.flatMap(each => Object.entries(each && typeof each === 'object' ? each : {}))) {
      const item = mcpServer(name, server);
      if (item && !items.has(item.id)) items.set(item.id, item);
    }
    if (store.env && !store.loginId)
      items.set(`login:claude:${store.root}`, {id: `login:claude:${store.root}`, kind: 'login', label: path.basename(store.root), detail: tilde(store.root, ctx.home), value: {tool: 'claude', folder: store.root}});
  }
  return [...items.values()];
}

/** The title of a transcript read on its own (a file dropped on Aux): the one the catalog's row for it shows. */
async function title(file) {
  const info = await statOf(file);
  return info?.size ? titleOf(file, await tailOf(file, info.size), await statOf(path.join(sessionDirOf(file), 'custom-title.json'))) : undefined;
}

const command = extra => (entry, store) => ({argv: ['claude', '--resume', entry.nativeId, ...extra], ...store?.env ? {env: store.env} : {}, cwd: entry.cwd});

export default {
  tool: 'claude', label: 'Claude Code', provider: PROVIDER, stores, list,
  watch: store => [path.join(store.root, 'projects'), path.join(store.root, 'history.jsonl')],
  read, title, owner, resume: command([]), fork: command(['--fork-session']), setup,
};
