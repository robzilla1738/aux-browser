import type {Daemon} from '../platform/daemon.ts';
import type {Subscribe} from '../platform/event-bus.ts';
import type {AddMemberInput, AddMemberReply, BoardPage, PostReply, SwarmDetail, SwarmEvent, SwarmMembership, SwarmSummary} from './types.ts';

export type SwarmClient = {
  /** The account's swarms, newest first: those not archived, or with `archived` only the archived ones. */
  list(archived?: boolean): Promise<SwarmSummary[]>;
  /** Whether the account has any swarm, archived or not: Swarm's links wait for the first. */
  hasAny(): Promise<boolean>;
  get(swarmId: string): Promise<SwarmDetail>;
  forSession(sessionId: string): Promise<SwarmMembership>;
  board(swarmId: string, page?: {since?: number; before?: number; limit?: number; channel?: string}): Promise<BoardPage>;
  /** `message`: the composer's rows for the task (its attachments, then the words), sent as the chat's next message. */
  start(prompt: string, sessionId?: string, message?: unknown): Promise<{swarmId: string; sessionId: string; created: boolean}>;
  kill(swarmId: string, name: string): Promise<string[]>;
  setModel(swarmId: string, name: string, provider: string, modelId: string): Promise<void>;
  wake(swarmId: string, name: string): Promise<boolean>;
  stop(swarmId: string): Promise<string[]>;
  rename(swarmId: string, title: string): Promise<string>;
  /** Stops the swarm and puts it away; nothing is deleted, and `unarchive` brings it back stopped. */
  archive(swarmId: string): Promise<void>;
  unarchive(swarmId: string): Promise<void>;
  /** The person's post on the board; with `channel` in that channel, else in main. */
  post(swarmId: string, text: string, channel?: string): Promise<PostReply>;
  /** A worker the person adds; optional fields left empty are not sent, so the daemon's own defaults apply. */
  addMember(swarmId: string, input: AddMemberInput): Promise<AddMemberReply>;
  /** `swarm:updated` for this account. `again` runs whenever the subscription is (re)confirmed, so a caller reads again
   * after a gap in which it may have missed events. */
  watch(listener: (event: SwarmEvent) => void, again?: () => void): () => void;
};

/** The optional fields that say something: an empty string or list means "the daemon's default", so it is left out. */
const given = (fields: Record<string, string | readonly string[] | undefined>) => Object.fromEntries(Object.entries(fields).flatMap(([key, value]) => {
  const kept = typeof value === 'string' ? value.trim() : value?.map(each => each.trim()).filter(Boolean);
  return kept?.length ? [[key, kept]] : [];
}));

export function createSwarmClient(daemon: Pick<Daemon, 'binding' | 'query' | 'mutate'>, subscribe: Subscribe | undefined): SwarmClient {
  let accountId: number | undefined;
  const account = async () => (accountId ??= (await daemon.binding()).accountId);
  const query = async <Reply>(procedure: string, input: object = {}) => (await daemon.query(procedure, {accountId: await account(), ...input})) as Reply;
  const mutate = async <Reply>(procedure: string, input: object) => (await daemon.mutate(procedure, {accountId: await account(), ...input})) as Reply;
  const list = async (archived?: boolean) => (await query<{swarms?: SwarmSummary[]}>('swarm.list', archived ? {archived} : {})).swarms ?? [];
  return {
    list,
    hasAny: async () => (await list()).length > 0 || (await list(true)).length > 0,
    get: swarmId => query<SwarmDetail>('swarm.get', {swarmId}),
    forSession: sessionId => query<SwarmMembership>('swarm.forSession', {sessionId}),
    board: (swarmId, page = {}) => query<BoardPage>('swarm.board', {swarmId, ...page}),
    start: (prompt, sessionId, message) => mutate('swarm.start', {prompt, ...(sessionId ? {sessionId} : {}), ...(message === undefined ? {} : {message})}),
    kill: async (swarmId, name) => (await mutate<{killed?: string[]}>('swarm.kill', {swarmId, name})).killed ?? [],
    setModel: async (swarmId, name, provider, modelId) => void (await mutate('swarm.setModel', {swarmId, name, provider, modelId})),
    wake: async (swarmId, name) => (await mutate<{woke?: boolean}>('swarm.wake', {swarmId, name})).woke === true,
    stop: async swarmId => (await mutate<{stopped?: string[]}>('swarm.stop', {swarmId})).stopped ?? [],
    rename: async (swarmId, title) => (await mutate<{title?: string}>('swarm.rename', {swarmId, title})).title ?? title,
    archive: async swarmId => void (await mutate('swarm.archive', {swarmId})),
    unarchive: async swarmId => void (await mutate('swarm.unarchive', {swarmId})),
    post: (swarmId, text, channel) => mutate('swarm.post', {swarmId, text, ...given({channel})}),
    addMember: (swarmId, {name, brief, workspace, ...optional}) => mutate('swarm.addMember', {swarmId, name, brief, ...given(optional), ...(workspace ? {workspace} : {})}),
    watch(listener, again) {
      if (!subscribe) return () => {};
      return subscribe(['swarm:updated'], ({data}) => {
        // Another account's swarm on the same daemon is not this page's.
        if (accountId !== undefined && data.accountId !== undefined && Number(data.accountId) !== accountId) return;
        if (typeof data.swarmId === 'string') listener(data as unknown as SwarmEvent);
      }, undefined, again);
    },
  };
}
