import {createCaptureNamespace} from '../aux-modules.ts';
import type {Daemon} from '../daemon.ts';
import {DaemonError} from '../errors.ts';
import type {Core} from '../trpc/core.ts';
import type {ProcedureRecord} from '../trpc/placeholders.ts';


export function create(core: Core, daemon: Daemon): ProcedureRecord {
  const cdp = async () => {
    const connection = await daemon.bridge.browserCdp?.();
    if (!connection) throw new DaemonError('PRECONDITION_FAILED', 'The browser is not connected.');
    return connection;
  };
  const run = (kind: 'viewport' | 'fullPage') => async (input: {targetId: string; documentCapability: string}) =>
    (await import('../capture/capture.ts'))[kind](await cdp(), input);
  return createCaptureNamespace({publicProcedure: core.publicProcedure, capture: {fullPage: run('fullPage'), viewport: run('viewport')}}) as ProcedureRecord;
}
