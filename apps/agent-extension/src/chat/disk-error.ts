export const DISK_FULL = 'database or disk is full';

export function isFullDiskError(message: string) {
  const lower = message.toLowerCase();
  return lower.includes(DISK_FULL) || /\b(?:enospc|sqlite_full)\b/.test(lower) || lower.includes('no space left on device');
}
