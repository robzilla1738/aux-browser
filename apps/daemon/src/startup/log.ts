// The native host's start-up log (`~/Library/Logs/Aux/daemon-startup.log`): inside Aux, the daemon adds one line for a
// failure there that people and the trials read (a start-up that failed, a memory seed that could not be checked). Outside
// Aux (tests, a daemon started by hand) nothing is written there. A harness that runs the daemon as Aux runs it (with a
// stand-in for the native host) names its own folder in `AUX_STARTUP_LOG_DIR`, so its lines never land in the real log.
import {appendFileSync, mkdirSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {nativeBinding} from '../native.ts';

/** Where the line goes: the harness's folder when it names one, else the real log inside Aux, else nowhere. */
export const startupLogFolder = (): string | undefined => process.env.AUX_STARTUP_LOG_DIR || (nativeBinding() ? path.join(os.homedir(), 'Library/Logs/Aux') : undefined);

export function startupLogLine(text: string): void {
  const folder = startupLogFolder();
  if (!folder) return;
  try {
    mkdirSync(folder, {recursive: true});
    appendFileSync(path.join(folder, 'daemon-startup.log'), `${new Date().toISOString()} aux-daemon ${text.split('\n')[0]}\n`);
  } catch {}
}
