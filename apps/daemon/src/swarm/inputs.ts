import {z} from 'zod';

const swarmId = z.string().min(1).max(64);
const memberName = z.string().min(1).max(32);
export const INPUTS = {
  // `archived`: the archived swarms instead of the rest.
  list: z.object({archived: z.boolean().optional()}),
  get: z.object({swarmId}),
  forSession: z.object({sessionId: z.string().min(1).max(128)}),
  board: z.object({swarmId, since: z.number().int().nonnegative().optional(), before: z.number().int().positive().optional(),
    limit: z.number().int().min(1).max(500).optional(), channel: z.string().min(1).max(32).optional()}),
  // `message`: the person's message as the composer sends any (its attachments row and the user row), so the coordinator's
  // first turn has what they attached; `prompt` is its text, as long as any message to a chat may be.
  start: z.object({prompt: z.string().min(1), sessionId: z.string().min(1).max(128).optional(), title: z.string().max(80).optional(), message: z.custom<unknown>().optional()}),
  kill: z.object({swarmId, name: memberName}),
  setModel: z.object({swarmId, name: memberName, provider: z.string().min(1).max(128), modelId: z.string().min(1).max(512)}),
  wake: z.object({swarmId, name: memberName}),
  stop: z.object({swarmId}),
  rename: z.object({swarmId, title: z.string().min(1).max(80)}),
  archive: z.object({swarmId}),
  unarchive: z.object({swarmId}),
  post: z.object({swarmId, text: z.string().min(1).max(65_536), channel: z.string().min(1).max(32).optional()}),
  addMember: z.object({
    swarmId,
    name: memberName,
    brief: z.string().min(1).max(65_536),
    model: z.string().min(1).max(512).optional(),
    provider: z.string().min(1).max(128).optional(),
    workspace: z.enum(['inherit', 'share', 'branch']).optional(),
    channels: z.array(z.string().min(1).max(32)).max(16).optional(),
    fork: memberName.optional(),
  }),
} as const;
export const KINDS = {list: 'query', get: 'query', forSession: 'query', board: 'query', start: 'mutation', kill: 'mutation', setModel: 'mutation', wake: 'mutation', stop: 'mutation',
  rename: 'mutation', archive: 'mutation', unarchive: 'mutation', post: 'mutation', addMember: 'mutation'} as const;
