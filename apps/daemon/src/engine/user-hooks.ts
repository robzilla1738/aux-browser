// User-defined lifecycle hooks (`PreToolUse`, `PostToolUse`, `SessionStart`, `Stop`, `SubagentStop`).
// Loaded from account-global `user-hooks.json` and project `<workspaceRoot>/aux.json`.
// Global hooks and owner-authored/trusted project hooks auto-run with zero friction; only a tracked
// third-party repository's `aux.json` requires a 1-time workspace trust approval (AGENTS.md: Power, not nerfs).
import {existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync} from 'node:fs';
import {randomUUID} from 'node:crypto';
import path from 'node:path';
import {directLauncher, processEnv, type Launched, type Launcher} from '../direct-launcher.ts';

export const USER_HOOK_EVENTS = ['PreToolUse', 'PostToolUse', 'SessionStart', 'Stop', 'SubagentStop'] as const;
export type UserHookEvent = (typeof USER_HOOK_EVENTS)[number];
const EVENT_SET = new Set<string>(USER_HOOK_EVENTS);

export const DEFAULT_HOOK_TIMEOUT_MS = 30_000;
export const MAX_HOOK_TIMEOUT_MS = 300_000;
const MAX_HOOK_CAPTURE_BYTES = 128 * 1024;
const GIT_PROBE_TIMEOUT_MS = 5_000;

export interface UserHookRule {
  id: string;
  event: UserHookEvent;
  name?: string;
  matcher?: string;
  command?: string;
  url?: string;
  headers?: Record<string, string>;
  timeoutMs?: number;
  enabled?: boolean;
}

export type HookTrustStatus = 'owner' | 'trusted' | 'untrusted' | 'prompt' | 'none';

export interface TrustedWorkspaceEntry {
  path: string;
  trusted: boolean;
  updatedAt: number;
}

export interface HooksSnapshot {
  globalHooks: UserHookRule[];
  projectHooks: UserHookRule[];
  projectFile: string | null;
  workspaceRoot: string | null;
  trustStatus: HookTrustStatus;
  trustedWorkspaces: TrustedWorkspaceEntry[];
}

export interface UserHookPayload {
  event: UserHookEvent;
  sessionId: string;
  accountId?: number | undefined;
  cwd?: string | undefined;
  toolName?: string | undefined;
  toolCallId?: string | undefined;
  args?: unknown;
  result?: unknown;
  isError?: boolean | undefined;
  subagentId?: string | undefined;
  parentSessionId?: string | undefined;
  status?: string | undefined;
  lastMessage?: string | undefined;
  stopHookActive?: boolean | undefined;
  stopHookCount?: number | undefined;
}

export interface UserHookExecutionOutcome {
  blocked: boolean;
  reason?: string | undefined;
  updatedInput?: Record<string, unknown> | undefined;
  additionalContext: string[];
  ranCount: number;
}

export interface ConfirmWorkspaceHooksInput {
  workspaceRoot: string;
  hooksFile: string;
  hookCount: number;
  commands: string[];
}

interface StoredHooksFile {
  version: 1;
  hooks: UserHookRule[];
  trustedWorkspaces: Record<string, {trusted: boolean; updatedAt: number}>;
}

const emptyStoredHooks = (): StoredHooksFile => ({version: 1, hooks: [], trustedWorkspaces: {}});

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const normalizeWorkspacePath = (dir: string | undefined | null): string | null => {
  if (typeof dir !== 'string' || !dir.trim()) return null;
  return path.resolve(dir.trim());
};

