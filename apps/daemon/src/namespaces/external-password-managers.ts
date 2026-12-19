import path from 'node:path';
import {TRPCError} from '@trpc/server';
import type {Bindings} from '../bindings.ts';
import type {Daemon} from '../daemon.ts';
import {createExternalPasswordManagers, FAILED, PROVIDERS, type Connection} from '../password-managers/store.ts';
import type {Core} from '../trpc/core.ts';
import type {ProcedureRecord} from '../trpc/placeholders.ts';

export const NEEDS_BINDINGS = true;
export {FAILED};

export async function create(core: Core, daemon: Daemon, bindings: Bindings): Promise<ProcedureRecord> {
  const {z} = core, {accounts, paths} = daemon.data;
  const {externalOwners} = await import('../auth/external-owner.ts');
  const owners = externalOwners(accounts);
  const store = createExternalPasswordManagers({
    controlHome: daemon.config.controlHome, platform: process.platform,
    account(accountId) {
      const account = accounts.getAccount(accountId);
      if (!account) return undefined;
      return {analyticsId: accounts.resolveAnalyticsId(accountId), mode: account.mode, userId: account.userId ?? undefined, authStatus: account.authStatus,
        hasSession: !!accounts.getSession(accountId), suspended: owners.suspended(accountId)};
    },
    connections: accountId => (bindings.settings(accountId).get('externalPasswordManagers') ?? []) as Connection[],
    setConnections: (accountId, change) => bindings.settings(accountId).setAsync('externalPasswordManagers', current => change((current ?? []) as Connection[])),
    // The home Space's briefing (memory per Space: the account's memory folder is the home Space's).
    userBriefing: accountId => path.join(paths.accountTaskRoot(accountId), 'memory', 'USER.md'),
    write: work => daemon.boundary.sync(work),
  });
  const provider = z.enum(PROVIDERS);
  /** After the account check, any failure (a missing field included) is the one sentence; the code goes to the log. */
  const guarded = core.accountProcedure.use(async ({next}) => {
    const result = await next();
    if (!result.ok) {
      const cause = (result.error as {cause?: {code?: unknown}}).cause, code = typeof cause?.code === 'string' && cause.code.startsWith('EXTERNAL_') ? cause.code : 'UNKNOWN';
      daemon.logger.warn('[ExternalPWM] Operation failed', {code});
      throw new TRPCError({code: 'BAD_REQUEST', message: FAILED});
    }
    return result;
  });
  return {
    list: guarded.query(({ctx}) => store.list(ctx.accountId)),
    migrationPlan: guarded.query(({ctx}) => store.migrationPlan(ctx.accountId)),
    importPreferences: guarded.mutation(({ctx}) => store.importPreferences(ctx.accountId)),
    connect: guarded.input(z.object({provider, password: z.string().min(1).optional()})).mutation(({ctx, input}) => store.connect(ctx.accountId, input.provider, input.password)),
    save: guarded.input(z.object({provider, password: z.string().min(1)})).mutation(({ctx, input}) => store.save(ctx.accountId, input.provider, input.password)),
    reveal: guarded.input(z.object({provider})).mutation(({ctx, input}) => store.reveal(ctx.accountId, input.provider)),
    deletePassword: guarded.input(z.object({provider})).mutation(({ctx, input}) => store.deletePassword(ctx.accountId, input.provider)),
    disconnect: guarded.input(z.object({provider})).mutation(({ctx, input}) => store.disconnect(ctx.accountId, input.provider)),
    importPassword: guarded.input(z.object({
      connection: z.object({connectionId: z.uuid(), provider}),
      source: z.object({pwmAccountId: z.string(), vaultId: z.string(), itemId: z.string(), revision: z.string()}),
      accepted: z.literal(true),
    })).mutation(({ctx, input}) => store.importPassword(ctx.accountId, input.connection)),
  };
}
