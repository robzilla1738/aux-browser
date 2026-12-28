/** The `routines` tRPC namespace. Routines run on this device only: one bound to another device
 * or to the cloud is preserved but cannot be deleted or run here. Storage and scheduling are the
 * routine store (stores/routines.mjs), reached through the bundle's routine functions. Another Mac's routine is
 * listed read-only in the unfiltered `list` and never stored or run here. */
import {requireCurrentDeviceRoutine} from '../stores/routines.mjs';
import {z} from '../own-layer/packages/zod.mjs';

export function create({accountProcedure, routines: service}) {
  const account = {accountId: z.number().int().nonnegative()};
  const byId = accountProcedure.input(z.object({...account, routineId: z.string(), revision: z.number().int().positive().nullable().optional()}));

  const requireCurrentDevice = (accountId, routine) => requireCurrentDeviceRoutine(service.settings, accountId, routine);

  return {
    // Aux change (D4): the unfiltered list (Settings › Routines) also carries routines synced from other Macs,
    // marked readOnly with runsOn {deviceId, deviceName}. They live outside the routines table, so nothing here can
    // schedule, run or delete them; a filtered list (a project, a parent task, a type) stays this Mac's alone.
    list: accountProcedure.input(z.object({...account, projectId: z.string().nullable().optional(), parentSessionId: z.string().optional(),
      type: service.typeSchema.optional(), withActivity: z.boolean().optional(), includeDeleted: z.boolean().optional()})).query(({ctx, input}) => {
      const local = service.list(ctx.accountId, {...input, chatSpace: ctx.chatSpace});
      const filtered = input.projectId !== undefined || input.parentSessionId !== undefined || input.type !== undefined;
      const rows = filtered ? local : [...local, ...service.elsewhere(ctx.accountId, ctx.chatSpace)];
      return ctx.chatSpace ? rows.map(ctx.chatSpace.present) : rows;
    }),
    summary: byId.query(({ctx, input}) => service.summary(ctx.accountId, input.routineId, ctx.chatSpace) ?? null),
    get: byId.query(({ctx, input}) => service.detail(ctx.accountId, input.routineId, ctx.chatSpace) ?? null),
    create: accountProcedure.input(service.createSchema.extend({...account, type: z.enum(['standalone', 'child']).default('standalone'), parentSessionId: z.string().min(1).optional()})
      .superRefine((routine, context) => {
        if (routine.type === 'child' && !routine.parentSessionId) context.addIssue({code: 'custom', path: ['parentSessionId'], message: 'Select a parent task.'});
      })).mutation(async ({ctx, input}) => {
        if (ctx.chatSpace) {
          const {profileId, spaceId} = ctx.chatSpace;
          input.browserBinding = {browserMode: 'default', ...input.browserBinding, profileId, spaceId};
        }
        return service.create(ctx.accountId, input);
      }),
    update: byId.input(service.updateSchema.extend({...account, routineId: z.string()})).mutation(async ({ctx, input}) => {
      const {accountId, routineId, ...changes} = input;
      return service.update(ctx.accountId, routineId, changes);
    }),
    delete: byId.mutation(async ({ctx, input}) => {
      const routine = service.get(ctx.accountId, input.routineId);
      if (!routine) throw Error('Routine not found.');
      requireCurrentDevice(ctx.accountId, routine);
      if (input.revision) await service.updateServer(ctx.accountId, input.routineId, input.revision, {status: 'deleted'});
      else await service.remove(ctx.accountId, input.routineId);
      return {deleted: true};
    }),
    runNow: byId.mutation(async ({ctx, input}) => {
      const routine = service.get(ctx.accountId, input.routineId);
      if (!routine) throw Error('Routine not found.');
      requireCurrentDevice(ctx.accountId, routine);
      return service.run(ctx.accountId, routine);
    }),
  };
}
