import type {Bindings} from '../bindings.ts';
import type {Daemon} from '../daemon.ts';
import {DaemonError} from '../errors.ts';
import type {Core} from '../trpc/core.ts';
import type {ProcedureRecord} from '../trpc/placeholders.ts';
import type {BoardMessage, Member, SwarmBoard} from '../swarm/board.ts';
import {SwarmError, swarmHosts, type SwarmHost} from '../swarm/host.ts';
import {loadAgentServer} from './chat-stores.ts';
import {INPUTS} from '../swarm/inputs.ts';

export const NEEDS_BINDINGS = true;

/** A swarm as a list shows it. */
export function summaryOf(board: SwarmBoard) {
  const members = Object.values(board.members);
  const count = (state: Member['state']) => members.filter(member => member.state === state).length;
  const counts = {working: count('working'), waiting: count('waiting'), stopped: count('stopped'), killed: count('killed'), total: members.length};
  const live = members.filter(member => member.state !== 'killed');
  const status = board.meta.done ? 'done' : counts.working ? 'working' : board.meta.stopped || (live.length && live.every(member => member.state === 'stopped')) ? 'stopped' : 'waiting';
  return {swarmId: board.meta.id, coordinatorId: board.meta.coordinatorId, title: board.meta.title, cwd: board.meta.cwd, createdAt: board.meta.createdAt, updatedAt: board.meta.updatedAt,
    head: board.head, done: board.meta.done, stopped: !!board.meta.stopped, archivedAt: board.meta.archivedAt ?? null, status, counts, lastMessage: board.lastMessage()};
}

/** A member as the person's views show it, with the narrator's few words on what it is doing (none once it is killed). */
export function memberOut(board: SwarmBoard, member: Member) {
  const {waitFrom: _waitFrom, ...rest} = member;
  const now = (board.view?.now as Record<string, unknown> | undefined)?.[member.name];
  return {...rest, waitSince: member.state === 'waiting' ? member.waitSince : null, stopReason: member.stopReason ?? null, now: member.state !== 'killed' && typeof now === 'string' ? now : null};
}

const failed = (error: unknown): never => {
  if (error instanceof SwarmError) throw new DaemonError(error.code, error.message);
  throw error;
};

