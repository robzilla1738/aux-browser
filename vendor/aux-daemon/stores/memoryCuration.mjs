import {mkdir, readFile, readdir, rm} from 'node:fs/promises';
import path from 'node:path';
import {BRIEFINGS, briefing as briefingText, frontmatter, withoutHistory} from '../memory/pages.mjs';
import {forgetSubjects, readPages, subjects} from '../memory/files.mjs';
import {CANDIDATES, names, rank} from '../memory/recall.mjs';
import {MIN_TRANSCRIPT, SYSTEM as EXTRACTION_SYSTEM, append, parse, pieceChars, pieces, prompt as extractionPrompt, queriesOf, said as saidIn} from '../memory/extract.mjs';
import {review} from '../memory/lint.mjs';
import {FIRST_WINDOW_DAYS, apply, choosePrompt, chosen, evidence, fitsWhole, parsePlan, planPrompt, system as curationSystem} from '../memory/curate.mjs';
import {promptFor} from '../prompt-set/runtime.mjs';
import {CLOSED, SPACES_DIR, firstSpace, folderOf, portableFolderOf, inScope, scopeOf, scoped, scopes} from '../memory/spaces.mjs';

/** How long a chat stays quiet before its new messages are read. */
export const QUIET_MS = 120_000;
/** How often the scheduler looks for chats left unread and for a due overnight pass. */
const TICK_MS = 300_000;
/** The daemon has this long to settle after starting before a missed overnight pass runs. */
const SETTLE_MS = 180_000;
/** Chats whose read position is remembered; the oldest go first. */
const MAX_MARKS = 300;
const EXTRACTION_TOKENS = 8192, CURATION_TOKENS = 12_000, CURATION_TIMEOUT_MS = 600_000;
export const extractionTimeoutMs = chars => 120_000 + Math.ceil(chars / 100_000) * 60_000;
/** What one curation pass may spend, in tokens as the model reports them. A Space reached after that keeps
 * its notes unread for the next pass. (A coding CLI reports about 24,000 a call for its own instructions.) */
export const PASS_BUDGET = 200_000;
/** The overnight pass runs on the battery at or above this charge, in percent. */
const BATTERY_FLOOR = 50;
/** How many pages a question's names may add to a search that the index did not return. */
const NAMED_PAGES = 3;
const NO_USAGE = Object.freeze({input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, costUsd: 0});

