/* See THIRD_PARTY.md for applicable source credits. */
import {readdir, readFile} from 'node:fs/promises';
import path from 'node:path';
import {stripJsonc} from '../../../../../vendor/aux-daemon/namespaces/code-workspace.mjs';
import {holdersOf, othersOf, parseJson, pause, readJson, rowsOf, statOf, tablesOf, using} from '../files.mjs';
import {createTranscript, millis} from '../rows.mjs';

const PROVIDER = 'opencode-cli';
/** A turn OpenCode marked busy but hasn't written to for this long belongs to a server that ended without settling it. */
const STALE_MS = 30 * 60_000;
/** How long a database stays open after its last use: SQLite's read-only WAL open costs ~10 ms, and now and then ~200 ms
 * (it can't run the recovery a first connection does), so a scan's many reads share one connection. */

const tilde = (file, home) => file.startsWith(`${home}${path.sep}`) ? `~${file.slice(home.length)}` : file;
const inside = (folder, root) => Boolean(folder && root) && (folder === root || folder.startsWith(`${root}${path.sep}`));
const dataOf = ctx => path.join(ctx.env?.XDG_DATA_HOME || path.join(ctx.home, '.local', 'share'), 'opencode');
const modelName = model => {
  const value = typeof model === 'string' ? parseJson(model) : model;
  return value?.id ? (value.providerID ? `${value.providerID}/${value.id}` : String(value.id)) : undefined;
};

/** A v1 session's messages and parts in v2's shape: a user's text and inline files, a compaction with its summary (the
 * summary reply it pairs with is folded in), an assistant's text, reasoning and tools. */
function fromV1(messages, partsOf) {
  const folded = new Set(), out = [];
  for (const message of messages) {
    if (folded.has(message.id)) continue;
    const parts = partsOf(message.id), time = {created: millis(message.time?.created, message.at)};
    if (message.role === 'user') {
      if (parts.some(part => part.type === 'compaction')) {
        const summary = messages.find(each => each.role === 'assistant' && each.parentID === message.id && each.summary === true);
        if (summary) folded.add(summary.id);
        const text = summary && partsOf(summary.id).filter(part => part.type === 'text' && part.text).map(part => part.text).join('\n\n');
        if (text) out.push({id: message.id, type: 'compaction', data: {status: 'completed', summary: text, time}});
        continue;
      }
      const files = parts.filter(part => part.type === 'file' && part.url?.startsWith('data:')).map(part => ({uri: part.url, mime: part.mime}));
      const text = parts.filter(part => part.type === 'text' && !part.ignored && !part.synthetic).map(part => part.text).join('\n\n');
      out.push({id: message.id, type: 'user', data: {text, files, time}});
      continue;
    }
    if (message.role !== 'assistant') continue;
    const content = parts.flatMap(part => {
      if (part.type === 'text') return [{type: 'text', text: part.text}];
      if (part.type === 'reasoning') return [{type: 'reasoning', text: part.text, time: {created: part.time?.start}}];
      if (part.type !== 'tool') return [];
      const {state = {}} = part, base = {type: 'tool', id: part.callID, name: part.tool, time: {created: state.time?.start, ran: state.time?.start, completed: state.time?.end}};
      const files = (state.attachments ?? []).map(file => ({type: 'file', uri: file.url, mime: file.mime}));
      if (state.status === 'completed') return [{...base, state: {status: 'completed', input: state.input, content: [{type: 'text', text: state.output ?? ''}, ...files], metadata: state.metadata}}];
      if (state.status === 'error') return [{...base, state: {status: 'error', input: state.input, error: {message: state.error}, metadata: state.metadata}}];
      return [{...base, state: {status: 'error', input: state.input ?? {}, error: {type: 'tool.interrupted', message: 'The tool was interrupted.'}}}];
    });
    const error = message.error && {message: message.error.data?.message ?? message.error.name};
    out.push({id: message.id, type: 'assistant', data: {content, model: {providerID: message.providerID, id: message.modelID}, tokens: message.tokens, ...error ? {error} : {}, time}});
  }
  return out;
}

