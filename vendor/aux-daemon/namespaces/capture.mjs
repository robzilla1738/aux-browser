/** The `capture` tRPC namespace: page screenshots for a document the caller holds a capability
 * for. The CDP capture itself stays the supplied one. */
import {z} from '../own-layer/packages/zod.mjs';

export function create({publicProcedure, capture: c}) {
  const target = z.object({targetId: z.string().min(1), documentCapability: z.string().uuid()});
  return {
    fullPage: publicProcedure.input(target).mutation(async ({input}) => c.fullPage(input)),
    viewport: publicProcedure.input(target).mutation(async ({input}) => c.viewport(input)),
  };
}
