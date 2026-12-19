/** Rewind and fork inside the session of an ACP agent that has a way to (native-history.mjs): before the turn's prompt,
 * its own session is moved to where Aux's chat now stands, and the turn is marked as the agent's reader marks an
 * imported one (native-sessions/readers), so a later rewind finds it either way. Each way was checked against the
 * agent itself: Grok Build 1.0.100, OpenCode 2.5.1, Droid 1.27.0. A move that fails throws a resume failure, so the turn
 * starts afresh with Aux's handoff (rpc.mjs startFailed) rather than going on in a session that still holds what went. */
import {randomUUID} from 'node:crypto';
import {existsSync, readFileSync, readdirSync, statSync} from 'node:fs';
import {homedir} from 'node:os';
import path from 'node:path';
import {capture} from './process.mjs';
import {probe, resumeFailed} from './rpc.mjs';

const failed = message => resumeFailed(Error(message));
const resumeError = error => { throw resumeFailed(error); };

/** Grok Build. A turn's mark is its prompt's index, as the reader's (`promptIndex`). `_x.ai/rewind/execute` cuts the
 * session at a prompt, that prompt and everything after it going (`force`: the session is Aux's to move; only the
 * conversation, as Claude Code's and Codex's rewinds leave files alone), and `_x.ai/session/fork` copies a session
 * through a prompt into a new one, whose id Aux picks. The fork reads the source from its folder, found by the id in
 * Grok's sessions (`$GROK_HOME/sessions/<url-encoded folder>/<id>`, the reader's layout). */
function grokFolder(env, id) {
  const sessions = path.join(env?.GROK_HOME || path.join(homedir(), '.grok'), 'sessions');
  let folders = [];
  try { folders = readdirSync(sessions); } catch {}
  const found = folders.find(folder => existsSync(path.join(sessions, folder, id)));
  return found && decodeURIComponent(found);
}
/** Latest promptIndex recorded in a Grok session's updates.jsonl (used after headless Grok turns so
 * subsequent ACP or headless rewinds have the exact prompt mark). */
export function grokLastPromptIndex(env, id) {
  if (!id) return undefined;
  const sessions = path.join(env?.GROK_HOME || path.join(homedir(), '.grok'), 'sessions');
  let folders = [];
  try { folders = readdirSync(sessions); } catch { return undefined; }
  const folder = folders.find(name => existsSync(path.join(sessions, name, id, 'updates.jsonl')));
  if (!folder) return undefined;
  const log = path.join(sessions, folder, id, 'updates.jsonl');
  try {
    const size = statSync(log).size;
    if (size <= 0) return undefined;
    const raw = readFileSync(log, 'utf8');
    const tail = raw.length > 131072 ? raw.slice(raw.length - 131072) : raw;
    let last;
    for (const line of tail.split('\n')) {
      if (!line.includes('promptIndex')) continue;
      try {
        const record = JSON.parse(line);
        const idx = record?.params?.update?._meta?.promptIndex;
        if (Number.isSafeInteger(idx) && idx >= 0) last = idx;
      } catch {}
    }
    return last !== undefined ? String(last) : undefined;
  } catch { return undefined; }
}
async function grokFork(peer, {resume, cwd, rewind}, env) {
  // `before` is the first dropped prompt: the fork keeps every prompt before it.
  const through = rewind?.before === undefined ? undefined : Number(rewind.before) - 1;
  if (through !== undefined && !(through >= 0)) throw failed('Grok Build has no prompt to fork through.');
  const sessionId = randomUUID();
  await peer.request('_x.ai/session/fork', {sourceSessionId: resume, sourceCwd: grokFolder(env, resume) ?? cwd, newCwd: cwd, newSessionId: sessionId,
    ...(through === undefined ? {} : {targetPromptIndex: through})}).catch(resumeError);
  return sessionId;
}
/** The prompts a Grok session holds, each as its index and when it was made (an index is used again after a rewind). */
const grokPoints = async (peer, sessionId) => {
  const points = (await peer.request('_x.ai/rewind/points', {sessionId}).catch(() => undefined))?.rewind_points;
  return Array.isArray(points) ? points.filter(point => Number.isSafeInteger(point?.prompt_index)) : [];
};
const grok = {
  async move({peer, request, env}) {
    if (request.fork) return {resume: await grokFork(peer, request, env), forked: true};
    const target = Number(request.rewind?.before);
    if (!Number.isSafeInteger(target) || target < 0) throw failed('Grok Build has no prompt index to rewind to.');
    return {resume: request.resume, async after(sessionId) {
      const done = await peer.request('_x.ai/rewind/execute', {sessionId, targetPromptIndex: target, mode: 'conversation_only', force: true}).catch(resumeError);
      if (done?.success !== true) throw failed(`Grok Build could not rewind its session${done?.error ? `: ${done.error}` : ''}.`);
      return {reverted: true};
    }};
  },
  /** The turn's prompt is the first one the session gained while it ran: a prompt Grok adds itself (a compaction's) comes after it. */
  async marker(peer, sessionId) {
    const key = point => `${point.prompt_index}@${point.created_at}`;
    const before = new Set((await grokPoints(peer, sessionId)).map(key));
    return {seen() {}, async mark() {
      const added = (await grokPoints(peer, sessionId)).filter(point => !before.has(key(point))).map(point => point.prompt_index);
      return added.length ? String(Math.min(...added)) : undefined;
    }};
  },
};

