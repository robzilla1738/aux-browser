import assert from 'node:assert/strict';
import {execFileSync, spawnSync} from 'node:child_process';
import {copyFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {test} from 'node:test';

function infoPlist(identifier, executable, type) {
  const service = type === 'XPC!' ? '<key>XPCService</key><dict><key>ServiceType</key><string>Application</string></dict>' : '';
  return `<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict>
<key>CFBundleIdentifier</key><string>${identifier}</string>
<key>CFBundleExecutable</key><string>${executable}</string>
<key>CFBundlePackageType</key><string>${type}</string>
<key>CFBundleVersion</key><string>1</string>
<key>CFBundleShortVersionString</key><string>1</string>${service}</dict></plist>`;
}

test('a nested Autoupdate can find its packaged broker and retain the lock after broker death',
  {skip: process.platform !== 'darwin'}, t => {
    const root = mkdtempSync(join(tmpdir(), 'aux-pq-packaged-xpc-'));
    t.after(() => rmSync(root, {recursive: true, force: true}));
    const app = join(root, 'Fixture.app');
    const appContents = join(app, 'Contents');
    const framework = join(appContents, 'Frameworks', 'Sparkle.framework');
    const version = join(framework, 'Versions', 'B');
    const service = join(version, 'XPCServices', 'Broker.xpc');
    const serviceContents = join(service, 'Contents');
    const clientBinary = join(appContents, 'MacOS', 'client');
    const serviceBinary = join(serviceContents, 'MacOS', 'broker');
    const nestedBinary = join(version, 'Autoupdate');
    const container = join(root, 'container');
    mkdirSync(join(appContents, 'MacOS'), {recursive: true});
    mkdirSync(join(serviceContents, 'MacOS'), {recursive: true});
    mkdirSync(join(version, 'Resources'), {recursive: true});
    symlinkSync('B', join(framework, 'Versions', 'Current'));
    symlinkSync('Versions/Current/Resources', join(framework, 'Resources'));
    symlinkSync('Versions/Current/Sparkle', join(framework, 'Sparkle'));
    symlinkSync('Versions/Current/Autoupdate', join(framework, 'Autoupdate'));
    symlinkSync('Versions/Current/XPCServices', join(framework, 'XPCServices'));
    mkdirSync(container);
    writeFileSync(join(appContents, 'Info.plist'),
      infoPlist('dev.aux.pq-broker-fixture-host', 'client', 'APPL'));
    writeFileSync(join(serviceContents, 'Info.plist'),
      infoPlist('dev.aux.pq-broker-fixture', 'broker', 'XPC!'));
    writeFileSync(join(version, 'Resources', 'Info.plist'),
      infoPlist('dev.aux.pq-broker-fixture-framework', 'Sparkle', 'FMWK'));
    const stub = join(root, 'framework-stub.c');
    writeFileSync(stub, 'int aux_pq_fixture(void) { return 1; }\n');
    execFileSync('clang', ['-dynamiclib', stub, '-o', join(version, 'Sparkle')]);
    const flags = ['-std=c++17', '-x', 'objective-c++', '-fobjc-arc', '-Wall', '-Wextra', '-Werror',
      '-mmacosx-version-min=15.0', '-framework', 'Foundation', '-I', resolve('scripts/release')];
    execFileSync('clang++', [...flags, resolve('scripts/release/pq-broker-lease.cc'),
      resolve('scripts/release/pq-broker-xpc-process-service.mm'), '-o', serviceBinary]);
    execFileSync('clang++', [...flags, '-DAUX_PQ_BROKER_TESTING=1',
      resolve('scripts/release/pq-broker-client.m'),
      '-DAUX_SIGNING_TEAM="ABCDE12345"', resolve('scripts/release/pq-broker-identity.m'),
      resolve('scripts/release/pq-broker-xpc-process-client.mm'), '-o', clientBinary]);
    copyFileSync(clientBinary, nestedBinary);
    execFileSync('codesign', ['--force', '--sign', '-', '--timestamp=none', nestedBinary]);
    execFileSync('codesign', ['--force', '--sign', '-', '--timestamp=none', service]);
    execFileSync('codesign', ['--force', '--sign', '-', '--timestamp=none', framework]);
    execFileSync('codesign', ['--force', '--sign', '-', '--timestamp=none', app]);
    const nested = spawnSync(nestedBinary, [container], {timeout: 15000});
    assert.equal(nested.status, 0, nested.stderr.toString());
  });
