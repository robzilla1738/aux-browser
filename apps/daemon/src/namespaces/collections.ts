import {isDeepStrictEqual} from 'node:util';
import {TRPCError} from '@trpc/server';
import {z} from 'zod';
import {COLLECTION_ID} from '../../../shared/collection.ts';
import type {ExportSpace} from '../../../shared/spaces-file.ts';
import {cloudAccount} from '../auth/cloud.ts';
import {SERVICE_API} from '../auth/service.ts';
import {serviceFetch} from '../auth/service-fetch.ts';
import type {Bindings} from '../bindings.ts';
import type {Daemon} from '../daemon.ts';
import {managedProducers} from '../lifecycle/producers.ts';
import {COLLECTION_TIMING, CollectionsError, createCollections, type Collections} from '../sync/collections.ts';
import type {SpacesSettled} from '../sync/organization.ts';
import type {Core} from '../trpc/core.ts';
import type {ProcedureRecord} from '../trpc/placeholders.ts';
import {organizationSync, spaceSyncChoices} from './sync.ts';

export const NEEDS_BINDINGS = true;
declare const AUX_SERVICE_SHARE: string;
const SHARE_ORIGIN = typeof AUX_SERVICE_SHARE === 'string' ? AUX_SERVICE_SHARE : 'https://share.withaux.com';
const UUID = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
const DOCUMENT_TIMEOUT_MS = 20_000;

const made = new WeakMap<Daemon, Promise<Collections>>();
export function collections(daemon: Daemon, bindings: Bindings): Promise<Collections> {
  let runtime = made.get(daemon);
  if (!runtime) made.set(daemon, runtime = (async () => {
    const [organization, choices] = await Promise.all([organizationSync(daemon, bindings), spaceSyncChoices(daemon)]);
    const account = cloudAccount(daemon, bindings), producers = managedProducers(daemon), {accounts, paths} = daemon.data;
    return createCollections({
      shareOrigin: SHARE_ORIGIN,
      owner: accountId => account.isSignedIn(accountId) ? accounts.getAccount(accountId)?.userId ?? null : null,
      service: (accountId, method, path, body) => account.authenticated(accountId, method, path, body),
      async fetchDocument(id, etag) {
        const answer = await serviceFetch(`${SERVICE_API}/collections/${encodeURIComponent(id)}/document`, {
          headers: {accept: 'application/json', ...etag ? {'if-none-match': etag} : {}}, signal: AbortSignal.timeout(DOCUMENT_TIMEOUT_MS)});
        const body = answer.status === 200 ? await answer.json() : (await answer.body?.cancel(), undefined);
        return {status: answer.status, ...answer.headers.get('etag') ? {etag: answer.headers.get('etag')!} : {}, body};
      },
      // The token goes in the body, never the address: the service's request logs keep addresses and headers.
      async follower(id, token, method) {
        const answer = await serviceFetch(`${SERVICE_API}/collections/${encodeURIComponent(id)}/followers`, {method,
          headers: {'content-type': 'application/json'}, body: JSON.stringify({token}), signal: AbortSignal.timeout(DOCUMENT_TIMEOUT_MS)});
        await answer.body?.cancel();
        return answer.status;
      },
      browser: accountId => organization.browser(accountId),
      lastSeen: async accountId => ((await organization.settled(accountId))?.lastExport?.spaces ?? []) as ExportSpace[],
      // Whether a Space syncs, as Settings › Spaces says it (spaces.list): a choice made here that sync has not taken yet, else
      // the account's, else syncing.
      async spaces(accountId) {
        if (!organization.syncsSpaces(accountId)) return null;
        const [made, settled] = await Promise.all([choices.read(accountId), organization.settled(accountId)]);
        return spaceId => {
          const mine = made[spaceId], theirs = settled?.registers[spaceId];
          if (mine && !isDeepStrictEqual(mine, settled?.exported[spaceId])) return mine.sync;
          return theirs ? theirs.v : mine?.sync ?? true;
        };
      },
      exclusive: (accountId, work) => organization.exclusive(accountId, work),
      // What the browser applied from here is a local change for Spaces sync, which carries it to the account's other Macs.
      changed: accountId => organization.changed(accountId, {origin: 'local'}),
      listChanged: accountId => void daemon.bus.emit('collections:changed', {accountId}),
      controlRoot: paths.accountRoot,
      write: work => daemon.boundary.awaited(work),
      schedule: (work, ms) => producers.timer(work, ms),
      accounts: () => accounts.allAccountIds(),
      log: (message, fields) => daemon.logger.info(`[Collections] ${message}`, fields),
    });
  })());
  return runtime;
}

