// The `accounts` namespace: Aux's module (namespaces/accounts.mjs) on Aux's own registry. The local
// registry and the browser-profile bindings are served here, with what needs an Aux account in the cloud
// (sign-in, devices, sync keys, CLI device codes) on the cloud account (src/auth).
import {accountActions, GOOGLE_UNAVAILABLE} from '../auth/account-actions.ts';
import {cloudAccount, syncKeys} from '../auth/cloud.ts';
import type {Account} from '../data/accounts.ts';
import {createAccountsNamespace} from '../aux-modules.ts';
import type {Bindings} from '../bindings.ts';
import type {Daemon} from '../daemon.ts';
import {DaemonError} from '../errors.ts';
import {detachPwmProfile} from '../password-managers/registry.ts';
import {isLoopback, type Core} from '../trpc/core.ts';
import type {ProcedureRecord} from '../trpc/placeholders.ts';

/** Procedures whose body waits on another plan node. Their paths, kinds and schemas are already the contract's. */

export const NEEDS_BINDINGS = true;

export function create(core: Core, daemon: Daemon, bindings: Bindings): ProcedureRecord {
  const {z} = core, registry = daemon.data.accounts, account = cloudAccount(daemon, bindings), keys = syncKeys(daemon, bindings), actions = accountActions(daemon, bindings, account);
  const profileContext = z.object({
    isRegularProfile: z.boolean().optional(),
    isOffTheRecord: z.boolean().optional(),
    bindingVersion: z.number().int().positive().optional(),
    chromiumProfileId: z.string().min(1).optional(),
    syncProfileId: z.string().min(1).optional(),
    auxUserId: z.string().min(1).optional(),
    localOnly: z.boolean().optional(),
    profileId: z.string().min(1),
    profilePath: z.string().optional(),
    profileIndex: z.number().int().nonnegative().optional(),
    boundUserId: z.string().min(1).optional(),
    boundAccountId: z.number().int().nonnegative().optional(),
  });
  const deviceCode = z.object({userCode: z.string().min(1).max(32), id: z.uuid()});
  const remote = async () => (await import('./remote-control.ts')).remoteControl(daemon, bindings);

  return createAccountsNamespace({
    accountProcedure: core.accountProcedure, publicProcedure: core.publicProcedure,
    accounts: {
      AccountRegistry: {
        getAll: () => registry.getAll(),
        getAccount: (accountId: number) => registry.getAccount(accountId),
        getCurrentAccountId: () => registry.getCurrentAccountId(),
        setCurrentAccountId: (accountId: number) => registry.setCurrentAccountId(accountId),
        addAccount: (input: Parameters<typeof registry.addAccount>[0]) => registry.addAccount(input),
        updateAccount: (accountId: number, changes: Parameters<typeof registry.updateAccount>[1]) => registry.updateAccount(accountId, changes),
        upsertProfileBinding: (input: Parameters<typeof registry.upsertProfileBinding>[0]) => registry.upsertProfileBinding(input),
        // An account no profile uses any more goes with its last binding, never the installation's own (3.5a); Aux's module
        // is told which, and removes its data.
        removeProfileBinding: (input: Parameters<typeof registry.removeProfileBinding>[0], onRemove?: (account: Account) => void) => registry.removeProfileBinding(input, onRemove),
      },
      ensureProfileAccount: (context: Parameters<typeof registry.ensureProfileAccount>[0]) => registry.ensureProfileAccount(context),
      // An account's folders are made with it (data/accounts.ts); what else a new account needs belongs to the stores that own it.
      // 2.3, once per incarnation (src/startup/accounts.ts).
      ensureAccountBootstrapped: async (account: Account) => (await import('../startup/accounts.ts')).accountBootstrap(daemon).ensure(account),
      completeOnboarding: async (accountId: number) => registry.completeOnboarding(accountId),
      reconcileContextAwareness: (accountId?: number) => void import('../context-awareness/capture-runtime.ts').then(({reconcileContextAwareness}) => reconcileContextAwareness(daemon, bindings, accountId))
        .catch(error => daemon.logger.warn('[ContextAwareness] Reconcile failed', {error})),
      providerSchema: z.enum(['google', 'email', 'anonymous']),
      modeSchema: z.enum(['local', 'cloud']),
      signOutStrategySchema: z.enum(['keep_local_data', 'discard_local_data', 'reset_local_account']),
      chromiumProfileContextSchema: profileContext,
      deviceCodeUiProcedure: core.accountProcedure,
      deviceCodeLookupSchema: deviceCode,
      deviceCodeDecisionSchema: deviceCode.extend({expectedAccountId: z.uuid(), decision: z.enum(['approve', 'deny'])}),
      email: () => z.email(), uuid: () => z.uuid(), url: () => z.url(),
      logger: daemon.logger,
      isConnectedFromLocalhost: (honoCtx: unknown) => isLoopback({honoCtx: honoCtx as never}),
      AuthorizationError: class AuthorizationError extends DaemonError {
        constructor(message: string) {
          super('UNAUTHORIZED', message);
        }
      },
      isAllowedGoogleOAuthReturnUrl: () => false,
      forgetAccountBootstrap: async (accountId: number) => (await import('../startup/accounts.ts')).accountBootstrap(daemon).forget(accountId),
      removeAccountLocalArtifacts: async (account: Account, stopContextAwareness?: (accountId: number) => unknown) =>
        (await import('../auth/account-removal.ts')).removeAccountLocalArtifacts(daemon, account, stopContextAwareness),
      removeContextAwarenessAccount: async (accountId: number) => (await import('./context-awareness.ts')).stopContextAwarenessAccount(daemon, bindings, accountId),
      detachPwmProfile: (accountId: number) => {
        try {
          detachPwmProfile(daemon, accountId);
        } catch (error) {
          daemon.logger.warn('[accounts] Failed to detach PWM profile for removed account', {accountId, error});
        }
      },
      prepareChromiumSignIn: account.prepareChromiumSignIn, startEmailAuth: account.startEmailAuth, verifyEmailCode: account.verifyEmailCode, 
      // The web page's one-time token, as the callback route exchanges it (the attempt carries the profile context).
      exchangeToken: (accountId: number, token: string, _profileContext: unknown, signInAttemptId?: string) => account.exchangeToken(accountId, token, {signInAttemptId}),
      // Sign-in is by emailed code only (sign-in.md, decision 7).
      startGoogleOAuth: () => { throw GOOGLE_UNAVAILABLE(); }, clearPendingGoogleOAuthAttempt: () => {},
      signOut: account.signOut, deleteAccount: actions.deleteAccount,
      fetchCurrentUser: account.fetchCurrentUser, fetchAccountDevices: actions.devices, signOutAccountDevice: actions.signOutDevice,
      updateCurrentUserProfile: actions.updateProfile,
      fetchAccountSyncKeyStatus: (accountId: number) => keys.status(accountId),
      enrollAccountSyncKeyRecovery: (accountId: number, entropyB64?: string, expected: {userId?: string; generation?: number} = {}) => keys.enroll(accountId, entropyB64, expected),
      // Recovered, sync goes on at once with the key (sync.ts `resumeWithKey`); the answer does not wait for it.
      recoverAccountSyncKey: async (accountId: number, entropyB64: string) => {
        const recovered = await keys.recover(accountId, entropyB64);
        void import('./sync.ts').then(({resumeWithKey}) => resumeWithKey(daemon, bindings, accountId))
          .catch(error => daemon.logger.warn('[Sync] Resuming with the recovered key failed', {accountId, error: (error as Error).message}));
        return recovered;
      },
      deviceCodePending: async (signedIn: Account) => {
        // A phone's sealed request that the pairing dialog offers is marked for the lists to leave out (remote-control.ts).
        const {requests} = await actions.deviceCodePending(signedIn.id);
        return {requests: (await remote()).signInRequests(signedIn.id, requests)};
      },
      // A request sealed under the code its device shows (the portable CLI's) is opened here with the typed code, and approving
      // it also pairs that device with this Mac; the decision is taken on exactly what the lookup opened (remote/pairing-sign-in.ts).
      // The service checks any other request's code.
      deviceCodeLookup: async (signedIn: Account, input: {id: string; userCode: string}) => {
        const opened = await (await remote()).codeConfirmations.lookup(signedIn.id, input.id, input.userCode);
        return opened ? {requestId: input.id, deviceName: opened.name, email: signedIn.email, userId: signedIn.userId, pairing: true} : actions.deviceCodeLookup(signedIn.id, input);
      },
      deviceCodeDecide: async (signedIn: Account, input: {id: string; userCode: string; expectedAccountId: string; decision: 'approve' | 'deny'}) => {
        const decided = await (await remote()).codeConfirmations.decide(signedIn.id, input);
        return decided ? decided.result : actions.deviceCodeDecide(signedIn.id, input);
      },
      getValidAccessToken: (accountId: number) => account.getValidAccessToken(accountId),
      fetchAuxAPIAuthenticatedJson: (accountId: number, path: string, init: {method?: string; body?: unknown} = {}) => account.authenticated(accountId, init.method ?? 'GET', path, init.body),
    },
  }) as ProcedureRecord;
}
