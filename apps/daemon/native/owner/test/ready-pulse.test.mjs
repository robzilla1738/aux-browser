// Compiles and runs AuxReadyPulse.h (the daemon's ReadyPulse loop and exit
// classifier): an in-flight pulse that fails only after Node begins exiting is
// classified as clean shutdown (exit 0), while a real parent-readiness
// failure while Node is live still refuses (stage=parent-readiness, exit 1).
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdtempSync, readFileSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {after, test} from 'node:test';

const here = import.meta.dirname;
const src = path.join(here, '../src');
const out = mkdtempSync(path.join(tmpdir(), 'aux-ready-pulse-'));
const harness = path.join(out, 'harness');
after(() => rmSync(out, {recursive: true, force: true}));

const options = process.platform === 'darwin' ? {} : {skip: 'macOS native daemon test'};
if (process.platform === 'darwin') {
  execFileSync('xcrun', ['clang++', '-std=c++20', '-I', src, path.join(here, 'ready-pulse-harness.cc'), '-o', harness]);
}

test('in-flight ReadyPulse failure after clean exit classifies as shutdown-clean while live peer loss still refuses', options, () => {
  const results = JSON.parse(execFileSync(harness, {encoding: 'utf8', timeout: 30_000}));
  assert.deepEqual(results, {
    inFlightRefused: true,
    inFlightClosed: true,
    liveRefused: true,
    liveClosed: true,
    timeoutRetry: true,
    stopSleeping: true,
    httpReadyOnce: true,
    matrix: true,
  });
});

test('AuxNativeDaemonMain stops pulse and authority on Node exit before provider teardown', () => {
  const main = readFileSync(path.join(src, 'AuxNativeDaemonMain.cc'), 'utf8');
  const runner = readFileSync(path.join(src, 'AuxNativeNodeRunner.cc'), 'utf8');
  assert.ok(main.includes('#include "AuxReadyPulse.h"'));
  assert.ok(main.includes('AuxReadyPulseLoop pulse('));
  assert.ok(main.includes('pulse.RequestStop();'));
  assert.ok(main.includes('authority.RequestStop();'));
  assert.ok(main.includes('AuxClassifyDaemonExit('));
  const firstNotifyIdx = runner.indexOf('exit_notifier->NotifyOnce();');
  const lastNotifyIdx = runner.lastIndexOf('exit_notifier->NotifyOnce();');
  const closeIdx = runner.indexOf('preload.CloseAndDrain();');
  assert.ok(firstNotifyIdx > 0 && lastNotifyIdx > firstNotifyIdx, 'both SetProcessExitHandler and post-SpinEventLoop must notify exit');
  assert.ok(closeIdx > lastNotifyIdx, 'exit notification must run before preload.CloseAndDrain()');
});
