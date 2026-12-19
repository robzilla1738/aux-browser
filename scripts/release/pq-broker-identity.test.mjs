import {execFileSync} from 'node:child_process';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {test} from 'node:test';

test('exact Developer ID requirement admits signed Autoupdate but not the app or launcher',
  {skip: process.platform !== 'darwin' || !process.env.AUX_PQ_SIGNED_APP || !process.env.AUX_SIGNING_TEAM}, t => {
    const directory = mkdtempSync(join(tmpdir(), 'aux-pq-identity-'));
    t.after(() => rmSync(directory, {recursive: true, force: true}));
    const app = resolve(process.env.AUX_PQ_SIGNED_APP);
    const sparkle = join(app, 'Contents/Frameworks/Sparkle.framework/Versions/B');
    const binary = join(directory, 'identity');
    execFileSync('clang', ['-fobjc-arc', '-Wall', '-Wextra', '-Werror',
      '-mmacosx-version-min=15.0', '-framework', 'Foundation', '-framework', 'Security',
      `-DAUX_SIGNING_TEAM="${process.env.AUX_SIGNING_TEAM}"`, resolve('scripts/release/pq-broker-identity.m'),
      resolve('scripts/release/pq-broker-identity-test.m'), '-o', binary]);
    execFileSync(binary, [join(sparkle, 'Autoupdate'),
      join(sparkle, 'XPCServices/Installer.xpc'), app]);
  });
