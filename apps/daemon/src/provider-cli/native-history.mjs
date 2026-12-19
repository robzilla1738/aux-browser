/* See THIRD_PARTY.md for applicable source credits. */
import {createHash} from 'node:crypto';
import {existsSync, lstatSync, readFileSync, readdirSync, realpathSync, renameSync, unlinkSync, writeFileSync} from 'node:fs';
import {homedir} from 'node:os';
import path from 'node:path';

/** How each CLI moves its own session back: 'resume-at' goes back to a kept turn's mark (Claude Code, OpenCode, Droid,
 * Pi), 'revert' cuts before a dropped turn's mark (Codex, Grok). */
export const NATIVE_REWINDS = Object.freeze(['resume-at', 'revert']);

const identity = message => JSON.stringify([message?.role ?? null, message?.timestamp ?? null, message?.toolCallId ?? null]);
/** Each prefix's digest: `[0]` for none, `[n]` for messages[0..n). */
export function prefixDigests(messages) {
  const digests = [''];
  for (const message of messages) digests.push(createHash('sha256').update(digests.at(-1)).update(identity(message)).digest('hex').slice(0, 32));
  return digests;
}
export const digestOf = messages => prefixDigests(messages).at(-1);

/** CONTRACT, the native history (the one entry point; aux-daemon.mjs's turn calls it before every resume). `turns`: the
 * kept session's records, oldest first; `messages`: the chat now; `by`: the CLI's way back (NATIVE_REWINDS), or none;
 * `provider`: the CLI's, whose replies a turn's own rows hold.
 * Returns how the session meets the chat:
 * - `{turns, sent, at?, before?}`: the newest turn that still stands is `turns.at(-1)` and the session has seen `sent`
 *   messages once it is back there. When turns after it went, `at` is its mark (where Claude Code resumes) and `before`
 *   the first dropped turn's (where Codex cuts); with none gone the session simply continues.
 * - `null`: no turn stands, or the CLI can't drop the ones that went. The CLI starts afresh with the handoff. */
export function nativeRewind(turns, messages, by, provider) {
  const digests = prefixDigests(messages);
  const matchesProvider = typeof provider === 'function' ? provider : value => value === provider;
  // A stopped turn's record (`partial`) ends at its last row, since its unfinished reply is not replayed (convert.ts).
  const own = turn => (turn.partial || messages[turn.sent - 1]?.role === 'assistant') && messages.slice(turn.given, turn.sent).every(message => message.role !== 'assistant' || matchesProvider(message.provider));
  const standing = turns.findLastIndex(turn => !turn.failed && turn.given <= messages.length && digests[turn.given] === turn.digest && turn.sent <= messages.length && own(turn));
  if (standing < 0) return null;
  const kept = turns.slice(0, standing + 1), dropped = turns[standing + 1], at = kept.at(-1).native;
  if (!dropped) return {turns: kept, sent: kept.at(-1).sent, ...(kept.at(-1).partial ? {partial: true} : {})};
  if (!(by === 'resume-at' ? at : by === 'revert' ? dropped.native : undefined)) return null;
  return {turns: kept, sent: kept.at(-1).sent, ...(at ? {at} : {}), ...(dropped.native ? {before: dropped.native} : {})};
}

/** The records after a turn that ended well: the ones it continued from, then its own. */
export const recordTurn = (turns, {messages, sent, native, partial = false}) =>
  [...turns, {given: messages.length, digest: digestOf(messages), sent, ...(native ? {native} : {}), ...(partial ? {partial} : {})}];

/** The records after a turn that did not end well, on the session it continued (`standing`, the records that stood as it
 * began). Claude Code (`resume-at`) goes back to the last of them; Codex (`revert`) cuts before the failed turn's own mark,
 * else before the turn it was itself going back past (`before`), and a failed turn that started nothing in the thread
 * leaves nothing to cut. A CLI that can't go back keeps its session as it is (the caller leaves its records alone). */
export function recordFailure(standing, by, {native, before} = {}) {
  const mark = by === 'revert' ? native ?? before : undefined;
  if (!standing.length || (by === 'revert' && !mark)) return standing;
  return [...standing, {failed: true, ...(mark ? {native: mark} : {})}];
}

const savedMark = native => native === undefined || (typeof native === 'string' && native.length <= 256);
/** Saved records, checked as data (a damaged file keeps none). A failed turn's mark can only be the last. */
export const savedTurns = value => Array.isArray(value) && value.every((turn, index) => turn?.failed === true
  ? index === value.length - 1 && savedMark(turn.native)
  : Number.isInteger(turn?.given) && turn.given >= 0 && Number.isInteger(turn.sent) && turn.sent >= turn.given && /^(?:[0-9a-f]{32})?$/.test(turn.digest ?? '-') && savedMark(turn.native))
  ? value.map(({failed, given, digest, sent, native, partial}) => failed ? {failed, ...(native ? {native} : {})}
    : {given, digest, sent, ...(native ? {native} : {}), ...(partial === true ? {partial} : {})}) : undefined;

