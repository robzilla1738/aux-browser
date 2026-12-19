import {randomUUID} from 'node:crypto';
import {createChannelsNamespace, createChannelStore, createProjectStore} from '../aux-modules.ts';
import type {Bindings} from '../bindings.ts';
import {checkConnectionCredentials, CredentialCheckFailed, type ConnectionCredentials} from '../channels/credentials.ts';
import {PLATFORM_NAMES, type ChannelPlatform} from '../channels/helpers.ts';
import type {Channels} from '../channels/runtime.ts';
import {daemonChannelSecrets} from '../channels/secrets.ts';
import {forgetSecretReference, SecretReferenceError, secretReferences} from '../secret-references.ts';
import type {Daemon} from '../daemon.ts';
import type {Core} from '../trpc/core.ts';
import type {ProcedureRecord} from '../trpc/placeholders.ts';

export const NEEDS_BINDINGS = true;

type Config = {platform: ChannelPlatform; projectId: string | null; applicationId?: string; publicKey?: string};
type Connection = {id: string; platform: ChannelPlatform; enabled: boolean; configJson: unknown; botUserId?: string | null; botName?: string | null};
type CreateInput = {platform: ChannelPlatform; projectId: string | null; botToken: string; appToken?: string; applicationId?: string; publicKey?: string; owner?: {senderId: string; displayName?: string}};
type UpdateInput = {connectionId: string; enabled?: boolean; projectId?: string | null; botToken?: string; appToken?: string; applicationId?: string; publicKey?: string};

