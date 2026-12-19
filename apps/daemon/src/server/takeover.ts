import {randomBytes, type KeyObject} from 'node:crypto';
import net from 'node:net';
import {NONCE_BYTES, verifyProof} from '../auth/authority.ts';
import type {InstallationKeySource} from '../auth/keys.ts';
import type {Logger} from '../log.ts';

export interface TakeoverOptions {
  host: string;
  port: number;
  /** This daemon's version: three or four dot-separated non-negative integers (the app's component version is three). */
  version: string;
  logger: Logger;
  /** The installation's public keys, which the other daemon's proof is checked against: each key it has (a p256_v1
   * installation's P-256 key and its post-quantum successor), since a daemon of the launch before the switch to the
   * successor still signs with the P-256 one. Without them none is proven. */
  keys?: InstallationKeySource | undefined;
  /** Signs a challenge (base64 in, base64 signature out) with the installation's key `key`, the one the other daemon proved
   * itself with, to ask it to stop. */
  signChallenge?: ((challenge: string, key: KeyObject) => Promise<string>) | undefined;
  /** The one process of this user that listens on the port, and whether its code is Aux's daemon; undefined when there is
   * none, more than one, or no way to tell. Without it nothing is signalled. */
  identify?: ((port: number) => Promise<PortOwner | undefined>) | undefined;
  /** Sends the signal (`process.kill` when not given). */
  signal?: ((pid: number, signal: 'SIGTERM' | 'SIGKILL') => void) | undefined;
  fetch?: typeof globalThis.fetch;
  /** Scales the waits (tests): the pauses between attempts, and how long the port and a busy daemon are waited for. A request's
   * own time limit is never shortened. */
  pace?: number;
}

export type PortOwner = {pid: number; name: string; aux: boolean};
export type Health = {service: string; version?: string; pid?: number; runningSessionCount?: number};

export function compareVersions(a: string | undefined, b: string | undefined): number | undefined {
  const parse = (text: string | undefined) => {
    const parts = text?.split('.') ?? [];
    return (parts.length === 3 || parts.length === 4) && parts.every(part => /^\d+$/.test(part)) ? [...parts, '0'].slice(0, 4).map(Number) : undefined;
  };
  const left = parse(a), right = parse(b);
  if (!left || !right) return undefined;
  for (let index = 0; index < 4; index++) if (left[index] !== right[index]) return left[index]! < right[index]! ? -1 : 1;
  return 0;
}

const isHealth = (value: unknown): value is Health => typeof value === 'object' && value !== null && typeof (value as Health).service === 'string' && 'ready' in value && 'port' in value;

