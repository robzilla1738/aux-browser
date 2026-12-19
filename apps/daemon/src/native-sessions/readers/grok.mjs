import path from 'node:path';
import {eachJsonLine, inPool, listOf, othersOf, readJson, statOf} from '../files.mjs';
import {millis} from '../rows.mjs';
import {acpName} from '../../provider-cli/stream.mjs';
import {acpRows} from './acp.mjs';

const PROVIDER = 'grok-cli';
/** A session whose log changed this recently, open in a Grok that is alive, is taking a turn. */
const RUNNING_MS = 5000;

const inside = (root, folder) => !!root && typeof folder === 'string' && (folder === root || folder.startsWith(root.endsWith(path.sep) ? root : root + path.sep));
const tilde = (home, folder) => folder.startsWith(home + path.sep) ? `~${folder.slice(home.length)}` : folder;
/** Grok's folder name for a cwd: every byte but `A-Za-z0-9-_.~` percent-encoded (checked on 1,592 of 1,592 here). */
const folderOf = cwd => encodeURIComponent(cwd).replace(/[!'()*]/g, char => `%${char.charCodeAt(0).toString(16).toUpperCase()}`);
const alive = pid => { try { process.kill(pid, 0); return true; } catch (error) { return error.code === 'EPERM'; } };

/** A sub-agent's run, from its parent's `subagents/<id>/meta.json` and the calls in its own log. */
async function agentRun(sessions, meta) {
  const calls = [], log = path.join(sessions, folderOf(meta.child_cwd ?? ''), meta.child_session_id, 'updates.jsonl');
  if (await statOf(log)) await eachJsonLine(log, record => {
    const update = record.params?.update;
    if (update?.sessionUpdate === 'tool_call') calls.push([acpName(update), update.rawInput]);
  });
  return {startedAt: millis(meta.started_at), ...meta.completed_at ? {endedAt: millis(meta.completed_at)} : {},
    ...meta.effective_model_id ? {model: meta.effective_model_id} : {}, calls, ...(/cancel|kill|interrupt/i.test(meta.status ?? '') ? {interrupted: true} : {})};
}

export default {
  tool: 'grok', label: 'Grok Build', provider: PROVIDER,
  async stores({home, env}) {
    const root = env?.GROK_HOME || path.join(home, '.grok');
    return await statOf(path.join(root, 'sessions')) ? [{id: `grok:${tilde(home, root)}`, root, ...env?.GROK_HOME ? {env: {GROK_HOME: root}} : {}}] : [];
  },
  async list(store, ctx) {
    const sessions = path.join(store.root, 'sessions'), entries = [], parents = new Map(), dirs = [];
    await inPool(await listOf(sessions), async folder => {
      for (const id of await listOf(path.join(sessions, folder))) dirs.push([id, path.join(sessions, folder, id)]);
    });
    await inPool(dirs, async ([id, dir]) => {
      const [info, children] = await Promise.all([statOf(path.join(dir, 'summary.json')), listOf(path.join(dir, 'subagents'))]);
      for (const child of children) parents.set(child, id);
      if (!info) return;
      const sig = `${info.mtimeMs}:${info.size}`, known = ctx.known?.get(id);
      if (known?.sig === sig) return entries.push(known);
      const [summary, signals] = await Promise.all([readJson(path.join(dir, 'summary.json')), readJson(path.join(dir, 'signals.json'))]);
      // A session Grok opened that nothing was said in has no log.
      if (summary?.info?.id !== id || summary.num_messages === 0) return;
      const cwd = summary.info.cwd ?? '', subagent = /^subagent/.test(summary.session_kind ?? '');
      entries.push({nativeId: id, ...summary.generated_title ? {title: summary.generated_title} : {}, cwd, ...summary.head_branch ? {branch: summary.head_branch} : {},
        created: millis(summary.created_at), lastActive: millis(summary.last_active_at ?? summary.updated_at, info.mtimeMs),
        turns: Number.isFinite(signals?.userMessageCount) ? signals.userMessageCount : 0, ...summary.current_model_id ? {model: summary.current_model_id} : {},
        ...inside(ctx.runRoot, cwd) || inside(ctx.runRoot, summary.grok_home) ? {aux: true} : {}, path: dir, sig,
        // A fork or resume of a sub-agent names the session it came from; a plain sub-agent only its parent's folder does.
        ...subagent ? {data: {parent: summary.parent_session_id ?? 'unknown'}} : {}});
    });
    return entries.map(entry => {
      const parentId = parents.get(entry.nativeId) ?? entry.data?.parent;
      return parentId ? {...entry, parentId} : entry;
    });
  },
  watch: store => [path.join(store.root, 'sessions'), path.join(store.root, 'active_sessions.json')],
  async read(entry, store) {
    const sessions = path.join(store.root, 'sessions'), dir = entry.path ?? path.join(sessions, folderOf(entry.cwd), entry.nativeId);
    const children = new Map();
    for (const child of await listOf(path.join(dir, 'subagents'))) {
      const meta = await readJson(path.join(dir, 'subagents', child, 'meta.json'));
      if (meta?.child_session_id) children.set(meta.child_session_id, await agentRun(sessions, meta));
    }
    // A sub-agent call's result names the session it ran in.
    const agentOf = update => {
      const said = JSON.stringify([update.content, update.rawOutput]);
      for (const [id, run] of children) if (said.includes(id)) return run;
    };
    const toolName = update => update._meta?.['x.ai/tool']?.kind === 'task' ? 'Task' : acpName(update);
    const rows = acpRows({provider: PROVIDER, model: entry.model, cwd: entry.cwd, toolName, agentOf});
    let compacting;
    const log = path.join(dir, 'updates.jsonl');
    if (await statOf(log)) await eachJsonLine(log, async ({method, params, timestamp}) => {
      const update = params?.update, meta = params?._meta ?? {}, at = millis(meta.agentTimestampMs ?? timestamp);
      if (!update) return;
      if (method === 'session/update') {
        const said = update._meta ?? {};
        // Grok's own prompts (a woken background task, hidden reminders) are not the person's.
        if (update.sessionUpdate === 'user_message_chunk' && (said.hideFromScrollback || said.syntheticPrompt)) return;
        return rows.push(update, at, {steer: said.interjection === true, mark: said.promptIndex, model: said.modelId});
      }
      if (method !== '_x.ai/session/update') return;
      if (update.sessionUpdate === 'turn_completed' && update.usage) {
        const used = update.usage;
        rows.usage({input: used.inputTokens, output: used.outputTokens, cacheRead: used.cachedReadTokens, cacheWrite: used.cacheCreationTokens});
      } else if (update.sessionUpdate === 'auto_compact_started') compacting = update.tokens_used;
      else if (update.sessionUpdate === 'compaction_checkpoint' && typeof update.checkpoint_file === 'string') {
        const checkpoint = await readJson(path.resolve(dir, update.checkpoint_file));
        // Its history is the context Grok went on with: the summary is the last of its compaction notes.
        const summary = (checkpoint?.compacted_history ?? []).filter(item => item?.synthetic_reason === 'compaction_meta').at(-1);
        const text = [].concat(summary?.content ?? []).map(part => typeof part === 'string' ? part : part?.text ?? '').join('');
        rows.compaction(text, at, Number.isFinite(compacting) ? {tokensBefore: compacting} : {});
        compacting = undefined;
      }
    });
    return {turns: rows.done(), cwd: entry.cwd};
  },
  async owner(entry, store, ctx = {}) {
    const open = await readJson(path.join(store.root, 'active_sessions.json'));
    const pids = (Array.isArray(open) ? open : [])
      .filter(each => each?.session_id === entry.nativeId && Number.isInteger(each.pid) && alive(each.pid))
      .map(each => each.pid);
    if (!(await othersOf(pids, ctx.ours)).length) return {state: 'none'};
    const log = await statOf(path.join(entry.path ?? '', 'updates.jsonl'));
    return {state: log && Date.now() - log.mtimeMs < RUNNING_MS ? 'running' : 'openElsewhere', holder: 'Grok'};
  },
  resume: (entry, store) => ({argv: ['grok', '--resume', entry.nativeId], ...store.env ? {env: store.env} : {}, cwd: entry.cwd}),
  fork: (entry, store) => ({argv: ['grok', '--resume', entry.nativeId, '--fork-session'], ...store.env ? {env: store.env} : {}, cwd: entry.cwd}),
};
