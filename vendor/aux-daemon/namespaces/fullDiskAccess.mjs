/** The `fullDiskAccess` tRPC namespace: checks and requests Full Disk Access through the
 * supplied Computer Use helper and Messages permission prompt. A daemon on the fixed native
 * Computer Use owner has no helper role that reads Messages: its check reads `unknown`, which
 * Settings shows as not available, and setting up says why. */
import {existsSync} from 'node:fs';
import {z} from '../own-layer/packages/zod.mjs';
import {TRPCError} from '../own-layer/packages/trpc.mjs';

export function create({publicProcedure, fullDiskAccess: f}) {
  const assertMacOS = () => {
    if (process.platform !== 'darwin') throw new TRPCError({code: 'PRECONDITION_FAILED', message: 'Messages access is only available on macOS.'});
  };
  const unavailable = () => !!f.fixedOwner?.();
  const check = async () => {
    assertMacOS();
    try {
      return (await f.runComputerUseCommand('permissions.check', {}, {noDialog: true})).fullDiskAccess ? 'granted' : 'not_detected';
    } catch {
      return 'unknown';
    }
  };
  return {
    check: publicProcedure.output(z.object({status: z.enum(['granted', 'not_detected', 'unknown'])})).query(async () => ({status: await check()})),
    request: publicProcedure.output(z.object({completed: z.boolean()})).mutation(async () => {
      assertMacOS();
      if (unavailable()) throw new TRPCError({code: 'PRECONDITION_FAILED', message: 'Messages access isn’t available in this version of Aux yet.'});
      await f.prepareHelper();
      if (!existsSync(f.helperAppPath)) throw new TRPCError({code: 'PRECONDITION_FAILED', message: 'Aux Computer Use helper is not included in this build.'});
      return {completed: await f.contextAwarenessHelper.requestMessagesPermissions() || await check() === 'granted'};
    }),
  };
}
