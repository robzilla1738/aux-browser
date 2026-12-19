// The `updates` namespace: inspect and trigger Aux browser updates (Sparkle or Homebrew Cask)
// and underlying local agent CLI updates from desktop Settings or Remote Control (Aux iOS).
import {randomUUID} from 'node:crypto';
import path from 'node:path';
import {FileJsonStoreBackend} from '../data/json-file.ts';
import {existsSync, realpathSync} from 'node:fs';
import {TRPCError} from '@trpc/server';
import {z} from 'zod';
import type {Daemon} from '../daemon.ts';
import {directLauncher, type Launcher} from '../direct-launcher.ts';
import type {Core} from '../trpc/core.ts';
import type {ProcedureRecord} from '../trpc/placeholders.ts';
import {DAEMON_PROVIDERS} from '../provider-cli/aux-daemon.mjs';
import {PROVIDERS, providerById, updateCommand} from '../provider-cli/catalog.mjs';
import {childEnvironment, detectAll} from '../provider-cli/detect.mjs';
import {dropWarm} from '../provider-cli/rpc.mjs';
import {recycleOpenCodeServers} from '../provider-cli/opencode-server.mjs';

const CLI_UPDATE_TIMEOUT_MS = 5 * 60_000;
const BREW_UPDATE_TIMEOUT_MS = 8 * 60_000;
const MAX_OUTPUT_BYTES = 8 * 1024;
const STATUS_CACHE_TTL_MS = 30_000;
const UPSTREAM_CACHE_TTL_MS = 30 * 60_000;
const UPSTREAM_FETCH_TIMEOUT_MS = 4_000;
const UPSTREAM_REFRESH_WAIT_MS = 3_500;
const HOMEBREW_AUX_CASK_DIRS = [
  '/opt/homebrew/Caskroom/aux',
  '/usr/local/Caskroom/aux',
] as const;

export type CliInstallMethod = 'homebrew' | 'npm' | 'vendor' | 'unknown';
export type CliLatestSource = 'npm' | 'homebrew' | 'pypi' | 'github';

export interface UpstreamVersionInfo {
  version: string;
  source: CliLatestSource;
  checkedAt: number;
}

export interface CliLastUpdate {
  ok: boolean;
  at: number;
  previousVersion: string | null;
  newVersion: string | null;
  command: string;
  exitCode: number | null;
  durationMs: number;
  output: string;
  error?: string;
}

export interface BrowserVersionInfo {
  version: string | null;
  chromiumVersion: string | null;
  channel: string | null;
}

export interface BrowserUpdateCheckState {
  status: string;
  message: string;
  method: 'sparkle' | 'homebrew';
  checkedAt: number;
  output?: string;
}

export interface CliUpdateStatusItem {
  id: string;
  label: string;
  product: string;
  version: string | null;
  path: string | null;
  state: string;
  compatibilityStatus: 'supported' | 'unsupported' | 'broken' | 'unknown';
  testedVersion: string | null;
  latestVersion: string | null;
  latestCheckedAt: number | null;
  latestSource: CliLatestSource | null;
  updateAvailable: boolean;
  needsUpdate: boolean;
  installMethod: CliInstallMethod;
  updateCommand: string | null;
  updating: boolean;
  lastUpdate: CliLastUpdate | null;
}

export interface HomebrewStatus {
  brewInstalled: boolean;
  auxInstalledViaHomebrew: boolean;
  caskName: string;
  installCommand: string;
  upgradeCommand: string;
}

export interface UpdatesStatusResponse {
  jobs: UpdateJob[];
  daemonVersion: string;
  checkedAt: number;
  browser: {
    reachable: boolean;
    version: string | null;
    chromiumVersion: string | null;
    lastCheck: BrowserUpdateCheckState | null;
  };
  homebrew: HomebrewStatus;
  clis: CliUpdateStatusItem[];
  summary: {
    installedCliCount: number;
    outdatedCliCount: number;
    updatableCliCount: number;
  };
}

interface CatalogEntry {
  id: string;
  label: string;
  product: string;
  install?: {url?: string; commands?: readonly string[]; anywhere?: string};
  compatibility?: {tested?: string; broken?: readonly string[]; update?: string} | null;
}

interface DetectionRow {
  id: string;
  state: string;
  path?: string | null;
  version?: string | null;
  compatibility?: {status?: string; tested?: string | null; update?: string | null} | null;
}

interface DetectionSnapshot {
  directories: string[];
  loginShellPath: string;
  providers: Record<string, DetectionRow>;
  at: number;
}

/** Resolve the symlink target of a binary path safely without throwing. */
export function safeRealPath(filePath: string | null | undefined): string {
  if (!filePath) return '';
  try {
    return realpathSync(filePath);
  } catch {
    return filePath;
  }
}

