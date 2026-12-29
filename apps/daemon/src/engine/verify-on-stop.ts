// Opt-in Verify-on-Stop evidence ledger: before ending a coding turn, runs configured or auto-detected
// verification commands (typecheck, test, build, lint) and records a structured `verify-evidence` row folded
// inside the existing "Worked for…" drawer (zero UI and zero overhead when disabled).
import {existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import {directLauncher, processEnv, type Launched, type Launcher, type LaunchOptions} from '../direct-launcher.ts';

export const DEFAULT_VERIFY_TIMEOUT_MS = 120_000;
export const MAX_VERIFY_TIMEOUT_MS = 900_000;
const MAX_CAPTURE_BYTES = 24 * 1024;
const MAX_SUMMARY_CHARS = 240;

export interface VerifyOnStopConfig {
  enabled: boolean;
  commands?: string[];
  autoDetect?: boolean;
  timeoutMs?: number;
  runOnReadOnly?: boolean;
}

export interface VerifyCheckEvidence {
  command: string;
  exitCode: number | null;
  durationMs: number;
  passed: boolean;
  summary: string;
  timedOut?: boolean;
}

export interface VerifyEvidenceRow {
  role: 'verify-evidence';
  turnId: string;
  timestamp: number;
  passed: boolean;
  durationMs: number;
  cwd: string;
  checks: VerifyCheckEvidence[];
}

interface StoredVerifyFile {
  version: 1;
  projects: Record<string, VerifyOnStopConfig>;
  chats: Record<string, VerifyOnStopConfig>;
}

const emptyStore = (): StoredVerifyFile => ({version: 1, projects: {}, chats: {}});

export function normalizeVerifyConfig(raw: Partial<VerifyOnStopConfig> | undefined | null): VerifyOnStopConfig {
  const enabled = raw?.enabled === true;
  const commands = Array.isArray(raw?.commands)
    ? raw.commands.map(cmd => String(cmd).trim()).filter(Boolean).slice(0, 12)
    : undefined;
  const timeoutMs = typeof raw?.timeoutMs === 'number' && Number.isFinite(raw.timeoutMs)
    ? Math.max(5_000, Math.min(MAX_VERIFY_TIMEOUT_MS, Math.round(raw.timeoutMs)))
    : DEFAULT_VERIFY_TIMEOUT_MS;
  return {
    enabled,
    ...(commands && commands.length ? {commands} : {}),
    autoDetect: raw?.autoDetect !== false,
    timeoutMs,
    ...(raw?.runOnReadOnly === true ? {runOnReadOnly: true} : {}),
  };
}

export interface VerifyOnStopWireReply {
  enabled: boolean;
  source: 'chat' | 'project' | 'off';
  commands: string[];
  detectedCommands: string[];
  timeoutMs: number;
  effective: VerifyOnStopConfig;
  chat?: VerifyOnStopConfig | undefined;
  project?: VerifyOnStopConfig | undefined;
}

export interface VerifyOnStopLooseConfig {
  enabled: boolean;
  commands?: string[] | undefined;
  autoDetect?: boolean | undefined;
  timeoutMs?: number | undefined;
  runOnReadOnly?: boolean | undefined;
}

/** Formats a Verify-on-Stop lookup with both the flat `#105` iOS/CLI fields and nested desktop fields. */
export function formatVerifyOnStopReply(result: {
  effective: VerifyOnStopConfig;
  chat?: VerifyOnStopConfig | undefined;
  project?: VerifyOnStopConfig | undefined;
  detectedCommands: string[];
}): VerifyOnStopWireReply {
  const source: 'chat' | 'project' | 'off' = result.chat
    ? 'chat'
    : result.project
      ? 'project'
      : 'off';
  return {
    ...result,
    enabled: result.effective.enabled,
    source,
    commands: result.effective.commands ?? [],
    timeoutMs: result.effective.timeoutMs ?? DEFAULT_VERIFY_TIMEOUT_MS,
  };
}

/** Normalizes both flat `#105` `{enabled, commands?, ...}` and nested `{config}` inputs for `sessions.setVerifyOnStop`. */
export function normalizeVerifyOnStopInput(input: {
  config?: VerifyOnStopLooseConfig | null | undefined;
  enabled?: boolean | undefined;
  commands?: string[] | undefined;
  autoDetect?: boolean | undefined;
  timeoutMs?: number | undefined;
  runOnReadOnly?: boolean | undefined;
}): {ok: true; config: VerifyOnStopConfig | null} | {ok: false; message: string} {
  if (input.config !== undefined) {
    if (input.config === null) return {ok: true, config: null};
    return {
      ok: true,
      config: {
        enabled: input.config.enabled,
        ...(input.config.commands !== undefined ? {commands: input.config.commands} : {}),
        ...(input.config.autoDetect !== undefined ? {autoDetect: input.config.autoDetect} : {}),
        ...(input.config.timeoutMs !== undefined ? {timeoutMs: input.config.timeoutMs} : {}),
        ...(input.config.runOnReadOnly !== undefined ? {runOnReadOnly: input.config.runOnReadOnly} : {}),
      },
    };
  }
  if (input.enabled !== undefined) {
    return {
      ok: true,
      config: {
        enabled: input.enabled,
        ...(input.commands !== undefined ? {commands: input.commands} : {}),
        ...(input.autoDetect !== undefined ? {autoDetect: input.autoDetect} : {}),
        ...(input.timeoutMs !== undefined ? {timeoutMs: input.timeoutMs} : {}),
        ...(input.runOnReadOnly !== undefined ? {runOnReadOnly: input.runOnReadOnly} : {}),
      },
    };
  }
  return {ok: false, message: 'Provide either enabled or config.'};
}

export interface VerifyOnStopStore {
  getConfig(accountId: number, scope: {sessionId?: string | undefined; projectId?: string | undefined; cwd?: string | undefined}): {
    effective: VerifyOnStopConfig;
    chat?: VerifyOnStopConfig | undefined;
    project?: VerifyOnStopConfig | undefined;
    detectedCommands: string[];
  };
  setConfig(accountId: number, scope: {sessionId?: string | undefined; projectId?: string | undefined}, config: Partial<VerifyOnStopConfig> | null): VerifyOnStopConfig;
}

export function createVerifyOnStopStore(accountRoot: (accountId: number) => string): VerifyOnStopStore {
  const filePath = (accountId: number) => path.join(accountRoot(accountId), 'verify-on-stop.json');

  const readStore = (accountId: number): StoredVerifyFile => {
    const file = filePath(accountId);
    if (!existsSync(file)) return emptyStore();
    try {
      const parsed = JSON.parse(readFileSync(file, 'utf8')) as Partial<StoredVerifyFile>;
      return {
        version: 1,
        projects: parsed?.projects && typeof parsed.projects === 'object' ? parsed.projects : {},
        chats: parsed?.chats && typeof parsed.chats === 'object' ? parsed.chats : {},
      };
    } catch {
      return emptyStore();
    }
  };

  const writeStore = (accountId: number, data: StoredVerifyFile) => {
    const file = filePath(accountId);
    mkdirSync(path.dirname(file), {recursive: true});
    const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
    writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', {encoding: 'utf8', mode: 0o600});
    renameSync(tmp, file);
  };

  return {
    getConfig(accountId, {sessionId, projectId, cwd}) {
      const data = readStore(accountId);
      const chat = sessionId && data.chats[sessionId] ? normalizeVerifyConfig(data.chats[sessionId]) : undefined;
      const project = projectId && data.projects[projectId] ? normalizeVerifyConfig(data.projects[projectId]) : undefined;
      const effective = chat ?? project ?? normalizeVerifyConfig({enabled: false});
      const detectedCommands = cwd ? detectVerificationCommands(cwd) : [];
      return {effective, chat, project, detectedCommands};
    },
    setConfig(accountId, {sessionId, projectId}, config) {
      const data = readStore(accountId);
      const normalized = config ? normalizeVerifyConfig(config) : undefined;
      if (sessionId) {
        if (normalized) data.chats[sessionId] = normalized;
        else delete data.chats[sessionId];
      } else if (projectId) {
        if (normalized) data.projects[projectId] = normalized;
        else delete data.projects[projectId];
      }
      writeStore(accountId, data);
      return normalized ?? normalizeVerifyConfig({enabled: false});
    },
  };
}

/** The files at a folder's top that name its checks, and package.json's text when it has one. */
export interface VerifyMarkers {isDirectory: boolean; files: ReadonlySet<string>; packageJson?: string | undefined}
export const VERIFY_MARKER_FILES = ['package.json', 'pnpm-lock.yaml', 'bun.lock', 'bun.lockb', 'yarn.lock', 'Cargo.toml', 'go.mod', 'Package.swift', 'pyproject.toml', 'pytest.ini'] as const;

/** A folder whose checks are found and run somewhere other than this Mac: an SSH Project's, on its host
 * (`hostVerifyPlace`). The commands and their outcome are the same as here. */
export interface VerifyPlace {
  markers(): Promise<VerifyMarkers>;
  run(command: string, options: {timeoutMs?: number; signal?: AbortSignal}): Promise<VerifyCheckEvidence>;
}

/** Auto-detects clean, non-interactive verification commands (typecheck, test, build, lint) from standard project manifests. */
export function detectVerificationCommands(cwd: string): string[] {
  if (!cwd || !existsSync(cwd)) return [];
  try {
    if (!statSync(cwd).isDirectory()) return [];
  } catch {
    return [];
  }
  const files = new Set(VERIFY_MARKER_FILES.filter(name => existsSync(path.join(cwd, name))));
  let packageJson: string | undefined;
  try { packageJson = files.has('package.json') ? readFileSync(path.join(cwd, 'package.json'), 'utf8') : undefined; } catch {}
  return commandsFromMarkers({isDirectory: true, files, packageJson});
}

/** The checks a folder's manifests name (`detectVerificationCommands`), wherever the folder is. */
export function commandsFromMarkers({isDirectory, files, packageJson}: VerifyMarkers): string[] {
  if (!isDirectory) return [];
  const detected: string[] = [];
  let lint: string | undefined;
  if (files.has('package.json') && packageJson !== undefined) {
    try {
      const pkg = JSON.parse(packageJson) as {scripts?: Record<string, string>};
      const scripts = pkg?.scripts && typeof pkg.scripts === 'object' ? pkg.scripts : {};
      const runner = files.has('pnpm-lock.yaml') ? 'pnpm'
        : (files.has('bun.lock') || files.has('bun.lockb')) ? 'bun'
          : files.has('yarn.lock') ? 'yarn'
            : 'npm';
      const runScript = (name: string) => (runner === 'npm' ? `npm run ${name}` : `${runner} run ${name}`);
      const isUsable = (body: string | undefined) => typeof body === 'string' && !!body.trim()
        && !/no test specified/i.test(body)
        && !/(?:^|\s)--watch(?:All)?(?:=(?:true|1))?(?:\s|$)|\bvitest\s*$/i.test(body.trim());

      for (const name of ['typecheck', 'type-check', 'check']) {
        if (isUsable(scripts[name])) {
          detected.push(runScript(name));
          break;
        }
      }
      if (isUsable(scripts.test)) {
        detected.push(runner === 'npm' ? 'npm test' : `${runner} test`);
      }
      if (detected.length === 0 && isUsable(scripts.build)) {
        detected.push(runScript('build'));
      }
      if (isUsable(scripts.lint)) lint = runScript('lint');
    } catch {
      // Malformed package.json: fall through to other project markers.
    }
  }

  // A package.json may provide only linting for a project built and tested by another toolchain.
  if (!detected.length) {
    if (files.has('Cargo.toml')) detected.push('cargo check --quiet', 'cargo test --quiet');
    else if (files.has('go.mod')) detected.push('go test ./...');
    else if (files.has('Package.swift')) detected.push('swift test');
    else if (files.has('pyproject.toml') || files.has('pytest.ini')) detected.push('pytest -q');
  }
  if (lint) detected.push(lint);
  return detected;
}

/** Extracts a single compact human-readable summary line from stdout/stderr. */
export function summarizeCheckOutput(stdout: string, stderr: string, exitCode: number | null, timedOut: boolean): string {
  if (timedOut) return 'Timed out before finishing.';
  const combined = `${stdout}\n${stderr}`.replace(/\x1b\[[0-9;]*m/g, '');
  const lines = combined.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  if (!lines.length) return exitCode === 0 ? 'Passed.' : `Exited with code ${exitCode ?? 'unknown'}.`;

  if (exitCode === 0) {
    // Prefer a concise test/check tally line from the end of output if present.
    const summaryLine = [...lines].reverse().find(line =>
      /\b(pass|passed|ok|succeeded|0 errors?|done in|tests?\s+\d+)/i.test(line) && line.length <= MAX_SUMMARY_CHARS,
    ) ?? lines[lines.length - 1]!;
    return summaryLine.slice(0, MAX_SUMMARY_CHARS);
  }

  // On failure, surface the most informative error/failure line first.
  const errLine = lines.find(line =>
    /\b(error|failed|fail|assertionerror|ts\d{4}|exception|✖|✗)\b/i.test(line),
  ) ?? lines[lines.length - 1]!;
  return errLine.slice(0, MAX_SUMMARY_CHARS);
}

/** True when a turn's messages reflect coding/file/shell work worth verifying. */
export function turnDidCodingWork(messages: readonly Record<string, unknown>[]): boolean {
  const CODING_TOOLS = new Set(['edit', 'write', 'edit_file', 'write_file', 'bash', 'bash_interact', 'patch', 'apply_patch', 'multi_edit', 'notebook_edit', 'code_edit']);
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i];
    if (!msg) continue;
    if (msg.role === 'user') break; // Stop at the beginning of this turn.
    if (msg.role === 'toolResult' && typeof msg.toolName === 'string' && CODING_TOOLS.has(msg.toolName)) return true;
    if (msg.role === 'assistant' && Array.isArray(msg.content)) {
      for (const part of msg.content as {type?: string; name?: string}[]) {
        if (part?.type === 'toolCall' && typeof part.name === 'string' && CODING_TOOLS.has(part.name)) return true;
      }
    }
  }
  return false;
}

