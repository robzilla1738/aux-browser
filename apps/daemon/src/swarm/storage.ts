// Storage is shared even when source checkouts are isolated. These readings are
// advisory; an inaccessible or unmounted folder should never prevent a run.
import {statfs} from 'node:fs/promises';

export const LOW_STORAGE_BYTES = 20_000_000_000;

export async function availableBytes(folder: string): Promise<number | undefined> {
  if (!folder) return undefined;
  // Never wait on a slow mount to deliver a brief or refresh status.
  let timer: NodeJS.Timeout | undefined;
  try {
    const stats = await Promise.race([
      statfs(folder),
      new Promise<undefined>(resolve => { timer = setTimeout(() => resolve(undefined), 500); }),
    ]);
    if (!stats) return undefined;
    const {bavail, bsize} = stats;
    if (bsize > 0 && Number.isFinite(bavail * bsize)) return Math.max(0, bavail * bsize);
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
  }
  return undefined;
}

export function storageNote(workspace: number | undefined, daemon: number | undefined): string {
  const readings = [workspace, daemon].filter((n): n is number => n !== undefined);
  if (!readings.length) return '';
  const label = (bytes: number) => bytes < 100_000_000 ? '<0.1 GB' : (Math.floor(bytes / 100_000_000) / 10).toFixed(1) + ' GB';
  const free = [workspace !== undefined && 'workspace ' + label(workspace), daemon !== undefined && 'Aux ' + label(daemon)];
  const warning = Math.min(...readings) < LOW_STORAGE_BYTES
    ? ' Low disk space can disconnect Aux. Coordinate one build at a time, reuse caches and report pressure on the board. Keep source work moving.'
    : '';
  return 'Available local disk space (' + free.filter(Boolean).join(', ') + ').' + warning;
}

export async function storageContext(folder: string, boardDir: string) {
  const [workspace, daemon] = await Promise.all([availableBytes(folder), availableBytes(boardDir)]);
  return storageNote(workspace, daemon);
}