/** Determine how a CLI was installed and the exact command that updates it. */
export function resolveCliUpdateInfo(
  entry: CatalogEntry,
  binaryPath: string | null | undefined,
  availableTools: {hasBrew: boolean; hasNpm: boolean},
): {installMethod: CliInstallMethod; updateCommand: string | null} {
  const realPath = safeRealPath(binaryPath);
  const catalogCommand = updateCommand(entry as never, realPath) as string | null;
  if (catalogCommand && /^brew\s+upgrade\b/.test(catalogCommand)) {
    return {installMethod: 'homebrew', updateCommand: availableTools.hasBrew ? catalogCommand : null};
  }
  if (catalogCommand) {
    return {installMethod: 'vendor', updateCommand: catalogCommand};
  }
  const npmInstall = [...(entry.install?.commands ?? []), ...(entry.install?.anywhere ? [entry.install.anywhere] : [])]
    .find(cmd => /^npm\s+install\s+-g\s+(\S+)/.test(cmd));
  const npmPkg = npmInstall?.match(/^npm\s+install\s+-g\s+(\S+)/)?.[1];
  const isNpmPath = /\/node_modules\/|\/\.nvm\/|\/\.fnm\/|\/\.volta\/|\/\.asdf\/installs\/nodejs\/|\/\.npm-global\//.test(realPath);
  if (npmPkg && isNpmPath) {
    return {installMethod: 'npm', updateCommand: availableTools.hasNpm ? `npm install -g ${npmPkg}@latest` : null};
  }
  if (entry.id === 'pi' && availableTools.hasBrew && /\/Cellar\//.test(realPath)) {
    return {installMethod: 'homebrew', updateCommand: 'brew upgrade pi-coding-agent'};
  }
  return {installMethod: 'unknown', updateCommand: null};
}

