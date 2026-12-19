import path from 'node:path';
import type {Daemon} from '../daemon.ts';
import {directLauncher} from '../direct-launcher.ts';
import {createMemoryManager, type MemoryManager} from './manager.ts';
import {nativeMemoryHost} from './native-process.ts';
import {seededMemoryHelper} from './prepare.ts';

export {MemorySearchUnavailableError} from './manager.ts';

const managers = new WeakMap<Daemon, MemoryManager>();

export function memoryManager(daemon: Daemon): MemoryManager {
  let manager = managers.get(daemon);
  if (!manager) {
    const native = nativeMemoryHost();
    const helper = () => {
      if (daemon.memoryHelper) return daemon.memoryHelper;
      // The native host starts its own helper once the model is seeded; a seed still running or failed is said as it is.
      const seeded = seededMemoryHelper(daemon);
      return native && (seeded === undefined || (typeof seeded === 'object' && 'executable' in seeded)) ? native : seeded;
    };
    manager = createMemoryManager({launcher: daemon.launcher ?? directLauncher, helper, logger: daemon.logger, boundary: daemon.boundary,
      closeStage: line => { if (daemon.shuttingDown) process.stderr.write(`[Aux shutdown stage] ${line}\n`); },
      memoryDir: accountId => path.join(daemon.data.paths.accountTaskRoot(accountId), 'memory')});
    managers.set(daemon, manager);
    daemon.boundary.registerProducerStop(() => manager!.close());
  }
  return manager;
}

export async function closeAccountMemory(daemon: Daemon, accountId: number): Promise<void> {
  await managers.get(daemon)?.closeAccount(accountId);
}
