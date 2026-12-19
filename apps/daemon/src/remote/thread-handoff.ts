// Continue Thread on Another Machine (ThreadHandoff):
// Bundles a live thread's conversation history + git bundle + uncommitted diff + untracked files
// (strictly <= 50 MiB), enforces strict path-traversal and symlink safety on unpack, transfers over
// Aux's sealed Remote Control channel or multiplexed SSH, and supports full transactional + explicit
// undo rollback on both sender and receiver.
import {createHash, randomUUID} from 'node:crypto';
import {
  existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync,
} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {supervisedProcesses} from '../code/processes.ts';
import {FileJsonStoreBackend} from '../data/json-file.ts';
import {findProgram, programEnv, programLauncher} from '../launch.ts';
import type {SshHostProfile, SshRuntime} from '../ssh/index.ts';
import {expandRemoteHome, shellQuote, validateRemotePath} from '../ssh/index.ts';

export const MAX_HANDOFF_BUNDLE_BYTES = 50 * 1024 * 1024; // 50 MiB
export const HANDOFF_CHUNK_RAW_BYTES = 2 * 1024 * 1024; // 2 MiB UTF-8 chunk (<8 MiB sealed wire frame cap)
export const HANDOFF_FORMAT_VERSION = 1 as const;

export interface HandoffBundleChunk {
  handoffId: string;
  index: number;
  total: number;
  data: string;
  totalBytes: number;
  sha256: string;
}

export interface HandoffUntrackedFile {
  path: string;
  mode: number;
  size: number;
  sha256: string;
  contentBase64: string;
}

export interface HandoffGitPayload {
  branch: string | null;
  head: string;
  remoteUrl?: string;
  /** Base64-encoded `git bundle` containing HEAD (and local commits). */
  bundleBase64?: string;
  bundleSha256?: string;
  /** Unified binary diff (`git diff --binary HEAD`) of staged + unstaged edits. */
  patch?: string;
  /** Untracked non-ignored regular files (never symlinks). */
  untrackedFiles: HandoffUntrackedFile[];
}

export interface ThreadHandoffBundle {
  version: typeof HANDOFF_FORMAT_VERSION;
  handoffId: string;
  createdAt: string;
  sourceMachine: string;
  session: {
    id: string;
    title?: string | null;
    projectId?: string | null;
    harnessId?: string;
    systemPrompt?: string;
    model?: unknown;
    permissionMode?: string;
    cwd?: string;
    runtimeConfig?: Record<string, unknown>;
  };
  messages: unknown[];
  git?: HandoffGitPayload;
  totalBytes: number;
  integritySha256: string;
}

export interface HandoffPreparedSummary {
  sessionId: string;
  title: string;
  messageCount: number;
  hasGitRepo: boolean;
  branch?: string | null;
  head?: string | null;
  dirtyCount: number;
  untrackedCount: number;
  estimatedBytes: number;
  maxBytes: number;
  withinLimit: boolean;
}

export interface HandoffTarget {
  id: string;
  kind: 'paired-host' | 'ssh';
  name: string;
  detail?: string;
  available: boolean;
  route?: 'lan' | 'tailscale' | 'relay' | 'ssh';
}

export interface HandoffReceipt {
  handoffId: string;
  role: 'sender' | 'receiver';
  status: 'active' | 'rolled_back' | 'failed';
  createdAt: string;
  rolledBackAt?: string;
  sessionId: string;
  targetKind?: 'paired-host' | 'ssh';
  targetId?: string;
  targetName?: string;
  remoteSessionId?: string;
  remotePath?: string;
  bytesTransferred?: number;
  /** Sender snapshot for restoring local session state on undo. */
  senderSnapshot?: {
    title?: string | null;
    archivedAt?: string | null;
    runtimeConfig?: Record<string, unknown>;
  };
  /** Receiver snapshot for restoring working tree, git refs, and sessions on undo. */
  receiverSnapshot?: {
    targetCwd?: string;
    createdWorkspaceDir?: boolean;
    wasGitRepo?: boolean;
    preHead?: string | null;
    preBranch?: string | null;
    createdBranch?: string | null;
    createdRef?: string | null;
    preDirtyPatchPath?: string;
    createdFiles: string[];
    overwrittenBackups: {relativePath: string; backupPath: string}[];
    backupDir?: string;
  };
}

export interface HandoffSessionLike {
  id: string;
  title?: string | null;
  projectId?: string | null;
  harnessId?: string;
  systemPrompt?: string;
  model?: unknown;
  permissionMode?: string;
  cwd?: string;
  archivedAt?: Date | string | null;
  runtimeConfig?: Record<string, unknown>;
}

export interface HandoffSessionStore {
  get(accountId: number, sessionId: string): HandoffSessionLike | undefined;
  listAllMessages(accountId: number, sessionId: string): Promise<unknown[]>;
  insert(accountId: number, fields: Record<string, unknown>): HandoffSessionLike;
  appendMessage(accountId: number, sessionId: string, message: unknown): unknown;
  update(accountId: number, sessionId: string, changes: Record<string, unknown>): void;
  archive?(accountId: number, sessionId: string): void;
  unarchive?(accountId: number, sessionId: string): unknown;
  remove(accountId: number, sessionId: string): unknown;
}

export interface PairedHostTransport {
  listTargets(accountId: number): Promise<HandoffTarget[]> | HandoffTarget[];
  sendBundle(accountId: number, hostId: string, bundle: ThreadHandoffBundle, options?: {remotePath?: string}): Promise<{handoffId: string; sessionId: string; cwd?: string}>;
  rollbackRemote(accountId: number, hostId: string, handoffId: string): Promise<{rolledBack: boolean}>;
}

export interface ThreadHandoffDeps {
  accountRoot(accountId: number): string;
  accountTaskRoot(accountId: number): string;
  sessions: HandoffSessionStore;
  machineName(): string;
  ssh?: SshRuntime;
  pairedHosts?: PairedHostTransport;
  write?: <R>(work: () => R) => R;
  logger?: {info?(message: string, fields?: Record<string, unknown>): void; warn?(message: string, fields?: Record<string, unknown>): void};
}

interface HandoffStoreFile {
  version: 1;
  receipts: Record<string, HandoffReceipt>;
}

const CONTROL_CHARS = /[\x00-\x1f\x7f]/;
const WINDOWS_DRIVE = /^[A-Za-z]:/;
const GIT_SAFE_ENV = {
  GIT_TERMINAL_PROMPT: '0',
  GIT_OPTIONAL_LOCKS: '0',
  GIT_ALLOW_PROTOCOL: 'file',
  GIT_NO_LAZY_FETCH: '1',
  GIT_CONFIG_COUNT: '3',
  GIT_CONFIG_KEY_0: 'core.hooksPath',
  GIT_CONFIG_VALUE_0: '/dev/null',
  GIT_CONFIG_KEY_1: 'core.fsmonitor',
  GIT_CONFIG_VALUE_1: 'false',
  GIT_CONFIG_KEY_2: 'core.symlinks',
  GIT_CONFIG_VALUE_2: 'false',
};

/** git, found on the login PATH and run through the daemon's launcher (launch.ts): inside Aux the daemon may not start it
 * itself. Output past `maxBuffer` fails the command rather than cut a patch short. */
async function runGit(cwd: string, args: string[], options: {input?: string; maxBuffer?: number} = {}): Promise<{code: number; stdout: string; stderr: string}> {
  const env = await programEnv(), git = findProgram('git', env.PATH ?? '');
  if (!git) return {code: 127, stdout: '', stderr: 'git isn’t installed on this Mac.'};
  const result = await supervisedProcesses(await programLauncher()).capture(git, args, {cwd, env: {...env, ...GIT_SAFE_ENV},
    maxBytes: options.maxBuffer ?? MAX_HANDOFF_BUNDLE_BYTES + 4 * 1024 * 1024, ...options.input !== undefined ? {input: options.input} : {}});
  if (result.truncated) return {code: 1, stdout: '', stderr: `git ${args[0]} printed more than a handoff can carry.`};
  return {code: result.exitCode === 0 && !result.error ? 0 : result.exitCode > 0 ? result.exitCode : 1, stdout: result.stdout, stderr: result.stderr || result.error?.message || ''};
}

function sha256Hex(data: Buffer | string): string {
  return createHash('sha256').update(data).digest('hex');
}

/** Validates a relative path inside a handoff bundle against traversal, absolute paths, and `.git` writes. */
export function validateHandoffRelativePath(rawPath: string): string {
  if (typeof rawPath !== 'string' || !rawPath || rawPath.length > 4096) {
    throw new Error('Handoff bundle contains an empty or oversized path.');
  }
  if (CONTROL_CHARS.test(rawPath) || rawPath.includes('\\') || rawPath.startsWith('/') || WINDOWS_DRIVE.test(rawPath)) {
    throw new Error(`Refusing unsafe handoff path: ${rawPath}`);
  }
  const segments = rawPath.split('/');
  for (const segment of segments) {
    if (!segment || segment === '.' || segment === '..' || segment.toLowerCase() === '.git') {
      throw new Error(`Refusing unsafe handoff path: ${rawPath}`);
    }
  }
  return segments.join('/');
}

