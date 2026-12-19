/* See THIRD_PARTY.md for applicable source credits. */
import {readdir, readFile} from 'node:fs/promises';
import path from 'node:path';
import {DAEMON_PROVIDERS} from '../../provider-cli/aux-daemon.mjs';
import {PROVIDERS, providerById} from '../../provider-cli/catalog.mjs';
import {parseJson, pause, readJson, rowsOf, statOf, tablesOf, using} from '../files.mjs';
import {createTranscript, millis} from '../rows.mjs';

const DRIVERS = Object.freeze({codex: 'codex', claudeAgent: 'claude', claude: 'claude', claudeCode: 'claude', grok: 'grok', opencode: 'opencode',
  cursor: 'cursor', pi: 'pi', muse: 'muse', antigravity: 'antigravity', kiro: 'kiro'});
/** Where a tool's CLI looks for the home a T3 instance's `homePath` names. */
const HOME_ENV = Object.freeze({codex: 'CODEX_HOME', claude: 'CLAUDE_CONFIG_DIR'});
/** The tools whose own CLI continues a session by its id. */
const RESUME = Object.freeze({claude: id => ['claude', '--resume', id], codex: id => ['codex', 'resume', id], grok: id => ['grok', '--resume', id],
  opencode: id => ['opencode', '-s', id], droid: id => ['droid', '--resume', id]});
/** A run T3 hasn't settled (`OrchestrationV2RunStatus`). */
const LIVE_RUNS = "'preparing', 'queued', 'starting', 'running', 'waiting'";
const WORK = new Set(['command_execution', 'dynamic_tool', 'file_change', 'file_search', 'web_search', 'todo_list', 'user_input_request', 'subagent']);
const WORK_LIST = [...WORK].map(type => `'${type}'`).join(', ');
/** How long the database stays open after its last use: SQLite's read-only WAL open costs ~10 ms, and now and then
 * ~200 ms (it can't run the recovery a first connection does), so a scan's many reads share one connection. */
const IMAGE_TYPES = {'.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp'};

const baseOf = ctx => ctx.env?.T3CODE_HOME || path.join(ctx.home, '.t3');
const tilde = (file, home) => file.startsWith(`${home}${path.sep}`) ? `~${file.slice(home.length)}` : file;
const expand = (file, home) => file === '~' || file.startsWith('~/') ? path.join(home, file.slice(1)) : file;
const inside = (folder, root) => Boolean(folder && root) && (folder === root || folder.startsWith(`${root}${path.sep}`));
const providerOf = tool => Object.keys(DAEMON_PROVIDERS).find(id => DAEMON_PROVIDERS[id] === tool);

/** The Aux tool a T3 provider instance runs, and what its CLI needs set to find the instance's own home. */
function toolOf(driver, instance, settings, home) {
  const config = settings?.providerInstances?.[instance], kind = config?.driver ?? driver;
  let tool = DRIVERS[kind];
  if (kind === 'acpRegistry') {
    const agent = config?.config?.agentId ?? String(instance ?? '').replace(/^acpRegistry_/, '');
    tool = PROVIDERS.find(entry => entry.registry?.includes(agent))?.id ?? (providerById(agent) ? agent : undefined);
  }
  const homePath = config?.config?.homePath;
  return {tool, env: tool && HOME_ENV[tool] && typeof homePath === 'string' && homePath ? {[HOME_ENV[tool]]: expand(homePath, home)} : undefined};
}

