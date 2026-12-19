/* See THIRD_PARTY.md for applicable source credits. */
import {existsSync, mkdirSync, readdirSync, writeFileSync} from 'node:fs';
import {randomBytes, randomUUID} from 'node:crypto';
import path from 'node:path';
import {finished} from 'node:stream/promises';
import {PARSERS} from './stream.mjs';
import {launch} from './process.mjs';
import {AUX_ASK, AUX_LEAF, AUX_REWIND, AUX_REWOUND, PI_EXTENSION_SOURCE} from './pi-extension.mjs';
import {MCP_SERVER_NAME, deny, extensionsOffNotice, processHost, settleHost, takeWarmHost, unconfined, watchTurn} from './rpc.mjs';

const PI_READS = new Set(['read', 'ls', 'grep', 'find']);
/** A Pi tool call, as Pi's hook sent it ({tool, input}), as an Aux approval request. */
export function piApprovalRequest({tool = '', input = {}} = {}, cwd) {
  const at = file => typeof file === 'string' && file ? (path.isAbsolute(file) ? file : path.resolve(cwd ?? '/', file)) : cwd;
  if (tool === 'bash') return {kind: 'command', command: String(input.command ?? ''), ...(cwd ? {cwd} : {})};
  if (tool === 'write') return {kind: 'write', path: at(input.path), changes: [{path: at(input.path), kind: 'add', oldText: null, newText: String(input.content ?? '')}]};
  if (tool === 'edit') {
    const edits = Array.isArray(input.edits) ? input.edits : [input];
    return {kind: 'write', path: at(input.path), changes: edits.length === 1 && typeof edits[0].oldText === 'string'
      ? [{path: at(input.path), kind: 'update', oldText: edits[0].oldText, newText: String(edits[0].newText ?? '')}] : [{path: at(input.path), kind: 'update', truncated: true}]};
  }
  if (PI_READS.has(tool)) return {kind: 'read', path: at(input.path), ...(input.pattern ? {patterns: [String(input.pattern)]} : {})};
  return {kind: 'tool', name: tool, input};
}

/** The extension Pi named when it refused to start over it ("Failed to load extension \"…\""), once it exited before
 * saying anything else; null once it is up (its first output: it answers the prompt it was started with). However long
 * a loaded Mac takes to start it, nothing but Pi decides: the turn's own silence limit stops a Pi that never answers,
 * and its exit settles this. `stderr` is what Pi wrote meanwhile, which `watch` reads with the rest, so a sign-in,
 * sandbox or privacy message there still counts. */
export const EXTENSION_FAILURE = /Failed to load extension "([^"]+)"/;
export function extensionFailure(child) {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve({failed: null, stderr: ''});
  return new Promise(resolve => {
    let text = '', settled = false;
    const onData = chunk => { text += chunk; };
    const done = failed => {
      if (settled) return;
      settled = true;
      child.stderr?.off('data', onData);
      child.off('exit', onExit);
      child.off('error', onError);
      child.stdout?.off('readable', onReady);
      resolve({failed, stderr: text});
    };
    // What Pi wrote before exiting is read to its end first: on a loaded Mac the exit can come before the last of it.
    const onExit = () => (child.stderr ? finished(child.stderr) : Promise.resolve()).catch(() => {})
      .then(() => done(EXTENSION_FAILURE.exec(text)?.[1] ?? null));
    const onError = () => done(null);
    // Output, not the end of it: a stream that ends is readable too, with nothing in it.
    const onReady = () => { if (child.stdout.readableLength > 0) done(null); };
    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', onData);
    child.once('exit', onExit);
    child.once('error', onError);
    child.stdout?.on('readable', onReady);
  });
}
/** A question an extension of the person's asks through Pi's RPC UI (`extension_ui_request`: confirm, select, input or
 * editor) as one for Aux's question card; undefined for anything else (a notice, a status line). */
export function extensionQuestion({method, title, message, options, placeholder} = {}) {
  if (!['confirm', 'select', 'input', 'editor'].includes(method)) return undefined;
  const choices = method === 'confirm' ? ['Yes', 'No'] : method === 'select' && Array.isArray(options) ? options.map(String) : [];
  return {question: [title, message, placeholder && method !== 'confirm' ? `(${placeholder})` : ''].filter(Boolean).join('\n\n') || 'Pi asks',
    header: String(title || 'Pi').slice(0, 30), options: choices.map(label => ({label, description: ''}))};
}
const writePrivate = (file, text) => { mkdirSync(path.dirname(file), {recursive: true, mode: 0o700}); writeFileSync(file, text, {mode: 0o600}); return file; };
/** Pi's file for the session `id` in `directory`, where Aux keeps a chat's own: its files are named for the session id. */
const sessionFile = (directory, id) => { try { const name = readdirSync(directory).find(name => name.includes(id)); return name && path.join(directory, name); } catch {} };
/** A session file of Pi's own store (an imported chat's `nativeFile`) when it holds the session `id`: Pi names its files
 * `<time>_<id>.jsonl`, and a chat that started afresh since holds a session of its own instead. */
