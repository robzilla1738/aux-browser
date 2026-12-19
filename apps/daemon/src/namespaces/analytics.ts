import {createAnalyticsNamespace} from '../aux-modules.ts';
import type {Bindings} from '../bindings.ts';
import type {Daemon} from '../daemon.ts';
import type {Core} from '../trpc/core.ts';
import type {ProcedureRecord} from '../trpc/placeholders.ts';

export const NEEDS_BINDINGS = true;

export function create(core: Core, daemon: Daemon, bindings: Bindings): ProcedureRecord {
  const local = {
    capture: () => undefined,
    captureException: (error: Error, properties: Record<string, unknown> = {}) => daemon.logger.error('reported by a client', {name: error.name, message: error.message, stack: error.stack, properties}),
    isFeatureEnabled: () => false,
  };
  return createAnalyticsNamespace({accountProcedure: core.accountProcedure, analytics: {
    propertiesSchema: bindings.schema('analyticsPropertiesSchema'),
    updateUserProfile: () => undefined,
    posthog: () => local,
    isAccountExperimentalEligible: () => false,
  }}) as ProcedureRecord;
}