/** A step's name from a dynamic tool's: ACP agents report a title ("Read src/a.ts"), whose first word is the tool. */
const toolName = name => typeof name === 'string' && name.trim() ? name.trim().split(/\s/)[0] : 'tool';
/** A file change as stepOf's detail: the agent's unified diff, else its old and new text. */
function changesOf(item) {
  const diff = item.diffStr, kind = item.changes?.[0]?.operation === 'add' ? 'add' : 'update';
  if (typeof diff === 'string' && /^(?:diff --git |--- |@@ )/.test(diff)) return [{path: item.fileName, kind, diff}];
  const newText = item.newStr ?? diff;
  return typeof newText === 'string' ? [{path: item.fileName, oldText: item.oldStr ?? '', newText}] : [];
}
/** A work item as the raw tool call Aux draws: `[name, input, detail]`. */
function callOf(item) {
  switch (item.type) {
    case 'command_execution': return ['Bash', {command: item.input ?? ''}];
    case 'dynamic_tool': return [toolName(item.toolName), item.input ?? {}];
    case 'file_change': return ['fileChange', {path: item.fileName}, {changes: changesOf(item)}];
    case 'file_search': return ['Grep', {pattern: item.pattern ?? ''}];
    case 'web_search': return ['WebSearch', {query: (item.patterns ?? []).join(' ')}];
    case 'todo_list': return ['TodoWrite', {todos: (item.steps ?? []).map(step => ({content: step.text, status: step.status === 'running' ? 'in_progress' : step.status}))}];
    case 'user_input_request': return ['AskUserQuestion', {questions: item.questions ?? []}];
    default: return ['Task', {description: item.title ?? '', prompt: item.prompt ?? ''}];
  }
}
/** An ACP tool's content blocks as text. */
const contentText = output => Array.isArray(output)
  ? output.map(part => part?.content?.text ?? part?.text ?? (part?.type === 'diff' ? `${part.path ?? ''}\n${part.newText ?? ''}` : JSON.stringify(part))).join('\n')
  : output;
/** A work item's result: `[output, isError]`. */
function resultOf(item) {
  const failed = item.status === 'failed';
  switch (item.type) {
    case 'command_execution': return [item.output ?? '', failed || item.outputIndicatesFailure === true || (Number.isInteger(item.exitCode) && item.exitCode !== 0)];
    case 'dynamic_tool': return [contentText(item.output) ?? '', failed];
    case 'file_change': return [failed ? 'The change failed.' : '', failed];
    case 'file_search': return [(item.results ?? []).map(hit => [hit.fileName, hit.line, hit.column].filter(Boolean).join(':') + (hit.preview ? `: ${hit.preview}` : '')).join('\n'), failed];
    case 'web_search': return [(item.results ?? []).map(hit => [hit.title, hit.url, hit.snippet].filter(Boolean).join('\n')).join('\n\n'), failed];
    case 'todo_list': return [item.explanation ?? '', failed];
    case 'user_input_request': return [item.questionAnswer ?? '', failed];
    default: return [item.result ?? item.progress ?? '', failed];
  }
}
const settled = item => !['pending', 'running', 'waiting'].includes(item.status);

async function imageOf(file, mimeType) {
  const type = mimeType ?? IMAGE_TYPES[path.extname(file).toLowerCase()];
  if (!type?.startsWith('image/')) return [];
  try { return [{type: 'image', data: (await readFile(file)).toString('base64'), mimeType: type}]; } catch { return []; }
}

/** A sub-agent's run for its result row: its thread's calls (inputs only), times and model. */
async function agentOf(db, item) {
  const calls = item.childThreadId ? (await rowsOf(db.prepare(`SELECT json_remove(payload_json, '$.output', '$.result', '$.progress', '$.diffStr', '$.oldStr', '$.newStr', '$.results')
    payload FROM orchestration_v2_projection_turn_items WHERE thread_id = ? AND type IN (${WORK_LIST}) ORDER BY ordinal, turn_item_id`), item.childThreadId))
    .map(row => callOf(parseJson(row.payload) ?? {}).slice(0, 2)) : [];
  const model = item.childThreadId && db.prepare(`SELECT json_extract(payload_json, '$.modelSelection.model') model FROM orchestration_v2_projection_threads
    WHERE thread_id = ?`).get(item.childThreadId)?.model;
  return {startedAt: millis(item.startedAt, undefined), endedAt: millis(item.completedAt, undefined), calls, ...model ? {model} : {},
    ...['interrupted', 'cancelled'].includes(item.status) ? {interrupted: true} : {}};
}

async function stores(ctx) {
  const base = baseOf(ctx), root = path.join(base, 'userdata', 'statev2.sqlite');
  return await statOf(root) ? [{id: `t3:${tilde(base, ctx.home)}`, root}] : [];
}

