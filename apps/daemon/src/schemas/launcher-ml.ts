import {z} from 'zod';

export const invokingAppSchema = z.object({bundleId: z.string().max(256), name: z.string().max(256)}).strict();
export const launcherSurfaceContextSchema = z.object({
  surface: z.enum(['cmd-t', 'mini']),
  pageAvailable: z.boolean(),
  selectedTabCount: z.number().int().min(0).max(1000),
  invokingApp: invokingAppSchema.optional(),
  topLexicalTier: z.union([z.literal(0), z.literal(1), z.literal(2)]),
}).strict();
export const querySignalsInputSchema = z.object({text: z.string().min(1).max(2048), context: launcherSurfaceContextSchema}).strict();
export const embedBatchInputSchema = z.object({texts: z.array(z.string().min(1).max(2048)).min(1).max(32)}).strict();
