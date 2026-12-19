import {deviceLabel, macName} from '../auth/device-name.ts';
import {ServiceError} from '../auth/service.ts';
import {createHash} from 'node:crypto';
import {EventEmitter} from 'node:events';
import {z} from 'zod';
import {createProjectStore} from '../aux-modules.ts';
import type {Bindings} from '../bindings.ts';
import type {Daemon} from '../daemon.ts';
import {FileJsonStoreBackend} from '../data/json-file.ts';
import {managedProducers} from '../lifecycle/producers.ts';
import nodePath from 'node:path';
import {createFilesChannel} from '../remote/files-channel.ts';
import type {DeviceCodeRequest} from '../auth/account-actions.ts';
import {REVOKED} from '../remote/host-link.ts';
import {daemonRemoteCustody} from '../remote/custody.ts';
import {createDirectRuntime} from '../remote/direct-runtime.ts';
import {daemonRemotePqCustody} from '../remote/pq-custody.ts';
import {codeConfirmations, isCodeSealed} from '../remote/pairing-sign-in.ts';
import {createPreviewAlerts, type PreviewAlert} from '../remote/preview-alerts.ts';
import {createLiveActivityDelivery} from '../remote/live-activity.ts';
import {BOOKMARKS_PROCEDURE, createRemoteBookmarks} from '../remote/bookmarks.ts';
import type {OrganizationExport} from '../../../shared/spaces-file.ts';
import {directLauncher} from '../direct-launcher.ts';
import {chats} from './chat-stores.ts';
import type {Core} from '../trpc/core.ts';
import type {ProcedureRecord} from '../trpc/placeholders.ts';
import {createDevelopmentPreviewChannel} from '../remote/development-preview.ts';
import {createLiveViewChannel} from '../remote/live-view.ts';
import {LIVE_VIEW_PATH, RELAY_GATED_FEATURES} from '../remote/protocol.ts';
import {REATTACH_FEATURE} from '../remote/reattach.ts';
import {classifyRouteAddress, createRouteFailoverManager, type RouteCandidate, type RouteFailoverManager, type RoutePreference} from '../remote/route-failover.ts';
import {createTailscaleServeManager, DEFAULT_TAILSCALE_HTTPS_PORT} from '../remote/tailscale-serve.ts';
import {supervisedProcesses} from '../code/processes.ts';
import {pendingQuestion} from '../data/question-evidence.ts';
import {providerQuestionIsPending} from '../engine/provider-questions.ts';

export const NEEDS_BINDINGS = true;

// A feature can name procedures added to the phone's allowlist (src/remote/protocol.ts), which a phone calls only on a Mac
// that lists the feature: `code-review-v1` is code.status, changes, checkpoints, diff, fileDiff and compare,
// `cli-plan-mode-v1` is models.providerCliPlan and providerCliSetPlan, and `dev-server-stop-v1` is code.clearScript, the
// Stop of a dev server code.status lists in `devServers`. Two features name no new procedure, only new input a Mac
// without them drops: `code-project-files-v1` is {projectId} on code.files, file and searchFiles (a Project's files without
// a chat), and `code-compare-paths-v1` is {paths} on code.compare (the branch's patches in one answer). The relay ends a sealed channel for a procedure it does not list.
// A feature in RELAY_GATED_FEATURES (src/remote/protocol.ts) is offered only while this account's relay link says, at its
// last connect, that the relay carries it, so a relay rolled back to before it never meets its procedure; the others were
// deployed on every relay before a Mac that names them shipped.
export const REMOTE_CAPABILITIES = Object.freeze({protocolVersion: 1, features: Object.freeze([
  'chat-cursor-v1', 'chat-resync-v1', 'chat-search-v1', 'task-start-request-id-v1', 'code-review-v1', 'cli-plan-mode-v1', 'durable-chat-command-v1', 'tailscale-preview-v1', 'paired-preview-v1',
  'dictation-vocabulary-v1', 'dictation-vocabulary-100-v1', 'question-evidence-v1', 'codex-async-questions-v1', 'model-usage-report-v1', 'acp-thread-controls-v1', 'github-issue-writes-v1', 'atomic-plan-approval-v1',
  'project-clone-v1', 'sealed-rpc-seg-v1', 'bookmarks-sync-v1', 'terminal-stream-v1', 'swarm-v1', 'code-project-files-v1', 'code-compare-paths-v1', 'chat-goals-v1', 'widgets-v1', 'widgets-state-v1',
])});
/** `errored`: the service refuses this Mac a host token (host-link.ts `refused`); `error` is its reason. */
/** `local`: on, with no relay link because the account is signed out; devices paired with this Mac alone reach it on its
 * private network. */
export type RemoteControlStatus = {status: 'disabled' | 'local' | 'connecting' | 'connected' | 'errored'; deviceName: string; error?: string;
  /** Pairing: `available` with Keychain custody (the signed app), `enrolled` once this Mac is switched on and has its host
   * ID for the account, `local` while it is switched on (pairing with this Mac alone needs neither), `listening` while
   * the private-network listener is up. */
  direct: {available: boolean; enrolled: boolean; local: boolean; listening: boolean; error?: string}};

