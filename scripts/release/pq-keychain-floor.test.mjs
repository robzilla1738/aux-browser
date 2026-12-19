import {execFileSync} from 'node:child_process';
import {mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {test} from 'node:test';

test('macOS 15 Keychain floor adapter typechecks with synthetic selectors only',
  {skip: process.platform !== 'darwin'}, t => {
    const directory = mkdtempSync(join(tmpdir(), 'aux-pq-floor-types-'));
    t.after(() => rmSync(directory, {recursive: true, force: true}));
    const probe = join(directory, 'probe.m');
    writeFileSync(probe, `#import "pq-keychain-floor.h"
static int exclusive(void *context, int (*operation)(void *), void *value) {
  (void)context; (void)operation; (void)value; return 0;
}
void fixture(void) {
  AuxPqKeychainFloorContext context = {
    CFSTR("com.example.aux.pq-floor-fixture"),
    CFSTR("TESTTEAM.com.example.aux.pq-floor-fixture"),
    CFSTR("mac"), CFSTR("beta"), 760, 760, 1, 2,
    SecItemCopyMatching, SecItemAdd, exclusive, 0
  };
  (void)context;
}
`);
    execFileSync('clang', ['-fobjc-arc', '-Wall', '-Wextra', '-Werror',
      '-mmacosx-version-min=15.0', '-I', resolve('scripts/release'), '-fsyntax-only',
      resolve('scripts/release/pq-keychain-floor.m'), probe]);
  });
