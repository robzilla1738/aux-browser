import assert from 'node:assert/strict';
import {execFileSync, spawnSync} from 'node:child_process';
import {appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {test} from 'node:test';

const record = n => `aux-pq-floor-v1.mac.stable.${n}.${n}.1`;

test('the broker reads its own records and the root-owned ones, and fails closed on an unprotected root store',
  {skip: process.platform !== 'darwin' || process.getuid() === 0}, t => {
    const root = mkdtempSync(join(tmpdir(), 'aux-pq-floor-store-'));
    t.after(() => rmSync(root, {recursive: true, force: true}));
    const user = join(root, 'user');
    const build = (name, system) => {
      const binary = join(root, name);
      execFileSync('clang', ['-fobjc-arc', '-Wall', '-Wextra', '-Werror', '-mmacosx-version-min=15.0',
        '-framework', 'Foundation', '-framework', 'Security', '-I', resolve('scripts/release'),
        `-DAUX_PQ_FIXTURE_FLOOR_DIR="${user}"`, `-DAUX_PQ_FIXTURE_SYSTEM_DIR="${system}"`,
        resolve('scripts/release/pq-floor-broker-store.m'), resolve('scripts/release/pq-floor-broker-fixture-store.m'),
        resolve('scripts/release/pq-floor-broker-store-test.m'), '-o', binary]);
      return (...args) => spawnSync(binary, args, {encoding: 'utf8'});
    };
    // No root store on this machine yet: only the user's records count.
    const store = build('store', join(root, 'no-root-store'));
    assert.equal(store('list').status, 3);
    assert.equal(store('lease').status, 0);
    assert.equal(store('add', record(768)).status, 0);
    assert.equal(store('add', record(768)).status, 4);
    assert.deepEqual(store('list').stdout.split('\n').filter(Boolean), [record(768)]);
    // An append cut off before its newline never counts, and the next record replaces it.
    appendFileSync(join(user, 'floor-records'), record(799).slice(0, 20));
    assert.deepEqual(store('list').stdout.split('\n').filter(Boolean), [record(768)]);
    assert.equal(store('add', record(769)).status, 0);
    assert.equal(readFileSync(join(user, 'floor-records'), 'utf8'), `${record(768)}\n${record(769)}\n`);
    // A complete record that doesn't parse is the Keychain adapter's to refuse; the store returns it as it is.
    appendFileSync(join(user, 'floor-records'), 'not-a-record\n');
    assert.deepEqual(store('list').stdout.split('\n').filter(Boolean), [record(768), record(769), 'not-a-record']);

    // A root-owned directory without records adds none; one this user (or anyone else) could change fails closed.
    assert.equal(build('root-owned', '/var/empty')('list').status, 0);
    const mine = join(root, 'mine');
    mkdirSync(mine);
    assert.equal(build('user-owned', mine)('list').status, 1);
    assert.equal(build('world-writable', '/private/tmp')('list').status, 1);
  });
