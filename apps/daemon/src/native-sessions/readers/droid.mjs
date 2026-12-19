import path from 'node:path';
import {eachJsonLine, holdersOf, inPool, linesOf, listOf, othersOf, readHead, readJson, statOf} from '../files.mjs';
import {createTranscript, millis} from '../rows.mjs';

const PROVIDER = 'droid-cli';
/** A session written this recently is taking a turn: Droid leaves no lock or registry of open sessions. */
const RUNNING_MS = 5000;

const inside = (root, folder) => !!root && typeof folder === 'string' && (folder === root || folder.startsWith(root.endsWith(path.sep) ? root : root + path.sep));
const settingsOf = file => readJson(file.replace(/\.jsonl$/, '.settings.json'));
/** Droid's token counts as Aux's. */
const usageOf = used => ({input: used?.inputTokens, output: (used?.outputTokens ?? 0) + (used?.thinkingTokens ?? 0), cacheRead: used?.cacheReadTokens, cacheWrite: used?.cacheCreationTokens});
const image = block => block?.type === 'image' && block.source?.data ? [{type: 'image', data: block.source.data, mimeType: block.source.media_type || 'image/png'}] : [];
const textOf = content => typeof content === 'string' ? content : (Array.isArray(content) ? content : []).map(part => part?.type === 'text' ? part.text ?? '' : '').join('');

/** The session's records, and the ids of the messages on its active branch (the last message's ancestors). */
async function recordsOf(file) {
  const records = [], parents = new Map();
  let leaf;
  await eachJsonLine(file, record => {
    records.push(record);
    if (record.type === 'message' && record.id) { parents.set(record.id, record.parentId); leaf = record.id; }
  });
  const branch = new Set();
  for (let id = leaf; id && !branch.has(id); id = parents.get(id)) branch.add(id);
  return {records, branch};
}

/** A sub-agent's run, from its own session. */
async function agentRun(file) {
  const {records, branch} = await recordsOf(file), settings = await settingsOf(file);
  const messages = records.filter(record => record.type === 'message' && branch.has(record.id));
  return {startedAt: millis(messages[0]?.timestamp), ...messages.length ? {endedAt: millis(messages.at(-1).timestamp)} : {},
    ...settings?.model ? {model: settings.model} : {},
    calls: messages.flatMap(record => (Array.isArray(record.message?.content) ? record.message.content : []).filter(block => block?.type === 'tool_use').map(block => [block.name, block.input]))};
}