/** Starts the owner's publishing and the followings' checks (§3.1, §3.2): each organization change, from this Mac or
 * brought by Spaces sync, and each settled Spaces sync pass, republishes what changed; every 30 minutes each following is
 * checked. */
export async function startCollections(daemon: Daemon, bindings: Bindings) {
  const [runtime, organization] = await Promise.all([collections(daemon, bindings), organizationSync(daemon, bindings)]), producers = managedProducers(daemon);
  producers.subscribe<import('../bridge.ts').OrganizationSyncChanged>(listener => daemon.bridge.onOrganizationSyncChanged(listener), ({connection}) => runtime.organizationChanged(connection.accountId));
  producers.subscribe<SpacesSettled>(listener => organization.onSpacesSettled(listener), ({accountId, unread}) => runtime.spacesSettled(accountId, unread));
  producers.timer(async () => {
    for (const accountId of daemon.data.accounts.allAccountIds()) await runtime.refresh(accountId, {olderThan: COLLECTION_TIMING.checkMs - 60_000});
  }, COLLECTION_TIMING.checkMs, true);
  daemon.onStop('intervals', () => runtime.close());
  // Off the start path: the service's list and the followings' first check wait for nothing.
  producers.timer(() => runtime.start(), 5000);
}

/** A runtime refusal as the API's error. */
function asTrpc(error: unknown): never {
  if (error instanceof CollectionsError) {
    const code = error.code === 'NOT_FOUND' ? 'NOT_FOUND' : error.code === 'STOPPED' ? 'PRECONDITION_FAILED' : error.code === 'INVALID' ? 'UNPROCESSABLE_CONTENT' : 'SERVICE_UNAVAILABLE';
    throw new TRPCError({code, message: error.message, cause: error});
  }
  throw error;
}

export async function create(core: Core, daemon: Daemon, bindings: Bindings): Promise<ProcedureRecord> {
  const runtime = await collections(daemon, bindings), procedure = core.accountProcedure;
  const source = z.discriminatedUnion('kind', [
    z.object({kind: z.literal('space'), spaceId: UUID}),
    z.object({kind: z.literal('folder'), entryId: UUID}),
    z.object({kind: z.literal('tabs'), title: z.string().max(2000), tabs: z.array(z.object({title: z.string().max(20_000), url: z.string().max(100_000)})).min(1).max(500)}),
  ]);
  return {
    share: procedure.input(z.object({source})).mutation(({ctx, input}) => runtime.share(ctx.accountId, input.source)),
    stop: procedure.input(z.object({id: z.string().regex(COLLECTION_ID)})).mutation(({ctx, input}) => runtime.stop(ctx.accountId, input.id)),
    marks: procedure.query(({ctx}) => runtime.marks(ctx.accountId)),
    list: procedure.query(({ctx}) => runtime.list(ctx.accountId)),
    preview: procedure.input(z.object({id: z.string().max(4096)})).query(({ctx, input}) => runtime.preview(ctx.accountId, input.id).catch(asTrpc)),
    add: procedure.input(z.object({id: z.string().max(4096), destination: z.discriminatedUnion('kind', [z.object({kind: z.literal('space')}), z.object({kind: z.literal('folder'), spaceId: UUID})]), follow: z.boolean()}))
      .mutation(({ctx, input}) => runtime.add(ctx.accountId, input.id, input.destination, input.follow).catch(asTrpc)),
    unfollow: procedure.input(z.object({id: UUID})).mutation(({ctx, input}) => runtime.unfollow(ctx.accountId, input.id)),
    // Update Now names one following; a window coming forward asks for the ones not checked in the last two minutes.
    refresh: procedure.input(z.object({id: UUID.optional()})).mutation(({ctx, input}) =>
      runtime.refresh(ctx.accountId, input.id ? {ids: [input.id]} : {olderThan: COLLECTION_TIMING.focusCheckMs})),
  } as unknown as ProcedureRecord;
}
