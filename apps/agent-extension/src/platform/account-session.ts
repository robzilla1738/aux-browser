// The signed-in account's session for a call to the Aux service. The extension keeps none of its own: as every account
// call does, it asks the daemon, which holds the signed-in account's and refreshes it when due (`GET /auth/access-token`).
// Feedback sends it so the service counts the report against the account's own limit (without one it is anonymous and
// shares the anonymous cap); Support Aux sends it for the account's checkout reference.
import type {Daemon} from './daemon.ts';

/** How long a caller waits for the daemon's answer. A daemon still starting, or away, must not hold a report or a checkout back. */
export const SESSION_WAIT_MS = 5_000;

/** The signed-in account's session, or none: signed out, a local account, the daemon away or slow. Never a failure. */
export async function accountSession(loadDaemon: () => Promise<Pick<Daemon, 'get'>>, waitMs = SESSION_WAIT_MS): Promise<string | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const asked = loadDaemon()
    .then(daemon => daemon.get('/auth/access-token', {}, AbortSignal.timeout(waitMs)))
    .then(reply => {
      const session = (reply as {accessToken?: unknown} | null)?.accessToken;
      return typeof session === 'string' && session ? session : undefined;
    }, () => undefined);
  // The account's lookup before the request has no signal of its own, so the wait is bounded here too.
  return Promise.race([asked, new Promise<undefined>(resolve => (timer = setTimeout(() => resolve(undefined), waitMs)))]).finally(() => clearTimeout(timer));
}
