// Persistent V8 compile-cache maintenance: flushes newly compiled bytecode on idle (releasing
// in-memory CachedData buffers early and surviving unclean exits) and safely prunes stale
// version-keyed sibling directories under `compileCacheRoot` (e.g.
// `~/Library/Caches/dev.aux.daemon-compile-cache` in packaged mode or `<cacheHome>/daemon-compile-cache`
// in standalone `AUX_HOME` runs).
import {createHash} from 'node:crypto';
import {readFileSync, realpathSync} from 'node:fs';
import {lstat, readdir, rm} from 'node:fs/promises';
import {enableCompileCache, getCompileCacheDir} from 'node:module';
import path from 'node:path';

const BUILD_KEY_RE = /^[0-9a-f]{16}$/;

/** Enables V8 compile cache for standalone (non-native) launches; packaged Aux enables it natively in C++. */
export function enableStandaloneCompileCache(compileCacheRoot: string, entryFile: string): void {
  if (getCompileCacheDir()) return;
  try {
    enableCompileCache(`${compileCacheRoot}/${createHash('sha256').update(readFileSync(entryFile)).digest('hex').slice(0, 16)}`);
  } catch {}
}

function canonicalPath(target: string): string {
  try {
    return realpathSync(target);
  } catch {
    return path.resolve(target);
  }
}

/** Extracts the active 16-hex build key from Node's compile-cache directory when it lives directly under `compileCacheRoot`. */
export function activeCompileCacheKey(compileCacheRoot: string, compileCacheDir: string | undefined): string | undefined {
  if (!compileCacheDir) return undefined;
  const root = canonicalPath(compileCacheRoot);
  const parent = path.dirname(canonicalPath(compileCacheDir));
  if (path.dirname(parent) !== root) return undefined;
  const key = path.basename(parent);
  return BUILD_KEY_RE.test(key) ? key : undefined;
}

/** Safely removes stale 16-hex sibling cache directories under `compileCacheRoot`, never following symlinks. */
export async function pruneStaleCompileCaches(compileCacheRoot: string, activeKey: string | undefined): Promise<string[]> {
  if (!activeKey || !BUILD_KEY_RE.test(activeKey)) return [];
  const root = path.resolve(compileCacheRoot);
  let rootStat;
  try {
    rootStat = await lstat(root);
  } catch {
    return [];
  }
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) return [];
  let entries;
  try {
    entries = await readdir(root, {withFileTypes: true});
  } catch {
    return [];
  }
  const removed: string[] = [];
  for (const entry of entries) {
    if (entry.isSymbolicLink() || !entry.isDirectory()) continue;
    if (!BUILD_KEY_RE.test(entry.name) || entry.name === activeKey) continue;
    const target = path.join(root, entry.name);
    try {
      const targetStat = await lstat(target);
      if (targetStat.isSymbolicLink() || !targetStat.isDirectory()) continue;
      await rm(target, {recursive: true, force: true});
      removed.push(entry.name);
    } catch {
      // Best-effort cleanup of stale derived cache entries.
    }
  }
  return removed;
}

/** Flushes active V8 compile-cache entries to disk and prunes stale version-keyed cache directories. */
export async function maintainCompileCache(compileCacheRoot: string): Promise<{flushed: boolean; removed: string[]}> {
  const mod = process.getBuiltinModule?.('node:module') as typeof import('node:module') | undefined;
  const activeDir = mod?.getCompileCacheDir?.();
  let flushed = false;
  if (activeDir && typeof mod?.flushCompileCache === 'function') {
    try {
      mod.flushCompileCache();
      flushed = true;
    } catch {
      // Best-effort flush; Node still persists on clean exit.
    }
  }
  const activeKey = activeCompileCacheKey(compileCacheRoot, activeDir);
  const removed = await pruneStaleCompileCaches(compileCacheRoot, activeKey);
  return {flushed, removed};
}