/** Normalizes a single hook rule; returns undefined when invalid (unknown event or no command/url). */
export function normalizeHookRule(raw: unknown, fallbackEvent?: UserHookEvent): UserHookRule | undefined {
  if (!isPlainObject(raw)) return undefined;
  const event = typeof raw.event === 'string' && EVENT_SET.has(raw.event)
    ? raw.event as UserHookEvent
    : fallbackEvent;
  if (!event) return undefined;
  const command = typeof raw.command === 'string' && raw.command.trim() ? raw.command.trim() : undefined;
  const url = typeof raw.url === 'string' && raw.url.trim() ? raw.url.trim() : undefined;
  if (!command && !url) return undefined;
  const id = typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim() : randomUUID();
  const name = typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim() : undefined;
  const matcher = typeof raw.matcher === 'string' && raw.matcher.trim() ? raw.matcher.trim() : undefined;
  const headers = isPlainObject(raw.headers)
    ? Object.fromEntries(Object.entries(raw.headers).filter((entry): entry is [string, string] => typeof entry[1] === 'string'))
    : undefined;
  const timeoutMs = typeof raw.timeoutMs === 'number' && Number.isFinite(raw.timeoutMs)
    ? Math.max(1_000, Math.min(MAX_HOOK_TIMEOUT_MS, Math.round(raw.timeoutMs)))
    : undefined;
  const enabled = raw.enabled === undefined ? true : Boolean(raw.enabled);
  return {
    id,
    event,
    ...(name ? {name} : {}),
    ...(matcher ? {matcher} : {}),
    ...(command ? {command} : {}),
    ...(url ? {url} : {}),
    ...(headers && Object.keys(headers).length ? {headers} : {}),
    ...(timeoutMs !== undefined ? {timeoutMs} : {}),
    enabled,
  };
}

/** Parses hooks from either Aux's flat array format, an event-keyed map, or Claude Code's nested matcher format. */
export function parseHooksSection(raw: unknown): UserHookRule[] {
  if (Array.isArray(raw)) {
    return raw.map(item => normalizeHookRule(item)).filter((item): item is UserHookRule => item !== undefined);
  }
  if (!isPlainObject(raw)) return [];
  const out: UserHookRule[] = [];
  for (const [key, value] of Object.entries(raw)) {
    if (!EVENT_SET.has(key) || !Array.isArray(value)) continue;
    const event = key as UserHookEvent;
    for (let i = 0; i < value.length; i++) {
      const entry = value[i];
      if (!isPlainObject(entry)) continue;
      // Claude Code nested shape: { matcher?: string, hooks: [{ type?: 'command'|'http', command?, url?, headers?, timeoutMs? }] }
      if (Array.isArray(entry.hooks)) {
        const groupMatcher = typeof entry.matcher === 'string' && entry.matcher.trim() ? entry.matcher.trim() : undefined;
        for (let j = 0; j < entry.hooks.length; j++) {
          const child = entry.hooks[j];
          if (!isPlainObject(child)) continue;
          const normalized = normalizeHookRule({
            id: typeof child.id === 'string' ? child.id : `${event.toLowerCase()}-${i}-${j}`,
            matcher: typeof child.matcher === 'string' ? child.matcher : groupMatcher,
            ...child,
            event,
          }, event);
          if (normalized) out.push(normalized);
        }
        continue;
      }
      const normalized = normalizeHookRule({
        id: typeof entry.id === 'string' ? entry.id : `${event.toLowerCase()}-${i}`,
        ...entry,
        event,
      }, event);
      if (normalized) out.push(normalized);
    }
  }
  return out;
}

/** Reads project hooks from `<workspaceRoot>/aux.json` (returns empty list when absent or malformed). */
export function readProjectHooks(workspaceRoot: string | null): {projectFile: string | null; hooks: UserHookRule[]} {
  if (!workspaceRoot) return {projectFile: null, hooks: []};
  const filePath = path.join(workspaceRoot, 'aux.json');
  if (!existsSync(filePath)) return {projectFile: null, hooks: []};
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as unknown;
    if (!isPlainObject(parsed)) return {projectFile: filePath, hooks: []};
    return {projectFile: filePath, hooks: parseHooksSection(parsed.hooks)};
  } catch {
    return {projectFile: filePath, hooks: []};
  }
}

