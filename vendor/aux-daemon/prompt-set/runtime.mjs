import {readFile} from 'node:fs/promises';
import path from 'node:path';

export const NEW_CHAT_SET = 'aux';
// The orchestrator has no text of Aux's: Aux's own daemon never runs that harness, so its chats keep the supplied text.
const HARNESS = Object.freeze({v1: 'agent', worker: 'worker'});
const KEPT_CHATS = 4000;
const names = tools => tools.map(tool => tool.name);

/** The profile names a `subagent` tool offers, read from its own schema: the tool list is built
 * before this hook sees it, so the schema is the one record of which profiles this chat shows. */
export function subagentProfiles(tools) {
  const profile = tools.find(tool => tool.name === 'subagent')?.parameters?.properties?.profile;
  if (!profile) return undefined;
  const values = profile.enum ?? profile.anyOf?.map(option => option.const);
  return Array.isArray(values) && values.every(value => typeof value === 'string') ? values : undefined;
}

/** deps, all read when a chat needs them:
 *  load() → Promise of Aux's prompt module; log(message, detail);
 *  settings(accountId) → {get(key)}; storeSet(accountId, session, set): keeps a chat's set with the chat;
 *  profile(accountId) → {name, replyStyle, cookieBanners}; accountRoot(accountId) → folder;
 *  sessionDir(accountId, session) → the chat's own folder, the one its file tools resolve against;
 *  subagentDirective → the supplied text every sub-agent's stored prompt carries;
 *  isSideChat(session), isOnboarding(session), contextAwareness(accountId) → boolean; maxActiveSubagents → number;
 *  memory() → {promptScope(accountId, session), contextFile(contexts, name), briefing(name, text)};
 *  timeZone() → string. */