const fileOf = (file, id) => typeof file === 'string' && !!id && path.basename(file).includes(id) ? file : undefined;
/** A fork's source: the imported session's file, else the source chat's own session in its run folder. */
const forkSource = ({forkFrom = {}, resume}) => {
  const file = fileOf(forkFrom.nativeFile, resume) ?? (forkFrom.runDir && sessionFile(path.join(forkFrom.runDir, '.pi-sessions'), resume));
  return file && existsSync(file) ? file : undefined;
};

export async function runPi(entry, request, ctx, env) {
  const runDir = request.runDir ?? request.cwd, sessions = path.join(runDir, '.pi-sessions');
  const prompt = {type: 'prompt', message: request.prompt, ...(request.images?.length ? {images: request.images.map(image => ({type: 'image', data: image.data, mimeType: image.mimeType}))} : {})};
  // Where Aux's history of the session stands (native-history.mjs): Pi goes back to the kept turn's last entry first
  // (Aux's /aux-rewind, pi-extension.mjs), and the prompt follows once it says it is there. A parked Pi holding the
  // session goes back the same way; a fork is a new session, so never a parked one.
  const rewindTo = request.resume ? request.rewind?.at : undefined, forking = !!request.resume && !!request.fork, nativeFile = fileOf(request.nativeFile, request.resume);
  let waiting = rewindTo !== undefined;
  const opening = waiting ? {type: 'prompt', message: `/${AUX_REWIND} ${rewindTo}`} : prompt;
  const reused = forking ? undefined : takeWarmHost(request);
  let host, child, session, fresh = !reused;
  if (reused) {
    host = reused;
    child = host.child;
    session = host.session;
    Object.assign(ctx.current, {child, host});
    ctx.dispatch({type: 'spawned', attempt: ctx.attempt});
    ctx.dispatch({type: 'ready', attempt: ctx.attempt});
    if (request.keep) ctx.feed(ctx.attempt, [{type: 'session', id: session}]);
    if (child.stdin.writable) child.stdin.write(JSON.stringify(opening) + '\n');
    if (!waiting) ctx.feed(ctx.attempt, [{type: 'prompted'}]);
  } else {
    // `--session-id` creates the session when it is missing, which would drop the chat's history: a lost one says so.
    if (request.resume && !(forking ? forkSource(request) : nativeFile ? existsSync(nativeFile) : sessionFile(sessions, request.resume))) {
      ctx.dispatch({type: 'spawned', attempt: ctx.attempt});
      ctx.feed(ctx.attempt, [{type: 'error', code: 'resume', message: `${entry.product} could not find the session.`}], true);
      return;
    }
    // A fork is a session of the chat's own: a copy of the source, entry ids and all (`--fork`), under a new id.
    session = forking || !request.resume ? randomUUID() : request.resume;
    const tag = randomBytes(6).toString('hex');
    const extension = writePrivate(path.join(runDir, `aux-pi-extension-${tag}.ts`), PI_EXTENSION_SOURCE);
    const instructions = request.systemPrompt ? writePrivate(path.join(runDir, `aux-instructions-${tag}.md`), request.systemPrompt) : null;
    const createdFiles = [extension, ...(instructions ? [instructions] : [])];
    // A repository's project-local Pi files load only in a folder the person trusts (`projectTrusted`, aux-daemon.mjs).
    // A tool-less quick call: none of Pi's tools, its extensions' and MCP ones included, and no MCP server (1.7.0, checked live).
    const args = extensions => ['--mode', 'rpc', ...(extensions ? [] : ['--no-extensions']), ...(request.noTools ? ['--no-tools', '--no-mcp'] : []), request.projectTrusted ? '--approve' : '--no-approve', '-e', extension,
      ...(request.model ? ['--model', request.model] : []), ...(request.effort ? ['--thinking', request.effort] : []),
      ...(instructions ? ['--append-system-prompt', instructions] : []),
      ...(!request.keep ? ['--no-session'] : forking ? ['--fork', forkSource(request), '--session-dir', sessions, '--session-id', session]
        : nativeFile ? ['--session', nativeFile] : ['--session-dir', sessions, '--session-id', session])];
    const env$ = {...env, ...(request.mcp?.url ? {AUX_MCP_URL: request.mcp.url, AUX_MCP_TOKEN: request.mcp.token} : {})};
    const start = extensions => {
      const started = launch(request.file, args(extensions), {cwd: request.cwd, env: env$, stdin: 'pipe', unconfined: unconfined(request)});
      started.stdin.on('error', () => {});
      started.stdin.write(JSON.stringify(opening) + '\n');
      return started;
    };
    try {
      // Pi won't start when one of the person's extensions fails to load. Then the turn runs again with theirs off (Aux's
      // still loads), and the chat names the one that failed, so a broken extension never takes Pi away.
      child = start(true);
      Object.assign(ctx.current, {child});
      ctx.dispatch({type: 'spawned', attempt: ctx.attempt});
      if (request.keep) ctx.feed(ctx.attempt, [{type: 'session', id: session}]);
      if (!waiting) ctx.feed(ctx.attempt, [{type: 'prompted'}]);
      let {failed, stderr} = await extensionFailure(child);
      if (failed && ctx.live()) {
        child = start(false);
        stderr = '';
        ctx.current.child = child;
        ctx.dispatch({type: 'spawned', attempt: ctx.attempt});
        ctx.feed(ctx.attempt, extensionsOffNotice(entry.product, failed));
      }
      host = processHost(child, stderr);
      host.files.push(...createdFiles);
    } catch (error) {
      ctx.files.push(...createdFiles);
      throw error;
    }
  }
  const parser = PARSERS[entry.driver]();
  const approve = request.approve ?? deny;
  const send = record => { if (child.stdin.writable) child.stdin.write(JSON.stringify(record) + '\n'); };
  // Decline any trailing extension UI prompts while parked between turns so Pi never blocks on stdin.
  host.between = record => {
    if (record.type === 'extension_ui_request' && record.id) send({type: 'extension_ui_response', id: record.id, cancelled: true});
  };
  /** Pi's own questions: Aux's approval for a tool call, and what the person's extensions ask (a yes or no, a choice, a
   * line or a text) on Aux's question card. With nobody to ask, or an answer left empty, it is cancelled. */
  const answer = async record => {
    if (record.method === 'confirm' && record.title === AUX_ASK) {
      let call = {};
      try { call = JSON.parse(record.message ?? '{}'); } catch {}
      // One of Aux's own tools is asked when it reaches Aux; the extension doesn't ask for those.
      let allowed = false;
      try { allowed = !!(await approve(piApprovalRequest(call, request.cwd)))?.allow; } catch {}
      send({type: 'extension_ui_response', id: record.id, confirmed: allowed});
      return;
    }
    const question = extensionQuestion(record);
    if (!question) return;
    const [given] = request.ask ? await request.ask([question]).catch(() => null) ?? [] : [];
    const text = String(given ?? '').trim();
    if (!text) return send({type: 'extension_ui_response', id: record.id, cancelled: true});
    send({type: 'extension_ui_response', id: record.id, ...(record.method === 'confirm' ? {confirmed: /^yes$/i.test(text)} : {value: text})});
  };
  Object.assign(ctx.current, {child, host, interrupt: () => send({type: 'abort'})});
  /** Aux's extension's status lines: where Pi went back to (then the prompt goes, or the session starts afresh, never on
   * from where it was), and the leaf the turn ended on, its mark. */
  const status = ({statusKey, statusText}) => {
    if (statusKey === AUX_LEAF) return statusText ? [{type: 'native', id: statusText}] : [];
    if (statusKey !== AUX_REWOUND || !waiting) return [];
    waiting = false;
    if (statusText !== rewindTo) return [{type: 'error', code: 'resume', message: `${entry.product} could not go back to where the chat was.`}];
    send(prompt);
    return [{type: 'prompted'}];
  };
  const {ended} = await watchTurn(host, parser, record => {
    if (record.type === 'extension_ui_request') {
      if (record.method === 'setStatus') return status(record);
      answer(record);
      return [];
    }
    return parser.push(record);
  }, ctx, !!request.resume && (fresh || rewindTo !== undefined));
  if (ended) await settleHost(host, request, ctx, request.keep ? session : undefined, {busy: ctx.cause() === 'cancelled' || parser.pending()});
}

/** `pi --list-models` prints a table: provider, model, context, max output, thinking, images. Its ids are
 * `provider/model`, what --model takes. */
export function piModels(result) {
  if (result.exitCode !== 0) return [];
  const size = text => { const [, number, unit] = /^([\d.]+)([KM]?)$/i.exec(text ?? '') ?? []; return number ? Math.round(Number(number) * (unit?.toUpperCase() === 'M' ? 1e6 : unit ? 1e3 : 1)) : undefined; };
  return result.stdout.split('\n').slice(1).map(line => line.trim().split(/\s+/)).filter(cells => cells.length >= 6 && cells[0] !== 'provider')
    .map(([provider, model, context, , thinking, images]) => ({id: `${provider}/${model}`, name: model,
      ...(thinking === 'yes' ? {efforts: ['minimal', 'low', 'medium', 'high', 'xhigh']} : {}), vision: images === 'yes',
      ...(size(context) ? {contextWindow: size(context)} : {})}));
}
export {MCP_SERVER_NAME};
