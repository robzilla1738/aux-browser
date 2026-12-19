import {existsSync, lstatSync, readFileSync, realpathSync, statSync} from 'node:fs';
import {mkdir, rm, symlink} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {z} from 'zod';
import type {Bindings} from '../bindings.ts';
import type {Daemon} from '../daemon.ts';
import {auxMcp, type McpEnv, type Run} from '../developers/aux-mcp.ts';
import {DaemonError} from '../errors.ts';
import {capture} from '../launch.ts';
import {agentInstallations, agentTarget, allTargets, generalSkills, installToast, SKILL_FILE, writeSkill} from '../skills/agent-installs.ts';
import {AUX_BROWSER_SKILL} from '../skills/aux-browser-skill.ts';
import {continueStatus, installContinue, removeContinue, TOOL_IDS, type InstallResult, type ToolId} from '../skills/continue-installs.ts';
import type {Core} from '../trpc/core.ts';
import type {ProcedureRecord} from '../trpc/placeholders.ts';

export const NEEDS_BINDINGS = true;

const home = () => os.homedir();
/** How long `aux --version` may take. */
export const PROBE_TIMEOUT_MS = 5000;
/** How long the person's login shell may take to answer: it loads their whole setup (Homebrew, plugins, prompts), which on a
 * busy Mac can pass 5 s, and a cut-off answer would be the daemon's own environment, the wrong folders (small-namespaces.md
 * "Finding the folders": whatever a user has set up). */
export const SHELL_TIMEOUT_MS = 20_000;
/** How long an agent tool's CLI may take to add or remove Aux's MCP server: Node-based CLIs start slowly on a busy Mac. */
export const MCP_TIMEOUT_MS = 60_000;
const BEGIN = '__AUX_CLI_PATH_BEGIN__', END = '__AUX_CLI_PATH_END__';

const ENV_NAMES = ['CODEX_HOME', 'CLAUDE_CONFIG_DIR', 'XDG_CONFIG_HOME', 'GROK_HOME', 'PATH'] as const;
let envRead: {at: number; home: string; env: Promise<McpEnv>} | undefined;
/** The variables that move the agent tools' folders and find their CLIs, as the user's login shell has them (the daemon
 * starts with a cleared environment), else as the daemon has them. Read again after ten seconds, so a change to the
 * shell's setup counts. */
function agentEnv(daemon: Daemon): Promise<McpEnv> {
  if (envRead && envRead.home === home() && Date.now() - envRead.at < 10_000) return envRead.env;
  let unanswered = false;
  const read = async (): Promise<McpEnv> => {
    const shell = process.env.SHELL, own = Object.fromEntries(ENV_NAMES.map(name => [name, process.env[name]]));
    if (!shell || !path.isAbsolute(shell)) return {HOME: home(), ...own};
    // `printf` with a double-quoted variable reads the same in sh, bash, zsh and fish.
    const script = [`printf '%s\\n' ${BEGIN}`, ...ENV_NAMES.map(name => `printf '${name}=%s\\n' "$${name}"`), `printf '%s\\n' ${END}`].join('; ');
    const {stdout} = await capture(daemon, shell, ['-ilc', script], {timeoutMs: SHELL_TIMEOUT_MS}).catch(() => ({stdout: ''}));
    const start = stdout.indexOf(BEGIN), end = stdout.indexOf(END, start);
    if (start < 0 || end <= start) unanswered = true;
    const lines = start >= 0 && end > start ? stdout.slice(start + BEGIN.length, end).split('\n') : [];
    const fromShell = Object.fromEntries(lines.map(line => line.trim().split(/=(.*)/s)).filter(([name, value]) => (ENV_NAMES as readonly string[]).includes(name!) && value?.trim())
      .map(([name, value]) => [name, value!.trim()]));
    return {HOME: home(), ...own, ...fromShell};
  };
  const entry = envRead = {at: Date.now(), home: home(), env: read()};
  // No answer from the shell (past its time, or it failed): this read isn't kept, so the next one asks the shell again.
  void entry.env.then(() => { if (unanswered && envRead === entry) envRead = undefined; });
  return entry.env;
}

/** The CLI inside the app this daemon runs from: `…/apps/daemon/Aux Daemon.app` beside `…/apps/cli/Aux CLI.app`. */
export function bundledCli(execPath = process.execPath): string | null {
  const parts = execPath.split(path.sep), app = parts.lastIndexOf('Aux Daemon.app');
  if (app < 2) return null;
  const cli = path.join(parts.slice(0, app - 1).join(path.sep) || path.sep, 'cli', 'Aux CLI.app', 'Contents', 'MacOS', 'aux-cli');
  return existsSync(cli) ? cli : null;
}
const SMALL_FILE = 4096;
/** Links ~/.local/bin/aux to the bundled CLI; never downloads. An existing file there is replaced only when it is a link,
 * or a small file naming the CLI's path. */