export default {
  tool: 'droid', label: 'Droid', provider: PROVIDER,
  async stores({home}) {
    const root = path.join(home, '.factory', 'sessions');
    return await statOf(root) ? [{id: 'droid:~/.factory', root}] : [];
  },
  async list(store, ctx) {
    const files = [], entries = [];
    await inPool(await listOf(store.root), async folder => {
      for (const name of await listOf(path.join(store.root, folder))) if (name.endsWith('.jsonl')) files.push(path.join(store.root, folder, name));
    });
    await inPool(files, async file => {
      const [info, settingsInfo] = await Promise.all([statOf(file), statOf(file.replace(/\.jsonl$/, '.settings.json'))]);
      if (!info) return;
      const nativeId = path.basename(file, '.jsonl'), sig = `${info.mtimeMs}:${info.size}:${settingsInfo?.mtimeMs ?? 0}`, known = ctx.known?.get(nativeId);
      if (known?.sig === sig) return entries.push(known);
      const head = await readHead(file), records = linesOf(head), start = records.find(record => record.type === 'session_start');
      // A session nothing was said in (Droid writes its start line when it opens one) is no chat.
      if (!start || (records.length === 1 && Buffer.byteLength(head) >= info.size)) return;
      const settings = await settingsOf(file), cwd = start.cwd ?? '';
      entries.push({nativeId, ...start.title ? {title: start.title} : {}, cwd, created: info.birthtimeMs, lastActive: info.mtimeMs, turns: 0,
        ...settings?.model ? {model: settings.model} : {}, ...start.callingSessionId ? {parentId: start.callingSessionId} : {},
        ...inside(ctx.runRoot, cwd) ? {aux: true} : {}, path: file, sig, ...start.callingToolUseId ? {data: {calledBy: start.callingToolUseId}} : {}});
    });
    // A parent reads its sub-agents' sessions as the runs of the calls that started them.
    const children = new Map();
    for (const entry of entries) if (entry.parentId && entry.data?.calledBy) children.set(entry.parentId, {...children.get(entry.parentId), [entry.data.calledBy]: entry.path});
    return entries.map(entry => children.has(entry.nativeId) ? {...entry, data: {...entry.data, children: children.get(entry.nativeId)}} : entry);
  },
  watch: store => [store.root],
  async read(entry) {
    const {records, branch} = await recordsOf(entry.path), settings = await settingsOf(entry.path);
    const rows = createTranscript({provider: PROVIDER, model: settings?.model, cwd: entry.cwd}), children = entry.data?.children ?? {}, tasks = new Set();
    for (const record of records) {
      const at = millis(record.timestamp);
      if (record.type === 'compaction_state') { rows.compaction(record.summaryText, at); continue; }
      if (record.type !== 'message' || !branch.has(record.id) || record.message?.visibility === 'llm_only') continue;
      const {role, content, modelId} = record.message, blocks = typeof content === 'string' ? [{type: 'text', text: content}] : Array.isArray(content) ? content : [];
      if (role === 'assistant') for (const block of blocks) {
        if (block?.type === 'text') rows.text(block.text, at, {model: modelId});
        else if (block?.type === 'thinking') rows.thinking(block.thinking, at, {model: modelId, signature: block.signature});
        else if (block?.type === 'tool_use') {
          rows.call(block.id, block.name, block.input, at, {model: modelId});
          if (block.name === 'Task') tasks.add(block.id);
        }
      } else if (role === 'user') {
        const results = blocks.filter(block => block?.type === 'tool_result');
        for (const block of results) {
          const parts = Array.isArray(block.content) ? block.content : [];
          const agent = tasks.has(block.tool_use_id) && children[block.tool_use_id] ? await agentRun(children[block.tool_use_id]) : undefined;
          rows.result(block.tool_use_id, textOf(block.content), at, {isError: block.is_error === true, images: parts.flatMap(image), agent});
        }
        if (!results.length) rows.user(blocks.flatMap(block => block?.type === 'text' ? [{type: 'text', text: block.text}] : image(block)), at);
      }
      rows.mark(record.id);
    }
    // Droid keeps the session's token total, not each reply's: it goes with the last reply.
    if (settings?.tokenUsage) rows.usage(usageOf(settings.tokenUsage), {model: settings.model});
    return {turns: rows.done(), cwd: entry.cwd};
  },
  async owner(entry, _store, ctx = {}) {
    const info = await statOf(entry.path);
    if (!info) return {state: 'none'};
    if (ctx.ours) {
      const pids = await holdersOf(entry.path);
      if (pids.length) {
        if (!(await othersOf(pids, ctx.ours)).length) return {state: 'none'};
        return {state: Date.now() - info.mtimeMs < RUNNING_MS ? 'running' : 'openElsewhere', holder: 'Droid'};
      }
      if (ctx.lastWriteAt && info.mtimeMs <= ctx.lastWriteAt + 1500) return {state: 'none'};
    }
    return Date.now() - info.mtimeMs < RUNNING_MS ? {state: 'running', holder: 'Droid'} : {state: 'none'};
  },
  resume: entry => ({argv: ['droid', '--resume', entry.nativeId], cwd: entry.cwd}),
  fork: entry => ({argv: ['droid', '--fork', entry.nativeId], cwd: entry.cwd}),
};