const CLAUDE_MEMORY_EDIT_TOOLS = new Set(['Write', 'Edit', 'MultiEdit']);
const encodeClaudeProject = directory => directory.replace(/[^A-Za-z0-9-]/g, '-');
const withinDir = (root, target) => {
  const relative = path.relative(root, target);
  return relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative);
};

function findClaudeSessionJsonl(projectsRoot, sessionId, cwd) {
  if (!sessionId || typeof sessionId !== 'string' || /[/\\]/.test(sessionId) || sessionId === '.' || sessionId === '..') return null;
  const filename = `${sessionId}.jsonl`;
  const candidates = new Set();
  if (typeof cwd === 'string' && cwd) {
    const resolved = path.resolve(cwd);
    candidates.add(encodeClaudeProject(resolved));
    try { candidates.add(encodeClaudeProject(realpathSync(resolved))); } catch {}
  }
  for (const slug of candidates) {
    const candidate = path.join(projectsRoot, slug, filename);
    if (existsSync(candidate)) return candidate;
  }
  let entries = [];
  try { entries = readdirSync(projectsRoot); } catch { return null; }
  for (const name of entries) {
    const candidate = path.join(projectsRoot, name, filename);
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

function applyEdit(content, oldString, newString, replaceAll = false) {
  if (typeof content !== 'string' || typeof oldString !== 'string' || typeof newString !== 'string' || oldString === '') return undefined;
  if (replaceAll) return content.includes(oldString) ? content.replaceAll(oldString, newString) : undefined;
  const at = content.indexOf(oldString);
  if (at < 0) return undefined;
  return content.slice(0, at) + newString + content.slice(at + oldString.length);
}

function applyMultiEdit(content, edits) {
  if (typeof content !== 'string' || !Array.isArray(edits) || !edits.length) return undefined;
  let current = content;
  for (const edit of edits) {
    current = applyEdit(current, edit?.old_string ?? edit?.oldString, edit?.new_string ?? edit?.newString, (edit?.replace_all ?? edit?.replaceAll) === true);
    if (current === undefined) return undefined;
  }
  return current;
}

function resolveAutoMemoryPath(filePath, memoryRoot, realMemoryRoot) {
  if (typeof filePath !== 'string' || !filePath) return null;
  const resolved = path.resolve(filePath);
  if (withinDir(memoryRoot, resolved)) return path.join(realMemoryRoot, path.relative(memoryRoot, resolved));
  if (withinDir(realMemoryRoot, resolved)) return resolved;
  return null;
}

/* See THIRD_PARTY.md for applicable source credits. */
export function rollbackClaudeAutoMemory({sessionId, cursorUuid, cwd, configDir, home = homedir()} = {}) {
  const empty = {reverted: [], deleted: [], skipped: []};
  if (!sessionId || !cursorUuid || typeof cursorUuid !== 'string') return empty;
  const baseDir = configDir || path.join(home, '.claude');
  const projectsRoot = path.join(baseDir, 'projects');
  const jsonlPath = findClaudeSessionJsonl(projectsRoot, sessionId, cwd);
  if (!jsonlPath) return empty;

  let text;
  try { text = readFileSync(jsonlPath, 'utf8'); } catch { return empty; }
  const records = [], byUuid = new Map();
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    let parsed;
    try { parsed = JSON.parse(line); } catch { continue; }
    if (!parsed || typeof parsed !== 'object') continue;
    records.push(parsed);
    if (typeof parsed.uuid === 'string' && parsed.uuid) byUuid.set(parsed.uuid, parsed);
  }
  if (!byUuid.has(cursorUuid)) return empty;

  // Walk backwards from the latest record on the active branch whose ancestor chain reaches `cursorUuid`.
  let retracted = null;
  for (let index = records.length - 1; index >= 0; index--) {
    const start = records[index];
    if (typeof start.uuid !== 'string' || !start.uuid) continue;
    if (start.uuid === cursorUuid) { retracted = []; break; }
    const chain = [], seen = new Set();
    let current = start;
    while (current && typeof current.uuid === 'string' && !seen.has(current.uuid)) {
      if (current.uuid === cursorUuid) { retracted = chain.reverse(); break; }
      seen.add(current.uuid);
      chain.push(current);
      current = typeof current.parentUuid === 'string' ? byUuid.get(current.parentUuid) : undefined;
    }
    if (retracted) break;
  }
  if (!retracted?.length) return empty;

  const memoryRoot = path.join(path.dirname(jsonlPath), 'memory');
  let realMemoryRoot;
  try { realMemoryRoot = realpathSync(memoryRoot); } catch { return empty; }

  const toolUses = new Map();
  for (const record of retracted) {
    if (record.type !== 'assistant') continue;
    for (const block of Array.isArray(record.message?.content) ? record.message.content : []) {
      if (block?.type === 'tool_use' && CLAUDE_MEMORY_EDIT_TOOLS.has(block.name) && typeof block.id === 'string') {
        toolUses.set(block.id, {name: block.name, input: block.input && typeof block.input === 'object' ? block.input : {}});
      }
    }
  }
  if (!toolUses.size) return empty;

  const byFile = new Map();
  for (const record of retracted) {
    if (record.type !== 'user') continue;
    const resultMeta = record.toolUseResult && typeof record.toolUseResult === 'object' ? record.toolUseResult
      : record.tool_use_result && typeof record.tool_use_result === 'object' ? record.tool_use_result : null;
    const toolResults = (Array.isArray(record.message?.content) ? record.message.content : []).filter(block => block?.type === 'tool_result');
    for (const block of toolResults) {
      if (block.is_error === true) continue;
      const use = toolUses.get(block.tool_use_id);
      if (!use) continue;
      const meta = resultMeta && (toolResults.length === 1 || !resultMeta.filePath
        || (typeof use.input.file_path === 'string' && path.resolve(resultMeta.filePath) === path.resolve(use.input.file_path))) ? resultMeta : null;
      const target = resolveAutoMemoryPath(meta?.filePath ?? use.input.file_path, memoryRoot, realMemoryRoot);
      if (!target) continue;

      let before, after;
      if (use.name === 'Write') {
        before = meta?.type === 'create' || meta?.originalFile === null ? null
          : typeof meta?.originalFile === 'string' ? meta.originalFile : undefined;
        after = typeof meta?.content === 'string' ? meta.content
          : typeof use.input.content === 'string' ? use.input.content : undefined;
      } else if (use.name === 'Edit') {
        before = typeof meta?.originalFile === 'string' ? meta.originalFile : undefined;
        after = typeof meta?.content === 'string' ? meta.content
          : applyEdit(before, meta?.oldString ?? use.input.old_string, meta?.newString ?? use.input.new_string,
            (meta?.replaceAll ?? use.input.replace_all) === true);
      } else if (use.name === 'MultiEdit') {
        before = typeof meta?.originalFile === 'string' ? meta.originalFile : undefined;
        after = typeof meta?.content === 'string' ? meta.content
          : applyMultiEdit(before, meta?.edits ?? use.input.edits);
      }

      const existing = byFile.get(target);
      if (!existing) {
        if (before === undefined || after === undefined) byFile.set(target, {unverifiable: true});
        else byFile.set(target, {originalBefore: before, expectedCurrent: after, externalWrite: false});
      } else if (before === undefined || after === undefined) {
        existing.unverifiable = true;
      } else {
        if (existing.expectedCurrent !== before) existing.externalWrite = true;
        existing.expectedCurrent = after;
      }
    }
  }

  const reverted = [], deleted = [], skipped = [];
  for (const [target, state] of byFile) {
    if (state.unverifiable) { skipped.push({path: target, reason: 'unverifiable'}); continue; }
    if (state.externalWrite) { skipped.push({path: target, reason: 'external-write'}); continue; }
    let stat;
    try { stat = lstatSync(target); } catch (error) {
      if (error.code === 'ENOENT') {
        if (state.originalBefore !== null) skipped.push({path: target, reason: 'missing'});
        continue;
      }
      skipped.push({path: target, reason: error.code ?? 'stat-failed'});
      continue;
    }
    if (!stat.isFile()) { skipped.push({path: target, reason: 'not-file'}); continue; }
    let realParent;
    try { realParent = realpathSync(path.dirname(target)); } catch { skipped.push({path: target, reason: 'outside-memory'}); continue; }
    if (realParent !== realMemoryRoot && !withinDir(realMemoryRoot, realParent)) {
      skipped.push({path: target, reason: 'outside-memory'});
      continue;
    }
    let actual;
    try { actual = readFileSync(target, 'utf8'); } catch { skipped.push({path: target, reason: 'read-failed'}); continue; }
    if (actual !== state.expectedCurrent) {
      skipped.push({path: target, reason: 'external-write'});
      continue;
    }
    if (state.originalBefore === null) {
      unlinkSync(target);
      deleted.push(target);
    } else {
      const tmp = `${target}.${process.pid}.rollback.tmp`;
      writeFileSync(tmp, state.originalBefore, {mode: stat.mode & 0o777});
      renameSync(tmp, target);
      reverted.push(target);
    }
  }
  return {reverted, deleted, skipped};
}
