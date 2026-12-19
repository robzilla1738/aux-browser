import {userInfo} from 'node:os';
import type {Captured} from '../launch.ts';
import type {PortOwner} from './takeover.ts';

declare const AUX_SIGNING_TEAM: string | undefined;
declare const AUX_DEVELOPMENT_BUILD: boolean | undefined;

/** The code a daemon that owns a listener must be. Only signed assemblies can establish ownership of an existing listener;
 * a development assembly is signed ad hoc, so its identifier is all it has, and it listens on its own port. */
export const daemonRequirement = (team: string | undefined, development: boolean) => team === undefined ? 'never'
  : development ? 'identifier "dev.aux.browser.daemon"'
  : 'anchor apple generic and identifier "dev.aux.browser.daemon" and certificate leaf[subject.OU] = "' + team + '"';
export const AUX_DAEMON_REQUIREMENT = daemonRequirement(typeof AUX_SIGNING_TEAM === 'undefined' ? undefined : AUX_SIGNING_TEAM,
  typeof AUX_DEVELOPMENT_BUILD === 'boolean' && AUX_DEVELOPMENT_BUILD);

type Capture = (file: string, args: string[], options?: {timeoutMs?: number}) => Promise<Captured>;

/** The processes in `lsof -F pcu` output: one `p<pid>` line each, then its `c<command>` and `u<uid>`. */
export function parseListeners(text: string): {pid: number; name: string; uid: number}[] {
  const found: {pid: number; name: string; uid: number}[] = [];
  for (const line of text.split('\n')) {
    const value = line.slice(1), last = found.at(-1);
    if (line[0] === 'p' && /^\d+$/.test(value)) found.push({pid: Number(value), name: '', uid: -1});
    else if (line[0] === 'c' && last) last.name = value;
    else if (line[0] === 'u' && last && /^\d+$/.test(value)) last.uid = Number(value);
  }
  return found;
}

export const portOwner = (capture: Capture, uid: number = userInfo().uid) => async (port: number): Promise<PortOwner | undefined> => {
  const listed = await capture('/usr/sbin/lsof', ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-Fpcu'], {timeoutMs: 10_000});
  if (listed.error) throw listed.error;
  // Exactly one process, and this user's: with two listeners (one per address family, say) neither is singled out.
  const listeners = parseListeners(listed.stdout);
  const [owner] = listeners;
  if (!owner || listeners.length !== 1 || owner.uid !== uid) return undefined;
  // A number alone names a running process to codesign, which then checks the code the kernel is running, not a file.
  const checked = await capture('/usr/bin/codesign', ['--verify', `-R=${AUX_DAEMON_REQUIREMENT}`, String(owner.pid)], {timeoutMs: 10_000});
  if (checked.error) throw checked.error;
  return {pid: owner.pid, name: owner.name || 'a process', aux: checked.exitCode === 0};
};