const pad = value => String(value).padStart(2, '0');
/** Work Aux's quit ended (the daemon's background stop: its abort reason or refused admission carry this code). */
const endedByStop = error => error?.code === 'AUX_BACKGROUND_ADMISSION_CLOSED' || error?.message === 'AUX_BACKGROUND_ADMISSION_CLOSED';
const localDay = date => `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
const localTime = date => `${pad(date.getHours())}:${pad(date.getMinutes())}`;
const visible = messages => messages.filter(message => ['user', 'assistant', 'toolResult'].includes(message?.role)).length;

/** The most recent time the clock read `hour`:00, at or before `now`. */
export function lastDue(now, hour) {
  const due = new Date(now);
  due.setHours(hour, 0, 0, 0);
  if (due.getTime() > now) due.setDate(due.getDate() - 1);
  return due.getTime();
}

export function create({stores: {memoryCuration: m}}) {
  const started = Date.now(), quiet = new Map(), reading = new Set(), dreams = new Map(), nights = new Set(), saves = new Map();

  // The record: the supplied dream state's two fields, with Aux's own under `aux`.
  const statePath = accountRoot => path.join(m.controlAccountRoot(accountRoot), 'memory-private', '.dream-state.json');
  const records = new Map();
  /** The record as last read or written: this daemon is its only writer, so the file is read once. */
  const readRecord = async accountRoot => {
    const file = statePath(accountRoot);
    if (records.has(file)) return records.get(file);
    let record = {};
    try {
      const saved = JSON.parse(await readFile(file, 'utf8'));
      if (saved && typeof saved === 'object' && !Array.isArray(saved)) record = saved;
    } catch { /* no record yet */ }
    if (!records.has(file)) records.set(file, record);
    return records.get(file);
  };
  const auxOf = record => ({episodicSeen: {}, extraction: {}, pending: {}, ...record.aux && typeof record.aux === 'object' ? record.aux : {}});
  /** The supplied writer's inner step: what it is handed is merged into the file, one write at a time, so
   * the supplied two-field saves keep `aux` and Aux's saves keep the two fields. A function gets the
   * record as it is and returns the fields to change. */
  const saveState = (accountRoot, change) => {
    const file = statePath(accountRoot);
    const next = (saves.get(file) ?? Promise.resolve()).catch(() => {}).then(async () => {
      const record = await readRecord(accountRoot), next = {...record, ...typeof change === 'function' ? change(record) : change};
      await mkdir(path.dirname(file), {recursive: true, mode: 0o700});
      // A temporary file and a rename, so a reader never sees a half-written record.
      await m.atomicWrite(file, JSON.stringify(next, null, 2));
      records.set(file, next);
    });
    saves.set(file, next);
    return next.finally(() => { if (saves.get(file) === next) saves.delete(file); });
  };
  /** Changes Aux's own part of the record, through the supplied writer (which holds the daemon open for it). */
  const saveAux = (accountRoot, update) => m.saveDreamState(accountRoot, record => ({aux: update(auxOf(record))}));

  // Spaces: which Space a chat belongs to, and which folder is that Space's memory.

  const spacesOf = record => ({home: null, folders: {}, names: {}, profiles: {}, ...auxOf(record).spaces});
  /** The Space a chat already has: its own, or that of the chat it came from (a subagent, a side chat, a
   * branch, a routine's run). */
  function knownSpace(accountId, session, depth = 0) {
    const own = session?.browserBinding?.spaceId ?? session?.toolState?.memory?.space;
    if (typeof own === 'string' && own) return own;
    if (!session || depth > 4) return null;
    const from = session.parentId ?? session.branchedFrom ?? (session.routineId ? m.getRoutine(accountId, session.routineId)?.parentSessionId : null);
    const parent = from ? m.SessionStore.get(accountId, from) : null;
    return parent ? knownSpace(accountId, parent, depth + 1) : null;
  }
  const listSpaces = reply => (Array.isArray(reply?.spaces) ? reply.spaces : [])
    .map(item => ({id: item.spaceId, name: item.name, group: item.groupKey, after: item.afterSpaceId ?? null}));
  async function rememberSpace(accountId, space, {listed = [], nameOf = () => '', binding, homeIfUnlisted = null} = {}) {
    const accountRoot = m.getAccountRoot(accountId), before = spacesOf(await readRecord(accountRoot));
    const home = before.home ?? firstSpace(listed) ?? homeIfUnlisted;
    if (!home) return;
    if (before.home && (before.home === space || before.folders[space]) && (!binding || before.profiles[binding.profileId] === space)) return;
    const legacy = folderOf(space, nameOf(space)), tail = legacy.slice(legacy.lastIndexOf('-') + 1);
    const known = new Set([home, space, ...listed.map(item => item.id), ...Object.keys(before.folders)]);
    const matching = [...known].filter(id => folderOf(id, '').endsWith(tail));
    const directories = space !== home && !before.folders[space]
      ? (await readdir(path.join(m.memoryDir(accountRoot), SPACES_DIR), {withFileTypes: true}).catch(() => [])).filter(entry => entry.isDirectory())
      : [];
    const portable = portableFolderOf(space);
    const candidates = matching.length === 1 && !directories.some(entry => `${SPACES_DIR}/${entry.name}` === portable)
      ? directories.filter(entry => entry.name === tail || entry.name.endsWith(`-${tail}`)) : [];
    let changed = false;
    await saveAux(accountRoot, aux => {
      const spaces = {home: null, folders: {}, names: {}, profiles: {}, ...aux.spaces};
      const establishedHome = spaces.home ?? home, names = {...spaces.names}, folders = {...spaces.folders};
      for (const other of [establishedHome, space]) if (nameOf(other)) names[other] = nameOf(other);
      if (space !== establishedHome && !folders[space]) {
        const unclaimed = candidates.length === 1 && !Object.values(folders).includes(`${SPACES_DIR}/${candidates[0].name}`);
        // Preserve existing named folders. Newly seen Spaces whose only data is from Sync get a full-ID folder.
        folders[space] = unclaimed ? `${SPACES_DIR}/${candidates[0].name}` : portable;
      }
      changed = !spaces.home || folders[space] !== spaces.folders[space];
      return {...aux, spaces: {home: establishedHome, folders, names, profiles: binding ? {...spaces.profiles, [binding.profileId]: space} : spaces.profiles}};
    });
    if (changed) m.notifySpaceFilesChanged?.(accountId);
  }
  /** Moves a Space's memory ownership to its new id (when its sign-in group changes): exact same folder on disk. */
  async function remapSpace(accountId, fromSpaceId, toSpaceId) {
    if (!fromSpaceId || !toSpaceId || fromSpaceId === toSpaceId) return false;
    const accountRoot = m.getAccountRoot(accountId), before = spacesOf(await readRecord(accountRoot));
    const portable = portableFolderOf(fromSpaceId);
    const portableExists = before.home !== fromSpaceId && !before.folders[fromSpaceId]
      && await readdir(path.join(m.memoryDir(accountRoot), portable)).then(() => true, () => false);
    const hasMatch = before.home === fromSpaceId || Object.hasOwn(before.folders, fromSpaceId)
      || Object.hasOwn(before.names, fromSpaceId) || Object.values(before.profiles).includes(fromSpaceId) || portableExists;
    if (!hasMatch) return false;
    let changed = false;
    await saveAux(accountRoot, aux => {
      const spaces = {home: null, folders: {}, names: {}, profiles: {}, ...aux.spaces};
      const folders = {...spaces.folders}, names = {...spaces.names}, profiles = {...spaces.profiles};
      let home = spaces.home, touched = false;
      if (home === fromSpaceId) {
        home = toSpaceId;
        delete folders[toSpaceId];
        touched = true;
      } else if (folders[fromSpaceId]) {
        folders[toSpaceId] = folders[fromSpaceId];
        delete folders[fromSpaceId];
        touched = true;
      } else if (portableExists && !folders[toSpaceId]) {
        folders[toSpaceId] = portable;
        touched = true;
      }
      if (Object.hasOwn(names, fromSpaceId)) {
        names[toSpaceId] = names[fromSpaceId];
        delete names[fromSpaceId];
        touched = true;
      }
      for (const [profileId, seenSpace] of Object.entries(profiles)) {
        if (seenSpace === fromSpaceId) {
          delete profiles[profileId];
          touched = true;
        }
      }
      if (!touched) return aux;
      changed = true;
      return {...aux, spaces: {home, folders, names, profiles}};
    });
    if (changed) m.notifySpaceFilesChanged?.(accountId);
    return changed;
  }
  /** Finds the chat's Space from the browser (`Aux.memorySpace`) and records it on the chat. The answer is the
   * Space the profile's front window shows (`window`), or the profile's one Space (`only`); `sure` takes only
   * the second, for a moment the user may have left the chat's window. The first answer also settles home: the
   * first Space in the sidebar. Returns the Space id; null for a chat with no regular browser profile (a
   * channel), which has no Space and remembers at home; undefined when the browser could not say. */
  async function askSpace(accountId, session, {sure = false} = {}) {
    const binding = session.browserBinding;
    if (!binding?.profileId || (binding.browserMode ?? 'default') !== 'default' || session.incognito) return null;
    const accountRoot = m.getAccountRoot(accountId), known = spacesOf(await readRecord(accountRoot)), route = {accountId, profileId: binding.profileId, browserMode: 'default'};
    const id = value => (typeof value === 'string' && value ? value : null);
    let answer, failure = '';
    try {
      answer = await m.sendCommandToExtension({method: 'Aux.memorySpace', params: {}}, route);
    } catch (error) {
      failure = String(error?.message ?? error);
    }
    const space = answer?.how === 'only' || (answer?.how === 'window' && !sure) ? id(answer.spaceId) : null;
    if (!space) {
      m.logger.info('[Memory] The browser did not say which Space a chat is in', {sessionId: session.id, how: answer?.how ?? 'failed', why: failure || String(answer?.detail ?? '')});
      return undefined;
    }
    // Home is settled once: the first Space in the sidebar. If the browser can't list them, it is this one.
    const listed = known.home ? [] : listSpaces(await m.sendCommandToExtension({method: 'Aux.getOrganizationSyncState', params: {}}, route).catch(() => null));
    const own = Array.isArray(answer.spaces) ? answer.spaces : [];
    const nameOf = other => String((other === space && answer.name) || own.find(item => item?.id === other)?.name || listed.find(item => item.id === other)?.name || '').slice(0, 80);
    await rememberSpace(accountId, space, {listed, nameOf, binding, homeIfUnlisted: space});
    const toolState = {...session.toolState, memory: {space}};
    try { session.toolState = toolState; } catch { /* a read-only copy; the stored row is what counts */ }
    m.SessionStore.update(accountId, session.id, {toolState});
    m.logger.info('[Memory] A chat is in its Space', {sessionId: session.id, space, how: answer.how});
    return space;
  }
  // Settings has the initiating window's Space, including in an unfocused window.
  // Use the same folder registry as chat prompts, extraction, and Sync.
  async function settingsScope(accountId, {spaceId, homeSpaceId}) {
    if (path.basename(spaceId) !== spaceId || spaceId.includes('\0')) throw new Error('Invalid memory Space');
    await rememberSpace(accountId, spaceId, {homeIfUnlisted: homeSpaceId});
    const record = spacesOf(await readRecord(m.getAccountRoot(accountId)));
    const scope = scopeOf(record, spaceId);
    if (scope.space !== spaceId) throw new Error('Memory Space unavailable');
    return {...scope, shared: Object.keys(record.folders).length > 0};
  }
  const asking = new Map();
  /** What a chat may see of memory. `ask` lets it find its Space from the browser when it has none yet: true
   * where the user is known to be at that chat (its prompt being built, their message arriving), 'sure' where
   * they may have left it (its messages being read later). Until the browser has said, a chat uses the Space
   * its profile was last seen in; a chat of a profile never seen, when home is another profile's, has no
   * memory at all rather than a Space's that isn't its own. */
  async function scopeFor(accountId, session, {ask = false} = {}) {
    const binding = session?.id && m.chatOwner?.(accountId, session);
    let space = knownSpace(accountId, session) ?? binding?.spaceId;
    if (!space && ask && session?.id) {
      const key = `${accountId}:${session.id}:${ask}`;
      if (!asking.has(key)) asking.set(key, askSpace(accountId, session, {sure: ask === 'sure'}).catch(() => undefined).finally(() => asking.delete(key)));
      space = await asking.get(key);
    }
    const root = m.getAccountRoot(accountId);
    let record = spacesOf(await readRecord(root));
    if (space) {
      if (record.home !== space && !record.folders[space]) {
        const listed = record.home || binding?.homeSpaceId ? [] : listSpaces(await m.spaceDirectory?.(accountId));
        await rememberSpace(accountId, space, {listed, homeIfUnlisted: binding?.homeSpaceId, nameOf: id => listed.find(item => item.id === id)?.name ?? ''});
        record = spacesOf(await readRecord(root));
      }
      return record.home === space || record.folders[space] ? scopeOf(record, space) : CLOSED;
    }
    const profile = session?.browserBinding?.profileId, last = profile && record.profiles[profile];
    if (last) return scopeOf(record, last);
    const homeProfiles = Object.entries(record.profiles).filter(([, seen]) => seen === record.home).map(([seen]) => seen);
    return profile && record.home && homeProfiles.length && !homeProfiles.includes(profile) && (session.browserBinding.browserMode ?? 'default') === 'default' ? CLOSED : scopeOf(record, null);
  }
  /** The scope's folder on disk. */
  const scopeRoot = (accountRoot, scope) => path.join(m.memoryDir(accountRoot), scope.prefix);
  /** The search hits that are the scope's own. */
  const ownHits = (accountRoot, scope, results) => {
    const root = m.memoryDir(accountRoot);
    return results.filter(result => inScope(scope, path.relative(root, result.path).split(path.sep).join('/')));
  };
  /** Whether more than one Space has memory here, so a search has other Spaces' pages to get past. */
  const shared = async accountId => Object.keys(spacesOf(await readRecord(m.getAccountRoot(accountId))).folders).length > 0;

  const usageOf = (total, reply) => {
    const usage = reply?.usage ?? {};
    return {input: total.input + (usage.input ?? 0), output: total.output + (usage.output ?? 0), cacheRead: total.cacheRead + (usage.cacheRead ?? 0),
      cacheWrite: total.cacheWrite + (usage.cacheWrite ?? 0), totalTokens: total.totalTokens + (usage.totalTokens ?? 0), costUsd: total.costUsd + (usage.cost?.total ?? 0)};
  };

  /** The model memory uses, by the Memory setting: `auto` saves from chats on a quicker model and curates on
   * the default model, since curation rewrites pages; `quick` and `default` use that one for both. The quicker
   * model is a saved Fast category, else a coding CLI's own quick model, else the registry's pick for that
   * category. `fallback` is a model the caller already resolved.
   * A choice that is not set, or names no model the registry has, is passed over. One whose reading threw (its key could not
   * be read, say) is passed over too, and said once at warn; when no model was found, `failure` is that error, so the
   * refusal names it rather than reading as "nothing is set". */
  async function memoryModel(accountId, {selection, saving, fallback} = {}) {
    const all = m.settings(accountId), registry = await m.models(accountId), base = selection ?? all.get('defaultModel'), choice = all.get('memory').model ?? 'auto';
    const same = (a, b) => a?.provider === b?.provider && a?.modelId === b?.modelId, own = base && await m.providerCli.quickModel(base);
    const quicker = choice === 'quick' || (choice === 'auto' && saving)
      ? [() => all.get('modelCategories')?.fast, () => (same(own, base) ? undefined : own), () => registry.resolveByCategory?.('fast')] : [];
    let failure;
    for (const pick of [...quicker, () => base]) {
      let candidate;
      try {
        candidate = await pick();
        if (!candidate?.modelId || !candidate.provider) continue;
        const resolved = await registry.resolve(candidate.modelId, candidate.provider);
        if (resolved?.model) return {resolved};
      } catch (error) {
        failure ??= error;
        const said = `${accountId}:${candidate?.provider ?? ''}:${String(error)}`;
        if (!unreadable.has(said)) {
          unreadable.add(said);
          m.logger.warn('[Memory] A model for memory could not be read; the next choice is tried', {accountId, provider: candidate?.provider, modelId: candidate?.modelId, error: String(error)});
        }
      }
    }
    return fallback ? {resolved: fallback} : {failure};
  }
  /** Each model reading that failed, said once (memoryModel). */
  const unreadable = new Set();
  /** The refusal when no model is found: what was not set, or why the one that was could not be read. */
  const unavailable = (nothingSet, failure) => new m.DreamingModelResolveError(failure ? `The model for memory could not be read: ${failure instanceof Error ? failure.message : String(failure)}` : nothingSet,
    failure ? {cause: failure} : undefined);

  /** One completion with no tools. Shutdown or the time limit ends it, and the call then fails with the abort's own reason
   * (shutdown's carries AUX_BACKGROUND_ADMISSION_CLOSED: the stop ended it, see `endedByStop`). */
  async function complete(accountId, resolved, system, user, {maxTokens, timeoutMs, cacheScope}) {
    const controller = new AbortController(), release = m.backgroundWriters().aborter(controller);
    const timer = setTimeout(() => controller.abort(Error('The memory model took too long.')), timeoutMs);
    try {
      const message = await m.modelRuntime.completeSimple(accountId, resolved.model,
        {systemPrompt: system, messages: [{role: 'user', content: [{type: 'text', text: user}], timestamp: Date.now()}]},
        {apiKey: resolved.apiKey, maxTokens, signal: controller.signal, cacheScope}).catch(error => { throw controller.signal.aborted ? controller.signal.reason : error; });
      if (controller.signal.aborted) throw controller.signal.reason;
      if (message.stopReason === 'error' || message.stopReason === 'aborted') throw Error(message.errorMessage || 'The memory model returned an error.');
      return {message, text: message.content.filter(part => part.type === 'text').map(part => part.text).join('\n')};
    } finally {
      clearTimeout(timer);
      release();
    }
  }

  const historyEntry = (accountRoot, entry) => m.appendMemoryHistoryEntry(accountRoot, m.createMemoryHistoryEntry({...entry, finishedAt: new Date().toISOString()}));
  const modelOf = resolved => ({provider: resolved.model.provider, modelId: resolved.model.id});
  const said = text => [{role: 'assistant', content: [{type: 'text', text}], timestamp: Date.now()}];

  /** A page written under its lock, unless it changed since `before` was read; null removes it. */
  async function writePage(root, page, before, after) {
    const file = path.join(root, page);
    // oxlint-disable-next-line no-unused-vars -- held until the function returns
    using lock = await m.lockFor(file).acquire();
    const current = await readFile(file, 'utf8').catch(() => null);
    if (current !== (before ?? null)) return false;
    if (after === null) await rm(file, {force: true});
    else {
      await mkdir(path.dirname(file), {recursive: true});
      await m.atomicWrite(file, after);
    }
    return true;
  }

  /** Every date: a range makes the memory manager consider twice as many candidates, which a search needs
   * once other Spaces' pages share the index. */
  const ALL_DATES = Object.freeze({from: '0001-01-01', to: '9999-12-31'});
  /** A search of one scope: the manager's hits for the queries, the scope's own only. */
  async function search(accountId, accountRoot, scope, {queries, maxResults, range, excludeContextAwareness}) {
    const wide = await shared(accountId);
    const results = await m.MemoryManager.forAccount(accountId).searchMany({queries, maxResults: Math.max(maxResults, wide ? 2 * CANDIDATES : CANDIDATES),
      range: range ?? (wide ? ALL_DATES : undefined), excludeContextAwareness});
    const own = ownHits(accountRoot, scope, results), root = scopeRoot(accountRoot, scope), found = new Set(own.map(hit => path.resolve(hit.path)));
    // A subject the question names by its title or another of its names is a candidate whether or not the index
    // returned it: "my manager" has no words in common with a page titled with her name.
    const named = (await subjects(root).catch(() => [])).filter(subject => queries.some(query => names(query, subject)) && !found.has(path.join(root, subject.path)));
    for (const subject of named.slice(0, NAMED_PAGES)) {
      const text = await readFile(path.join(root, subject.path), 'utf8').catch(() => null), body = text === null ? '' : frontmatter(withoutHistory(text)).body.trim();
      if (body) own.push({path: path.join(root, subject.path), title: subject.title, headings: [subject.title], excerpt: body.length <= 400 ? body : `${body.slice(0, 397)}...`, line: 1, score: 0.6, chunkId: `named:${subject.path}`});
    }
    return own;
  }

  /** The scope's memories nearest what the user said, so a call can leave out what is already known. */
  async function nearest(accountId, accountRoot, scope, queries) {
    if (!queries.length) return [];
    try {
      if (m.MemoryManager.forAccount(accountId).indexing) return [];
      const root = scopeRoot(accountRoot, scope);
      return rank(await search(accountId, accountRoot, scope, {queries, maxResults: CANDIDATES, excludeContextAwareness: true}), {queries, root, subjects: await subjects(root), maxResults: 6});
    } catch {
      return [];
    }
  }

  // Extraction.

  /** The supplied `extractMemories`, with its inputs and result shape: `messages` is the whole chat. It reads all that
   * follows the chat's last extraction (all of it for a manual rerun), in pieces sized to the memory model's window, and
   * appends to today's page; each piece is marked read once it was, so a failure leaves only the rest unread. */
  async function extractMemories({accountId, accountRoot, sessionId, messages, model, getApiKey, history}) {
    const startedAt = Date.now(), manual = history?.trigger === 'manual_extraction', session = m.SessionStore.get(accountId, sessionId);
    const mark = auxOf(await readRecord(accountRoot)).extraction[sessionId];
    const offset = manual || !mark || mark.count > messages.length ? 0 : mark.count, fresh = messages.slice(offset);
    // Read up to `count`: the chat leaves the pending list only once all of it is.
    const read = count => saveAux(accountRoot, aux => {
      const {[sessionId]: done, ...rest} = aux.pending, pending = count >= messages.length ? rest : aux.pending;
      const marks = Object.entries({...aux.extraction, [sessionId]: {count, at: Date.now()}}).sort(([, a], [, b]) => b.at - a.at).slice(0, MAX_MARKS);
      return {...aux, pending, extraction: Object.fromEntries(marks)};
    });
    const base = {type: 'extraction', trigger: history?.trigger, sessionId, sessionTitle: session?.title, sessionRunId: history?.sessionRunId, startedAt: new Date(startedAt).toISOString()};
    const result = (extra = {}) => ({filesTouched: [], visibleMessageCount: visible(fresh), usage: NO_USAGE, totalTokens: 0, elapsedMs: Date.now() - startedAt, ...extra});
    if (saidIn(fresh) < MIN_TRANSCRIPT) {
      await read(messages.length);
      const entry = history?.writeSkipped ? await historyEntry(accountRoot, {...base, status: 'skipped', elapsedMs: Date.now() - startedAt, ...model && {model: {provider: model.provider, modelId: model.id}},
        usage: NO_USAGE, result: {filesTouched: [], skippedReason: fresh.length ? 'too little was said to hold a memory' : 'no new messages'}, changes: [], messages: []}) : undefined;
      return result({historyEntry: entry});
    }
    const {resolved, failure} = await memoryModel(accountId, {selection: session?.model, saving: true, fallback: model && {model, apiKey: await getApiKey?.(model.provider)}});
    if (!resolved) throw unavailable('No model is available to save memories with.', failure);
    // The day's page of the chat's own Space.
    const scope = await scopeFor(accountId, session, {ask: 'sure'}), root = m.memoryDir(accountRoot), now = new Date(), date = localDay(now), page = `${scope.prefix}episodic/${date}.md`, file = path.join(root, page);
    // No Space is known to be this chat's yet: it stays unread until one is.
    if (scope.closed) return result();
    // The reply has room for every entry a piece may hold, up to what the model can answer; a piece is what its window holds.
    const maxTokens = Math.min(EXTRACTION_TOKENS, resolved.model.maxTokens || EXTRACTION_TOKENS), budget = pieceChars(resolved.model.contextWindow, maxTokens);
    let usage = NO_USAGE, before, after = null;
    const entries = [], replies = [];
    try {
      const briefing = withoutHistory(await readFile(path.join(scopeRoot(accountRoot, scope), 'USER.md'), 'utf8').catch(() => ''));
      for (const part of pieces(fresh, budget)) {
        // Today's page as it is now, so a later piece sees what an earlier one saved.
        const today = await readFile(file, 'utf8').catch(() => '');
        const reply = await complete(accountId, resolved, promptFor({accountId, session}, EXTRACTION_SYSTEM, prompts => prompts.MEMORY_EXTRACTION),
          extractionPrompt({text: part.text, related: await nearest(accountId, accountRoot, scope, queriesOf(part.messages)), briefing, today: today.slice(-Math.floor(budget / 8)), date, sessionTitle: session?.title}),
          {maxTokens, timeoutMs: extractionTimeoutMs(part.text.length), cacheScope: `memory-extract:${accountId}:${sessionId}`});
        usage = usageOf(usage, reply.message);
        replies.push(reply.text);
        const found = parse(reply.text);
        entries.push(...found);
        if (found.length) {
          // oxlint-disable-next-line no-unused-vars -- held until the block ends
          using lock = await m.lockFor(file).acquire();
          const current = await readFile(file, 'utf8').catch(() => null);
          const next = append(current ?? '', found, {date, time: localTime(now), sessionId});
          if (next.added) {
            if (before === undefined) before = current;
            await mkdir(path.dirname(file), {recursive: true});
            await m.atomicWrite(file, after = next.text);
          }
        }
        await read(offset + part.end);
      }
      if (after === null) {
        // Nothing worth saving is the usual answer; it isn't a history entry unless someone asked for the run.
        const entry = manual ? await historyEntry(accountRoot, {...base, status: 'success', elapsedMs: Date.now() - startedAt, model: modelOf(resolved), usage,
          result: {filesTouched: [], summary: 'NONE', targetEpisodicPath: page}, changes: [], messages: said('NONE')}) : undefined;
        return result({usage, totalTokens: usage.totalTokens, targetEpisodicPath: page, historyEntry: entry});
      }
      forgetSubjects(scopeRoot(accountRoot, scope));
      const changes = m.diffMemorySnapshots(new Map(before == null ? [] : [[page, before]]), new Map([[page, after]]));
      const summary = entries.length === 1 ? `Saved: ${entries[0].title || entries[0].text.slice(0, 80)}` : `Saved ${entries.length} memories: ${entries.map(entry => entry.title).filter(Boolean).join('; ')}`.replace(/: $/, '');
      const entry = history ? await historyEntry(accountRoot, {...base, status: 'success', elapsedMs: Date.now() - startedAt, model: modelOf(resolved), usage,
        result: {filesTouched: [page], summary, targetEpisodicPath: page}, changes, messages: said(replies.join('\n\n'))}) : undefined;
      return result({filesTouched: [page], usage, totalTokens: usage.totalTokens, targetEpisodicPath: page, historyEntry: entry});
    } catch (error) {
      // Ended by Aux quitting: not a failure. What wasn't read stays unread and is read after the next start.
      if (endedByStop(error)) throw error;
      m.logger.error(`[Memory/Extract] session=${sessionId} failed: ${String(error)}`);
      if (history) await historyEntry(accountRoot, {...base, status: 'failed', elapsedMs: Date.now() - startedAt, model: modelOf(resolved), usage,
        result: {filesTouched: [], targetEpisodicPath: page, errorMessage: error instanceof Error ? error.message : String(error), recoverable: true}, changes: [], messages: []});
      throw error;
    }
  }

  const eligible = (accountId, session) => !!session && !session.incognito && session.trigger?.type !== 'sidechat' && !session.runtimeConfig?.memoryExtractionDisabled
    && !m.isOnboardingSessionTrigger(session.trigger) && !m.isMemoryExtractionDisabledByPlan(accountId, session);
  const busy = accountId => m.SessionStore.listPreviewItems(accountId, {statuses: [...m.runningStatuses], parent: 'all', routines: 'include', limit: 1}).length > 0;

  /** Reads one quiet chat's new messages, then (when curation follows chats) lets curation decide whether it is due. */
  async function readChat(accountId, sessionId, sessionRunId) {
    const key = `${accountId}:${sessionId}`;
    if (reading.has(key)) return;
    reading.add(key);
    try {
      await m.backgroundWriters().run(async () => {
        const accountRoot = m.getAccountRoot(accountId), session = m.SessionStore.get(accountId, sessionId), memory = m.settings(accountId).get('memory');
        if (!memory.enabled || !eligible(accountId, session)) return saveAux(accountRoot, aux => { const {[sessionId]: gone, ...pending} = aux.pending; return {...aux, pending}; });
        // Still working: its next finished turn comes back here.
        if (m.runningStatuses.has(session.status)) return undefined;
        const result = await extractMemories({accountId, accountRoot, sessionId, messages: await m.SessionStore.listAllMessages(accountId, sessionId, {keep: false}),
          history: {trigger: 'session_completed', sessionRunId}}).catch(error => {
          // No model to save with (none set, or the one set could not be read, which memoryModel said once): nothing was
          // asked or written, and the chat stays unread until one is available.
          if (error instanceof m.DreamingModelResolveError) return undefined;
          throw error;
        });
        if (!result) return undefined;
        if (result.historyEntry) {
          const projected = await m.projectExtraction(accountId, result.historyEntry).catch(error => { m.logger.error(`[Memory] failed to project extraction history: ${String(error)}`); });
          if (projected) await m.EventBus.emit('memory:extraction-completed', {accountId, sessionId: projected});
          m.startBackfill(accountId).catch(error => m.logger.error(`[Memory] failed to start extraction history recovery: ${String(error)}`));
        }
        if (memory.nightly) return undefined;
        await m.digestContextAwareness(accountId).catch(error => m.logger.warn('[Memory] Context Awareness digest before curation failed', {error}));
        return runDreaming({accountId, accountRoot, selection: session.model, force: false, minHours: memory.dreamingMinHours, minSessions: memory.dreamingMinSessions, history: {trigger: 'session_completed'}});
      });
    } catch (error) {
      if (!endedByStop(error)) m.logger.error(`[Memory] reading chat ${sessionId} failed: ${String(error)}`);
    } finally {
      reading.delete(key);
    }
  }

  const later = (accountId, sessionId, sessionRunId, delay = QUIET_MS) => {
    const key = `${accountId}:${sessionId}`;
    clearTimeout(quiet.get(key));
    const timer = setTimeout(() => { quiet.delete(key); void readChat(accountId, sessionId, sessionRunId); }, delay);
    timer.unref?.();
    quiet.set(key, timer);
  };

  /** The memory hook's `agent.turn.completed`: note the chat as unread and read it once it has been quiet. */
  async function turnCompleted(context, {sessionRun, systemTriggered} = {}) {
    try {
      const {accountId, accountRoot, session} = context;
      if (systemTriggered || !context.settings.get('memory').enabled || !eligible(accountId, session)) return;
      await m.saveDreamState(accountRoot, record => {
        const aux = auxOf(record), first = !Object.hasOwn(aux.pending, session.id);
        return {...first ? {sessionsSinceLastDream: (Number(record.sessionsSinceLastDream) || 0) + 1} : {},
          aux: {...aux, pending: {...aux.pending, [session.id]: Date.now()}}};
      });
      later(accountId, session.id, sessionRun?.id);
    } catch (error) {
      m.logger.error(`[MemoryHook] agent.turn.completed failed: ${error}`);
    }
  }

  /** The memory hook's `session.dispose`: a closed chat is read now rather than after the quiet time. */
  function sessionDisposed(context) {
    const key = `${context.accountId}:${context.session.id}`;
    if (!quiet.has(key)) return;
    later(context.accountId, context.session.id, undefined, 0);
  }

  // Curation.

  const notRun = (reason, startedAt) => ({ran: false, reason, filesTouched: [], resolverFriction: [], usage: NO_USAGE, totalTokens: 0, elapsedMs: Date.now() - startedAt, episodicWindowDays: FIRST_WINDOW_DAYS});

  /** What one Space's folder needs, on paths inside the folder: its pages, the review's findings, the daily
   * pages past their retention and the notes not read yet. Aux regenerates Context Awareness pages itself
   * (they sit in the home folder): they are evidence when the account may read them, never pages to edit. */
  function survey(scope, everything, seen, {now, retentionDays, readable, managed}) {
    const all = scoped(scope, everything), own = page => managed(scope.prefix + page);
    const pages = new Map([...all].filter(([page]) => !own(page)));
    const {findings, expired} = review(pages, {now, retentionDays});
    const kept = new Map([...all].filter(([page]) => !expired.includes(page) && (readable || !own(page))));
    const read = Object.fromEntries(Object.entries(seen).filter(([page]) => inScope(scope, page)).map(([page, mark]) => [page.slice(scope.prefix.length), mark]));
    return {scope, pages, findings, expired, notes: evidence(kept, read, {now}), work: findings.filter(finding => finding.kind !== 'shape')};
  }

  /** The plan for one folder: the changes to make (paths inside the folder; null removes a page) and what was refused. */
  async function planFor(item, resolved, {accountId, date, managed, spend}) {
    const system = promptFor({accountId}, curationSystem(), prompts => prompts.memoryCurationSystem());
    const editable = new Map([...item.pages].filter(([page]) => !item.expired.includes(page)));
    const shown = {date, findings: item.findings, files: item.notes.files, omitted: item.notes.omitted, pages: editable, space: item.scope.name && !item.single ? item.scope.name : undefined};
    const cacheScope = `memory-curate:${accountId}:${item.scope.prefix}`;
    let open = null;
    if (!fitsWhole(editable)) {
      const choice = await complete(accountId, resolved, system, choosePrompt(shown), {maxTokens: 1000, timeoutMs: CURATION_TIMEOUT_MS, cacheScope});
      spend(choice.message);
      open = chosen(choice.text, editable);
      if (!open.length && !item.notes.files.length && /<summary>/.test(choice.text)) return {changes: new Map(), refused: [], summary: parsePlan(choice.text).summary};
    }
    const reply = await complete(accountId, resolved, system, planPrompt({...shown, open: open ?? [...editable.keys()]}),
      {maxTokens: CURATION_TOKENS, timeoutMs: CURATION_TIMEOUT_MS, cacheScope});
    spend(reply.message);
    const plan = parsePlan(reply.text), applied = apply(editable, plan.steps, {managed: page => managed(item.scope.prefix + page), open});
    return {changes: applied.changes, refused: applied.refused, summary: plan.summary};
  }

  async function curate(input) {
    const startedAt = Date.now(), now = new Date(startedAt), {accountId, accountRoot} = input, memory = m.settings(accountId).get('memory');
    const root = await m.ensureMemoryDir(accountRoot), record = await readRecord(accountRoot), aux = auxOf(record);
    if (!input.force) {
      const hours = (startedAt - (Number(record.lastDreamAt) || 0)) / 3_600_000, sessions = Number(record.sessionsSinceLastDream) || 0;
      if (hours < (input.minHours ?? 24) && sessions < (input.minSessions ?? 5)) return notRun(`gate closed: ${hours.toFixed(1)}h / ${sessions} sessions since last dream`, startedAt);
    }
    // Each Space's folder is curated on its own: nothing of one reaches another's pass.
    const everything = await readPages(root), managed = page => m.isContextAwarenessMemoryPath(page), list = input.scope ? [input.scope] : scopes(spacesOf(record));
    const surveys = list.map(scope => ({...survey(scope, everything, aux.episodicSeen, {now, retentionDays: memory.episodicRetentionDays, readable: m.isContextAwarenessReadable(accountId), managed}),
      single: list.length === 1}));
    const thinking = surveys.filter(item => item.notes.files.length || item.work.length);
    if (!input.force && !thinking.length && !surveys.some(item => item.expired.length)) return notRun('nothing new to curate', startedAt);

    const date = localDay(now), base = {type: 'dreaming', ...input.scope && {spaceId: input.scope.space}, trigger: input.history?.trigger, startedAt: now.toISOString()};
    const days = surveys.flatMap(item => item.notes.files.map(file => /(\d{4}-\d{2}-\d{2})/.exec(file.path)?.[1])).filter(Boolean).sort();
    const windowRange = days.length === 0 ? '(none)' : days.length === 1 ? days[0] : `${days[0]} - ${days.at(-1)}`;
    const before = new Map(), after = new Map(), told = [], seen = {...aux.episodicSeen};
    let usage = NO_USAGE, resolved;
    const result = () => ({filesTouched: m.diffMemorySnapshots(before, after).map(change => change.path), episodicWindowDays: FIRST_WINDOW_DAYS, episodicWindowRange: windowRange});
    try {
      if (thinking.length) {
        const found = await memoryModel(accountId, {selection: input.selection});
        resolved = found.resolved;
        if (!resolved) throw unavailable('No model is available to curate memory with. Choose one in Settings › Memory.', found.failure);
      }
      for (const item of surveys) {
        // Past the pass's budget a folder keeps its notes unread; its expired daily pages still go.
        const {scope} = item, waits = thinking.includes(item) && usage.totalTokens >= (input.budget ?? PASS_BUDGET);
        const plan = thinking.includes(item) && !waits ? await planFor(item, resolved, {accountId, date, managed, spend: message => { usage = usageOf(usage, message); }}) : {changes: new Map(), refused: [], summary: waits ? 'Waits for the next pass.' : ''};
        const changes = new Map([...item.expired.map(page => [page, null]), ...plan.changes]), refused = [...plan.refused];
        let removed = 0, written = 0;
        for (const [page, text] of changes) {
          const was = item.pages.get(page) ?? null, full = scope.prefix + page;
          if (!await writePage(root, full, was, text)) { refused.push({step: 'write', path: page, reason: 'the page changed while curation ran'}); continue; }
          if (was !== null) before.set(full, was);
          if (text !== null) after.set(full, text);
          written++;
          if (item.expired.includes(page)) removed++;
        }
        if (written) forgetSubjects(scopeRoot(accountRoot, scope));
        // The folder's notes are read: what the pass saw of them is what the next one starts from.
        if (!waits) {
          for (const page of Object.keys(seen)) if (inScope(scope, page)) delete seen[page];
          for (const [page, mark] of Object.entries(item.notes.next)) seen[scope.prefix + page] = mark;
        }
        const words = [plan.summary, removed ? `Removed ${removed} daily page${removed === 1 ? '' : 's'} older than ${memory.episodicRetentionDays} days.` : '',
          refused.length ? `Left alone: ${refused.map(entry => `${entry.path} (${entry.reason})`).join('; ')}.` : ''].filter(Boolean).join(' ');
        if (words) told.push(item.single || !scope.name ? words : `${scope.name}: ${words}`);
      }
      const diff = m.diffMemorySnapshots(before, after);
      await m.saveDreamState(accountRoot, current => ({...!input.scope?.shared && {lastDreamAt: startedAt, sessionsSinceLastDream: 0}, aux: {...auxOf(current), episodicSeen: seen}}));
      const summary = told.join(' ') || 'Nothing needed changing.';
      // A night with nothing to do is not worth a line in the history every morning.
      const silent = input.history?.trigger === 'nightly' && !diff.length && !resolved;
      const entry = input.history && !silent ? await historyEntry(accountRoot, {...base, status: 'success', elapsedMs: Date.now() - startedAt, ...resolved && {model: modelOf(resolved)}, usage,
        result: {...result(), summary}, changes: diff, messages: said(summary)}) : undefined;
      return {ran: true, filesTouched: diff.map(change => change.path), resolverFriction: [], usage, totalTokens: usage.totalTokens, elapsedMs: Date.now() - startedAt,
        episodicWindowDays: FIRST_WINDOW_DAYS, summary, historyEntry: entry};
    } catch (error) {
      // Ended by Aux quitting: the pass did not happen, so it is not counted as made and runs again when due.
      if (endedByStop(error)) throw error;
      m.logger.error(`[Memory/Dream] failed: ${String(error)}`);
      // The pass counts as made, so a failing model isn't asked again after every chat. The notes of a folder
      // it did not finish stay unread; what it had already written is in the entry, so it can be reverted.
      if (!input.scope?.shared) await m.saveDreamState(accountRoot, {lastDreamAt: startedAt, sessionsSinceLastDream: 0}).catch(() => {});
      if (input.history) await historyEntry(accountRoot, {...base, status: 'failed', elapsedMs: Date.now() - startedAt, ...resolved && {model: modelOf(resolved)}, usage,
        result: {...result(), errorMessage: error instanceof Error ? error.message : String(error), recoverable: true}, changes: m.diffMemorySnapshots(before, after), messages: []});
      throw error;
    }
  }

  /** The supplied `runDreaming`: one pass per account at a time; a forced call that met an unforced one runs after it. */
  function runDreaming(input) {
    m.backgroundWriters().assertOpen();
    const key = path.resolve(input.accountRoot), active = dreams.get(key);
    if (active) {
      if (input.scope?.space !== active.space) return active.pass.then(() => runDreaming(input), () => runDreaming(input));
      return active.pass.then(result => (input.force && !result.ran && !result.historyEntry ? runDreaming(input) : result));
    }
    const pass = m.backgroundWriters().run(() => curate(input)).finally(() => dreams.delete(key));
    dreams.set(key, {space: input.scope?.space, pass});
    return pass;
  }

  // The overnight pass.

  async function night(accountId, accountRoot) {
    const pending = Object.keys(auxOf(await readRecord(accountRoot)).pending);
    for (const sessionId of pending) await readChat(accountId, sessionId);
    await m.digestContextAwareness(accountId).catch(error => m.logger.warn('[Memory] Context Awareness digest before the overnight pass failed', {error}));
    let outcome;
    try {
      const result = await runDreaming({accountId, accountRoot, force: true, history: {trigger: 'nightly'}});
      outcome = {status: 'success', summary: result.summary ?? '', files: result.filesTouched.length, tokens: result.totalTokens};
    } catch (error) {
      outcome = {status: 'failed', summary: error instanceof Error ? error.message : String(error), files: 0, tokens: 0};
    }
    await saveAux(accountRoot, aux => ({...aux, nightly: {at: Date.now(), ...outcome}}));
  }

  /** Whether the overnight pass should wait for power: the Mac is on its battery and below half its charge. A Mac on its
   * battery with more than that runs it, since a pass is a few model calls; unknown counts as no. */
  async function lowOnBattery() {
    if (process.platform !== 'darwin') return false;
    const result = await m.capture('/usr/bin/pmset', ['-g', 'batt'], {timeoutMs: 5000}).catch(() => null), said = result?.stdout ?? '';
    if (!/Now drawing from 'Battery Power'/.test(said)) return false;
    const charge = Number(said.match(/(\d{1,3})%/)?.[1]);
    return !Number.isFinite(charge) || charge < BATTERY_FLOOR;
  }

  async function tick() {
    for (const {id: accountId} of m.AccountRegistry.getAll().accounts) {
      const memory = m.settings(accountId).get('memory');
      if (!memory.enabled) continue;
      const accountRoot = m.getAccountRoot(accountId), aux = auxOf(await readRecord(accountRoot)), now = Date.now();
      // Chats left unread when the daemon last stopped, or whose timer was lost.
      for (const [sessionId, at] of Object.entries(aux.pending))
        if (now - at > 2 * QUIET_MS && !quiet.has(`${accountId}:${sessionId}`)) await readChat(accountId, sessionId);
      if (!memory.nightly || nights.has(accountId)) continue;
      // Turning the option on is not a missed night: the first pass is the next one due. A due pass waits, a
      // check at a time, while a chat is working, while the Mac is low on its battery, and for the daemon to settle.
      if (!aux.nightly?.at) { await saveAux(accountRoot, current => ({...current, nightly: {at: now, status: 'scheduled'}})); continue; }
      if (aux.nightly.at >= lastDue(now, memory.nightlyHour) || now - started < SETTLE_MS || busy(accountId) || await lowOnBattery()) continue;
      nights.add(accountId);
      await m.backgroundWriters().run(() => night(accountId, accountRoot)).catch(error => { if (!endedByStop(error)) m.logger.warn('[Memory] The overnight pass did not run', {accountId, error: String(error)}); })
        .finally(() => nights.delete(accountId));
    }
  }

  let scheduled = false, ticking = false;
  /** Once per daemon. */
  function startScheduler() {
    if (scheduled) return;
    scheduled = true;
    m.managedInterval(() => {
      if (ticking) return undefined;
      ticking = true;
      return tick().catch(error => m.logger.warn('[Memory] The scheduler check failed', {error: String(error)})).finally(() => { ticking = false; });
    }, TICK_MS);
  }

  /** The scope a chat's prompt is built for; asking the browser here is right, since the user is at the chat. */
  const promptScope = (accountId, session) => scopeFor(accountId, session, {ask: true}).catch(() => CLOSED);
  /** Where the prompt reads a context file from: a memory page comes from the chat's own Space's folder. */
  const contextFile = (contexts, name) => (name.startsWith('memory/') && contexts.auxMemoryScope?.prefix
    ? path.join(m.memoryDir(contexts.accountRoot), contexts.auxMemoryScope.prefix, name.slice('memory/'.length)) : path.join(contexts.accountRoot, name));
  /** The pages that announce themselves on a site (`{citePath}`), the chat's own Space's only. */
  async function signalPages(context, pages) {
    const scope = await scopeFor(context.accountId, context.session, {ask: true}).catch(() => CLOSED), root = m.memoryDir(context.accountRoot);
    return pages.filter(page => inScope(scope, path.relative(root, page.citePath).split(path.sep).join('/')));
  }
  /** For the memory tools: the chat's scope and its folder. */
  async function toolScope(context) {
    const scope = await scopeFor(context.accountId, context.session).catch(() => CLOSED);
    return {scope, root: scopeRoot(context.accountRoot, scope)};
  }

  /** A context file as the prompt carries it: the briefing pages within their budget, any other file as it is. */
  const briefing = (name, content) => {
    const page = name.replace(/^memory\//, '');
    return name.startsWith('memory/') && BRIEFINGS.includes(page) ? briefingText(page, content) : content;
  };

  return {extractMemories, runDreaming, saveState, turnCompleted, sessionDisposed, startScheduler, briefing, promptScope, contextFile, signalPages, toolScope, search, scopeFor, settingsScope, remapSpace,
    // The scheduler's one check and one chat's read, for tests.
    tick, readChat};
}
