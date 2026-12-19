/** Find each provider CLI and ask it for its own login state. Passive checks never open ACP
 * sessions; a user-requested model refresh can perform deeper discovery. */
import {piModels} from './pi.mjs';
import {accessSync, constants, realpathSync, statSync} from 'node:fs';
import {homedir, userInfo} from 'node:os';
import path from 'node:path';
import {PROVIDERS, compatibilityOf, parseAuthStatus} from './catalog.mjs';
import {capture} from './process.mjs';
import {LOGIN_PATH_ARGS, loginPathOf} from './login-path.mjs';
import {acpModels} from './acp.mjs';
import {codexModels} from './codex.mjs';
import {museModels} from './muse.mjs';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';

/** How long a CLI's model list is kept before detection reads it again; a forced check always reads it. */
export const MODELS_MAX_AGE_MS = 6 * 60 * 60 * 1000;
/** How long a CLI may take to print its version and its sign-in state. Node-based CLIs take several seconds to start
 * while the Mac is busy (Cursor, fx and Pi each missed 10 s during a build). */
export const VERSION_TIMEOUT_MS = 20000, STATUS_TIMEOUT_MS = 30000;
/** How long a CLI may take to list its models. Some open a session to do it, which takes most of a minute on a busy
 * Mac (Droid: 25 s during a build); under the status check's 20 s such a list read as no list. */
export const MODELS_TIMEOUT_MS = 60000;

/** Install locations the official installers use, after the user's login-shell PATH. */
export function fallbackDirectories(home = homedir()) {
  return ['/opt/homebrew/bin', '/usr/local/bin', path.join(home, '.local/bin'), path.join(home, '.npm-global/bin'),
    path.join(home, '.volta/bin'), path.join(home, '.bun/bin'), path.join(home, 'Library/pnpm'), path.join(home, '.opencode/bin'),
    path.join(home, '.claude/local'), path.join(home, '.cursor/bin')];
}

/** The PATH a login shell would give the user, less its relative entries (login-path.mjs). */
export async function loginShellPath({shell = process.env.SHELL, env = process.env, timeoutMs = 8000} = {}) {
  if (!shell || !path.isAbsolute(shell)) return null;
  const result = await capture(shell, [...LOGIN_PATH_ARGS], {env, timeoutMs});
  return result.exitCode === 0 ? loginPathOf(result.stdout) : null;
}

const executable = file => { try { accessSync(file, constants.X_OK); return statSync(file).isFile(); } catch { return false; } };

export function searchPath(directories) {
  return [...new Set(directories.filter(entry => entry && path.isAbsolute(entry)))];
}

export function resolveCommand(names, directories) {
  for (const name of names) for (const directory of directories) {
    const candidate = path.join(directory, name);
    if (executable(candidate)) return candidate;
  }
  return null;
}

/** The daemon starts with a cleared environment; a shell and a CLI need to know whose they are. */
const withAccount = base => {
  const {username, homedir: home, shell} = userInfo();
  return {HOME: home, USER: username, LOGNAME: username, SHELL: shell, ...base};
};

/** Environment for provider children: the daemon's own (it already drops inherited provider
 * keys), the login-shell PATH, no Aux secrets and no nested-agent markers. */
export function childEnvironment(base, searchDirectories, extra = {}) {
  const env = {};
  for (const [key, value] of Object.entries(withAccount(base))) {
    if (/^AUX_/.test(key) || /^(CLAUDECODE|CLAUDE_CODE_ENTRYPOINT|CODEX_SANDBOX.*|CODEX_THREAD_ID|CURSOR_AGENT|GROK_SESSION_ID)$/.test(key)) continue;
    env[key] = value;
  }
  env.PATH = searchDirectories.join(':');
  env.TERM = 'dumb';
  env.NO_COLOR = '1';
  return {...env, ...extra};
}

/** What tells a CLI's binary changed without running it. */
export function binaryOf(file) {
  try { const {size, mtimeMs} = statSync(file); return {size, mtimeMs}; } catch { return null; }
}

/** Detect one provider. `context` carries the resolved directories and environment, and
 * `reuse(id, path, binary)`, which may return an earlier result to keep instead of running the CLI. */
export async function detectProvider(entry, context) {
  const id = entry.detectionId ?? entry.id;
  const file = resolveCommand(entry.commands, context.directories);
  if (!file) return {id, state: 'not-installed', path: null};
  const binary = binaryOf(file);
  const configured = entry.configureEnvironment ? {...context, env: entry.configureEnvironment(context.env)} : context;
  return context.reuse?.(id, file, binary) ?? {...await probe(entry, file, configured, binary), id, binary};
}