export async function linkCli(cli: string | null, link = path.join(home(), '.local', 'bin', 'aux'), platform = `${process.platform} ${process.arch}`) {
  if (platform !== 'darwin arm64') throw new DaemonError('PRECONDITION_FAILED', `Aux CLI installation is not supported on ${platform}.`);
  if (!cli) throw new DaemonError('PRECONDITION_FAILED', 'This Aux app is missing its bundled CLI.');
  const found = lstatSync(link, {throwIfNoEntry: false});
  if (found && !found.isSymbolicLink() && !(found.isFile() && statSync(link).size < SMALL_FILE && readFileSync(link, 'utf8').includes(cli))) {
    throw new DaemonError('PRECONDITION_FAILED', `${link} already exists and is not an Aux CLI link. Remove it and try again.`);
  }
  await mkdir(path.dirname(link), {recursive: true});
  if (found) await rm(link, {force: true});
  await symlink(cli, link);
}

const UNSUPPORTED = {installCommand: null, installed: false, commandPath: null, currentVersion: null, latestVersion: null, updateAvailable: false} as const;

/** The `aux` command as the user's login shell finds it: exactly one absolute path that exists, else null. */
async function fromLoginShell(daemon: Daemon): Promise<string | null> {
  const shell = process.env.SHELL;
  if (!shell || !path.isAbsolute(shell)) return null;
  const lookup = path.basename(shell) === 'zsh' ? 'whence -p aux' : 'command -v aux';
  const {exitCode, stdout} = await capture(daemon, shell, ['-ilc', `printf '%s\\n' ${BEGIN}; ${lookup}; printf '%s\\n' ${END}`], {timeoutMs: SHELL_TIMEOUT_MS});
  const start = stdout.indexOf(BEGIN), end = stdout.indexOf(END, start);
  if (exitCode === null || start < 0 || end < 0) return null;
  const found = stdout.slice(start + BEGIN.length, end).split('\n').map(line => line.trim()).filter(Boolean);
  return found.length === 1 && path.isAbsolute(found[0]!) && existsSync(found[0]!) ? found[0]! : null;
}

/** The first word `<command> --version` prints, or null when it fails. */
async function versionOf(daemon: Daemon, command: string) {
  const {exitCode, stdout, stderr} = await capture(daemon, command, ['--version'], {timeoutMs: PROBE_TIMEOUT_MS});
  const printed = (stdout.trim() || stderr.trim()).split(/\s+/)[0];
  return exitCode === 0 && printed ? printed : null;
}

/** Whether version `a` ("1.0.0-600") is older than `b`, comparing the numbers in each from the left. */
export function isOlderVersion(a: string, b: string) {
  const numbers = (version: string) => version.split(/[^0-9]+/).filter(Boolean).map(Number);
  const [left, right] = [numbers(a), numbers(b)];
  for (let index = 0; index < Math.max(left.length, right.length); index++) {
    const difference = (left[index] ?? 0) - (right[index] ?? 0);
    if (difference) return difference < 0;
  }
  return false;
}

const sameFile = (a: string, b: string) => realpathSync(a) === realpathSync(b);

/** `checkCliInstallation`: macOS on Apple silicon only; the command from the login shell, else ~/.local/bin/aux, then
 * ~/.aux/bin/aux; its version from `aux --version`. An update is available when that command is a different, older Aux CLI
 * than the one bundled in this app. */
const cliStatus = (daemon: Daemon) => async () => {
  if (process.platform !== 'darwin' || process.arch !== 'arm64') return {platform: null, ...UNSUPPORTED};
  const platform = 'darwin-arm64', commandPath = await fromLoginShell(daemon) ?? [path.join(home(), '.local', 'bin', 'aux'), path.join(home(), '.aux', 'bin', 'aux')].find(file => existsSync(file));
  if (!commandPath) return {platform, ...UNSUPPORTED};
  const currentVersion = await versionOf(daemon, commandPath), bundled = bundledCli();
  const latestVersion = bundled ? (sameFile(commandPath, bundled) ? currentVersion : await versionOf(daemon, bundled)) : null;
  const updateAvailable = currentVersion !== null && latestVersion !== null && isOlderVersion(currentVersion, latestVersion);
  return {platform, installCommand: null, installed: true, commandPath, currentVersion, latestVersion, updateAvailable};
};

/** Runs an agent tool's CLI through the daemon's launcher with `variables` added: `env` sets them, and `sh` then starts the
 * CLI by its path, which `env` would take for one more variable if it held `=`. */
export const runCli = (daemon: Daemon): Run => (file, args, variables) =>
  capture(daemon, '/usr/bin/env', [...Object.entries(variables).map(([name, value]) => `${name}=${value}`), '/bin/sh', '-c', 'exec "$0" "$@"', file, ...args], {timeoutMs: MCP_TIMEOUT_MS});

