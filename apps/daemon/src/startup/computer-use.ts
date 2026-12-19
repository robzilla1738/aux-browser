import {computerUseFactory} from '../computer/bridge.ts';
import {nativeBinding, ordinaryNativeMode} from '../native.ts';

export const SUPERVISED_TASKS_DISABLED = 'AUX_SUPERVISED_TASKS_DISABLED';

export async function prepareComputerUseHelperRuntime({shuttingDown, binding = nativeBinding(), platform = process.platform}: {shuttingDown(): boolean; binding?: Record<string, unknown> | undefined; platform?: string}): Promise<void> {
  if (computerUseFactory(binding, platform)) return;
  if (ordinaryNativeMode(binding)) throw Object.assign(new Error('Computer Use is disabled in this browser build'), {code: SUPERVISED_TASKS_DISABLED});
  if (shuttingDown()) throw new Error('Aux is shutting down');
  throw new Error('The legacy Computer Use helper refresh is not part of Aux (computer-use.md 2).');
}
