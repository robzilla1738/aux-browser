// The health reply as a schema, for callers that check one (the CLI, tests, the contract runner).
import {z} from 'zod';
import type {Health as HealthReply} from './health.ts';

export const Health = z.strictObject({
  service: z.literal('aux-daemon'),
  version: z.string().min(1),
  pid: z.int().positive(),
  host: z.string().min(1),
  port: z.int().min(1).max(65535),
  ready: z.boolean(),
  status: z.enum(['idle', 'running']),
  startedAt: z.iso.datetime(),
  runningSessionCount: z.int().nonnegative(),
  semaphore: z.strictObject({available: z.int().nonnegative(), capacity: z.int().nonnegative()}),
}) satisfies z.ZodType<HealthReply>;
