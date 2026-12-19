import {t} from '../strings/t.ts';

/** What an install needs first (catalog.mjs installOf): Homebrew, or Node.js for npm, with its site and, where one runs on
 * this Mac, the command that installs it. */
export type CliNeeds = {tool: string; name: string; url: string; command?: string};
/** A coding agent on this Mac, as `models.providerCliStatus` and `models.providerCliCheck` list it. */
export type CliRow = {
  providerId: string; name?: string; label?: string; state?: string; version?: string | null; authVerified?: boolean; message?: string;
  actions?: {kind: string; label: string; url?: string; command?: string}[];
  compatibility?: {status?: string; update?: string};
  /** Not installed: the install this Mac can run, its guide, and what it needs first. */
  install?: {command: string | null; url: string; needs?: CliNeeds};
  /** Signed out: the command that signs it in. */
  login?: string;
};

export type CliTask = 'install' | 'prerequisite' | 'sign-in' | 'update';
/** A command setup runs in the row's own terminal (`slot`), and how it ended when it ended short: it exited with an error
 * (`failed`), it installed nothing Aux can find (`missing`), or it never started (`refused`, with the daemon's `error`). */
export type CliRun = {task: CliTask; command: string; slot: string; outcome?: 'failed' | 'missing' | 'refused'; error?: string};
/** The row's one action: run a command in its terminal, open a page, or check it again. */
export type CliNext = {kind: 'run'; task: CliTask; command: string; label: string} | {kind: 'open'; url: string; label: string} | {kind: 'check'; label: string};
export type CliView = {status: string; command?: string; next?: CliNext; isBusy?: boolean};

const isBroken = (row: CliRow) => row.compatibility?.status === 'broken';
/** Whether Aux can use the agent now: installed, signed in and a version it works with. */
export const isConnected = (row: CliRow): boolean => row.state === 'ready' && !isBroken(row);

const RUNNING: Record<CliTask, (needs?: CliNeeds) => string> = {
  install: () => t('Installing…'),
  prerequisite: needs => t('Installing {1}…', needs?.name ?? ''),
  'sign-in': () => t('Signing in…'),
  update: () => t('Updating…'),
};
const FAILED: Record<CliTask, (needs?: CliNeeds) => string> = {
  install: () => t('Install didn’t finish'),
  prerequisite: needs => t('{1} didn’t install', needs?.name ?? ''),
  'sign-in': () => t('Sign-in didn’t finish'),
  update: () => t('Update didn’t finish'),
};

/** The row as it stands with nothing running in its terminal. */
function idle(row: CliRow): CliView {
  if (isBroken(row) && row.compatibility?.update)
    return {status: row.version ? t('Needs an update · {1}', row.version) : t('Needs an update'), command: row.compatibility.update, next: {kind: 'run', task: 'update', command: row.compatibility.update, label: t('Update')}};
  if (row.state === 'ready') return {status: row.version ? t('Connected · {1}', row.version) : t('Connected')};
  if (row.state === 'signed-out' && row.login) return {status: t('Installed, signed out'), command: row.login, next: {kind: 'run', task: 'sign-in', command: row.login, label: t('Sign in')}};
  if (row.state === 'not-installed') {
    const {command, url, needs} = row.install ?? {command: null, url: ''};
    if (needs?.command) return {status: t('Needs {1}', needs.name), command: needs.command, next: {kind: 'run', task: 'prerequisite', command: needs.command, label: t('Install {1}', needs.name)}};
    if (needs) return {status: t('Needs {1}', needs.name), next: {kind: 'open', url: needs.url, label: t('Get {1}', needs.name)}};
    if (command) return {status: t('Not installed'), command, next: {kind: 'run', task: 'install', command, label: t('Install')}};
    return url ? {status: t('Not installed'), next: {kind: 'open', url, label: t('Install guide')}} : {status: t('Not installed'), next: {kind: 'check', label: t('Check again')}};
  }
  return {status: t('Aux couldn’t check it'), next: {kind: 'check', label: t('Check again')}};
}

/** What the row says and offers: while its command runs, that it is under way and nothing to press; when the command ended
 * short, why, and Retry (or Check again when it installed nothing Aux can find); else its state's own. */
export function cliView(row: CliRow, run: CliRun | undefined): CliView {
  const needs = row.install?.needs;
  if (!run) return idle(row);
  if (!run.outcome) return {status: RUNNING[run.task](needs), command: run.command, isBusy: true};
  if (run.outcome === 'missing') return {status: t('Installed, but Aux can’t find it yet'), command: run.command, next: {kind: 'check', label: t('Check again')}};
  const retry: CliNext = {kind: 'run', task: run.task, command: run.command, label: t('Retry')};
  return {status: run.outcome === 'refused' && run.error ? run.error : FAILED[run.task](needs), command: run.command, next: retry};
}

/** How a command that ended settles the row: connected; a step done that leaves the next one (`next`: installed and now
 * to sign in, Node.js or Homebrew in and now the install); or short (`failed`, `missing`). */
export function settle(task: CliTask, exitCode: number | null | undefined, row: CliRow): 'connected' | 'next' | 'failed' | 'missing' {
  if (isConnected(row)) return 'connected';
  if (exitCode !== 0) return 'failed';
  if (task === 'install') return row.state === 'not-installed' ? 'missing' : 'next';
  if (task === 'prerequisite') return row.install?.needs ? 'failed' : 'next';
  return 'failed';
}
