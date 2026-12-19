/* See THIRD_PARTY.md for applicable source credits. */
import {existsSync, realpathSync, statSync} from 'node:fs';
import {chmod, mkdir, readFile, rename, rm, writeFile} from 'node:fs/promises';
import path from 'node:path';
import type {AgentEnv} from '../skills/agent-installs.ts';
import {parseJsonc, removeJsonc, setJsonc} from './jsonc.ts';

/** The variables that move the tools' folders and find their CLIs, as the person's login shell has them. */
export type McpEnv = AgentEnv & {PATH?: string | undefined};
/** Runs a CLI with `env` added to the daemon's own variables. */
export type Run = (file: string, args: string[], env: Record<string, string>) => Promise<{exitCode: number | null; stdout: string; stderr: string}>;
/** One tool as the Developers page shows it: `where` is its config file, written from `~`. */
export type AgentState = {id: string; label: string; installed: boolean; registered: boolean; where: string; error?: string};

type Entry = {command: string; args: string[]};
/** Where a JSON config keeps servers: the keys of every place an `aux` entry may be (the first is where one is added), the
 * entry Aux writes, and the command an entry runs. */
type Json = {at: string[][]; entry(aux: string): unknown; of(value: unknown): Entry | undefined};
type Agent = {
  id: string; label: string;
  /** Its CLI's names; found, the tool is installed. */
  commands: string[];
  /** A folder that also means it is installed. */
  folder?(env: McpEnv): string;
  /** Its config files, the one it writes first. */
  files(env: McpEnv): string[];
  /** A JSON config; without one it is TOML. */
  json?: Json;
  /** The CLI's own commands; a tool without them has its file edited. */
  add?(aux: string): string[];
  remove?: string[];
};

const set = (value: string | undefined) => value?.trim() || undefined;
const home = (env: McpEnv, ...parts: string[]) => path.join(env.HOME, ...parts);
const xdg = (env: McpEnv) => set(env.XDG_CONFIG_HOME) ?? home(env, '.config');
const isObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const strings = (value: unknown) => (Array.isArray(value) && value.every(item => typeof item === 'string') ? value : undefined);

const SERVERS: Json = {
  at: [['mcpServers', 'aux']],
  entry: aux => ({command: aux, args: ['mcp']}),
  of: value => (isObject(value) && typeof value.command === 'string' ? {command: value.command, args: strings(value.args) ?? []} : undefined),
};
// OpenCode 2 keeps servers under `mcp.servers`, 1 under `mcp` itself; a local server's command is one list (opencode-study §3.6).
const OPENCODE: Json = {
  at: [['mcp', 'servers', 'aux'], ['mcp', 'aux']],
  entry: aux => ({type: 'local', command: [aux, 'mcp']}),
  of: value => {
    const command = isObject(value) ? strings(value.command) : undefined;
    return command?.length ? {command: command[0]!, args: command.slice(1)} : undefined;
  },
};
const cliAdd = (...scope: string[]) => (aux: string) => ['mcp', 'add', ...scope, 'aux', '--', aux, 'mcp'];

export const AGENTS: readonly Agent[] = [
  {id: 'claude-code', label: 'Claude Code', commands: ['claude'], files: env => [set(env.CLAUDE_CONFIG_DIR) ? path.join(set(env.CLAUDE_CONFIG_DIR)!, '.claude.json') : home(env, '.claude.json')],
    json: SERVERS, add: cliAdd('-s', 'user'), remove: ['mcp', 'remove', '-s', 'user', 'aux']},
  {id: 'codex', label: 'Codex', commands: ['codex'], files: env => [path.join(set(env.CODEX_HOME) ?? home(env, '.codex'), 'config.toml')], add: cliAdd(), remove: ['mcp', 'remove', 'aux']},
  {id: 'cursor', label: 'Cursor', commands: ['cursor-agent'], folder: env => home(env, '.cursor'), files: env => [home(env, '.cursor', 'mcp.json')], json: SERVERS},
  {id: 'opencode', label: 'OpenCode', commands: ['opencode'], files: env => ['opencode.jsonc', 'opencode.json'].map(name => path.join(xdg(env), 'opencode', name)), json: OPENCODE, add: cliAdd('--global')},
  {id: 'gemini', label: 'Gemini CLI', commands: ['gemini'], files: env => [home(env, '.gemini', 'settings.json')], json: SERVERS},
  {id: 'grok', label: 'Grok Build', commands: ['grok'], files: env => [home(env, '.grok', 'config.toml')], add: cliAdd('-s', 'user'), remove: ['mcp', 'remove', '-s', 'user', 'aux']},
  {id: 'droid', label: 'Droid', commands: ['droid'], files: env => [home(env, '.factory', 'mcp.json')], json: SERVERS, add: cliAdd(), remove: ['mcp', 'remove', 'aux']},
  {id: 'antigravity', label: 'Antigravity', commands: ['agy'], files: env => [home(env, '.gemini', 'config', 'mcp_config.json')], json: SERVERS, add: cliAdd(), remove: ['mcp', 'remove', 'aux']},
  {id: 'muse', label: 'Muse Code', commands: ['muse'], files: env => [path.join(xdg(env), 'muse', 'settings.json')], json: SERVERS, add: cliAdd('--user'), remove: ['mcp', 'remove', 'aux', '--user']},
  {id: 'pi', label: 'Pi', commands: ['pi'], files: env => [home(env, '.pi', 'agent', 'mcp.json')], json: SERVERS, add: cliAdd(), remove: ['mcp', 'remove', 'aux']},
];

