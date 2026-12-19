import {statSync} from 'node:fs';
import {realpath} from 'node:fs/promises';
import {homedir} from 'node:os';
import path from 'node:path';
import {Type} from 'typebox';
import {text, type Tool, type ToolContext, type ToolResult} from '../tools/common.ts';
import {storageContext} from './storage.ts';
import {SwarmError, type SwarmHost} from './host.ts';

/** What a swarm tool needs of its chat: where it is, what it may change and how it asks the person. */
export type SwarmToolChat = {accountId: number; sessionId: string; cwd: string; toolContext?: Pick<ToolContext, 'permit'> | undefined;
  suspend(kind: 'approval', toolCallId: string, request: unknown, options?: {signal?: AbortSignal}): Promise<unknown>};

export async function permitFolder(chat: SwarmToolChat, toolCallId: string, given: string, signal?: AbortSignal): Promise<string> {
  const expanded = given.trim().replace(/^~(?=\/|$)/, homedir());
  const folder = await realpath(path.resolve(chat.cwd, expanded)).catch(() => undefined);
  if (!folder || !statSync(folder, {throwIfNoEntry: false})?.isDirectory()) throw new SwarmError('BAD_REQUEST', `No folder at ${given}.`);
  const permit = chat.toolContext?.permit;
  if (permit && await Promise.resolve().then(() => permit('write', folder)).then(() => true, () => false)) return folder;
  const answer = await chat.suspend('approval', toolCallId, {once: true, canGrant: false,
    scope: {type: 'tool', tool: 'swarm', args: {action: `Let this swarm work in ${folder}`, why: 'Its members read and change files there and make their own branches of its repository.'}}}, signal ? {signal} : undefined);
  const {verdict, choice, decision} = (answer ?? {}) as {verdict?: unknown; choice?: unknown; decision?: unknown};
  if ((verdict ?? choice) !== 'allow' || decision === 'decline' || decision === 'cancel' || decision === 'reply')
    throw new SwarmError('FORBIDDEN', `The user did not let the swarm work in ${folder}.`);
  return folder;
}

const failed = (error: unknown): ToolResult => ({...text(error instanceof Error ? error.message : String(error)), isError: true});
const isResult = (value: unknown): value is ToolResult => !!value && typeof value === 'object' && Array.isArray((value as ToolResult).content);
const ACTIONS = ['status', 'inspect', 'models', 'add', 'model', 'kill', 'title', 'folder', 'channel', 'wake', 'join'] as const;
const literalUnion = (names: readonly string[], description: string) => Type.Union(names.map(name => Type.Literal(name)), {description});

