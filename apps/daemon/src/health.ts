
export interface Health {
  service: 'aux-daemon';
  version: string;
  pid: number;
  host: string;
  port: number;
  ready: boolean;
  status: 'idle' | 'running';
  startedAt: string;
  runningSessionCount: number;
  semaphore: {available: number; capacity: number};
}

export type DaemonState = Omit<Health, 'service' | 'status' | 'startedAt'> & {startedAt: Date};

const count = (value: number) => Number.isSafeInteger(value) && value >= 0;

/** A state the contract forbids is refused here, not sent. */
export function buildHealth(state: DaemonState): Health {
  const {version, pid, host, port, ready, startedAt, runningSessionCount, semaphore} = state;
  if (!version || !host) throw new RangeError('health: version and host are required');
  if (!Number.isSafeInteger(pid) || pid <= 0) throw new RangeError('health: pid must be a positive integer');
  if (!Number.isSafeInteger(port) || port < 1 || port > 65535) throw new RangeError('health: port must be 1 to 65535');
  if (!count(runningSessionCount) || !count(semaphore.available) || !count(semaphore.capacity) || semaphore.available > semaphore.capacity) throw new RangeError('health: counts must be non-negative integers');
  if (Number.isNaN(startedAt.getTime())) throw new RangeError('health: startedAt is not a date');
  return {service: 'aux-daemon', version, pid, host, port, ready, status: runningSessionCount > 0 ? 'running' : 'idle', startedAt: startedAt.toISOString(), runningSessionCount,
    semaphore: {available: semaphore.available, capacity: semaphore.capacity}};
}