/** A passive check can reuse the version from the same executable. An explicit refresh probes it
 * again because a launcher can select a newer binary without changing its own file. */
async function probe(entry, file, context, binary) {
  const before = context.previous?.find(found => found.id === (entry.detectionId ?? entry.id));
  const same = before?.path === file && !!binary && before.binary?.size === binary.size && before.binary?.mtimeMs === binary.mtimeMs;
  const known = !context.freshModels && same && typeof before.version === 'string' ? before.version : null;
  // A check that ran out of time says nothing about the CLI: the same binary that was ready a check ago stays as it
  // was, where a busy Mac would otherwise turn a working provider into an error.
  const stillReady = same && before.state === 'ready' ? {...before, ...(context.freshModels && lists(entry) ? {modelCatalogUnavailable: true} : {})} : null;
  const version = known ? null : await capture(file, entry.versionArgs, {env: context.env, timeoutMs: context.versionTimeoutMs ?? VERSION_TIMEOUT_MS});
  if (version?.timedOut && stillReady) return stillReady;
  const match = known ? [known, known] : `${version.stdout}\n${version.stderr}`.match(entry.versionPattern);
  if (!match) {
    // Exit 0 without the banner: a different program owns the name (for example another `agent`).
    if (version.exitCode === 0) return {id: entry.id, state: 'not-installed', path: file, detail: `${path.basename(file)} is not ${entry.product}.`};
    return {id: entry.id, state: 'error', path: file, detail: version.timedOut ? `${entry.product} did not answer --version.` : `${entry.product} failed to start.`};
  }
  // The versions this release was checked with (catalog.mjs); Homebrew installs update through brew.
  let real;
  try { real = realpathSync(file); } catch {}
  const compatibility = compatibilityOf(entry, match[1], real);
  let state;
  if (!entry.statusArgs) {
    state = parseAuthStatus(entry.id, {exitCode: 0, stdout: '', stderr: ''});
  } else {
    let status, parsed;
    for (let attempt = 0; attempt < 2; attempt++) {
      status = await capture(file, entry.statusArgs, {env: context.env, timeoutMs: context.statusTimeoutMs ?? STATUS_TIMEOUT_MS});
      if (status.timedOut && stillReady) return stillReady;
      parsed = parseAuthStatus(entry.id, status);
      if (!parsed.retry) break;
    }
    const {retry, ...rest} = parsed;
    state = rest;
  }
  if (lists(entry) && state.state === 'ready') Object.assign(state, await modelsOf(entry, file, match[1], context));
  return {id: entry.id, path: file, version: match[1], compatibility, ...state};
}

/** Whether a CLI can say which models it has: Claude, Codex and Muse over their protocols, an ACP agent (and Grok, by its ACP
 * mode, catalog.mjs `modelAcpArgs`) from a session it opens, the rest by a command (`modelArgs`). Local agents are listed from
 * their own file. */
const lists = entry => entry.id !== 'local' && (entry.driver === 'claude-stream-json' || entry.driver === 'codex-app-server' || entry.driver === 'muse-msp' || entry.driver === 'acp'
  || !!entry.modelArgs || !!entry.modelAcpArgs);