/** Parse a CLI version string (semver `1.2.3` or date `2026.10.22`) into a 3-number tuple. */
export function parseCliVersionTuple(version: string | null | undefined): [number, number, number] | null {
  const m = /^v?(\d+)\.(\d+)\.(\d+)/.exec(String(version ?? '').trim());
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

/** Compare two CLI version strings (`-1` if `a < b`, `0` if equal, `1` if `a > b`, `null` if unparseable). */
export function compareCliVersions(a: string | null | undefined, b: string | null | undefined): -1 | 0 | 1 | null {
  const va = parseCliVersionTuple(a), vb = parseCliVersionTuple(b);
  if (!va || !vb) return null;
  for (let i = 0; i < 3; i++) {
    if (va[i]! < vb[i]!) return -1;
    if (va[i]! > vb[i]!) return 1;
  }
  return 0;
}

type UpstreamSpec = {
  npm?: string;
  cask?: string;
  formula?: string;
  pypi?: string;
  github?: string;
};

const UPSTREAM_SPECS: Readonly<Record<string, UpstreamSpec>> = {
  codex: {npm: '@openai/codex', cask: 'codex'},
  claude: {npm: '@anthropic-ai/claude-code', cask: 'claude-code'},
  cursor: {cask: 'cursor-cli'},
  grok: {cask: 'grok-build'},
  opencode: {formula: 'opencode', github: 'anomalyco/opencode'},
  copilot: {npm: '@github/copilot'},
  gemini: {npm: '@google/gemini-cli', formula: 'gemini-cli'},
  pi: {formula: 'pi-coding-agent'},
  fx: {github: 'fx-ai/fx'},
  amp: {npm: '@sourcegraph/amp'},
  aider: {pypi: 'aider-chat'},
};

/** Query upstream package metadata (Homebrew / npm / PyPI / GitHub Releases) for a CLI's latest version. */
export async function fetchUpstreamLatestVersion(
  id: string,
  installMethod: CliInstallMethod,
  fetchFn: typeof globalThis.fetch = globalThis.fetch,
): Promise<UpstreamVersionInfo | null> {
  const spec = UPSTREAM_SPECS[id];
  if (!spec) return null;
  const getJson = async (url: string): Promise<Record<string, unknown> | null> => {
    try {
      const res = await fetchFn(url, {
        headers: {Accept: 'application/json', 'User-Agent': 'Aux-Updates'},
        signal: AbortSignal.timeout(UPSTREAM_FETCH_TIMEOUT_MS),
      });
      if (!res.ok) return null;
      const data = await res.json();
      return data && typeof data === 'object' ? data as Record<string, unknown> : null;
    } catch {
      return null;
    }
  };
  const order: Array<() => Promise<{version: string; source: CliLatestSource} | null>> = [];
  const tryBrew = () => async () => {
    if (spec.cask) {
      const data = await getJson(`https://formulae.brew.sh/api/cask/${encodeURIComponent(spec.cask)}.json`);
      if (typeof data?.version === 'string' && data.version.trim()) return {version: data.version.trim().replace(/^v/, ''), source: 'homebrew' as const};
    }
    if (spec.formula) {
      const data = await getJson(`https://formulae.brew.sh/api/formula/${encodeURIComponent(spec.formula)}.json`);
      const stable = (data?.versions as {stable?: unknown} | undefined)?.stable;
      if (typeof stable === 'string' && stable.trim()) return {version: stable.trim().replace(/^v/, ''), source: 'homebrew' as const};
    }
    return null;
  };
  const tryNpm = () => async () => {
    if (!spec.npm) return null;
    const data = await getJson(`https://registry.npmjs.org/${encodeURIComponent(spec.npm)}/latest`);
    if (typeof data?.version === 'string' && data.version.trim()) return {version: data.version.trim().replace(/^v/, ''), source: 'npm' as const};
    return null;
  };
  const tryPypi = () => async () => {
    if (!spec.pypi) return null;
    const data = await getJson(`https://pypi.org/pypi/${encodeURIComponent(spec.pypi)}/json`);
    const v = (data?.info as {version?: unknown} | undefined)?.version;
    if (typeof v === 'string' && v.trim()) return {version: v.trim().replace(/^v/, ''), source: 'pypi' as const};
    return null;
  };
  const tryGithub = () => async () => {
    if (!spec.github) return null;
    const data = await getJson(`https://api.github.com/repos/${spec.github}/releases/latest`);
    if (typeof data?.tag_name === 'string' && data.tag_name.trim()) return {version: data.tag_name.trim().replace(/^v/, ''), source: 'github' as const};
    return null;
  };
  if (installMethod === 'homebrew') {
    order.push(tryBrew(), tryNpm(), tryPypi(), tryGithub());
  } else {
    order.push(tryNpm(), tryPypi(), tryBrew(), tryGithub());
  }
  for (const probe of order) {
    const found = await probe();
    if (found) return {...found, checkedAt: Date.now()};
  }
  return null;
}

/** Check whether a binary exists in any of the login shell directories. */
export function hasToolInDirectories(tool: string, directories: readonly string[]): boolean {
  return directories.some(dir => existsSync(`${dir}/${tool}`));
}

/** Detect whether Homebrew and the Aux Homebrew Cask are installed on this Mac. */
export function detectHomebrewStatus(
  directories: readonly string[],
  caskDirs: readonly string[] = HOMEBREW_AUX_CASK_DIRS,
): HomebrewStatus {
  const brewInstalled = hasToolInDirectories('brew', directories) || existsSync('/opt/homebrew/bin/brew') || existsSync('/usr/local/bin/brew');
  const auxInstalledViaHomebrew = caskDirs.some(dir => existsSync(dir));
  return {
    brewInstalled,
    auxInstalledViaHomebrew,
    caskName: 'aux',
    installCommand: 'brew install --cask withaux/tap/aux',
    upgradeCommand: 'brew upgrade --cask aux',
  };
}

/** Normalize the return value of `chrome.auxBrowserPreferences.getBrowserVersion()`, which may be a plain version string or an object. */
export function parseBrowserVersion(
  raw: unknown,
  fallback: BrowserVersionInfo = {version: null, chromiumVersion: null, channel: null},
): BrowserVersionInfo {
  if (typeof raw === 'string' && raw.trim()) {
    return {version: raw.trim(), chromiumVersion: fallback.chromiumVersion, channel: fallback.channel};
  }
  if (raw && typeof raw === 'object') {
    const obj = raw as {version?: unknown; chromiumVersion?: unknown; channel?: unknown};
    return {
      version: typeof obj.version === 'string' && obj.version.trim() ? obj.version.trim() : fallback.version,
      chromiumVersion: typeof obj.chromiumVersion === 'string' && obj.chromiumVersion.trim() ? obj.chromiumVersion.trim() : fallback.chromiumVersion,
      channel: typeof obj.channel === 'string' && obj.channel.trim() ? obj.channel.trim() : fallback.channel,
    };
  }
  return fallback;
}

/** Map Sparkle update-check status strings into clear user-facing copy and ok flag. */
export function describeSparkleStatus(status: string, explicitMessage?: string): {ok: boolean; message: string} {
  const isFailure = status === 'error' || status === 'failed' || status.startsWith('failed_');
  if (explicitMessage && explicitMessage.trim()) {
    return {ok: !isFailure, message: explicitMessage.trim()};
  }
  switch (status) {
    case 'updated':
    case 'up-to-date':
      return {ok: true, message: 'Aux is up to date.'};
    case 'nearly_updated':
      return {ok: true, message: 'Restart Aux to finish updating.'};
    case 'update-available':
      return {ok: true, message: 'An update for Aux is available.'};
    case 'deferred':
      return {ok: true, message: 'Update is deferred.'};
    case 'need_permission_to_update':
      return {ok: true, message: 'Update requires permission on your Mac.'};
    case 'disabled':
      return {ok: true, message: 'Automatic updates are disabled on this local build.'};
    case 'disabled_by_admin':
      return {ok: false, message: 'Updates are disabled by your administrator.'};
    case 'checking':
    case 'updating':
      return {ok: true, message: 'Checking for updates on your Mac.'};
    default:
      return isFailure
        ? {ok: false, message: 'Update check failed on your Mac.'}
        : {ok: true, message: 'Update check triggered on your Mac.'};
  }
}

/** Keep the trailing slice of command output so remote payloads stay bounded and readable. */
export function tailOutput(text: string, maxBytes = MAX_OUTPUT_BYTES): string {
  const cleaned = text.replace(/\r\n/g, '\n').trim();
  if (Buffer.byteLength(cleaned, 'utf8') <= maxBytes) return cleaned;
  const buf = Buffer.from(cleaned, 'utf8');
  return `…\n${buf.subarray(buf.length - maxBytes).toString('utf8').replace(/^[^\n]*\n/, '')}`;
}

export interface ShellRunResult {
  ok: boolean;
  exitCode: number | null;
  output: string;
  durationMs: number;
  timedOut: boolean;
}

/** Execute an update command in a clean login-PATH environment. */
export async function runShellUpdate(
  command: string,
  directories: readonly string[],
  timeoutMs = CLI_UPDATE_TIMEOUT_MS,
  launch: Launcher = directLauncher,
): Promise<ShellRunResult> {
  const startedAt = Date.now();
  const env = childEnvironment(process.env, [...directories], {
    HOMEBREW_NO_AUTO_UPDATE: process.env.HOMEBREW_NO_AUTO_UPDATE ?? '1',
    CI: process.env.CI ?? '1',
  });
  let output = '';
  let timedOut = false;
  let exitCode: number | null = null;
  const append = (chunk: Buffer) => {
    output += chunk.toString('utf8');
    if (output.length > MAX_OUTPUT_BYTES * 4) output = output.slice(-MAX_OUTPUT_BYTES * 2);
  };

  try {
    const child = launch('/bin/zsh', ['-lc', command], {
      cwd: process.cwd(), env, onStdout: append, onStderr: append, unconfined: true,
    });
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGTERM');
      setTimeout(() => child.kill('SIGKILL'), 3_000).unref();
    }, timeoutMs).unref();
    try {
      exitCode = (await child.done).exitCode;
    } finally {
      clearTimeout(timer);
    }
  } catch (error) {
    output += `\n${error instanceof Error ? error.message : String(error)}`;
  }
  if (timedOut) output += `\nUpdate timed out after ${Math.round(timeoutMs / 1000)}s.`;
  return {ok: !timedOut && exitCode === 0, exitCode, output: tailOutput(output), durationMs: Date.now() - startedAt, timedOut};
}

