/** "Add a custom agent…": any command that speaks the Agent Client Protocol, registered by the
 * person and run as an argument list. No shell ever sees it. The one thing expanded is the home folder at the start of
 * an unquoted word (`~`, `~/…`, `$HOME`, `${HOME}`), as a shell would, so `~/.local/bin/agent` works; any other shell
 * character outside quotes is refused rather than passed on as if it meant something. Reads and writes one file,
 * which only this module touches. */
import {createHash} from 'node:crypto';
import {mkdirSync, readFileSync, renameSync, writeFileSync} from 'node:fs';
import {homedir} from 'node:os';
import path from 'node:path';

const SHELL_CHARACTER = /[$`;|&<>()*?~#!{}[\]\\\n]/;
/** The home folder at the start of an unquoted word, followed by the word's end or a slash. */
const HOME_PREFIX = /^(?:~|\$HOME|\$\{HOME\})(?=\/|\s|$)/;

/** A command line as an argument list: spaces separate, single or double quotes keep text as it is. */
export function parseCommand(text, home = homedir()) {
  const line = String(text ?? '').trim();
  if (!line) throw Error('Enter the command that starts the agent.');
  const argv = [];
  let current = '', quote = null, started = false;
  for (let index = 0; index < line.length; index++) {
    const character = line[index];
    const prefix = !quote && !started ? HOME_PREFIX.exec(line.slice(index)) : null;
    if (prefix) {
      current = home;
      started = true;
      index += prefix[0].length - 1;
      continue;
    }
    if (quote) {
      if (character === quote) quote = null; else current += character;
    } else if (character === '"' || character === "'") {
      quote = character;
      started = true;
    } else if (/\s/.test(character)) {
      if (started) argv.push(current);
      current = '';
      started = false;
    } else {
      if (SHELL_CHARACTER.test(character)) throw Error(`Aux runs this command directly, without a shell, so ${character} can’t be used. Put it in quotes if it’s part of an argument.`);
      current += character;
      started = true;
    }
  }
  if (quote) throw Error('A quote in the command isn’t closed.');
  if (started) argv.push(current);
  return argv;
}

/** The argument list as it reads in a terminal, and as parseCommand reads it back: a part with a single quote goes in
 * double quotes. One with both kinds can't be written so (parseCommand has no escapes); such a part is refused. */
export const showCommand = argv => argv.map(part => {
  if (/^[\w@%+=:,./-]+$/.test(part)) return part;
  if (!part.includes("'")) return `'${part}'`;
  if (!part.includes('"')) return `"${part}"`;
  throw Error('An argument with both kinds of quote can’t be written as a command.');
}).join(' ');

/** The program to run: an absolute path, or a bare name found on `directories`. */
/** Agents known to speak the Agent Client Protocol, with the command that starts them in it.
 * Settings offers each one found on this Mac; adding it still checks that it answers. Claude
 * Code, Codex, Cursor, Grok, OpenCode, Copilot and Gemini are providers of their own. */
/* See THIRD_PARTY.md for applicable source credits. */
export const KNOWN_ACP_AGENTS = Object.freeze([
  {name: 'Goose', command: 'goose acp'},
  {name: 'Qwen Code', command: 'qwen --acp --experimental-skills'},
  {name: 'Kimi CLI', command: 'kimi acp'},
  {name: 'Kimi Code', command: 'kimi-code acp'},
  {name: 'Augment Code', command: 'auggie --acp'},
  {name: 'Mistral Vibe', command: 'vibe-acp'},
  {name: 'Cline', command: 'cline --acp'},
  {name: 'Kilo', command: 'kilo acp'},
  {name: 'Devin', command: 'devin acp'},
  {name: 'Qoder CLI', command: 'qodercli --acp'},
  {name: 'Codebuddy Code', command: 'codebuddy --acp'},
  {name: 'MiniMax Code', command: 'minimax-code acp'},
  {name: 'Poolside', command: 'pool acp'},
  {name: 'Stakpak', command: 'stakpak acp'},
  {name: 'VT Code', command: 'vtcode acp'},
  {name: 'Bob', command: 'bob acp'},
  {name: 'Dirac', command: 'dirac --acp'},
]);

export function resolveProgram(program, directories, resolve) {
  if (program.includes('/') && !path.isAbsolute(program)) throw Error('Use the program’s name, or its full path.');
  const file = path.isAbsolute(program) ? resolve([path.basename(program)], [path.dirname(program)]) : resolve([program], directories);
  if (!file) throw Error(`Aux can’t find ${program} on this Mac.`);
  return file;
}

const ENV_KEY = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;

export function sanitizeAgentEnv(env) {
  if (!env || typeof env !== 'object' || Array.isArray(env)) return undefined;
  const out = {};
  for (const [k, v] of Object.entries(env)) {
    if (!ENV_KEY.test(k)) throw Error(`Invalid environment variable name: ${k}`);
    if (typeof v !== 'string') continue;
    out[k] = v;
  }
  return Object.keys(out).length ? out : undefined;
}

export function sanitizeAgentArgs(args) {
  if (!Array.isArray(args)) return undefined;
  const cleaned = args.filter(a => typeof a === 'string' && a.length <= 1024);
  return cleaned.length ? cleaned : undefined;
}

const cleanStr = (val, max = 512) => typeof val === 'string' && val.trim() ? val.trim().slice(0, max) : undefined;

function normalizeAgentFields({env, model, fullAccessArgs, noToolsArgs, auth, updateCommand} = {}) {
  const cleanEnv = sanitizeAgentEnv(env);
  const cleanFull = sanitizeAgentArgs(fullAccessArgs);
  const cleanNoTools = sanitizeAgentArgs(noToolsArgs);
  const cleanModel = cleanStr(model, 256);
  const cleanAuth = cleanStr(auth, 128);
  const cleanUpdate = cleanStr(updateCommand, 512);
  return {
    ...(cleanEnv ? {env: cleanEnv} : {}),
    ...(cleanModel ? {model: cleanModel} : {}),
    ...(cleanFull ? {fullAccessArgs: cleanFull} : {}),
    ...(cleanNoTools ? {noToolsArgs: cleanNoTools} : {}),
    ...(cleanAuth ? {auth: cleanAuth} : {}),
    ...(cleanUpdate ? {updateCommand: cleanUpdate} : {}),
  };
}

export function createLocalAgents(file) {
  /** The agents as kept: none with no file yet, undefined for a file that can't be read or isn't a list. */
  const stored = () => {
    let agents;
    try {
      agents = JSON.parse(readFileSync(file, 'utf8')).agents;
    } catch (error) {
      return error?.code === 'ENOENT' ? [] : undefined;
    }
    return Array.isArray(agents) ? agents.filter(agent => agent && typeof agent.id === 'string' && path.isAbsolute(agent.file ?? '') && Array.isArray(agent.args)) : undefined;
  };
  const read = () => stored() ?? [];
  const write = agents => {
    mkdirSync(path.dirname(file), {recursive: true, mode: 0o700});
    const temporary = `${file}.${process.pid}.tmp`;
    writeFileSync(temporary, `${JSON.stringify({version: 1, agents}, null, 1)}\n`, {mode: 0o600});
    renameSync(temporary, file);
  };
  return {
    list: read,
    find: id => read().find(agent => agent.id === id),
    /** Known not to be added: a file that can't be read says nothing either way. */
    isRemoved: id => stored()?.some(agent => agent.id === id) === false,
    add({name, file: program, args, env, model, fullAccessArgs, noToolsArgs, auth, updateCommand}) {
      const agents = read(), id = `agent-${createHash('sha256').update(JSON.stringify([program, args])).digest('hex').slice(0, 12)}`;
      if (agents.some(agent => agent.id === id)) throw Error('That command is already added.');
      write([...agents, {id, name, file: program, args, ...normalizeAgentFields({env, model, fullAccessArgs, noToolsArgs, auth, updateCommand})}]);
      return id;
    },
    update(id, patch = {}) {
      const agents = read(), idx = agents.findIndex(agent => agent.id === id);
      if (idx < 0) throw Error('That custom agent was not found.');
      const cur = agents[idx];
      const next = {
        id: cur.id,
        name: patch.name !== undefined ? (cleanStr(patch.name, 64) ?? cur.name) : cur.name,
        file: patch.file !== undefined ? patch.file : cur.file,
        args: patch.args !== undefined ? patch.args : cur.args,
        ...normalizeAgentFields({
          env: patch.env === null ? undefined : (patch.env !== undefined ? patch.env : cur.env),
          model: patch.model === null ? undefined : (patch.model !== undefined ? patch.model : cur.model),
          fullAccessArgs: patch.fullAccessArgs === null ? undefined : (patch.fullAccessArgs !== undefined ? patch.fullAccessArgs : cur.fullAccessArgs),
          noToolsArgs: patch.noToolsArgs === null ? undefined : (patch.noToolsArgs !== undefined ? patch.noToolsArgs : cur.noToolsArgs),
          auth: patch.auth === null ? undefined : (patch.auth !== undefined ? patch.auth : cur.auth),
          updateCommand: patch.updateCommand === null ? undefined : (patch.updateCommand !== undefined ? patch.updateCommand : cur.updateCommand),
        }),
      };
      const copy = [...agents];
      copy[idx] = next;
      write(copy);
      return next;
    },
    remove(id) {
      const agents = read(), remaining = agents.filter(agent => agent.id !== id);
      if (remaining.length === agents.length) return false;
      write(remaining);
      return true;
    },
  };
}