export const NO_DEVICE = 'Remote Control requires a registered desktop device';
export const SIGNED_OUT = 'Sign in to Aux on this Mac to use Remote Control.';
/** The service itself answered the token request and refused it: a 4xx with its own code, other than a timeout or a rate
 * limit, which asking again soon won't change. A 4xx from Cloudflare's edge carries no code of the service's. */
const isRefusal = (error: unknown) => error instanceof ServiceError && error.code !== undefined && error.status >= 400 && error.status < 500
  && error.status !== 408 && error.status !== 429;

/** This Mac's name as the phone shows it. */
const deviceName = () => macName();

type Switch = {enabled: boolean; hostId?: string; previewAlerts?: PreviewAlert[]};
type Link = ReturnType<typeof import('../remote/host-link.ts').createHostLink>;

const made = new WeakMap<Daemon, ReturnType<typeof makeRemoteControl>>();
/** The daemon's Remote Control: one switch file and at most one relay link per account. */
export function remoteControl(daemon: Daemon, bindings: Bindings) {
  let runtime = made.get(daemon);
  if (!runtime) made.set(daemon, runtime = makeRemoteControl(daemon, bindings));
  return runtime;
}

function makeRemoteControl(daemon: Daemon, bindings: Bindings) {
  const stores = new Map<number, FileJsonStoreBackend<Switch>>(), links = new Map<number, Link>(), revoked = new Map<number, string>();
  const directScopes = new Map<number, string>();
  const failovers = new Map<number, RouteFailoverManager>();
  let directReconcile = Promise.resolve();
  let directError: string | undefined;
  const custody = daemonRemoteCustody(accountId => void daemon.data.accounts.requireAccount(accountId));
  const pqCustody = custody && daemonRemotePqCustody();
  const actions = async () => (await import('../auth/account-actions.ts')).accountActions(daemon, bindings, await cloud());
  let bookmarksRuntime: Promise<ReturnType<typeof createRemoteBookmarks>> | undefined;
  const bookmarks = (accountId: number, input: unknown) => {
    if (!bookmarksRuntime) {
      bookmarksRuntime = import('./sync.ts').then(async ({organizationSync, spaceSyncChoices}) => {
        const [organization, choices] = await Promise.all([organizationSync(daemon, bindings), spaceSyncChoices(daemon)]);
        return createRemoteBookmarks({
          exportState: id => organization.browser(id).export() as Promise<OrganizationExport>,
          apply: (id, params) => organization.browser(id).apply(params) as Promise<{exportRevision: number; results: {index: number; status: 'applied' | 'unchanged' | 'deferred' | 'rejected'; code?: string}[]}>,
          exclusive: (id, action) => organization.exclusive(id, action),
          settled: id => organization.settled(id),
          readChoices: id => choices.read(id),
          changed: (id, event) => organization.changed(id, event),
        });
      });
    }
    return bookmarksRuntime.then(runtime => runtime.call(accountId, input));
  };
  const activities = createLiveActivityDelivery({
    approved: pair => directScope(pair.accountId) === pair.scope &&
      custody?.approved(pair.accountId, pair.scope, pair.deviceId)?.generation === pair.generation,
    stage: async (accountId, id) => {
      const chat = chats(daemon, bindings).get(accountId, id);
      if (!chat || chat.ephemeral || chat.incognito) return undefined;
      if (chat.status === 'suspended') return 'waiting';
      return chat.status === 'running' ? 'working' : 'finished';
    },
    post: async (accountId, request, current) => {
      const account = await cloud(), registration = await device(accountId), {hostId, enabled} = store(accountId).read();
      if (!registration || !hostId || !enabled || !signedIn(accountId) || current?.() === false)
        throw new Error('Live Activity needs an enabled paired Mac.');
      const {action, ...fields} = request;
      return account.authenticated<{delivered?: boolean; remove?: boolean}>(accountId, 'POST', `/remote/push/activity/${action}`,
        {hostId, localAccountId: accountId, device: registration, ...fields});
    },
    log: operation => daemon.logger.warn('[RemoteControl] Live Activity operation did not finish', {operation}),
  });
  const projects = createProjectStore(bindings);
  const previewAlerts = createPreviewAlerts({
    approved: pair => directScope(pair.accountId) === pair.scope &&
      custody?.approved(pair.accountId, pair.scope, pair.deviceId)?.generation === pair.generation,
    project: (accountId, sessionId) => {
      const chat = chats(daemon, bindings).get(accountId, sessionId);
      return chat && !chat.ephemeral && !chat.incognito && !chat.archivedAt &&
        typeof chat.projectId === 'string' && projects.get(accountId, chat.projectId) ? chat.projectId : undefined;
    },
    preview: async (accountId, sessionId, readyId) => {
      const code = (globalThis as {__auxCode?: {
        readyPairedPreview(accountId: number, sessionId: string, readyId: string): Promise<{id: string} | undefined>;
      }}).__auxCode;
      return code?.readyPairedPreview(accountId, sessionId, readyId);
    },
    read: accountId => store(accountId).read().previewAlerts ?? [],
    edit: (accountId, update) => change(accountId, raw => ({...raw, previewAlerts: update(raw.previewAlerts ?? [])})),
    post: async (accountId, request, current) => {
      const account = await cloud(), registration = await device(accountId), {hostId, enabled} = store(accountId).read();
      if (!registration || !hostId || !enabled || !signedIn(accountId) || !current())
        throw new Error('Preview notifications need an enabled paired Mac.');
      const {action, ...fields} = request;
      await account.authenticated(accountId, 'POST', `/remote/push/preview/${action}`,
        {hostId, localAccountId: accountId, device: registration, ...fields});
    },
  });
  const direct = custody && createDirectRuntime({custody, name: deviceName(), pairingScope, localScope,
    allowedAccount: accountId => !!directScope(accountId) || !!localScope(accountId),
    authorizedScope: directScope,
    accountPaused: accountId => daemon.data.accounts.getAccount(accountId)?.authStatus === 'paused',
    call: (accountId, path, input) => callProcedure(daemon, accountId, path, input),
    claimLiveActivity: activities.claim,
    previewAlerts: previewAlerts.call,
    // Each device binds its ML-DSA key once over its hybrid session, then resumes with version 3 (pq-admission.ts). An
    // account pairing's binding names the relay enrollment its scope was made under.
    ...(pqCustody ? {postQuantum: {custody: pqCustody,
      relayHostId: (accountId: number) => links.get(accountId)?.relayFeatures().includes('sealed-v3') ? readSwitch(accountId).hostId : undefined}} : {}),
    openLocal: (accountId, path) => openLocal(daemon, accountId, path, bindings),
    openPreview: (accountId, chatId, previewId) => createDevelopmentPreviewChannel(async () => {
      await (await daemon.api()).warm(['code']);
      const code = (globalThis as {__auxCode?: {
        resolvePairedPreview(accountId: number, chatId: string, previewId: string): Promise<number | undefined>;
      }}).__auxCode;
      return code?.resolvePairedPreview(accountId, chatId, previewId);
    }),
    log: (message, fields) => daemon.logger.warn(message, fields), launcher: daemon.launcher ?? directLauncher,
    // A phone that scanned the invitation signs in to the account with a sealed request, answered in the pairing dialog. It
    // is asked only while pairing is open, which needs the account's user (pairingScope).
    signIns: {
      pending: async accountId => (await (await actions()).deviceCodePending(accountId)).requests,
      // `repeatable`: the answer makes no invitation (the allowed phone is set the same way again), so a retry after a lost
      // reply may be told the decision was taken.
      decide: async (accountId, id, proof, allow) => (await actions()).deviceCodeDecide(accountId,
        {id, proof, expectedAccountId: daemon.data.accounts.requireAccount(accountId).userId!, decision: allow ? 'approve' : 'deny', repeatable: true}),
    }});
  const store = (accountId: number) => {
    let found = stores.get(accountId);
    if (!found) stores.set(accountId, found = new FileJsonStoreBackend<Switch>(daemon.data.paths.remoteControlJson(accountId), {enabled: false}, {write: work => daemon.boundary.sync(work), noteUntracked: () => daemon.boundary.noteUntracked()}));
    return found;
  };
  const switches = new Map<number, Switch>();
  const readSwitch = (accountId: number) => switches.get(accountId) ?? switches.set(accountId, store(accountId).read()).get(accountId)!;
  const change = (accountId: number, edit: (raw: Switch) => Switch) => {
    const saved = store(accountId).withLock(raw => {
      const next = edit(raw);
      return JSON.stringify(next) === JSON.stringify(raw) ? {result: raw} : {result: next, next};
    });
    switches.set(accountId, saved);
  };
  const cloud = async () => (await import('../auth/cloud.ts')).cloudAccount(daemon, bindings);
  /** This Mac's registration for the service as the account knows it, or none without the native installation key. */
  const device = async (accountId: number) => (await cloud()).device(accountId);
  const signedIn = (accountId: number) => {
    const account = daemon.data.accounts.getAccount(accountId);
    return account?.mode === 'cloud' && (account.authStatus ?? 'active') === 'active' && !!daemon.data.accounts.getSession(accountId);
  };
  function pairingScope(accountId: number, {hostId}: Switch = readSwitch(accountId)) {
    const account = daemon.data.accounts.getAccount(accountId);
    if (!account?.userId || account.mode !== 'cloud' || (account.authStatus ?? 'active') !== 'active' || !daemon.data.accounts.getSession(accountId)) return undefined;
    return hostId ? JSON.stringify([account.incarnationId, account.userId, hostId]) : undefined;
  }
  /** The scope devices pair under while this account is switched on; none while it is off. */
  function directScope(accountId: number) {
    const state = readSwitch(accountId);
    return state.enabled ? pairingScope(accountId, state) : undefined;
  }
  /** The scope of a pairing with this Mac alone while this account is switched on, signed in or not: the account slot's
   * incarnation and this Mac's pairing key, so a slot made again or a new key pairs nothing that came before. */
  function localScope(accountId: number) {
    const account = daemon.data.accounts.getAccount(accountId);
    if (!custody || !account || !readSwitch(accountId).enabled) return undefined;
    return JSON.stringify(['local', account.incarnationId, createHash('sha256').update(custody.identity().publicKey).digest('base64url')]);
  }
  /** What the listener serves for an account: its account scope and its local one. */
  const servedScopes = (accountId: number) => {
    const scopes = [directScope(accountId), localScope(accountId)];
    return scopes.some(Boolean) ? JSON.stringify(scopes) : undefined;
  };
  function reconcileDirect() {
    if (!direct) return Promise.resolve();
    directReconcile = directReconcile.then(async () => {
      directError = undefined;
      for (const [id, previous] of directScopes) {
        if (servedScopes(id) === previous) continue;
        direct.cancelAccount(id);
        directScopes.delete(id);
      }
      for (const {id} of daemon.data.accounts.getAll().accounts) {
        const scope = servedScopes(id);
        if (scope) directScopes.set(id, scope);
      }
      if (directScopes.size) {
        await direct.start();
        void tailscale.reconcile().catch(() => undefined);
      } else {
        await tailscale.stop();
        await direct.stop();
      }
    }).catch(error => {
      directError = error instanceof Error ? error.message : String(error);
      daemon.logger.warn('[RemoteControl] direct listener could not reconcile', {error});
    });
    return directReconcile;
  }

  /** A host token: refresh the enrolment this account has, or enroll (again after a 404 or 409). */
  const token = async (accountId: number) => {
    const registration = await device(accountId);
    if (!registration) throw new Error(NO_DEVICE);
    const account = await cloud(), {hostId} = store(accountId).read();
    type Token = {hostId: string; hostToken: string; expiresAt: number | string};
    if (hostId) {
      try {
        return await account.authenticated<Token>(accountId, 'POST', '/remote/hosts/refresh', {hostId, localAccountId: accountId, device: registration});
      } catch (error) {
        if (![404, 409].includes((error as {status?: number}).status ?? 0)) throw error;
      }
    }
    const enrolled = await account.authenticated<Token>(accountId, 'POST', '/remote/hosts/enroll', {localAccountId: accountId, device: registration});
    change(accountId, raw => ({...raw, hostId: enrolled.hostId}));
    await reconcileDirect();
    return enrolled;
  };

  async function startLink(accountId: number) {
    if (links.has(accountId) || !store(accountId).read().enabled || !signedIn(accountId) || !await device(accountId)) return;
    const [{createHostLink}, {connectRelay}, WebSocket] = await Promise.all([import('../remote/host-link.ts'), import('../remote/relay-socket.ts'), import('ws').then(module => module.WebSocket)]);
    if (links.has(accountId)) return;
    const link = createHostLink({
      token: () => token(accountId),
      refresh: async () => token(accountId),
      connect: (url, hostToken) => connectRelay(url, hostToken, WebSocket),
      ...(direct ? {openSealedPeer: (send: (text: string) => void, close: (reason?: string) => void) => direct.openRelayPeer(accountId, send, close)} : {}),
      refused: isRefusal,
      revoked: () => {
        revoked.set(accountId, REVOKED);
        links.delete(accountId);
        change(accountId, raw => ({...raw, enabled: false}));
        void reconcileDirect();
      },
      log: (message, fields) => daemon.logger.info(message, {accountId, ...fields}),
    });
    links.set(accountId, link);
    link.start();
  }
  const stopLink = (accountId: number) => {
    links.get(accountId)?.stop();
    links.delete(accountId);
  };
  const reconcile = async () => {
    for (const {id} of daemon.data.accounts.getAll().accounts) {
      if (store(id).read().enabled && signedIn(id)) await startLink(id).catch(error => daemon.logger.warn('[RemoteControl] The link could not start', {accountId: id, error}));
      else stopLink(id);
    }
    for (const id of links.keys()) if (!daemon.data.accounts.getAccount(id)) stopLink(id);
    await reconcileDirect();
  };
  const tailscale = createTailscaleServeManager({
    ...(daemon.launcher ? {runner: supervisedProcesses(daemon.launcher)} : {}),
    ...(direct ? {openSealedPeer: (send, close) => direct.openTailscalePeer(send, close)} : {}),
    logger: daemon.logger,
  });

  const buildSelfRouteCandidates = async (accountId: number) => {
    const [ts, addresses] = await Promise.all([
      tailscale.status().catch(() => undefined),
      Promise.resolve(direct?.addresses() ?? []),
    ]);
    const candidates: RouteCandidate[] = [];
    const availableRoutes: Partial<Record<'lan' | 'tailscale' | 'relay', string>> = {};
    const port = 21530;
    for (const addr of addresses) {
      const kind = classifyRouteAddress(addr);
      if (kind === 'lan' && !availableRoutes.lan) {
        const endpoint = `${addr}:${port}`;
        availableRoutes.lan = endpoint;
        candidates.push({route: 'lan', endpoint, host: addr, port});
      } else if (kind === 'tailscale' && !availableRoutes.tailscale) {
        const endpoint = `${addr}:${port}`;
        availableRoutes.tailscale = endpoint;
        candidates.push({route: 'tailscale', endpoint, host: addr, port});
      }
    }
    if (ts?.serve.active && ts.serve.url) {
      availableRoutes.tailscale = ts.serve.url;
      candidates.unshift({route: 'tailscale', endpoint: ts.serve.url});
    } else if (ts?.running && ts.tailscaleIPs[0] && !availableRoutes.tailscale) {
      const endpoint = `${ts.tailscaleIPs[0]}:${port}`;
      availableRoutes.tailscale = endpoint;
      candidates.push({route: 'tailscale', endpoint, host: ts.tailscaleIPs[0], port});
    }
    const hostId = store(accountId).read().hostId;
    if (signedIn(accountId) && hostId) {
      const endpoint = 'https://relay.withaux.com';
      availableRoutes.relay = endpoint;
      candidates.push({route: 'relay', endpoint});
    }
    return {candidates, availableRoutes, tailscaleServeUrl: ts?.serve.active ? ts.serve.url : undefined, localOnly: !signedIn(accountId)};
  };

  const failoverFor = (accountId: number): RouteFailoverManager => {
    let manager = failovers.get(accountId);
    if (!manager) {
      manager = createRouteFailoverManager({
        filePath: nodePath.join(daemon.data.paths.accountRoot(accountId), 'remote-routes.json'),
        write: work => daemon.boundary.sync(work),
        backgroundCandidates: async () => {
          const {candidates} = await buildSelfRouteCandidates(accountId);
          return candidates.length ? [{hostId: '__self__', candidates}] : [];
        },
      });
      manager.start();
      failovers.set(accountId, manager);
    }
    return manager;
  };

  daemon.boundary.registerProducerStop(async () => {
    for (const id of [...links.keys()]) stopLink(id);
    for (const rf of failovers.values()) rf.stop();
    await tailscale.stop();
    activities.stop();
    previewAlerts.stop();
    await direct?.stop();
  });

  /** Where pairing invitations come from for this account: the Mac's secure store, and its host on the relay. */
  const pairingFor = (accountId: number) => {
    if (!direct) throw new Error('Pairing needs Aux’s signed Mac secure store');
    const relayHostId = store(accountId).read().hostId;
    if (!relayHostId || !directScope(accountId)) throw new Error('Turn on Remote Control and connect this Mac to your Aux account before pairing');
    return {direct, relayHostId};
  };
  /** The pairing dialog's invitation: the account's, which also pairs through the relay, or, signed out or not yet
   * enrolled, one with no relay host and no email, which pairs with this Mac alone on its private network. */
  const invitationFor = (accountId: number) => {
    if (!direct) throw new Error('Pairing needs Aux’s signed Mac secure store');
    if (directScope(accountId)) return pairingFor(accountId);
    if (localScope(accountId)) return {direct, relayHostId: undefined};
    throw new Error('Turn on Remote Control before pairing');
  };
  /** Sign-in requests confirmed by code (pairing-sign-in.ts): approving one sealed under its device's code pairs that device. */
  const confirmations = codeConfirmations({
    pending: async accountId => (await (await actions()).deviceCodePending(accountId)).requests,
    invite: async (accountId, device) => {
      const {direct: runtime, relayHostId} = pairingFor(accountId);
      return runtime.inviteDevice(accountId, relayHostId, device);
    },
    decide: async (accountId, decision) => (await actions()).deviceCodeDecide(accountId, decision),
  });

  const status = async (accountId: number): Promise<RemoteControlStatus> => {
    const enrolled = !!direct && !!directScope(accountId), local = !!direct && !!localScope(accountId), serving = enrolled || local;
    const base = {deviceName: deviceName(), direct: {available: !!direct, enrolled, local,
      listening: serving && direct!.listening, ...(serving && directError ? {error: directError} : {})}};
    if (store(accountId).read().enabled !== true) {
      const error = revoked.get(accountId);
      return {status: 'disabled', ...base, ...error ? {error} : {}};
    }
    const link = links.get(accountId);
    if (link) {
      const {status: state, error} = link.status();
      return {status: state === 'disabled' ? 'connecting' : state, ...base, ...error ? {error} : {}};
    }
    // No link: this Mac is not registered as a device (the native installation key), or the account is not signed in. Signed
    // out it still serves devices paired with it alone (`local`); without the signed app's custody there is nothing to serve.
    if (!await device(accountId)) return {status: 'connecting', ...base, error: NO_DEVICE};
    if (signedIn(accountId)) return {status: 'connecting', ...base};
    return local ? {status: 'local', ...base} : {status: 'disabled', ...base, error: SIGNED_OUT};
  };
  return {
    status,
    bookmarks,
    previewReady: previewAlerts.ready,
    privateAddresses: () => direct?.addresses() ?? [],
    tailscaleServeUrl: () => tailscale.activeUrl(),
    /** The gated features this account's relay carries, as its link's last connect said. */
    relayFeatures: (accountId: number) => links.get(accountId)?.relayFeatures().filter(feature => RELAY_GATED_FEATURES.includes(feature)) ?? [],
    /** The switch as saved (`{enabled, hostId}`), for the phone pushes. */
    state: (accountId: number) => store(accountId).read(),
    /** This Mac's device registration, for the phone pushes. */
    device,
    /** A chat's Live Activity started on the account's phones by push, for the phone pushes. */
    startLiveActivity: activities.start,
    async invite(accountId: number) {
      const {direct: runtime, relayHostId} = invitationFor(accountId);
      const ts = await tailscale.status().catch(() => undefined);
      return runtime.invite(accountId, relayHostId, relayHostId ? daemon.data.accounts.getAccount(accountId)?.email : undefined, ts?.serve.active ? ts.serve.url : undefined);
    },
    tailscaleStatus: () => tailscale.status(),
    async tailscaleServe(accountId: number, action: 'enable' | 'disable', httpsPort?: number) {
      if (action === 'enable' && store(accountId).read().enabled !== true) {
        throw new Error('Turn on Remote Control before enabling Tailscale Serve.');
      }
      return action === 'enable' ? tailscale.enable(httpsPort ?? DEFAULT_TAILSCALE_HTTPS_PORT) : tailscale.disable(httpsPort);
    },
    failoverFor,
    async routeStatus(accountId: number, hostId?: string) {
      const info = await buildSelfRouteCandidates(accountId);
      return failoverFor(accountId).status(hostId ?? '__self__', {
        ...(info.tailscaleServeUrl ? {tailscaleServeUrl: info.tailscaleServeUrl} : {}),
        localOnly: info.localOnly,
        availableRoutes: info.availableRoutes,
      });
    },
    async probeRoutes(accountId: number, hostId?: string) {
      const info = await buildSelfRouteCandidates(accountId);
      return failoverFor(accountId).probe(hostId ?? '__self__', info.candidates, {
        ...(info.tailscaleServeUrl ? {tailscaleServeUrl: info.tailscaleServeUrl} : {}),
        localOnly: info.localOnly,
      });
    },
    async setRoutePolicy(accountId: number, params: {alwaysOn?: boolean | undefined; preferredRoute?: RoutePreference | undefined; hostId?: string | undefined}) {
      const info = await buildSelfRouteCandidates(accountId);
      return failoverFor(accountId).setPolicy({
        ...(params.alwaysOn !== undefined ? {alwaysOn: params.alwaysOn} : {}),
        ...(params.preferredRoute !== undefined ? {preferredRoute: params.preferredRoute} : {}),
        ...(params.hostId !== undefined ? {hostId: params.hostId} : {}),
      }, {
        ...(info.tailscaleServeUrl ? {tailscaleServeUrl: info.tailscaleServeUrl} : {}),
        localOnly: info.localOnly,
        availableRoutes: info.availableRoutes,
      });
    },
    closeInvitation: (accountId: number) => direct?.closeInvitation(accountId),
    pairedDevices: (accountId: number) => direct?.devices(accountId) ?? [],
    pendingPair: (accountId: number) => direct?.pairing(accountId) ?? null,
    /** The answer to what `pendingPair` showed: a phone's sign-in names its request. */
    async respondPair(accountId: number, {deviceId, requestId, allow}: {deviceId: string; requestId?: string | undefined; allow: boolean}) {
      if (requestId) return {answered: await direct?.respondSignIn(accountId, requestId, deviceId, allow) ?? false, signIn: true};
      return {answered: direct?.respond(accountId, deviceId, allow) ?? false};
    },
    /** The account's pending sign-in requests for its lists; no request's sealed contents leave the daemon. A phone's sealed
     * request is answered in the pairing dialog of the invitation it scanned: marked `inPairing` while that dialog offers it,
     * and left out otherwise, since no code here confirms it. One sealed under the code its device shows (the portable CLI's)
     * is `pairing`: confirming it signs that device in and pairs it with this Mac. */
    signInRequests(accountId: number, requests: DeviceCodeRequest[]) {
      confirmations.note(accountId, requests);
      return requests.flatMap(({sealed, ...listed}) => {
        // The name as the service lists it, shown as a device's own name is (no control, bidi or invisible characters).
        const request = {...listed, deviceName: deviceLabel(listed.deviceName)};
        return !sealed ? [request] : isCodeSealed(sealed) ? [{...request, pairing: true}] : direct?.offering(accountId, sealed) ? [{...request, inPairing: true}] : [];
      });
    },
    /** Confirming a sign-in request by its code: the lookup, then the decision on what it found (pairing-sign-in.ts). */
    codeConfirmations: confirmations,
    revokePair(accountId: number, deviceId: string) {
      const changed = direct?.revoke(accountId, deviceId) ?? false;
      if (changed) activities.revoke(accountId, deviceId);
      previewAlerts.revoke(accountId, deviceId);
      return changed;
    },
    async set(accountId: number, enabled: boolean) {
      revoked.delete(accountId);
      change(accountId, raw => ({...raw, enabled}));
      if (enabled) {
        await startLink(accountId).catch(error => daemon.logger.warn('[RemoteControl] The link could not start', {accountId, error}));
        await reconcileDirect();
      }
      else {
        stopLink(accountId);
        await reconcileDirect();
        // The service is told too, best effort: the relay closes the host's socket and refuses its token.
        const {hostId} = store(accountId).read();
        if (hostId && signedIn(accountId)) await (await cloud()).authenticated(accountId, 'POST', '/remote/hosts/disable', {hostId})
          .catch(error => daemon.logger.warn('[RemoteControl] The service did not take the turn-off', {accountId, error}));
      }
      return status(accountId);
    },
    start() {
      void reconcile();
      managedProducers(daemon).subscribe<number[]>(listener => daemon.data.accounts.onChange(listener), async accounts => {
        for (const id of accounts) {
          switches.delete(id);
          custody?.forget(id);
        }
        await reconcile();
        // A sign-in again, or a session that changed, may lift what the service refused.
        for (const id of accounts) links.get(id)?.retry();
      });
    },
  };
}

