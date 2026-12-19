// Compiles the daemon authority server (src/AuxNativePeerTransport.cc) with its
// backend stubbed and runs its real Service() and Close() on a real Mach port.
// Close() ends a receive that is blocked in its 2 s window at once, so quit no
// longer waits out the rest of that window after the daemon's JS has finished.
// A send the kernel refuses (a full queue) releases what it pseudo-received.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {after, test} from 'node:test';

const here = import.meta.dirname;
const src = path.join(here, '../src');
const out = mkdtempSync(path.join(tmpdir(), 'aux-authority-close-'));
const harness = path.join(out, 'harness');
after(() => rmSync(out, {recursive: true, force: true}));

// The browser headers both sides share, gathered as link.py gathers them: each one at its pinned digest.
const shared = path.join(out, 'shared');
mkdirSync(shared);
const root = path.join(here, '../../../../..');
for (const [relative, digest] of Object.entries(JSON.parse(readFileSync(path.join(here, '../link.json'), 'utf8')).sharedHeaders)) {
  const header = path.join(root, relative);
  assert.equal(createHash('sha256').update(readFileSync(header)).digest('hex'), digest, relative);
  copyFileSync(header, path.join(shared, path.basename(header)));
}

const options = process.platform === 'darwin' ? {} : {skip: 'macOS native daemon test'};
if (process.platform === 'darwin') {
  execFileSync('xcrun', ['clang++', '-std=c++20', '-DAUX_BROWSER_ONLY_NATIVE_STARTUP=1', '-DAUX_NATIVE_DAEMON_AUTHORITY_SERVER=1',
    '-I', src, '-I', shared, path.join(here, 'authority-close-harness.cc'), path.join(src, 'AuxBrowserPrivateRoots.cc'),
    '-framework', 'Security', '-framework', 'CoreFoundation', '-lbsm', '-o', harness]);
}

test('Close() wakes a blocked authority receive at once, nothing reads the wake as a request, and a refused send keeps every right\'s references', options, () => {
  const {wokenWithinMs, ...results} = JSON.parse(execFileSync(harness, {encoding: 'utf8', timeout: 30_000}));
  assert.deepEqual(results, {woken: true, idle: true, refused: true, rights: true});
  // Before the wake the receive ran out its window: about 1800 ms after Close().
  assert.ok(wokenWithinMs >= 0 && wokenWithinMs < 500, `receive returned ${wokenWithinMs} ms after Close()`);
});