/** A session's messages in v2's shape, in order, from wherever it is kept. */
async function messagesOf(db, source, id, storage) {
  if (source === 'v2') {
    const parts = new Map(), messages = [];
    for (const row of db.prepare('SELECT message_id, data FROM session_part WHERE session_id = ? ORDER BY message_id, ordinal').iterate(id)) {
      await pause();
      const part = parseJson(row.data);
      if (part) parts.set(row.message_id, [...parts.get(row.message_id) ?? [], part]);
    }
    for (const row of db.prepare('SELECT id, type, time_created, data FROM session_message WHERE session_id = ? ORDER BY seq').iterate(id)) {
      await pause();
      const data = parseJson(row.data) ?? {};
      // An older build kept content inline; it follows the parts a newer one split out.
      if (row.type === 'assistant') data.content = [...parts.get(row.id) ?? [], ...Array.isArray(data.content) ? data.content : []];
      messages.push({id: row.id, type: row.type, data: {...data, time: {...data.time, created: millis(data.time?.created, row.time_created)}}});
    }
    return messages;
  }
  if (source === 'v1') {
    // The parts' order is their ids', which no index gives: only the ids are sorted, and each part's data read after.
    const parts = new Map(), dataOf = db.prepare('SELECT data FROM part WHERE id = ?');
    for (const row of await rowsOf(db.prepare('SELECT id, message_id FROM part WHERE session_id = ? ORDER BY id'), id)) {
      const part = parseJson(dataOf.get(row.id)?.data);
      if (part) parts.set(row.message_id, [...parts.get(row.message_id) ?? [], part]);
      await pause();
    }
    const messages = (await rowsOf(db.prepare('SELECT id, time_created, data FROM message WHERE session_id = ? ORDER BY time_created, id'), id))
      .flatMap(row => { const data = parseJson(row.data); return data ? [{...data, id: row.id, at: row.time_created}] : []; });
    return fromV1(messages, messageId => parts.get(messageId) ?? []);
  }
  const folder = path.join(storage, 'message', id), messages = [];
  for (const name of (await readdir(folder).catch(() => [])).sort()) {
    const message = await readJson(path.join(folder, name));
    if (message?.id) messages.push(message);
  }
  messages.sort((a, b) => (a.time?.created ?? 0) - (b.time?.created ?? 0) || a.id.localeCompare(b.id));
  const parts = new Map(await Promise.all(messages.map(async message => {
    const partFolder = path.join(storage, 'part', message.id), names = (await readdir(partFolder).catch(() => [])).sort();
    return [message.id, (await Promise.all(names.map(name => readJson(path.join(partFolder, name))))).filter(Boolean)];
  })));
  return fromV1(messages, messageId => parts.get(messageId) ?? []);
}

/* See THIRD_PARTY.md for applicable source credits. */
const unified = patch => { const start = patch.search(/^--- /m); return start > 0 ? patch.slice(start) : patch; };
/** A tool part as the raw call Aux draws: `[name, input, detail]`. Its sub-agent tool (`subagent`, v1 `task`) is Aux's
 * spawn; an edit's diffs are in its metadata (`files[].patch`, v1 `diff`). */
function callOf(part) {
  const state = part.state ?? {}, input = typeof state.input === 'string' ? parseJson(state.input) ?? {input: state.input} : state.input ?? {};
  if (part.name === 'subagent' || part.name === 'task')
    return ['Task', {description: input.description ?? '', prompt: input.prompt ?? '', subagent_type: input.agent ?? input.subagent_type}];
  const files = state.metadata?.files?.filter?.(file => typeof file?.patch === 'string') ?? [];
  const changes = files.length ? files.map(file => ({path: file.file ?? file.filePath ?? file.path, kind: file.status === 'added' ? 'add' : file.status === 'deleted' ? 'delete' : 'update', diff: unified(file.patch)}))
    : typeof state.metadata?.diff === 'string' && input.filePath ? [{path: input.filePath, kind: 'update', diff: unified(state.metadata.diff)}] : [];
  return [part.name, input, changes.length ? {changes} : undefined];
}
const childOf = part => part.state?.metadata?.sessionID ?? part.state?.metadata?.sessionId;

/** Renders a session's messages into `t`. `media(file)` gives a file's image block (its base64 `data`, or its `uri`: a
 * data URL or a `media:` blob); `agentOf(part, child)` a sub-agent tool's run. */