export async function runVerifyCommand(
  command: string,
  cwd: string,
  {timeoutMs = DEFAULT_VERIFY_TIMEOUT_MS, signal, launcher = directLauncher, start}: {timeoutMs?: number; signal?: AbortSignal; launcher?: Launcher;
    /** Starts the command somewhere other than this Mac (`hostVerifyPlace`), in place of `launcher`. */
    start?: (output: Pick<LaunchOptions, 'onStdout' | 'onStderr'>) => Launched} = {},
): Promise<VerifyCheckEvidence> {
  const startedAt = Date.now();
  signal?.throwIfAborted();
  const shell = existsSync('/bin/zsh') ? '/bin/zsh' : '/bin/sh';
  const shellArgs = shell.endsWith('zsh') ? ['-lc', command] : ['-c', command];

  return await new Promise<VerifyCheckEvidence>((resolve, reject) => {
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let settled = false;

    const appendTail = (prev: string, chunk: Buffer): string => {
      const combined = prev + chunk.toString('utf8');
      return combined.length > MAX_CAPTURE_BYTES ? combined.slice(-MAX_CAPTURE_BYTES) : combined;
    };

    let launched: Launched;
    try {
      const output = {
        onStdout: (chunk: Buffer) => { stdout = appendTail(stdout, chunk); },
        onStderr: (chunk: Buffer) => { stderr = appendTail(stderr, chunk); },
      };
      launched = start ? start(output) : launcher(shell, shellArgs, {cwd, env: {...processEnv(), CI: process.env.CI ?? 'true', FORCE_COLOR: '0'}, ...output});
    } catch (err) {
      resolve({
        command,
        exitCode: null,
        durationMs: Math.max(0, Date.now() - startedAt),
        passed: false,
        summary: (err instanceof Error ? err.message : String(err)).slice(0, MAX_SUMMARY_CHARS),
      });
      return;
    }

    let killTimer: NodeJS.Timeout | undefined;
    const stopChild = () => {
      if (killTimer) return;
      try { launched.kill('SIGTERM'); } catch {}
      killTimer = setTimeout(() => { try { launched.kill('SIGKILL'); } catch {} }, 2_000);
      killTimer.unref?.();
    };

    const timer = setTimeout(() => {
      timedOut = true;
      stopChild();
    }, timeoutMs);
    timer.unref?.();

    const onAbort = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      // Release the turn now. Only the command's actual exit cancels escalation.
      stopChild();
      reject(signal?.reason ?? new DOMException('Verification aborted.', 'AbortError'));
    };
    if (signal?.aborted) onAbort();
    else signal?.addEventListener('abort', onAbort, {once: true});

    const cleanup = () => {
      clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      signal?.removeEventListener('abort', onAbort);
    };

    launched.done.then(({exitCode}) => {
      cleanup();
      if (settled) return;
      settled = true;
      const durationMs = Math.max(0, Date.now() - startedAt);
      const passed = !timedOut && exitCode === 0;
      resolve({
        command,
        exitCode,
        durationMs,
        passed,
        summary: summarizeCheckOutput(stdout, stderr, exitCode, timedOut),
        ...(timedOut ? {timedOut: true} : {}),
      });
    }, (err: unknown) => {
      cleanup();
      if (settled) return;
      settled = true;
      resolve({
        command,
        exitCode: null,
        durationMs: Math.max(0, Date.now() - startedAt),
        passed: false,
        summary: (err instanceof Error ? err.message : String(err)).slice(0, MAX_SUMMARY_CHARS),
      });
    });
  });
}

