import {createReadStream} from 'node:fs';
import {mkdtemp, readdir, readFile, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {createInterface} from 'node:readline';
import path from 'node:path';
import {LOOKUP_TOOLS} from '../../provider-cli/aux-daemon.mjs';
import {capture} from '../../provider-cli/process.mjs';
import {childEnvironment, fallbackDirectories, resolveCommand, searchPath} from '../../provider-cli/detect.mjs';
import {eachJsonLine, holdersOf, parseJson, rowsOf, statOf, withDatabase} from '../files.mjs';
import {createTranscript} from '../rows.mjs';

const PROVIDER = 'muse-cli', HOLDER = 'Muse';
/** A session written this recently is taking a turn. */
const RUNNING_MS = 5000;
/** How long `muse export` may take: it reads one log, which takes about a second for the largest here (15 MB). */
const EXPORT_TIMEOUT_MS = 5 * 60 * 1000;

const tilde = (file, home) => file === home ? '~' : file.startsWith(home + path.sep) ? `~${file.slice(home.length)}` : file;
const inside = (root, file) => !!root && typeof file === 'string' && (file === root || file.startsWith(root + path.sep));
const listOf = async folder => { try { return (await readdir(folder, {withFileTypes: true})).filter(each => each.isDirectory() && !each.name.startsWith('.')).map(each => each.name); } catch { return []; } };
const ms = micros => Number.isFinite(micros) ? Math.round(micros / 1000) : undefined;
/** A log line's records: a framed transaction holds its records as JSON text. */
const unframe = record => Array.isArray(record?.children) ? record.children.flatMap(child => unframe(parseJson(child.record_json))) : record?.payload_type ? [record] : [];
const eventOf = record => record.payload?.event ?? {};
const isRun = (record, kind) => record.payload_type === 'runtime.session' && record.payload?.kind === 'run' && eventOf(record).kind === kind;

const dataOf = ({home, env = {}}) => path.join(env.XDG_DATA_HOME || path.join(home, '.local', 'share'), 'muse');
const namesDb = home => path.join(home, 'Library', 'Application Support', 'Muse', 'session-name-authority', 'session-names.db');

/** Muse's index rows by session. */
const indexOf = async data => await withDatabase(path.join(data, 'session-index.db'), async database => {
  try {
    return new Map((await rowsOf(database.prepare(`SELECT session_id, workspace_root, model_id, git_branch, title, first_user_prompt, created_at_us, updated_at_us, prompt_count,
      msp_created_by_client_name FROM sessions`))).map(row => [row.session_id, row]));
  } catch { return undefined; }
}) ?? new Map();
/** Each session's current name, and whether the person gave it (Muse names every session itself first). */
const namesOf = async home => await withDatabase(namesDb(home), async database => {
  try {
    return new Map((await rowsOf(database.prepare(`SELECT claim.session_id, claim.normalized_name, operation.source FROM session_name_claims_v2 claim
      LEFT JOIN session_name_operations_v2 operation ON operation.operation_id = claim.operation_id WHERE claim.kind = 'canonical'`)))
      .map(row => [row.session_id, {name: row.normalized_name, given: row.source === 'user'}]));
  } catch { return undefined; }
}) ?? new Map();

/** What a log's head says of a session the index doesn't have: its folder and model, the client that opened it, its
 * first prompt and when it began. Read line by line, up to the first prompt. */
async function headOf(file) {
  const head = {}, input = createReadStream(file, {encoding: 'utf8'}), lines = createInterface({input, crlfDelay: Infinity});
  try {
    for await (const line of lines) for (const record of unframe(line.trim() && parseJson(line))) {
      head.created ??= ms(record.recorded_at);
      if (record.payload_type === 'runtime.session.metadata') head.meta ??= record.payload?.record;
      if (record.payload_type === 'session.opened.observed') head.client ??= record.payload?.record?.client_info_name;
      if (isRun(record, 'started')) { head.prompt = eventOf(record).prompt; return head; }
    }
  } finally { lines.close(); input.destroy(); }
  return head;
}

async function stores(ctx) {
  const data = dataOf(ctx);
  return await statOf(path.join(data, 'sessions')) ? [{id: `muse:${tilde(data, ctx.home)}`, root: data}] : [];
}

async function list(store, ctx) {
  const sessions = path.join(store.root, 'sessions'), [index, names] = await Promise.all([indexOf(store.root), namesOf(ctx.home)]), files = [];
  for (const year of await listOf(sessions)) for (const month of await listOf(path.join(sessions, year))) for (const day of await listOf(path.join(sessions, year, month)))
    for (const id of await listOf(path.join(sessions, year, month, day))) files.push([id, path.join(sessions, year, month, day, id, 'session.jsonl')]);
  const entries = await Promise.all(files.map(async ([nativeId, file]) => {
    const info = await statOf(file);
    if (!info?.size) return undefined;
    const name = names.get(nativeId), sig = `${info.mtimeMs}:${info.size}:${name?.name ?? ''}`, known = ctx.known?.get(nativeId);
    if (known?.sig === sig) return known;
    const row = index.get(nativeId), head = row ? undefined : await headOf(file);
    const cwd = row?.workspace_root ?? head?.meta?.workspace_root ?? '', client = row ? row.msp_created_by_client_name : head.client;
    const firstPrompt = row?.first_user_prompt ?? head?.prompt, model = row?.model_id ?? head?.meta?.model_id;
    // Muse's index titles a session with its whole first prompt until it is named: that one is the prompt, not a title.
    const indexed = row?.title && row.title !== firstPrompt ? row.title : undefined, title = (name?.given ? name.name : undefined) ?? indexed ?? name?.name;
    // A session nothing was ever asked in has no transcript to bring in.
    if (!firstPrompt && !(row?.prompt_count > 0)) return undefined;
    return {nativeId, ...title ? {title} : {}, ...firstPrompt ? {firstPrompt} : {}, cwd, ...row?.git_branch ? {branch: row.git_branch} : {},
      created: ms(row?.created_at_us) ?? head?.created ?? info.birthtimeMs, lastActive: Math.max(ms(row?.updated_at_us) ?? 0, info.mtimeMs), turns: row?.prompt_count ?? 0,
      ...model ? {model} : {}, ...client === 'aux' || inside(ctx.runRoot, cwd) ? {aux: true} : {}, path: file, sig, ...client ? {data: {client}} : {}};
  }));
  return entries.filter(Boolean);
}

/** The `muse` the person runs, as Aux's CLI detection finds it (their PATH, then the installers' folders). */
const museOf = ctx => resolveCommand(['muse'], searchPath([...(ctx.env?.PATH ?? '').split(':'), ...fallbackDirectories(ctx.home)]));

/** A log's records through `muse export`, written to a private temporary folder that goes once read; undefined where
 * Muse isn't installed or can't export it. A read never updates Muse (its launcher would otherwise check for one). Muse
 * starts through the provider CLIs' supervised launcher, as Aux's Muse turns do: the daemon may not start it itself. */
async function exported(file, ctx) {
  const muse = museOf(ctx);
  if (!muse) return undefined;
  const folder = await mkdtemp(path.join(tmpdir(), 'aux-muse-export-')), out = path.join(folder, 'session.json');
  try {
    const env = childEnvironment(ctx.env ?? process.env, searchPath([path.dirname(muse), ...(ctx.env?.PATH ?? '').split(':')]), {MUSE_NO_AUTO_UPDATE: '1'});
    if ((await capture(muse, ['export', '--session', file, '--out', out], {env, cwd: folder, timeoutMs: EXPORT_TIMEOUT_MS})).exitCode !== 0) return undefined;
    const document = parseJson(await readFile(out, 'utf8'));
    return Array.isArray(document?.events) ? document.events.flatMap(event => unframe(event.envelope)) : undefined;
  } catch { return undefined; } finally { await rm(folder, {recursive: true, force: true}); }
}
async function recordsOf(file, ctx) {
  const records = await exported(file, ctx);
  if (records) return records;
  const fromLog = [];
  await eachJsonLine(file, record => { fromLog.push(...unframe(record)); });
  return fromLog;
}

/** Muse's token counts as Aux's: its input counts the cached part too. */
const usageOf = used => ({input: Math.max(0, (used?.input_tokens ?? 0) - (used?.cache_read_tokens ?? used?.cached_tokens ?? 0)), output: used?.output_tokens,
  cacheRead: used?.cache_read_tokens ?? used?.cached_tokens, cacheWrite: used?.cache_write_tokens});
const argsOf = call => typeof call.args === 'string' ? parseJson(call.args) ?? {input: call.args} : call.args ?? {};

function callFacts(records) {
  const tasks = new Map(), failed = new Set(), outputs = new Map(), images = new Map(), summaries = new Map(), reasoned = new Set();
  const spawns = new Map(), children = new Map(), reports = new Map();
  for (const record of records) {
    const payload = record.payload ?? {}, event = eventOf(record), held = payload.record ?? {};
    if (record.payload_type === 'tool_batch.effect.started') tasks.set(held.task_id, held.call_id);
    else if (record.payload_type === 'tool_batch.effect.terminal' && held.outcome?.kind && held.outcome.kind !== 'completed') failed.add(held.call_id);
    else if (['failed', 'rejected', 'cancelled', 'timed_out'].includes(event.kind) && payload.kind === 'task') failed.add(tasks.get(event.task_id) ?? event.origin?.tool_call_id);
    else if (event.kind === 'tool_output_ref' && event.output_ref?.kind !== 'tool_patch' && event.output_ref?.path) outputs.set(event.task_id, event.output_ref.path);
    else if (event.kind === 'tool_result_model_visible_content')
      images.set(event.call_id, (event.content ?? []).flatMap(part => part?.base64_data ? [{type: 'image', data: part.base64_data, mimeType: part.media_type || 'image/png'}] : []));
    else if (event.kind === 'reasoning_summary_committed' && event.text) summaries.set(event.provider_item_id ?? event.message_id, event.text);
    else if (event.kind === 'reasoning_committed') reasoned.add(event.provider_item_id ?? event.message_id);
    else if (record.payload_type === 'subagent.control.spawn_accepted') spawns.set(held.command_id, held.subagent_id);
    else if (record.payload_type === 'subagent.control.child_session_bound') children.set(held.subagent_id, held.child_session_id);
    else if (record.payload_type === 'subagent.control.result_ready') reports.set(held.subagent_id, {text: held.text || held.summary || '', failed: !!held.error_kind});
  }
  return {failed, images, summaries, reasoned, spawns, children, reports, outputs: new Map([...outputs].map(([task, file]) => [tasks.get(task), file]))};
}

/** A sub-agent's run from its child session's log: when it ran, its model and the calls it made. */
async function agentRun(file, ctx) {
  const records = await recordsOf(file, ctx), calls = [];
  let model;
  for (const record of records) {
    if (record.payload_type === 'runtime.session.metadata') model ??= record.payload?.record?.model_id;
    if (isRun(record, 'model_completed') && eventOf(record).model) model = eventOf(record).model;
    if (isRun(record, 'assistant_tool_calls_committed'))
      for (const call of eventOf(record).tool_calls ?? []) if (!/^subagent_/.test(call.name) && !LOOKUP_TOOLS.has(call.name)) calls.push([call.name, argsOf(call)]);
  }
  return {startedAt: ms(records[0]?.recorded_at), ...records.length ? {endedAt: ms(records.at(-1).recorded_at)} : {}, ...model ? {model} : {}, calls};
}

async function read(entry, store, ctx) {
  const records = await recordsOf(entry.path, ctx), facts = callFacts(records), folder = path.dirname(entry.path);
  const rows = createTranscript({provider: PROVIDER, model: entry.model, cwd: entry.cwd}), spawned = new Map();
  for (const record of records) {
    const at = ms(record.recorded_at), event = eventOf(record);
    if (record.payload_type !== 'runtime.session' || record.payload?.kind !== 'run') continue;
    switch (event.kind) {
      case 'started':
        rows.user(event.prompt, at);
        break;
      case 'assistant_message_committed':
        rows.text(event.text, at);
        break;
      // Reasoning is encrypted: its summary is the readable part, else it is a closed "Thought".
      case 'reasoning_committed':
        rows.thinking(facts.summaries.get(event.provider_item_id ?? event.message_id) ?? event.text, at, {signature: !!event.encrypted_content});
        break;
      case 'reasoning_summary_committed':
        if (!facts.reasoned.has(event.provider_item_id ?? event.message_id)) rows.thinking(event.text, at);
        break;
      case 'assistant_tool_calls_committed':
        for (const call of event.tool_calls ?? []) {
          const args = argsOf(call);
          // A spawn is the sub-agent's step; Muse's other sub-agent controls (wait, status, read) are its bookkeeping.
          if (call.name === 'subagent_spawn') {
            spawned.set(call.call_id, facts.spawns.get(args.command_id));
            rows.call(call.call_id, 'Task', {description: args.role ?? '', ...typeof args.objective === 'string' ? {prompt: args.objective} : {}}, at);
          } else if (!/^subagent_/.test(call.name) && !LOOKUP_TOOLS.has(call.name)) rows.call(call.call_id, call.name, args, at);
        }
        break;
      case 'tool_result_batch_committed':
        for (const result of event.results ?? []) {
          const id = result.tool_call_id, subagent = spawned.get(id), report = subagent && facts.reports.get(subagent);
          const kept = facts.outputs.get(id), child = subagent && facts.children.get(subagent) && path.join(folder, 'subagent', facts.children.get(subagent), 'session.jsonl');
          const output = report?.text || (kept && inside(folder, kept) ? await readFile(kept, 'utf8').catch(() => result.text) : result.text);
          rows.result(id, output, at, {isError: facts.failed.has(id) || !!report?.failed, images: facts.images.get(id) ?? [],
            agent: child && await statOf(child) ? await agentRun(child, ctx) : undefined});
        }
        break;
      case 'model_completed':
        rows.usage(usageOf(event.usage), {model: event.model});
        break;
      case 'terminal':
        if (event.terminal === 'failed') rows.failed(event.reason, at);
        break;
    }
    rows.mark(record.payload.run_id);
  }
  return {turns: rows.done(), cwd: entry.cwd};
}

/** A live Muse process holding the session's lock (`.session.lock`), Aux's own (`ctx.ours`) apart: taking a turn while its
 * log has just changed, else open and idle. */
async function owner(entry, _store, ctx = {}) {
  const lock = path.join(path.dirname(entry.path), '.session.lock');
  if (!await statOf(lock) || !(await holdersOf(lock, ctx.ours)).length) return {state: 'none'};
  const info = await statOf(entry.path);
  return {state: info && Date.now() - info.mtimeMs < RUNNING_MS ? 'running' : 'openElsewhere', holder: HOLDER};
}

export default {
  tool: 'muse', label: 'Muse', provider: PROVIDER, stores, list,
  watch: store => [path.join(store.root, 'sessions'), path.join(store.root, 'session-index.db')],
  read, owner,
  resume: entry => ({argv: ['muse', 'resume', entry.nativeId], cwd: entry.cwd}),
};
