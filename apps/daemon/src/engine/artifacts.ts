import {readdirSync, statSync} from 'node:fs';
import path from 'node:path';

type Change = {type: string; path: string; linesAdded?: number; linesDeleted?: number; [field: string]: unknown};
export type ArtifactsSnapshot = {at: number; names: Set<string>};
const GRACE_MS = 1000;

const files = (dir: string): {name: string; mtimeMs: number}[] => {
  try {
    return readdirSync(dir, {withFileTypes: true}).filter(entry => entry.isFile() && !entry.name.startsWith('.'))
      .map(entry => ({name: entry.name, mtimeMs: statSync(path.join(dir, entry.name)).mtimeMs}));
  } catch {
    return [];
  }
};

/** What the folder holds as a turn begins. */
export const artifactsSnapshot = (dir: string, now = Date.now()): ArtifactsSnapshot => ({at: now, names: new Set(files(dir).map(file => file.name))});

/** The folder's files written since the turn began. */
export const artifactChanges = (dir: string, snapshot: ArtifactsSnapshot): Change[] =>
  files(dir).filter(file => file.mtimeMs >= snapshot.at - GRACE_MS).map(file => ({type: snapshot.names.has(file.name) ? 'updated' : 'created', path: `artifacts/${file.name}`}));

/** One entry a path: `created` wins over any other report, and the line counts add up. */
export function mergeFilesChanged(changes: readonly Change[]): Change[] {
  const byPath = new Map<string, Change>();
  for (const change of changes) {
    const was = byPath.get(change.path);
    if (!was) {
      byPath.set(change.path, {...change});
      continue;
    }
    const sum = (field: 'linesAdded' | 'linesDeleted') => (was[field] === undefined && change[field] === undefined ? {} : {[field]: (was[field] ?? 0) + (change[field] ?? 0)});
    byPath.set(change.path, {...was, ...change, type: was.type === 'created' || change.type === 'created' ? 'created' : change.type, ...sum('linesAdded'), ...sum('linesDeleted')});
  }
  return [...byPath.values()];
}
