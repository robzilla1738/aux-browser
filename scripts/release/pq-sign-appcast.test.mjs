import assert from 'node:assert/strict';
import {generateKeyPairSync, sign as edSignBytes} from 'node:crypto';
import {mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {releaseRegistry, syntheticFixtureInputs} from './pq-release-inputs.mjs';
import {signAppcast, verifySignedAppcast} from './pq-sign-appcast.mjs';

const ed = generateKeyPairSync('ed25519');
// What sign_update does to a feed: an Ed25519 trailer over the exact body.
const edSign = path => {
  const body = readFileSync(path);
  const signature = edSignBytes(null, body, ed.privateKey).toString('base64');
  writeFileSync(path, Buffer.concat([body, Buffer.from(`<!-- sparkle-signatures:\nedSignature: ${signature}\nlength: ${body.length}\n-->\n`)]));
};
const feed = (full, delta) => `<?xml version="1.0" standalone="yes"?>
<rss xmlns:sparkle="http://www.andymatuschak.org/xml-namespaces/sparkle" version="2.0"><channel><item>
<sparkle:version>769</sparkle:version><sparkle:shortVersionString>1.0.0</sparkle:shortVersionString>
<description sparkle:format="markdown"><![CDATA[## Notes
- one]]></description>
<enclosure url="https://withaux.com/downloads/Aux-1.0.0-769.zip" length="${full.length}" type="application/octet-stream" sparkle:edSignature="x"></enclosure>
<sparkle:deltas><enclosure url="https://withaux.com/downloads/Aux769-768.delta" sparkle:deltaFrom="768" length="${delta.length}" type="application/octet-stream" sparkle:edSignature="y"></enclosure></sparkle:deltas>
</item></channel></rss>`;

function release(t) {
  const directory = mkdtempSync(join(tmpdir(), 'aux-pq-sign-appcast-'));
  t.after(() => rmSync(directory, {recursive: true, force: true}));
  const full = Buffer.from('full archive bytes'), delta = Buffer.from('delta bytes');
  const archives = [join(directory, 'Aux-1.0.0-769.zip'), join(directory, 'Aux769-768.delta')];
  writeFileSync(archives[0], full);
  writeFileSync(archives[1], delta);
  const appcast = join(directory, 'appcast.xml');
  writeFileSync(appcast, feed(full, delta));
  edSign(appcast);
  const fixture = syntheticFixtureInputs();
  return {appcast, archives, fixture, registry: releaseRegistry(fixture.inputs, 'mac'), origin: 'https://withaux.com'};
}

test('the feed, full ZIP and delta are signed for the pinned root and Sparkle re-signs the exact XML', async t => {
  const {appcast, archives, fixture, registry, origin} = release(t);
  const before = readFileSync(appcast, 'utf8');
  await signAppcast({appcast, archives, registry, privateKeyPem: fixture.privateKeyPem, origin, edSign});
  const text = readFileSync(appcast, 'utf8');
  assert.equal((text.match(/ sparkle:auxPqBundle="/g) ?? []).length, 2);
  // Only the attributes and trailer change: the generated XML is not re-serialized.
  assert.equal(text.replace(/ sparkle:auxPqBundle="[^"]*"/g, '').split('<!-- sparkle-signatures:')[0],
    before.split('<!-- sparkle-signatures:')[0]);
  assert.match(text, /\nlength: \d+\nauxPqBundle: [A-Za-z0-9+/=]+\n-->\n$/);
  await verifySignedAppcast({appcast, archives, registry, origin});
  writeFileSync(archives[1], 'changed delta');
  await assert.rejects(verifySignedAppcast({appcast, archives, registry, origin}), /Invalid release bundle|differs/);
});

test('a key the client does not pin, and a build below its floor, are refused before anything is written', async t => {
  const {appcast, archives, registry, origin} = release(t);
  const other = syntheticFixtureInputs();
  const before = readFileSync(appcast);
  await assert.rejects(signAppcast({appcast, archives, registry, privateKeyPem: other.privateKeyPem, origin, edSign}),
    /not a root this client pins/);
  const fixture = syntheticFixtureInputs({mac: 800});
  await assert.rejects(signAppcast({appcast, archives, registry: releaseRegistry(fixture.inputs, 'mac'),
    privateKeyPem: fixture.privateKeyPem, origin, edSign}), /rollback/);
  assert.deepEqual(readFileSync(appcast), before);
});