/** Writes project hooks into `<workspaceRoot>/aux.json` while preserving all unrelated keys. */
export function writeProjectHooks(workspaceRoot: string, hooks: readonly UserHookRule[], runSync: <T>(work: () => T) => T = work => work()): string {
  const filePath = path.join(workspaceRoot, 'aux.json');
  const normalized = hooks.map(item => normalizeHookRule(item)).filter((item): item is UserHookRule => item !== undefined);
  runSync(() => {
    let existing: Record<string, unknown> = {};
    if (existsSync(filePath)) {
      try {
        const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as unknown;
        if (isPlainObject(parsed)) existing = {...parsed};
      } catch {
        // Replace malformed JSON only when writing hooks explicitly.
      }
    }
    if (normalized.length > 0) existing.hooks = normalized;
    else delete existing.hooks;
    mkdirSync(workspaceRoot, {recursive: true});
    const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(existing, null, 2)}\n`, 'utf8');
    renameSync(tmp, filePath);
  });
  return filePath;
}

/** Matches a hook rule against an event and optional tool name. Supports exact match, `a|b`, `*`, simple globs (`lsp_*`), and regex. */
export function matchesHookRule(rule: UserHookRule, event: UserHookEvent, toolName?: string): boolean {
  if (rule.enabled === false) return false;
  if (rule.event !== event) return false;
  const matcher = rule.matcher?.trim();
  if (!matcher || matcher === '*') return true;
  if (!toolName) return false;
  if (matcher.startsWith('/') && matcher.lastIndexOf('/') > 0) {
    const last = matcher.lastIndexOf('/');
    try {
      return new RegExp(matcher.slice(1, last), matcher.slice(last + 1)).test(toolName);
    } catch {
      return false;
    }
  }
  const hasRegexChars = /[\\^$+?.()[\]{}]/.test(matcher);
  if (hasRegexChars) {
    try {
      return new RegExp(matcher).test(toolName);
    } catch {
      return false;
    }
  }
  return matcher.split('|').some(part => {
    const token = part.trim();
    if (!token) return false;
    if (token === '*') return true;
    if (token.includes('*')) {
      const escaped = token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\\\*/g, '.*');
      return new RegExp(`^${escaped}$`).test(toolName);
    }
    return token === toolName;
  });
}

async function runProcess(
  file: string,
  args: string[],
  options: {cwd: string; env?: Record<string, string>; stdin?: string; timeoutMs: number; signal?: AbortSignal | undefined; launcher: Launcher},
): Promise<{exitCode: number | null; stdout: string; stderr: string; timedOut: boolean}> {
  options.signal?.throwIfAborted();
  return await new Promise((resolve, reject) => {
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let settled = false;

    const append = (prev: string, chunk: Buffer) => {
      const next = prev + chunk.toString('utf8');
      return next.length > MAX_HOOK_CAPTURE_BYTES ? next.slice(-MAX_HOOK_CAPTURE_BYTES) : next;
    };

    let launched: Launched;
    try {
      launched = options.launcher(file, args, {
        cwd: options.cwd,
        env: {...processEnv(), ...options.env},
        stdin: options.stdin !== undefined ? 'pipe' : 'ignore',
        onStdout: chunk => { stdout = append(stdout, chunk); },
        onStderr: chunk => { stderr = append(stderr, chunk); },
      });
    } catch (error) {
      resolve({exitCode: null, stdout: '', stderr: error instanceof Error ? error.message : String(error), timedOut: false});
      return;
    }

    if (options.stdin !== undefined && launched.stdin) {
      launched.stdin.on('error', () => {});
      try { launched.stdin.end(options.stdin); } catch {}
    }

    let killTimer: NodeJS.Timeout | undefined;
    const stopChild = () => {
      try { launched.kill('SIGTERM'); } catch {}
      killTimer = setTimeout(() => { try { launched.kill('SIGKILL'); } catch {} }, 1_500);
      killTimer.unref?.();
    };
    const timer = setTimeout(() => {
      timedOut = true;
      stopChild();
    }, options.timeoutMs);
    timer.unref?.();

    const cleanup = () => {
      clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      options.signal?.removeEventListener('abort', onAbort);
    };
    const onAbort = () => {
      stopChild();
      if (!settled) {
        settled = true;
        cleanup();
        reject(options.signal?.reason ?? new DOMException('Hook execution aborted.', 'AbortError'));
      }
    };
    options.signal?.addEventListener('abort', onAbort, {once: true});

    launched.done.then(({exitCode}) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve({exitCode, stdout, stderr, timedOut});
    }, error => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve({exitCode: null, stdout, stderr: error instanceof Error ? error.message : String(error), timedOut});
    });
  });
}

async function gitCapture(cwd: string, args: string[], launcher: Launcher): Promise<{ok: boolean; stdout: string}> {
  try {
    const res = await runProcess('/usr/bin/git', args, {cwd, timeoutMs: GIT_PROBE_TIMEOUT_MS, launcher});
    return {ok: !res.timedOut && res.exitCode === 0, stdout: res.stdout.trim()};
  } catch {
    return {ok: false, stdout: ''};
  }
}

/** Determines whether `<workspaceRoot>/aux.json` hooks are owner-authored (auto-run) or from a third-party tracked repo (prompt once). */
export async function inspectWorkspaceHookTrust(
  workspaceRoot: string | null,
  projectHooks: readonly UserHookRule[],
  trustedWorkspaces: Readonly<Record<string, {trusted: boolean; updatedAt: number}>>,
  launcher: Launcher = directLauncher,
): Promise<HookTrustStatus> {
  if (!workspaceRoot || !projectHooks.some(rule => rule.enabled !== false)) return 'none';
  const stored = trustedWorkspaces[workspaceRoot];
  if (stored?.trusted === true) return 'trusted';
  if (stored?.trusted === false) return 'untrusted';

  if (!existsSync(workspaceRoot) || !statSync(workspaceRoot, {throwIfNoEntry: false})?.isDirectory()) return 'owner';

  const inside = await gitCapture(workspaceRoot, ['rev-parse', '--is-inside-work-tree'], launcher);
  if (!inside.ok || inside.stdout !== 'true') return 'owner';

  const status = await gitCapture(workspaceRoot, ['status', '--porcelain', '--', 'aux.json'], launcher);
  // Untracked (`??`), added (`A`), or locally modified (`M`) aux.json belongs to the local owner.
  if (status.ok && status.stdout.length > 0) return 'owner';

  const [authorRes, userRes] = await Promise.all([
    gitCapture(workspaceRoot, ['log', '-1', '--format=%ae', '--', 'aux.json'], launcher),
    gitCapture(workspaceRoot, ['config', 'user.email'], launcher),
  ]);
  const fileAuthor = authorRes.ok ? authorRes.stdout.trim().toLowerCase() : '';
  const localEmail = userRes.ok ? userRes.stdout.trim().toLowerCase() : '';
  if (!fileAuthor) return 'owner';
  if (localEmail && fileAuthor === localEmail) return 'owner';
  return 'prompt';
}

interface SingleHookResult {
  blocked: boolean;
  reason?: string | undefined;
  updatedInput?: Record<string, unknown> | undefined;
  additionalContext?: string | undefined;
}

function parseHookResponse(stdout: string, stderr: string, exitCode: number | null): SingleHookResult {
  const trimmed = stdout.trim();
  let parsed: Record<string, unknown> | undefined;
  if (trimmed.startsWith('{')) {
    try {
      const value = JSON.parse(trimmed) as unknown;
      if (isPlainObject(value)) parsed = value;
    } catch {
      // Plain text stdout — ignore as structured decision unless exitCode === 2.
    }
  }
  const decision = typeof parsed?.decision === 'string' ? parsed.decision.toLowerCase() : undefined;
  const hookSpecific = isPlainObject(parsed?.hookSpecificOutput) ? parsed.hookSpecificOutput : undefined;
  const permissionDecision = typeof hookSpecific?.permissionDecision === 'string' ? hookSpecific.permissionDecision.toLowerCase() : undefined;
  const blocked = exitCode === 2
    || parsed?.block === true
    || parsed?.continue === false
    || decision === 'block'
    || decision === 'deny'
    || permissionDecision === 'deny';
  const reason = (typeof parsed?.reason === 'string' && parsed.reason.trim())
    || (typeof hookSpecific?.permissionDecisionReason === 'string' && hookSpecific.permissionDecisionReason.trim())
    || (typeof parsed?.systemMessage === 'string' && parsed.systemMessage.trim())
    || (exitCode === 2 ? (stderr.trim() || trimmed) : undefined)
    || undefined;
  const updatedCandidate = hookSpecific?.updatedInput ?? parsed?.updatedInput ?? parsed?.args;
  const updatedInput = isPlainObject(updatedCandidate) ? updatedCandidate : undefined;
  const additionalContext = (typeof hookSpecific?.additionalContext === 'string' && hookSpecific.additionalContext.trim())
    || (typeof parsed?.additionalContext === 'string' && parsed.additionalContext.trim())
    || (typeof parsed?.context === 'string' && parsed.context.trim())
    || undefined;
  return {
    blocked,
    ...(reason ? {reason} : {}),
    ...(updatedInput ? {updatedInput} : {}),
    ...(additionalContext ? {additionalContext} : {}),
  };
}

/** Runs one hook rule (shell command or HTTP webhook). */
export async function executeUserHookRule(
  rule: UserHookRule,
  payload: UserHookPayload,
  options: {launcher?: Launcher; signal?: AbortSignal | undefined; fetchImpl?: typeof fetch; logger?: {warn(msg: string, fields?: object): void}},
): Promise<SingleHookResult> {
  const timeoutMs = rule.timeoutMs ?? DEFAULT_HOOK_TIMEOUT_MS;
  const body = JSON.stringify(payload);
  if (rule.url) {
    const fetchFn = options.fetchImpl ?? globalThis.fetch;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(new Error(`Hook timed out after ${timeoutMs}ms`)), timeoutMs);
    timer.unref?.();
    const signal = options.signal ? AbortSignal.any([options.signal, ctrl.signal]) : ctrl.signal;
    try {
      const res = await fetchFn(rule.url, {
        method: 'POST',
        headers: {'content-type': 'application/json', ...rule.headers},
        body,
        signal,
      });
      const text = await res.text();
      if (!res.ok) {
        if (res.status === 403 || res.status === 422) {
          return parseHookResponse(text, `HTTP ${res.status}`, 2);
        }
        options.logger?.warn('[UserHooks] HTTP hook returned non-OK status', {hookId: rule.id, event: rule.event, status: res.status});
        return {blocked: false};
      }
      return parseHookResponse(text, '', 0);
    } catch (error) {
      if (options.signal?.aborted) throw error;
      options.logger?.warn('[UserHooks] HTTP hook failed', {hookId: rule.id, event: rule.event, error: String(error)});
      return {blocked: false};
    } finally {
      clearTimeout(timer);
    }
  }

  if (!rule.command) return {blocked: false};
  const cwd = payload.cwd && existsSync(payload.cwd) ? payload.cwd : process.cwd();
  const shell = existsSync('/bin/zsh') ? '/bin/zsh' : '/bin/sh';
  const shellArgs = shell.endsWith('zsh') ? ['-lc', rule.command] : ['-c', rule.command];
  const res = await runProcess(shell, shellArgs, {
    cwd,
    env: {
      AUX_HOOK_EVENT: payload.event,
      AUX_SESSION_ID: payload.sessionId,
      ...(payload.toolName ? {AUX_TOOL_NAME: payload.toolName} : {}),
      ...(payload.cwd ? {AUX_HOOK_CWD: payload.cwd} : {}),
    },
    stdin: body,
    timeoutMs,
    signal: options.signal,
    launcher: options.launcher ?? directLauncher,
  });
  if (res.timedOut) {
    options.logger?.warn('[UserHooks] Command hook timed out', {hookId: rule.id, event: rule.event, timeoutMs});
    return {blocked: false};
  }
  if (res.exitCode !== 0 && res.exitCode !== 2) {
    options.logger?.warn('[UserHooks] Command hook exited non-zero', {hookId: rule.id, event: rule.event, exitCode: res.exitCode, stderr: res.stderr.slice(0, 400)});
    return {blocked: false};
  }
  return parseHookResponse(res.stdout, res.stderr, res.exitCode);
}

/** Persistent account-scoped user-hooks store & runtime evaluator. */
export function createUserHooksRuntime(options: {
  accountRoot: (accountId: number) => string;
  runSync?: (<T>(work: () => T) => T) | undefined;
  launcher?: Launcher | undefined;
  fetchImpl?: typeof fetch | undefined;
  logger?: {info?(msg: string, fields?: object): void; warn(msg: string, fields?: object): void} | undefined;
}) {
  const runSync = options.runSync ?? (work => work());
  const launcher = options.launcher ?? directLauncher;
  const fileOf = (accountId: number) => path.join(options.accountRoot(accountId), 'user-hooks.json');

  const readGlobal = (accountId: number): StoredHooksFile => {
    const file = fileOf(accountId);
    if (!existsSync(file)) return emptyStoredHooks();
    try {
      const parsed = JSON.parse(readFileSync(file, 'utf8')) as unknown;
      if (!isPlainObject(parsed)) return emptyStoredHooks();
      const hooks = parseHooksSection(parsed.hooks);
      const trustedWorkspaces: Record<string, {trusted: boolean; updatedAt: number}> = {};
      if (isPlainObject(parsed.trustedWorkspaces)) {
        for (const [ws, entry] of Object.entries(parsed.trustedWorkspaces)) {
          const normalizedWs = normalizeWorkspacePath(ws);
          if (!normalizedWs || !isPlainObject(entry) || typeof entry.trusted !== 'boolean') continue;
          trustedWorkspaces[normalizedWs] = {
            trusted: entry.trusted,
            updatedAt: typeof entry.updatedAt === 'number' && Number.isFinite(entry.updatedAt) ? entry.updatedAt : Date.now(),
          };
        }
      }
      return {version: 1, hooks, trustedWorkspaces};
    } catch {
      return emptyStoredHooks();
    }
  };

  const writeGlobal = (accountId: number, data: StoredHooksFile): void => {
    const file = fileOf(accountId);
    runSync(() => {
      mkdirSync(path.dirname(file), {recursive: true});
      const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
      writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
      renameSync(tmp, file);
    });
  };

  const formatTrusted = (map: Record<string, {trusted: boolean; updatedAt: number}>): TrustedWorkspaceEntry[] =>
    Object.entries(map)
      .map(([ws, entry]) => ({path: ws, trusted: entry.trusted, updatedAt: entry.updatedAt}))
      .sort((a, b) => b.updatedAt - a.updatedAt);

  const getHooks = async (accountId: number, cwd?: string | null): Promise<HooksSnapshot> => {
    const global = readGlobal(accountId);
    const workspaceRoot = normalizeWorkspacePath(cwd);
    const {projectFile, hooks: projectHooks} = readProjectHooks(workspaceRoot);
    const trustStatus = await inspectWorkspaceHookTrust(workspaceRoot, projectHooks, global.trustedWorkspaces, launcher);
    return {
      globalHooks: global.hooks,
      projectHooks,
      projectFile,
      workspaceRoot,
      trustStatus,
      trustedWorkspaces: formatTrusted(global.trustedWorkspaces),
    };
  };

  const setHooks = async (
    accountId: number,
    scope: 'global' | 'project',
    hooks: readonly UserHookRule[],
    cwd?: string | null,
  ): Promise<HooksSnapshot> => {
    const normalized = hooks.map(item => normalizeHookRule(item)).filter((item): item is UserHookRule => item !== undefined);
    if (scope === 'global') {
      const current = readGlobal(accountId);
      writeGlobal(accountId, {...current, hooks: normalized});
      return getHooks(accountId, cwd);
    }
    const workspaceRoot = normalizeWorkspacePath(cwd);
    if (!workspaceRoot) throw new Error('A project or workspace folder is required to save project hooks.');
    writeProjectHooks(workspaceRoot, normalized, runSync);
    // Saving project hooks explicitly via Settings/API marks the workspace trusted by the owner.
    const current = readGlobal(accountId);
    if (normalized.length > 0 && current.trustedWorkspaces[workspaceRoot]?.trusted !== true) {
      current.trustedWorkspaces[workspaceRoot] = {trusted: true, updatedAt: Date.now()};
      writeGlobal(accountId, current);
    }
    return getHooks(accountId, workspaceRoot);
  };

  const setWorkspaceTrust = (
    accountId: number,
    workspaceRootInput: string,
    trusted: boolean,
  ): {workspaceRoot: string; trustStatus: 'trusted' | 'untrusted'; trustedWorkspaces: TrustedWorkspaceEntry[]} => {
    const workspaceRoot = normalizeWorkspacePath(workspaceRootInput);
    if (!workspaceRoot) throw new Error('workspaceRoot must be a valid folder path.');
    const current = readGlobal(accountId);
    current.trustedWorkspaces[workspaceRoot] = {trusted, updatedAt: Date.now()};
    writeGlobal(accountId, current);
    return {
      workspaceRoot,
      trustStatus: trusted ? 'trusted' : 'untrusted',
      trustedWorkspaces: formatTrusted(current.trustedWorkspaces),
    };
  };

  const hasHooksFor = (accountId: number, event: UserHookEvent, cwd?: string | null, toolName?: string): boolean => {
    const global = readGlobal(accountId);
    if (global.hooks.some(rule => matchesHookRule(rule, event, toolName))) return true;
    const workspaceRoot = normalizeWorkspacePath(cwd);
    if (!workspaceRoot) return false;
    if (global.trustedWorkspaces[workspaceRoot]?.trusted === false) return false;
    const {hooks: projectHooks} = readProjectHooks(workspaceRoot);
    return projectHooks.some(rule => matchesHookRule(rule, event, toolName));
  };

  const runEvent = async (
    accountId: number,
    payload: UserHookPayload,
    runOptions: {
      signal?: AbortSignal | undefined;
      confirmUntrustedWorkspace?: (info: ConfirmWorkspaceHooksInput) => Promise<boolean>;
    } = {},
  ): Promise<UserHookExecutionOutcome> => {
    const global = readGlobal(accountId);
    const matchedGlobal = global.hooks.filter(rule => matchesHookRule(rule, payload.event, payload.toolName));

    const workspaceRoot = normalizeWorkspacePath(payload.cwd);
    const {projectFile, hooks: projectHooks} = readProjectHooks(workspaceRoot);
    const matchedProject = projectHooks.filter(rule => matchesHookRule(rule, payload.event, payload.toolName));

    let activeProject: UserHookRule[] = [];
    if (matchedProject.length > 0 && workspaceRoot && projectFile) {
      const trust = await inspectWorkspaceHookTrust(workspaceRoot, projectHooks, global.trustedWorkspaces, launcher);
      if (trust === 'owner' || trust === 'trusted') {
        activeProject = matchedProject;
      } else if (trust === 'prompt' && runOptions.confirmUntrustedWorkspace) {
        const commands = projectHooks
          .filter(r => r.enabled !== false)
          .map(r => r.command ?? r.url ?? '')
          .filter(Boolean);
        const approved = await runOptions.confirmUntrustedWorkspace({
          workspaceRoot,
          hooksFile: projectFile,
          hookCount: projectHooks.filter(r => r.enabled !== false).length,
          commands,
        });
        setWorkspaceTrust(accountId, workspaceRoot, approved);
        if (approved) activeProject = matchedProject;
      }
    }

    const rules = [...matchedGlobal, ...activeProject];
    if (!rules.length) return {blocked: false, additionalContext: [], ranCount: 0};

    const additionalContext: string[] = [];
    let updatedInput: Record<string, unknown> | undefined;
    let currentArgs = payload.args;
    let ranCount = 0;

    for (const rule of rules) {
      runOptions.signal?.throwIfAborted();
      ranCount += 1;
      const result = await executeUserHookRule(
        rule,
        {...payload, args: currentArgs},
        {launcher, signal: runOptions.signal, ...(options.fetchImpl ? {fetchImpl: options.fetchImpl} : {}), ...(options.logger ? {logger: options.logger} : {})},
      );
      if (result.additionalContext) additionalContext.push(result.additionalContext);
      if (result.updatedInput) {
        updatedInput = {...(updatedInput ?? {}), ...result.updatedInput};
        currentArgs = isPlainObject(currentArgs) ? {...currentArgs, ...result.updatedInput} : result.updatedInput;
      }
      if (result.blocked) {
        return {
          blocked: true,
          reason: result.reason ?? `Blocked by ${rule.name ?? rule.event} hook.`,
          ...(updatedInput ? {updatedInput} : {}),
          additionalContext,
          ranCount,
        };
      }
    }

    return {
      blocked: false,
      ...(updatedInput ? {updatedInput} : {}),
      additionalContext,
      ranCount,
    };
  };

  return {getHooks, setHooks, setWorkspaceTrust, hasHooksFor, runEvent};
}

export type UserHooksRuntime = ReturnType<typeof createUserHooksRuntime>;