const jobOptions = {async: z.boolean().optional(), jobId: z.uuid().optional()};
type UpdateRequest = {async?: boolean | undefined; jobId?: string | undefined};
type UpdateResult = {ok: boolean; error?: string; message?: string; results?: UpdateResult[]; [key: string]: unknown};
type UpdateProgress = {targets: string[]; results: UpdateResult[]};
type UpdateJob = UpdateProgress & {
  jobId: string;
  status: 'running' | 'completed' | 'failed' | 'unknown';
  startedAt: number;
  updatedAt: number;
  result?: UpdateResult;
  error?: string;
};
type StoredJob = {request: string; job: UpdateJob};
type UpdateWork = (progress: (value: UpdateProgress) => void) => Promise<UpdateResult>;

// Keep only outcome metadata in account storage. Command output remains in the existing live status.
function summary({output: _output, command: _command, results, ...result}: UpdateResult): UpdateResult {
  return results ? {...result, results: results.map(summary)} : result;
}

export function createUpdateJobs(daemon: Daemon) {
  const accounts = new Map<number, Map<string, StoredJob>>();
  const store = (accountId: number) => new FileJsonStoreBackend<StoredJob[]>(
    path.join(daemon.data.paths.accountRoot(accountId), 'update-jobs.json'), [],
    {write: work => daemon.boundary.sync(work), noteUntracked: () => daemon.boundary.noteUntracked()},
  );

  function jobs(accountId: number) {
    let entries = accounts.get(accountId);
    if (entries) return entries;
    entries = new Map<string, StoredJob>();
    for (const entry of store(accountId).read()) {
      // On restart an installer may already have applied the change. Never re-run it on a lost response.
      if (entry.job.status === 'running') {
        entry.job.status = 'unknown';
        entry.job.error = 'The Mac restarted before it could confirm the outcome. Check installed versions.';
      }
      entries.set(entry.job.jobId, entry);
    }
    accounts.set(accountId, entries);
    return entries;
  }

  function run(accountId: number, input: UpdateRequest, request: string, targets: string[], work: UpdateWork) {
    if (!input.async) return work(() => {});
    const entries = jobs(accountId);
    const jobId = input.jobId ?? randomUUID();
    const existing = entries.get(jobId);
    if (existing) {
      if (existing.request !== request) throw new TRPCError({code: 'CONFLICT', message: 'That job belongs to another update.'});
      return existing.job;
    }
    const startedAt = Date.now();
    const job: UpdateJob = {jobId, status: 'running', targets, results: [], startedAt, updatedAt: startedAt};
    const save = () => store(accountId).withLock(() => ({result: undefined, next: [...entries.values()]}));
    entries.set(jobId, {request, job});
    try {
      save();
    } catch (error) {
      entries.delete(jobId);
      throw error;
    }
    function progress(value: Partial<UpdateJob>) {
      Object.assign(job, value, {updatedAt: Date.now()});
      try { save(); }
      catch { daemon.logger.warn('[updates] Could not persist update progress', {accountId, jobId}); }
      void daemon.bus.emit('updates:changed', {accountId, jobId, kind: 'job-progress'}).catch(() => {});
    }
    void Promise.resolve().then(() => work(({targets, results}) => progress({targets, results: results.map(summary)}))).then(value => {
      const result = summary(value);
      progress({status: result.ok ? 'completed' : 'failed', result,
        results: result.results ?? [{...result, id: targets[0]}],
        ...result.ok ? {} : {error: result.error ?? result.message ?? 'One or more updates failed.'}});
    }, error => {
      const message = error instanceof TRPCError ? error.message : 'The Mac could not complete this update.';
      progress({status: 'failed', error: message, results: job.targets.length === 1 ? [{ok: false, id: job.targets[0], error: message}] : job.results});
    });
    return {...job};
  }
  return {run, list: (accountId: number) => Array.from(jobs(accountId).values(), entry => entry.job)};
}

