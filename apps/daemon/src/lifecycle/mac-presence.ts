// Whether someone is at this Mac: its screen unlocked and input within the last two minutes. A phone alert about the chat
// on screen stays quiet only then (remote/push.ts); walk away and the phone hears it. Read from ioreg, as background-policy.ts
// reads the lock.
import type {Daemon} from '../daemon.ts';
import {directLauncher} from '../direct-launcher.ts';
import {captureWith} from '../launch.ts';

export const PRESENT_IDLE_MS = 120_000;
const CACHE_MS = 5_000, PROBE_TIMEOUT_MS = 2_000;

/** `hid` is `ioreg -c IOHIDSystem -d 4` (HIDIdleTime in nanoseconds), `root` is `ioreg -n Root -d1` (the console lock). */
export function parseMacPresence({hid, root}: {hid: string; root: string}): boolean {
  const idle = /"HIDIdleTime"\s*=\s*(\d+)/.exec(hid);
  if (!idle) return false;
  const locked = /"?CGSSessionScreenIsLocked"?\s*=\s*(?:Yes|true|1)/i.test(root);
  return !locked && Number(idle[1]) / 1e6 <= PRESENT_IDLE_MS;
}

type Read = (file: string, args: string[]) => Promise<string>;

/** A probe answering at most every few seconds from one ioreg pair; anything unreadable counts as away. */
export function macPresence(read: Read, now = Date.now) {
  let last: {at: number; present: Promise<boolean>} | undefined;
  return () => {
    if (last && now() - last.at < CACHE_MS) return last.present;
    const present = process.platform !== 'darwin' ? Promise.resolve(false)
      : Promise.all([read('/usr/sbin/ioreg', ['-c', 'IOHIDSystem', '-d', '4']), read('/usr/sbin/ioreg', ['-n', 'Root', '-d1'])])
        .then(([hid, root]) => parseMacPresence({hid, root}), () => false);
    last = {at: now(), present};
    return present;
  };
}

export const daemonMacPresence = (daemon: Daemon) => {
  const capture = captureWith(daemon.launcher ?? directLauncher);
  return macPresence(async (file, args) => {
    const result = await capture(file, args, {timeoutMs: PROBE_TIMEOUT_MS});
    if (result.error || result.exitCode !== 0) throw result.error ?? new Error(`${file} exited ${result.exitCode}`);
    return result.stdout;
  });
};
