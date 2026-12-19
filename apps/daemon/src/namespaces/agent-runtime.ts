import path from 'node:path';
import {createAgentRuntimeNamespace} from '../aux-modules.ts';
import type {Bindings} from '../bindings.ts';
import type {Daemon} from '../daemon.ts';
import {createAgentRuntime, type RuntimeJob, type RuntimeStatus} from '../skills/runtime.ts';
import type {Core} from '../trpc/core.ts';
import type {ProcedureRecord} from '../trpc/placeholders.ts';

export const NEEDS_BINDINGS = true;

type Status = {installed: true; version: string; latestVersion: string | null; updateAvailable: boolean} | {installed: false; version: null};
/** A runtime with no readable version is not one Aux can vouch for: it reads as not installed. */
export const statusOf = (found: RuntimeStatus): Status =>
  found.installed && found.version ? {installed: true, version: found.version, latestVersion: found.latestVersion ?? null, updateAvailable: found.updateAvailable === true} : {installed: false, version: null};
export function jobOf(job: RuntimeJob) {
  if (job.state === 'running') return {state: 'running' as const, phase: 'verifying' as const, percent: job.percent ?? 0};
  if (job.state === 'succeeded') return job.status && statusOf(job.status).installed ? {state: 'succeeded' as const, status: statusOf(job.status)} : {state: 'failed' as const, error: job.error ?? 'The agent runtime was not verified.'};
  if (job.state === 'failed') return {state: 'failed' as const, error: (job.error ?? 'The agent runtime was not verified.').slice(0, 500)};
  return {state: 'idle' as const};
}

const runtimes = new WeakMap<Daemon, ReturnType<typeof createAgentRuntime>>();
export function runtimeOf(daemon: Daemon) {
  let runtime = runtimes.get(daemon);
  if (!runtime) runtimes.set(daemon, (runtime = createAgentRuntime({runtimeDir: path.join(daemon.data.paths.taskHome, 'runtime'), write: work => daemon.boundary.sync(work), assertOwner: () => daemon.boundary.assertOwner()})));
  return runtime;
}

export function create(core: Core, daemon: Daemon, bindings: Bindings): ProcedureRecord {
  const runtime = runtimeOf(daemon);
  return createAgentRuntimeNamespace({publicProcedure: core.publicProcedure, agentRuntime: {
    statusSchema: bindings.schema('agentRuntimeStatusSchema'), jobSchema: bindings.schema('agentRuntimeJobSchema'),
    status: () => statusOf(runtime.status()),
    job: () => jobOf(runtime.job()),
    install: ({force}: {force: boolean}) => jobOf(runtime.install({force})),
  }}) as ProcedureRecord;
}
