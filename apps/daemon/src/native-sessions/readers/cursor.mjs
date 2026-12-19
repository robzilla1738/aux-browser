import path from 'node:path';
import {holdersOf, inPool, listOf, othersOf, pause, readJson, statOf, withDatabase} from '../files.mjs';
import {createTranscript} from '../rows.mjs';

const PROVIDER = 'cursor-cli';
/** A chat whose write-ahead log changed this recently is taking a turn: Cursor keeps no registry of open chats. */
const RUNNING_MS = 5000;
const ROLES = new Set(['system', 'user', 'assistant', 'tool']);
/** How every message blob starts; the store also keeps files' contents, which are left unread. */
const MESSAGE = Buffer.from('{"role":"');

const inside = (root, folder) => !!root && typeof folder === 'string' && (folder === root || folder.startsWith(root.endsWith(path.sep) ? root : root + path.sep));
const parse = text => { try { return JSON.parse(text); } catch { return undefined; } };
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const STAMP = /^\w+, (\w{3}) (\d{1,2}), (\d{4}), (\d{1,2}):(\d{2}) ([AP]M) \(UTC(?:([+-])(\d{1,2})(?::(\d{2}))?)?\)$/;
/** The time a `<timestamp>` names, as Cursor writes one ("Tuesday, Dec 1, 2026, 10:01 AM (UTC-6)"): the person's clock
 * then, in the offset it gives. `Date.parse` takes the offset in brackets for a comment and reads the clock in this Mac's
 * zone. Undefined for any other text. */
function stampMillis(stamp) {
  const found = STAMP.exec(stamp.trim()), month = MONTHS.indexOf(found?.[1]);
  if (!found || month < 0) return undefined;
  const [, , day, year, hour, minute, half, sign, hours = '0', minutes = '0'] = found;
  const offset = (sign === '-' ? -1 : 1) * (Number(hours) * 60 + Number(minutes));
  return Date.UTC(Number(year), month, Number(day), Number(hour) % 12 + (half === 'PM' ? 12 : 0), Number(minute)) - offset * 60_000;
}
/** The chat's own record (`meta` row 0, JSON as hex). */
const chatMeta = database => {
  const value = database.prepare("SELECT value FROM meta WHERE key = '0'").get()?.value;
  return parse(Buffer.from(typeof value === 'string' ? value : Buffer.from(value ?? []).toString('utf8'), 'hex').toString('utf8'));
};

/** The blob ids a root lists in its field 1 (length-delimited, 32 bytes each), in order. Only as much protobuf as that
 * takes is read: varint keys, and the lengths and values of the four wire types. */
function rootMessages(buffer) {
  const ids = [];
  let at = 0;
  const varint = () => {
    let value = 0, shift = 0, byte;
    do { byte = buffer[at++]; value += (byte & 0x7f) * 2 ** shift; shift += 7; } while (byte & 0x80 && at < buffer.length);
    return value;
  };
  while (at < buffer.length) {
    const key = varint(), field = Math.floor(key / 8), wire = key % 8;
    if (wire === 0) varint();
    else if (wire === 1) at += 8;
    else if (wire === 5) at += 4;
    else if (wire === 2) {
      const length = varint();
      if (field === 1 && length === 32) ids.push(buffer.subarray(at, at + length).toString('hex'));
      at += length;
    } else break;
  }
  return ids;
}

/** The chat's own record and every message of it, in order. Every blob is visited, so the whole store is read first. */
async function messagesOf(file) {
  const found = await withDatabase(file, async database => {
    const meta = chatMeta(database) ?? {}, root = meta.latestRootBlobId, listed = root ? rootMessages(Buffer.from(database.prepare('SELECT data FROM blobs WHERE id = ?').get(root)?.data ?? [])) : [];
    const messages = new Map();
    for (const {id, data} of database.prepare('SELECT id, data FROM blobs ORDER BY rowid').iterate()) {
      const bytes = typeof data === 'string' ? Buffer.from(data) : Buffer.from(data.buffer, data.byteOffset, data.byteLength);
      if (bytes.subarray(0, MESSAGE.length).equals(MESSAGE)) {
        const message = parse(bytes.toString('utf8'));
        if (ROLES.has(message?.role)) messages.set(id, message);
      }
      await pause();
    }
    const kept = new Set(listed);
    const earlier = [...messages].filter(([id]) => !kept.has(id)).map(([, message]) => message);
    return {meta, messages: [...earlier, ...listed.flatMap(id => messages.has(id) ? [messages.get(id)] : [])]};
  }, {whole: true});
  if (!found) throw Object.assign(Error('This Cursor chat\'s store can\'t be opened.'), {code: 'ENOENT'});
  return found;
}

