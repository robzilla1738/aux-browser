import {execFileSync} from 'node:child_process';
import {mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {test} from 'node:test';

test('broker client compiles for macOS 15 and rejects a mismatched archive receipt',
  {skip: process.platform !== 'darwin'}, t => {
    const directory = mkdtempSync(join(tmpdir(), 'aux-pq-broker-client-'));
    t.after(() => rmSync(directory, {recursive: true, force: true}));
    const archive = join(directory, 'archive.zip');
    const lease = join(directory, 'install.lock');
    const binary = join(directory, 'client-test');
    writeFileSync(archive, 'synthetic update archive');
    writeFileSync(lease, '', {mode: 0o600});
    execFileSync('clang', ['-fobjc-arc', '-Wall', '-Wextra', '-Werror',
      '-mmacosx-version-min=15.0', '-framework', 'Foundation',
      resolve('scripts/release/pq-broker-client.m'),
      '-DAUX_SIGNING_TEAM="ABCDE12345"', resolve('scripts/release/pq-broker-identity.m'),
      resolve('scripts/release/pq-broker-client-test.m'), '-o', binary]);
    execFileSync(binary, [archive, lease]);
  });
