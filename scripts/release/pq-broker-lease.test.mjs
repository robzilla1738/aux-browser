import assert from 'node:assert/strict';
import {execFileSync, spawn, spawnSync} from 'node:child_process';
import {once} from 'node:events';
import {mkdtempSync, mkdirSync, rmSync, symlinkSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {test} from 'node:test';

test('an install lease per app bundle: a second install of that bundle is refused at once, others go ahead',
  {skip: process.platform !== 'darwin'}, async t => {
    const root = mkdtempSync(join(tmpdir(), 'aux-pq-lease-'));
    t.after(() => rmSync(root, {recursive: true, force: true}));
    const binary = join(root, 'lease');
    execFileSync('clang++', ['-std=c++17', '-Wall', '-Wextra', '-Werror',
      '-mmacosx-version-min=15.0', '-I', resolve('scripts/release'),
      resolve('scripts/release/pq-broker-lease.cc'),
      resolve('scripts/release/pq-broker-lease-test.cc'), '-o', binary]);
    const container = join(root, 'container');
    mkdirSync(container);
    const [bundle, other] = ['a'.repeat(64), 'b'.repeat(64)];
    const start = (key, mode) => {
      const child = spawn(binary, [container, key, mode]);
      t.after(() => child.kill());
      return child;
    };
    const lease = (key, mode = 'try') => spawnSync(binary, [container, key, mode]).status;
    const first = start(bundle, 'hold');
    assert.equal((await once(first.stdout, 'data'))[0].toString(), 'held\n');
    assert.equal(lease(bundle), 1);
    assert.equal(lease(other), 0);
    const firstExited = once(first, 'exit');
    first.stdin.end();
    assert.equal((await firstExited)[0], 0);
    assert.equal(lease(bundle), 0);

    const crashed = start(bundle, 'hold');
    assert.equal((await once(crashed.stdout, 'data'))[0].toString(), 'held\n');
    const crashedExited = once(crashed, 'exit');
    crashed.kill('SIGKILL');
    await crashedExited;
    assert.equal(lease(bundle), 0);

    // The floor's read, check and append is one short lock across every bundle's broker.
    const floor = start(bundle, 'floor');
    assert.equal((await once(floor.stdout, 'data'))[0].toString(), 'floor\n');
    const waiting = start(other, 'floor');
    const waitingOutput = once(waiting.stdout, 'data');
    await delay(100);
    assert.equal(waiting.exitCode, null);
    floor.stdin.end();
    assert.equal((await waitingOutput)[0].toString(), 'floor\n');
    waiting.stdin.end();

    assert.equal(lease('A'.repeat(64)), 1);
    assert.equal(lease('../x'), 1);
    const replaced = join(root, 'replaced');
    mkdirSync(replaced);
    symlinkSync('/dev/null', join(replaced, `aux-pq-install-${bundle}.lock`));
    assert.equal(spawnSync(binary, [replaced, bundle, 'try']).status, 1);

    const transfer = join(root, 'transfer');
    execFileSync('clang++', ['-std=c++17', '-Wall', '-Wextra', '-Werror',
      '-mmacosx-version-min=15.0', '-I', resolve('scripts/release'),
      resolve('scripts/release/pq-broker-lease.cc'),
      resolve('scripts/release/pq-broker-lease-transfer-test.cc'), '-o', transfer]);
    assert.equal(spawnSync(transfer, [container]).status, 0);

    const xpcTransfer = join(root, 'xpc-transfer');
    execFileSync('clang++', ['-std=c++17', '-x', 'objective-c++', '-DAUX_PQ_BROKER_TESTING=1',
      '-fobjc-arc', '-Wall', '-Wextra', '-Werror',
      '-mmacosx-version-min=15.0', '-framework', 'Foundation',
      '-I', resolve('scripts/release'),
      resolve('scripts/release/pq-broker-lease.cc'),
      resolve('scripts/release/pq-broker-client.m'),
      '-DAUX_SIGNING_TEAM="ABCDE12345"', resolve('scripts/release/pq-broker-identity.m'),
      resolve('scripts/release/pq-broker-xpc-transfer-test.mm'), '-o', xpcTransfer]);
    const xpcResult = spawnSync(xpcTransfer, [container], {timeout: 10000});
    assert.equal(xpcResult.status, 0, xpcResult.stderr.toString());
  });