interface DetectedTools {
  directories?: string[];
  loginShellPath?: boolean | string;
  providers?: DetectionRow[] | Record<string, DetectionRow>;
}

export function create(core: Core, daemon: Daemon): ProcedureRecord {
  return createUpdateProcedures(core, daemon, () => detectAll({freshModels: false}));
}

export function createUpdateProcedures(
  core: Core,
  daemon: Daemon,
  detect: () => Promise<DetectedTools>,
  hooks?: {
    onCliUpdated?: (id: string) => Promise<void> | void;
    fetchLatest?: (id: string, installMethod: CliInstallMethod) => Promise<UpstreamVersionInfo | null>;
    localAgents?: () => Promise<Array<{id: string; name: string; command: string; updateCommand?: string}>>;
  },
) {
  const jobs = createUpdateJobs(daemon);
  // Installation state and locks follow the Mac. Only the requesting account gets the installer output.
  const updatingIds = new Set<string>();
  const histories = new Map<number, {clis: Map<string, CliLastUpdate>; browser: BrowserUpdateCheckState | null}>();
  const upstreamCache = new Map<string, UpstreamVersionInfo | null>();
  const upstreamFetchedAt = new Map<string, number>();
  const upstreamInFlight = new Map<string, Promise<void>>();
  let lastBrowserVersion: BrowserVersionInfo = {version: null, chromiumVersion: null, channel: null};
  let cachedDetection: DetectionSnapshot | null = null;

  const resolveLatest = (id: string, method: CliInstallMethod) =>
    hooks?.fetchLatest ? hooks.fetchLatest(id, method) : fetchUpstreamLatestVersion(id, method);

  function scheduleUpstreamRefresh(targets: Array<{id: string; installMethod: CliInstallMethod}>, force = false): Promise<void> {
    const tasks: Promise<void>[] = [];
    const now = Date.now();
    for (const {id, installMethod} of targets) {
      if (!UPSTREAM_SPECS[id] && !hooks?.fetchLatest) continue;
      const cacheKey = `${id}:${installMethod}`;
      const lastAt = upstreamFetchedAt.get(cacheKey) ?? 0;
      if (!force && now - lastAt < UPSTREAM_CACHE_TTL_MS) continue;
      let pending = upstreamInFlight.get(cacheKey);
      if (!pending) {
        pending = resolveLatest(id, installMethod)
          .then(info => {
            upstreamCache.set(cacheKey, info);
            upstreamFetchedAt.set(cacheKey, Date.now());
          })
          .catch(() => {
            upstreamFetchedAt.set(cacheKey, Date.now());
          })
          .finally(() => { upstreamInFlight.delete(cacheKey); });
        upstreamInFlight.set(cacheKey, pending);
      }
      tasks.push(pending);
    }
    return Promise.allSettled(tasks).then(() => {});
  }

  async function readCustomAgents(): Promise<Array<{id: string; name: string; command: string; updateCommand?: string}>> {
    if (hooks?.localAgents) return hooks.localAgents().catch(() => []);
    if (!daemon.config?.controlHome) return [];
    return import('./models.ts')
      .then(m => m.providerCli(daemon))
      .then(cli => cli.localAgents() as Array<{id: string; name: string; command: string; updateCommand?: string}>)
      .catch(() => []);
  }

  function history(accountId: number) {
    let entry = histories.get(accountId);
    if (!entry) {
      entry = {clis: new Map(), browser: null};
      histories.set(accountId, entry);
    }
    return entry;
  }

  async function getDetection(forceRefresh = false): Promise<DetectionSnapshot> {
    if (!forceRefresh && cachedDetection && Date.now() - cachedDetection.at < STATUS_CACHE_TTL_MS) {
      return cachedDetection;
    }
    const raw = await detect();
    const providerMap: Record<string, DetectionRow> = Array.isArray(raw.providers)
      ? Object.fromEntries(raw.providers.map(row => [row.id, row]))
      : (raw.providers ?? {});
    cachedDetection = {
      directories: raw.directories ?? [],
      loginShellPath: typeof raw.loginShellPath === 'string' ? raw.loginShellPath : '',
      providers: providerMap,
      at: Date.now(),
    };
    return cachedDetection;
  }

  async function readBrowserVersion(accountId: number): Promise<{reachable: boolean; info: BrowserVersionInfo}> {
    const profileId = daemon.bridge.listConnectedProfiles(accountId)[0]?.profileId;
    if (!profileId) return {reachable: false, info: lastBrowserVersion};
    try {
      const reply = await daemon.bridge.runCommand(
        {method: 'Aux.browserSetting', params: {api: 'preferences', method: 'getBrowserVersion', args: []}},
        {accountId, profileId, browserMode: 'default'} as never,
      ) as {value?: unknown} | undefined;
      lastBrowserVersion = parseBrowserVersion(reply?.value, lastBrowserVersion);
      return {reachable: true, info: lastBrowserVersion};
    } catch {
      return {reachable: false, info: lastBrowserVersion};
    }
  }

  function buildCliItems(
    accountId: number,
    snapshot: DetectionSnapshot,
    customAgents: Array<{id: string; name: string; command: string; updateCommand?: string}> = [],
  ): CliUpdateStatusItem[] {
    const hasBrew = hasToolInDirectories('brew', snapshot.directories) || existsSync('/opt/homebrew/bin/brew') || existsSync('/usr/local/bin/brew');
    const hasNpm = hasToolInDirectories('npm', snapshot.directories);
    const lastUpdates = history(accountId).clis;
    const items: CliUpdateStatusItem[] = [];
    for (const rawEntry of PROVIDERS as readonly CatalogEntry[]) {
      if (rawEntry.id === 'local') continue;
      const detected = snapshot.providers[rawEntry.id];
      if (!detected || detected.state === 'not-installed') continue;
      const resolved = resolveCliUpdateInfo(rawEntry, detected.path, {hasBrew, hasNpm});
      const compatStatus = (detected.compatibility?.status ?? 'unknown') as CliUpdateStatusItem['compatibilityStatus'];
      const cachedLatest = upstreamCache.get(`${rawEntry.id}:${resolved.installMethod}`) ?? null;
      const latestVersion = cachedLatest?.version ?? null;
      const newerAvailable = latestVersion ? compareCliVersions(detected.version ?? null, latestVersion) === -1 : false;
      const needsUpdate = compatStatus === 'unsupported' || compatStatus === 'broken';
      items.push({
        id: rawEntry.id,
        label: rawEntry.label,
        product: rawEntry.product,
        version: detected.version ?? null,
        path: detected.path ?? null,
        state: detected.state,
        compatibilityStatus: compatStatus,
        testedVersion: detected.compatibility?.tested ?? rawEntry.compatibility?.tested ?? null,
        latestVersion,
        latestCheckedAt: cachedLatest?.checkedAt ?? null,
        latestSource: cachedLatest?.source ?? null,
        updateAvailable: needsUpdate || newerAvailable,
        needsUpdate,
        installMethod: resolved.installMethod,
        updateCommand: resolved.updateCommand,
        updating: updatingIds.has(rawEntry.id),
        lastUpdate: lastUpdates.get(rawEntry.id) ?? null,
      });
    }
    for (const agent of customAgents) {
      if (!agent.updateCommand) continue;
      items.push({
        id: agent.id,
        label: agent.name,
        product: agent.name,
        version: null,
        path: null,
        state: 'ready',
        compatibilityStatus: 'unknown',
        testedVersion: null,
        latestVersion: null,
        latestCheckedAt: null,
        latestSource: null,
        updateAvailable: false,
        needsUpdate: false,
        installMethod: 'vendor',
        updateCommand: agent.updateCommand,
        updating: updatingIds.has(agent.id),
        lastUpdate: lastUpdates.get(agent.id) ?? null,
      });
    }
    return items;
  }

  async function runSingleCliUpdate(accountId: number, id: string): Promise<{
    ok: boolean;
    id: string;
    product: string;
    previousVersion: string | null;
    newVersion: string | null;
    command: string | null;
    exitCode: number | null;
    durationMs: number;
    output: string;
    error?: string;
  }> {
    const entry = providerById(id) as CatalogEntry | undefined;
    const customAgent = !entry || entry.id === 'local'
      ? (await readCustomAgents()).find(a => a.id === id && Boolean(a.updateCommand))
      : undefined;
    if ((!entry || entry.id === 'local') && !customAgent) {
      throw new TRPCError({code: 'NOT_FOUND', message: `Unknown agent CLI: ${id}`});
    }
    const before = await getDetection(false);
    const product = customAgent ? customAgent.name : entry!.product;
    let updateCmd: string | null;
    let previousVersion: string | null = null;
    if (customAgent) {
      updateCmd = customAgent.updateCommand ?? null;
    } else {
      const detected = before.providers[id];
      if (!detected || detected.state === 'not-installed') {
        throw new TRPCError({code: 'PRECONDITION_FAILED', message: `${product} is not installed on this Mac.`});
      }
      const hasBrew = hasToolInDirectories('brew', before.directories) || existsSync('/opt/homebrew/bin/brew') || existsSync('/usr/local/bin/brew');
      const hasNpm = hasToolInDirectories('npm', before.directories);
      updateCmd = resolveCliUpdateInfo(entry!, detected.path, {hasBrew, hasNpm}).updateCommand;
      previousVersion = detected.version ?? null;
    }
    if (!updateCmd) {
      throw new TRPCError({
        code: 'PRECONDITION_FAILED',
        message: `${product} does not have an automatic update command configured.`,
      });
    }
    if (updatingIds.has(id)) {
      throw new TRPCError({code: 'CONFLICT', message: `${product} is already updating.`});
    }
    updatingIds.add(id);
    void daemon.bus.emit('updates:changed', {accountId, kind: 'cli-started', id}).catch(() => {});
    try {
      const result = await runShellUpdate(updateCmd, before.directories, CLI_UPDATE_TIMEOUT_MS, daemon.launcher);
      if (result.ok) {
        // Drop parked warm CLI processes so the upgraded binary takes effect on the next turn, and
        // refresh providerCli's detection snapshot so Settings › Models & stream() see the new version.
        dropWarm();
        if (id === 'opencode') await recycleOpenCodeServers({all: true}).catch(() => {});
        for (const key of [...upstreamFetchedAt.keys()]) if (key.startsWith(`${id}:`)) upstreamFetchedAt.delete(key);
        if (hooks?.onCliUpdated) {
          await Promise.resolve(hooks.onCliUpdated(id)).catch(() => {});
        } else if (daemon.config?.controlHome) {
          const providerId = customAgent ? 'local-agent-cli' : Object.entries(DAEMON_PROVIDERS).find(([, cliId]) => cliId === id)?.[0];
          await import('./models.ts')
            .then(m => m.providerCli(daemon))
            .then(cli => providerId ? (cli.refresh?.({force: true, providerId}) ?? cli.status({refresh: true, providerId})) : cli.status({refresh: true}))
            .catch(() => {});
        }
      }
      const after = await getDetection(true);
      const newVersion = customAgent ? null : (after.providers[id]?.version ?? previousVersion);
      const errorMessage = result.ok
        ? undefined
        : result.timedOut
          ? `${product} update timed out.`
          : `${product} update exited with code ${result.exitCode ?? 'unknown'}.`;
      const record: CliLastUpdate = {
        ok: result.ok,
        at: Date.now(),
        previousVersion,
        newVersion,
        command: updateCmd,
        exitCode: result.exitCode,
        durationMs: result.durationMs,
        output: result.output,
        ...(errorMessage ? {error: errorMessage} : {}),
      };
      history(accountId).clis.set(id, record);
      void daemon.bus.emit('updates:changed', {accountId, kind: 'cli-finished', id, ok: result.ok}).catch(() => {});
      return {
        ok: result.ok,
        id,
        product,
        previousVersion,
        newVersion,
        command: updateCmd,
        exitCode: result.exitCode,
        durationMs: result.durationMs,
        output: result.output,
        ...(errorMessage ? {error: errorMessage} : {}),
      };
    } finally {
      updatingIds.delete(id);
    }
  }

  return {
    status: core.accountProcedure
      .input(z.object({refresh: z.boolean().optional()}))
      .query(async ({ctx, input}): Promise<UpdatesStatusResponse> => {
        const [browser, snapshot, customAgents] = await Promise.all([
          readBrowserVersion(ctx.accountId),
          getDetection(input?.refresh === true),
          readCustomAgents(),
        ]);
        const initialClis = buildCliItems(ctx.accountId, snapshot, customAgents);
        const upstreamTargets = initialClis
          .filter(cli => !customAgents.some(a => a.id === cli.id))
          .map(cli => ({id: cli.id, installMethod: cli.installMethod}));
        if (upstreamTargets.length) {
          const refreshPromise = scheduleUpstreamRefresh(upstreamTargets, input?.refresh === true);
          if (input?.refresh === true || hooks?.fetchLatest) {
            await Promise.race([refreshPromise, new Promise<void>(r => setTimeout(r, UPSTREAM_REFRESH_WAIT_MS).unref?.())]);
          } else {
            void refreshPromise;
          }
        }
        const clis = buildCliItems(ctx.accountId, snapshot, customAgents);
        const homebrew = detectHomebrewStatus(snapshot.directories);
        return {
          jobs: jobs.list(ctx.accountId),
          daemonVersion: daemon.config.version,
          checkedAt: Date.now(),
          browser: {
            reachable: browser.reachable,
            version: browser.info.version,
            chromiumVersion: browser.info.chromiumVersion,
            lastCheck: history(ctx.accountId).browser,
          },
          homebrew,
          clis,
          summary: {
            installedCliCount: clis.length,
            outdatedCliCount: clis.filter(cli => cli.needsUpdate || cli.updateAvailable).length,
            updatableCliCount: clis.filter(cli => Boolean(cli.updateCommand)).length,
          },
        };
      }),

    triggerBrowserUpdate: core.accountProcedure
      .input(z.object({
        ...jobOptions,
        userInitiated: z.boolean().optional(),
        preferHomebrew: z.boolean().optional(),
      }))
      .mutation(async ({ctx, input}) => jobs.run(ctx.accountId, input,
        JSON.stringify(['browser', !!input.preferHomebrew, input.userInitiated ?? true]), ['browser'], async () => {
        const snapshot = await getDetection(false);
        const homebrew = detectHomebrewStatus(snapshot.directories);
        const profileId = daemon.bridge.listConnectedProfiles(ctx.accountId)[0]?.profileId;
        const useHomebrew = Boolean(input?.preferHomebrew)
          || (!profileId && homebrew.brewInstalled && homebrew.auxInstalledViaHomebrew);

        if (useHomebrew) {
          if (!homebrew.brewInstalled) {
            throw new TRPCError({code: 'PRECONDITION_FAILED', message: 'Homebrew is not installed on this Mac.'});
          }
          const result = await runShellUpdate(homebrew.upgradeCommand, snapshot.directories, BREW_UPDATE_TIMEOUT_MS, daemon.launcher);
          const status = result.ok ? 'updated' : 'error';
          const message = result.ok
            ? 'Homebrew upgrade completed for Aux.'
            : `Homebrew upgrade failed (exit ${result.exitCode ?? 'unknown'}).`;
          const checkedAt = Date.now();
          history(ctx.accountId).browser = {status, message, method: 'homebrew', checkedAt, output: result.output};
          void daemon.bus.emit('updates:changed', {accountId: ctx.accountId, kind: 'browser-check', status}).catch(() => {});
          return {
            ok: result.ok,
            method: 'homebrew' as const,
            status,
            message,
            version: lastBrowserVersion.version,
            checkedAt,
            output: result.output,
          };
        }

        if (!profileId) {
          throw new TRPCError({
            code: 'PRECONDITION_FAILED',
            message: 'Aux is not currently open on this Mac. Open Aux (or install via Homebrew) to check for browser updates.',
          });
        }

        const reply = await daemon.bridge.runCommand(
          {method: 'Aux.browserSetting', params: {api: 'preferences', method: 'checkForUpdates', args: [input?.userInitiated ?? true]}},
          {accountId: ctx.accountId, profileId, browserMode: 'default'} as never,
        ) as {value?: {status?: string; message?: string; version?: string}} | undefined;
        const val = reply?.value ?? {};
        const status = typeof val.status === 'string' && val.status ? val.status : 'checking';
        const described = describeSparkleStatus(status, typeof val.message === 'string' ? val.message : undefined);
        const version = typeof val.version === 'string' ? val.version : lastBrowserVersion.version;
        const checkedAt = Date.now();
        history(ctx.accountId).browser = {status, message: described.message, method: 'sparkle', checkedAt};
        void daemon.bus.emit('updates:changed', {accountId: ctx.accountId, kind: 'browser-check', status}).catch(() => {});
        return {
          ok: described.ok,
          method: 'sparkle' as const,
          status,
          message: described.message,
          version,
          checkedAt,
        };
      })),

    updateCli: core.accountProcedure
      .input(z.object({...jobOptions, id: z.string().min(1).max(64)}))
      .mutation(async ({ctx, input}) => jobs.run(ctx.accountId, input, 'cli:' + input.id, [input.id], () => runSingleCliUpdate(ctx.accountId, input.id))),

    updateAllClis: core.accountProcedure
      .input(z.object({...jobOptions, onlyOutdated: z.boolean().optional()}))
      .mutation(async ({ctx, input}) => jobs.run(ctx.accountId, input, 'all:' + !!input.onlyOutdated, [], async progress => {
        const [snapshot, customAgents] = await Promise.all([getDetection(true), readCustomAgents()]);
        const items = buildCliItems(ctx.accountId, snapshot, customAgents);
        const targets = items.filter(item =>
          Boolean(item.updateCommand) && (!input?.onlyOutdated || item.needsUpdate || item.updateAvailable),
        );
        const ids = targets.map(target => target.id);
        const results: UpdateResult[] = [];
        progress({targets: ids, results});
        let updated = 0;
        let failed = 0;
        for (const target of targets) {
          try {
            const res = await runSingleCliUpdate(ctx.accountId, target.id);
            results.push(res);
            if (res.ok) updated++;
            else failed++;
          } catch (error) {
            failed++;
            results.push({
              ok: false,
              id: target.id,
              product: target.product,
              previousVersion: target.version,
              newVersion: target.version,
              command: target.updateCommand,
              exitCode: null,
              durationMs: 0,
              output: '',
              error: error instanceof Error ? error.message : String(error),
            });
          }
          progress({targets: ids, results});
        }
        return {
          ok: failed === 0,
          updated,
          failed,
          skipped: items.length - targets.length,
          results,
        };
      })),
  };
}
