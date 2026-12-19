import {createHash} from 'node:crypto';
import {lstat, readFile, realpath} from 'node:fs/promises';
import {join, sep} from 'node:path';
import {assertNativeUserAuxLaunchIdentity} from './aux-launch-identity.mjs';

export const MARKER = 'Contents/Resources/aux/bundle.json';
export const POLICY = 'Contents/Resources/aux/apps/daemon/Aux Daemon.app/Contents/Resources/AuxFreshBootstrapPolicy.json';

async function ownedFile(path, limit, what) {
  const entry = await lstat(path).catch(() => undefined);
  if (!entry?.isFile() || entry.nlink !== 1 || entry.size < 1 || entry.size > limit || (entry.mode & 0o022) ||
      ![0, process.getuid()].includes(entry.uid)) {
    throw Error(`${what} must be an owned regular file: ${path}`);
  }
  return readFile(path);
}

/** An output folder of scripts/mac/build.py (or scripts/ui-dev.py): its Aux.app and receipt, read before anything starts.
 * An installed copy is never a build output: development builds run from the folder they were assembled in. */
export async function readBuildOutput(directory, {home}) {
  const folder = await realpath(directory).catch(() => {
    throw Error(`No build output at ${directory}. Build one with scripts/mac/build.py.`);
  });
  for (const installed of ['/Applications', join(home, 'Applications')]) {
    if (folder === installed || folder.startsWith(installed + sep)) throw Error(`Launch a build output, not an installed app: ${folder}`);
  }
  const bytes = await ownedFile(join(folder, 'receipt.json'), 1 << 24, 'The build receipt');
  const receipt = JSON.parse(bytes);
  if (receipt.stage !== 'unsigned-development' || !/^[0-9a-f]{64}$/.test(receipt.bootstrap ?? '')) {
    throw Error(`${folder}/receipt.json is not the receipt of an unsigned development assembly.`);
  }
  const app = join(folder, 'Aux.app');
  if (await realpath(app).catch(() => undefined) !== app) throw Error(`${folder} has no Aux.app of its own.`);
  return {folder, app, receipt, receiptSha256: createHash('sha256').update(bytes).digest('hex')};
}

// Package preflight only: this never derives, creates or admits user roots. The browser's native parent validates
// signatures and the sealed daemon policy itself.
export async function readNativeUserAuxLaunch(app, bundle, receipt) {
  const identity = assertNativeUserAuxLaunchIdentity(bundle);
  if (await realpath(app) !== app) throw Error('Select a canonical Aux app path.');
  const bytes = await ownedFile(join(app, POLICY), 65536, 'The native-user Aux policy');
  if (receipt && createHash('sha256').update(bytes).digest('hex') !== receipt.bootstrap) {
    throw Error('The daemon policy differs from the one its build receipt records.');
  }
  const policy = JSON.parse(bytes);
  // The versions the daemon reads: v10 adds the fixed add-on pins, v11 the policy generation.
  // The pins themselves are the native parent's to check.
  const version = ['v9', 'v10', 'v11'].indexOf(String(policy.format).replace('aux.fresh.bootstrap.policy.', ''));
  const keys = ['format', 'role', 'accessGroup', 'authoritySelection', 'nativeHostLayout', 'taskLayout', 'storageLocation',
    ...(version >= 1 ? ['pdfModule', 'macOSUtilitiesModule'] : []), ...(version >= 2 ? ['policyGeneration'] : [])].sort();
  const pinned = name => policy[name] && typeof policy[name] === 'object' && !Array.isArray(policy[name]);
  if (version < 0 || Object.keys(policy).sort().join('\0') !== keys.join('\0') ||
      (version >= 1 && !(pinned('pdfModule') && pinned('macOSUtilitiesModule'))) ||
      (version >= 2 && !(Number.isInteger(policy.policyGeneration) && policy.policyGeneration > 0 && policy.policyGeneration < 2 ** 32)) ||
      policy.role !== 'daemon' ||
      policy.authoritySelection !== 'aux.fresh.authority.host-availability.v1' ||
      typeof policy.accessGroup !== 'string' || !/^[A-Z0-9]{10}\.dev\.aux\.local$/.test(policy.accessGroup) ||
      policy.nativeHostLayout !== 'embedded-daemon' ||
      policy.taskLayout !== 'aux.native.task-control-split.v1' ||
      !policy.storageLocation || Object.keys(policy.storageLocation).join() !== 'format' ||
      policy.storageLocation.format !== 'aux.current-os-user-location.v1') {
    throw Error('The build does not contain the fixed native-user location policy.');
  }
  return {identity};
}
