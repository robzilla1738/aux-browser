// Startup settlement of helper lifetime records, and the native host journal's terminal steps: compiles the daemon's
// AuxNativeTaskLayout.swift and AuxNativeHostJournal.swift with the stubbed owners in HelperLifetimeRecordsTests.swift,
// and runs the real preflight and journal over a synthetic task home, with real child processes as daemons, browsers
// and helpers.
import assert from 'node:assert/strict';
import {copyFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync} from 'node:fs';
import {execFileSync} from 'node:child_process';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {after, test} from 'node:test';

const here = import.meta.dirname, swift = path.join(here, '../swift');
const work = realpathSync(mkdtempSync(path.join(tmpdir(), 'aux-helper-lifetimes-')));
after(() => rmSync(work, {recursive: true, force: true}));
const expected = {
  // A record naming a live process refuses and stays, locked or not.
  'live-helper-unlocked': 'refused kept',
  'live-helper-locked': 'refused kept',
  'helper-alone-live-daemon': 'refused kept',
  // Once every process has exited, only the locked pass retires, and the next pass reads nothing.
  'settled-unlocked': 'accepted kept',
  'settled-locked': 'accepted retired',
  'settled-next-pass': 'accepted',
  'current-browser-record': 'accepted kept',
  'current-browser-unexempted': 'refused',
  // The one census per pass answers as the walk per question did.
  'census-with-hidden-spawn': 'found,found,none,found',
  'prepared-hidden-spawn': 'refused kept',
  'census-without-hidden-spawn': 'none,none,none,found',
  'prepared-no-hidden-spawn': 'accepted kept',
  // A host spawned suspended as its own image (its own App Sandbox) is found by the recorded image hash.
  'stopped-other-image': 'accepted',
  'stopped-recorded-image': 'refused kept',
  // A job stopped after it ran (Ctrl-Z) never was a suspended host, whatever its image.
  'ran-then-stopped-recorded-image': 'accepted kept',
  'running-recorded-image': 'accepted kept',
  // A host the browser reaped before its PID was published still retires its record.
  'unpublished-terminal': 'ok retired release=true',
  'published-wrong-pid': 'conflict',
  'published-terminal': 'ok retired',
  'not-spawned-terminal': 'ok retired',
  'journal-leftovers': 'accepted',
  // The census is taken after the exits, so a host spawned by a browser as it exits is seen.
  'spawned-while-observed': 'refused kept',
  'spawned-while-observed-gone': 'accepted retired',
  // Another installation's live helper keeps its record without refusing this launch.
  'other-installation-helper': 'accepted kept',
  'other-installation-helper-gone': 'accepted retired',
};
// installationRoot() reads the daemon's own path, so the harness runs from inside a bundle.
const daemon = path.join(work, 'installations/Aux.app/Contents/Resources/aux/apps/daemon/Aux Daemon.app/Contents/MacOS/aux-daemon');

test('helper lifetime records settle only once their processes are gone, and the host journal retires its terminal steps', {skip: process.platform !== 'darwin' && 'needs macOS and Xcode', timeout: 300_000}, () => {
  const binary = execFileSync('python3', [path.join(here, '../../../../../scripts/lib/swift_harness.py'), 'helper-lifetimes', '-parse-as-library',
    ...['AuxBenignMetadata', 'EnvelopeRecords', 'AuxNativeTaskLayout', 'AuxNativeHostJournal'].map(name => path.join(swift, `${name}.swift`)),
    path.join(here, 'HelperLifetimeRecordsTests.swift')], {encoding: 'utf8', timeout: 280_000}).trim();
  mkdirSync(path.dirname(daemon), {recursive: true});
  copyFileSync(binary, daemon);
  mkdirSync(path.join(work, 'homes'), {mode: 0o700});
  const lines = execFileSync(daemon, [path.join(work, 'homes'), path.join(work, 'installations/Other.app')], {encoding: 'utf8', timeout: 120_000}).trim().split('\n');
  assert.deepEqual(Object.fromEntries(lines.map(line => [line.slice(0, line.indexOf(' ')), line.slice(line.indexOf(' ') + 1)])), expected);
});
