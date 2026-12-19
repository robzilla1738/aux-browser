// Procedural skill usage sidecar lifecycle (active -> stale -> archived, plus pinned).
// Stored as `.usage.json` inside each skill folder (ignored by skill discovery & Settings file lists),
// or `.<name>.usage.json` beside loose `.md` skills.
import {randomBytes} from 'node:crypto';
import {existsSync, mkdirSync, readFileSync, renameSync, writeFileSync} from 'node:fs';
import path from 'node:path';

let usageTmpSeq = 0;

export type SkillLifecycleState = 'active' | 'stale' | 'archived';

export interface SkillUsageRecord {
  skillName: string;
  state: SkillLifecycleState;
  pinned: boolean;
  createdAt: number;
  updatedAt: number;
  lastUsedAt: number | null;
  lastLoadedAt: number | null;
  loadCount: number;
  invocations: number;
  successCount: number;
  failureCount: number;
  archivedAt: number | null;
}

export interface SkillLifecycleThresholds {
  staleAfterMs?: number;
  archiveAfterMs?: number;
}

export const DEFAULT_STALE_AFTER_MS = 30 * 24 * 60 * 60 * 1000;
export const DEFAULT_ARCHIVE_AFTER_MS = 90 * 24 * 60 * 60 * 1000;

/** Sidecar path for either a skill folder (`<folder>/.usage.json`) or a loose `.md` file. */
export function usageSidecarPath(skillPath: string): string {
  if (skillPath.endsWith('.md')) {
    const base = path.basename(skillPath);
    if (base === 'SKILL.md') return path.join(path.dirname(skillPath), '.usage.json');
    return path.join(path.dirname(skillPath), `.${base.slice(0, -3)}.usage.json`);
  }
  return path.join(skillPath, '.usage.json');
}

export function defaultSkillUsage(skillName: string, now = Date.now()): SkillUsageRecord {
  return {
    skillName,
    state: 'active',
    pinned: false,
    createdAt: now,
    updatedAt: now,
    lastUsedAt: null,
    lastLoadedAt: null,
    loadCount: 0,
    invocations: 0,
    successCount: 0,
    failureCount: 0,
    archivedAt: null,
  };
}

function isLifecycleState(value: unknown): value is SkillLifecycleState {
  return value === 'active' || value === 'stale' || value === 'archived';
}

const finiteOr = (value: unknown, fallback: number): number => typeof value === 'number' && Number.isFinite(value) ? value : fallback;
const nullableTime = (value: unknown): number | null => typeof value === 'number' && Number.isFinite(value) ? value : null;

export function readSkillUsage(skillPath: string, skillName: string, now = Date.now()): SkillUsageRecord {
  const file = usageSidecarPath(skillPath);
  if (!existsSync(file)) return defaultSkillUsage(skillName, now);
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
    return {
      skillName: typeof raw.skillName === 'string' && raw.skillName ? raw.skillName : skillName,
      state: isLifecycleState(raw.state) ? raw.state : 'active',
      pinned: raw.pinned === true,
      createdAt: finiteOr(raw.createdAt, now),
      updatedAt: finiteOr(raw.updatedAt, now),
      lastUsedAt: nullableTime(raw.lastUsedAt),
      lastLoadedAt: nullableTime(raw.lastLoadedAt),
      loadCount: Math.max(0, Math.trunc(finiteOr(raw.loadCount, 0))),
      invocations: Math.max(0, Math.trunc(finiteOr(raw.invocations, 0))),
      successCount: Math.max(0, Math.trunc(finiteOr(raw.successCount, 0))),
      failureCount: Math.max(0, Math.trunc(finiteOr(raw.failureCount, 0))),
      archivedAt: nullableTime(raw.archivedAt),
    };
  } catch {
    return defaultSkillUsage(skillName, now);
  }
}