/* See THIRD_PARTY.md for applicable source credits. */
async function modelsOf(entry, file, version, context) {
  const before = context.previous?.find(found => found.id === (entry.detectionId ?? entry.id));
  const kept = before?.state === 'ready' && before.version === version && before.models?.length
    ? {models: before.models, modelsAt: before.modelsAt ?? 0, ...(before.modelsSaid ? {modelsSaid: true} : {})} : null;
  const said = entry.effortsPerModel === true && (context.freshModels || !!kept?.modelsSaid);
  // An ACP session starts the agent's MCP servers, so only a requested refresh opens one (Grok's too: its `grok models` list stands
  // meanwhile).
  const overAcp = entry.driver === 'acp' || !!entry.modelAcpArgs;
  if (overAcp && !entry.modelArgs && !context.freshModels) return kept ?? {};
  if (kept && !before.modelCatalogUnavailable && !context.freshModels && Date.now() - kept.modelsAt < MODELS_MAX_AGE_MS) return kept;
  const timeoutMs = context.modelsTimeoutMs ?? MODELS_TIMEOUT_MS;
  // A read that failed (the CLI ended, erred or ran out of time) is not a CLI with no models: the last list stays
  // and the row says its list could not be read, so Settings offers a retry instead of showing only the default.
  const failed = {...kept, modelCatalogUnavailable: true};
  let models = [];
  try {
    /* See THIRD_PARTY.md for applicable source credits. */
    if (entry.modelArgs) {
      const listed = await capture(file, entry.modelArgs, {env: context.env, timeoutMs, maxBytes: 4 * 1024 * 1024});
      if (listed.error || listed.timedOut || listed.exitCode !== 0) return failed;
      models = (entry.id === 'cursor' ? cursorModels : entry.id === 'pi' ? piModels : listedModels)(listed);
      if (entry.effortsPerModel) {
        const stated = context.freshModels ? await acpSaid(entry, file, context, timeoutMs) : kept?.models ?? [];
        const read = new Map(stated.map(({id, name, ...facts}) => [id, facts]));
        models = models.map(model => ({...model, ...read.get(model.id)}));
      }
    } else if (entry.driver === 'codex-app-server') {
      models = await codexModels(file, {env: context.env, timeoutMs, strict: true});
    } else {
      // An empty private folder, so no project's settings come along.
      const cwd = mkdtempSync(path.join(tmpdir(), 'aux-models-'));
      try {
        const options = {env: context.env, cwd, timeoutMs};
        if (entry.driver === 'claude-stream-json') models = await claudeModels(file, options);
        // A passive check has Muse fetch a missing catalog once; after that only a requested refresh does.
        else if (entry.driver === 'muse-msp') models = await museModels(file, {...options, refresh: context.freshModels || !before?.modelCatalogUnavailable});
        else models = await acpModels(file, entry.modelAcpArgs ?? entry.acpArgs, {...options, env: {...context.env, ...(entry.acpEnv ?? {})}, auth: entry.acpAuth, strict: true,
          effortsPerModel: entry.effortsPerModel === true, forget: forgetting(entry, file, {...options, log: context.log})});
      } finally {
        rmSync(cwd, {recursive: true, force: true});
      }
    }
  } catch {
    return failed;
  }
  if (models.length) return {models, modelsAt: Date.now(), ...(said ? {modelsSaid: true} : {})};
  // Muse always has models, so an empty answer is a failed one. Another agent may simply offer no choice.
  return entry.driver === 'muse-msp' ? failed : kept ?? {};
}

/** Deletes the probe's session with the agent's own command (`forgetSession`, catalog.mjs), run in the probe's folder. One
 * it could not delete is logged with its id and folder; the models just read still stand. */
const forgetting = (entry, file, {env, cwd, timeoutMs, log}) => entry.forgetSession && (async sessionId => {
  const done = await capture(file, entry.forgetSession(sessionId), {env, cwd, timeoutMs});
  if (done.error || done.timedOut || done.exitCode !== 0)
    log?.warn?.(`[provider-cli] ${entry.product} kept the session Aux read its models in`, {sessionId, folder: cwd, exitCode: done.exitCode, timedOut: done.timedOut, error: done.error?.message, stderr: done.stderr.trim().slice(0, 500)});
});

/** What an ACP agent's session says of its models, read in an empty private folder, so no project's settings come along. */
async function acpSaid(entry, file, context, timeoutMs) {
  const cwd = mkdtempSync(path.join(tmpdir(), 'aux-models-'));
  try {
    return await acpModels(file, entry.modelAcpArgs ?? entry.acpArgs, {env: {...context.env, ...(entry.acpEnv ?? {})}, cwd, timeoutMs, auth: entry.acpAuth,
      strict: true, effortsPerModel: true, forget: forgetting(entry, file, {env: context.env, cwd, timeoutMs, log: context.log})});
  } finally {
    rmSync(cwd, {recursive: true, force: true});
  }
}

/** The SDK's initialize response lists the model choices for this installation and plan. No user message is sent.
 * Throws when Claude Code gave no answer. */
async function claudeModels(file, options) {
  const requestId = 'aux-models';
  const input = JSON.stringify({type: 'control_request', request_id: requestId, request: {subtype: 'initialize'}}) + '\n';
  const args = ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose',
    '--no-session-persistence', '--safe-mode', '--strict-mcp-config', '--setting-sources', 'user'];
  const reply = await capture(file, args, {...options, input, maxBytes: 4 * 1024 * 1024});
  if (reply.error || reply.timedOut || reply.exitCode !== 0) throw Error('Claude Code did not list its models.');
  for (const line of reply.stdout.split('\n')) {
    let row;
    try { row = JSON.parse(line); } catch { continue; }
    const response = row?.response;
    if (row?.type !== 'control_response' || response?.request_id !== requestId || response.subtype !== 'success') continue;
    const models = response.response?.models;
    if (!Array.isArray(models)) return [];
    const listed = models.filter(model => typeof model?.value === 'string' && model.value);
    const ids = new Set(listed.map(model => model.value));
    // Keep saved concrete choices usable. Default and selectors with their own behavior remain separate.
    return listed.map(model => {
      const resolved = model.resolvedModel;
      const familyAlias = typeof resolved === 'string' && resolved.startsWith(`claude-${model.value}-`);
      const id = familyAlias && !ids.has(resolved) ? resolved : model.value;
      return {id, name: model.displayName || model.value, efforts: Array.isArray(model.supportedEffortLevels) ? model.supportedEffortLevels : []};
    });
  }
  return [];
}