export async function runVerifyOnStop(options: {
  turnId: string;
  cwd: string;
  config: VerifyOnStopConfig;
  signal?: AbortSignal;
  launcher?: Launcher;
  runCommand?: typeof runVerifyCommand;
  /** Where `cwd` is when it isn't on this Mac (an SSH Project's folder on its host): its checks are found and run there. */
  place?: VerifyPlace | undefined;
}): Promise<VerifyEvidenceRow | undefined> {
  const {turnId, cwd, config, signal, launcher, runCommand = runVerifyCommand, place} = options;
  if (!config.enabled || !cwd || (!place && !existsSync(cwd))) return undefined;
  const commands = config.commands?.length
    ? config.commands
    : config.autoDetect !== false ? place ? commandsFromMarkers(await place.markers()) : detectVerificationCommands(cwd) : [];
  if (!commands.length) return undefined;

  const startedAt = Date.now();
  const checks: VerifyCheckEvidence[] = [];
  for (const command of commands) {
    signal?.throwIfAborted();
    const timing = {timeoutMs: config.timeoutMs ?? DEFAULT_VERIFY_TIMEOUT_MS, ...(signal ? {signal} : {})};
    const result = place ? await place.run(command, timing) : await runCommand(command, cwd, {...timing, ...(launcher ? {launcher} : {})});
    checks.push(result);
  }
  const durationMs = Math.max(0, Date.now() - startedAt);
  const passed = checks.every(check => check.passed);
  return {
    role: 'verify-evidence',
    turnId,
    timestamp: Date.now(),
    passed,
    durationMs,
    cwd,
    checks,
  };
}
