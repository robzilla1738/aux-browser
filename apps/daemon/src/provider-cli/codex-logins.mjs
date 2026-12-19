import {randomBytes} from 'node:crypto';
import {lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import {showCommand} from './local-agents.mjs';

export const isNamedCodex = id => typeof id === 'string' && /^openai-codex-login-[\da-f]{12}$/.test(id);

export const CODEX_HOME_MODES = Object.freeze(['authOverlay', 'isolated']);
export const SHARED_OVERLAY_DIRS = Object.freeze(['sessions', 'archived_sessions', 'sqlite', 'skills', 'plugins', 'locks']);
const SHARED_OPTIONAL_ENTRIES = Object.freeze(['config.toml', 'rules', 'agents', 'hooks', 'prompts', 'AGENTS.md', 'instructions.md']);
const CORE_CONTINUITY_DIRS = Object.freeze(['sessions', 'sqlite']);
/** Per-login credentials and model catalog caches: never symlinked into a shared Codex home. */
export const isCodexIsolatedEntry = name => /^(?:auth\.json|auth\.lock|models_cache(?:\..+)?\.json)$/.test(name ?? '');

const validMode = mode => CODEX_HOME_MODES.includes(mode) ? mode : undefined;
const lstatOrNull = file => { try { return lstatSync(file); } catch { return null; } };

/* See THIRD_PARTY.md for applicable source credits. */
export function syncCodexAuthOverlay(overlayHome, sharedHome) {
  if (!overlayHome || !sharedHome) return {mode: 'isolated', linked: [], preserved: []};
  mkdirSync(overlayHome, {recursive: true, mode: 0o700});
  mkdirSync(sharedHome, {recursive: true, mode: 0o700});
  const realOverlay = realpathSync(overlayHome), realShared = realpathSync(sharedHome);
  if (realOverlay === realShared) return {mode: 'isolated', home: realOverlay, sharedHome: realShared, linked: [], preserved: []};

  // Never clobber an existing isolated login's own local thread history or SQLite store.
  const preExisting = CORE_CONTINUITY_DIRS.filter(name => {
    const found = lstatOrNull(path.join(realOverlay, name));
    return !!found && !found.isSymbolicLink();
  });
  if (preExisting.length) return {mode: 'isolated', home: realOverlay, sharedHome: realShared, linked: [], preserved: preExisting};

  for (const dir of SHARED_OVERLAY_DIRS) mkdirSync(path.join(realShared, dir), {recursive: true, mode: 0o700});
  const targets = new Set(SHARED_OVERLAY_DIRS);
  let sharedEntries = [];
  try { sharedEntries = readdirSync(realShared); } catch {}
  for (const name of sharedEntries) {
    if (isCodexIsolatedEntry(name)) continue;
    const entry = lstatOrNull(path.join(realShared, name));
    if (!entry || entry.isSocket()) continue;
    if (SHARED_OPTIONAL_ENTRIES.includes(name) || (entry.isDirectory() && /lock/i.test(name))) targets.add(name);
  }

  const linked = [], preserved = [];
  for (const name of targets) {
    if (isCodexIsolatedEntry(name)) continue;
    const target = path.join(realShared, name), link = path.join(realOverlay, name);
    const existing = lstatOrNull(link);
    if (existing) {
      if (!existing.isSymbolicLink()) { preserved.push(name); continue; }
      if (readlinkSync(link) === target) { linked.push(name); continue; }
      rmSync(link);
    }
    symlinkSync(target, link);
    linked.push(name);
  }
  const mode = CORE_CONTINUITY_DIRS.every(name => linked.includes(name)) ? 'authOverlay' : 'isolated';
  return {mode, home: realOverlay, sharedHome: realShared, linked, preserved};
}

export function codexLoginEnvironment(env, home, {mode, sharedHome} = {}) {
  if (!home) return env;
  if (mode === 'authOverlay' && sharedHome) {
    try { syncCodexAuthOverlay(home, sharedHome); } catch {}
  }
  const {CODEX_API_KEY: _codex, OPENAI_API_KEY: _openai, CODEX_HOME: _home, ...rest} = env;
  return {...rest, CODEX_HOME: home};
}

export const DEFAULT_CODEX_PROVIDER = 'openai-codex';

export function createCodexLogins(file, root) {
  let cached;
  const readState = () => {
    if (cached) return cached;
    let saved;
    try { saved = JSON.parse(readFileSync(file, 'utf8')); }
    catch (error) { if (error.code === 'ENOENT') return cached = {logins: [], last: null}; throw Error('Aux could not read its Codex connections.'); }
    if (saved?.version !== 1 || !Array.isArray(saved.logins)) throw Error('Aux could not read its Codex connections.');
    const logins = saved.logins.filter(row => isNamedCodex(row?.id) && typeof row.name === 'string')
      .map(row => ({id: row.id, name: row.name, ...(row.existingHome ? {existingHome: row.existingHome} : {}), ...(validMode(row.mode) ? {mode: row.mode} : {})}));
    const last = typeof saved.last === 'string' && (saved.last === DEFAULT_CODEX_PROVIDER || logins.some(row => row.id === saved.last)) ? saved.last : null;
    return cached = {logins, last};
  };
  const read = () => readState().logins;
  const write = (logins, last = readState().last) => {
    mkdirSync(path.dirname(file), {recursive: true, mode: 0o700});
    const pending = `${file}.${process.pid}.tmp`;
    const keptLast = last === DEFAULT_CODEX_PROVIDER || logins.some(row => row.id === last) ? last : null;
    writeFileSync(pending, JSON.stringify({version: 1, logins, ...(keptLast ? {last: keptLast} : {})}), {mode: 0o600});
    renameSync(pending, file);
    cached = {logins, last: keptLast};
  };
  const folder = id => path.join(root, id);
  const availableHome = (row, defaultHome) => {
    const home = row.existingHome ?? folder(row.id);
    try {
      if ((!row.existingHome && !lstatSync(root).isDirectory()) || !lstatSync(home).isDirectory()) return undefined;
      let defaultPath;
      try { defaultPath = realpathSync(defaultHome); } catch {}
      const real = realpathSync(home);
      return real === defaultPath || (row.existingHome && real !== row.existingHome) ? undefined : real;
    } catch { return undefined; }
  };
  const hasRealContinuityDir = home => CORE_CONTINUITY_DIRS.some(name => {
    const found = lstatOrNull(path.join(home, name));
    return !!found && !found.isSymbolicLink();
  });
  const detail = (row, defaultHome) => {
    const home = availableHome(row, defaultHome);
    const configuredMode = validMode(row.mode) ?? (row.existingHome ? 'isolated' : 'authOverlay');
    const mode = home && configuredMode === 'authOverlay' && defaultHome && !hasRealContinuityDir(home) ? 'authOverlay' : 'isolated';
    let sharedHome;
    if (mode === 'authOverlay' && defaultHome) {
      try { sharedHome = realpathSync(defaultHome); } catch { sharedHome = path.resolve(defaultHome); }
    }
    return {...row, mode, ...(home ? {home, ...(sharedHome ? {sharedHome} : {}), login: showCommand(['env', `CODEX_HOME=${home}`, 'codex', 'login'])} : {})};
  };
  const named = (name, logins) => {
    name = name.trim();
    if (!name || name.length > 64 || /[\p{Cc}\p{Cf}]/u.test(name)) throw Error('Enter a connection name of 1 to 64 characters.');
    if (logins.some(row => row.name.toLowerCase() === name.toLowerCase())) throw Error('Choose a different connection name.');
    return name;
  };
  return {
    list: defaultHome => read().map(row => detail(row, defaultHome)),
    add(name, selectedFolder, defaultHome, options = {}) {
      const logins = read();
      const id = `openai-codex-login-${randomBytes(6).toString('hex')}`;
      const requestedMode = validMode(options?.mode);
      const mode = requestedMode ?? (selectedFolder ? 'isolated' : 'authOverlay');
      const row = {id, name: named(name, logins), mode};
      if (selectedFolder) {
        try {
          if (!path.isAbsolute(selectedFolder)) throw Error();
          row.existingHome = realpathSync(selectedFolder);
        } catch { throw Error('The selected Codex folder is unavailable.'); }
        const home = availableHome(row, defaultHome);
        if (!home || logins.some(other => availableHome(other, defaultHome) === home)) throw Error('Choose a separate Codex home that Aux does not already use.');
        if (mode === 'authOverlay' && defaultHome) syncCodexAuthOverlay(home, defaultHome);
      } else {
        mkdirSync(root, {recursive: true, mode: 0o700});
        if (!lstatSync(root).isDirectory()) throw Error('The Codex connections folder is unavailable.');
        const home = folder(id);
        mkdirSync(home, {mode: 0o700});
        if (mode === 'authOverlay' && defaultHome) syncCodexAuthOverlay(home, defaultHome);
      }
      write([...logins, row]);
      return id;
    },
    remove(id) {
      const state = readState();
      write(state.logins.filter(row => row.id !== id), state.last === id ? null : state.last);
    },
    setMode(id, requestedMode, defaultHome) {
      const mode = validMode(requestedMode);
      if (!mode) throw Error('Choose authOverlay or isolated mode.');
      const state = readState();
      const index = state.logins.findIndex(row => row.id === id);
      if (index < 0) throw Error('Codex connection not found.');
      const row = state.logins[index];
      const home = availableHome(row, defaultHome);
      if (mode === 'authOverlay') {
        if (home && hasRealContinuityDir(home)) {
          throw Error('This Codex home already has its own local session history and cannot share the default home.');
        }
        if (home && defaultHome) syncCodexAuthOverlay(home, defaultHome);
      } else if (home && defaultHome) {
        // Remove only overlay symlinks pointing into the shared default home; preserve auth/cache and local dirs.
        let realShared;
        try { realShared = realpathSync(defaultHome); } catch { realShared = path.resolve(defaultHome); }
        const prefix = realShared.endsWith(path.sep) ? realShared : realShared + path.sep;
        let entries = [];
        try { entries = readdirSync(home); } catch {}
        for (const name of entries) {
          if (isCodexIsolatedEntry(name)) continue;
          const entryPath = path.join(home, name);
          const stat = lstatOrNull(entryPath);
          if (!stat?.isSymbolicLink()) continue;
          try {
            const target = readlinkSync(entryPath);
            if (target === realShared || target.startsWith(prefix)) rmSync(entryPath);
          } catch {}
        }
      }
      const next = state.logins.map((item, i) => i === index ? {...item, mode} : item);
      write(next, state.last);
      return detail(next[index], defaultHome);
    },
    ids: () => [DEFAULT_CODEX_PROVIDER, ...read().map(row => row.id)],
    last: () => readState().last ?? DEFAULT_CODEX_PROVIDER,
    used(id) {
      const state = readState();
      const valid = id === DEFAULT_CODEX_PROVIDER || state.logins.some(row => row.id === id);
      if (valid && state.last !== id) write(state.logins, id);
    },
    next(currentId, tried) {
      const known = [DEFAULT_CODEX_PROVIDER, ...read().map(row => row.id)];
      const at = known.indexOf(currentId);
      const ordered = at < 0 ? known : [...known.slice(at + 1), ...known.slice(0, at)];
      return ordered.find(other => !tried.has(other));
    },
  };
}