async function render(t, messages, {media, agentOf}) {
  let failed = false;
  for (const {id, type, data} of messages) {
    await pause();
    const at = data.time?.created;
    switch (type) {
      case 'user': {
        const images = (data.files ?? []).flatMap(media);
        t.user([...data.text ? [{type: 'text', text: data.text}] : [], ...images], at);
        failed = false;
        break;
      }
      case 'assistant': {
        const model = modelName(data.model);
        for (const part of data.content ?? []) {
          if (part.type === 'text') t.text(part.text, at, {model});
          else if (part.type === 'reasoning') t.thinking(part.text, millis(part.time?.created, at), {model});
          else if (part.type === 'tool' && part.id) {
            const [name, input, detail] = callOf(part), state = part.state ?? {};
            t.call(part.id, name, input, millis(part.time?.created, at), {model, detail});
            if (state.status !== 'completed' && state.status !== 'error') continue;
            const content = state.content ?? [], text = content.filter(each => each.type === 'text').map(each => each.text).join('\n');
            const images = content.filter(each => each.type === 'file').flatMap(media);
            const isError = state.status === 'error', child = childOf(part);
            t.result(part.id, isError ? [state.error?.message, text].filter(Boolean).join('\n') : text, millis(part.time?.completed, at),
              {isError, images, ...child ? {agent: await agentOf(part, child)} : {}});
          }
        }
        const tokens = data.tokens;
        if (tokens) t.usage({input: tokens.input, output: (tokens.output ?? 0) + (tokens.reasoning ?? 0), cacheRead: tokens.cache?.read, cacheWrite: tokens.cache?.write}, {model});
        if (data.error) { t.failed(data.error.message ?? data.error.type, at); failed = true; }
        t.mark(id);
        break;
      }
      case 'compaction': if (data.status === 'completed' && data.summary) t.compaction(data.summary, at); break;
      case 'shell':
        t.call(id, 'Bash', {command: data.command}, at);
        if (data.status !== 'running') t.result(id, data.output?.output ?? '', millis(data.time?.completed, at), {isError: Number.isInteger(data.exit) && data.exit !== 0});
        break;
      // A turn that ended in an error no reply recorded (a provider's refusal before it answered).
      case 'idle': if (data.outcome === 'failed' && data.error && !failed) { t.failed(data.error.message ?? data.error.type, at); failed = true; } break;
    }
  }
}

async function stores(ctx) {
  const data = dataOf(ctx), given = ctx.env?.OPENCODE_DB;
  const root = given && given !== ':memory:' ? path.resolve(data, given) : path.join(data, 'opencode.db');
  if (!await statOf(root) && !await statOf(path.join(data, 'storage'))) return [];
  const env = {...ctx.env?.XDG_DATA_HOME ? {XDG_DATA_HOME: ctx.env.XDG_DATA_HOME} : {}, ...given ? {OPENCODE_DB: given} : {}};
  return [{id: `opencode:${tilde(root, ctx.home)}`, root, ...Object.keys(env).length ? {env} : {}}];
}

/** The legacy JSON tree's sessions not already in the database (`storage/session/<projectID>/<sessionID>.json`), as
 * `entryOf` makes them; one whose `sig` is unchanged since the last scan is given back as it was. */
async function jsonSessions(storage, seen, known, entryOf) {
  const entries = [];
  for (const project of await readdir(path.join(storage, 'session')).catch(() => [])) {
    const folder = path.join(storage, 'session', project);
    for (const name of await readdir(folder).catch(() => [])) {
      const file = path.join(folder, name), info = await readJson(file);
      if (!info?.id || seen.has(info.id)) continue;
      const last = known?.get(info.id);
      if (last && last.sig === String(info.time?.updated)) { entries.push(last); continue; }
      const messages = path.join(storage, 'message', info.id);
      const roles = await Promise.all((await readdir(messages).catch(() => [])).map(each => readJson(path.join(messages, each))));
      entries.push({...entryOf({id: info.id, parent_id: info.parentID, title: info.title, directory: info.directory, time_created: info.time?.created,
        time_updated: info.time?.updated, turns: roles.filter(message => message?.role === 'user').length}, 'json'), path: file});
    }
  }
  return entries;
}

/** A session as `opencode export` writes it (`{info, messages: [{info, parts}]}`, v1's shape), drawn like one in the
 * store: a dropped file (native-sessions/import-file.mjs). */
export async function readExport(exported) {
  const info = exported?.info ?? {}, messages = (Array.isArray(exported?.messages) ? exported.messages : []).filter(each => each?.info?.id);
  const parts = new Map(messages.map(each => [each.info.id, Array.isArray(each.parts) ? each.parts : []]));
  const t = createTranscript({provider: PROVIDER, cwd: info.directory});
  const media = ({uri, mime}) => (mime ?? '').startsWith('image/') && typeof uri === 'string' && uri.startsWith('data:') && uri.slice(0, uri.indexOf(',')).endsWith(';base64')
    ? [{type: 'image', data: uri.slice(uri.indexOf(',') + 1), mimeType: mime}] : [];
  await render(t, fromV1(messages.map(each => each.info), id => parts.get(id) ?? []), {media, agentOf: async () => undefined});
  return {turns: t.done(), cwd: info.directory, entry: {nativeId: String(info.id ?? ''), title: info.title, cwd: info.directory,
    created: millis(info.time?.created, undefined), lastActive: millis(info.time?.updated, undefined)}};
}