const pairedRepositoryFields: ReadonlyMap<string, readonly string[]> = new Map([
  ['code.projectReviewRepositories', ['projectId']],
  ['code.selectProjectReviewRepositories', ['projectId']],
  ['code.projectReviewChanges', ['projectId', 'repositoryId', 'checkoutId']],
  ['code.projectReviewFile', ['projectId', 'repositoryId', 'checkoutId']],
  ['code.openProjectRepositoryWorktree', ['projectId', 'repositoryId', 'checkoutId']],
]);
/** A phone's procedure, already on the relay's allowlist, on a server-side caller for the link's account. */
export async function callProcedure(daemon: Daemon, accountId: number, path: string, input: unknown): Promise<unknown> {
  if (path === BOOKMARKS_PROCEDURE) {
    if (!made.has(daemon)) await (await daemon.api()).warm(['remoteControl']);
    const runtime = made.get(daemon);
    if (!runtime) throw Object.assign(new Error(`No procedure ${path}`), {code: 'NOT_FOUND'});
    return runtime.bookmarks(accountId, input);
  }
  const required = pairedRepositoryFields.get(path);
  if (required && (!input || typeof input !== 'object' || Array.isArray(input) || required.some(field => {
    const value = (input as Record<string, unknown>)[field];
    return typeof value !== 'string' || value.length === 0;
  }))) {
    throw Object.assign(new Error('Refresh this Project repository before opening it.'), {code: 'BAD_REQUEST'});
  }
  const api = await daemon.api();
  let target: unknown = api.core.createCallerFactory(api.router)({req: undefined, resHeaders: undefined, honoCtx: undefined, clientKind: 'chromium'});
  for (const part of path.split('.')) target = (target as Record<string, unknown> | undefined)?.[part];
  if (typeof target !== 'function') throw Object.assign(new Error(`No procedure ${path}`), {code: 'NOT_FOUND'});
  const forced = input && typeof input === 'object' && !Array.isArray(input) ? {...input, accountId} : input;
  const result = await (target as (input: unknown) => Promise<unknown>)(forced);
  if (path !== 'remoteControl.status') return result;
  const status = result as RemoteControlStatus;
  const relayed = made.get(daemon)?.relayFeatures(accountId) ?? [];
  const capabilities = status.direct.enrolled || status.direct.local
    ? {...REMOTE_CAPABILITIES, features: [...new Set([...REMOTE_CAPABILITIES.features, 'paired-direct-v2', 'sealed-relay-v2', 'live-activity-stage-v1', 'live-activities-concurrent-v1', 'live-activity-push-start-v1',
      'project-repository-review-v1', 'mcp-apps-v1', 'preview-ready-alerts-v1', 'live-view-stream-v1', 'paired-preview-multiplex-v1', REATTACH_FEATURE, ...relayed])]}
    : relayed.length ? {...REMOTE_CAPABILITIES, features: [...new Set([...REMOTE_CAPABILITIES.features, ...relayed])]} : REMOTE_CAPABILITIES;
  const privateAddresses = status.direct.listening ? made.get(daemon)?.privateAddresses() : undefined;
  const tailscaleServeUrl = status.direct.listening ? made.get(daemon)?.tailscaleServeUrl() : undefined;
  return {...status, capabilities, ...privateAddresses ? {privateAddresses} : {}, ...tailscaleServeUrl ? {tailscaleServeUrl} : {}};
}

