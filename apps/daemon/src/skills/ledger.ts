/* See THIRD_PARTY.md for applicable source credits. */
import {createHash, randomBytes} from 'node:crypto';
import {appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import {Skills, slugifySkillFolderName} from './skills.ts';

export const LEDGER_FILE = '.curator_ledger.jsonl';
export const BACKUP_BLOBS_DIR = path.join('.curator_backups', 'blobs');

export type SkillLedgerAction = 'create' | 'patch' | 'write_file' | 'remove_file' | 'rollback';
export type SkillLedgerActor = 'agent' | 'background_review' | 'user';

export interface SkillLedgerEntry {
  id: string;
  timestamp: number;
  action: SkillLedgerAction;
  skillName: string;
  /** Relative path from `skillsDir` to the skill directory (e.g. `user/my-skill`). */
  skillDir: string;
  actor: SkillLedgerActor;
  sessionId?: string;
  summary?: string;
  /** File snapshots relative to `skillDir`: SHA-256 hex digest or `null` when absent. */
  before: Record<string, string | null>;
  after: Record<string, string | null>;
  rolledBackEntryId?: string;
}

export interface RollbackResult {
  rolledBackEntryId: string;
  rollbackLedgerId: string;
  skillName: string;
  skillDir: string;
  restoredFiles: string[];
  removedFiles: string[];
}

export const sha256Hex = (data: Buffer | string): string =>
  createHash('sha256').update(data).digest('hex');

const ledgerPathOf = (skillsDir: string) => path.join(skillsDir, LEDGER_FILE);
const blobsDirOf = (skillsDir: string) => path.join(skillsDir, BACKUP_BLOBS_DIR);
const blobPathOf = (skillsDir: string, hash: string) => {
  if (!/^[a-f0-9]{64}$/.test(hash)) throw new Error(`Invalid blob hash: ${hash}`);
  return path.join(blobsDirOf(skillsDir), hash);
};

export function storeBackupBlob(
  skillsDir: string,
  content: Buffer | string,
  write: <R>(work: () => R) => R = work => work(),
): string {
  const bytes = typeof content === 'string' ? Buffer.from(content, 'utf8') : content;
  const hash = sha256Hex(bytes);
  const target = blobPathOf(skillsDir, hash);
  if (!existsSync(target)) {
    write(() => {
      mkdirSync(path.dirname(target), {recursive: true});
      writeFileSync(target, bytes);
    });
  }
  return hash;
}

export function readBackupBlob(skillsDir: string, hash: string): Buffer {
  const target = blobPathOf(skillsDir, hash);
  if (!existsSync(target)) throw new Error(`Missing skill backup blob: ${hash}`);
  return readFileSync(target);
}

function listRelativeFiles(folder: string, prefix = ''): string[] {
  if (!existsSync(folder)) return [];
  const files: string[] = [];
  for (const entry of readdirSync(folder, {withFileTypes: true}).sort((a, b) => a.name.localeCompare(b.name))) {
    if (entry.name.startsWith('.')) continue;
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    const full = path.join(folder, entry.name);
    if (entry.isDirectory()) files.push(...listRelativeFiles(full, rel));
    else if (entry.isFile()) files.push(rel);
  }
  return files;
}

/** Captures every non-dot file under `skillFolder` into the content-addressed blob store. */
export function snapshotSkillDirectory(
  skillsDir: string,
  skillFolder: string,
  write: <R>(work: () => R) => R = work => work(),
): Record<string, string> {
  const snapshot: Record<string, string> = {};
  if (!existsSync(skillFolder) || !statSync(skillFolder).isDirectory()) return snapshot;
  for (const rel of listRelativeFiles(skillFolder)) {
    const bytes = readFileSync(path.join(skillFolder, rel));
    snapshot[rel] = storeBackupBlob(skillsDir, bytes, write);
  }
  return snapshot;
}

/** Produces minimal before/after diff maps for ledger storage (only changed, added, or removed files). */
export function diffSnapshots(
  beforeAll: Readonly<Record<string, string>>,
  afterAll: Readonly<Record<string, string>>,
): {before: Record<string, string | null>; after: Record<string, string | null>} {
  const before: Record<string, string | null> = {};
  const after: Record<string, string | null> = {};
  const allKeys = new Set([...Object.keys(beforeAll), ...Object.keys(afterAll)]);
  for (const key of [...allKeys].sort()) {
    const prev = beforeAll[key] ?? null;
    const next = afterAll[key] ?? null;
    if (prev !== next) {
      before[key] = prev;
      after[key] = next;
    }
  }
  return {before, after};
}

export function createLedgerEntryId(now = Date.now()): string {
  return `skl-${now.toString(36)}-${randomBytes(4).toString('hex')}`;
}

export function appendLedgerEntry(
  skillsDir: string,
  entry: Omit<SkillLedgerEntry, 'id' | 'timestamp'> & {id?: string; timestamp?: number},
  write: <R>(work: () => R) => R = work => work(),
): SkillLedgerEntry {
  const timestamp = entry.timestamp ?? Date.now();
  const full: SkillLedgerEntry = {
    ...entry,
    id: entry.id ?? createLedgerEntryId(timestamp),
    timestamp,
  };
  const file = ledgerPathOf(skillsDir);
  write(() => {
    mkdirSync(path.dirname(file), {recursive: true});
    appendFileSync(file, `${JSON.stringify(full)}\n`, 'utf8');
  });
  return full;
}

function matchesSkillName(entry: SkillLedgerEntry, wanted: string): boolean {
  const trimmed = wanted.trim();
  if (!trimmed) return true;
  if (entry.skillName === trimmed) return true;
  if (entry.skillName.toLowerCase() === trimmed.toLowerCase()) return true;
  const wantedSlug = slugifySkillFolderName(trimmed);
  if (slugifySkillFolderName(entry.skillName) === wantedSlug) return true;
  return path.posix.basename(entry.skillDir.replace(/\\/g, '/')) === wantedSlug;
}

/** Reads ledger entries newest-first (optionally filtered by skillName or folder slug, and limited). */
export function readLedgerEntries(
  skillsDir: string,
  options: {skillName?: string | undefined; limit?: number | undefined} = {},
): SkillLedgerEntry[] {
  const file = ledgerPathOf(skillsDir);
  if (!existsSync(file)) return [];
  const entries: SkillLedgerEntry[] = [];
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed) as SkillLedgerEntry;
      if (typeof parsed.id !== 'string' || typeof parsed.skillDir !== 'string') continue;
      if (options.skillName && !matchesSkillName(parsed, options.skillName)) continue;
      entries.push(parsed);
    } catch {
      // Ignore corrupt trailing line so valid history remains recoverable.
    }
  }
  entries.reverse();
  return options.limit !== undefined && options.limit > 0 ? entries.slice(0, options.limit) : entries;
}

