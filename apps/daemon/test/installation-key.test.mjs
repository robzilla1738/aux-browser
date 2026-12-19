import assert from 'node:assert/strict';
import {existsSync, mkdtempSync, writeFileSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';

const {ensureInstallationKey, REPAIR_REFUSED} = await import(new URL('../src/startup/installation.ts', import.meta.url).href);
const logger = () => {
  const lines = [];
  return {lines, alert: message => lines.push(['alert', message]), info: message => lines.push(['info', message]), error: message => lines.push(['error', message])};
};

test('each branch of the installation key step', () => {
  const controlHome = mkdtempSync(path.join(os.tmpdir(), 'aux-ik-')), marker = path.join(controlHome, 'repair-installation');
  // Installed, with a leftover marker: it goes.
  writeFileSync(marker, '');
  let log = logger();
  ensureInstallationKey(command => ({installed: true}), {controlHome, logger: log});
  assert.deepEqual([existsSync(marker), log.lines], [false, [['info', '[Installation] Installation keys are valid. Skipping the requested repair.']]]);
  // Not installed: made.
  log = logger();
  const commands = [];
  ensureInstallationKey(command => (commands.push(command), command === 'install-status' ? {installed: false} : {scheme: 'p256_v1'}), {controlHome, logger: log});
  assert.deepEqual([commands, log.lines], [['install-status', 'install-init'], [['info', '[Installation] created new installation key']]]);
  // A status that throws with the marker present: the repair is refused, and start-up fails.
  writeFileSync(marker, '');
  const unreadable = () => { throw new Error('keychain locked'); };
  assert.throws(() => ensureInstallationKey(unreadable, {controlHome, logger: logger()}), {message: REPAIR_REFUSED});
  // Without the marker the status's own error fails start-up.
  assert.throws(() => ensureInstallationKey(unreadable, {controlHome: mkdtempSync(path.join(os.tmpdir(), 'aux-ik-')), logger: logger()}), /keychain locked/);
  // No helper: reported, and start-up goes on.
  log = logger();
  ensureInstallationKey(undefined, {controlHome, logger: log});
  assert.deepEqual(log.lines.map(([kind]) => kind), ['alert', 'alert']);
});