export function writeSkillUsage(
  skillPath: string,
  record: SkillUsageRecord,
  write: <R>(work: () => R) => R = work => work(),
): void {
  const file = usageSidecarPath(skillPath);
  const tmp = `${file}.${process.pid}.${Date.now()}.${++usageTmpSeq}.${randomBytes(4).toString('hex')}.tmp`;
  write(() => {
    mkdirSync(path.dirname(file), {recursive: true});
    writeFileSync(tmp, `${JSON.stringify(record, null, 2)}\n`, 'utf8');
    renameSync(tmp, file);
  });
}

/** Computes the lifecycle transition (`active -> stale -> archived`) without mutating on disk. */
export function evaluateSkillLifecycle(
  record: SkillUsageRecord,
  now = Date.now(),
  thresholds: SkillLifecycleThresholds = {},
): SkillUsageRecord {
  const staleAfterMs = thresholds.staleAfterMs ?? DEFAULT_STALE_AFTER_MS;
  const archiveAfterMs = Math.max(staleAfterMs, thresholds.archiveAfterMs ?? DEFAULT_ARCHIVE_AFTER_MS);
  if (record.pinned) {
    if (record.state === 'active' && record.archivedAt === null) return record;
    return {...record, state: 'active', archivedAt: null, updatedAt: now};
  }
  const reference = record.lastUsedAt ?? record.lastLoadedAt ?? record.updatedAt ?? record.createdAt;
  const idleMs = Math.max(0, now - reference);
  let nextState: SkillLifecycleState = record.state;
  if (idleMs >= archiveAfterMs) nextState = 'archived';
  else if (idleMs >= staleAfterMs) nextState = record.state === 'archived' ? 'archived' : 'stale';
  else if (record.state === 'stale') nextState = 'active';
  if (nextState === record.state) return record;
  return {
    ...record,
    state: nextState,
    archivedAt: nextState === 'archived' ? (record.archivedAt ?? now) : null,
    updatedAt: now,
  };
}

export function recordSkillUsage(
  skillPath: string,
  skillName: string,
  event: {kind: 'load' | 'invoke' | 'mutate'; outcome?: 'success' | 'failure' | undefined; now?: number | undefined},
  write: <R>(work: () => R) => R = work => work(),
): SkillUsageRecord {
  const now = event.now ?? Date.now();
  const current = readSkillUsage(skillPath, skillName, now);
  const next: SkillUsageRecord = {
    ...current,
    skillName,
    state: 'active',
    archivedAt: null,
    updatedAt: now,
    lastLoadedAt: event.kind === 'load' ? now : current.lastLoadedAt,
    lastUsedAt: event.kind === 'invoke' || event.kind === 'mutate' ? now : current.lastUsedAt,
    loadCount: current.loadCount + (event.kind === 'load' ? 1 : 0),
    invocations: current.invocations + (event.kind === 'invoke' ? 1 : 0),
    successCount: current.successCount + (event.outcome === 'success' ? 1 : 0),
    failureCount: current.failureCount + (event.outcome === 'failure' ? 1 : 0),
  };
  writeSkillUsage(skillPath, next, write);
  return next;
}

export function setSkillPinned(
  skillPath: string,
  skillName: string,
  pinned: boolean,
  {now = Date.now(), write = work => work()}: {now?: number; write?: <R>(work: () => R) => R} = {},
): SkillUsageRecord {
  const current = readSkillUsage(skillPath, skillName, now);
  const next: SkillUsageRecord = {
    ...current,
    pinned,
    state: pinned ? 'active' : current.state,
    archivedAt: pinned ? null : current.archivedAt,
    updatedAt: now,
  };
  writeSkillUsage(skillPath, next, write);
  return next;
}

export function transitionSkillLifecycle(
  skillPath: string,
  skillName: string,
  {now = Date.now(), thresholds, write = work => work()}: {now?: number; thresholds?: SkillLifecycleThresholds; write?: <R>(work: () => R) => R} = {},
): SkillUsageRecord {
  const current = readSkillUsage(skillPath, skillName, now);
  const evaluated = evaluateSkillLifecycle(current, now, thresholds);
  if (evaluated !== current) writeSkillUsage(skillPath, evaluated, write);
  return evaluated;
}