/** The tools for one member of one swarm, as its chat loads. */
export function swarmTools(host: SwarmHost, chat: SwarmToolChat): Tool<any>[] {
  const {accountId, sessionId} = chat;
  const found = host.memberOf(accountId, sessionId);
  if (!found || found.member.state === 'killed') return [];
  const swarmId = found.board.meta.id, name = found.member.name, role = found.member.role;
  // Each call reads the board as it stands: the member's record may have changed since the chat loaded.
  const run = async (work: (board: ReturnType<SwarmHost['board']>) => unknown | Promise<unknown>): Promise<ToolResult> => {
    try {
      const board = host.board(accountId, swarmId);
      if (board.member(name)?.state === 'killed') throw new SwarmError('FORBIDDEN', 'You were removed from the swarm.');
      if (board.meta.archivedAt) throw new SwarmError('FORBIDDEN', 'This swarm was archived. The user can unarchive it in Aux.');
      const value = await work(board);
      if (isResult(value)) return value;
      return typeof value === 'string' ? text(value) : text(JSON.stringify(value, null, 2), value && typeof value === 'object' ? value as Record<string, unknown> : {});
    } catch (error) {
      return failed(error);
    }
  };

  const tools: Tool<any>[] = [
    {
      name: 'swarm',
      label: 'Swarm',
      description: `Manage the swarm itself. Actions:
- status: who is waiting, working, stopped or killed, with read cursors, stop reasons, channels, models, branches and worktree paths. Includes current free disk space.
- inspect: inspect live state, stop/error reason, active tool/command, recent transcript entries, worktree path, git branch, HEAD commit, commits ahead, uncommitted diff summary and verify hint — for one member (pass name, optional limit and include_diff:true) or all live members at once (omit name).
- models: the models a member can run on.
- add: add a worker (or n numbered copies / one per entry of tasks). A brief is required and is posted publicly to the board; it is everything the new worker gets.
- model: switch a member's model without losing its conversation (name omitted: yourself).
- kill: permanently remove a member (or a whole numbered group by its base name).
- title: name the swarm (coordinator only).
- folder: the project folder the swarm works in (coordinator only), as path: the one the person attached or named. The user is asked once when this chat may not change it yet. Workers you add after it work there, or with workspace "branch" in their own worktree of its repository; you may change it too.
- channel: create, archive, subscribe, unsubscribe or list board channels.
- wake: start a parked or stopped member's (or group's) next turn now, or pass stopped:true (coordinator only) to revive all stopped members at once. Optional message adds a wake note.
- join: make this chat (a coordinator's) a worker of another swarm, briefed by its post brief_seq; this swarm stops and is archived.

Workers are separate chats. State ownership, constraints and what done looks like in the brief. Leave model off to use your own. Use workspace "branch" for authors that edit concurrently.`,
      parameters: Type.Object({
        action: literalUnion(ACTIONS, 'What to do.'),
        name: Type.Optional(Type.String({maxLength: 24, description: 'Member name for add/inspect/model/kill/wake (or base name with n/tasks/kill/wake), or the member to move for channel subscribe/unsubscribe. Lowercase, at most 24 of a-z 0-9 - _. Not all, you or coordinator.'})),
        brief: Type.Optional(Type.String({description: 'For add: the public brief. Required for workers. Any length: one too long for a post is posted as its opening and given whole as the worker\'s first message.'})),
        provider: Type.Optional(Type.String({description: 'For add/model: the model\'s provider, as models lists it.'})),
        model: Type.Optional(Type.String({description: 'For add/model: model id (or provider/model). Omit on add for your own model.'})),
        n: Type.Optional(Type.Integer({minimum: 1, maximum: 32, description: 'For add: add name-1..name-n copies.'})),
        tasks: Type.Optional(Type.Array(Type.String(), {maxItems: 32, description: 'For add: one slice per numbered worker, with shared instructions in brief.'})),
        fork: Type.Optional(Type.String({description: 'For add: the member (or coordinator) whose conversation the new worker starts from.'})),
        workspace: Type.Optional(literalUnion(['inherit', 'share', 'branch'], 'For add: "branch" or "share" gives the worker its own branch and worktree; "inherit" (default) works where you do.')),
        channels: Type.Optional(Type.Array(Type.String(), {description: 'For add: channels for the new worker; the first is its home channel.'})),
        limit: Type.Optional(Type.Integer({minimum: 1, maximum: 50, description: 'For inspect: maximum recent activity/transcript entries to return (default 12).'})),
        include_diff: Type.Optional(Type.Boolean({description: 'For inspect with name: include bounded git diff patch (committed ahead of base + uncommitted).'})),
        stopped: Type.Optional(Type.Boolean({description: 'For wake (coordinator only): revive all currently stopped members at once.'})),
        message: Type.Optional(Type.String({maxLength: 4000, description: 'For wake: optional note delivered with the wake.'})),
        op: Type.Optional(literalUnion(['create', 'archive', 'subscribe', 'unsubscribe', 'list'], 'For channel.')),
        channel: Type.Optional(Type.String({description: 'For channel: the channel name.'})),
        topic: Type.Optional(Type.String({maxLength: 200, description: 'For channel create: a short topic.'})),
        title: Type.Optional(Type.String({maxLength: 80, description: 'For title: the swarm\'s name.'})),
        path: Type.Optional(Type.String({description: 'For folder: the project folder, absolute or from your working folder.'})),
        swarm: Type.Optional(Type.String({description: 'For join: the id of the swarm to join.'})),
        brief_seq: Type.Optional(Type.Integer({minimum: 1, description: 'For join: the post on that swarm\'s board holding your assignment.'})),
      }),
      // One action at a time: two adds in one batch would race for names, the worker cap and the narrator and monitor.
      executionMode: 'sequential',
      execute: (toolCallId, args: Record<string, any>, signal?: AbortSignal) => run(async board => {
        switch (args.action) {
          case 'status': {
            const folder = role === 'coordinator' ? board.meta.folder || board.meta.cwd : board.member(name)?.workspace.path || chat.cwd;
            const storage = await storageContext(folder, board.dir);
            return [host.status(board, name), storage].filter(Boolean).join('\n');
          }
          case 'inspect': return host.inspect(accountId, board, name, {name: args.name, limit: args.limit, include_diff: args.include_diff});
          case 'models': return host.modelsFor(accountId, board, name);
          case 'add': return host.add(accountId, board, name, toolCallId, args);
          case 'model': return host.setModel(accountId, board, name, args);
          case 'kill': {
            const killed = await host.kill(accountId, board, name, String(args.name ?? ''));
            // Killing yourself ends your turn with this call (stopping your run from inside it would wait on itself).
            return killed.self ? {...text(JSON.stringify(killed, null, 2), killed), endTurn: 'stop'} as ToolResult : killed;
          }
          // The chat ends this turn on its old swarm's tools; its next one starts on the new swarm's.
          case 'join': {
            const joined = await host.join(accountId, board, name, args);
            return {...text(JSON.stringify(joined, null, 2), joined), endTurn: 'stop'} as ToolResult;
          }
          case 'title': return host.setTitle(accountId, board, name, args.title ?? args.name);
          case 'folder': {
            if (name !== 'coordinator') throw new SwarmError('FORBIDDEN', 'only the coordinator sets the swarm\'s folder');
            if (typeof args.path !== 'string' || !args.path.trim()) throw new SwarmError('BAD_REQUEST', 'path is required');
            return host.workIn(accountId, board, name, await permitFolder(chat, toolCallId, args.path, signal));
          }
          case 'channel': return host.channel(accountId, board, name, args);
          case 'wake': return host.wakeMembers(accountId, board, name, {name: args.name, stopped: args.stopped, message: args.message});
          default: throw new SwarmError('BAD_REQUEST', `unknown swarm action: ${args.action}`);
        }
      }),
    },
    {
      name: 'post_message',
      label: 'Post to board',
      description: 'Post a message to the swarm board, where every member can read it. Messages carry your name. @mention the members who act next: a post naming nobody wakes nobody.',
      parameters: Type.Object({
        text: Type.String({minLength: 1, maxLength: 16_000, description: 'Message text. @mention the members who act next.'}),
        channel: Type.Optional(Type.String({description: 'Channel; defaults to main (a worker\'s home channel for a worker).'})),
      }),
      execute: (_toolCallId, args: {text: string; channel?: string}) => run(board => {
        if (role === 'narrator') throw new SwarmError('FORBIDDEN', 'The narrator never posts; publish the Overview with swarm_publish_view.');
        const message = host.postAs(accountId, board, name, args.text, args.channel);
        const unknown = board.unknownMentions(message);
        const toUser = unknown.includes('@you') ? (role === 'coordinator' ? ' The user does not read posts as messages: answer them in your reply in this chat.' : ' The user does not read posts as messages: tell @coordinator, or ask them in this chat.') : '';
        return `Posted #${message.seq}${message.channel !== 'main' ? ` in #${message.channel}` : ''}.${unknown.length ? ` Nobody answers to ${unknown.join(', ')}: check the name with swarm{action:"status"}.` : ''}${toUser}`;
      }),
    },
    {
      name: 'read_board',
      label: 'Read board',
      description: 'Read the swarm board, oldest first. Each message carries a sequence number: pass the last one you have read as since to read only what came after it, or seqs to read named messages. Without since you get the most recent messages. status:true adds the member table.',
      parameters: Type.Object({
        since: Type.Optional(Type.Integer({minimum: 0, description: 'Read messages after this sequence.'})),
        seqs: Type.Optional(Type.Array(Type.Integer({minimum: 1}), {maxItems: 200, description: 'Read these exact sequence numbers.'})),
        channel: Type.Optional(Type.String({description: 'One channel, or * for all you can see.'})),
        limit: Type.Optional(Type.Integer({minimum: 1, maximum: 200, description: 'Maximum messages.'})),
        mentions_only: Type.Optional(Type.Boolean({description: 'Only posts that mention you.'})),
        status: Type.Optional(Type.Boolean({description: 'Also return the member status table.'})),
      }),
      execute: (_toolCallId, args) => run(board => host.read(board, name, args)),
    },
    {
      name: 'swarm_wait',
      label: 'Wait for the board',
      description: 'Sleep until another member posts something that concerns you. Waiting costs nothing: you use no tokens while waiting, and you wake as soon as such a post arrives. It ends your turn, so put any post_message before it. Use it instead of polling, and pass the highest sequence you have actually read as since.',
      parameters: Type.Object({
        since: Type.Integer({minimum: 0, description: 'Highest sequence you have actually read.'}),
        mentions_only: Type.Optional(Type.Boolean({description: 'Default true: only your name, @all, @#channel (and, for the coordinator, the user) wake you. False wakes for anything in your channels.'})),
      }),
      async execute(_toolCallId, args: {since: number; mentions_only?: boolean}) {
        try {
          const board = host.board(accountId, swarmId);
          const result = host.wait(accountId, board, name, args);
          // It ends the turn even beside other calls (a post_message before it), unless a message is waiting for this chat.
          return result.woke ? text(result.text) : {...text(result.text), terminate: true, endTurn: 'park'};
        } catch (error) {
          return failed(error);
        }
      },
    },
  ];
  if (role === 'narrator' || role === 'coordinator') tools.push({
    name: 'swarm_publish_view',
    label: 'Publish Overview',
    description: 'Publish the swarm\'s Overview (the narrator\'s view.json) that Aux shows the user on the desktop and phone. Pass the whole view each time; it replaces the last one.',
    parameters: Type.Object({view: Type.Record(Type.String(), Type.Unknown(), {description: 'The Overview: headline, goal, running_summary, phase, progress, now, attention, threads, workstreams, milestones, risks, as_of_seq.'})}),
    execute: (_toolCallId, args: {view: unknown}) => run(board => host.publishView(accountId, board, name, args.view)),
  });
  return tools;
}

