import {existsSync, rmSync} from 'node:fs';
import path from 'node:path';
import type {Logger} from '../log.ts';
import type {NativeRun} from '../native-host.ts';

export const REPAIR_REFUSED = 'Installation repair requires coordinated authority migration';

export function ensureInstallationKey(run: NativeRun | undefined, {controlHome, logger, write = work => work()}: {
  controlHome: string; logger: Pick<Logger, 'alert' | 'info' | 'error'>; write?: <R>(work: () => R) => R;
}): void {
  // 1. No helper: reported, and start-up goes on (token exchange will fail).
  if (!run) {
    logger.alert('daemon.native-helper.failed', {helper: 'installation', operation: 'startup'});
    logger.alert('[Installation] Native helper unavailable. The daemon may be unable to complete authentication.');
    return;
  }
  const marker = path.join(controlHome, 'repair-installation');
  try {
    let status: Record<string, unknown>;
    try {
      status = run('install-status');
    } catch (error) {
      // 2. A status that cannot be read while the repair marker exists asks for a repair, which macOS refuses.
      if (existsSync(marker)) throw new Error(REPAIR_REFUSED);
      throw error;
    }
    if (status.installed === true) {
      // 3. Healthy keys: a leftover repair marker goes.
      if (existsSync(marker)) {
        write(() => rmSync(marker, {force: true}));
        logger.info('[Installation] Installation keys are valid. Skipping the requested repair.');
      }
      return;
    }
    // 4. None yet: made.
    const created = run('install-init');
    logger.info('[Installation] created new installation key', {scheme: created.scheme ?? status.scheme});
  } catch (error) {
    // 5. Any other failure fails start-up.
    logger.error('[Installation] failed to initialize IK', {error});
    throw error;
  }
}