export default {
  tool: 'opencode',
  label: 'OpenCode',
  provider: PROVIDER,
  stores,

  async list(store, ctx) {
    const found = await using(store.root, async db => {
      const tables = tablesOf(db);
      // Each count is answered by session_message's (session_id, type, seq) index.
      const v2 = tables.has('session_v2') ? await rowsOf(db.prepare(`SELECT s.id, s.parent_id, s.fork_session_id, s.title, s.directory, s.time_created, s.time_updated, s.model,
        (SELECT count(*) FROM session_message m WHERE m.session_id = s.id AND m.type = 'user') turns FROM session_v2 s`)) : [];
      const v1 = tables.has('session') && tables.has('message') ? await rowsOf(db.prepare(`SELECT s.id, s.parent_id, s.title, s.directory, s.time_created, s.time_updated, s.model,
        (SELECT count(*) FROM message m WHERE m.session_id = s.id AND json_extract(m.data, '$.role') = 'user') turns FROM session s
        ${tables.has('session_v2') ? 'WHERE s.id NOT IN (SELECT id FROM session_v2)' : ''}`)) : [];
      return {v2, v1};
    }) ?? {v2: [], v1: []};
    const entryOf = (row, source) => ({
      nativeId: row.id, title: row.title || undefined, cwd: row.directory, created: millis(row.time_created), lastActive: millis(row.time_updated),
      turns: row.turns ?? 0, ...modelName(row.model) ? {model: modelName(row.model)} : {}, ...row.parent_id ? {parentId: row.parent_id} : {},
      ...inside(row.directory, ctx.runRoot) ? {aux: true} : {}, path: store.root, sig: String(row.time_updated),
      data: {source, ...row.fork_session_id ? {forkOf: row.fork_session_id} : {}},
    });
    const entries = [...found.v2.map(row => entryOf(row, 'v2')), ...found.v1.map(row => entryOf(row, 'v1'))];
    const seen = new Set(entries.map(entry => entry.nativeId));
    return [...entries, ...await jsonSessions(path.join(dataOf(ctx), 'storage'), seen, ctx.known, entryOf)];
  },

  watch(store) {
    return [store.root, `${store.root}-wal`, path.join(path.dirname(store.root), 'storage')];
  },

  async read(entry, store, ctx) {
    const source = entry.data?.source ?? 'v2', storage = path.join(dataOf(ctx), 'storage');
    const t = createTranscript({provider: PROVIDER, model: entry.model, cwd: entry.cwd});
    const work = async db => {
      const blobs = new Map(), blob = db && tablesOf(db).has('blob') ? db.prepare('SELECT data FROM blob WHERE hash = ?') : undefined;
      const media = ({data, uri, mime}) => {
        if (!(mime ?? '').startsWith('image/')) return [];
        if (typeof data === 'string' && data) return [{type: 'image', data, mimeType: mime}];
        if (typeof uri !== 'string') return [];
        if (uri.startsWith('data:')) { const comma = uri.indexOf(','); return comma > 0 && uri.slice(0, comma).endsWith(';base64') ? [{type: 'image', data: uri.slice(comma + 1), mimeType: mime}] : []; }
        const hash = uri.startsWith('media:') && blob ? uri.slice(6) : undefined;
        if (hash && !blobs.has(hash)) { const row = blob.get(hash); blobs.set(hash, row && Buffer.from(row.data).toString('base64')); }
        return hash && blobs.get(hash) ? [{type: 'image', data: blobs.get(hash), mimeType: mime}] : [];
      };
      const agentOf = async (part, child) => {
        const messages = (await messagesOf(db, source, child, storage)).filter(message => message.type === 'assistant');
        const model = modelName(messages.at(-1)?.data.model);
        return {startedAt: millis(part.time?.ran ?? part.time?.created, undefined), endedAt: millis(part.time?.completed, undefined),
          calls: messages.flatMap(message => message.data.content ?? []).filter(each => each.type === 'tool').map(each => callOf(each).slice(0, 2)),
          ...model ? {model} : {}, ...part.state?.error?.type === 'tool.interrupted' ? {interrupted: true} : {}};
      };
      await render(t, await messagesOf(db, source, entry.nativeId, storage), {media, agentOf});
      return true;
    };
    // A JSON-tree session needs no database.
    if (!await using(store.root, work) && source === 'json') await work(undefined);
    return {turns: t.done(), ...entry.cwd ? {cwd: entry.cwd} : {}};
  },

  /* See THIRD_PARTY.md for applicable source credits. */
  async owner(entry, store, ctx = {}) {
    if ((entry.data?.source ?? 'v2') !== 'v2') return {state: 'none'};
    const row = await using(store.root, db => db.prepare('SELECT time_busy, time_idle, time_suspended, time_updated FROM session_v2 WHERE id = ?').get(entry.nativeId));
    const running = row && row.time_busy !== null && row.time_busy > (row.time_idle ?? -1) && row.time_suspended === null && Date.now() - row.time_updated < STALE_MS;
    if (!running) return {state: 'none'};
    if (ctx.ours) {
      const pids = [...new Set((await Promise.all([store.root, `${store.root}-wal`].map(file => holdersOf(file)))).flat())];
      if (pids.length && !(await othersOf(pids, ctx.ours)).length) return {state: 'none'};
      if (!pids.length && ctx.lastWriteAt && row.time_updated <= ctx.lastWriteAt + 1500) return {state: 'none'};
    }
    return {state: 'running', holder: 'OpenCode'};
  },

  /** `-s` continues a v2 session. OpenCode no longer reads v1 sessions, and `-s` would make a new empty one under the
   * same id, so one of those opens OpenCode in its folder. */
  resume(entry, store) {
    const argv = (entry.data?.source ?? 'v2') === 'v2' ? ['opencode', '-s', entry.nativeId] : ['opencode'];
    return {argv, ...store.env ? {env: store.env} : {}, cwd: entry.cwd};
  },

  /* See THIRD_PARTY.md for applicable source credits. */
  fork(entry, store) {
    if ((entry.data?.source ?? 'v2') !== 'v2') return undefined;
    return {argv: ['opencode', 'mini', '-s', entry.nativeId, '--fork'], ...store.env ? {env: store.env} : {}, cwd: entry.cwd};
  },

  /* See THIRD_PARTY.md for applicable source credits. */
  async setup(ctx) {
    const items = [], env = ctx.env ?? {};
    const configDir = env.OPENCODE_CONFIG_DIR || path.join(env.XDG_CONFIG_HOME || path.join(ctx.home, '.config'), 'opencode');
    const servers = {};
    for (const file of [path.join(configDir, 'opencode.jsonc'), path.join(configDir, 'opencode.json'), env.OPENCODE_CONFIG].filter(Boolean)) {
      const config = parseJson(stripJsonc(await readFile(file, 'utf8').catch(() => '')));
      Object.assign(servers, config?.mcp?.servers && typeof config.mcp.servers === 'object' ? config.mcp.servers
        : Object.fromEntries(Object.entries(config?.mcp ?? {}).filter(([, server]) => server && typeof server === 'object' && server.type)));
    }
    const resolve = value => typeof value === 'string' ? value.replace(/\{env:([^}]+)\}/g, (whole, name) => env[name] ?? whole) : value;
    const values = record => Object.fromEntries(Object.entries(record ?? {}).map(([key, value]) => [key, resolve(value)]));
    for (const [name, server] of Object.entries(servers)) {
      if (server.disabled === true || server.enabled === false) continue;
      const [command, ...args] = [].concat(server.command ?? []);
      const value = server.type === 'remote' ? {name, transport: 'http', url: server.url, headers: values(server.headers)}
        : {name, transport: 'stdio', command, args, env: values(server.environment), ...server.cwd ? {cwd: server.cwd} : {}};
      items.push({id: `mcp:opencode:${name}`, kind: 'mcpServer', label: name, detail: value.url ?? [command, ...args].join(' '), value});
    }
    const keys = new Map();
    for (const [provider, auth] of Object.entries(await readJson(path.join(dataOf(ctx), 'auth.json')) ?? {}))
      if (auth?.type === 'api' && typeof auth.key === 'string' && auth.key) keys.set(provider, auth.key);
    const [store] = await stores(ctx);
    const rows = store && await using(store.root, db => tablesOf(db).has('credential')
      ? db.prepare(`SELECT integration_id provider, json_extract(value, '$.key') key FROM credential
          WHERE json_extract(value, '$.type') = 'key' AND integration_id IS NOT NULL ORDER BY coalesce(active, 0), time_updated`).all() : []);
    // The active key of a provider is read last, so it is the one kept.
    for (const row of rows ?? []) if (row.key) keys.set(row.provider, row.key);
    for (const [provider, key] of keys) items.push({id: `key:opencode:${provider}`, kind: 'providerKey', label: provider, detail: `${provider} API key`, value: {provider, key}});
    return items;
  },
};