function assertRelativeWithin(root: string, rel: string): string {
  const resolved = path.resolve(root, rel);
  const check = path.relative(path.resolve(root), resolved);
  if (!check || check.startsWith('..') || path.isAbsolute(check)) {
    throw new Error(`Ledger path escapes target directory: ${rel}`);
  }
  return resolved;
}

function pruneEmptyParents(dir: string, stopAt: string): void {
  let current = path.resolve(dir);
  const boundary = path.resolve(stopAt);
  while (current !== boundary && current.startsWith(`${boundary}${path.sep}`)) {
    try {
      if (readdirSync(current).filter(name => name !== '.usage.json').length > 0) return;
      rmSync(current, {recursive: true, force: true});
    } catch {
      return;
    }
    current = path.dirname(current);
  }
}

/** 1-click undo helper: restores files recorded in `entry.before` from content-addressed blobs. */
export function rollbackSkillMutation(
  skillsDir: string,
  options: {
    entryId?: string | undefined;
    skillName?: string | undefined;
    actor?: SkillLedgerActor | undefined;
    sessionId?: string | undefined;
    write?: (<R>(work: () => R) => R) | undefined;
  } = {},
): RollbackResult {
  const write = options.write ?? (work => work());
  const entries = readLedgerEntries(skillsDir, {skillName: options.skillName});
  const target = options.entryId
    ? entries.find(entry => entry.id === options.entryId)
    : entries.find(entry => entry.action !== 'rollback');
  if (!target) {
    throw new Error(options.entryId ? `Skill ledger entry not found: ${options.entryId}` : 'No skill mutation found to roll back.');
  }

  const skillFolder = assertRelativeWithin(skillsDir, target.skillDir);
  const beforeAll = snapshotSkillDirectory(skillsDir, skillFolder, write);
  const restoredFiles: string[] = [];
  const removedFiles: string[] = [];

  write(() => {
    for (const [rel, hash] of Object.entries(target.before)) {
      const file = assertRelativeWithin(skillFolder, rel);
      if (hash === null) {
        if (existsSync(file)) {
          rmSync(file, {force: true});
          removedFiles.push(rel);
        }
      } else {
        const bytes = readBackupBlob(skillsDir, hash);
        mkdirSync(path.dirname(file), {recursive: true});
        writeFileSync(file, bytes);
        restoredFiles.push(rel);
      }
    }
    if (existsSync(skillFolder) && listRelativeFiles(skillFolder).length === 0) {
      rmSync(skillFolder, {recursive: true, force: true});
    } else if (existsSync(skillFolder)) {
      for (const rel of removedFiles) pruneEmptyParents(path.dirname(path.join(skillFolder, rel)), skillFolder);
    }
  });

  const afterAll = snapshotSkillDirectory(skillsDir, skillFolder, write);
  const diff = diffSnapshots(beforeAll, afterAll);
  const record = appendLedgerEntry(
    skillsDir,
    {
      action: 'rollback',
      skillName: target.skillName,
      skillDir: target.skillDir,
      actor: options.actor ?? 'user',
      ...(options.sessionId ? {sessionId: options.sessionId} : {}),
      summary: `Rolled back ${target.id} (${target.action})`,
      before: diff.before,
      after: diff.after,
      rolledBackEntryId: target.id,
    },
    write,
  );
  Skills.clearSharedCache();
  return {
    rolledBackEntryId: target.id,
    rollbackLedgerId: record.id,
    skillName: target.skillName,
    skillDir: target.skillDir,
    restoredFiles: restoredFiles.sort(),
    removedFiles: removedFiles.sort(),
  };
}
