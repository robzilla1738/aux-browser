// The start-up log (src/startup/log.ts): only a real daemon inside Aux writes ~/Library/Logs/Aux/daemon-startup.log. A
// harness daemon writes to the folder it names, and one with neither the native host nor a folder writes nothing.
import assert from 'node:assert/strict';
import {existsSync, mkdtempSync, readFileSync, rmSync, statSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {after, test} from 'node:test';

const {startupLogLine, startupLogFolder} = await import(new URL('../src/startup/log.ts', import.meta.url).href);
const realLog = path.join(os.homedir(), 'Library/Logs/Aux/daemon-startup.log');
const before = existsSync(realLog) ? statSync(realLog).size : -1;
const folder = mkdtempSync(path.join(os.tmpdir(), 'aux-startup-log-'));
const saved = {dir: process.env.AUX_STARTUP_LOG_DIR, linked: process._linkedBinding};
after(() => {
  rmSync(folder, {recursive: true, force: true});
  if (saved.dir === undefined) delete process.env.AUX_STARTUP_LOG_DIR;
  else process.env.AUX_STARTUP_LOG_DIR = saved.dir;
  process._linkedBinding = saved.linked;
});

test('a harness daemon (a stand-in native host and its own folder) writes there and leaves ~/Library/Logs/Aux untouched', () => {
  // As the native stand-in runs it: a linked binding answers, and the harness names its folder.
  process._linkedBinding = name => (name === 'aux_owned_native' ? {} : undefined);
  process.env.AUX_STARTUP_LOG_DIR = folder;
  startupLogLine('memory seed failed: a test line\nsecond line');
  assert.match(readFileSync(path.join(folder, 'daemon-startup.log'), 'utf8'), /^\S+ aux-daemon memory seed failed: a test line\n$/);
  assert.equal(existsSync(realLog) ? statSync(realLog).size : -1, before, 'the real log is untouched');
});

test('outside Aux with no folder named, nothing is written anywhere', () => {
  delete process.env.AUX_STARTUP_LOG_DIR;
  process._linkedBinding = saved.linked;
  assert.equal(startupLogFolder(), undefined);
  startupLogLine('start-up failed: nowhere');
  assert.equal(existsSync(realLog) ? statSync(realLog).size : -1, before);
});
