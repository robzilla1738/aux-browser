// The loopback ports each kind of build binds (aux-ports.json). A development build takes its own pair, so it runs
// beside an installed Aux without ever reaching it. Which kind is fixed when the build is made: scripts/mac/build.py
// sets AUX_DEVELOPMENT_BUILD=1 for a development build only, and anything that compiles it in reads it here.
import {readFileSync} from 'node:fs';

const PORTS = JSON.parse(readFileSync(new URL('./aux-ports.json', import.meta.url), 'utf8'));

/** Whether this build is a development build. Unset is a release build; any other value is a mistake, not a choice. */
export function isDevelopmentBuild(env = process.env) {
  const value = env.AUX_DEVELOPMENT_BUILD;
  if (value !== undefined && value !== '1') throw new Error(`AUX_DEVELOPMENT_BUILD is 1 or unset, not ${JSON.stringify(value)}`);
  return value === '1';
}

/** {daemon, browserCdp} for a development or release build. */
export const auxPorts = (development = isDevelopmentBuild()) => PORTS[development ? 'development' : 'release'];

/** The daemon's origin a development or release build's pages compile in. */
export const daemonOrigin = (development = isDevelopmentBuild()) => `http://127.0.0.1:${auxPorts(development).daemon}`;
