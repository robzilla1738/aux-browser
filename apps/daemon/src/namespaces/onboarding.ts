import os from 'node:os';
import path from 'node:path';
import {createOnboardingNamespace} from '../aux-modules.ts';
import type {Bindings} from '../bindings.ts';
import type {Daemon} from '../daemon.ts';
import {capture} from '../launch.ts';
import {analyzeUserApps, detectBrowsers, detectPasswordManagers, newestChange, signedInEmails} from '../onboarding/detect.ts';
import type {Core} from '../trpc/core.ts';
import type {ProcedureRecord} from '../trpc/placeholders.ts';

export const NEEDS_BINDINGS = true;

const PROBE_MS = 5000;

/** A command as the user's login shell finds it: one absolute path, else null. */
async function onLoginShell(daemon: Daemon, name: string): Promise<string | null> {
  const shell = os.userInfo().shell || process.env.SHELL;
  if (!shell || !path.isAbsolute(shell)) return null;
  const lookup = path.basename(shell) === 'zsh' ? `whence -p ${name}` : `command -v ${name}`;
  const {exitCode, stdout} = await capture(daemon, shell, ['-ilc', `printf '%s\\n' __AUX_BEGIN__; ${lookup}; printf '%s\\n' __AUX_END__`], {timeoutMs: PROBE_MS});
  const found = stdout.slice(stdout.indexOf('__AUX_BEGIN__') + 13, stdout.indexOf('__AUX_END__')).split('\n').map(line => line.trim()).filter(Boolean);
  return exitCode !== null && found.length === 1 && path.isAbsolute(found[0]!) ? found[0]! : null;
}

/** Spotlight's last-used date for a file, in milliseconds. */
async function lastUsed(daemon: Daemon, file: string): Promise<number> {
  const {stdout} = await capture(daemon, '/usr/bin/mdls', ['-raw', '-name', 'kMDItemLastUsedDate', file], {timeoutMs: PROBE_MS});
  const at = Date.parse(stdout.trim().replace(' +0000', 'Z').replace(' ', 'T'));
  return Number.isFinite(at) ? at : 0;
}

/** `claude auth status --json`, kept for a second. */
let claudeCache: {at: number; commandPath: string; reply: Promise<{exitCode: number | null; stdout: string}>} | undefined;
const claudeStatus = (daemon: Daemon, commandPath: string) => {
  if (!claudeCache || claudeCache.commandPath !== commandPath || Date.now() - claudeCache.at >= 1000) {
    claudeCache = {at: Date.now(), commandPath, reply: capture(daemon, commandPath, ['auth', 'status', '--json'], {timeoutMs: PROBE_MS})};
  }
  return claudeCache.reply;
};

/** Codex and Claude Code, newest use first; a tool that is not here is left out. */
async function detectAISubscription(daemon: Daemon) {
  const home = os.homedir();
  const codex = async () => {
    const commandPath = await onLoginShell(daemon, 'codex');
    if (!commandPath) return [];
    const status = await capture(daemon, commandPath, ['login', 'status'], {timeoutMs: PROBE_MS});
    if (status.exitCode === null) return [];
    const loggedIn = status.exitCode === 0 && /logged in using/i.test(status.stdout + status.stderr);
    const at = Math.max(await lastUsed(daemon, commandPath), newestChange(path.join(home, '.codex')));
    return [{id: 'openai-codex', name: 'Codex', ...at ? {lastUsedAt: at} : {}, metadata: {commandPath, loggedIn}}];
  };
  const claude = async () => {
    const commandPath = await onLoginShell(daemon, 'claude');
    if (!commandPath) return [];
    const status = await claudeStatus(daemon, commandPath);
    if (status.exitCode === null) return [];
    let reply: {loggedIn?: boolean; email?: string | null} = {};
    try {
      reply = JSON.parse(status.stdout);
    } catch { /* not JSON: not signed in */ }
    const at = Math.max(await lastUsed(daemon, commandPath), newestChange(path.join(home, '.claude', 'projects')));
    return [{id: 'claude-code', name: 'Claude Code', ...at ? {lastUsedAt: at} : {}, metadata: {commandPath, loggedIn: reply.loggedIn === true, email: reply.email ?? null}}];
  };
  const found = (await Promise.all([codex(), claude()])).flat();
  return found.sort((a, b) => (b.lastUsedAt ?? 0) - (a.lastUsedAt ?? 0));
}

export const create = (core: Core, daemon: Daemon, bindings: Bindings): ProcedureRecord => ({
  ...createOnboardingNamespace({publicProcedure: core.publicProcedure, onboarding: {
    passwordManagersInputSchema: bindings.schema('detectPasswordManagersInputSchema'),
    detectBrowsers: async () => detectBrowsers(),
    detectPasswordManagers: async (input: {currentProfilePath?: string} = {}) => detectPasswordManagers(input),
    detectAISubscription: () => detectAISubscription(daemon),
    analyzeUserApps: async (input?: {days?: number; limit?: number}) => analyzeUserApps(input ?? {}),
  }}) as ProcedureRecord,
  signedInEmails: core.publicProcedure.query(() => signedInEmails()),
});