export function create(core: Core, daemon: Daemon, bindings: Bindings): ProcedureRecord {
  const store: {
    getConnection(accountId: number, id: string): Connection | undefined; insertConnection(accountId: number, values: Record<string, unknown>): unknown;
    updateConnection(accountId: number, id: string, changes: Record<string, unknown>): void; setConnectionPolicy(accountId: number, id: string, policy: unknown): void;
    upsertPrincipal(accountId: number, principal: {connectionId: string; senderId: string; displayName?: string | null}): void;
    setPrincipalPairingApproval(accountId: number, connectionId: string, senderId: string, can: boolean): void; toPublicConnection(accountId: number, connection: Connection): unknown;
    getPairingRequest(accountId: number, requestId: string): {connectionId: string} | undefined} & ReturnType<typeof createChannelStore>
    = createChannelStore({stateDb: bindings.stateDb, stores: {channels: bindings.stores.channels}});
  const channelsStore = bindings.stores.channels;
  const projects: {get(accountId: number, projectId: string): {archivedAt?: Date | null} | undefined} = createProjectStore(bindings);
  const secrets = daemonChannelSecrets(daemon);
  /** The channel runtime, made with the agent server it runs chats on. */
  const runtime = async (): Promise<Channels> => {
    if (!daemon.channelRuntime) await (await import('./chat-stores.ts')).loadAgentServer(daemon, bindings);
    return daemon.channelRuntime as Channels;
  };
  const refuse = (code: 'BAD_REQUEST' | 'NOT_FOUND' | 'INTERNAL_SERVER_ERROR', message: string): never => {
    throw new core.TRPCError({code, message});
  };
  const removals = new Map<string, Promise<{success: true}>>();
  const removalKey = (accountId: number, id: string) => `${accountId}:${id}`;
  const connectionForChange = (accountId: number, id: string) => {
    daemon.data.accounts.requireAccount(accountId);
    const connection = removals.has(removalKey(accountId, id)) ? undefined : store.getConnection(accountId, id);
    return connection ?? refuse('NOT_FOUND', 'Connection not found');
  };
  /** The Project must exist and not be archived (2, Create step 2). */
  const projectChecked = (accountId: number, projectId: string | null | undefined) => {
    if (!projectId) return;
    const project = projects.get(accountId, projectId);
    if (!project) refuse('NOT_FOUND', `Project not found: ${projectId}`);
    if (project?.archivedAt) refuse('BAD_REQUEST', `Project is archived: ${projectId}`);
  };
  const credentialsChecked = async (credentials: ConnectionCredentials) => {
    try {
      await checkConnectionCredentials({...credentials, botToken: await (await secretReferences(daemon)).resolveValue(credentials.botToken, {fresh: true})});
    } catch (error) {
      if (error instanceof CredentialCheckFailed) await forgetSecretReference(daemon, credentials.botToken);
      if (error instanceof CredentialCheckFailed || error instanceof SecretReferenceError) refuse('BAD_REQUEST', error.message);
      throw error;
    }
  };
  const started = async (accountId: number, id: string) => {
    const channels = await runtime();
    const connection = connectionForChange(accountId, id);
    try {
      await channels.startConnection(accountId, connection);
    } catch (error) {
      refuse('INTERNAL_SERVER_ERROR', error instanceof Error ? error.message : String(error));
    }
  };
  const answer = (accountId: number, id: string) => store.toPublicConnection(accountId, connectionForChange(accountId, id));

  /** Create (2): the Project, the platform's check, the tokens to the Keychain, the row, the default policy, the owner, the start. */
  async function createChannelConnection(accountId: number, input: CreateInput) {
    projectChecked(accountId, input.projectId);
    await credentialsChecked(input);
    daemon.data.accounts.requireAccount(accountId);
    const id = randomUUID();
    const config: Config = input.platform === 'discord' ? {platform: 'discord', projectId: input.projectId, applicationId: input.applicationId!, publicKey: input.publicKey!} : {platform: input.platform, projectId: input.projectId};
    // Keep a cleanup address before saving any secret, even if the second write or rollback fails.
    store.insertConnection(accountId, {id, platform: input.platform, displayName: PLATFORM_NAMES[input.platform], configJson: config, enabled: false, status: 'disconnected'});
    try {
      secrets.save(accountId, id, input.platform, 'bot', input.botToken);
      if (input.platform === 'slack' && input.appToken) secrets.save(accountId, id, input.platform, 'app', input.appToken);
      store.setConnectionPolicy(accountId, id, channelsStore.defaultPolicy);
      store.updateConnection(accountId, id, {enabled: true});
    } catch (error) {
      try {
        secrets.clear(accountId, id, input.platform);
        await forgetSecretReference(daemon, input.botToken);
        await forgetSecretReference(daemon, input.appToken);
        store.deleteConnection(accountId, id);
      } catch (cleanup) {
        throw new AggregateError([error, cleanup], 'Channel setup failed and credential cleanup is pending.');
      }
      throw error;
    }
    if (input.owner) {
      store.upsertPrincipal(accountId, {connectionId: id, senderId: input.owner.senderId, displayName: input.owner.displayName ?? null});
      store.setPrincipalPairingApproval(accountId, id, input.owner.senderId, true);
    }
    await started(accountId, id);
    return answer(accountId, id);
  }

  /** Update (2): the refusals, a config that no longer parses, new credentials checked, saved, then stopped or restarted. */
  async function updateChannelConnection(accountId: number, input: UpdateInput) {
    const connection = connectionForChange(accountId, input.connectionId);
    if (input.projectId !== undefined) projectChecked(accountId, input.projectId);
    if (input.appToken !== undefined && connection.platform !== 'slack') refuse('BAD_REQUEST', 'App token is only supported for Slack');
    if ((input.applicationId !== undefined || input.publicKey !== undefined) && connection.platform !== 'discord') refuse('BAD_REQUEST', 'Discord config is only supported for Discord');
    const parsed = channelsStore.connectionConfigSchema.safeParse(connection.configJson);
    if (!parsed.success || !parsed.data) {
      store.updateConnection(accountId, connection.id, {status: 'error', statusCode: 'INVALID_PAYLOAD', statusMessage: 'Invalid connection config'});
      refuse('INTERNAL_SERVER_ERROR', 'Invalid connection config');
    }
    // The bound schema checked the config; its parse is typed unknown.
    const config = parsed.data as Config, merged: Config = {...config, ...input.projectId !== undefined ? {projectId: input.projectId} : {},
      ...input.applicationId !== undefined ? {applicationId: input.applicationId} : {}, ...input.publicKey !== undefined ? {publicKey: input.publicKey} : {}};
    const discordChanged = connection.platform === 'discord' && (input.botToken !== undefined || input.applicationId !== undefined || input.publicKey !== undefined);
    if (discordChanged) {
      const botToken = input.botToken ?? secrets.read(accountId, connection.id, 'discord', 'bot') ?? refuse('INTERNAL_SERVER_ERROR', 'Missing Discord bot token');
      await credentialsChecked({platform: 'discord', botToken, applicationId: merged.applicationId, publicKey: merged.publicKey});
    } else if (input.botToken !== undefined) await credentialsChecked({platform: connection.platform, botToken: input.botToken});
    // A platform check can finish after the connection or account was removed.
    connectionForChange(accountId, connection.id);
    const oldBot = input.botToken !== undefined ? secrets.read(accountId, connection.id, connection.platform, 'bot') : undefined;
    const oldApp = input.appToken !== undefined ? secrets.read(accountId, connection.id, connection.platform, 'app') : undefined;
    if (input.botToken !== undefined) secrets.save(accountId, connection.id, connection.platform, 'bot', input.botToken);
    if (input.appToken !== undefined) secrets.save(accountId, connection.id, connection.platform, 'app', input.appToken);
    if (oldBot && oldBot !== input.botToken) await forgetSecretReference(daemon, oldBot);
    if (oldApp && oldApp !== input.appToken) await forgetSecretReference(daemon, oldApp);
    const enabled = input.enabled ?? connection.enabled;
    store.updateConnection(accountId, connection.id, {enabled, configJson: merged});
    const credentials = input.botToken !== undefined || input.appToken !== undefined || discordChanged;
    if (!enabled) await (await runtime()).stopConnection(accountId, connection.id);
    else if (credentials || (input.enabled && !connection.enabled)) await started(accountId, connection.id);
    return answer(accountId, connection.id);
  }

  function removeChannelConnection(accountId: number, id: string) {
    const key = removalKey(accountId, id);
    const pending = removals.get(key);
    if (pending) return pending;
    const removal = Promise.resolve().then(async () => {
      daemon.data.accounts.requireAccount(accountId);
      const connection = store.getConnection(accountId, id);
      if (connection) {
        // A failed cleanup keeps the disabled record so it can be retried.
        store.updateConnection(accountId, id, {enabled: false});
        await daemon.channelRuntime?.stopConnection(accountId, id);
        daemon.data.accounts.requireAccount(accountId);
        const oldBot = secrets.read(accountId, id, connection.platform, 'bot');
        const oldApp = connection.platform === 'slack' ? secrets.read(accountId, id, connection.platform, 'app') : undefined;
        secrets.clear(accountId, id, connection.platform);
        await forgetSecretReference(daemon, oldBot);
        await forgetSecretReference(daemon, oldApp);
        store.deleteConnection(accountId, id);
      }
      return {success: true} as const;
    }).finally(() => removals.delete(key));
    removals.set(key, removal);
    return removal;
  }

  /** Restart (2): the config check, then stopped and started. */
  async function restartChannelConnection(accountId: number, connectionId: string) {
    const connection = connectionForChange(accountId, connectionId);
    if (!channelsStore.connectionConfigSchema.safeParse(connection.configJson).success) {
      store.updateConnection(accountId, connection.id, {status: 'error', statusCode: 'INVALID_PAYLOAD', statusMessage: 'Invalid connection config'});
      refuse('INTERNAL_SERVER_ERROR', 'Invalid connection config');
    }
    await (await runtime()).stopConnection(accountId, connectionId);
    await started(accountId, connectionId);
  }

  /** Settings' approve and reject (5), by request id. */
  const pairing = (decide: 'approvePairing' | 'rejectPairing') => async (accountId: number, requestId: string) => {
    const request = store.getPairingRequest(accountId, requestId) ?? refuse('BAD_REQUEST', 'Pairing request not found or expired');
    try {
      await (await runtime()).pipeline[decide](accountId, request.connectionId, requestId);
    } catch (error) {
      refuse('BAD_REQUEST', error instanceof Error ? error.message : String(error));
    }
    return {};
  };

  const schema = bindings.schema;
  return createChannelsNamespace({channels: {
    ...store,
    // Aux takes no payment: every account may use channels.
    planProcedure: () => core.accountProcedure, allowedPlans: [],
    rethrowAsTRPCError: (error: unknown) => {
      throw error;
    },
    createConnectionInputSchema: schema('createConnectionInputSchema'), updateConnectionInputSchema: schema('updateConnectionInputSchema'), connectionPublicSchema: schema('connectionPublicSchema'),
    approvePairingInputSchema: schema('approvePairingInputSchema'), principalPublicSchema: schema('principalPublicSchema'), removePrincipalInputSchema: schema('removePrincipalInputSchema'),
    updatePrincipalInputSchema: schema('updatePrincipalInputSchema'), updatePolicyInputSchema: schema('updatePolicyInputSchema'),
    createChannelConnection, updateChannelConnection, removeChannelConnection, restartChannelConnection,
    approvePairingAndReplay: pairing('approvePairing'), rejectPairing: pairing('rejectPairing'),
    /** Sender names and avatars from the running connection's platform, when it knows them. */
    resolveSenderProfiles: async (accountId: number, connectionId: string, senderIds: string[]) => {
      const transport = daemon.channelRuntime?.transport(accountId, connectionId), known = new Map<string, {displayName?: string; avatarUrl?: string | null}>();
      if (!transport?.resolveUserProfile) return known;
      for (const id of new Set(senderIds)) {
        const profile = await transport.resolveUserProfile(id).catch(() => null) as {fullName?: string; userName?: string; avatarUrl?: string} | null;
        if (profile) known.set(id, {displayName: profile.fullName || profile.userName || id, avatarUrl: profile.avatarUrl ?? null});
      }
      return known;
    },
  }}) as ProcedureRecord;
}