const partsOf = content => typeof content === 'string' ? [{type: 'text', text: content}] : Array.isArray(content) ? content : [];
/** A picture in the AI SDK's shape: base64 text, or bytes Cursor kept as `{__type: 'Uint8Array', hex}`. */
const imageOf = part => {
  const value = part.image ?? part.data, data = typeof value === 'string' ? value : value?.hex ? Buffer.from(value.hex, 'hex').toString('base64') : '';
  return data && !/^https?:/.test(data) ? [{type: 'image', data, mimeType: part.mimeType || part.mediaType || 'image/png'}] : [];
};
/** What the person said in a message Cursor wrapped: their `<user_query>`, or text Cursor put no tag around. Messages
 * that are only Cursor's context (`<user_info>`, reminders, notifications) say nothing. */
function spoken(text) {
  const queries = [...text.matchAll(/<user_query>\n?([\s\S]*?)\n?<\/user_query>/g)].map(match => match[1]);
  return queries.length ? queries.join('\n') : /^\s*</.test(text) ? '' : text;
}
const SUMMARY = /^\s*<(?:conversation_)?summary>/;

/** A chat's turns. `children`: sub-agent chats by the call that started them. */
async function transcriptOf(file, {cwd, created, children = {}}) {
  const {meta, messages} = await messagesOf(file), rows = createTranscript({provider: PROVIDER, model: meta.lastUsedModel, cwd}), tasks = new Set();
  let at = created;
  for (const message of messages) {
    const parts = partsOf(message.content), cursor = message.providerOptions?.cursor ?? {};
    if (message.role === 'user') {
      const texts = parts.filter(part => part?.type === 'text').map(part => part.text ?? '');
      const stamp = texts.map(text => /<timestamp>([^<]+)<\/timestamp>/.exec(text)?.[1]).find(Boolean);
      at = (stamp && stampMillis(stamp)) ?? at;
      if (cursor.isSummary || texts.some(text => SUMMARY.test(text))) { rows.compaction(texts.join('\n'), at); continue; }
      const said = texts.map(spoken).filter(Boolean).join('\n'), images = parts.flatMap(part => part?.type === 'image' ? imageOf(part) : []);
      if (!said && !images.length) continue;
      rows.user([...said ? [{type: 'text', text: said}] : [], ...images], at);
    } else if (message.role === 'assistant') for (const part of parts) {
      const replyModel = part.providerOptions?.cursor?.modelName;
      if (part?.type === 'text') rows.text(part.text, at, {model: replyModel});
      else if (part?.type === 'reasoning') rows.thinking(part.text, at, {model: replyModel});
      else if (part?.type === 'redacted-reasoning') rows.thinking('', at, {model: replyModel, signature: true});
      else if (part?.type === 'tool-call') {
        rows.call(part.toolCallId, part.toolName, part.args, at, {model: replyModel});
        if (part.toolName === 'Task') tasks.add(part.toolCallId);
      }
    } else if (message.role === 'tool') for (const part of parts) {
      if (part?.type !== 'tool-result') continue;
      const extra = Array.isArray(part.experimental_content) ? part.experimental_content : [];
      const output = part.result ?? extra.filter(each => each?.type === 'text').map(each => each.text).join('\n');
      const agent = tasks.has(part.toolCallId) && children[part.toolCallId] ? await agentRun(children[part.toolCallId]) : undefined;
      rows.result(part.toolCallId, output, at, {images: extra.flatMap(each => each?.type === 'image' ? imageOf(each) : []), agent});
    }
    if (message.id) rows.mark(message.id);
  }
  return rows.done();
}

/** A sub-agent chat's run: when it ran, its model, its calls. */
async function agentRun(dir) {
  const file = path.join(dir, 'store.db'), [meta, info] = await Promise.all([readJson(path.join(dir, 'meta.json')), statOf(file)]);
  const {meta: own, messages} = await messagesOf(file);
  return {startedAt: meta?.createdAtMs ?? own.createdAt ?? info?.birthtimeMs ?? 0, ...info ? {endedAt: meta?.updatedAtMs ?? info.mtimeMs} : {},
    ...own.lastUsedModel ? {model: own.lastUsedModel} : {},
    calls: messages.flatMap(message => message.role === 'assistant' ? partsOf(message.content).filter(part => part?.type === 'tool-call').map(part => [part.toolName, part.args]) : [])};
}