/** `opencode models` prints one `provider/model` per line; those are the ids its ACP config option takes. */
function listedModels(result) {
  if (result.exitCode !== 0) return [];
  return [...new Set(result.stdout.split('\n').map(line => line.trim()).filter(line => /^[\w.@-]+\/\S+$/.test(line)))].map(id => ({id, name: id}));
}

const CURSOR_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
const CURSOR_EFFORT = /-(low|medium|high|xhigh|max)$/;
const CURSOR_NAME_TAIL = /(?:\s+(?:Low|Medium|High|Extra High|Max))?(?:\s+Fast)?$/;

/** `cursor-agent models` prints `id - Name`, one per model and per variant: an effort and a Fast
 * speed are suffixes (gpt-5.3-codex-high-fast). Each base model becomes one choice with its
 * efforts (the bare id is medium) and Fast where it has it; `variants` maps
 * `effort|fast` back to the id the CLI takes. */
export function cursorModels(result) {
  if (result.exitCode !== 0) return [];
  const bases = new Map();
  for (const line of result.stdout.split('\n')) {
    const match = line.trim().match(/^([\w.-]+)\s+-\s+(.+?)\s*(?:\(.*\))?$/);
    if (!match) continue;
    const [, id, label] = match;
    const fast = id.endsWith('-fast'), stem = fast ? id.slice(0, -5) : id;
    const effort = stem.match(CURSOR_EFFORT)?.[1], base = effort ? stem.slice(0, -effort.length - 1) : stem;
    const entry = bases.get(base) ?? {id: base, name: '', variants: {}};
    entry.variants[`${effort ?? 'medium'}|${fast ? 1 : 0}`] = id;
    if (!effort && !fast) entry.name = label.replace(/\u200b/g, '').trim();
    else if (!entry.name) entry.name = label.replace(/\u200b/g, '').replace(CURSOR_NAME_TAIL, '').trim();
    bases.set(base, entry);
  }
  return [...bases.values()].map(entry => {
    const keys = Object.keys(entry.variants), found = new Set(keys.map(key => key.split('|')[0]));
    const efforts = CURSOR_EFFORTS.filter(effort => found.has(effort));
    return {id: entry.id, name: entry.name || entry.id, variants: entry.variants,
      ...(efforts.length > 1 || efforts[0] !== 'medium' ? {efforts} : {}), ...(keys.some(key => key.endsWith('|1')) ? {fast: 'fast'} : {})};
  });
}

/** The account's login shell first (what Terminal would start), then $SHELL. An rc file
 * that hands off to another shell prints nothing, so try the next candidate. */
export async function userLoginPath({shells, env = process.env} = {}) {
  let account;
  try { account = userInfo().shell; } catch {}
  for (const shell of [...new Set(shells ?? [account, env.SHELL])]) {
    const value = await loginShellPath({shell, env: withAccount(env)});
    if (value) return value;
  }
  return null;
}

let pendingLoginPath = null;
function sharedLoginPath({shells, env}) {
  if (shells) return userLoginPath({shells, env});
  const key = `${env?.SHELL ?? ''}\0${env?.HOME ?? ''}`;
  if (pendingLoginPath?.key === key) return pendingLoginPath.promise;
  const promise = userLoginPath({env}).finally(() => { if (pendingLoginPath?.promise === promise) pendingLoginPath = null; });
  pendingLoginPath = {key, promise};
  return promise;
}

/** Detect every provider in parallel. `searchDirectories` skips the login-shell lookup (a
 * re-check reuses the last one); `previous` is the last result, whose Codex models are reused
 * while the version and state hold; `reuse` keeps a provider's earlier result (detectProvider). */
export async function detectAll({providers = PROVIDERS, env = process.env, home = homedir(), shells, searchDirectories, previous, reuse, freshModels = false, onProvider, log = console, ...timeouts} = {}) {
  const shellPath = searchDirectories ? null : await sharedLoginPath({shells, env});
  const directories = searchPath(searchDirectories ?? [...(shellPath ?? env.PATH ?? '').split(':'), ...fallbackDirectories(home)]);
  const context = {directories, env: childEnvironment(env, directories), previous, reuse, freshModels, log, ...timeouts};
  const results = await Promise.all(providers.map(entry => detectProvider(entry, context).then(found => {
    onProvider?.(found, directories);
    return found;
  })));
  return {directories, loginShellPath: shellPath !== null, providers: results};
}
