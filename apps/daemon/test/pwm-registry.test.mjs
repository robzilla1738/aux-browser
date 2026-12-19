import assert from 'node:assert/strict';
import {existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {after, test} from 'node:test';

const {detachPwmProfile, REGISTRY_RECOVERY} = await import(new URL('../src/password-managers/registry.ts', import.meta.url).href);
const root = mkdtempSync(path.join(os.tmpdir(), 'aux-pwm-registry-'));
after(() => rmSync(root, {recursive: true, force: true}));
const daemon = controlHome => ({data: {paths: {controlHome}}, boundary: {sync: work => work(), noteUntracked() {}}});

test('a removed account\'s connections go; the rest stay; a missing registry stays missing; another shape refuses', () => {
  const home = path.join(root, 'a'), file = path.join(home, 'password-manager', 'accounts.json');
  detachPwmProfile(daemon(home), 3);
  assert.equal(existsSync(file), false);
  mkdirSync(path.dirname(file), {recursive: true});
  const kept = [{profileId: 'app-account:1', pwmAccountId: '11111111-1111-4111-8111-111111111111'}, 'not a connection', {profileId: 'app-account:3'}];
  writeFileSync(file, JSON.stringify({version: 1, accounts: [{id: 'v'}], selections: {p: 'v'}, connections: [{profileId: 'app-account:3', pwmAccountId: '22222222-2222-4222-8222-222222222222', appAccountCreatedAt: 5}, ...kept]}));
  detachPwmProfile(daemon(home), 3);
  const written = readFileSync(file, 'utf8');
  assert.deepEqual(JSON.parse(written), {version: 1, accounts: [{id: 'v'}], selections: {p: 'v'}, connections: kept});
  assert.ok(written.includes('\n  "version"'), 'two-space JSON');
  writeFileSync(file, JSON.stringify({version: 2, accounts: {}, connections: []}));
  assert.throws(() => detachPwmProfile(daemon(home), 3), {message: REGISTRY_RECOVERY});
});
