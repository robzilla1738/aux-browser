import type {Daemon} from '../daemon.ts';

// A cursor override is scoped to the one live panel. Even asynchronous CLI tools that
// return via another connection can find it without changing the user's stored setting.
type Motion = 'default' | 'glide' | 'instant';
const current = new WeakMap<Daemon, {accountId: number; sessions: Set<string>; motion: Motion}>();

export function liveCursor(daemon: Daemon, accountId: number, sessionId: string) {
  const entry = {accountId, sessions: new Set([sessionId]), motion: 'instant' as Motion};
  current.set(daemon, entry);
  return {
    addLane(id: string) { entry.sessions.add(id); },
    change(motion: Motion) { entry.motion = motion; },
    close() { if (current.get(daemon) === entry) current.delete(daemon); },
  };
}

export function cursorGlides(daemon: Daemon, accountId: number, sessionId: string, preference: boolean) {
  const entry = current.get(daemon);
  if (entry && entry.accountId === accountId && entry.sessions.has(sessionId) && entry.motion !== 'default') {
    return entry.motion === 'glide';
  }
  return preference;
}
