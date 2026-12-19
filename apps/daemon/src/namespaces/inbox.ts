// The `inbox` namespace: Aux's module (namespaces/inbox.mjs, with its store) on Aux's own database layer.
import {createInboxNamespace} from '../aux-modules.ts';
import type {Bindings} from '../bindings.ts';
import type {Daemon} from '../daemon.ts';
import type {Core} from '../trpc/core.ts';
import type {ProcedureRecord} from '../trpc/placeholders.ts';

export const NEEDS_BINDINGS = true;

export const create = (core: Core, _daemon: Daemon, bindings: Bindings): ProcedureRecord =>
  createInboxNamespace({accountProcedure: core.accountProcedure, stateDb: bindings.stateDb}) as ProcedureRecord;
