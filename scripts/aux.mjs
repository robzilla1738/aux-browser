#!/usr/bin/env node
// Opens a development build from an output folder of scripts/mac/build.py (or scripts/ui-dev.py) beside an installed Aux.
// A development build binds its own loopback ports, so it never reaches an installed Aux; this signs it ad hoc once per
// assembly, gives it a home of its own (a new temporary one, removed when it quits, unless --home names one to keep), checks
// the build before anything starts, then owns the browser's process group until it exits.
//
//   node scripts/aux.mjs --build <output> [--home <folder> | --keep-home] [-- <browser switches>]
import {readFile, rm} from 'node:fs/promises';
import {userInfo} from 'node:os';
import {join, resolve} from 'node:path';
import {adhocSigned, assertAuxPortsFree, launchEnvironment, persistentHome, temporaryHome} from './lib/aux-development-home.mjs';
import {MARKER, readBuildOutput, readNativeUserAuxLaunch} from './lib/aux-user-launch.mjs';
import {launchOwnedProcess} from './lib/owned-process.mjs';

const USAGE = 'node scripts/aux.mjs --build <output of scripts/mac/build.py> [--home <folder> | --keep-home] [-- browser switches]';
/** Browser switches a development launch may add. Locations, profiles and Keychain choices belong to native startup. */
export const SWITCHES = /^--(?:enable-ui-devtools(?:=\d{1,5})?|aux-ui-tweaks=[a-z-]+=-?\d+(?:,[a-z-]+=-?\d+)*|enable-logging(?:=stderr)?|log-file=\/[^\0]+|v=\d|vmodule=[\w*/.=,-]+)$/;

export function parse(args, env = process.env) {
  const options = {build: env.AUX_BUILD_OUTPUT, home: undefined, keepHome: false, switches: []};
  const value = at => (args[at + 1] && !args[at + 1].startsWith('--') ? args[at + 1] : undefined);
  for (let at = 0; at < args.length; at++) {
    const flag = args[at];
    if (flag === '--') {
      options.switches = args.slice(at + 1);
      break;
    }
    if (flag === '--help') return {help: true};
    if (flag === '--keep-home') options.keepHome = true;
    else if ((flag === '--build' || flag === '--home') && value(at)) options[flag.slice(2)] = args[++at];
    else throw Error(`Unknown or incomplete option ${flag}. Usage: ${USAGE}`);
  }
  if (!options.build) throw Error(`Select a build output with --build (or AUX_BUILD_OUTPUT). Usage: ${USAGE}`);
  if (options.home && options.keepHome) throw Error('A home named with --home is always kept; --keep-home is for a temporary one.');
  const refused = options.switches.filter(value => !SWITCHES.test(value));
  if (refused.length) throw Error(`Native startup owns locations, profiles and the Keychain; refused ${refused.join(' ')}`);
  return {...options, build: resolve(options.build)};
}

async function main() {
  const options = parse(process.argv.slice(2));
  if (options.help) return void console.log(USAGE);
  const {folder, app: assembled, receipt, receiptSha256} = await readBuildOutput(options.build, {home: userInfo().homedir});
  const bundle = JSON.parse(await readFile(join(assembled, MARKER), 'utf8').catch(() => {
    throw Error(`${assembled} has no package marker. Assemble it with scripts/mac/build.py.`);
  }));
  await readNativeUserAuxLaunch(assembled, bundle, receipt);
  const home = options.home ? await persistentHome(options.home) : undefined;
  const app = await adhocSigned(folder, receiptSha256);
  await assertAuxPortsFree();
  const launchHome = home ?? await temporaryHome();
  let keep = Boolean(home) || options.keepHome;
  try {
    console.error(`Opening ${app} (build ${receipt.build}, commit ${String(receipt.commit).slice(0, 12)}) in ${launchHome}`);
    // A signal while the launch is pending still stops what it starts.
    let child, signalled, stopping;
    const stop = () => (stopping ??= child?.stop());
    for (const signal of ['SIGINT', 'SIGTERM']) {
      process.once(signal, () => {
        signalled = signal;
        process.exitCode = signal === 'SIGINT' ? 130 : 143;
        stop();
      });
    }
    child = await launchOwnedProcess(join(app, 'Contents/MacOS/Aux'), options.switches, {cwd: options.build, env: launchEnvironment(launchHome)});
    if (signalled) stop();
    const outcome = await child.done;
    if (signalled) return;
    if (outcome.error || outcome.forced || !outcome.groupStopped || outcome.childSignal || outcome.childExitCode) {
      // The home holds the reason, so it stays.
      keep = true;
      console.error(`Aux ended: ${JSON.stringify(outcome)}. Startup refusals are logged in ${join(launchHome, 'Library/Logs/Aux/startup-refusal.log')}.`);
      process.exitCode = outcome.childExitCode || 1;
    }
  } finally {
    if (!keep) await rm(launchHome, {recursive: true, force: true});
    else if (!home) console.error(`Kept the development home ${launchHome}`);
  }
}

if (import.meta.main) {
  try {
    await main();
  } catch (error) {
    console.error(error.message);
    process.exitCode = 2;
  }
}
