// The `fullDiskAccess` namespace: Aux's module (namespaces/fullDiskAccess.mjs). Messages access goes through the Computer
// Use helper, which is parked (decision 20): this daemon is on the fixed native owner with no helper role that reads
// Messages, so the check reads `unknown` (Settings shows it as not available) and a request says it is not available yet.
import {createFullDiskAccessNamespace} from '../aux-modules.ts';
import type {Daemon} from '../daemon.ts';
import type {Core} from '../trpc/core.ts';
import type {ProcedureRecord} from '../trpc/placeholders.ts';


export const create = (core: Core, _daemon: Daemon): ProcedureRecord =>
  createFullDiskAccessNamespace({publicProcedure: core.publicProcedure, fullDiskAccess: {
    fixedOwner: () => true,
    runComputerUseCommand: async () => {
      throw new Error('This daemon has no Computer Use helper.');
    },
  }}) as ProcedureRecord;