/** One of the daemon's own sockets, opened in process for a phone's stream: the route's handler gets a socket that behaves
 * as a `ws` WebSocket, and the link gets the other end. */
export function openLocal(daemon: Daemon, accountId: number, path: string, bindings?: Bindings): import('../remote/host-link.ts').LocalSocket {
  const files = path.match(/^\/sessions\/([^/?#]+)\/files(?:\?.*)?$/);
  if (files && bindings) return filesChannel(daemon, bindings, accountId, decodeURIComponent(files[1]!));
  const live = path.match(LIVE_VIEW_PATH);
  if (live) return createLiveViewChannel(async options =>
    callProcedure(daemon, accountId, 'chats.liveView', {...options, sessionId: decodeURIComponent(live[1]!)}));
  const handlerSide = new EventEmitter() as EventEmitter & {readyState: number; bufferedAmount: number; send(data: unknown, done?: (error?: Error) => void): void; close(code?: number, reason?: string): void};
  const toPhone = new Set<(text: string) => void>(), closed = new Set<(code: number, reason: string) => void>();
  const end = (code: number, reason: string) => {
    if (handlerSide.readyState === 3) return;
    handlerSide.readyState = 3;
    handlerSide.emit('close', code, Buffer.from(reason));
    for (const listener of closed) listener(code, reason);
  };
  Object.assign(handlerSide, {
    readyState: 1, bufferedAmount: 0,
    send(data: unknown, optionsOrDone?: unknown, done?: (error?: Error) => void) {
      const cb = typeof optionsOrDone === 'function' ? optionsOrDone as (error?: Error) => void : typeof done === 'function' ? done : undefined;
      if (handlerSide.readyState !== 1) return cb?.(new Error('The socket is closed'));
      const text = typeof data === 'string' ? data : Buffer.isBuffer(data) ? data.toString('utf8') : String(data);
      for (const listener of toPhone) listener(text);
      cb?.();
    },
    close: (code = 1000, reason = '') => end(code, reason),
  });
  if (!daemon.attachSocket?.(path, handlerSide as never, {accountId, clientKind: 'chromium'})) {
    queueMicrotask(() => end(4404, 'No such stream'));
  }
  return {
    send: (text: string) => void (handlerSide.readyState === 1 && handlerSide.emit('message', Buffer.from(text), false)),
    close: (code = 1000, reason = '') => end(code, reason),
    onMessage: (listener: (text: string) => void) => void toPhone.add(listener),
    onClose: (listener: (code: number, reason: string) => void) => void closed.add(listener),
  };
}

function filesChannel(daemon: Daemon, bindings: Bindings, accountId: number, chatId: string) {
  const store = chats(daemon, bindings);
  return createFilesChannel({chatId, exists: () => !!store.get(accountId, chatId), taskDir: nodePath.join(daemon.data.paths.accountTaskRoot(accountId), 'sessions', chatId),
    write: work => daemon.boundary.awaited(work),
    generatedImageReceipt: path => store.generatedImageReceipt(accountId, chatId, path),
    questionPending: request => {
      const current = store.get(accountId, chatId) as {suspension?: Parameters<typeof pendingQuestion>[0]; toolState?: unknown} | undefined;
      return pendingQuestion(current?.suspension, request) || providerQuestionIsPending(current?.toolState, request);
    },
    async uploaded(attachment) {
      const chat = store.get(accountId, chatId);
      if (chat) (await (await import('./sync.ts')).chatSync(daemon, bindings)).queueAttachment(accountId, chat, attachment);
    },
    async recoverAttachment(file) {
      const chat = store.get(accountId, chatId);
      return chat ? (await import('./sync.ts')).restoreChatAttachment(daemon, bindings, accountId, chat, file) : null;
    },
    log: (message, fields) => daemon.logger.warn(message, {accountId, ...fields})});
}

export function create(core: Core, daemon: Daemon, bindings: Bindings): ProcedureRecord {
  const runtime = remoteControl(daemon, bindings);
  return {
    status: core.accountProcedure.query(({ctx}) => runtime.status(ctx.accountId)),
    enable: core.accountProcedure.mutation(({ctx}) => runtime.set(ctx.accountId, true)),
    disable: core.accountProcedure.mutation(({ctx}) => runtime.set(ctx.accountId, false)),
    pairingInvitation: core.accountProcedure.mutation(({ctx}) => runtime.invite(ctx.accountId)),
    closePairingInvitation: core.accountProcedure.mutation(({ctx}) => runtime.closeInvitation(ctx.accountId)),
    pairedDevices: core.accountProcedure.query(({ctx}) => runtime.pairedDevices(ctx.accountId)),
    pendingPairing: core.accountProcedure.query(({ctx}) => runtime.pendingPair(ctx.accountId)),
    respondPairing: core.accountProcedure.input(z.object({deviceId: z.string().uuid(), requestId: z.string().uuid().optional(), allow: z.boolean()}))
      .mutation(({ctx, input}) => runtime.respondPair(ctx.accountId, input)),
    revokeDevice: core.accountProcedure.input(z.object({deviceId: z.string().uuid()}))
      .mutation(({ctx, input}) => ({revoked: runtime.revokePair(ctx.accountId, input.deviceId)})),
    tailscaleStatus: core.accountProcedure.query(() => runtime.tailscaleStatus()),
    tailscaleServe: core.accountProcedure.input(z.object({
      action: z.enum(['enable', 'disable']),
      httpsPort: z.number().int().min(1).max(65535).optional(),
    })).mutation(({ctx, input}) => runtime.tailscaleServe(ctx.accountId, input.action, input.httpsPort)),
    routeStatus: core.accountProcedure.input(z.object({hostId: z.string().min(1).max(128).optional()}))
      .query(({ctx, input}) => runtime.routeStatus(ctx.accountId, input.hostId)),
    probeRoutes: core.accountProcedure.input(z.object({hostId: z.string().min(1).max(128).optional()}))
      .mutation(({ctx, input}) => runtime.probeRoutes(ctx.accountId, input.hostId)),
    setRoutePolicy: core.accountProcedure.input(z.object({
      alwaysOn: z.boolean().optional(),
      preferredRoute: z.enum(['auto', 'lan', 'tailscale', 'relay']).optional(),
      hostId: z.string().min(1).max(128).optional(),
    })).mutation(({ctx, input}) => runtime.setRoutePolicy(ctx.accountId, input)),
  };
}
