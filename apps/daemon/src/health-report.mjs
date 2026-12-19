// A person-readable health summary for the CLI and logs. Rarely asked for, so the entry loads this
// module only when it is.

/** @param {import('./health.ts').Health} health */
export function describeHealth(health) {
  const readiness = health.ready ? 'ready' : 'starting';
  const sessions = health.runningSessionCount === 1 ? '1 running session' : `${health.runningSessionCount} running sessions`;
  return `${health.service} ${health.version} (pid ${health.pid}) on ${health.host}:${health.port}: ${readiness}, ${health.status}, ${sessions}, up since ${health.startedAt}`;
}