export async function takeOver(options: TakeoverOptions): Promise<'retry' | 'exit'> {
  const {host, port, logger, pace = 1} = options, fetcher = options.fetch ?? globalThis.fetch, base = `http://${host.includes(':') ? `[${host}]` : host}:${port}`;
  const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms * pace));
  const probe = async (timeoutMs: number): Promise<Health | 'other' | undefined> => {
    try {
      const response = await fetcher(`${base}/health`, {signal: AbortSignal.timeout(timeoutMs)});
      if (!response.ok) return 'other';
      const body: unknown = await response.json().catch(() => undefined);
      return isHealth(body) ? body : 'other';
    } catch {
      return undefined;
    }
  };
  const portFree = () => new Promise<boolean>(resolve => {
    const socket = net.connect({host, port});
    socket.once('connect', () => { socket.destroy(); resolve(false); });
    socket.once('error', () => resolve(true));
  });
  /** Up to `ms` (by the clock, each check's own time included), checking every 100 ms. */
  const waitForPort = async (ms: number) => {
    for (const deadline = performance.now() + ms * pace; ; await sleep(100)) {
      if (await portFree()) return true;
      if (performance.now() >= deadline) return false;
    }
  };
  const identify = async () => {
    try {
      const owner = await options.identify?.(port);
      return owner && owner.pid !== process.pid ? owner : undefined;
    } catch (error) {
      logger.warn('daemon.takeover.failed', {port, reason: 'the process that holds the port could not be identified', error});
      return undefined;
    }
  };
  const stopOwner = async (owner: PortOwner | undefined, idle = false): Promise<boolean> => {
    for (const signal of ['SIGTERM', 'SIGKILL'] as const) {
      if (!owner?.aux) return false;
      try {
        (options.signal ?? process.kill)(owner.pid, signal);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ESRCH') {
          logger.warn('daemon.takeover.failed', {port, pid: owner.pid, reason: `the Aux daemon that holds the port could not be sent ${signal}`, error});
          return false;
        }
      }
      if (await waitForPort(idle && signal === 'SIGTERM' ? 1000 : 5000)) {
        logger.warn('daemon.takeover.reclaimed', {port, pid: owner.pid, signal});
        return true;
      }
      if (signal === 'SIGTERM' && !idle) owner = await identify();
    }
    return false;
  };
  /** Start-up fails, or the starting daemon exits, with the port's holder named when it is known. */
  const giveUp = (what: string, owner: PortOwner | undefined, failing: boolean): 'exit' => {
    logger.error('daemon.takeover.failed', {port, reason: what, ...(owner ? {pid: owner.pid, name: owner.name} : {})});
    if (failing) throw Error(`Port is already in use by ${what}: port ${port}${owner ? `, held by ${owner.name} (pid ${owner.pid})` : ''}`);
    return 'exit';
  };
  /** Step 2: wait for the port to free itself, then reclaim it from an Aux daemon; any other holder is left alone. */
  const waitAndReclaim = async (what: string, failing: boolean): Promise<'retry' | 'exit'> => {
    if (await waitForPort(10_000)) return 'retry';
    const owner = await identify();
    return await stopOwner(owner) ? 'retry' : giveUp(what, owner, failing);
  };

  let found: Health | 'other' | undefined;
  for (const [index, timeout] of [1000, 3000, 3000].entries()) {
    if (index) await sleep(500);
    found = await probe(timeout);
    if (found && found !== 'other') break;
  }
  if (found === undefined) return waitAndReclaim('an unresponsive process', true);
  if (found === 'other') return waitAndReclaim('a non-Aux daemon process', true);
  if (found.service !== 'aux-daemon') return giveUp('a non-Aux daemon process', await identify(), true);
  const call = async (path: string, init?: RequestInit) => {
    const response = await fetcher(`${base}${path}`, {...init, signal: AbortSignal.timeout(10_000)});
    if (!response.ok) throw Error(`${path} answered ${response.status}`);
    return await response.json() as Record<string, string>;
  };
  /** A challenge from the other daemon, with the installation key its proof for a nonce made here was checked against;
   * undefined when it has none. */
  const proven = async () => {
    const nonce = randomBytes(NONCE_BYTES);
    try {
      const reply = await call(`/auth/daemon/challenge?clientKind=cli&nonce=${encodeURIComponent(nonce.toString('base64'))}`);
      for (const key of await options.keys?.publicKeys() ?? []) {
        if (await verifyProof({publicKeys: () => [key]}, nonce, reply.challenge, reply.proof)) return {reply, key};
      }
    } catch {
      // No answer, or not one this installation signed.
    }
    return undefined;
  };
  const UNPROVEN = 'a process that answers as the Aux daemon and cannot prove it is this installation\'s';
  /** The daemon's running chats are waited for, up to 30 s: 'idle', 'busy', or 'gone' when its health stops answering. */
  let current: Health = found;
  const idle = async (): Promise<'idle' | 'busy' | 'gone'> => {
    for (const deadline = performance.now() + 30_000 * pace; (current.runningSessionCount ?? 0) > 0;) {
      if (performance.now() >= deadline) {
        logger.warn('daemon.takeover.failed', {pid: current.pid, version: current.version, reason: 'the older daemon is busy'});
        return 'busy';
      }
      await sleep(500);
      const next = await probe(3000);
      if (!next || next === 'other') return 'gone';
      current = next;
    }
    return 'idle';
  };
  /** No proof. A process the system says is Aux's daemon is one an earlier build left: its chats are waited for as an older
   * daemon's are, and once idle it is stopped by signal within about a second (nothing is signed for it). Any other process is never signalled: one that
   * is identified fails start-up at once, and one that is not gets step 2's wait first. */
  const unproven = async (): Promise<'retry' | 'exit'> => {
    const owner = await identify();
    if (!owner) return waitAndReclaim(UNPROVEN, true);
    if (!owner.aux) return giveUp(UNPROVEN, owner, true);
    const state = await idle();
    if (state === 'busy') return 'exit';
    if (state === 'gone') return waitAndReclaim('an unresponsive process', false);
    return await stopOwner(owner, true) ? 'retry' : giveUp(UNPROVEN, owner, true);
  };
  if (!await proven()) return unproven();
  // The same or a newer daemon is kept; one that reports no version, or one that does not parse, is replaced.
  const order = compareVersions(found.version, options.version);
  if (order !== undefined && order >= 0) {
    logger.info('A daemon of the same or a newer version holds the port; leaving it', {pid: found.pid, version: found.version});
    return 'exit';
  }
  // An older daemon: wait for its running chats.
  const state = await idle();
  if (state === 'busy') return 'exit';
  if (state === 'gone') return waitAndReclaim('an unresponsive process', false);
  // Ask it to stop, as the CLI would: the challenge signed is one it has just proven to be its own.
  const challenge = options.signChallenge ? await proven() : undefined;
  if (options.signChallenge && !challenge) return unproven();
  try {
    if (!options.signChallenge || !challenge) throw Error('no installation key to sign with');
    const session = await call('/auth/daemon/session', {method: 'POST', headers: {'content-type': 'application/json'},
      body: JSON.stringify({challengeId: challenge.reply.challengeId, signedChallenge: await options.signChallenge(challenge.reply.challenge!, challenge.key)})});
    await call('/shutdown', {method: 'POST', headers: {authorization: `AuxDaemonSessionToken ${session.access_token}`}});
  } catch (error) {
    logger.warn('daemon.takeover.failed', {pid: current.pid, version: current.version, reason: 'the older daemon did not accept the request to stop', error});
    return 'exit';
  }
  // It answered and did not let go of the port: the process itself is stopped, when it is Aux's daemon.
  if (await waitForPort(10_000) || await stopOwner(await identify())) return 'retry';
  logger.warn('daemon.takeover.failed', {pid: current.pid, version: current.version, reason: 'the port was not freed'});
  return 'exit';
}
