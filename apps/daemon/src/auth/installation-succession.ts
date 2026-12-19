import {RefreshRefusedError} from './cloud-account.ts';
import type {InstallationIdentities} from './device-registration.ts';
import {ServiceError} from './service.ts';
import type {AccountRegistry} from '../data/accounts.ts';

/** The first pass waits for start-up to settle; a pass that could not finish is tried again after these, the last repeated, and
 * once it has not finished for a day (a service without the rebind yet, say), once a day: it will be there. */
export const SUCCESSION_START_MS = 15_000;
export const SUCCESSION_RETRY_MS: readonly number[] = [60_000, 5 * 60_000, 30 * 60_000, 60 * 60_000];
export const SUCCESSION_DAY_MS = 24 * 60 * 60_000;
/** Answers that this attempt can never succeed: the next launch tries again, never this one. `AUX_SERVICE_NOT_PINNED` is the
 * Mac's own: this build pins no root for the service's address, so the rebind is never sent (service.ts). */
const FINAL = new Set(['INSTALLATION_REBIND_INVALID', 'INSTALLATION_REBIND_PROOF_INVALID', 'INSTALLATION_REBIND_CHANGED', 'AUX_SERVICE_NOT_PINNED']);

export function startInstallationSuccession({identities, account, registry, logger, start = SUCCESSION_START_MS, retries = SUCCESSION_RETRY_MS, now = Date.now}: {
  identities: Pick<InstallationIdentities, 'registration' | 'prepare'>;
  account: {rebind(accountId: number): Promise<void>};
  registry: Pick<AccountRegistry, 'getAll' | 'getSession' | 'onChange'>;
  logger: {warn(message: string, fields?: object): void};
  start?: number; retries?: readonly number[]; now?: () => number;
}) {
  let stopped = false, failures = 0, failingSince: number | undefined, pending: ReturnType<typeof setTimeout> | undefined, running: Promise<void> | undefined;
  const given = new Set<number>();
  /** What was last logged for each account (and for the key itself, as -1): the same problem again is not logged again. */
  const logged = new Map<number, string>();
  const warnOnce = (id: number, problem: string, message: string, fields: object) => {
    if (logged.get(id) === problem) return;
    logged.set(id, problem);
    logger.warn(message, fields);
  };
  const schedule = (ms: number) => {
    if (stopped) return;
    clearTimeout(pending);
    pending = setTimeout(() => { pending = undefined; void pass(); }, ms).unref();
  };
  /** Accounts signed in whose session is not on the successor yet. */
  const waiting = (successor: string) => registry.getAll().accounts.filter(({id, mode, authStatus}) => mode === 'cloud' && (authStatus ?? 'active') === 'active'
    && !given.has(id) && registry.getSession(id) && registry.getSession(id)!.installationKey !== successor).map(({id}) => id);
  async function step() {
    const primary = identities.registration('primary');
    if (!primary || primary.installationScheme !== 'p256_v1') return true;
    if (!identities.registration('successor')) identities.prepare();
    const successor = identities.registration('successor')?.ikSigKeyFingerprint;
    if (!successor) return false;
    logged.delete(-1);
    let done = true;
    for (const id of waiting(successor)) {
      if (stopped) return true;
      try {
        await account.rebind(id);
        logged.delete(id);
      } catch (error) {
        const code = error instanceof ServiceError ? error.code ?? '' : '';
        // Signed out meanwhile, or an answer no retry changes: left for the next launch. Anything else: tried again.
        if (error instanceof RefreshRefusedError || FINAL.has(code)) given.add(id);
        else done = false;
        warnOnce(id, code || (error as Error).name, '[Auth] The installation rebind did not finish; the session keeps its key', {accountId: id, code: code || null, error: (error as Error).message});
      }
    }
    return done;
  }
  function pass() {
    if (stopped) return Promise.resolve();
    return running ??= step().catch(error => {
      warnOnce(-1, (error as Error).message, '[Auth] The installation\'s post-quantum key is not ready yet', {error: (error as Error).message});
      return false;
    }).then(done => {
      running = undefined;
      if (done) {
        failures = 0;
        failingSince = undefined;
        return;
      }
      failures++;
      failingSince ??= now();
      schedule(now() - failingSince >= SUCCESSION_DAY_MS ? SUCCESSION_DAY_MS : retries[Math.min(failures, retries.length) - 1]!);
    });
  }
  // A sign-in binds the successor already; one that predates it (or a session restored by another daemon) is picked up here.
  const unsubscribe = registry.onChange(() => { if (!pending && !running) schedule(start); });
  schedule(start);
  return {
    /** One pass now (tests, and the wiring's own first pass), then on the usual schedule. */
    pass,
    stop() {
      stopped = true;
      unsubscribe();
      clearTimeout(pending);
      return running ?? Promise.resolve();
    },
  };
}
