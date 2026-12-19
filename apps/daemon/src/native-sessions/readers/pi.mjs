import {readdir, realpath} from 'node:fs/promises';
import path from 'node:path';
import {holdersOf, jsonLines, linesOf, othersOf, readHead, readJson, readTail, statOf} from '../files.mjs';
import {createTranscript, millis} from '../rows.mjs';

/** The entries that can be the leaf a turn ends on. */
const MARKED = new Set(['message', 'compaction', 'branch_summary']);

const PROVIDER = 'pi-cli';
/** A session written this recently is taking a turn: Pi leaves no lock or registry of open sessions. */
const RUNNING_MS = 5000;
const HEAD_BYTES = 64 * 1024;

const tilde = (file, home) => file === home ? '~' : file.startsWith(home + path.sep) ? `~${file.slice(home.length)}` : file;
const inside = (root, file) => !!root && typeof file === 'string' && (file === root || file.startsWith(root + path.sep));
const listOf = async folder => { try { return await readdir(folder, {withFileTypes: true}); } catch { return []; } };
const expand = (folder, home) => folder === '~' ? home : folder.startsWith('~/') ? path.join(home, folder.slice(2)) : folder;
const textOf = content => typeof content === 'string' ? content : (Array.isArray(content) ? content : []).map(part => part?.type === 'text' ? part.text ?? '' : '').join('');
const images = content => (Array.isArray(content) ? content : []).filter(part => part?.type === 'image' && part.data);

/** Pi's default session folder and the person's own, where they set one. */
async function stores({home, env = {}}) {
  const agentDir = env.PI_CODING_AGENT_DIR ? expand(env.PI_CODING_AGENT_DIR, home) : path.join(home, '.pi', 'agent');
  const custom = env.PI_CODING_AGENT_SESSION_DIR || (await readJson(path.join(agentDir, 'settings.json')))?.sessionDir;
  const found = [], seen = new Set();
  for (const root of [path.join(agentDir, 'sessions'), ...typeof custom === 'string' && custom ? [expand(custom, home)] : []]) {
    if (!await statOf(root)) continue;
    const real = await realpath(root).catch(() => root);
    if (seen.has(real)) continue;
    seen.add(real);
    found.push({id: `pi:${tilde(root, home)}`, root});
  }
  return found;
}

/** The session's files: Pi's per-folder layout, or files directly in a session folder of the person's. */
async function sessionFiles(root) {
  const files = [];
  for (const each of await listOf(root)) {
    if (each.isFile() && each.name.endsWith('.jsonl')) files.push(path.join(root, each.name));
    else if (each.isDirectory()) for (const file of await listOf(path.join(root, each.name))) if (file.isFile() && file.name.endsWith('.jsonl')) files.push(path.join(root, each.name, file.name));
  }
  return files;
}

async function list(store, ctx) {
  const entries = [];
  await Promise.all((await sessionFiles(store.root)).map(async file => {
    const info = await statOf(file);
    if (!info?.size) return;
    const head = linesOf(await readHead(file, HEAD_BYTES)), header = head[0];
    if (header?.type !== 'session' || typeof header.id !== 'string') return;
    const sig = `${info.mtimeMs}:${info.size}`, known = ctx.known?.get(header.id);
    if (known?.sig === sig) return entries.push(known);
    const tail = info.size <= HEAD_BYTES ? head : linesOf(await readTail(file)), prompts = head.filter(entry => entry.type === 'message' && entry.message?.role === 'user');
    const name = tail.findLast(entry => entry.type === 'session_info' && entry.name)?.name;
    const model = tail.findLast(entry => entry.type === 'message' && entry.message?.role === 'assistant' && entry.message.model)?.message.model
      ?? tail.findLast(entry => entry.type === 'model_change')?.modelId;
    const firstPrompt = textOf(prompts[0]?.message.content).trim(), cwd = header.cwd ?? '';
    entries.push({nativeId: header.id, ...name ? {title: name} : {}, ...firstPrompt ? {firstPrompt} : {}, cwd, created: millis(header.timestamp, info.birthtimeMs),
      lastActive: Math.max(millis(tail.at(-1)?.timestamp), info.mtimeMs), turns: info.size <= HEAD_BYTES ? prompts.length : 0, ...model ? {model} : {},
      ...inside(ctx.runRoot, cwd) ? {aux: true} : {}, path: file, sig});
  }));
  return entries;
}

async function read(entry) {
  const entries = (await jsonLines(entry.path)).filter(each => each.type !== 'session' && typeof each.id === 'string');
  const byId = new Map(entries.map(each => [each.id, each])), branch = [], seen = new Set();
  for (let at = entries.at(-1); at && !seen.has(at.id); at = byId.get(at.parentId)) { seen.add(at.id); branch.push(at); }
  const rows = createTranscript({provider: PROVIDER, model: entry.model, cwd: entry.cwd});
  for (const each of branch.reverse()) {
    const at = millis(each.timestamp), message = each.message ?? {};
    if (each.type === 'compaction') rows.compaction(each.summary, at, {tokensBefore: each.tokensBefore});
    else if (each.type === 'branch_summary') rows.branchSummary(each.summary, at);
    else if (each.type === 'message' && message.role === 'user') rows.user(message.content, at);
    else if (each.type === 'message' && message.role === 'bashExecution') rows.user(`!${message.command}`, at);
    else if (each.type === 'message' && message.role === 'assistant') {
      const model = message.model;
      for (const block of Array.isArray(message.content) ? message.content : []) {
        if (block?.type === 'text') rows.text(block.text, at, {model});
        else if (block?.type === 'thinking') rows.thinking(block.redacted ? '' : block.thinking, at, {model, signature: block.thinkingSignature || block.redacted});
        else if (block?.type === 'toolCall') rows.call(block.id, block.name, block.arguments, at, {model});
      }
      if (message.usage) rows.usage(message.usage, {model});
      if (['error', 'aborted'].includes(message.stopReason) && message.errorMessage) rows.failed(message.errorMessage, at);
    } else if (each.type === 'message' && message.role === 'toolResult')
      rows.result(message.toolCallId, textOf(message.content), at, {isError: message.isError === true, images: images(message.content)});
    // Pi's leaf when the turn ended (what the driver records, pi.mjs): its last message or summary, not a setting (a model,
    // a thinking level, a name) written when the session is next opened or renamed.
    if (MARKED.has(each.type)) rows.mark(each.id);
  }
  return {turns: rows.done(), cwd: entry.cwd};
}

export default {
  tool: 'pi', label: 'Pi', provider: PROVIDER, stores, list,
  watch: store => [store.root],
  read,
  async owner(entry, _store, ctx = {}) {
    const info = await statOf(entry.path);
    if (!info) return {state: 'none'};
    if (ctx.ours) {
      const pids = await holdersOf(entry.path);
      if (pids.length) {
        if (!(await othersOf(pids, ctx.ours)).length) return {state: 'none'};
        return {state: Date.now() - info.mtimeMs < RUNNING_MS ? 'running' : 'openElsewhere', holder: 'Pi'};
      }
      if (ctx.lastWriteAt && info.mtimeMs <= ctx.lastWriteAt + 1500) return {state: 'none'};
    }
    return Date.now() - info.mtimeMs < RUNNING_MS ? {state: 'running', holder: 'Pi'} : {state: 'none'};
  },
  resume: entry => ({argv: ['pi', '--session', entry.path], cwd: entry.cwd}),
  fork: entry => ({argv: ['pi', '--fork', entry.path], cwd: entry.cwd}),
};