/** Validates a git branch name before passing it to `git checkout -B`. */
export function validateGitBranchName(branch: string): string {
  if (typeof branch !== 'string' || !branch || Buffer.byteLength(branch, 'utf8') > 255) {
    throw new Error('Invalid git branch name in handoff bundle.');
  }
  if (
    CONTROL_CHARS.test(branch)
    || branch.startsWith('-')
    || branch.startsWith('.')
    || branch.startsWith('/')
    || branch.endsWith('/')
    || branch.endsWith('.')
    || branch.endsWith('.lock')
    || branch.includes('..')
    || branch.includes('@{')
    || branch.includes('//')
    || branch.includes('\\')
    || /[\s~^:?*[]/.test(branch)
    || branch.split('/').some(seg => !seg || seg.startsWith('.') || seg.endsWith('.lock'))
  ) {
    throw new Error(`Refusing unsafe git branch name in handoff bundle: ${branch}`);
  }
  return branch;
}

/** Decodes a Git header path (unquoted or C-quoted `"..."`), rejecting malformed quoting or control bytes. */
function unquoteGitPath(raw: string): string {
  const trimmed = raw.trimEnd();
  if (!trimmed) throw new Error('Empty path in handoff git patch.');
  if (!trimmed.startsWith('"')) {
    if (trimmed.includes('"')) throw new Error(`Refusing malformed quoted path in handoff patch: ${trimmed}`);
    return trimmed;
  }
  if (trimmed.length < 2 || !trimmed.endsWith('"')) {
    throw new Error(`Refusing malformed quoted path in handoff patch: ${trimmed}`);
  }
  const bytes: number[] = [];
  for (let i = 1; i < trimmed.length - 1; i++) {
    const ch = trimmed[i]!;
    if (ch !== '\\') {
      const encoded = Buffer.from(ch, 'utf8');
      for (const b of encoded) bytes.push(b);
      continue;
    }
    i += 1;
    if (i >= trimmed.length - 1) throw new Error('Unterminated escape in handoff patch path.');
    const esc = trimmed[i]!;
    if (esc === '\\') bytes.push(0x5c);
    else if (esc === '"') bytes.push(0x22);
    else if (esc === 't') bytes.push(0x09);
    else if (esc === 'n' || esc === 'r' || esc === 'a' || esc === 'b' || esc === 'f' || esc === 'v') {
      throw new Error('Refusing control character escape in handoff patch path.');
    } else if (esc >= '0' && esc <= '7') {
      const oct = trimmed.slice(i, i + 3);
      if (!/^[0-7]{3}$/.test(oct)) throw new Error('Invalid octal escape in handoff patch path.');
      const val = parseInt(oct, 8);
      if (val < 0x20 || val === 0x7f) throw new Error('Refusing control byte in handoff patch path.');
      bytes.push(val);
      i += 2;
    } else {
      throw new Error(`Refusing unsupported escape in handoff patch path: \\${esc}`);
    }
  }
  return Buffer.from(bytes).toString('utf8');
}

function stripPatchHeaderTimestamp(raw: string): string {
  if (raw.startsWith('"')) {
    let escaped = false;
    for (let i = 1; i < raw.length; i++) {
      if (escaped) { escaped = false; continue; }
      if (raw[i] === '\\') { escaped = true; continue; }
      if (raw[i] === '"') return raw.slice(0, i + 1);
    }
    throw new Error('Unterminated quoted path in handoff patch header.');
  }
  const tab = raw.indexOf('\t');
  return tab >= 0 ? raw.slice(0, tab) : raw;
}

function validatePatchP1Path(rawHeaderPath: string): string | null {
  const token = stripPatchHeaderTimestamp(rawHeaderPath);
  if (token === '/dev/null') return null;
  const decoded = unquoteGitPath(token);
  const slash = decoded.indexOf('/');
  if (slash <= 0 || slash === decoded.length - 1) {
    throw new Error(`Refusing unsafe handoff patch path without valid -p1 prefix: ${decoded}`);
  }
  return validateHandoffRelativePath(decoded.slice(slash + 1));
}

function parseDiffGitPaths(rest: string): [string, string] {
  const tokens: string[] = [];
  let i = 0;
  while (i < rest.length && tokens.length < 2) {
    while (i < rest.length && rest[i] === ' ') i++;
    if (i >= rest.length) break;
    if (rest[i] === '"') {
      const start = i++;
      let escaped = false;
      while (i < rest.length) {
        if (escaped) { escaped = false; i++; continue; }
        if (rest[i] === '\\') { escaped = true; i++; continue; }
        if (rest[i] === '"') { i++; break; }
        i++;
      }
      tokens.push(rest.slice(start, i));
    } else {
      const start = i;
      while (i < rest.length && rest[i] !== ' ') i++;
      tokens.push(rest.slice(start, i));
    }
  }
  if (tokens.length !== 2 || rest.slice(i).trim().length > 0) {
    // Handle unquoted paths containing spaces (e.g. `diff --git a/my file b/my file`).
    const spaceSplit = /^a\/(.+) b\/(.+)$/.exec(rest);
    if (spaceSplit && !rest.includes('"')) {
      return [
        validateHandoffRelativePath(spaceSplit[1]!),
        validateHandoffRelativePath(spaceSplit[2]!),
      ];
    }
    throw new Error(`Refusing ambiguous diff --git header in handoff patch: ${rest}`);
  }
  const lhs = validatePatchP1Path(tokens[0]!);
  const rhs = validatePatchP1Path(tokens[1]!);
  if (!lhs || !rhs) throw new Error('Refusing /dev/null in diff --git header.');
  return [lhs, rhs];
}

/** Inspects a unified git patch and rejects path traversal, C-quoted escapes, `.git/` targets,
 * non-`b/` `-p1` bypasses, and symlink file modes (`120000`). Returns validated touched and created paths. */
export function validateGitPatchSafety(patch: string): {touchedPaths: string[]; createdPaths: string[]} {
  const touched = new Set<string>();
  const created = new Set<string>();
  if (!patch) return {touchedPaths: [], createdPaths: []};

  let oldRemaining = 0;
  let newRemaining = 0;
  let inBinaryBlock = false;
  let pendingNewFile = false;
  let currentDiffTarget: string | null = null;

  for (const line of patch.split(/\r?\n/)) {
    if (inBinaryBlock) {
      if (line === '') inBinaryBlock = false;
      continue;
    }
    if (oldRemaining > 0 || newRemaining > 0) {
      if (line.startsWith(' ')) {
        oldRemaining = Math.max(0, oldRemaining - 1);
        newRemaining = Math.max(0, newRemaining - 1);
        continue;
      }
      if (line.startsWith('-')) {
        oldRemaining = Math.max(0, oldRemaining - 1);
        continue;
      }
      if (line.startsWith('+')) {
        newRemaining = Math.max(0, newRemaining - 1);
        continue;
      }
      if (line.startsWith('\\')) continue;
      oldRemaining = 0;
      newRemaining = 0;
    }

    const hunk = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (hunk) {
      oldRemaining = hunk[2] !== undefined ? Number(hunk[2]) : 1;
      newRemaining = hunk[4] !== undefined ? Number(hunk[4]) : 1;
      pendingNewFile = false;
      continue;
    }
    if (line === 'GIT binary patch' || /^(?:literal|delta)\s+\d+$/.test(line)) {
      inBinaryBlock = true;
      pendingNewFile = false;
      continue;
    }
    if (
      /^(?:new file mode|old mode|new mode|deleted file mode)\s+120000\b/.test(line)
      || /^index\s+[0-9a-f]+\.\.[0-9a-f]+\s+120000\b/i.test(line)
    ) {
      throw new Error('Refusing handoff patch that creates, modifies, or deletes a symbolic link.');
    }
    if (line.startsWith('diff --git ')) {
      pendingNewFile = false;
      const [lhs, rhs] = parseDiffGitPaths(line.slice(11));
      currentDiffTarget = rhs;
      touched.add(lhs);
      touched.add(rhs);
      continue;
    }
    if (/^new file mode\s+/.test(line)) {
      pendingNewFile = true;
      if (currentDiffTarget) created.add(currentDiffTarget);
      continue;
    }
    if (line.startsWith('--- ')) {
      const p = validatePatchP1Path(line.slice(4));
      if (p === null) pendingNewFile = true;
      else touched.add(p);
      continue;
    }
    if (line.startsWith('+++ ')) {
      const p = validatePatchP1Path(line.slice(4));
      if (p !== null) {
        touched.add(p);
        if (pendingNewFile) created.add(p);
      }
      pendingNewFile = false;
      continue;
    }
    if (line.startsWith('rename from ')) {
      touched.add(validateHandoffRelativePath(unquoteGitPath(line.slice(12))));
    } else if (line.startsWith('rename to ')) {
      const dest = validateHandoffRelativePath(unquoteGitPath(line.slice(10)));
      touched.add(dest);
      created.add(dest);
    } else if (line.startsWith('copy from ')) {
      touched.add(validateHandoffRelativePath(unquoteGitPath(line.slice(10))));
    } else if (line.startsWith('copy to ')) {
      const dest = validateHandoffRelativePath(unquoteGitPath(line.slice(8)));
      touched.add(dest);
      created.add(dest);
    }
  }
  return {touchedPaths: [...touched], createdPaths: [...created]};
}

/** Resolves and verifies that writing `relativePath` under `targetRoot` never traverses or overwrites a symlink. */
export function assertSafeExtractTarget(targetRoot: string, relativePath: string): string {
  const safeRelative = validateHandoffRelativePath(relativePath);
  const canonicalRoot = realpathSync(targetRoot);
  const segments = safeRelative.split('/');
  let cursor = canonicalRoot;
  for (let i = 0; i < segments.length; i++) {
    const segment = segments[i]!;
    const next = path.join(cursor, segment);
    const isLast = i === segments.length - 1;
    try {
      const info = lstatSync(next);
      if (info.isSymbolicLink()) {
        throw new Error(`Refusing to follow symbolic link during handoff unpack: ${safeRelative}`);
      }
      if (!isLast && !info.isDirectory()) {
        throw new Error(`Handoff path parent is not a directory: ${safeRelative}`);
      }
      if (isLast && info.isDirectory()) {
        throw new Error(`Handoff file conflicts with an existing directory: ${safeRelative}`);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    cursor = next;
  }
  const relative = path.relative(canonicalRoot, cursor);
  if (relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new Error(`Handoff destination escapes target workspace: ${safeRelative}`);
  }
  return cursor;
}

export function computeBundleIntegrity(bundle: Omit<ThreadHandoffBundle, 'integritySha256'>): string {
  const canonical = JSON.stringify({
    version: bundle.version,
    handoffId: bundle.handoffId,
    createdAt: bundle.createdAt,
    sourceMachine: bundle.sourceMachine,
    session: bundle.session,
    messages: bundle.messages,
    git: bundle.git ?? null,
    totalBytes: bundle.totalBytes,
  });
  return sha256Hex(canonical);
}

/** Validates bundle size, integrity digest, patch safety, and all untracked file entries before any disk write. */
export function validateHandoffBundle(bundle: ThreadHandoffBundle): void {
  if (!bundle || bundle.version !== HANDOFF_FORMAT_VERSION) {
    throw new Error('Unsupported thread handoff bundle format.');
  }
  if (!bundle.handoffId || !/^[A-Za-z0-9_-]{8,128}$/.test(bundle.handoffId)) {
    throw new Error('Invalid handoff identifier.');
  }
  const serializedBytes = Buffer.byteLength(JSON.stringify(bundle), 'utf8');
  if (serializedBytes > MAX_HANDOFF_BUNDLE_BYTES || bundle.totalBytes > MAX_HANDOFF_BUNDLE_BYTES) {
    throw new Error(`Thread handoff bundle exceeds the 50 MiB limit (${(Math.max(serializedBytes, bundle.totalBytes) / (1024 * 1024)).toFixed(1)} MiB).`);
  }
  const {integritySha256, ...rest} = bundle;
  const expected = computeBundleIntegrity(rest);
  if (integritySha256 !== expected) {
    throw new Error('Thread handoff bundle integrity check failed.');
  }
  if (bundle.git) {
    if (bundle.git.branch !== null && bundle.git.branch !== undefined) {
      validateGitBranchName(bundle.git.branch);
    }
    if (bundle.git.head && !/^[0-9a-f]{40,64}$/i.test(bundle.git.head)) {
      throw new Error('Invalid git commit hash in handoff bundle.');
    }
    if (bundle.git.bundleBase64) {
      const raw = Buffer.from(bundle.git.bundleBase64, 'base64');
      if (bundle.git.bundleSha256 && sha256Hex(raw) !== bundle.git.bundleSha256) {
        throw new Error('Git bundle checksum mismatch.');
      }
    }
    if (bundle.git.patch) validateGitPatchSafety(bundle.git.patch);
    for (const file of bundle.git.untrackedFiles) {
      validateHandoffRelativePath(file.path);
      const raw = Buffer.from(file.contentBase64, 'base64');
      if (raw.length !== file.size || sha256Hex(raw) !== file.sha256) {
        throw new Error(`Untracked file checksum mismatch for ${file.path}.`);
      }
    }
  }
}

async function detectGitRoot(cwd: string | undefined): Promise<string | null> {
  if (!cwd || !existsSync(cwd)) return null;
  const res = await runGit(cwd, ['rev-parse', '--show-toplevel']);
  return res.code === 0 ? res.stdout.trim() || null : null;
}

export async function inspectThreadHandoff(session: HandoffSessionLike, messages: unknown[], includeWorkingTree = true): Promise<HandoffPreparedSummary> {
  const baseBytes = Buffer.byteLength(JSON.stringify({session, messages}), 'utf8');
  const root = includeWorkingTree ? await detectGitRoot(session.cwd) : null;
  if (!root) {
    return {
      sessionId: session.id,
      title: session.title || 'Untitled chat',
      messageCount: messages.length,
      hasGitRepo: false,
      dirtyCount: 0,
      untrackedCount: 0,
      estimatedBytes: baseBytes,
      maxBytes: MAX_HANDOFF_BUNDLE_BYTES,
      withinLimit: baseBytes <= MAX_HANDOFF_BUNDLE_BYTES,
    };
  }
  const [headRes, branchRes, diffRes, untrackedRes] = await Promise.all([
    runGit(root, ['rev-parse', 'HEAD']),
    runGit(root, ['symbolic-ref', '--short', '-q', 'HEAD']),
    runGit(root, ['diff', '--name-only', 'HEAD']),
    runGit(root, ['ls-files', '--others', '--exclude-standard', '-z']),
  ]);
  const dirtyFiles = diffRes.code === 0 ? diffRes.stdout.split(/\r?\n/).filter(Boolean) : [];
  const untrackedPaths = untrackedRes.code === 0 ? untrackedRes.stdout.split('\0').filter(Boolean) : [];
  let untrackedBytes = 0;
  for (const rel of untrackedPaths) {
    try {
      const info = lstatSync(path.join(root, rel));
      if (info.isFile() && !info.isSymbolicLink()) untrackedBytes += info.size;
    } catch {}
  }
  const patchRes = dirtyFiles.length ? await runGit(root, ['diff', '--binary', 'HEAD']) : {code: 0, stdout: ''};
  const patchBytes = Buffer.byteLength(patchRes.stdout, 'utf8');
  // Base64 overhead is ~4/3x for untracked files + estimated compressed git objects.
  const estimatedBytes = baseBytes + patchBytes + Math.ceil(untrackedBytes * 1.35) + 64 * 1024;
  return {
    sessionId: session.id,
    title: session.title || 'Untitled chat',
    messageCount: messages.length,
    hasGitRepo: true,
    branch: branchRes.code === 0 ? branchRes.stdout.trim() || null : null,
    head: headRes.code === 0 ? headRes.stdout.trim() || null : null,
    dirtyCount: dirtyFiles.length,
    untrackedCount: untrackedPaths.length,
    estimatedBytes,
    maxBytes: MAX_HANDOFF_BUNDLE_BYTES,
    withinLimit: estimatedBytes <= MAX_HANDOFF_BUNDLE_BYTES,
  };
}

/** Creates a complete, integrity-checked `ThreadHandoffBundle` capped strictly at 50 MiB. */
export async function createThreadHandoffBundle(params: {
  session: HandoffSessionLike;
  messages: unknown[];
  sourceMachine: string;
  includeWorkingTree?: boolean;
  handoffId?: string;
}): Promise<ThreadHandoffBundle> {
  const handoffId = params.handoffId ?? randomUUID();
  const includeWorkingTree = params.includeWorkingTree !== false;
  const sessionSnapshot: ThreadHandoffBundle['session'] = {
    id: params.session.id,
    ...(params.session.title !== undefined ? {title: params.session.title} : {}),
    ...(params.session.projectId !== undefined ? {projectId: params.session.projectId} : {}),
    ...(params.session.harnessId ? {harnessId: params.session.harnessId} : {}),
    ...(params.session.systemPrompt ? {systemPrompt: params.session.systemPrompt} : {}),
    ...(params.session.model !== undefined ? {model: params.session.model} : {}),
    ...(params.session.permissionMode ? {permissionMode: params.session.permissionMode} : {}),
    ...(params.session.cwd ? {cwd: params.session.cwd} : {}),
    ...(params.session.runtimeConfig ? {runtimeConfig: params.session.runtimeConfig} : {}),
  };

  let runningBytes = Buffer.byteLength(JSON.stringify({session: sessionSnapshot, messages: params.messages}), 'utf8');
  const assertWithinCap = () => {
    if (runningBytes > MAX_HANDOFF_BUNDLE_BYTES) {
      throw new Error(`Thread handoff bundle exceeds the 50 MiB limit (${(runningBytes / (1024 * 1024)).toFixed(1)} MiB).`);
    }
  };
  assertWithinCap();

  let gitPayload: HandoffGitPayload | undefined;
  const root = includeWorkingTree ? await detectGitRoot(params.session.cwd) : null;
  if (root) {
    const [headRes, branchRes, remoteRes] = await Promise.all([
      runGit(root, ['rev-parse', 'HEAD']),
      runGit(root, ['symbolic-ref', '--short', '-q', 'HEAD']),
      runGit(root, ['config', '--get', 'remote.origin.url']),
    ]);
    if (headRes.code === 0 && headRes.stdout.trim()) {
      const head = headRes.stdout.trim();
      const branch = branchRes.code === 0 ? branchRes.stdout.trim() || null : null;
      const remoteUrl = remoteRes.code === 0 ? remoteRes.stdout.trim() || undefined : undefined;

      // Create git bundle for HEAD (self-contained so unpushed commits travel cleanly).
      const scratch = mkdtempSync(path.join(tmpdir(), 'aux-handoff-'));
      let bundleBase64: string | undefined;
      let bundleSha256: string | undefined;
      try {
        const bundleFile = path.join(scratch, 'repo.bundle');
        const created = await runGit(root, ['bundle', 'create', bundleFile, 'HEAD']);
        if (created.code === 0 && existsSync(bundleFile)) {
          const rawBundle = readFileSync(bundleFile);
          runningBytes += Math.ceil(rawBundle.length * 4 / 3);
          assertWithinCap();
          bundleBase64 = rawBundle.toString('base64');
          bundleSha256 = sha256Hex(rawBundle);
        }
      } finally {
        rmSync(scratch, {recursive: true, force: true});
      }

      // Capture staged + unstaged edits against HEAD.
      const patchRes = await runGit(root, ['diff', '--binary', 'HEAD']);
      const patch = patchRes.code === 0 && patchRes.stdout ? patchRes.stdout : undefined;
      if (patch) {
        validateGitPatchSafety(patch);
        runningBytes += Buffer.byteLength(patch, 'utf8');
        assertWithinCap();
      }

      // Capture untracked regular files (strictly skipping symlinks and `.git`).
      const untrackedRes = await runGit(root, ['ls-files', '--others', '--exclude-standard', '-z']);
      const untrackedFiles: HandoffUntrackedFile[] = [];
      if (untrackedRes.code === 0 && untrackedRes.stdout) {
        for (const rel of untrackedRes.stdout.split('\0').filter(Boolean)) {
          const safeRel = validateHandoffRelativePath(rel);
          const abs = path.join(root, safeRel);
          const info = lstatSync(abs);
          if (info.isSymbolicLink() || !info.isFile()) continue;
          const raw = readFileSync(abs);
          runningBytes += Math.ceil(raw.length * 4 / 3) + safeRel.length + 128;
          assertWithinCap();
          untrackedFiles.push({
            path: safeRel,
            mode: (info.mode & 0o111) ? 0o755 : 0o644,
            size: raw.length,
            sha256: sha256Hex(raw),
            contentBase64: raw.toString('base64'),
          });
        }
      }

      gitPayload = {
        branch,
        head,
        ...(remoteUrl ? {remoteUrl} : {}),
        ...(bundleBase64 && bundleSha256 ? {bundleBase64, bundleSha256} : {}),
        ...(patch ? {patch} : {}),
        untrackedFiles,
      };
    }
  }

  const unsigned: Omit<ThreadHandoffBundle, 'integritySha256'> = {
    version: HANDOFF_FORMAT_VERSION,
    handoffId,
    createdAt: new Date().toISOString(),
    sourceMachine: params.sourceMachine,
    session: sessionSnapshot,
    messages: params.messages,
    ...(gitPayload ? {git: gitPayload} : {}),
    totalBytes: runningBytes,
  };
  const bundle: ThreadHandoffBundle = {
    ...unsigned,
    integritySha256: computeBundleIntegrity(unsigned),
  };
  const finalBytes = Buffer.byteLength(JSON.stringify(bundle), 'utf8');
  if (finalBytes > MAX_HANDOFF_BUNDLE_BYTES) {
    throw new Error(`Thread handoff bundle exceeds the 50 MiB limit (${(finalBytes / (1024 * 1024)).toFixed(1)} MiB).`);
  }
  return bundle;
}

export function createThreadHandoffManager(deps: ThreadHandoffDeps) {
  const stores = new Map<number, FileJsonStoreBackend<HandoffStoreFile>>();
  const storeFor = (accountId: number) => {
    let store = stores.get(accountId);
    if (!store) {
      store = new FileJsonStoreBackend<HandoffStoreFile>(
        path.join(deps.accountRoot(accountId), 'thread-handoffs.json'),
        {version: 1, receipts: {}},
        deps.write ? {write: deps.write} : {},
      );
      stores.set(accountId, store);
    }
    return store;
  };

  const saveReceipt = (accountId: number, receipt: HandoffReceipt) => {
    storeFor(accountId).withLock(raw => ({
      result: receipt,
      next: {...raw, receipts: {...raw.receipts, [receipt.handoffId]: receipt}},
    }));
  };

  async function rollbackReceiverState(accountId: number, receipt: HandoffReceipt): Promise<string[]> {
    const details: string[] = [];
    const snap = receipt.receiverSnapshot;
    if (receipt.sessionId) {
      try {
        if (deps.sessions.get(accountId, receipt.sessionId)) {
          deps.sessions.remove(accountId, receipt.sessionId);
          details.push(`Removed imported thread ${receipt.sessionId}`);
        }
      } catch (error) {
        details.push(`Session cleanup note: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    if (!snap) return details;

    if (snap.createdWorkspaceDir && snap.targetCwd) {
      rmSync(snap.targetCwd, {recursive: true, force: true});
      details.push(`Removed handoff workspace ${snap.targetCwd}`);
    } else if (snap.targetCwd && existsSync(snap.targetCwd)) {
      // Remove files newly extracted during handoff.
      for (const rel of snap.createdFiles) {
        try {
          const abs = assertSafeExtractTarget(snap.targetCwd, rel);
          rmSync(abs, {force: true});
        } catch {}
      }
      // Restore git HEAD, branch, and clean temporary handoff refs.
      if (snap.wasGitRepo) {
        await runGit(snap.targetCwd, ['reset', '--hard', 'HEAD']);
        if (snap.preBranch) {
          await runGit(snap.targetCwd, ['checkout', '--force', snap.preBranch]);
        } else if (snap.preHead) {
          await runGit(snap.targetCwd, ['checkout', '--force', '--detach', snap.preHead]);
        }
        if (snap.preHead) {
          await runGit(snap.targetCwd, ['reset', '--hard', snap.preHead]);
        }
        if (snap.createdBranch && snap.createdBranch !== snap.preBranch) {
          await runGit(snap.targetCwd, ['branch', '-D', snap.createdBranch]);
        }
        if (snap.createdRef) {
          await runGit(snap.targetCwd, ['update-ref', '-d', snap.createdRef]);
        }
        if (snap.preDirtyPatchPath && existsSync(snap.preDirtyPatchPath)) {
          const priorPatch = readFileSync(snap.preDirtyPatchPath, 'utf8');
          if (priorPatch) {
            await runGit(snap.targetCwd, ['apply', '--whitespace=nowarn'], {input: priorPatch});
          }
        }
        details.push('Restored git branch, HEAD, and prior uncommitted edits');
      }
      // Restore any pre-existing untracked files that were overwritten.
      for (const backup of snap.overwrittenBackups) {
        if (!existsSync(backup.backupPath)) continue;
        const dest = assertSafeExtractTarget(snap.targetCwd, backup.relativePath);
        mkdirSync(path.dirname(dest), {recursive: true});
        writeFileSync(dest, readFileSync(backup.backupPath));
      }
      if (snap.createdFiles.length || snap.overwrittenBackups.length) {
        details.push(`Reverted ${snap.createdFiles.length} added and ${snap.overwrittenBackups.length} overwritten files`);
      }
    }
    if (snap.backupDir && existsSync(snap.backupDir)) {
      rmSync(snap.backupDir, {recursive: true, force: true});
    }
    return details;
  }

  /** Transactionally unpacks a handoff bundle into the receiver; rolls back cleanly on any failure. */
  async function receiveHandoff(accountId: number, input: {
    bundle: ThreadHandoffBundle;
    targetCwd?: string;
    projectId?: string | null;
  }): Promise<{
    handoffId: string;
    sessionId: string;
    cwd?: string;
    branch?: string | null;
    appliedPatch: boolean;
    extractedFiles: number;
    canRollback: boolean;
  }> {
    const {bundle} = input;
    validateHandoffBundle(bundle);

    const backupDir = path.join(deps.accountRoot(accountId), 'handoff-rollbacks', bundle.handoffId);
    const snapshot: NonNullable<HandoffReceipt['receiverSnapshot']> = {
      createdFiles: [],
      overwrittenBackups: [],
      backupDir,
    };
    const provisionalReceipt: HandoffReceipt = {
      handoffId: bundle.handoffId,
      role: 'receiver',
      status: 'active',
      createdAt: new Date().toISOString(),
      sessionId: '',
      bytesTransferred: bundle.totalBytes,
      receiverSnapshot: snapshot,
    };

    let appliedPatch = false;
    let extractedFiles = 0;
    let finalBranch: string | null = null;

    try {
      let workspaceCwd = input.targetCwd ? path.resolve(input.targetCwd) : undefined;
      if (bundle.git) {
        mkdirSync(backupDir, {recursive: true, mode: 0o700});
        const existingRoot = workspaceCwd ? await detectGitRoot(workspaceCwd) : null;

        if (existingRoot) {
          workspaceCwd = existingRoot;
          snapshot.targetCwd = existingRoot;
          snapshot.wasGitRepo = true;

          const [headRes, branchRes, dirtyRes] = await Promise.all([
            runGit(existingRoot, ['rev-parse', 'HEAD']),
            runGit(existingRoot, ['symbolic-ref', '--short', '-q', 'HEAD']),
            runGit(existingRoot, ['diff', '--binary', 'HEAD']),
          ]);
          snapshot.preHead = headRes.code === 0 ? headRes.stdout.trim() || null : null;
          snapshot.preBranch = branchRes.code === 0 ? branchRes.stdout.trim() || null : null;
          if (dirtyRes.code === 0 && dirtyRes.stdout) {
            const patchBackup = path.join(backupDir, 'pre-dirty.patch');
            writeFileSync(patchBackup, dirtyRes.stdout, {mode: 0o600});
            snapshot.preDirtyPatchPath = patchBackup;
          }

          if (bundle.git.bundleBase64) {
            const bundlePath = path.join(backupDir, 'incoming.bundle');
            writeFileSync(bundlePath, Buffer.from(bundle.git.bundleBase64, 'base64'), {mode: 0o600});
            const verify = await runGit(existingRoot, ['bundle', 'verify', bundlePath]);
            if (verify.code !== 0) throw new Error(`Git bundle verification failed: ${verify.stderr.trim()}`);
            const shortId = bundle.handoffId.replace(/[^A-Za-z0-9]/g, '').slice(0, 12);
            const ref = `refs/aux/handoff/${shortId}`;
            const branchName = `aux/handoff-${shortId}`;
            const fetched = await runGit(existingRoot, ['fetch', bundlePath, `HEAD:${ref}`]);
            if (fetched.code !== 0) throw new Error(`Could not import git commits from handoff bundle: ${fetched.stderr.trim()}`);
            snapshot.createdRef = ref;

            if (snapshot.preDirtyPatchPath) {
              await runGit(existingRoot, ['reset', '--hard', 'HEAD']);
            }
            const checkout = await runGit(existingRoot, ['checkout', '-B', branchName, ref]);
            if (checkout.code !== 0) throw new Error(`Could not check out handoff branch: ${checkout.stderr.trim()}`);
            snapshot.createdBranch = branchName;
            finalBranch = branchName;
          }
        } else {
          // Provision a fresh isolated workspace folder for this handoff.
          const freshDir = workspaceCwd && !existsSync(workspaceCwd)
            ? workspaceCwd
            : path.join(deps.accountTaskRoot(accountId), 'handoffs', bundle.handoffId);
          mkdirSync(freshDir, {recursive: true});
          workspaceCwd = freshDir;
          snapshot.targetCwd = freshDir;
          snapshot.createdWorkspaceDir = true;

          if (bundle.git.bundleBase64) {
            const bundlePath = path.join(backupDir, 'incoming.bundle');
            writeFileSync(bundlePath, Buffer.from(bundle.git.bundleBase64, 'base64'), {mode: 0o600});
            const initRes = await runGit(freshDir, ['init']);
            if (initRes.code !== 0) throw new Error(`Could not initialize handoff repository: ${initRes.stderr.trim()}`);
            const verify = await runGit(freshDir, ['bundle', 'verify', bundlePath]);
            if (verify.code !== 0) throw new Error(`Git bundle verification failed: ${verify.stderr.trim()}`);
            const shortId = bundle.handoffId.replace(/[^A-Za-z0-9]/g, '').slice(0, 12);
            const ref = `refs/aux/handoff/${shortId}`;
            const branchName = bundle.git.branch || `aux/handoff-${shortId}`;
            const fetched = await runGit(freshDir, ['fetch', bundlePath, `HEAD:${ref}`]);
            if (fetched.code !== 0) throw new Error(`Could not fetch handoff commits: ${fetched.stderr.trim()}`);
            const checkout = await runGit(freshDir, ['checkout', '-B', branchName, ref]);
            if (checkout.code !== 0) throw new Error(`Could not check out handoff branch: ${checkout.stderr.trim()}`);
            snapshot.wasGitRepo = true;
            snapshot.createdRef = ref;
            snapshot.createdBranch = branchName;
            finalBranch = branchName;
          }
        }

        // Apply uncommitted working-tree diff patch (validated above for traversal + symlink safety).
        if (bundle.git.patch && workspaceCwd) {
          const {touchedPaths, createdPaths} = validateGitPatchSafety(bundle.git.patch);
          for (const rel of touchedPaths) {
            assertSafeExtractTarget(workspaceCwd, rel);
          }
          for (const rel of createdPaths) {
            const dest = assertSafeExtractTarget(workspaceCwd, rel);
            if (!existsSync(dest) && !snapshot.createdFiles.includes(rel)) {
              snapshot.createdFiles.push(rel);
            }
          }
          const check = await runGit(workspaceCwd, ['apply', '--check', '--whitespace=nowarn'], {input: bundle.git.patch});
          if (check.code !== 0) {
            throw new Error(`Uncommitted changes could not be cleanly applied: ${check.stderr.trim()}`);
          }
          const apply = await runGit(workspaceCwd, ['apply', '--whitespace=nowarn'], {input: bundle.git.patch});
          if (apply.code !== 0) {
            throw new Error(`Failed to apply handoff patch: ${apply.stderr.trim()}`);
          }
          appliedPatch = true;
        }

        // Extract untracked files with strict per-segment symlink & traversal checks.
        if (bundle.git.untrackedFiles.length && workspaceCwd) {
          for (const entry of bundle.git.untrackedFiles) {
            const dest = assertSafeExtractTarget(workspaceCwd, entry.path);
            const existed = existsSync(dest);
            if (existed) {
              const backupPath = path.join(backupDir, 'overwritten', `${snapshot.overwrittenBackups.length}.bin`);
              mkdirSync(path.dirname(backupPath), {recursive: true, mode: 0o700});
              writeFileSync(backupPath, readFileSync(dest), {mode: 0o600});
              snapshot.overwrittenBackups.push({relativePath: entry.path, backupPath});
            } else {
              snapshot.createdFiles.push(entry.path);
            }
            // Create parent folders one segment at a time and re-verify no symlink was introduced.
            const parentSegments = path.dirname(entry.path) === '.' ? [] : path.dirname(entry.path).split('/');
            let dirCursor = realpathSync(workspaceCwd);
            for (const segment of parentSegments) {
              dirCursor = path.join(dirCursor, segment);
              if (!existsSync(dirCursor)) mkdirSync(dirCursor);
              if (lstatSync(dirCursor).isSymbolicLink()) {
                throw new Error(`Refusing symbolic link directory during unpack: ${entry.path}`);
              }
            }
            const safeMode = (entry.mode & 0o111) ? 0o755 : 0o644;
            writeFileSync(dest, Buffer.from(entry.contentBase64, 'base64'), {mode: safeMode});
            extractedFiles += 1;
          }
        }
      }

      // Import thread session + full conversation history.
      const created = deps.sessions.insert(accountId, {
        projectId: input.projectId !== undefined ? input.projectId : (bundle.session.projectId ?? null),
        harnessId: bundle.session.harnessId ?? 'v1',
        systemPrompt: bundle.session.systemPrompt ?? '',
        title: bundle.session.title ?? 'Continued chat',
        model: bundle.session.model,
        permissionMode: bundle.session.permissionMode,
        cwd: workspaceCwd ?? bundle.session.cwd,
        trigger: {type: 'user', source: 'handoff', fromMachine: bundle.sourceMachine, handoffId: bundle.handoffId},
        runtimeConfig: {
          ...(bundle.session.runtimeConfig ?? {}),
          handoff: {
            handoffId: bundle.handoffId,
            direction: 'received',
            sourceMachine: bundle.sourceMachine,
            sourceSessionId: bundle.session.id,
            receivedAt: new Date().toISOString(),
          },
        },
      });
      provisionalReceipt.sessionId = created.id;

      for (const message of bundle.messages) {
        deps.sessions.appendMessage(accountId, created.id, message);
      }

      saveReceipt(accountId, provisionalReceipt);
      return {
        handoffId: bundle.handoffId,
        sessionId: created.id,
        ...(workspaceCwd ? {cwd: workspaceCwd} : {}),
        branch: finalBranch,
        appliedPatch,
        extractedFiles,
        canRollback: true,
      };
    } catch (error) {
      await rollbackReceiverState(accountId, provisionalReceipt).catch(() => undefined);
      throw error;
    }
  }

  // Bounded in-memory staging for chunked >2 MiB (up to 50 MiB) sealed handoff uploads.
  const CHUNK_TTL_MS = 5 * 60 * 1000;
  const MAX_PENDING_CHUNKS_PER_ACCOUNT = 4;
  interface PendingChunkUpload {
    accountId: number;
    handoffId: string;
    total: number;
    totalBytes: number;
    sha256: string;
    parts: (string | undefined)[];
    received: number;
    accumulatedBytes: number;
    updatedAt: number;
  }
  const pendingChunks = new Map<string, PendingChunkUpload>();

  function pruneExpiredChunks(now = Date.now()) {
    for (const [key, entry] of pendingChunks) {
      if (now - entry.updatedAt > CHUNK_TTL_MS) pendingChunks.delete(key);
    }
  }

  /** Receives one chunk of a multi-part handoff bundle (keeping every sealed RPC frame <8 MiB while supporting up to 50 MiB). */
  async function receiveHandoffChunk(accountId: number, input: {
    chunk: HandoffBundleChunk;
    targetCwd?: string;
    projectId?: string | null;
  }): Promise<
    | {handoffId: string; complete: false; receivedChunks: number; totalChunks: number}
    | {
        handoffId: string;
        complete: true;
        sessionId: string;
        cwd?: string;
        branch?: string | null;
        appliedPatch: boolean;
        extractedFiles: number;
        canRollback: boolean;
      }
  > {
    pruneExpiredChunks();
    const {chunk} = input;
    if (!chunk || !/^[A-Za-z0-9_-]{8,128}$/.test(chunk.handoffId)) {
      throw new Error('Invalid handoff chunk identifier.');
    }
    if (!Number.isInteger(chunk.total) || chunk.total < 1 || chunk.total > 64) {
      throw new Error('Invalid handoff chunk count.');
    }
    if (!Number.isInteger(chunk.index) || chunk.index < 0 || chunk.index >= chunk.total) {
      throw new Error('Invalid handoff chunk index.');
    }
    if (!Number.isInteger(chunk.totalBytes) || chunk.totalBytes <= 0 || chunk.totalBytes > MAX_HANDOFF_BUNDLE_BYTES) {
      throw new Error(`Thread handoff bundle exceeds the 50 MiB limit (${(chunk.totalBytes / (1024 * 1024)).toFixed(1)} MiB).`);
    }
    if (typeof chunk.data !== 'string' || !chunk.data.length) {
      throw new Error('Empty handoff chunk payload.');
    }
    if (!/^[0-9a-f]{64}$/i.test(chunk.sha256)) {
      throw new Error('Invalid handoff chunk SHA-256 digest.');
    }
    const key = `${accountId}:${chunk.handoffId}`;
    let entry = pendingChunks.get(key);
    if (!entry) {
      const accountCount = [...pendingChunks.values()].filter(item => item.accountId === accountId).length;
      if (accountCount >= MAX_PENDING_CHUNKS_PER_ACCOUNT) {
        throw new Error('Too many concurrent handoff uploads in progress.');
      }
      entry = {
        accountId,
        handoffId: chunk.handoffId,
        total: chunk.total,
        totalBytes: chunk.totalBytes,
        sha256: chunk.sha256.toLowerCase(),
        parts: new Array<string | undefined>(chunk.total),
        received: 0,
        accumulatedBytes: 0,
        updatedAt: Date.now(),
      };
      pendingChunks.set(key, entry);
    } else if (entry.total !== chunk.total || entry.totalBytes !== chunk.totalBytes || entry.sha256 !== chunk.sha256.toLowerCase()) {
      pendingChunks.delete(key);
      throw new Error('Handoff chunk metadata mismatch.');
    }

    const chunkBytes = Buffer.byteLength(chunk.data, 'utf8');
    if (entry.parts[chunk.index] === undefined) {
      entry.accumulatedBytes += chunkBytes;
      if (entry.accumulatedBytes > MAX_HANDOFF_BUNDLE_BYTES || entry.accumulatedBytes > entry.totalBytes) {
        pendingChunks.delete(key);
        throw new Error('Chunked handoff upload exceeded declared size limit.');
      }
      entry.parts[chunk.index] = chunk.data;
      entry.received += 1;
    } else if (entry.parts[chunk.index] !== chunk.data) {
      pendingChunks.delete(key);
      throw new Error('Conflicting duplicate handoff chunk.');
    }
    entry.updatedAt = Date.now();

    if (entry.received < entry.total) {
      return {
        handoffId: chunk.handoffId,
        complete: false,
        receivedChunks: entry.received,
        totalChunks: entry.total,
      };
    }

    pendingChunks.delete(key);
    const assembled = entry.parts.join('');
    if (Buffer.byteLength(assembled, 'utf8') !== entry.totalBytes || sha256Hex(assembled) !== entry.sha256) {
      throw new Error('Chunked handoff bundle checksum verification failed.');
    }
    const parsed = JSON.parse(assembled) as ThreadHandoffBundle;
    const received = await receiveHandoff(accountId, {
      bundle: parsed,
      ...(input.targetCwd !== undefined ? {targetCwd: input.targetCwd} : {}),
      ...(input.projectId !== undefined ? {projectId: input.projectId} : {}),
    });
    return {...received, complete: true};
  }

  /** Transfers a bundle over multiplexed SSH into a remote host directory with transactional remote rollback. */
  async function sendBundleViaSsh(profile: SshHostProfile, bundle: ThreadHandoffBundle, remotePath?: string): Promise<{remotePath: string}> {
    if (!deps.ssh) throw new Error('SSH environments are not configured.');
    const targetDir = validateRemotePath(remotePath || profile.defaultPath || `~/aux-handoffs/${bundle.handoffId}`);
    const patchInfo = bundle.git?.patch ? validateGitPatchSafety(bundle.git.patch) : {touchedPaths: [], createdPaths: []};
    const payload = JSON.stringify({bundle, patchTouched: patchInfo.touchedPaths, patchCreated: patchInfo.createdPaths});
    const remoteScript = [
      'set -eu',
      `TARGET=${expandRemoteHome(targetDir)}`,
      `HANDOFF_ID=${shellQuote(bundle.handoffId)}`,
      'mkdir -p "$TARGET/.aux-handoff/$HANDOFF_ID"',
      'cat > "$TARGET/.aux-handoff/$HANDOFF_ID/envelope.json"',
      'python3 - "$TARGET" "$HANDOFF_ID" <<\'PY\'',
      'import base64, hashlib, json, os, shutil, subprocess, sys',
      'target, hid = os.path.realpath(sys.argv[1]), sys.argv[2]',
      'meta_dir = os.path.join(target, ".aux-handoff", hid)',
      'with open(os.path.join(meta_dir, "envelope.json"), "r", encoding="utf-8") as f:',
      '    env_doc = json.load(f)',
      'b = env_doc["bundle"]',
      'patch_touched = env_doc.get("patchTouched", [])',
      'patch_created = env_doc.get("patchCreated", [])',
      'git_env = dict(os.environ, GIT_TERMINAL_PROMPT="0", GIT_OPTIONAL_LOCKS="0", GIT_ALLOW_PROTOCOL="file", GIT_NO_LAZY_FETCH="1", GIT_CONFIG_COUNT="3", GIT_CONFIG_KEY_0="core.hooksPath", GIT_CONFIG_VALUE_0="/dev/null", GIT_CONFIG_KEY_1="core.fsmonitor", GIT_CONFIG_VALUE_1="false", GIT_CONFIG_KEY_2="core.symlinks", GIT_CONFIG_VALUE_2="false")',
      'def rgit(args, **kw):',
      '    return subprocess.run(["git", "-C", target] + args, env=git_env, **kw)',
      'state = {"created_files": [], "overwritten": [], "branch": None, "pre_head": None, "pre_branch": None, "pre_dirty_patch": None}',
      'def safe_rel(p):',
      '    if not p or p.startswith("/") or "\\\\" in p or "\\x00" in p:',
      '        raise RuntimeError("unsafe path: " + p)',
      '    parts = p.split("/")',
      '    if any(x in ("", ".", "..") or x.lower() == ".git" for x in parts):',
      '        raise RuntimeError("unsafe path: " + p)',
      '    cur = target',
      '    for part in parts:',
      '        cur = os.path.join(cur, part)',
      '        if os.path.islink(cur):',
      '            raise RuntimeError("symlink refused: " + p)',
      '    return cur',
      'try:',
      '    g = b.get("git")',
      '    if g:',
      '        is_repo = rgit(["rev-parse", "--is-inside-work-tree"], capture_output=True).returncode == 0',
      '        if is_repo:',
      '            state["pre_head"] = rgit(["rev-parse", "HEAD"], capture_output=True, text=True).stdout.strip() or None',
      '            state["pre_branch"] = rgit(["symbolic-ref", "--short", "-q", "HEAD"], capture_output=True, text=True).stdout.strip() or None',
      '            if state["pre_head"]:',
      '                pre_diff = rgit(["diff", "--binary", "HEAD"], capture_output=True, text=True)',
      '                if pre_diff.returncode == 0 and pre_diff.stdout:',
      '                    pdp = os.path.join(meta_dir, "pre-dirty.patch")',
      '                    with open(pdp, "w", encoding="utf-8") as pf:',
      '                        pf.write(pre_diff.stdout)',
      '                    state["pre_dirty_patch"] = pdp',
      '        if g.get("bundleBase64"):',
      '            bp = os.path.join(meta_dir, "repo.bundle")',
      '            with open(bp, "wb") as bf:',
      '                bf.write(base64.b64decode(g["bundleBase64"]))',
      '            if not is_repo:',
      '                rgit(["init"], check=True, capture_output=True)',
      '            short = "".join(c for c in hid if c.isalnum())[:12]',
      '            ref = "refs/aux/handoff/" + short',
      '            br = "aux/handoff-" + short',
      '            rgit(["bundle", "verify", bp], check=True, capture_output=True)',
      '            rgit(["fetch", bp, "HEAD:" + ref], check=True, capture_output=True)',
      '            if state.get("pre_dirty_patch"):',
      '                rgit(["reset", "--hard", "HEAD"], check=True, capture_output=True)',
      '            rgit(["checkout", "-B", br, ref], check=True, capture_output=True)',
      '            state["branch"] = br',
      '            state["ref"] = ref',
      '        if g.get("patch"):',
      '            for rel in patch_touched:',
      '                safe_rel(rel)',
      '            for rel in patch_created:',
      '                dest = safe_rel(rel)',
      '                if not os.path.exists(dest) and rel not in state["created_files"]:',
      '                    state["created_files"].append(rel)',
      '            rgit(["apply", "--whitespace=nowarn"], input=g["patch"], text=True, check=True, capture_output=True)',
      '        for uf in g.get("untrackedFiles", []):',
      '            dest = safe_rel(uf["path"])',
      '            raw = base64.b64decode(uf["contentBase64"])',
      '            if hashlib.sha256(raw).hexdigest() != uf["sha256"]:',
      '                raise RuntimeError("checksum mismatch: " + uf["path"])',
      '            os.makedirs(os.path.dirname(dest), exist_ok=True)',
      '            if os.path.exists(dest):',
      '                bk = os.path.join(meta_dir, f"ov-{len(state[\'overwritten\'])}.bin")',
      '                shutil.copy2(dest, bk)',
      '                state["overwritten"].append({"path": uf["path"], "backup": bk})',
      '            else:',
      '                state["created_files"].append(uf["path"])',
      '            with open(dest, "wb") as out:',
      '                out.write(raw)',
      '            os.chmod(dest, 0o755 if (int(uf.get("mode", 0o644)) & 0o111) else 0o644)',
      '    with open(os.path.join(meta_dir, "state.json"), "w", encoding="utf-8") as sf:',
      '        json.dump(state, sf)',
      'except Exception as exc:',
      '    for rel in state["created_files"]:',
      '        try: os.remove(os.path.join(target, rel))',
      '        except OSError: pass',
      '    if state.get("pre_branch"):',
      '        rgit(["reset", "--hard", "HEAD"], capture_output=True)',
      '        rgit(["checkout", "--force", state["pre_branch"]], capture_output=True)',
      '    elif state.get("pre_head"):',
      '        rgit(["reset", "--hard", "HEAD"], capture_output=True)',
      '        rgit(["checkout", "--force", "--detach", state["pre_head"]], capture_output=True)',
      '    if state.get("pre_head"):',
      '        rgit(["reset", "--hard", state["pre_head"]], capture_output=True)',
      '    if state.get("branch") and state["branch"] != state.get("pre_branch"):',
      '        rgit(["branch", "-D", state["branch"]], capture_output=True)',
      '    if state.get("ref"):',
      '        rgit(["update-ref", "-d", state["ref"]], capture_output=True)',
      '    if state.get("pre_dirty_patch") and os.path.exists(state["pre_dirty_patch"]):',
      '        with open(state["pre_dirty_patch"], "r", encoding="utf-8") as pf:',
      '            rgit(["apply", "--whitespace=nowarn"], input=pf.read(), text=True, capture_output=True)',
      '    for item in state["overwritten"]:',
      '        try: shutil.copy2(item["backup"], os.path.join(target, item["path"]))',
      '        except OSError: pass',
      '    sys.stderr.write(str(exc) + "\\n")',
      '    sys.exit(1)',
      'PY',
    ].join('\n');
    const result = await deps.ssh.transport.exec(profile, remoteScript, {input: payload, timeoutMs: 60_000});
    if (result.exitCode !== 0) {
      throw new Error(result.stderr.trim() || `SSH handoff failed on ${profile.name}.`);
    }
    return {remotePath: targetDir};
  }

  async function rollbackBundleViaSsh(profile: SshHostProfile, handoffId: string, remotePath: string): Promise<boolean> {
    if (!deps.ssh) return false;
    const safeRemotePath = validateRemotePath(remotePath);
    const script = [
      'set -eu',
      `TARGET=${expandRemoteHome(safeRemotePath)}`,
      `HANDOFF_ID=${shellQuote(handoffId)}`,
      'python3 - "$TARGET" "$HANDOFF_ID" <<\'PY\'',
      'import json, os, shutil, subprocess, sys',
      'target, hid = os.path.realpath(sys.argv[1]), sys.argv[2]',
      'meta_dir = os.path.join(target, ".aux-handoff", hid)',
      'state_path = os.path.join(meta_dir, "state.json")',
      'if not os.path.exists(state_path): sys.exit(0)',
      'git_env = dict(os.environ, GIT_TERMINAL_PROMPT="0", GIT_OPTIONAL_LOCKS="0", GIT_ALLOW_PROTOCOL="file", GIT_NO_LAZY_FETCH="1", GIT_CONFIG_COUNT="3", GIT_CONFIG_KEY_0="core.hooksPath", GIT_CONFIG_VALUE_0="/dev/null", GIT_CONFIG_KEY_1="core.fsmonitor", GIT_CONFIG_VALUE_1="false", GIT_CONFIG_KEY_2="core.symlinks", GIT_CONFIG_VALUE_2="false")',
      'def rgit(args, **kw):',
      '    return subprocess.run(["git", "-C", target] + args, env=git_env, **kw)',
      'with open(state_path, "r", encoding="utf-8") as f:',
      '    state = json.load(f)',
      'for rel in state.get("created_files", []):',
      '    try: os.remove(os.path.join(target, rel))',
      '    except OSError: pass',
      'if state.get("pre_branch"):',
      '    rgit(["reset", "--hard", "HEAD"], capture_output=True)',
      '    rgit(["checkout", "--force", state["pre_branch"]], capture_output=True)',
      'elif state.get("pre_head"):',
      '    rgit(["reset", "--hard", "HEAD"], capture_output=True)',
      '    rgit(["checkout", "--force", "--detach", state["pre_head"]], capture_output=True)',
      'if state.get("pre_head"):',
      '    rgit(["reset", "--hard", state["pre_head"]], capture_output=True)',
      'if state.get("branch") and state["branch"] != state.get("pre_branch"):',
      '    rgit(["branch", "-D", state["branch"]], capture_output=True)',
      'if state.get("ref"):',
      '    rgit(["update-ref", "-d", state["ref"]], capture_output=True)',
      'if state.get("pre_dirty_patch") and os.path.exists(state["pre_dirty_patch"]):',
      '    with open(state["pre_dirty_patch"], "r", encoding="utf-8") as pf:',
      '        rgit(["apply", "--whitespace=nowarn"], input=pf.read(), text=True, capture_output=True)',
      'for item in state.get("overwritten", []):',
      '    try: shutil.copy2(item["backup"], os.path.join(target, item["path"]))',
      '    except OSError: pass',
      'shutil.rmtree(meta_dir, ignore_errors=True)',
      'PY',
    ].join('\n');
    const res = await deps.ssh.transport.exec(profile, script, {timeoutMs: 30_000});
    return res.exitCode === 0;
  }

  async function listTargets(accountId: number): Promise<HandoffTarget[]> {
    const targets: HandoffTarget[] = [];
    if (deps.pairedHosts) {
      const paired = await deps.pairedHosts.listTargets(accountId);
      targets.push(...paired);
    }
    if (deps.ssh) {
      const connected = new Set(deps.ssh.transport.connectedHostIds());
      for (const host of deps.ssh.storeFor(accountId).list()) {
        targets.push({
          id: host.id,
          kind: 'ssh',
          name: host.name,
          detail: host.user ? `${host.user}@${host.host}` : host.host,
          available: true,
          route: connected.has(host.id) ? 'ssh' : 'ssh',
        });
      }
    }
    return targets;
  }

  async function prepareHandoff(accountId: number, sessionId: string, includeWorkingTree = true): Promise<HandoffPreparedSummary> {
    const session = deps.sessions.get(accountId, sessionId);
    if (!session) throw new Error('Chat not found.');
    const messages = await deps.sessions.listAllMessages(accountId, sessionId);
    return inspectThreadHandoff(session, messages, includeWorkingTree);
  }

  async function sendHandoff(accountId: number, input: {
    sessionId: string;
    targetKind: 'paired-host' | 'ssh';
    targetId: string;
    remotePath?: string;
    includeWorkingTree?: boolean;
    archiveSource?: boolean;
  }) {
    const session = deps.sessions.get(accountId, input.sessionId);
    if (!session) throw new Error('Chat not found.');
    const messages = await deps.sessions.listAllMessages(accountId, input.sessionId);
    const bundle = await createThreadHandoffBundle({
      session,
      messages,
      sourceMachine: deps.machineName(),
      ...(input.includeWorkingTree !== undefined ? {includeWorkingTree: input.includeWorkingTree} : {}),
    });

    const senderSnapshot: NonNullable<HandoffReceipt['senderSnapshot']> = {
      ...(session.title !== undefined ? {title: session.title} : {}),
      archivedAt: session.archivedAt instanceof Date ? session.archivedAt.toISOString() : (session.archivedAt ?? null),
      ...(session.runtimeConfig ? {runtimeConfig: structuredClone(session.runtimeConfig)} : {}),
    };

    let targetName = input.targetId;
    let remoteSessionId: string | undefined;
    let resolvedRemotePath = input.remotePath;

    if (input.targetKind === 'paired-host') {
      if (!deps.pairedHosts) throw new Error('Paired remote host handoff is unavailable.');
      const targets = await deps.pairedHosts.listTargets(accountId);
      const target = targets.find(item => item.kind === 'paired-host' && item.id === input.targetId);
      targetName = target?.name ?? input.targetId;
      const reply = await deps.pairedHosts.sendBundle(accountId, input.targetId, bundle, input.remotePath ? {remotePath: input.remotePath} : undefined);
      remoteSessionId = reply.sessionId;
      resolvedRemotePath = reply.cwd ?? resolvedRemotePath;
    } else {
      if (!deps.ssh) throw new Error('SSH environments are not available.');
      const profile = deps.ssh.storeFor(accountId).get(input.targetId);
      if (!profile) throw new Error('Saved SSH host not found.');
      targetName = profile.name;
      const reply = await sendBundleViaSsh(profile, bundle, input.remotePath);
      resolvedRemotePath = reply.remotePath;
    }

    const receipt: HandoffReceipt = {
      handoffId: bundle.handoffId,
      role: 'sender',
      status: 'active',
      createdAt: new Date().toISOString(),
      sessionId: session.id,
      targetKind: input.targetKind,
      targetId: input.targetId,
      targetName,
      ...(remoteSessionId ? {remoteSessionId} : {}),
      ...(resolvedRemotePath ? {remotePath: resolvedRemotePath} : {}),
      bytesTransferred: bundle.totalBytes,
      senderSnapshot,
    };

    try {
      deps.sessions.update(accountId, session.id, {
        runtimeConfig: {
          ...(session.runtimeConfig ?? {}),
          handoff: {
            handoffId: bundle.handoffId,
            direction: 'sent',
            targetKind: input.targetKind,
            targetId: input.targetId,
            targetName,
            ...(remoteSessionId ? {remoteSessionId} : {}),
            ...(resolvedRemotePath ? {remotePath: resolvedRemotePath} : {}),
            sentAt: receipt.createdAt,
          },
        },
      });
      if (input.archiveSource) deps.sessions.archive?.(accountId, session.id);
      saveReceipt(accountId, receipt);
    } catch (error) {
      // Roll back both sender state and remote receiver if post-transfer persistence fails.
      try {
        deps.sessions.update(accountId, session.id, {runtimeConfig: senderSnapshot.runtimeConfig ?? {}});
        if (input.archiveSource && !senderSnapshot.archivedAt) deps.sessions.unarchive?.(accountId, session.id);
      } catch {}
      if (input.targetKind === 'paired-host' && deps.pairedHosts) {
        await deps.pairedHosts.rollbackRemote(accountId, input.targetId, bundle.handoffId).catch(() => undefined);
      } else if (input.targetKind === 'ssh' && deps.ssh && resolvedRemotePath) {
        const profile = deps.ssh.storeFor(accountId).get(input.targetId);
        if (profile) await rollbackBundleViaSsh(profile, bundle.handoffId, resolvedRemotePath).catch(() => undefined);
      }
      throw error;
    }

    return {
      handoffId: bundle.handoffId,
      status: 'completed' as const,
      targetKind: input.targetKind,
      targetId: input.targetId,
      targetName,
      ...(remoteSessionId ? {remoteSessionId} : {}),
      ...(resolvedRemotePath ? {remotePath: resolvedRemotePath} : {}),
      bytesTransferred: bundle.totalBytes,
      canRollback: true,
    };
  }

  async function rollbackHandoff(accountId: number, handoffId: string): Promise<{
    handoffId: string;
    role: 'sender' | 'receiver';
    rolledBack: boolean;
    remoteRolledBack?: boolean;
    restoredSessionId?: string;
    details: string[];
  }> {
    const receipt = storeFor(accountId).read().receipts[handoffId];
    if (!receipt) throw new Error('Handoff receipt not found.');
    if (receipt.status === 'rolled_back') {
      return {
        handoffId,
        role: receipt.role,
        rolledBack: true,
        restoredSessionId: receipt.sessionId,
        details: ['Handoff was already rolled back.'],
      };
    }

    if (receipt.role === 'receiver') {
      const details = await rollbackReceiverState(accountId, receipt);
      saveReceipt(accountId, {...receipt, status: 'rolled_back', rolledBackAt: new Date().toISOString()});
      return {handoffId, role: 'receiver', rolledBack: true, details};
    }

    // Sender rollback: undo on remote peer/SSH first (best-effort), then restore local thread state.
    const details: string[] = [];
    let remoteRolledBack = false;
    if (receipt.targetKind === 'paired-host' && receipt.targetId && deps.pairedHosts) {
      try {
        const remote = await deps.pairedHosts.rollbackRemote(accountId, receipt.targetId, handoffId);
        remoteRolledBack = remote.rolledBack;
        details.push(remoteRolledBack ? `Rolled back receiver on ${receipt.targetName ?? receipt.targetId}` : 'Receiver had nothing left to roll back');
      } catch (error) {
        details.push(`Remote rollback could not reach ${receipt.targetName ?? receipt.targetId}: ${error instanceof Error ? error.message : String(error)}`);
      }
    } else if (receipt.targetKind === 'ssh' && receipt.targetId && receipt.remotePath && deps.ssh) {
      const profile = deps.ssh.storeFor(accountId).get(receipt.targetId);
      if (profile) {
        remoteRolledBack = await rollbackBundleViaSsh(profile, handoffId, receipt.remotePath).catch(() => false);
        details.push(remoteRolledBack ? `Rolled back remote SSH handoff on ${profile.name}` : `Could not roll back remote SSH handoff on ${profile.name}`);
      }
    }

    const snap = receipt.senderSnapshot;
    const current = deps.sessions.get(accountId, receipt.sessionId);
    if (current && snap) {
      deps.sessions.update(accountId, receipt.sessionId, {
        ...(snap.title !== undefined ? {title: snap.title} : {}),
        runtimeConfig: snap.runtimeConfig ?? {},
      });
      if (!snap.archivedAt && current.archivedAt) {
        deps.sessions.unarchive?.(accountId, receipt.sessionId);
      }
      details.push(`Restored local thread ${receipt.sessionId}`);
    }
    saveReceipt(accountId, {...receipt, status: 'rolled_back', rolledBackAt: new Date().toISOString()});
    return {
      handoffId,
      role: 'sender',
      rolledBack: true,
      remoteRolledBack,
      restoredSessionId: receipt.sessionId,
      details,
    };
  }

  function history(accountId: number, sessionId?: string) {
    return Object.values(storeFor(accountId).read().receipts)
      .filter(receipt => !sessionId || receipt.sessionId === sessionId)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .map(({handoffId, role, status, createdAt, rolledBackAt, sessionId: sid, targetKind, targetId, targetName, remoteSessionId, remotePath, bytesTransferred}) => ({
        handoffId,
        role,
        status,
        createdAt,
        ...(rolledBackAt ? {rolledBackAt} : {}),
        sessionId: sid,
        ...(targetKind ? {targetKind} : {}),
        ...(targetId ? {targetId} : {}),
        ...(targetName ? {targetName} : {}),
        ...(remoteSessionId ? {remoteSessionId} : {}),
        ...(remotePath ? {remotePath} : {}),
        ...(bytesTransferred !== undefined ? {bytesTransferred} : {}),
      }));
  }

  return {
    listTargets,
    prepareHandoff,
    sendHandoff,
    receiveHandoff,
    receiveHandoffChunk,
    rollbackHandoff,
    history,
  };
}

export type ThreadHandoffManager = ReturnType<typeof createThreadHandoffManager>;
