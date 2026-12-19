import type {Daemon} from '../daemon.ts';

/** The spec's steps, in order. */
export const ACCOUNT_STEPS = [
  'syncHygiene', // 1. revoke a deleted account's sync key, pause a cloud account whose tokens are gone, retire stale baselines
  'migrate', // 2. close the account's state.db connection and migrate it; the version found is kept
  'currentUser', // 3. fetch the current user from the service (background)
  'folders', // 4. the account's folders and seed files, its memory folder, a routine device id
  'routineConversion',  
  'builtinSkills', // 6. copy the built-in skills into the account
  'recover', // 7. recover suspended chats, re-arm automations, settle interrupted workflows
  'channels', // 8. the account's channel connections; a failure is logged, not thrown
  'memoryBackfill', // 9. the memory-history backfill (background)
  'syncReconcile', // 10. tell sync to reconcile
] as const;
export type AccountStep = typeof ACCOUNT_STEPS[number];

const BACKGROUND: ReadonlySet<AccountStep> = new Set(['currentUser', 'memoryBackfill']);
const WARN_ONLY: ReadonlySet<AccountStep> = new Set(['routineConversion', 'channels']);

export interface StartingAccount {
  id: number;
  createdAt: number;
}
export interface AccountStepContext {
  /** The state.db version step 2 found (0 for a new database). */
  versionFound: number;
}
type StepWork = (account: StartingAccount, context: AccountStepContext) => unknown;

export interface AccountBootstrap {
  /** Fills a step's slot. One owner per slot. */
  step(name: AccountStep, work: StepWork): void;
  /** Work for "forget": stop what the account had running (its backfill, coding work, sync). */
  onForget(label: string, work: (accountId: number) => unknown): void;
  ensure(account: StartingAccount): Promise<void>;
  /** Drops the mark, waits for a run in flight, then runs the forget work. */
  forget(accountId: number): Promise<void>;
}

const bootstraps = new WeakMap<Daemon, AccountBootstrap>();

export function accountBootstrap(daemon: Daemon): AccountBootstrap {
  let made = bootstraps.get(daemon);
  if (!made) bootstraps.set(daemon, made = createAccountBootstrap(daemon));
  return made;
}

function createAccountBootstrap(daemon: Daemon): AccountBootstrap {
  // Step 2 migrates on a connection of its own (data.migrate); closing the kept state.db connection first needs a
  // state-only close from the data layer, which `data.close(id)` is not (it closes the ledger too).
  const steps = new Map<AccountStep, StepWork>([['migrate', ({id}) => daemon.data.migrate(id)]]);
  const forgets: {label: string; work: (accountId: number) => unknown}[] = [];
  /** Per account id: the incarnation started (or starting) and its run. */
  const runs = new Map<number, {incarnation: number; run: Promise<void>}>();

  const start = async (account: StartingAccount) => {
    const context: AccountStepContext = {versionFound: 0};
    for (const name of ACCOUNT_STEPS) {
      const work = steps.get(name);
      if (!work) continue;
      if (BACKGROUND.has(name)) {
        void Promise.resolve().then(() => work(account, context)).catch(error => daemon.logger.warn(`account start-up: ${name} failed`, {accountId: account.id, error}));
        continue;
      }
      try {
        const result = await work(account, context);
        if (name === 'migrate') context.versionFound = result as number;
      } catch (error) {
        if (!WARN_ONLY.has(name)) throw error;
        daemon.logger.warn(`account start-up: ${name} failed`, {accountId: account.id, error});
      }
    }
  };

  return {
    step(name, work) {
      if (steps.has(name)) throw new Error(`The account start-up step ${name} already has an owner`);
      steps.set(name, work);
    },
    onForget(label, work) {
      forgets.push({label, work});
    },
    ensure(account) {
      const held = runs.get(account.id);
      if (held?.incarnation === account.createdAt) return held.run;
      const run = start(account).catch(error => {
        // A failed run is tried again by the next caller.
        if (runs.get(account.id)?.run === run) runs.delete(account.id);
        throw error;
      });
      runs.set(account.id, {incarnation: account.createdAt, run});
      return run;
    },
    async forget(accountId) {
      const held = runs.get(accountId);
      runs.delete(accountId);
      await held?.run.catch(() => {});
      for (const {label, work} of forgets) {
        try {
          await work(accountId);
        } catch (error) {
          daemon.logger.warn(`account forget: ${label} failed`, {accountId, error});
        }
      }
    },
  };
}
