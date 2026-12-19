import assert from 'node:assert/strict';
import {execFileSync, spawnSync} from 'node:child_process';
import {createHash, generateKeyPairSync} from 'node:crypto';
import {mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {test} from 'node:test';
import {encodeReleaseBundle, encodeReleaseManifest, signReleaseManifest} from './pq-manifest.mjs';

const include = process.env.AUX_PQ_BORINGSSL_INCLUDE;
const library = process.env.AUX_PQ_BORINGSSL_CRYPTO;

test('broker choice binds one signed appcast enclosure to the archive descriptor',
  {skip: process.platform !== 'darwin' || !include || !library}, t => {
    const dir = mkdtempSync(join(tmpdir(), 'aux-pq-choice-'));
    t.after(() => rmSync(dir, {recursive: true, force: true}));
    const binary = join(dir, 'choice');
    execFileSync('clang++', ['-std=c++17', '-fobjc-arc', '-Wall', '-Wextra', '-Werror',
      '-mmacosx-version-min=15.0', '-I', include, '-framework', 'Foundation',
      resolve('scripts/release/pq-native-verifier.cc'),
      resolve('scripts/release/pq-broker-choice.mm'),
      resolve('scripts/release/pq-broker-choice-test.mm'), library, '-o', binary]);
    const {privateKey, publicKey} = generateKeyPairSync('ml-dsa-65');
    const url = 'https://withaux.com/downloads/Aux-760.zip';
    const archive = Buffer.from('synthetic Aux update archive');
    const signBundle = (name, bytes) => {
      const manifest = encodeReleaseManifest({keyId: 'fixture-root', sequence: 760,
        kind: 'mac', channel: 'stable', version: '1.0.0', build: 760,
        artifacts: [{name, size: bytes.length,
          sha256: createHash('sha256').update(bytes).digest('hex')}]});
      return encodeReleaseBundle(manifest, signReleaseManifest(manifest, privateKey));
    };
    const archiveBundle = signBundle('Aux-760.zip', archive);
    const body = Buffer.from(`<?xml version="1.0"?><rss xmlns:sparkle="http://www.andymatuschak.org/xml-namespaces/sparkle"><channel><item><sparkle:version>760</sparkle:version><sparkle:shortVersionString>1.0.0</sparkle:shortVersionString><enclosure url="${url}" length="${archive.length}" sparkle:auxPqBundle="${archiveBundle.toString('base64')}"/></item></channel></rss>`);
    const paths = {root: join(dir, 'root.raw'), feedBundle: join(dir, 'feed.pq'),
      feed: join(dir, 'feed.xml'), archiveBundle: join(dir, 'archive.pq'), archive: join(dir, 'archive.zip')};
    writeFileSync(paths.root, publicKey.export({format: 'raw-public'}));
    const setFeed = bytes => {
      writeFileSync(paths.feedBundle, signBundle('appcast.xml', bytes));
      writeFileSync(paths.feed, bytes);
    };
    setFeed(body);
    writeFileSync(paths.archiveBundle, archiveBundle);
    writeFileSync(paths.archive, archive);
    const check = (selected = url, origin = 'https://withaux.com') => spawnSync(binary, [paths.root, paths.feedBundle,
      paths.feed, paths.archiveBundle, paths.archive, selected, origin]).status;
    assert.equal(check(), 0);
    const transaction = join(dir, 'transaction');
    const floorAdapter = join(dir, 'floor-adapter.o');
    execFileSync('clang', ['-fobjc-arc', '-Wall', '-Wextra', '-Werror',
      '-mmacosx-version-min=15.0', '-c', resolve('scripts/release/pq-keychain-floor.m'),
      '-o', floorAdapter]);
    execFileSync('clang++', ['-std=c++17', '-fobjc-arc', '-Wall', '-Wextra', '-Werror',
      '-mmacosx-version-min=15.0', '-I', include,
      '-framework', 'Foundation', '-framework', 'Security', '-framework', 'LocalAuthentication',
      resolve('scripts/release/pq-native-verifier.cc'),
      resolve('scripts/release/pq-broker-choice.mm'),
      resolve('scripts/release/pq-broker-lease.cc'),
      resolve('scripts/release/pq-broker-transaction.mm'),
      resolve('scripts/release/pq-broker-transaction-test.mm'), floorAdapter, library, '-o', transaction]);
    const transact = mode => spawnSync(transaction, [paths.root, paths.feedBundle,
      paths.feed, paths.archiveBundle, paths.archive, url, mode, dir]).status;
    for (const mode of ['success', 'denied', 'rollback', 'malformed', 'wrong-release']) {
      assert.equal(transact(mode), 0, `transaction ${mode}`);
    }
    assert.equal(check('https://other.example/downloads/Aux-760.zip'), 1);
    assert.equal(check('https://withaux.com/downloads/Aux-761.zip'), 1);
    writeFileSync(paths.archive, Buffer.from('tampered archive'));
    assert.equal(check(), 1);
    writeFileSync(paths.archive, archive);
    writeFileSync(paths.feed, Buffer.from(body.toString().replace('<sparkle:version>760', '<sparkle:version>761')));
    assert.equal(check(), 1);
    setFeed(Buffer.from(body.toString().replace('<sparkle:version>760', '<sparkle:version>761')));
    assert.equal(check(), 1);
    setFeed(Buffer.from(body.toString().replace(`length="${archive.length}"`, `length="${archive.length - 1}"`)));
    assert.equal(check(), 1);
    setFeed(Buffer.from(body.toString().replace('</item>',
      `<enclosure url="${url}" length="${archive.length}" sparkle:auxPqBundle="${archiveBundle.toString('base64')}"/></item>`)));
    assert.equal(check(), 1);
    const offOrigin = 'https://other.example/downloads/Aux-760.zip';
    setFeed(Buffer.from(body.toString().replace(url, offOrigin)));
    assert.equal(check(offOrigin), 1);
    // A signed feed naming a loopback download is refused too: only the origin the broker was built for.
    for (const loopback of ['http://127.0.0.1:8787/Aux-760.zip', 'http://localhost:8787/Aux-760.zip']) {
      setFeed(Buffer.from(body.toString().replace(url, loopback)));
      assert.equal(check(loopback), 1);
    }
    // A fixture broker built for a loopback origin takes that origin alone, and refuses the release origin.
    const fixture = 'http://127.0.0.1:8787/Aux-760.zip';
    setFeed(Buffer.from(body.toString().replace(url, fixture)));
    assert.equal(check(fixture, 'http://127.0.0.1:8787'), 0);
    assert.equal(check('http://127.0.0.1:8788/Aux-760.zip', 'http://127.0.0.1:8787'), 1);
    setFeed(body);
    assert.equal(check(url, 'http://127.0.0.1:8787'), 1);
    setFeed(Buffer.from(body.toString().replace('<?xml version="1.0"?>',
      '<?xml version="1.0"?><!DOCTYPE rss [<!ENTITY x "unexpected">]>')));
    assert.equal(check(), 1);

    const delta = Buffer.from('synthetic delta archive');
    const deltaURL = 'https://withaux.com/downloads/Aux760-757.delta';
    const deltaBundle = signBundle('Aux760-757.delta', delta);
    setFeed(Buffer.from(body.toString().replace('</item>',
      `<sparkle:deltas><enclosure url="${deltaURL}" length="${delta.length}" sparkle:auxPqBundle="${deltaBundle.toString('base64')}"/></sparkle:deltas></item>`)));
    writeFileSync(paths.archiveBundle, deltaBundle);
    writeFileSync(paths.archive, delta);
    assert.equal(check(deltaURL), 0);
    assert.equal(check(), 1);
  });