/**
 * `swarm_start`: in a chat of the person's own that leads no swarm, the `swarm` skill's way in. The chat becomes the
 * coordinator; its swarm tools and contract arrive when this turn ends, and its first swarm turn starts by itself.
 */
export function swarmStartTool(host: SwarmHost, chat: SwarmToolChat): Tool<any> {
  const {accountId, sessionId} = chat;
  return {
    name: 'swarm_start',
    label: 'Start a swarm',
    description: `Start a swarm with this chat as its coordinator: a team of parallel agent chats that share a message board, which you then brief, steer and finish. Call it only when the person asked for a swarm ($swarm, /swarm, or in their own words), with the whole task as they gave it. After the call, end your turn with one short line; your swarm tools and the coordinator contract arrive with your next turn, which starts by itself.`,
    parameters: Type.Object({
      task: Type.String({description: 'The task for the swarm, in full, as the person gave it.', minLength: 1}),
      title: Type.Optional(Type.String({description: 'A short name for the swarm (80 characters at most).', maxLength: 80})),
      folder: Type.Optional(Type.String({description: 'The project folder the swarm works in: the one the person attached or named. Omit to work where this chat does.'})),
    }),
    executionMode: 'sequential',
    execute: async (toolCallId: string, args: {task: string; title?: string; folder?: string}, signal?: AbortSignal) => {
      try {
        const folder = args.folder?.trim() ? await permitFolder(chat, toolCallId, args.folder, signal) : undefined;
        const started = await host.promote(accountId, {sessionId, task: args.task, title: args.title, folder});
        return {...text(started.created
          ? `Swarm ${started.swarmId} started. End this turn now with one short line to the person; your first coordinator turn starts by itself with the swarm tools.`
          : `This chat already leads swarm ${started.swarmId}; use your swarm tools.`, {...started}), terminate: true};
      } catch (error) {
        return failed(error);
      }
    },
  } as Tool<any>;
}