export default {
  tool: 't3',
  label: 'T3 Code',
  stores,

  async list(store, ctx) {
    const settings = await readJson(path.join(path.dirname(store.root), 'settings.json'));
    const found = await using(store.root, async db => {
      if (!tablesOf(db).has('orchestration_v2_projection_threads')) return undefined;
      const threads = await rowsOf(db.prepare(`SELECT t.thread_id id, t.title, t.created_at, t.updated_at, t.payload_json, t.provider_instance_id thread_instance,
          p.workspace_root, pt.driver, pt.provider_instance_id instance, json_extract(pt.payload_json, '$.nativeThreadRef.nativeId') native_id
        FROM orchestration_v2_projection_threads t
        LEFT JOIN projection_projects p ON p.project_id = t.project_id
        LEFT JOIN orchestration_v2_projection_provider_threads pt ON pt.provider_thread_id = t.active_provider_thread_id
        WHERE t.deleted_at IS NULL`));
      // The partial index on user messages answers this without reading a payload.
      const turns = new Map((await rowsOf(db.prepare(`SELECT thread_id id, count(*) n FROM orchestration_v2_projection_turn_items WHERE type = 'user_message' GROUP BY thread_id`)))
        .map(row => [row.id, row.n]));
      return {threads, turns};
    });
    if (!found) return [];
    return found.threads.map(row => {
      const thread = parseJson(row.payload_json) ?? {}, turns = found.turns.get(row.id) ?? 0;
      // An imported thread names the native session it was made from: `import:<driver>:<nativeId>`.
      const imported = /^import:([^:]+):(.+)$/.exec(row.id);
      const nativeId = row.native_id ?? imported?.[2], {tool, env} = toolOf(row.driver ?? imported?.[1], row.instance ?? row.thread_instance, settings, ctx.home);
      const cwd = thread.worktreePath || row.workspace_root || undefined, lineage = thread.lineage;
      return {
        nativeId: row.id, title: row.title || undefined, cwd, ...thread.branch ? {branch: thread.branch} : {},
        created: millis(row.created_at), lastActive: millis(row.updated_at), turns,
        ...thread.modelSelection?.model ? {model: String(thread.modelSelection.model)} : {},
        ...lineage?.relationshipToParent === 'subagent' && lineage.parentThreadId ? {parentId: lineage.parentThreadId} : {},
        ...inside(cwd, ctx.runRoot) ? {aux: true} : {},
        ...tool && nativeId ? {via: 't3', points: {tool, nativeId: String(nativeId)}} : {},
        path: store.root, sig: `${row.updated_at}|${turns}`,
        ...tool ? {data: {tool, ...env ? {env} : {}}} : {},
      };
    });
  },

  watch(store) {
    return [store.root, `${store.root}-wal`, path.join(path.dirname(store.root), 'settings.json')];
  },

  async read(entry, store) {
    const tool = entry.data?.tool ?? entry.points?.tool, attachments = path.join(path.dirname(store.root), 'attachments');
    const stored = new Map((await readdir(attachments).catch(() => [])).map(name => [path.parse(name).name, path.join(attachments, name)]));
    const t = createTranscript({provider: providerOf(tool), model: entry.model, cwd: entry.cwd});
    await using(store.root, async db => {
      // A sub-agent T3 started under a tool call is that call's run.
      const children = new Map((await rowsOf(db.prepare(`SELECT parent_item_id, payload_json FROM orchestration_v2_projection_turn_items
        WHERE thread_id = ? AND type = 'subagent' AND parent_item_id IS NOT NULL`), entry.nativeId)).map(row => [row.parent_item_id, parseJson(row.payload_json)]));
      const items = db.prepare(`SELECT turn_item_id, run_id, type, parent_item_id, payload_json FROM orchestration_v2_projection_turn_items
        WHERE thread_id = ? ORDER BY ordinal, turn_item_id`);
      for (const row of items.iterate(entry.nativeId)) {
        await pause();
        const item = parseJson(row.payload_json);
        if (!item) continue;
        const at = millis(item.startedAt ?? item.updatedAt, undefined), done = millis(item.completedAt ?? item.updatedAt, undefined);
        switch (row.type) {
          case 'user_message': {
            const images = (await Promise.all((item.attachments ?? []).filter(file => file?.type === 'image' && stored.has(file.id))
              .map(file => imageOf(stored.get(file.id), file.mimeType)))).flat();
            t.user([...item.text ? [{type: 'text', text: item.text}] : [], ...images], at, {steer: /steer/.test(item.inputIntent ?? '')});
            t.mark(row.run_id ?? item.messageId);
            continue;
          }
          case 'assistant_message': t.text(item.text, at); break;
          case 'proposed_plan': t.text(item.markdown, at); break;
          case 'reasoning': t.thinking(item.text, at); break;
          case 'compaction': if (item.summary) t.compaction(item.summary, at, {tokensBefore: item.beforeTokenCount}); break;
          case 'handoff': if (item.summary) t.compaction(item.summary, at); break;
          case 'error': t.failed(item.failure?.message, at); break;
          default: {
            if (!WORK.has(row.type) || (row.type === 'subagent' && row.parent_item_id)) break;
            const [name, input, detail] = callOf(item), child = row.type === 'subagent' ? item : children.get(row.turn_item_id);
            t.call(row.turn_item_id, name, input, at, {detail});
            if (!settled(item)) break;
            const [output, isError] = resultOf(item);
            const images = row.type === 'dynamic_tool' && item.viewedImagePath ? await imageOf(item.viewedImagePath) : [];
            t.result(row.turn_item_id, output, done, {isError, images, ...child ? {agent: await agentOf(db, child)} : {}});
          }
        }
        t.mark(row.run_id);
      }
    });
    return {turns: t.done(), ...entry.cwd ? {cwd: entry.cwd} : {}};
  },

  async owner(entry, store) {
    const running = await using(store.root, db => {
      const tables = tablesOf(db);
      return Boolean(db.prepare(`SELECT 1 FROM orchestration_v2_projection_runs WHERE thread_id = ? AND status IN (${LIVE_RUNS}) LIMIT 1`).get(entry.nativeId)
        || (tables.has('provider_session_runtime') && db.prepare(`SELECT 1 FROM provider_session_runtime WHERE thread_id = ? AND status = 'running'`).get(entry.nativeId)));
    });
    return running ? {state: 'running', holder: 'T3 Code'} : {state: 'none'};
  },

  resume(entry) {
    const resume = RESUME[entry.points?.tool];
    return resume ? {argv: resume(entry.points.nativeId), ...entry.data?.env ? {env: entry.data.env} : {}, cwd: entry.cwd}
      : {argv: ['open', '-a', 'T3 Code'], cwd: entry.cwd};
  },

  async setup(ctx) {
    const [store] = await stores(ctx);
    if (!store) return [];
    const projects = await using(store.root, db => tablesOf(db).has('projection_projects')
      ? db.prepare('SELECT title, workspace_root, scripts_json FROM projection_projects WHERE deleted_at IS NULL').all() : []) ?? [];
    const items = await Promise.all(projects.map(async project => {
      const file = await readJson(path.join(project.workspace_root, 't3.json'));
      const scripts = Array.isArray(file?.scripts) ? file.scripts : parseJson(project.scripts_json) ?? [];
      return {id: `t3project:${project.workspace_root}`, kind: 't3Project', label: project.title || path.basename(project.workspace_root),
        detail: project.workspace_root, value: {name: project.title, folder: project.workspace_root, scripts}};
    }));
    const settings = await readJson(path.join(path.dirname(store.root), 'settings.json'));
    const variables = list => Object.fromEntries((list ?? []).filter(each => each?.name && each.value).map(each => [each.name, each.value]));
    for (const [name, server] of Object.entries(settings?.mcpServers ?? {})) {
      const transport = server?.transport;
      if (!transport || server.enabled === false) continue;
      const value = transport.type === 'stdio'
        ? {name, transport: 'stdio', command: transport.command, args: transport.args ?? [], env: variables(transport.env)}
        : {name, transport: 'http', url: transport.url, headers: variables(transport.headers)};
      items.push({id: `mcp:t3:${name}`, kind: 'mcpServer', label: name, detail: value.url ?? [value.command, ...value.args].join(' '), value});
    }
    return items;
  },
};
