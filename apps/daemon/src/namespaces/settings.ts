// The `settings` namespace: Aux's module (namespaces/settings.mjs) on Aux's settings store. Reading and
// writing settings, the context files, the agent's profile (Aux's agent layer, src/agent/profile.ts) and the custom
// completion sound (src/agent/completion-sound.ts) work here. The reach of particular keys into sync, Context Awareness
// and routines is their services': each says so until its service is here.
import path from 'node:path';
import {createSettingsNamespace, settingsApprovals} from '../aux-modules.ts';
import {NOT_SAVED_REASON} from '../errors.ts';
import type {Bindings} from '../bindings.ts';
import type {Daemon} from '../daemon.ts';
import type {Core} from '../trpc/core.ts';
import type {ProcedureRecord} from '../trpc/placeholders.ts';

export const NEEDS_BINDINGS = true;

export async function create(core: Core, daemon: Daemon, bindings: Bindings): Promise<ProcedureRecord> {
  const [{agentProfile}, {chats, liveServers}, {completionSounds}] = await Promise.all([import('../agent/profile.ts'), import('./chat-stores.ts'), import('../agent/completion-sound.ts')]);
  const sounds = completionSounds(accountId => path.join(daemon.data.paths.accountRoot(accountId), 'sounds'), work => daemon.boundary.sync(work));
  const store = chats(daemon, bindings);
  const engine = () => liveServers.get(daemon);
  const agent = agentProfile(daemon, store, {
    getLoadedAgent: (accountId, id) => engine()?.getLoadedAgent(accountId, id),
    isRunning: (accountId, id) => engine()?.isRunning(accountId, id) ?? false,
    reloadLoadedAgentSession: async (accountId, id) => engine()?.reloadLoadedAgentSession(accountId, id),
  });
  return createSettingsNamespace({
    accountProcedure: core.accountProcedure,
    settings: {
      settings: bindings.settings,
      // MCP secrets the seal could not take are held, not saved (data/settings-seal.ts): a write's reply says so.
      heldSecrets: bindings.heldSettingsSecrets, notSavedReason: NOT_SAVED_REASON,
      setInputSchema: bindings.schema('settingsSetInputSchema'),
      contextFileSchema: bindings.schema('accountContextFileSchema'),
      getAccountTaskRoot: daemon.data.paths.accountTaskRoot,
      // Aux takes no payment: every account is on a plan that allows everything.
      accountHasAllowedPlan: () => true, contextAwarenessPlans: ['max'], isAccountExperimentalEligible: async () => true,
      isContextAwarenessSupported: () => process.platform === 'darwin',
      putRemoteUserSettings: async (accountId: number, partial: {sync?: boolean; timezone?: string}) => {
        await (await import('../auth/cloud.ts')).cloudAccount(daemon, bindings).authenticated(accountId, 'PUT', '/users/settings', partial);
      },
      // The services that follow a settings change (settings.mjs): Context Awareness, the routines' next runs after a time-zone
      // change (sync/routines.ts refreshRoutineTimezone, startup.md), and the sidebar's recent chats after their limit changes.
      // Both were no-ops before 579.
      reconcileContextAwareness: async (accountId: number) => (await import('../context-awareness/capture-runtime.ts')).reconcileContextAwareness(daemon, bindings, accountId),
      refreshRoutineTimezone: (accountId: number) => void import('./routines.ts').then(routines => routines.routineSync(daemon, bindings).refreshRoutineTimezone(accountId))
        .catch(error => daemon.logger.warn('[Routines] The next runs could not follow the time zone', {accountId, error})),
      RecentSessionsStore: {loadCache: (accountId: number) => void import('./chat-stores.ts').then(stores => stores.recentChats(daemon, bindings).loadCache(accountId))
        .catch(error => daemon.logger.warn('[RecentSessions] The recent chats could not be read again', {accountId, error}))},
      // Computer Use's grants, which Settings lists and removes (vendor/aux-daemon/computer/mac.mjs).
      macApprovals: settingsApprovals(bindings.settings),
      SessionStore: store, ...agent,
      readCompletionSound: sounds.read, writeCompletionSound: sounds.write, deleteCompletionSound: sounds.remove,
    },
  }) as ProcedureRecord;
}