/* See THIRD_PARTY.md for applicable source credits. */
async function opencodeApi({file, cwd}, env, method, route, body) {
  const result = await capture(file, ['api', '--standalone', method, route, ...(body ? ['-d', JSON.stringify(body)] : [])],
    {cwd, env, timeoutMs: 60000, maxBytes: 64 << 20});
  let answer;
  try { answer = JSON.parse(result.stdout); } catch {}
  if (result.exitCode !== 0 || !answer || answer._tag) throw failed(`OpenCode could not ${method === 'GET' ? 'read' : 'move'} its session${answer?.message ? `: ${answer.message}` : ''}.`);
  return answer;
}
/* See THIRD_PARTY.md for applicable source credits. */
async function opencodeBoundary(request, env, sessionId, at) {
  let next, cursor;
  for (;;) {
    const page = await opencodeApi(request, env, 'GET', `/api/session/${encodeURIComponent(sessionId)}/message?${cursor ? `cursor=${encodeURIComponent(cursor)}` : 'order=desc&limit=100'}`);
    for (const message of page.data ?? []) {
      if (message.id === at) return next;
      if (message.type !== 'idle') next = message.id;
    }
    cursor = page.cursor?.next;
    if (!cursor) throw failed('OpenCode no longer has the message its session goes back to.');
  }
}
/** OpenCode. A turn's mark is its last assistant message's id, as the reader's: the message its replies stream under
 * (ACP chunks' `messageId`; a reasoning chunk's is `<id>:reasoning:<n>`). A rewind stages a revert to the first message
 * after the kept turn (its API's `revert/stage`, files left as they are), which the turn's prompt commits; a fork is a
 * new session holding the history before that message (`fork`'s `before`). A fork copies messages under new ids, so
 * marks from before it no longer name the fork's messages: rewinding the forked chat past its fork starts afresh. */
const opencode = {
  async move({request, env}) {
    const before = request.rewind?.at ? await opencodeBoundary(request, env, request.resume, request.rewind.at) : undefined;
    if (request.fork) {
      const forked = await opencodeApi(request, env, 'POST', `/api/session/${encodeURIComponent(request.resume)}/fork`, before ? {before} : {});
      if (typeof forked.data?.id !== 'string') throw failed('OpenCode did not open the forked session.');
      return {resume: forked.data.id, forked: true};
    }
    if (before) await opencodeApi(request, env, 'POST', `/api/session/${encodeURIComponent(request.resume)}/revert/stage`, {messageID: before, files: false});
    return {resume: request.resume};
  },
  marker: () => streamedMark(id => id.replace(/:reasoning:\d+$/, '')),
};

/** Droid. A turn's mark is its last message's id, as the reader's: its replies stream under it (a long one's chunks as
 * `<id>:segment:<n>`). Its ACP forks a session through the turn holding a message (`session/fork` with the
 * `_meta.jetbrains.air.fork` point, the one Droid's JetBrains client sends) and opens the fork, keeping every message's
 * id; it has no way to cut a session in place, so a rewind is that fork too, and the session it left keeps every turn. */
const droid = {
  async move({peer, request, where, capabilities}) {
    if (!capabilities.sessionCapabilities?.fork) throw failed('This Droid cannot fork a session.');
    const at = request.rewind?.at;
    const opened = await peer.request('session/fork', {sessionId: request.resume, ...where,
      ...(at ? {_meta: {jetbrains: {air: {fork: {version: 1, messageId: at}}}}} : {})}).catch(resumeError);
    if (typeof opened?.sessionId !== 'string') throw failed('Droid did not open the forked session.');
    return {opened, forked: true};
  },
  marker: () => streamedMark(id => id.replace(/:segment:\d+$/, '')),
};

/** The id of the last message the agent's replies streamed under during the prompt. */
function streamedMark(clean) {
  let last;
  return {
    seen(update) {
      if ((update?.sessionUpdate === 'agent_message_chunk' || update?.sessionUpdate === 'agent_thought_chunk') && typeof update.messageId === 'string' && update.messageId) last = clean(update.messageId);
    },
    mark: async () => last,
  };
}

const NATIVE = Object.freeze({grok, opencode, droid});
/** The agent's own way back, by its catalog id; none for the other ACP agents. */
export const acpNative = id => Object.hasOwn(NATIVE, id) ? NATIVE[id] : undefined;

/** A headless Grok turn (Full access, plan mode) that goes back: its print mode can't, so its session is forked over ACP
 * first, through the prompt before the first dropped one, and the turn goes on in the fork. The session it left keeps
 * every prompt. */
export async function grokForkOverAcp({file, env, cwd, auth, request}) {
  return probe(file, ['--no-auto-update', 'agent', '--no-leader', 'stdio'], {env, cwd, timeoutMs: 60000, jsonrpc: true, strict: true}, undefined, async peer => {
    const init = await peer.request('initialize', {protocolVersion: 1, clientCapabilities: {fs: {readTextFile: false, writeTextFile: false}, terminal: false},
      clientInfo: {name: 'aux', title: 'Aux', version: request.clientVersion ?? '1.0.0'}});
    const method = typeof auth === 'function' ? auth(init) : auth;
    if (method && (init?.authMethods ?? []).some(each => each?.id === method)) await peer.request('authenticate', {methodId: method});
    return grokFork(peer, request, env);
  }).catch(error => { throw error?.resume ? error : resumeFailed(error); });
}