export function create(core: Core, daemon: Daemon, bindings: Bindings): ProcedureRecord {
  const {publicProcedure} = core, status = cliStatus(daemon), env = () => agentEnv(daemon);
  const mcp = auxMcp({
    env, run: runCli(daemon),
    directories: async known => {
      const {fallbackDirectories, searchPath} = await import('../provider-cli/detect.mjs') as {fallbackDirectories(home: string): string[]; searchPath(directories: string[]): string[]};
      return searchPath([...(known.PATH ?? '').split(':'), ...fallbackDirectories(known.HOME)]);
    },
  });
  /** Rewrites every copy already installed with today's text, keeping one the user edited after Aux wrote it; places it
   * nowhere new. */
  const refresh = async () => {
    const found = allTargets(await env()).filter(target => existsSync(path.join(target.folder, SKILL_FILE)));
    const results = await Promise.all(found.map(target => writeSkill(target, AUX_BROWSER_SKILL, {refresh: true})));
    return {paths: results.filter(result => result.outcome !== 'failed').map(result => result.path)};
  };
  return {
    getAuxBrowserSkill: publicProcedure.query(() => ({filename: SKILL_FILE, content: AUX_BROWSER_SKILL})),
    checkCliInstallation: publicProcedure.query(() => status()),
    installCli: publicProcedure.mutation(async () => {
      await linkCli(bundledCli());
      await refresh().catch(() => undefined);
      return status();
    }),
    /** Each agent tool that reads MCP servers: whether it is installed and has Aux's server, and in which file. */
    auxMcpStatus: publicProcedure.query(() => mcp.status()),
    /** Adds `aux mcp` to every installed tool (installing the CLI first when it isn't), or removes Aux's entry from each. The
     * answer is the CLI's state and each tool's, with the reason a tool couldn't be changed. */
    setAuxMcp: publicProcedure.input(z.object({enabled: z.boolean()})).mutation(async ({input}) => {
      let cli = await status();
      if (input.enabled && !cli.installed) {
        await linkCli(bundledCli());
        await refresh().catch(() => undefined);
        cli = await status();
      }
      if (input.enabled && !cli.commandPath) throw new DaemonError('PRECONDITION_FAILED', 'The Aux CLI isn’t installed.');
      return {cli, ...await mcp.set(input.enabled ? cli.commandPath! : undefined)};
    }),
    checkAgentInstallations: publicProcedure.query(async () => agentInstallations(await env())),
    /** D3: one tool's folder, or (`general`) every installed tool's and the shared folder. The answer keeps today's `paths`
     * (where the skill now is) and `version`, and adds each target's result and the toast to show. */
    installAuxBrowserSkill: publicProcedure.input(z.object({id: bindings.schema('developerSkillTargetIdSchema') as z.ZodType<string>})).mutation(async ({input}) => {
      const known = await env(), general = input.id === 'general', target = general ? undefined : agentTarget(known, input.id);
      if (!general && !target) throw new DaemonError('NOT_FOUND', 'Agent is not installed');
      const results = await Promise.all((general ? allTargets(known) : [target!]).map(each => writeSkill(each, AUX_BROWSER_SKILL)));
      const toast = installToast(results, {general, sharedFolder: generalSkills(known)});
      if (!general && results[0]!.outcome === 'failed') throw new DaemonError('INTERNAL_SERVER_ERROR', toast.description ?? toast.title);
      return {paths: results.filter(result => result.outcome !== 'failed').map(result => result.path), version: 3, results, toast};
    }),
    refreshAuxBrowserSkills: publicProcedure.mutation(refresh),
    /** "Continue in Aux": `/aux` in each agent tool (skills/continue-installs.ts). */
    checkContinueCommands: publicProcedure.query(async () => ({tools: await continueStatus(await env(), bundledCli())})),
    /** One tool, or (`all`) every tool found on this Mac. A tool not found yet is installed all the same when named, so `/aux`
     * is there once the tool is. */
    installContinueCommand: publicProcedure.input(z.object({id: z.enum([...TOOL_IDS, 'all'])})).mutation(async ({input}) => {
      const known = await env(), cli = bundledCli();
      const ids: ToolId[] = input.id === 'all' ? (await continueStatus(known, cli)).filter(tool => tool.found).map(tool => tool.id) : [input.id];
      const results: InstallResult[] = [];
      for (const id of ids) results.push(await installContinue(known, id, cli));
      return {tools: await continueStatus(known, cli), results};
    }),
    removeContinueCommand: publicProcedure.input(z.object({id: z.enum(TOOL_IDS)})).mutation(async ({input}) => {
      const known = await env(), cli = bundledCli();
      await removeContinue(known, input.id, cli);
      return {tools: await continueStatus(known, cli)};
    }),
  } as ProcedureRecord;
}
