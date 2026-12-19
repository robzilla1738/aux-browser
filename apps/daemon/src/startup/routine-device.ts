import {randomUUID} from 'node:crypto';
import {readlinkSync, statSync} from 'node:fs';

const CANONICAL_IANA = /^(?:UTC|(?:Africa|America|Antarctica|Arctic|Asia|Atlantic|Australia|Europe|Indian|Pacific)\/[A-Za-z0-9_+-]+(?:\/[A-Za-z0-9_+-]+)?)$/;
const ZONEINFO_DIRS = ['/var/db/timezone/zoneinfo', '/usr/share/zoneinfo'];
const hasZone = (zone: string) => ZONEINFO_DIRS.some(dir => {
  try {
    return statSync(`${dir}/${zone}`).isFile();
  } catch {
    return false;
  }
});

/** Resolves the Mac's IANA timezone without forcing V8 to load the ~7 ms ICU locale table on cold start. */
export function localTimeZone(): string {
  const envTz = process.env.TZ?.trim();
  if (envTz) {
    const candidate = envTz.startsWith(':') ? envTz.slice(1) : envTz;
    if (CANONICAL_IANA.test(candidate) && (candidate === 'UTC' || hasZone(candidate))) return candidate;
  } else {
    try {
      const target = readlinkSync('/etc/localtime');
      const idx = target.indexOf('/zoneinfo/');
      if (idx >= 0) {
        const candidate = target.slice(idx + 10);
        if (CANONICAL_IANA.test(candidate)) return candidate;
      }
    } catch {}
  }
  return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
}

type Settings = {
  get(key: string): unknown;
  set(key: string, update: (value: unknown) => unknown): unknown;
  setAsync?(key: string, update: (value: unknown) => unknown): Promise<unknown>;
  setManyAsync?(entries: readonly [string, (value: unknown) => unknown][]): Promise<unknown>;
};
export async function ensureRoutineDeviceAsync(store: Settings) {
  const needsTimezone = typeof store.get('timezone') !== 'string';
  const current = store.get('routineDeviceId');
  const needsDevice = typeof current !== 'string' || !current.trim();
  if (!needsTimezone && !needsDevice) return store;
  const updates: [string, (value: unknown) => unknown][] = [];
  if (needsTimezone) updates.push(['timezone', value => typeof value === 'string' ? value : localTimeZone()]);
  if (needsDevice) updates.push(['routineDeviceId', value => typeof value === 'string' && value.trim() ? value : `local:${randomUUID()}`]);
  if (updates.length > 1 && store.setManyAsync) {
    await store.setManyAsync(updates);
    return store;
  }
  const write = (key: string, update: (value: unknown) => unknown) => store.setAsync ? store.setAsync(key, update) : Promise.resolve(store.set(key, update));
  for (const [key, update] of updates) await write(key, update);
  return store;
}