export function create(core: Core, daemon: Daemon, bindings: Bindings): ProcedureRecord {
  const host = async (): Promise<SwarmHost> => {
    await loadAgentServer(daemon, bindings);
    const made = swarmHosts.get(daemon);
    if (!made) throw new DaemonError('INTERNAL_SERVER_ERROR', 'Swarms are not available yet.');
    return made;
  };
  const guarded = <T>(work: (swarms: SwarmHost) => T | Promise<T>) => host().then(work).catch(failed);

  const procedure = core.accountProcedure.use(async ({ctx, next, getRawInput}) => {
    const {swarmId} = await getRawInput() as {swarmId?: unknown};
    if (ctx.chatSpace && typeof swarmId === 'string') {
      const board = await guarded(swarms => swarms.board(ctx.accountId, swarmId));
      if (!ctx.chatSpace.includes(board.meta.coordinatorId)) throw new DaemonError('NOT_FOUND', 'Swarm not found');
    }
    return next();
  });

  return {
    list: procedure.input(INPUTS.list).query(({ctx, input}) => guarded(swarms => ({
      swarms: swarms.boards(ctx.accountId).filter(board => !!board.meta.archivedAt === !!input.archived && (!ctx.chatSpace || ctx.chatSpace.includes(board.meta.coordinatorId))).map(summaryOf).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)),
    }))),
    get: procedure.input(INPUTS.get).query(({ctx, input}) => guarded(swarms => {
      const board = swarms.board(ctx.accountId, input.swarmId);
      const storagePressure = swarms.storagePressure(ctx.accountId, board);
      return {...(storagePressure && {storagePressure}), swarm: summaryOf(board), members: Object.values(board.members).map(member => memberOut(board, member)), channels: Object.values(board.channels),
        view: board.view, graph: {edges: board.mentionEdges()}};
    })),
    forSession: procedure.input(INPUTS.forSession).query(({ctx, input}) => guarded(swarms => {
      const found = swarms.memberOf(ctx.accountId, input.sessionId);
      return found && (!ctx.chatSpace || ctx.chatSpace.includes(found.board.meta.coordinatorId)) ? {swarmId: found.board.meta.id, member: found.member.name, coordinatorId: found.board.meta.coordinatorId} : {swarmId: null, member: null, coordinatorId: null};
    })),
    board: procedure.input(INPUTS.board).query(({ctx, input}) => guarded(swarms => {
      const board = swarms.board(ctx.accountId, input.swarmId);
      const {messages, hasEarlier} = board.page(input);
      return {head: board.head, messages: messages as BoardMessage[], hasEarlier};
    })),
    start: procedure.input(INPUTS.start)
      .mutation(async ({ctx, input}) => {
        daemon.boundary.assertOwner();
        const swarms = await host().catch(failed);
        let sessionId = input.sessionId;
        if (!sessionId) {
          // From the phone with no chat: a new one, made as the phone makes any (its browser bound as sessions.create does).
          const api = await daemon.api();
          const caller = api.core.createCallerFactory(api.router)(ctx as never) as unknown as {sessions: {create(options: object): Promise<{id: string}>}};
          sessionId = (await caller.sessions.create({accountId: ctx.accountId, trigger: {type: 'user', source: 'remote'}})).id;
        }
        return await swarms.start(ctx.accountId, {sessionId, prompt: input.prompt, title: input.title, message: input.message}).catch(failed);
      }),
    kill: procedure.input(INPUTS.kill).mutation(({ctx, input}) => {
      daemon.boundary.assertOwner();
      return guarded(swarms => swarms.kill(ctx.accountId, swarms.board(ctx.accountId, input.swarmId), 'you', input.name));
    }),
    setModel: procedure.input(INPUTS.setModel).mutation(({ctx, input}) => {
      daemon.boundary.assertOwner();
      return guarded(swarms => swarms.setModel(ctx.accountId, swarms.board(ctx.accountId, input.swarmId), 'you', {name: input.name, provider: input.provider, model: input.modelId}));
    }),
    wake: procedure.input(INPUTS.wake).mutation(({ctx, input}) => {
      daemon.boundary.assertOwner();
      return guarded(swarms => swarms.nudge(ctx.accountId, input.swarmId, input.name));
    }),
    stop: procedure.input(INPUTS.stop).mutation(({ctx, input}) => {
      daemon.boundary.assertOwner();
      return guarded(async swarms => ({stopped: (await swarms.stop(ctx.accountId, input.swarmId)).members}));
    }),
    rename: procedure.input(INPUTS.rename).mutation(({ctx, input}) => {
      daemon.boundary.assertOwner();
      return guarded(swarms => swarms.setTitle(ctx.accountId, swarms.board(ctx.accountId, input.swarmId), 'you', input.title));
    }),
    archive: procedure.input(INPUTS.archive).mutation(({ctx, input}) => {
      daemon.boundary.assertOwner();
      return guarded(swarms => swarms.archive(ctx.accountId, input.swarmId));
    }),
    unarchive: procedure.input(INPUTS.unarchive).mutation(({ctx, input}) => {
      daemon.boundary.assertOwner();
      return guarded(swarms => swarms.unarchive(ctx.accountId, input.swarmId));
    }),
    post: procedure.input(INPUTS.post).mutation(({ctx, input}) => {
      daemon.boundary.assertOwner();
      return guarded(swarms => swarms.postAsUser(ctx.accountId, swarms.board(ctx.accountId, input.swarmId), input.text, input.channel));
    }),
    addMember: procedure.input(INPUTS.addMember).mutation(({ctx, input}) => {
      daemon.boundary.assertOwner();
      return guarded(swarms => swarms.addAsUser(ctx.accountId, swarms.board(ctx.accountId, input.swarmId), {
        name: input.name,
        brief: input.brief,
        ...(input.model ? {model: input.model} : {}),
        ...(input.provider ? {provider: input.provider} : {}),
        ...(input.workspace ? {workspace: input.workspace} : {}),
        ...(input.channels ? {channels: input.channels} : {}),
        ...(input.fork ? {fork: input.fork} : {}),
      }));
    }),
  } as unknown as ProcedureRecord;
}