export function createPromptSet(deps) {
  let prompts = null, loadFailed = false, loading = null;
  const chats = new Map();                      // `${accountId}:${session.id}` → {set, frozen?, failed?}

  const logOnce = (state, message, error) => {
    if (state.logged) return;
    state.logged = true;
    try { deps.log(message, {error: error instanceof Error ? error.message : String(error)}); } catch {}
  };
  const global = {};

  /** Loads Aux's prompt module. Never rejects; after a failure every chat stays on the supplied text. */
  function ready() {
    loading ??= Promise.resolve().then(() => deps.load()).then(module => {
      if (typeof module?.promptSet !== 'function' || typeof module.buildSystemPrompt !== 'function' || typeof module.withToolText !== 'function')
        throw Error('the prompt module lacks its exports');
      prompts = module;
    }).catch(error => {
      loadFailed = true;
      logOnce(global, '[prompt-set] Aux\'s prompt text could not be loaded; every chat uses the supplied text', error);
    });
    return loading;
  }

  const accountDefault = accountId => {
    try { return deps.settings(accountId).get('experimental')?.promptSet; } catch { return undefined; }
  };

  /** The chat's set, decided once. `started`: the chat already has turns, so it began on the supplied
   * text unless its own value says otherwise. */
  function chat(accountId, session, started = false) {
    const key = `${accountId}:${session?.id}`;
    let state = chats.get(key);
    if (state) return state;
    const own = session?.runtimeConfig?.promptSet;
    let set = 'supplied';
    if (prompts) {
      set = prompts.promptSet(own, started ? 'supplied' : prompts.promptSet(accountDefault(accountId), NEW_CHAT_SET));
      // The account's default applies to new chats only, so it is written into the chat it was applied to.
      if (set === 'aux' && own !== 'aux' && session?.id) {
        try { deps.storeSet(accountId, session, set); } catch (error) { logOnce(global, '[prompt-set] a chat\'s prompt set could not be stored', error); }
      }
    } else if (own === 'aux' || accountDefault(accountId) === 'aux' || (!started && NEW_CHAT_SET === 'aux')) {
      logOnce(global, '[prompt-set] Aux\'s prompt text is not loaded; chats use the supplied text', loadFailed ? 'load failed' : 'still loading');
    }
    state = {set};
    if (chats.size >= KEPT_CHATS) chats.delete(chats.keys().next().value);
    chats.set(key, state);
    return state;
  }

  /** Puts a chat back on the supplied text after its own text failed. */
  function fallBack(state, session, where, error) {
    state.set = 'supplied';
    logOnce(state, `[prompt-set] ${where} failed for chat ${session?.id}; it uses the supplied text`, error);
  }

  const started = holder => (holder.agent?.state?.messages ?? []).some(message => message.role !== 'system');
  const stateOf = holder => chat(holder.accountId, holder.session, started(holder));

  /** `'aux'` or `'supplied'` for a chat, for the few places that only need to know which. */
  const setOf = (accountId, session) => chat(accountId, session).set;

  function toolOptions(holder, tools) {
    const {session, accountId} = holder, coder = session.harnessId === 'coder';
    const profiles = subagentProfiles(tools);
    const quiet = session.incognito || deps.isOnboarding(session);
    return {
      subagent: {...profiles && {profiles}, maxActive: deps.maxActiveSubagents},
      bash: {background: coder}, writeFile: {overwrite: coder},
      historySearch: {contextAwareness: !quiet && deps.contextAwareness(accountId) === true},
    };
  }

  /** Place 2. The tool list a chat was built with. For `'aux'` each tool the prompt module knows gets
   * Aux's description and parameter descriptions written onto the same object: the daemon finds a tool
   * by identity when it runs one, so a copy would not be allowed to run. Returns `supplied` itself. */
  function tools(holder, supplied) {
    const state = stateOf(holder);
    if (state.set !== 'aux') return supplied;
    try {
      const options = toolOptions(holder, supplied);
      const texts = supplied.map(tool => prompts.withToolText(tool, options));
      supplied.forEach((tool, index) => {
        if (texts[index] === tool) return;
        tool.description = texts[index].description;
        tool.parameters = texts[index].parameters;
      });
      state.toolOptions = options;
    } catch (error) {
      fallBack(state, holder.session, 'tool descriptions', error);
    }
    return supplied;
  }

  const read = file => readFile(file, 'utf8').catch(() => '');

  /** What a chat's prompt quotes from the account, read once per chat and kept, as the supplied
   * builder keeps its footer: instructions, skills and the memory briefing pages. */
  async function frozen(holder) {
    const {session, accountId} = holder, root = deps.accountRoot(accountId);
    const quiet = session.incognito || deps.isOnboarding(session);
    const instructionsPath = path.join(root, 'AGENTS.md'), characterPath = path.join(root, 'SOUL.md');
    const skills = (await holder.skills?.list?.() ?? []).filter(skill => !skill.metadata?.internal)
      .map(skill => ({name: String(skill.name), description: String(skill.description ?? ''), path: String(skill.filePath ?? skill.path ?? skill.dir ?? '')}));
    const account = {characterPath, instructionsPath, instructions: (await read(instructionsPath)).trim() || undefined, skills};
    if (quiet) return {account};
    const memory = deps.memory(), scope = await memory.promptScope(accountId, session);
    const contexts = {accountRoot: root, auxMemoryScope: scope};
    const briefings = [];
    for (const name of ['memory/USER.md', 'memory/MEMORY.md']) {
      const file = memory.contextFile(contexts, name), text = memory.briefing(name, await read(file)).trim();
      if (text) briefings.push({path: file, text});
    }
    return {account, memory: {dir: path.dirname(memory.contextFile(contexts, 'memory/USER.md')), ...scope?.name && {space: String(scope.name)}, briefings}};
  }

  /** The chat's own folder, where `read_file` looks and attachments are. Left out when the chat has none. */
  const ownFolder = (accountId, session) => {
    try {
      const sessionDir = deps.sessionDir?.(accountId, session);
      return typeof sessionDir === 'string' && sessionDir ? {sessionDir} : {};
    } catch { return {}; }
  };

  /** A sub-agent's prompt. The supplied one is its parent's stored prompt with the supplied directive
   * added (or, for two profiles, the directive or an explorer prompt alone); Aux's is this chat's own
   * prompt with Aux's directive, by the profile the chat was started with. */
  function subagentSystem(session, supplied, own) {
    if (session.trigger?.type !== 'subagent') return own();
    const profile = session.trigger.profile;
    if (profile === 'code_explorer') return prompts.CODE_EXPLORER;
    // `custom` carries no parent prompt: its caller's own text, or the directive alone.
    if (profile === 'custom') return deps.subagentDirective ? supplied.split(deps.subagentDirective).join(prompts.SUBAGENT_DIRECTIVE) : supplied;
    if (profile === 'default') return `${own()}\n\n${prompts.SUBAGENT_DIRECTIVE}`;
    if (profile === 'context_explorer') return `${own()}\n\n${prompts.SUBAGENT_DIRECTIVE}\n\n${prompts.CONTEXT_EXPLORER}`;
    return own();
  }

  function systemOptions(holder, kept) {
    const {session, accountId} = holder, profile = deps.profile(accountId);
    const quiet = session.incognito || deps.isOnboarding(session);
    const files = session.permission?.files;
    return {
      harness: HARNESS[session.harnessId],
      agent: {replyStyle: profile.replyStyle, cookieBanners: profile.cookieBanners},
      tools: names(holder.agent.state.tools), incognito: quiet,
      modes: {proactive: session.runtimeConfig?.proactiveMode === true, finalConfirm: session.runtimeConfig?.finalConfirm === true,
        sideChat: deps.isSideChat(session), delegated: session.trigger?.type === 'agent'},
      ...session.trigger?.type === 'v2-channel' && session.trigger.channelId && {channel: {id: String(session.trigger.channelId)}},
      account: kept.account, ...kept.memory && {memory: kept.memory},
      chat: {timeZone: deps.timeZone(), ...ownFolder(accountId, session), ...session.cwd && {workingDir: session.cwd},
        access: {mode: session.permissionMode, ...files?.readableRoots && {read: files.readableRoots}, ...files?.writableRoots && {write: files.writableRoots}}},
    };
  }

  /** Place 1. The system prompt a request carries. `supplied` is what the harness's runtime builder
   * returned. Aux Code's harness has no text of Aux's yet and keeps the supplied prompt. */
  async function system(holder, supplied) {
    const state = stateOf(holder);
    if (state.set !== 'aux' || !HARNESS[holder.session.harnessId]) return supplied;
    try {
      state.frozen ??= await frozen(holder);
      const text = subagentSystem(holder.session, supplied, () => prompts.chooseSystemPrompt('aux', supplied, systemOptions(holder, state.frozen)));
      if (typeof text !== 'string' || !text) throw Error('no text');
      return text;
    } catch (error) {
      fallBack(state, holder.session, 'the system prompt', error);
      return supplied;
    }
  }

  /** Place 3. A background or one-shot prompt. scope: {accountId, session?, fresh?}; own(prompts) → Aux's text.
   * With a session, the chat's set: the one already decided, else the chat's own stored value. Only
   * `fresh` (the chat is being started, as when it is titled) lets the account's default decide and be
   * kept, so a background prompt never moves a chat that began on the supplied text. Without a session
   * the account's default decides. */
  function prompt(scope, supplied, own) {
    if (!prompts) return supplied;
    const {accountId, session} = scope;
    const state = !session ? {set: prompts.promptSet(accountDefault(accountId), NEW_CHAT_SET)}
      : chats.get(`${accountId}:${session.id}`) ?? (scope.fresh ? chat(accountId, session) : {set: prompts.promptSet(session.runtimeConfig?.promptSet, 'supplied')});
    if (state.set !== 'aux') return supplied;
    try {
      const text = own(prompts);
      if (typeof text !== 'string' || !text) throw Error('no text');
      return text;
    } catch (error) {
      logOnce(scope.session ? state : global, '[prompt-set] a background prompt failed; the supplied text is used', error);
      return supplied;
    }
  }

  /** Forgets a chat, so a deleted chat's id can be decided afresh. */
  const forget = (accountId, sessionId) => chats.delete(`${accountId}:${sessionId}`);

  return {ready, setOf, tools, system, prompt, forget, loaded: () => !!prompts};
}

let shared = null;
/** Makes one runtime the daemon's: the one `promptFor` asks. The entry calls it once the text has loaded. */
export const sharePromptSet = runtime => { shared = runtime; };
/** Place 3 for Aux's own daemon modules, which import this file: `supplied` itself until the daemon's
 * runtime is shared, and whenever it fails. */
export function promptFor(scope, supplied, own) {
  try { return shared ? shared.prompt(scope, supplied, own) : supplied; } catch { return supplied; }
}