/** Aux's table in a TOML config, `[mcp_servers.aux]` as `codex mcp add` and `grok mcp add` write it. */
export function tomlServer(text: string): Entry | undefined {
  const lines = text.split(/\r?\n/), start = lines.findIndex(line => /^\s*\[\s*mcp_servers\s*\.\s*(?:aux|"aux"|'aux')\s*\]\s*(?:#.*)?$/.test(line));
  if (start < 0) return undefined;
  const rest = lines.slice(start + 1), end = rest.findIndex(line => /^\s*\[/.test(line)), table = (end < 0 ? rest : rest.slice(0, end)).join('\n');
  const values = (text: string) => [...text.matchAll(/"((?:[^"\\]|\\.)*)"|'([^']*)'/g)].map(match => (match[1] === undefined ? match[2]! : (JSON.parse(`"${match[1]}"`) as string)));
  const command = /^\s*command\s*=\s*("(?:[^"\\]|\\.)*"|'[^']*')/m.exec(table)?.[1], args = /^\s*args\s*=\s*\[([^\]]*)\]/m.exec(table)?.[1];
  return command ? {command: values(command)[0]!, args: args ? values(args) : []} : undefined;
}

/** An entry Aux wrote: it runs the Aux CLI (`aux`, or the app's `aux-cli`) with `mcp` (optionally with `--client <name>`), wherever that CLI was. */
export const isAux = (entry: Entry | undefined): boolean => !!entry
  && ['aux', 'aux-cli'].includes(path.basename(entry.command))
  && entry.args[0] === 'mcp'
  && (entry.args.length === 1
    || (entry.args.length === 2 && entry.args[1]!.startsWith('--client=') && entry.args[1]!.length > '--client='.length)
    || (entry.args.length === 3 && entry.args[1] === '--client' && entry.args[2]!.trim().length > 0));

const at = (value: unknown, keys: readonly string[]) => keys.reduce<unknown>((inner, key) => (isObject(inner) ? inner[key] : undefined), value);
/** The `aux` entry in a config's text, and for JSON every place that holds one. */
function entryIn(agent: Agent, text: string): {entry?: Entry; places: string[][]} {
  if (!agent.json) return {...withEntry(tomlServer(text)), places: []};
  const json = agent.json, parsed = parseJsonc(text);
  const found = json.at.map(keys => ({keys, entry: json.of(at(parsed, keys))})).filter(place => place.entry);
  return {...withEntry(found[0]?.entry), places: found.filter(place => isAux(place.entry)).map(place => place.keys)};
}
const withEntry = (entry: Entry | undefined) => (entry ? {entry} : {});

const firstLine = (text: string) => text.split('\n').map(line => line.trim()).find(Boolean);
const failure = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** Reads, adds and removes Aux in the tools. `env` is read for each call; `run` starts a CLI (the daemon's launcher). */
export function auxMcp({env, run, directories}: {env: () => Promise<McpEnv>; run: Run; directories(env: McpEnv): Promise<string[]>}) {
  /** One tool now: its CLI, its config file and what that holds. */
  async function look(agent: Agent, known: McpEnv, found: string[]) {
    const {resolveCommand} = await import('../provider-cli/detect.mjs') as {resolveCommand(names: string[], directories: string[]): string | null};
    const cli = resolveCommand(agent.commands, found), installed = !!cli || (agent.folder ? existsSync(agent.folder(known)) : false);
    const files = agent.files(known), tilde = (file: string) => (file.startsWith(`${known.HOME}/`) ? `~${file.slice(known.HOME.length)}` : file);
    let read: {file: string; text: string; entry?: Entry; places: string[][]; error?: string} | undefined;
    for (const file of files) {
      const text = await readFile(file, 'utf8').catch(() => undefined);
      if (text === undefined) continue;
      let here;
      try {
        here = {file, text, ...entryIn(agent, text)};
      } catch (error) {
        here = {file, text, places: [], error: `${tilde(file)} can’t be read: ${failure(error)}`};
      }
      if (!read || (here.entry && !read.entry)) read = here;
    }
    read ??= {file: files[0]!, text: '', places: []};
    const state: AgentState = {id: agent.id, label: agent.label, installed, registered: isAux(read.entry), where: tilde(read.file), ...read.error ? {error: read.error} : {}};
    return {state, cli, ...read};
  }

  async function edit(file: string, change: (text: string) => string) {
    const target = existsSync(file) ? realpathSync(file) : file, before = await readFile(target, 'utf8').catch(() => ''), after = change(before);
    if (after === before) return;
    await mkdir(path.dirname(target), {recursive: true});
    // A whole file or none, through a link to the real one, with the file's own permissions.
    const temporary = path.join(path.dirname(target), `.${path.basename(target)}.aux-${process.pid}.tmp`);
    try {
      await writeFile(temporary, after);
      if (existsSync(target)) await chmod(temporary, statSync(target).mode & 0o777);
      await rename(temporary, target);
    } finally {
      await rm(temporary, {force: true});
    }
  }

  const each = async (act: (agent: Agent, known: McpEnv, found: string[]) => Promise<AgentState>) => {
    const known = await env(), found = await directories(known);
    return {agents: await Promise.all(AGENTS.map(agent => act(agent, known, found)))};
  };

  /** Adds (`aux`, the CLI's path) or removes Aux in one installed tool, and says how it stands after. */
  async function change(agent: Agent, known: McpEnv, found: string[], aux: string | undefined) {
    const now = await look(agent, known, found), ours = isAux(now.entry);
    if (!now.state.installed || now.state.error) return now.state;
    const variables = Object.fromEntries(Object.entries({PATH: found.join(':'), HOME: known.HOME, CLAUDE_CONFIG_DIR: known.CLAUDE_CONFIG_DIR, CODEX_HOME: known.CODEX_HOME,
      XDG_CONFIG_HOME: known.XDG_CONFIG_HOME, TERM: 'dumb', NO_COLOR: '1'}).filter((pair): pair is [string, string] => !!set(pair[1])));
    const cli = async (args: string[]) => {
      const {exitCode, stdout, stderr} = await run(now.cli!, args, variables);
      if (exitCode !== 0) throw new Error(firstLine(stderr) ?? firstLine(stdout) ?? `${agent.label} stopped with code ${exitCode}.`);
    };
    const take = () => (agent.remove && now.cli ? cli(agent.remove) : edit(now.file, text => now.places.reduce(removeJsonc, text)));
    try {
      if (aux) {
        if (now.entry && !ours) throw new Error(`Another server named “aux” is set up in ${now.state.where}.`);
        if (ours && now.entry!.command === aux) return now.state;
        if (ours) await take();
        await (agent.add && now.cli ? cli(agent.add(aux)) : edit(agent.files(known)[0]!, text => setJsonc(text, agent.json!.at[0]!, agent.json!.entry(aux))));
      } else if (ours) await take();
      const after = await look(agent, known, found);
      if (after.state.registered !== !!aux) throw new Error(aux ? `${agent.label} didn’t keep Aux in ${after.state.where}.` : `Aux is still in ${after.state.where}.`);
      return after.state;
    } catch (error) {
      return {...(await look(agent, known, found)).state, error: failure(error)};
    }
  }

  return {
    status: () => each(async (agent, known, found) => (await look(agent, known, found)).state),
    /** `aux`: the Aux CLI's path to add; none removes. */
    set: (aux: string | undefined) => each((agent, known, found) => change(agent, known, found, aux)),
  };
}
