// Interrupted-first-launch quarantine and ordinary-lease admission: compiles the daemon's AuxBrowserFreshRootAdmission.swift
// and NativeFreshBootstrapJournal.swift with the stubbed owners in FirstLaunchQuarantineTests.swift, and runs the real
// acquire, receipt and quarantine paths on synthetic homes laid out as on a Mac.
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdirSync, mkdtempSync, realpathSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {after, test} from 'node:test';

const here = import.meta.dirname, swift = path.join(here, '../swift');
const work = realpathSync(mkdtempSync(path.join(tmpdir(), 'aux-quarantine-')));
after(() => rmSync(work, {recursive: true, force: true}));
const refused = 'refused legacyOrUnknownExistingState';
const expected = {
  'interrupted-first-launch': 'accepted',
  'then-reopens': 'accepted',
  'interrupted-with-live-browser': refused,
  'admitted-for-another-installation': refused,
  'cleared-cache-reopens': 'accepted',
  'cache-with-aux-benign-entries': 'accepted',
  'cache-with-symlink-default': 'refused-unchanged',
  'interrupted-admit-desync': 'accepted',
  'interrupted-reopen-desync-upgrade': 'accepted',
  'interrupted-first-admit-desync': 'accepted',
  'empty-cache-lease-recovers': 'accepted',
  'desync-with-live-cache-browser-refused': 'refused-detail',
  'desync-with-foreign-cache-install-refused': 'refused-detail',
  'prior-browser-probe': 'ok',
  'cache-with-unknown-content': 'refused-unchanged',
  'cache-for-another-installation': 'refused-unchanged',
  'cache-with-live-browser': 'refused-unchanged',
  'cache-without-profile-lease': 'refused-unchanged',
  'untouched-reservation': 'moved-then-started',
  'untouched-journal': 'moved-then-started',
  ...Object.fromEntries(['live-browser', 'secure-row-present', 'secure-row-unreadable', 'data-in-root', 'admitted-lease',
    'lease-for-an-installation', 'targets-in-home', 'file-in-task-folder', 'unknown-in-control', 'task-reservation-for-another',
    'one-lease', 'lease-locked-by-a-live-daemon'].map(name => [name, 'left'])),
  ...Object.fromEntries(Array.from({length: 7}, (_, moves) => [`interrupted-after-${moves}-moves`, 'finished'])),
  'interrupted-before-record': 'started-again',
  'record-and-entry-disagree': 'refused-unchanged',
  'finder-file-in-recovery': 'moved',
};

test('an interrupted first launch is quarantined or finished, and anything else in the home is left as it was', {skip: process.platform !== 'darwin' && 'needs macOS and Xcode', timeout: 300_000}, () => {
  const binary = execFileSync('python3', [path.join(here, '../../../../../scripts/lib/swift_harness.py'), 'quarantine', '-D', 'AUX_BROWSER_ONLY_NATIVE_STARTUP',
    ...['AuxBenignMetadata', 'EnvelopeRecords', 'NativeFreshBootstrapJournal', 'AuxBrowserFreshRootAdmission'].map(name => path.join(swift, `${name}.swift`)),
    path.join(here, 'FirstLaunchQuarantineTests.swift')], {encoding: 'utf8', timeout: 280_000}).trim();
  const homes = path.join(work, 'homes');
  mkdirSync(homes);
  const lines = execFileSync(binary, [homes], {encoding: 'utf8', timeout: 120_000}).trim().split('\n');
  assert.deepEqual(Object.fromEntries(lines.map(line => [line.slice(0, line.indexOf(' ')), line.slice(line.indexOf(' ') + 1)])), expected);
});
