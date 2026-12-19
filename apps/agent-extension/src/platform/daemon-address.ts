// The daemon's address on this machine. The build compiles it in whole (vite.config.ts, build/worker/build.mjs, from
// scripts/lib/aux-ports.json), so a built file names one daemon: a development build's listens apart from an installed Aux's.
declare const AUX_DAEMON_ORIGIN: string;
export const DAEMON_ORIGIN = typeof AUX_DAEMON_ORIGIN === 'string' ? AUX_DAEMON_ORIGIN : 'http://127.0.0.1:21520';