export default {
  tool: 'cursor', label: 'Cursor', provider: PROVIDER,
  async stores({home}) {
    const root = path.join(home, '.cursor', 'chats');
    return await statOf(root) ? [{id: 'cursor:~/.cursor', root}] : [];
  },
  async list(store, ctx) {
    const chats = [], entries = [];
    await inPool(await listOf(store.root), async workspace => {
      for (const nativeId of await listOf(path.join(store.root, workspace))) chats.push([nativeId, path.join(store.root, workspace, nativeId)]);
    });
    await inPool(chats, async ([nativeId, dir]) => {
      const file = path.join(dir, 'store.db');
      // A chat with no store has no conversation.
      const [info, wal, metaInfo] = await Promise.all([statOf(file), statOf(`${file}-wal`), statOf(path.join(dir, 'meta.json'))]);
      if (!info) return;
      const sig = `${info.mtimeMs}:${info.size}:${wal?.mtimeMs ?? 0}:${metaInfo?.mtimeMs ?? 0}`, known = ctx.known?.get(nativeId);
      if (known?.sig === sig) return entries.push(known);
      const meta = await readJson(path.join(dir, 'meta.json')) ?? {}, cwd = meta.cwd ?? '';
      // Only a sub-agent's chat (one Cursor gave no meta.json, or marked) is opened: its parent is named in the store.
      const sub = !metaInfo || meta.isSubagent ? (await withDatabase(file, chatMeta))?.subagentInfo : undefined;
      entries.push({nativeId, ...meta.title ? {title: meta.title} : {}, cwd, created: meta.createdAtMs ?? info.birthtimeMs,
        lastActive: Math.max(meta.updatedAtMs ?? 0, wal?.mtimeMs ?? 0, info.mtimeMs), turns: 0,
        ...sub?.parentAgentId ? {parentId: sub.parentAgentId, data: {calledBy: sub.toolCallId}} : {}, ...inside(ctx.runRoot, cwd) ? {aux: true} : {}, path: dir, sig});
    });
    // A sub-agent's chat may have no meta.json: it works in its parent's folder. A parent reads its sub-agents' chats as
    // the runs of the calls that started them.
    const byId = new Map(entries.map(entry => [entry.nativeId, entry])), children = new Map();
    for (const entry of entries) if (entry.parentId && entry.data?.calledBy) children.set(entry.parentId, {...children.get(entry.parentId), [entry.data.calledBy]: entry.path});
    return entries.map(entry => {
      const parent = byId.get(entry.parentId), cwd = entry.cwd || parent?.cwd || '';
      return {...entry, cwd, ...parent?.aux ? {aux: true} : {}, ...children.has(entry.nativeId) ? {data: {...entry.data, children: children.get(entry.nativeId)}} : {}};
    });
  },
  watch: store => [store.root],
  async read(entry) {
    const turns = await transcriptOf(path.join(entry.path, 'store.db'), {cwd: entry.cwd, created: entry.created, children: entry.data?.children});
    return {turns, cwd: entry.cwd};
  },
  async owner(entry, _store, ctx = {}) {
    const db = path.join(entry.path, 'store.db'), wal = path.join(entry.path, 'store.db-wal');
    const info = await statOf(wal);
    if (!info) return {state: 'none'};
    if (ctx.ours) {
      const pids = [...new Set((await Promise.all([db, wal].map(file => holdersOf(file)))).flat())];
      if (pids.length) {
        if (!(await othersOf(pids, ctx.ours)).length) return {state: 'none'};
        return {state: Date.now() - info.mtimeMs < RUNNING_MS ? 'running' : 'openElsewhere', holder: 'Cursor'};
      }
      // SQLite keeps store.db / store.db-wal open while Cursor is active; with zero holders after a
      // print-mode turn exits (or when Aux just wrote it), the WAL mtime alone is not an external holder.
      return {state: 'none'};
    }
    return Date.now() - info.mtimeMs < RUNNING_MS ? {state: 'running', holder: 'Cursor'} : {state: 'none'};
  },
  resume: entry => ({argv: ['cursor-agent', '--workspace', entry.cwd, '--resume', entry.nativeId], cwd: entry.cwd}),
};
